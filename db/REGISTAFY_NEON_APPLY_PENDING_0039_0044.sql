-- REGISTAFY pending Neon migrations: 0039, 0040, 0041, 0042, 0043, 0044
-- Run this single file ONCE in Neon SQL Editor (Registafy / production / neondb).

-- ============================================================
-- 202612210039_kyc_lock_roles_sites_shared_block.sql
-- ============================================================
-- REGISTAFY migration 0039: Role-change notifications, assigned office sites,
-- locked Face KYC & passkey credentials with reset requests, hard shared-phone blocking,
-- and face-liveness / match evidence metadata.

-- ---------------------------------------------------------------------------
-- 1. Employee assigned office location (supports multi-branch organisations)
-- ---------------------------------------------------------------------------
alter table app.employees
  add column if not exists assigned_site_id uuid references app.sites(id) on delete set null;

create index if not exists employees_org_assigned_site
  on app.employees(organization_id, assigned_site_id);

drop function if exists app.create_employee(uuid, text, text, text, text, text, text, text);
create or replace function app.create_employee(
  p_org uuid,
  p_number text,
  p_first text,
  p_last text,
  p_email text,
  p_phone text default null,
  p_department text default null,
  p_title text default null,
  p_assigned_site_id uuid default null
)
returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_id uuid;
  v_site_id uuid := null;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_email is null or position('@' in p_email) < 2 then
    raise exception 'EMAIL_REQUIRED' using errcode = '22023';
  end if;
  if p_assigned_site_id is not null then
    select id into v_site_id from app.sites
     where id = p_assigned_site_id and organization_id = p_org;
    if v_site_id is null then
      raise exception 'SITE_NOT_FOUND' using errcode = '22023';
    end if;
  end if;
  insert into app.employees(
    organization_id, employee_number, first_name, last_name, work_email, phone,
    department, job_title, employment_status, assigned_site_id
  ) values (
    p_org, trim(p_number), trim(p_first), trim(p_last), lower(trim(p_email)), p_phone,
    p_department, p_title, 'invited', v_site_id
  )
  returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'employee.created', 'employee', v_id,
          jsonb_build_object('assigned_site_id', v_site_id));
  return v_id;
end $$;

create or replace function app.update_employee_site(
  p_org uuid,
  p_employee_id uuid,
  p_site_id uuid
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_site_id uuid := null;
  v_site_name text := null;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_site_id is not null then
    select id, name into v_site_id, v_site_name from app.sites
     where id = p_site_id and organization_id = p_org;
    if v_site_id is null then
      raise exception 'SITE_NOT_FOUND' using errcode = '22023';
    end if;
  end if;
  update app.employees
     set assigned_site_id = v_site_id, updated_at = now()
   where id = p_employee_id and organization_id = p_org;
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '22023'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'employee.site_updated', 'employee', p_employee_id,
          jsonb_build_object('assigned_site_id', v_site_id, 'site_name', v_site_name));
  return jsonb_build_object('employee_id', p_employee_id, 'assigned_site_id', v_site_id, 'assigned_site_name', v_site_name);
end $$;

create or replace function app.list_employees(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'id', e.id,
            'employee_number', e.employee_number,
            'name', e.first_name || ' ' || e.last_name,
            'work_email', e.work_email,
            'department', e.department,
            'job_title', e.job_title,
            'status', e.employment_status,
            'assigned_site_id', e.assigned_site_id,
            'assigned_site_name', s.name,
            'has_face_kyc', (f.employee_id is not null),
            'passkey_count', coalesce(bc.cnt, 0),
            'invite_sent_at', t.sent_at,
            'invite_sent_via', t.sent_via,
            'invite_expires_at', t.expires_at
          ) order by e.employee_number), '[]')
          from app.employees e
          left join app.sites s on s.id = e.assigned_site_id and s.organization_id = e.organization_id
          left join app.employee_face_profiles f on f.employee_id = e.id and f.organization_id = e.organization_id
          left join lateral (
            select count(*)::integer as cnt
              from app.biometric_credentials c
             where c.auth_user_id = e.auth_user_id and c.status = 'active'
          ) bc on e.auth_user_id is not null
          left join lateral (
            select sent_at, sent_via, expires_at
              from app.invite_tokens it
             where it.organization_id = e.organization_id
               and it.kind = 'employee'
               and it.employee_id = e.id
               and it.revoked_at is null
             order by it.created_at desc
             limit 1
          ) t on true
          where e.organization_id = p_org);
end $$;

-- ---------------------------------------------------------------------------
-- 2. Role changes & in-app dashboard notifications ("You've been upgraded...")
-- ---------------------------------------------------------------------------
create table if not exists app.role_notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  auth_user_id text not null,
  old_role text not null,
  new_role text not null,
  changed_by_user_id text,
  created_at timestamptz not null default now(),
  dismissed_at timestamptz
);
create index if not exists role_notifications_user_open
  on app.role_notifications(organization_id, auth_user_id, created_at desc)
  where dismissed_at is null;
alter table app.role_notifications enable row level security;

create or replace function app.change_member_role(
  p_org uuid,
  p_membership_id uuid,
  p_new_role text
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_actor text := app.current_auth_user_id();
  v_actor_role text;
  v_target app.organization_memberships;
  v_org_name text;
begin
  perform app.require_role(p_org, array['owner','admin']);
  select role into v_actor_role from app.organization_memberships
   where organization_id = p_org and auth_user_id = v_actor and status = 'active';
  if p_new_role not in ('admin','hr_manager','supervisor','auditor','employee') then
    raise exception 'INVALID_ROLE' using errcode = '22023';
  end if;
  if p_new_role = 'admin' and v_actor_role <> 'owner' then
    raise exception 'OWNER_ONLY_ROLE' using errcode = '42501';
  end if;

  select * into v_target from app.organization_memberships
   where id = p_membership_id and organization_id = p_org for update;
  if not found then raise exception 'MEMBER_NOT_FOUND' using errcode = '22023'; end if;
  if v_target.role = 'owner' then raise exception 'CANNOT_CHANGE_OWNER' using errcode = '42501'; end if;
  if v_target.auth_user_id = v_actor then raise exception 'CANNOT_CHANGE_SELF' using errcode = '42501'; end if;
  if v_target.role = 'admin' and v_actor_role <> 'owner' then
    raise exception 'OWNER_ONLY_ROLE' using errcode = '42501';
  end if;

  select display_name into v_org_name from app.organizations where id = p_org;

  if v_target.role = p_new_role then
    return jsonb_build_object(
      'membership_id', v_target.id, 'email', v_target.email,
      'old_role', v_target.role, 'new_role', p_new_role, 'changed', false, 'org_name', v_org_name
    );
  end if;

  update app.organization_memberships
     set role = p_new_role, updated_at = now()
   where id = v_target.id;

  insert into app.role_notifications(organization_id, auth_user_id, old_role, new_role, changed_by_user_id)
  values (p_org, v_target.auth_user_id, v_target.role, p_new_role, v_actor);

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, v_actor, 'member.role_changed', 'organization_membership', v_target.id,
          jsonb_build_object('email', v_target.email, 'old_role', v_target.role, 'new_role', p_new_role));

  return jsonb_build_object(
    'membership_id', v_target.id,
    'email', v_target.email,
    'old_role', v_target.role,
    'new_role', p_new_role,
    'changed', true,
    'org_name', v_org_name
  );
