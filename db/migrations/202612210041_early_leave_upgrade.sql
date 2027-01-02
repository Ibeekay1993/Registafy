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
