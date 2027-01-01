-- Role-gated read and write commands that power every role's pages.
-- Same rules as before: the runtime role gets EXECUTE only (migration 012), identity comes from
-- app.auth_user_id set by the verified server handler, and each command checks the caller's role.

-- The effective-status view from migration 007 was created before the hash-chain columns existed
-- (e.* is expanded at creation time). Recreate it so it includes seq, prev_hash and hash.
drop view if exists app.attendance_events_effective;
create view app.attendance_events_effective with (security_invoker = true) as
select e.*, r.decision as review_decision, r.reason as review_reason, r.created_at as reviewed_at,
       case when r.decision = 'accepted' then 'accepted'
            when r.decision = 'rejected' then 'rejected'
            when r.decision = 'correction_requested' then 'review'
            else e.event_status end as effective_status
from app.attendance_events e
left join lateral (select decision, reason, created_at from app.attendance_reviews x
                   where x.attendance_event_id = e.id and x.organization_id = e.organization_id
                   order by created_at desc limit 1) r on true;

create table if not exists app.member_invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  email text not null check (email = lower(email) and position('@' in email) > 1),
  role text not null check (role in ('admin','hr_manager','supervisor','auditor')),
  status text not null default 'pending' check (status in ('pending','accepted','revoked')),
  invited_by_user_id text not null,
  created_at timestamptz not null default now(),
  accepted_at timestamptz
);
create unique index if not exists member_invitations_pending_unique
  on app.member_invitations(organization_id, email) where status = 'pending';
alter table app.member_invitations enable row level security;

create or replace function app.require_role(p_org uuid, p_roles text[]) returns void
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off as $$
begin
  if not app.has_organization_role(p_org, p_roles) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;
end $$;

-- ---------- overview ----------
create or replace function app.org_overview(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare o app.organizations; v_role text; v_today date;
begin
  select m.role into v_role from app.organization_memberships m
   where m.organization_id = p_org and m.auth_user_id = app.current_auth_user_id() and m.status = 'active';
  if v_role is null then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select * into o from app.organizations where id = p_org;
  v_today := (now() at time zone o.timezone)::date;
  return jsonb_build_object(
    'organization', jsonb_build_object('id', o.id, 'name', o.display_name, 'slug', o.slug, 'status', o.status, 'timezone', o.timezone),
    'role', v_role,
    'counts', jsonb_build_object(
      'employees_active', (select count(*) from app.employees where organization_id = p_org and employment_status = 'active'),
      'employees_invited', (select count(*) from app.employees where organization_id = p_org and employment_status = 'invited'),
      'sites', (select count(*) from app.sites where organization_id = p_org and status = 'active'),
      'events_today', (select count(*) from app.attendance_events where organization_id = p_org
                        and (server_received_at at time zone o.timezone)::date = v_today and event_status <> 'rejected'),
      'open_reviews', (select count(*) from app.attendance_events_effective where organization_id = p_org
                        and event_status = 'review' and effective_status = 'review'),
      'pending_early_leave', (select count(*) from app.early_leave_requests where organization_id = p_org and status = 'pending'),
      'active_devices', (select count(*) from app.devices where organization_id = p_org and status = 'active')));
end $$;

create or replace function app.start_trial(p_org uuid) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner']);
  update app.organizations set status = 'trial', updated_at = now() where id = p_org and status = 'pending';
  if not found then raise exception 'NOT_PENDING' using errcode = '55000'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, app.current_auth_user_id(), 'organization.trial_started', 'organization', p_org, 'Owner started trial');
end $$;

-- ---------- people ----------
create or replace function app.list_members(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return jsonb_build_object(
   'members', (select coalesce(jsonb_agg(jsonb_build_object('email', email, 'role', role, 'status', status) order by role, email), '[]')
               from app.organization_memberships where organization_id = p_org),
   'invitations', (select coalesce(jsonb_agg(jsonb_build_object('email', email, 'role', role, 'status', status) order by created_at desc), '[]')
               from app.member_invitations where organization_id = p_org and status = 'pending'));
end $$;

create or replace function app.invite_member(p_org uuid, p_email text, p_role text) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid; v_email text := lower(trim(p_email));
begin
  perform app.require_role(p_org, array['owner','admin']);
  if p_role = 'admin' and not app.has_organization_role(p_org, array['owner']) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;       -- only owners create admins
  insert into app.member_invitations(organization_id, email, role, invited_by_user_id)
  values (p_org, v_email, p_role, app.current_auth_user_id()) returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'member.invited', 'invitation', v_id, jsonb_build_object('role', p_role));
  return v_id;
end $$;

create or replace function app.list_employees(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'employee_number', employee_number,
            'name', first_name || ' ' || last_name, 'work_email', work_email, 'department', department,
            'job_title', job_title, 'status', employment_status) order by employee_number), '[]')
          from app.employees where organization_id = p_org);