end $$;

create or replace function app.get_my_role_notifications(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', id,
      'old_role', old_role,
      'new_role', new_role,
      'created_at', created_at
    ) order by created_at desc)
    from app.role_notifications
    where organization_id = p_org and auth_user_id = v_user and dismissed_at is null
  ), '[]'::jsonb);
end $$;

create or replace function app.dismiss_role_notification(p_org uuid, p_notification_id uuid)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  update app.role_notifications
     set dismissed_at = now()
   where id = p_notification_id and organization_id = p_org and auth_user_id = v_user;
  return jsonb_build_object('dismissed', true);
end $$;

create or replace function app.list_members(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return jsonb_build_object(
   'members', (select coalesce(jsonb_agg(jsonb_build_object(
               'id', id, 'auth_user_id', auth_user_id, 'email', email, 'role', role, 'status', status
             ) order by role, email), '[]')
               from app.organization_memberships where organization_id = p_org),
   'invitations', (select coalesce(jsonb_agg(jsonb_build_object(
               'id', m.id, 'email', m.email, 'role', m.role, 'status', m.status, 'created_at', m.created_at,
               'invite_sent_at', t.sent_at, 'invite_sent_via', t.sent_via, 'invite_expires_at', t.expires_at
             ) order by m.created_at desc), '[]')
             from app.member_invitations m
             left join lateral (
               select sent_at, sent_via, expires_at
                 from app.invite_tokens it
                where it.organization_id = m.organization_id
                  and it.kind = 'member'
                  and it.member_invitation_id = m.id
                  and it.revoked_at is null
                order by it.created_at desc
                limit 1
             ) t on true
             where m.organization_id = p_org and m.status = 'pending'));
end $$;

-- ---------------------------------------------------------------------------
-- 3. Locked Face KYC + Locked Passkeys + Reset Request Workflow
-- ---------------------------------------------------------------------------
alter table app.employee_face_profiles
  add column if not exists locked boolean not null default true,
  add column if not exists face_descriptor double precision[];

create table if not exists app.biometric_reset_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  employee_id uuid not null,
  auth_user_id text not null,
  kind text not null check (kind in ('face','passkey','both')),
  reason text not null check (length(trim(reason)) between 5 and 500),
  status text not null default 'pending' check (status in ('pending','approved','declined')),
  decided_by_user_id text,
  decided_at timestamptz,
  decision_note text,
  created_at timestamptz not null default now(),
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete cascade
);
create index if not exists bio_reset_org_status
  on app.biometric_reset_requests(organization_id, status, created_at desc);
alter table app.biometric_reset_requests enable row level security;

-- Employee NEVER receives raw reference photo back; only locked status + descriptor for local match check.
create or replace function app.get_my_face_profile(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp_id uuid;
  v_row app.employee_face_profiles;
  v_pending_reset boolean := false;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select id into v_emp_id from app.employees
   where organization_id = p_org and auth_user_id = v_user limit 1;
  if v_emp_id is null then
    return jsonb_build_object('enrolled', false, 'applicable', false, 'locked', false, 'has_pending_reset', false);
  end if;
  select exists(
    select 1 from app.biometric_reset_requests
     where organization_id = p_org and employee_id = v_emp_id and status = 'pending'
  ) into v_pending_reset;
  select * into v_row from app.employee_face_profiles
   where employee_id = v_emp_id and organization_id = p_org;
  if not found then
    return jsonb_build_object('enrolled', false, 'applicable', true, 'locked', false, 'has_pending_reset', v_pending_reset);
  end if;
  return jsonb_build_object(
    'enrolled', true,
    'applicable', true,
    'locked', coalesce(v_row.locked, true),
    'photo_sha256', v_row.photo_sha256,
    'has_descriptor', (v_row.face_descriptor is not null and array_length(v_row.face_descriptor, 1) = 128),
    'face_descriptor', v_row.face_descriptor,
    'consent_at', v_row.consent_at,
    'updated_at', v_row.updated_at,
    'has_pending_reset', v_pending_reset
  );
end $$;

-- First-time KYC enrollment locks the face permanently unless an admin approves a reset.
drop function if exists app.save_my_face_photo(uuid, text, text, boolean);
create or replace function app.save_my_face_photo(
  p_org uuid,
  p_data_url text,
  p_sha256 text,
  p_consent boolean,
  p_descriptor double precision[] default null
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp_id uuid;
  v_existing app.employee_face_profiles;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if coalesce(p_consent, false) is not true then
    raise exception 'CONSENT_REQUIRED' using errcode = '22023';
  end if;
  if p_data_url is null or p_data_url not like 'data:image/jpeg;base64,%' or length(p_data_url) < 200 or length(p_data_url) > 80000 then
    raise exception 'INVALID_PHOTO' using errcode = '22023';
  end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_HASH' using errcode = '22023';
  end if;
  if p_descriptor is not null and array_length(p_descriptor, 1) <> 128 then
    raise exception 'INVALID_DESCRIPTOR' using errcode = '22023';
  end if;

  select id into v_emp_id from app.employees
   where organization_id = p_org and auth_user_id = v_user limit 1;
  if v_emp_id is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;

  select * into v_existing from app.employee_face_profiles
   where employee_id = v_emp_id and organization_id = p_org for update;
  if found and coalesce(v_existing.locked, true) then
    raise exception 'FACE_LOCKED' using errcode = '42501';
  end if;

  insert into app.employee_face_profiles(
    employee_id, organization_id, photo_data_url, photo_sha256,
    face_descriptor, locked, consent_given, consent_at, updated_at
  ) values (
    v_emp_id, p_org, p_data_url, lower(p_sha256),
    p_descriptor, true, true, now(), now()
  )
  on conflict (employee_id) do update set
    photo_data_url = excluded.photo_data_url,
    photo_sha256 = excluded.photo_sha256,
    face_descriptor = excluded.face_descriptor,
    locked = true,
    consent_given = true,
    consent_at = now(),
    updated_at = now();

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, v_user, 'employee.face_kyc_locked', 'employee', v_emp_id,
          jsonb_build_object('sha256', lower(p_sha256), 'has_descriptor', p_descriptor is not null));

  return jsonb_build_object('enrolled', true, 'locked', true, 'photo_sha256', lower(p_sha256), 'updated_at', now());
end $$;

-- Block self-deletion of locked Face KYC.
create or replace function app.delete_my_face_photo(p_org uuid)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  raise exception 'FACE_LOCKED' using errcode = '42501';
end $$;

-- Block self-removal of enrolled device passkeys (must go through admin reset request).
create or replace function app.revoke_my_biometric(p_credential_uuid uuid)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  raise exception 'BIOMETRIC_LOCKED' using errcode = '42501';
end $$;

create or replace function app.request_biometric_reset(
  p_org uuid,
  p_kind text,
  p_reason text
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp_id uuid;
  v_id uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_kind not in ('face','passkey','both') then raise exception 'INVALID_KIND' using errcode = '22023'; end if;
  if p_reason is null or length(trim(p_reason)) < 5 then raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
  select id into v_emp_id from app.employees
   where organization_id = p_org and auth_user_id = v_user limit 1;
  if v_emp_id is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;

  if exists(
    select 1 from app.biometric_reset_requests
     where organization_id = p_org and employee_id = v_emp_id and status = 'pending'
  ) then
    raise exception 'RESET_ALREADY_PENDING' using errcode = '23505';
  end if;

  insert into app.biometric_reset_requests(organization_id, employee_id, auth_user_id, kind, reason)
  values (p_org, v_emp_id, v_user, p_kind, left(trim(p_reason), 500))
  returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason, metadata)
  values (p_org, v_user, 'biometric.reset_requested', 'employee', v_emp_id, left(trim(p_reason), 500),
          jsonb_build_object('request_id', v_id, 'kind', p_kind));

  return jsonb_build_object('id', v_id, 'status', 'pending');
end $$;

create or replace function app.list_biometric_reset_requests(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_is_admin boolean := false;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select exists(
    select 1 from app.organization_memberships
     where organization_id = p_org and auth_user_id = v_user and status = 'active'
       and role in ('owner','admin','hr_manager')
  ) into v_is_admin;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', r.id,
      'employee_id', r.employee_id,
      'employee_name', e.first_name || ' ' || e.last_name,
      'employee_number', e.employee_number,
      'kind', r.kind,
      'reason', r.reason,
      'status', r.status,
      'decision_note', r.decision_note,
      'created_at', r.created_at,
      'decided_at', r.decided_at
    ) order by case when r.status = 'pending' then 0 else 1 end, r.created_at desc)
    from app.biometric_reset_requests r
    join app.employees e on e.id = r.employee_id and e.organization_id = r.organization_id
    where r.organization_id = p_org
      and (v_is_admin or r.auth_user_id = v_user)
  ), '[]'::jsonb);
end $$;

create or replace function app.admin_reset_employee_biometrics(
  p_org uuid,
  p_employee_id uuid,
  p_kind text,
  p_reason text default 'Admin approved reset'
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp app.employees;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_kind not in ('face','passkey','both') then raise exception 'INVALID_KIND' using errcode = '22023'; end if;
  select * into v_emp from app.employees where id = p_employee_id and organization_id = p_org;
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '22023'; end if;

  if p_kind in ('face','both') then
    delete from app.employee_face_profiles where employee_id = p_employee_id and organization_id = p_org;
  end if;
  if p_kind in ('passkey','both') and v_emp.auth_user_id is not null then
    update app.biometric_credentials set status = 'revoked', revoked_at = now()
     where auth_user_id = v_emp.auth_user_id and status = 'active';
  end if;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason, metadata)
  values (p_org, app.current_auth_user_id(), 'biometric.admin_reset', 'employee', p_employee_id,
          left(coalesce(nullif(trim(p_reason), ''), 'Admin reset'), 500),
          jsonb_build_object('kind', p_kind));

  return jsonb_build_object('reset', true, 'kind', p_kind);
end $$;

create or replace function app.decide_biometric_reset_request(
  p_org uuid,
  p_request_id uuid,
  p_approve boolean,
  p_note text default null
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_req app.biometric_reset_requests;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  select * into v_req from app.biometric_reset_requests
   where id = p_request_id and organization_id = p_org and status = 'pending' for update;
  if not found then raise exception 'REQUEST_NOT_FOUND' using errcode = '22023'; end if;

  update app.biometric_reset_requests
     set status = case when p_approve then 'approved' else 'declined' end,
         decided_by_user_id = app.current_auth_user_id(),
         decided_at = now(),
         decision_note = left(coalesce(nullif(trim(p_note), ''), ''), 500)
   where id = v_req.id;

  if p_approve then
    perform app.admin_reset_employee_biometrics(p_org, v_req.employee_id, v_req.kind, coalesce(p_note, 'Approved reset request'));
  end if;

  return jsonb_build_object('id', v_req.id, 'status', case when p_approve then 'approved' else 'declined' end);
end $$;

-- ---------------------------------------------------------------------------
-- 4. Shared-phone HARD BLOCK (reverses default back to TRUE) + Admin Alerts
-- ---------------------------------------------------------------------------
alter table app.organization_schedules
  alter column block_shared_browser set default true;

update app.organization_schedules
   set block_shared_browser = true
 where block_shared_browser = false;

create or replace function app.get_checkin_policy(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_s app.organization_schedules;
  v_has_site boolean := false;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor','employee']);
  select * into v_s from app.organization_schedules where organization_id = p_org;
  if found and v_s.default_site_id is not null then
    select exists(
      select 1 from app.sites
       where id = v_s.default_site_id and organization_id = p_org and status = 'active'
    ) into v_has_site;
  end if;
  return jsonb_build_object(
    'proof_policy', coalesce(v_s.proof_policy, 'any'),
    'require_site_geofence', coalesce(v_s.require_site_geofence, false),
    'block_shared_browser', coalesce(v_s.block_shared_browser, true),
    'has_default_site', v_has_site
  );
end $$;

-- Add face-match / liveness / verification-mode columns on append-only evidence
alter table app.attendance_evidence
  add column if not exists face_match_score numeric(4,3),
  add column if not exists liveness_challenge text,
  add column if not exists verified_mode text;

-- Update my_today to prefer employee.assigned_site_id when no manual shift assignment overrides it.
create or replace function app.my_today(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare
  v_emp app.employees; o app.organizations; v_a record; v_def app.organization_schedules;
  v_site app.sites; v_last record; v_today date; v_dow integer; v_shift jsonb := null;
  v_work_date date;
begin
  select * into v_emp from app.employees where organization_id = p_org and auth_user_id = app.current_auth_user_id() and employment_status = 'active';
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into o from app.organizations where id = p_org;
  v_today := (now() at time zone o.timezone)::date;
  v_dow := extract(isodow from v_today)::integer;
  v_work_date := v_today;

  select a.work_date, a.site_id, s.name as site_name, sh.name as shift_name,
         to_char(sh.start_local,'HH24:MI') as st, to_char(sh.end_local,'HH24:MI') as en, a.id as assignment_id into v_a
    from app.shift_assignments a join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
    join app.sites s on s.id = a.site_id and s.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;

  if v_a.assignment_id is not null then
    v_work_date := v_a.work_date;
    v_shift := jsonb_build_object('date', v_a.work_date, 'name', v_a.shift_name, 'start', v_a.st, 'end', v_a.en, 'site', v_a.site_name, 'auto', false);
  else
    select * into v_def from app.organization_schedules where organization_id = p_org and enabled = true;
    if found and v_dow = any(v_def.work_days) then
      if v_emp.assigned_site_id is not null then
        select * into v_site from app.sites where id = v_emp.assigned_site_id and organization_id = p_org;
      elsif v_def.default_site_id is not null then
        select * into v_site from app.sites where id = v_def.default_site_id and organization_id = p_org;
      end if;
      v_shift := jsonb_build_object(
        'date', v_today,
        'name', v_def.name,
        'start', to_char(v_def.start_local, 'HH24:MI'),
        'end', to_char(v_def.end_local, 'HH24:MI'),
        'site', coalesce(v_site.name, 'Default site'),
        'auto', true
      );
    end if;
  end if;

  select event_type, effective_status, server_received_at into v_last from app.attendance_events_effective
   where employee_id = v_emp.id and organization_id = p_org and event_status <> 'rejected'
     and server_received_at > now() - interval '20 hours' order by seq desc limit 1;

  return jsonb_build_object(
    'employee', jsonb_build_object('name', v_emp.first_name || ' ' || v_emp.last_name, 'number', v_emp.employee_number),
    'organization_status', o.status,
    'timezone', o.timezone,
    'shift', v_shift,
    'last_event', case when v_last.event_type is null then null else jsonb_build_object('type', v_last.event_type, 'status', v_last.effective_status, 'at', v_last.server_received_at) end,
    'clocked_in', coalesce(v_last.event_type in ('clock_in','break_start','break_end'), false),
    'device', (select jsonb_build_object('id', d.id, 'platform', d.platform) from app.devices d where d.employee_id = v_emp.id and d.status = 'active'),
    'early_leave', (select jsonb_build_object('id', r.id, 'status', r.status) from app.early_leave_requests r where r.employee_id = v_emp.id and r.work_date = v_work_date order by r.created_at desc limit 1)
  );
end $$;

-- Update record_attendance_event to prefer employee.assigned_site_id over default_site_id.
create or replace function app.record_attendance_event(
  p_org uuid, p_device uuid, p_event_type text, p_idempotency_key uuid,
  p_lat numeric, p_lng numeric, p_accuracy_m numeric, p_location_captured_at timestamptz,
  p_face_ok boolean, p_liveness_ok boolean,
  p_second_factor text default null, p_integrity_ok boolean default true,
  p_clock_offset_s integer default 0, p_offline boolean default false,
  p_client_captured_at timestamptz default null, p_source text default 'android')
returns jsonb language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp app.employees; v_org app.organizations; v_dev app.devices; v_asg record; v_def app.organization_schedules;
  v_site app.sites; v_prev app.attendance_events; v_existing app.attendance_events; v_now timestamptz := now();
  v_inside boolean; v_edge double precision; v_center_d double precision;
  v_today date; v_dow integer; v_work_date date;
  v_start timestamptz; v_end timestamptz; v_grace integer := 10; v_late_min integer := 0;
  rej text[] := '{}'; hi text[] := '{}'; med text[] := '{}'; info text[] := '{}';
  v_status text; v_tier text; v_codes text[]; v_id uuid; v_dist numeric;
  v_asg_id uuid := null;
  v_is_native boolean := p_source in ('android','ios');
begin
  if p_event_type not in ('clock_in','clock_out','break_start','break_end') then
    raise exception 'INVALID_EVENT_TYPE' using errcode = '22023'; end if;
  if p_source not in ('web','pwa','android','ios','kiosk') then
    raise exception 'INVALID_SOURCE' using errcode = '22023'; end if;
  if p_second_factor is not null and p_second_factor not in ('qr','nfc') then
    raise exception 'INVALID_SECOND_FACTOR' using errcode = '22023'; end if;

  select * into v_emp from app.employees
   where organization_id = p_org and auth_user_id = app.current_auth_user_id() and employment_status = 'active';
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into v_org from app.organizations where id = p_org;
  if v_org.status not in ('trial','active') then raise exception 'ORGANISATION_NOT_ACTIVE' using errcode = '42501'; end if;

  perform pg_advisory_xact_lock(hashtextextended(v_emp.id::text, 7));
  select * into v_existing from app.attendance_events where organization_id = p_org and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.employee_id <> v_emp.id then raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505'; end if;
    return jsonb_build_object(
      'event_id', v_existing.id,
      'status', v_existing.event_status,
      'risk_tier', v_existing.risk_tier,
      'reason_codes', v_existing.reason_codes,
      'late_minutes', v_existing.late_minutes,
      'is_late', v_existing.late_minutes > 0,
      'replayed', true
    );
  end if;

  if v_is_native then
    select * into v_dev from app.devices where id = p_device and organization_id = p_org;
    if not found or v_dev.status <> 'active' or v_dev.employee_id <> v_emp.id then
      rej := array_append(rej, 'DEVICE_NOT_BOUND'::text); v_dev := null;
    else update app.devices set last_seen_at = v_now where id = v_dev.id; end if;
    if p_integrity_ok is not true then rej := array_append(rej, 'DEVICE_INTEGRITY_FAIL'::text); end if;
    if p_face_ok is not true or p_liveness_ok is not true then hi := array_append(hi, 'FACE_FAILED'::text); end if;
  else
    med := array_append(med, 'CHANNEL_WEAK_EVIDENCE'::text);
    if p_face_ok is not true or p_liveness_ok is not true then info := array_append(info, 'FACE_PENDING_PROVIDER'::text); end if;
  end if;

  v_today := (v_now at time zone v_org.timezone)::date;
  v_dow := extract(isodow from v_today)::integer;
  v_work_date := v_today;

  select a.id, a.site_id, a.work_date, sh.start_local, sh.end_local, sh.crosses_midnight,
         coalesce(sh.grace_period_minutes, 10) as grace_period_minutes
    into v_asg
    from app.shift_assignments a join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;

  if found then
    v_asg_id := v_asg.id;
    v_work_date := v_asg.work_date;
    v_grace := v_asg.grace_period_minutes;
    v_start := ((v_asg.work_date + v_asg.start_local) at time zone v_org.timezone);
    v_end := ((v_asg.work_date + case when v_asg.crosses_midnight then 1 else 0 end + v_asg.end_local) at time zone v_org.timezone);
    select * into v_site from app.sites where id = v_asg.site_id and organization_id = p_org;
  else
    select * into v_def from app.organization_schedules where organization_id = p_org and enabled = true;
    if found and v_dow = any(v_def.work_days) then
      v_grace := coalesce(v_def.grace_period_minutes, 10);
      v_start := ((v_today + v_def.start_local) at time zone v_org.timezone);
      v_end := ((v_today + case when v_def.end_local <= v_def.start_local then 1 else 0 end + v_def.end_local) at time zone v_org.timezone);
      if v_emp.assigned_site_id is not null then
        select * into v_site from app.sites where id = v_emp.assigned_site_id and organization_id = p_org;
      elsif v_def.default_site_id is not null then
        select * into v_site from app.sites where id = v_def.default_site_id and organization_id = p_org;
      end if;
    else
      med := array_append(med, 'NO_SCHEDULED_SHIFT'::text);
    end if;
  end if;

  if v_site.id is not null then
    if v_site.status <> 'active' then
      med := array_append(med, 'SITE_INACTIVE'::text);
    end if;
    if v_site.admin_verified is not true then
      med := array_append(med, 'SITE_NOT_VERIFIED'::text);
    end if;

    if p_lat is null or p_lng is null or p_accuracy_m is null or p_location_captured_at is null then
      rej := array_append(rej, 'LOC_MISSING'::text);
    elsif p_accuracy_m <= 0 then
      rej := array_append(rej, 'LOC_INVALID_ACCURACY'::text);
    elsif p_location_captured_at > v_now + interval '30 seconds' then
      rej := array_append(rej, 'LOC_FUTURE_TIMESTAMP'::text);
    else
      if (not v_is_native or not p_offline) and p_location_captured_at < v_now - make_interval(secs => v_site.location_max_age_s) then
        rej := array_append(rej, 'LOC_STALE'::text);
      elsif v_is_native and p_offline and (
        p_location_captured_at < v_now - interval '24 hours'
        or (p_client_captured_at is not null and p_location_captured_at < p_client_captured_at - make_interval(secs => v_site.location_max_age_s))
      ) then
        rej := array_append(rej, 'LOC_STALE'::text);
      end if;

      select inside, boundary_m into v_inside, v_edge from app.site_presence(v_site, p_lat::double precision, p_lng::double precision);
      v_dist := v_edge;
      if v_inside is null then
        med := array_append(med, 'SITE_HAS_NO_GEOFENCE'::text);
      elsif not v_inside and v_edge > p_accuracy_m then
        rej := array_append(rej, 'LOC_OUTSIDE_FENCE'::text);
      elsif p_accuracy_m > v_site.accuracy_limit_m or not v_inside then
        if p_second_factor is null then rej := array_append(rej, 'LOC_LOW_ACCURACY'::text);
        else med := array_append(med, 'LOC_LOW_ACCURACY_SECOND_FACTOR'::text); end if;
      elsif v_inside and v_site.geofence_polygon is null and v_site.latitude is not null and v_site.geofence_radius_m is not null then
        v_center_d := app.haversine_m(v_site.latitude::double precision, v_site.longitude::double precision, p_lat::double precision, p_lng::double precision);
        if (v_center_d + p_accuracy_m::double precision) > v_site.geofence_radius_m then
          med := array_append(med, 'LOC_BOUNDARY_UNCERTAIN'::text);
        end if;
      end if;
    end if;
  end if;

  if abs(coalesce(p_clock_offset_s, 0)) > 300 or
     (not p_offline and p_client_captured_at is not null and abs(extract(epoch from (v_now - p_client_captured_at))) > 300) then
    med := array_append(med, 'TIME_DRIFT'::text); end if;
  if p_offline and p_client_captured_at is not null and v_now - p_client_captured_at > interval '30 minutes' then
    info := array_append(info, 'DELAYED_SYNC'::text); end if;

  select * into v_prev from app.attendance_events
   where employee_id = v_emp.id and organization_id = p_org and event_status <> 'rejected'
     and server_received_at > v_now - interval '20 hours'
   order by seq desc limit 1;
  if p_event_type = 'clock_in' and found and v_prev.event_type in ('clock_in','break_start','break_end') then
    rej := array_append(rej, 'ALREADY_CLOCKED_IN'::text); end if;
  if p_event_type = 'clock_out' and (not found or v_prev.event_type = 'clock_out') then
    rej := array_append(rej, 'NOT_CLOCKED_IN'::text); end if;
  if p_event_type = 'clock_out' and v_end is not null and v_now < v_end and not exists (
       select 1 from app.early_leave_requests r where r.employee_id = v_emp.id and r.organization_id = p_org
         and r.work_date = v_work_date and r.status = 'approved') then
    rej := array_append(rej, 'EARLY_CLOCK_OUT'::text); end if;

  if p_event_type = 'clock_in' and v_start is not null and v_now > v_start + make_interval(mins => v_grace) then
    v_late_min := greatest(1, floor(extract(epoch from (v_now - v_start)) / 60)::integer);
    info := array_append(info, 'LATE_CLOCK_IN'::text);
  end if;

  if array_length(rej,1) > 0 then
    v_status := 'rejected'; v_late_min := 0;
    v_tier := case when rej && array['DEVICE_INTEGRITY_FAIL','DEVICE_NOT_BOUND'] then 'high' else 'medium' end;
  elsif array_length(hi,1) > 0 then v_status := 'review'; v_tier := 'high';
  elsif array_length(med,1) > 0 then v_status := 'review'; v_tier := 'medium';
  else v_status := 'accepted'; v_tier := 'low'; end if;
  v_codes := rej || hi || med || info;

  insert into app.attendance_events(organization_id, employee_id, site_id, shift_assignment_id, event_type, event_status, source,
      client_captured_at, idempotency_key, latitude, longitude, accuracy_m, location_captured_at, device_reference,
      policy_reason, created_by_user_id, risk_tier, reason_codes, distance_m, device_id, face_ok, liveness_ok,
      second_factor, clock_offset_s, late_minutes)
  values (p_org, v_emp.id, v_site.id, v_asg_id, p_event_type, v_status, p_source, p_client_captured_at, p_idempotency_key,
      p_lat, p_lng, p_accuracy_m, p_location_captured_at, p_device::text, array_to_string(v_codes, ','),
      app.current_auth_user_id(), v_tier, v_codes, round(v_dist, 1), v_dev.id, p_face_ok, p_liveness_ok,
      p_second_factor, p_clock_offset_s, v_late_min)
  returning id into v_id;

  if v_status <> 'accepted' then
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (p_org, app.current_auth_user_id(), 'attendance.' || v_status, 'attendance_event', v_id,
            jsonb_build_object('reason_codes', v_codes, 'risk_tier', v_tier, 'late_minutes', v_late_min));
  end if;

  return jsonb_build_object(
    'event_id', v_id,
    'status', v_status,
    'risk_tier', v_tier,
    'reason_codes', v_codes,
    'late_minutes', v_late_min,
    'is_late', v_late_min > 0,
    'grace_minutes', v_grace,
    'server_time', v_now,
    'replayed', false
  );
end $$;

create or replace function app.list_shared_device_alerts(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', id,
      'at', created_at,
      'reason', reason,
      'employee_name', metadata->>'employee_name',
      'employee_number', metadata->>'employee_number',
      'previous_employee_name', metadata->>'previous_employee_name',
      'previous_employee_number', metadata->>'previous_employee_number'
    ) order by created_at desc)
    from (
      select id, created_at, reason, metadata
        from app.audit_events
       where organization_id = p_org
         and action = 'attendance.shared_browser_blocked'
       order by created_at desc
       limit 30
    ) a
  ), '[]'::jsonb);