end $$;

create or replace function app.create_employee(p_org uuid, p_number text, p_first text, p_last text,
  p_email text, p_phone text default null, p_department text default null, p_title text default null) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_email is null or position('@' in p_email) < 2 then raise exception 'EMAIL_REQUIRED' using errcode = '22023'; end if;
  insert into app.employees(organization_id, employee_number, first_name, last_name, work_email, phone, department, job_title, employment_status)
  values (p_org, trim(p_number), trim(p_first), trim(p_last), lower(trim(p_email)), p_phone, p_department, p_title, 'invited')
  returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'employee.created', 'employee', v_id);
  return v_id;
end $$;

-- Called by the server only after the identity's email is VERIFIED. Links invitations to the account.
create or replace function app.claim_invitations(p_email text) returns integer
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_user text := app.current_auth_user_id(); v_email text := lower(trim(p_email)); v_n integer := 0; r record; v_mid uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  for r in select * from app.member_invitations where email = v_email and status = 'pending' for update loop
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status, invited_by_user_id)
    values (r.organization_id, v_user, v_email, r.role, 'active', r.invited_by_user_id)
    on conflict (organization_id, auth_user_id) do nothing;
    update app.member_invitations set status = 'accepted', accepted_at = now() where id = r.id;
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (r.organization_id, v_user, 'member.joined', 'invitation', r.id, jsonb_build_object('role', r.role));
    v_n := v_n + 1;
  end loop;
  for r in select * from app.employees where lower(work_email) = v_email and auth_user_id is null and employment_status = 'invited' for update loop
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (r.organization_id, v_user, v_email, 'employee', 'active')
    on conflict (organization_id, auth_user_id) do nothing;
    select id into v_mid from app.organization_memberships where organization_id = r.organization_id and auth_user_id = v_user;
    update app.employees set auth_user_id = v_user, membership_id = v_mid, employment_status = 'active', updated_at = now() where id = r.id;
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
    values (r.organization_id, v_user, 'employee.activated', 'employee', r.id);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- ---------- sites, shifts, roster ----------
create or replace function app.list_sites(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor','employee']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'address', address, 'latitude', latitude,
           'longitude', longitude, 'radius_m', geofence_radius_m, 'polygon', geofence_polygon,
           'accuracy_limit_m', accuracy_limit_m, 'status', status) order by name), '[]')
          from app.sites where organization_id = p_org);
end $$;

create or replace function app.create_site(p_org uuid, p_name text, p_address text, p_lat numeric, p_lng numeric,
  p_radius integer, p_accuracy_limit integer default 50) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  insert into app.sites(organization_id, name, address, latitude, longitude, geofence_radius_m, accuracy_limit_m)
  values (p_org, trim(p_name), p_address, p_lat, p_lng, p_radius, p_accuracy_limit) returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'site.created', 'site', v_id);
  return v_id;
end $$;

create or replace function app.create_shift(p_org uuid, p_name text, p_start time, p_end time, p_grace integer default 10) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  insert into app.shifts(organization_id, name, start_local, end_local, crosses_midnight, grace_period_minutes)
  values (p_org, trim(p_name), p_start, p_end, p_end <= p_start, p_grace) returning id into v_id;
  return v_id;
end $$;

create or replace function app.list_shifts(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'start', to_char(start_local,'HH24:MI'),
           'end', to_char(end_local,'HH24:MI'), 'crosses_midnight', crosses_midnight, 'grace', grace_period_minutes) order by start_local), '[]')
          from app.shifts where organization_id = p_org and status = 'active');
end $$;

create or replace function app.assign_shift(p_org uuid, p_employee uuid, p_site uuid, p_shift uuid, p_date date) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor']);
  insert into app.shift_assignments(organization_id, employee_id, site_id, shift_id, work_date, assigned_by_user_id)
  values (p_org, p_employee, p_site, p_shift, p_date, app.current_auth_user_id()) returning id into v_id;
  return v_id;
end $$;

create or replace function app.list_assignments(p_org uuid, p_from date, p_days integer default 7) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'date', a.work_date, 'employee', e.first_name || ' ' || e.last_name,
           'site', s.name, 'shift', sh.name, 'start', to_char(sh.start_local,'HH24:MI'), 'end', to_char(sh.end_local,'HH24:MI'))
           order by a.work_date, e.employee_number), '[]')
          from app.shift_assignments a
          join app.employees e on e.id = a.employee_id and e.organization_id = a.organization_id
          join app.sites s on s.id = a.site_id and s.organization_id = a.organization_id
          join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
          where a.organization_id = p_org and a.work_date >= p_from and a.work_date < p_from + least(greatest(p_days,1),31));
end $$;