end $$;

-- Update atomic record_attendance_with_evidence: hard shared-phone block default TRUE +
-- store face_match_score / liveness_challenge / verified_mode + rich fraud audit metadata.
drop function if exists app.record_attendance_with_evidence(uuid,uuid,text,uuid,numeric,numeric,numeric,timestamptz,boolean,boolean,text,boolean,integer,boolean,timestamptz,text,uuid,text,text,text);
create or replace function app.record_attendance_with_evidence(
  p_org uuid,
  p_device uuid,
  p_event_type text,
  p_idempotency_key uuid,
  p_lat numeric,
  p_lng numeric,
  p_accuracy_m numeric,
  p_location_captured_at timestamptz,
  p_face_ok boolean,
  p_liveness_ok boolean,
  p_second_factor text,
  p_integrity_ok boolean,
  p_clock_offset_s integer,
  p_offline boolean,
  p_client_captured_at timestamptz,
  p_source text,
  p_biometric_verification_id uuid default null,
  p_face_capture_sha256 text default null,
  p_face_provider text default 'none',
  p_browser_hash text default null,
  p_face_match_score numeric default null,
  p_liveness_challenge text default null,
  p_verified_mode text default null
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp app.employees;
  v_prev_emp app.employees;
  v_sched app.organization_schedules;
  v_proof_policy text := 'any';
  v_req_geofence boolean := false;
  v_block_shared boolean := true;
  v_has_site boolean := false;
  v_ver app.biometric_verifications;
  v_bio_ok boolean := false;
  v_has_photo boolean := p_face_capture_sha256 is not null and p_face_capture_sha256 ~ '^[0-9a-f]{64}$';
  v_claim app.browser_device_claims;
  v_shared_browser boolean := false;
  v_res jsonb;
  v_event_id uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into v_emp from app.employees
   where organization_id = p_org and auth_user_id = v_user and employment_status = 'active';
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;

  if exists (
    select 1 from app.attendance_events
     where organization_id = p_org and idempotency_key = p_idempotency_key and employee_id = v_emp.id
  ) then
    return app.record_attendance_event(
      p_org, p_device, p_event_type, p_idempotency_key,
      p_lat, p_lng, p_accuracy_m, p_location_captured_at,
      p_face_ok, p_liveness_ok, p_second_factor, p_integrity_ok,
      p_clock_offset_s, p_offline, p_client_captured_at, p_source
    ) || jsonb_build_object('biometric_verified', false, 'shared_device_observed', false);
  end if;

  select * into v_sched from app.organization_schedules where organization_id = p_org;
  if found then
    v_proof_policy := coalesce(v_sched.proof_policy, 'any');
    v_req_geofence := coalesce(v_sched.require_site_geofence, false);
    v_block_shared := coalesce(v_sched.block_shared_browser, true);
    if v_emp.assigned_site_id is not null then
      select exists(
        select 1 from app.sites where id = v_emp.assigned_site_id and organization_id = p_org and status = 'active'
      ) into v_has_site;
    elsif v_sched.default_site_id is not null then
      select exists(
        select 1 from app.sites where id = v_sched.default_site_id and organization_id = p_org and status = 'active'
      ) into v_has_site;
    end if;
  end if;

  if p_event_type in ('clock_in', 'clock_out') then
    if v_req_geofence and not v_has_site then
      raise exception 'SITE_GEOFENCE_REQUIRED' using errcode = '22023';
    end if;

    -- Hard anti-fraud block when the same phone/browser was used by another employee within 20h.
    if p_source in ('web', 'pwa') and p_browser_hash is not null and p_browser_hash ~ '^[0-9a-f]{64}$' then
      perform pg_advisory_xact_lock(hashtextextended(p_org::text || ':' || lower(p_browser_hash), 11));
      select * into v_claim from app.browser_device_claims
       where organization_id = p_org and browser_hash = lower(p_browser_hash) for update;
      if found and v_claim.employee_id <> v_emp.id and v_claim.last_event_at > now() - interval '20 hours' then
        v_shared_browser := true;
        if v_block_shared then
          select * into v_prev_emp from app.employees where id = v_claim.employee_id;
          insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason, metadata)
          values (p_org, v_user, 'attendance.shared_browser_blocked', 'employee', v_emp.id,
                  'Same device spotted â€” blocked by anti-fraud policy',
                  jsonb_build_object(
                    'employee_name', v_emp.first_name || ' ' || v_emp.last_name,
                    'employee_number', v_emp.employee_number,
                    'previous_employee_id', v_claim.employee_id,
                    'previous_employee_name', coalesce(v_prev_emp.first_name || ' ' || v_prev_emp.last_name, 'Another employee'),
                    'previous_employee_number', v_prev_emp.employee_number
                  ));
          raise exception 'SHARED_DEVICE_BLOCKED' using errcode = '42501';
        end if;
      end if;
    end if;

    if p_biometric_verification_id is not null then
      select * into v_ver from app.biometric_verifications
       where id = p_biometric_verification_id
         and auth_user_id = v_user
         and organization_id = p_org
         and purpose = p_event_type
         and consumed_at is null
         and expires_at > now()
       for update;
      if found and v_ver.user_verified then
        v_bio_ok := true;
      end if;
    end if;

    if v_proof_policy = 'biometric' and not v_bio_ok then
      raise exception 'BIOMETRIC_PROOF_REQUIRED' using errcode = '22023';
    end if;
    if v_proof_policy = 'any' and not v_bio_ok and not v_has_photo then
      raise exception 'PROOF_REQUIRED' using errcode = '22023';
    end if;
  end if;

  v_res := app.record_attendance_event(
    p_org, p_device, p_event_type, p_idempotency_key,
    p_lat, p_lng, p_accuracy_m, p_location_captured_at,
    p_face_ok, p_liveness_ok, p_second_factor, p_integrity_ok,
    p_clock_offset_s, p_offline, p_client_captured_at, p_source
  );
  v_event_id := nullif(v_res->>'event_id', '')::uuid;

  if p_source in ('web', 'pwa') and p_browser_hash is not null and p_browser_hash ~ '^[0-9a-f]{64}$' then
    insert into app.browser_device_claims(organization_id, browser_hash, employee_id, last_event_at)
    values (p_org, lower(p_browser_hash), v_emp.id, now())
    on conflict (organization_id, browser_hash) do update set
      employee_id = excluded.employee_id,
      last_event_at = now();
  end if;

  if v_event_id is not null and not coalesce((v_res->>'replayed')::boolean, false) then
    if not exists (select 1 from app.attendance_evidence where attendance_event_id = v_event_id) then
      if v_bio_ok and (v_res->>'status') <> 'rejected' then
        update app.biometric_verifications
           set consumed_at = now(), attendance_event_id = v_event_id
         where id = v_ver.id;
      end if;
      if v_bio_ok or v_has_photo then
        insert into app.attendance_evidence(
          attendance_event_id, organization_id, biometric_verification_id, biometric_verified,
          face_capture_sha256, face_provider, face_match_score, liveness_challenge, verified_mode
        ) values (
          v_event_id, p_org,
          case when v_bio_ok then v_ver.id else null end,
          v_bio_ok,
          case when v_has_photo then lower(trim(p_face_capture_sha256)) else null end,
          coalesce(nullif(p_face_provider, ''), 'none'),
          p_face_match_score,
          left(p_liveness_challenge, 80),
          case when p_verified_mode in ('face','passkey','both') then p_verified_mode
               when v_bio_ok and v_has_photo then 'both'
               when v_bio_ok then 'passkey'
               else 'face' end
        );
      end if;
    end if;
  end if;

  return v_res || jsonb_build_object(
    'biometric_verified', v_bio_ok,
    'shared_device_observed', v_shared_browser
  );
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_employee','update_employee_site','list_employees',
             'change_member_role','get_my_role_notifications','dismiss_role_notification','list_members',
             'get_my_face_profile','save_my_face_photo','delete_my_face_photo','revoke_my_biometric',
             'request_biometric_reset','list_biometric_reset_requests',
             'admin_reset_employee_biometrics','decide_biometric_reset_request',
             'get_checkin_policy','my_today','record_attendance_event','record_attendance_with_evidence','list_shared_device_alerts'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;


-- ============================================================
-- 202612210040_runtime_grants_v16.sql
-- ============================================================
-- REGISTAFY runtime grants v16: EXECUTE-only access for migration 0039 functions.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_employee','update_employee_site','list_employees',
             'change_member_role','get_my_role_notifications','dismiss_role_notification','list_members',
             'get_my_face_profile','save_my_face_photo','delete_my_face_photo','revoke_my_biometric',
             'request_biometric_reset','list_biometric_reset_requests',
             'admin_reset_employee_biometrics','decide_biometric_reset_request',
             'get_checkin_policy','my_today','record_attendance_event','record_attendance_with_evidence','list_shared_device_alerts'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;


-- ============================================================
-- 202612210041_early_leave_upgrade.sql
-- ============================================================
-- REGISTAFY migration 0041: Early leave UX upgrade for employees and organisations.
--   - Adds optional requested_leave_time (HH:MM) so staff specify when they plan to leave.
--   - Allows 'cancelled' status so staff can withdraw pending requests before review.
--   - Allows quick manager approvals with an OPTIONAL note; declining still requires a note (min 3 chars).
--   - Returns rich metadata (employee number, department, email, leave time, timestamps) for clean cards & email alerts.

alter table app.early_leave_requests
  add column if not exists requested_leave_time time;