-- ---------- attendance ----------
create or replace function app.list_attendance(p_org uuid, p_limit integer default 50, p_only_review boolean default false) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(x order by (x->>'at') desc), '[]') from (
    select jsonb_build_object('id', v.id, 'employee', e.first_name || ' ' || e.last_name, 'employee_number', e.employee_number,
      'event_type', v.event_type, 'status', v.effective_status, 'original_status', v.event_status, 'risk_tier', v.risk_tier,
      'reason_codes', v.reason_codes, 'at', v.server_received_at, 'distance_m', v.distance_m,
      'face_ok', v.face_ok, 'review_decision', v.review_decision, 'review_reason', v.review_reason) as x
    from app.attendance_events_effective v
    join app.employees e on e.id = v.employee_id and e.organization_id = v.organization_id
    where v.organization_id = p_org
      and (not p_only_review or (v.event_status = 'review' and v.effective_status = 'review'))
    order by v.server_received_at desc limit least(greatest(p_limit,1),200)) s);
end $$;

create or replace function app.my_today(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_emp app.employees; o app.organizations; v_a record; v_last record; v_today date;
begin
  select * into v_emp from app.employees where organization_id = p_org and auth_user_id = app.current_auth_user_id() and employment_status = 'active';
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into o from app.organizations where id = p_org;
  v_today := (now() at time zone o.timezone)::date;
  select a.work_date, a.site_id, s.name as site_name, s.latitude, s.longitude, s.geofence_radius_m, sh.name as shift_name,
         to_char(sh.start_local,'HH24:MI') as st, to_char(sh.end_local,'HH24:MI') as en, a.id as assignment_id into v_a
    from app.shift_assignments a join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
    join app.sites s on s.id = a.site_id and s.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;
  select event_type, effective_status, server_received_at into v_last from app.attendance_events_effective
   where employee_id = v_emp.id and organization_id = p_org and event_status <> 'rejected'
     and server_received_at > now() - interval '20 hours' order by seq desc limit 1;
  return jsonb_build_object('employee', jsonb_build_object('name', v_emp.first_name || ' ' || v_emp.last_name, 'number', v_emp.employee_number),
    'organization_status', o.status, 'timezone', o.timezone,
    'shift', case when v_a.assignment_id is null then null else jsonb_build_object('date', v_a.work_date, 'name', v_a.shift_name,
        'start', v_a.st, 'end', v_a.en, 'site', v_a.site_name) end,
    'last_event', case when v_last.event_type is null then null else jsonb_build_object('type', v_last.event_type,
        'status', v_last.effective_status, 'at', v_last.server_received_at) end,
    'clocked_in', coalesce(v_last.event_type in ('clock_in','break_start','break_end'), false),
    'device', (select jsonb_build_object('id', d.id, 'platform', d.platform) from app.devices d
                where d.employee_id = v_emp.id and d.status = 'active'),
    'early_leave', (select jsonb_build_object('id', r.id, 'status', r.status) from app.early_leave_requests r
                where r.employee_id = v_emp.id and r.work_date = v_a.work_date order by r.created_at desc limit 1));
end $$;

create or replace function app.my_attendance(p_org uuid, p_limit integer default 30) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_emp uuid := app.current_employee_id(p_org);
begin
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'event_type', event_type, 'status', effective_status,
            'reason_codes', reason_codes, 'at', server_received_at, 'review_reason', review_reason) order by server_received_at desc), '[]')
          from (select * from app.attendance_events_effective where employee_id = v_emp and organization_id = p_org
                order by server_received_at desc limit least(greatest(p_limit,1),100)) t);
end $$;

create or replace function app.list_early_leave(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_approver boolean := app.has_organization_role(p_org, array['owner','admin','hr_manager','supervisor']);
        v_emp uuid := app.current_employee_id(p_org);
begin
  if not v_approver and v_emp is null then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'employee', e.first_name || ' ' || e.last_name, 'date', r.work_date,
            'reason', r.reason, 'status', r.status, 'decision_reason', r.decision_reason) order by r.created_at desc), '[]')
          from app.early_leave_requests r join app.employees e on e.id = r.employee_id and e.organization_id = r.organization_id
          where r.organization_id = p_org and (v_approver or r.employee_id = v_emp));
end $$;

-- ---------- audit ----------
create or replace function app.list_audit(p_org uuid, p_limit integer default 50) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','auditor']);
  return jsonb_build_object(
    'attendance_chain_ok', app.verify_chain('attendance_events', p_org),
    'audit_chain_ok', app.verify_chain('audit_events', p_org),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('at', created_at, 'action', action, 'target_type', target_type,
               'reason', reason) order by created_at desc), '[]')
               from (select * from app.audit_events where organization_id = p_org order by created_at desc
                     limit least(greatest(p_limit,1),200)) t));
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('require_role','org_overview','start_trial','list_members','invite_member','list_employees',
             'create_employee','claim_invitations','list_sites','create_site','create_shift','list_shifts','assign_shift','list_assignments',
             'list_attendance','my_today','my_attendance','list_early_leave','list_audit')
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