-- Expand status check constraint to allow 'cancelled'
do $$
declare
  v_name text;
begin
  select c.conname into v_name
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
   where n.nspname = 'app'
     and t.relname = 'early_leave_requests'
     and c.contype = 'c'
     and pg_get_constraintdef(c.oid) ilike '%status%';
  if v_name is not null then
    execute format('alter table app.early_leave_requests drop constraint %I', v_name);
  end if;
end $$;

alter table app.early_leave_requests
  add constraint early_leave_requests_status_check
  check (status in ('pending','approved','declined','cancelled'));

drop function if exists app.request_early_leave(uuid, date, text);
create or replace function app.request_early_leave(
  p_org uuid,
  p_work_date date,
  p_reason text,
  p_leave_time time default null
)
returns jsonb
language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp uuid := app.current_employee_id(p_org);
  v_id uuid;
begin
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED' using errcode = '22023';
  end if;
  if exists (
    select 1 from app.early_leave_requests
     where organization_id = p_org and employee_id = v_emp
       and work_date = p_work_date and status = 'pending'
  ) then
    raise exception 'EARLY_LEAVE_DUPLICATE' using errcode = '23505';
  end if;

  insert into app.early_leave_requests(organization_id, employee_id, work_date, reason, requested_leave_time)
  values (p_org, v_emp, p_work_date, left(trim(p_reason), 500), p_leave_time)
  returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason, metadata)
  values (p_org, app.current_auth_user_id(), 'early_leave.requested', 'early_leave_request', v_id,
          left(trim(p_reason), 500),
          jsonb_build_object('work_date', p_work_date, 'leave_time', to_char(p_leave_time, 'HH24:MI')));

  return jsonb_build_object('id', v_id, 'status', 'pending');
end $$;

create or replace function app.cancel_early_leave(p_org uuid, p_request uuid)
returns jsonb
language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp uuid := app.current_employee_id(p_org);
  v_req app.early_leave_requests;
begin
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into v_req from app.early_leave_requests
   where id = p_request and organization_id = p_org and employee_id = v_emp and status = 'pending'
   for update;
  if not found then raise exception 'REQUEST_NOT_FOUND' using errcode = '22023'; end if;

  update app.early_leave_requests
     set status = 'cancelled', decided_at = now()
   where id = p_request;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'early_leave.cancelled', 'early_leave_request', p_request);

  return jsonb_build_object('id', p_request, 'status', 'cancelled');
end $$;

drop function if exists app.decide_early_leave(uuid, uuid, boolean, text);
create or replace function app.decide_early_leave(
  p_org uuid,
  p_request uuid,
  p_approve boolean,
  p_reason text default null
)
returns jsonb
language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare
  v_req app.early_leave_requests;
  v_emp app.employees;
  v_org_name text;
  v_actor text := app.current_auth_user_id();
  v_note text := nullif(trim(coalesce(p_reason, '')), '');
  v_status text := case when p_approve then 'approved' else 'declined' end;
begin
  if not app.has_organization_role(p_org, array['owner','admin','hr_manager','supervisor']) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  select * into v_req from app.early_leave_requests
   where id = p_request and organization_id = p_org and status = 'pending' for update;
  if not found then raise exception 'REQUEST_NOT_FOUND' using errcode = '42501'; end if;
  select * into v_emp from app.employees where id = v_req.employee_id;
  if v_emp.auth_user_id = v_actor then
    raise exception 'SELF_APPROVAL_FORBIDDEN' using errcode = '42501';
  end if;
  if not p_approve and (v_note is null or length(v_note) < 3) then
    raise exception 'DECLINE_REASON_REQUIRED' using errcode = '22023';
  end if;

  update app.early_leave_requests
     set status = v_status,
         decided_by_user_id = v_actor,
         decision_reason = left(v_note, 500),
         decided_at = now()
   where id = p_request;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, v_actor, 'early_leave.' || v_status, 'early_leave_request', p_request, left(v_note, 500));

  select display_name into v_org_name from app.organizations where id = p_org;

  return jsonb_build_object(
    'id', p_request,
    'status', v_status,
    'employee_email', v_emp.work_email,
    'employee_name', trim(coalesce(v_emp.first_name, '') || ' ' || coalesce(v_emp.last_name, '')),
    'work_date', v_req.work_date,
    'leave_time', to_char(v_req.requested_leave_time, 'HH24:MI'),
    'decision_reason', left(v_note, 500),
    'org_name', v_org_name
  );
end $$;

create or replace function app.list_early_leave(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare
  v_approver boolean := app.has_organization_role(p_org, array['owner','admin','hr_manager','supervisor']);
  v_emp uuid := app.current_employee_id(p_org);
begin
  if not v_approver and v_emp is null then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id,
            'employee', e.first_name || ' ' || e.last_name,
            'employee_number', e.employee_number,
            'department', e.department,
            'date', r.work_date,
            'leave_time', to_char(r.requested_leave_time, 'HH24:MI'),
            'reason', r.reason,
            'status', r.status,
            'decision_reason', r.decision_reason,
            'created_at', r.created_at,
            'decided_at', r.decided_at
          ) order by case when r.status = 'pending' then 0 else 1 end, r.created_at desc), '[]')
          from app.early_leave_requests r
          join app.employees e on e.id = r.employee_id and e.organization_id = r.organization_id
          where r.organization_id = p_org and (v_approver or r.employee_id = v_emp));
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('request_early_leave','cancel_early_leave','decide_early_leave','list_early_leave')
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;


-- ============================================================
-- 202612210042_runtime_grants_v17.sql
-- ============================================================
-- REGISTAFY runtime grants v17: EXECUTE-only access for migration 0041 early leave functions.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('request_early_leave','cancel_early_leave','decide_early_leave','list_early_leave')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;


-- ============================================================
-- 202612210043_location_precheck.sql
-- ============================================================
-- REGISTAFY migration 0043: Read-only server-authoritative location pre-check before face/passkey prompt.
-- Mirrors the exact site resolution & geofence math used inside app.record_attendance_event so
-- employees are stopped immediately when outside the workplace boundary (before scanning face or passkey).
-- NOTE: record_attendance_with_evidence still independently re-validates every coordinate server-side.

create or replace function app.check_my_location(
  p_org uuid,
  p_lat numeric,
  p_lng numeric,
  p_accuracy_m numeric
)
returns jsonb
language plpgsql stable security definer
set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp app.employees;
  v_org app.organizations;
  v_asg record;
  v_def app.organization_schedules;
  v_site app.sites;
  v_today date;
  v_dow integer;
  v_inside boolean;
  v_edge double precision;
  v_center_d double precision;
  v_boundary_uncertain boolean := false;
begin
  select * into v_emp from app.employees
   where organization_id = p_org and auth_user_id = app.current_auth_user_id() and employment_status = 'active';
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;

  if p_lat is null or p_lng is null or p_accuracy_m is null or p_accuracy_m <= 0 then
    return jsonb_build_object(
      'allowed', false,
      'code', 'LOC_INVALID_ACCURACY',
      'message', 'Could not read a valid GPS fix. Try again near a window or outdoors.'
    );
  end if;

  select * into v_org from app.organizations where id = p_org;
  v_today := (now() at time zone v_org.timezone)::date;
  v_dow := extract(isodow from v_today)::integer;

  -- Resolve exact same site precedence as record_attendance_event:
  -- 1) today's assigned shift site -> 2) employee.assigned_site_id -> 3) org default_site_id
  select a.site_id into v_asg
    from app.shift_assignments a
    join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;

  if found and v_asg.site_id is not null then
    select * into v_site from app.sites where id = v_asg.site_id and organization_id = p_org;
  else
    select * into v_def from app.organization_schedules where organization_id = p_org and enabled = true;
    if found and v_dow = any(v_def.work_days) then
      if v_emp.assigned_site_id is not null then
        select * into v_site from app.sites where id = v_emp.assigned_site_id and organization_id = p_org;
      elsif v_def.default_site_id is not null then
        select * into v_site from app.sites where id = v_def.default_site_id and organization_id = p_org;
      end if;
    end if;
  end if;

  if v_site.id is null then
    return jsonb_build_object(
      'allowed', true,
      'has_site', false,
      'code', 'NO_SITE_ASSIGNED',
      'site_name', null,
      'message', 'Location captured (no workplace geofence assigned yet).'
    );
  end if;

  if v_site.status <> 'active' then
    return jsonb_build_object(
      'allowed', false,
      'has_site', true,
      'code', 'SITE_INACTIVE',
      'site_name', v_site.name,
      'message', format('%s is currently disabled. Contact your administrator.', v_site.name)
    );
  end if;

  select inside, boundary_m into v_inside, v_edge
    from app.site_presence(v_site, p_lat::double precision, p_lng::double precision);

  if v_inside is null then
    return jsonb_build_object(
      'allowed', true,
      'has_site', true,
      'code', 'SITE_HAS_NO_GEOFENCE',
      'site_name', v_site.name,
      'message', format('Location captured (%s has no boundary set yet).', v_site.name)
    );
  end if;

  if not v_inside and v_edge > p_accuracy_m then
    return jsonb_build_object(
      'allowed', false,
      'has_site', true,
      'code', 'LOC_OUTSIDE_FENCE',
      'site_name', v_site.name,
      'distance_m', round(v_edge::numeric, 1),
      'accuracy_m', round(p_accuracy_m::numeric, 1),
      'radius_m', v_site.geofence_radius_m,
      'message', format('You are about %s m outside %s. Move inside the workplace boundary to clock in.', round(v_edge::numeric, 0), v_site.name)
    );
  end if;

  if p_accuracy_m > v_site.accuracy_limit_m then
    return jsonb_build_object(
      'allowed', false,
      'has_site', true,
      'code', 'LOC_LOW_ACCURACY',
      'site_name', v_site.name,
      'accuracy_m', round(p_accuracy_m::numeric, 1),
      'accuracy_limit_m', v_site.accuracy_limit_m,
      'message', format('GPS accuracy is too wide (Â±%s m; max allowed Â±%s m). Wait a moment and retry location.', round(p_accuracy_m::numeric, 0), v_site.accuracy_limit_m)
    );
  end if;

  if not v_inside then
    return jsonb_build_object(
      'allowed', false,
      'has_site', true,
      'code', 'LOC_OUTSIDE_FENCE',
      'site_name', v_site.name,
      'distance_m', round(v_edge::numeric, 1),
      'accuracy_m', round(p_accuracy_m::numeric, 1),
      'radius_m', v_site.geofence_radius_m,
      'message', format('You appear outside %s (~%s m from boundary). Move closer to clock in.', v_site.name, round(v_edge::numeric, 0))
    );
  end if;

  if v_inside and v_site.geofence_polygon is null and v_site.latitude is not null and v_site.geofence_radius_m is not null then
    v_center_d := app.haversine_m(v_site.latitude::double precision, v_site.longitude::double precision, p_lat::double precision, p_lng::double precision);
    if (v_center_d + p_accuracy_m::double precision) > v_site.geofence_radius_m then
      v_boundary_uncertain := true;
    end if;
  end if;

  return jsonb_build_object(
    'allowed', true,
    'has_site', true,
    'code', case when v_boundary_uncertain then 'LOC_BOUNDARY_UNCERTAIN' else 'OK' end,
    'site_name', v_site.name,
    'distance_m', 0,
    'accuracy_m', round(p_accuracy_m::numeric, 1),
    'radius_m', v_site.geofence_radius_m,
    'boundary_uncertain', v_boundary_uncertain,
    'message', case
      when v_boundary_uncertain then format('Inside %s (near boundary â€” supervisor may review).', v_site.name)
      else format('Location confirmed at %s.', v_site.name)
    end
  );
end $$;

revoke all on function app.check_my_location(uuid, numeric, numeric, numeric) from public;


-- ============================================================
-- 202612210044_runtime_grants_v18.sql
-- ============================================================
-- REGISTAFY runtime grants v18: EXECUTE-only access for app.check_my_location.
grant execute on function app.check_my_location(uuid, numeric, numeric, numeric) to registafy_runtime;


