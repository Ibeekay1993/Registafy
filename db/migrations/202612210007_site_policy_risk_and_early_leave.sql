-- Site policy (polygon + accuracy rules), risk fields on events, review workflow,
-- and early-leave requests. Keeps your existing append-only model: events are never
-- updated; reviewers add linked attendance_reviews rows.

alter table app.sites
  add column if not exists geofence_polygon jsonb,
  add column if not exists accuracy_limit_m integer not null default 50
    check (accuracy_limit_m between 5 and 500),
  add column if not exists location_max_age_s integer not null default 60
    check (location_max_age_s between 10 and 600);
alter table app.sites drop constraint if exists sites_polygon_shape;
alter table app.sites add constraint sites_polygon_shape check (
  geofence_polygon is null or (jsonb_typeof(geofence_polygon) = 'array'
    and jsonb_array_length(geofence_polygon) between 3 and 200));

alter table app.attendance_events
  add column if not exists risk_tier text check (risk_tier in ('low','medium','high')),
  add column if not exists reason_codes text[] not null default '{}',
  add column if not exists distance_m numeric(10,1),
  add column if not exists device_id uuid,
  add column if not exists face_ok boolean,
  add column if not exists liveness_ok boolean,
  add column if not exists second_factor text check (second_factor in ('qr','nfc')),
  add column if not exists clock_offset_s integer;

create table if not exists app.early_leave_requests (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  employee_id uuid not null,
  work_date date not null,
  reason text not null check (length(trim(reason)) between 3 and 500),
  status text not null default 'pending' check (status in ('pending','approved','declined')),
  decided_by_user_id text,
  decision_reason text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete restrict
);
create index if not exists early_leave_lookup on app.early_leave_requests(employee_id, work_date, status);
alter table app.early_leave_requests enable row level security;
drop policy if exists early_leave_read on app.early_leave_requests;
create policy early_leave_read on app.early_leave_requests for select
using (organization_id = app.current_organization_id()
  and (exists (select 1 from app.employees e where e.id = early_leave_requests.employee_id
        and e.organization_id = early_leave_requests.organization_id
        and e.auth_user_id = app.current_auth_user_id())
       or app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor'])));

create or replace function app.request_early_leave(p_org uuid, p_work_date date, p_reason text)
returns uuid language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare v_emp uuid; v_id uuid;
begin
  v_emp := app.current_employee_id(p_org);
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.early_leave_requests(organization_id, employee_id, work_date, reason)
  values (p_org, v_emp, p_work_date, p_reason) returning id into v_id;
  return v_id;
end $$;

create or replace function app.decide_early_leave(p_org uuid, p_request uuid, p_approve boolean, p_reason text)
returns void language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare v_req app.early_leave_requests; v_actor text := app.current_auth_user_id();
begin
  if not app.has_organization_role(p_org, array['owner','admin','hr_manager','supervisor']) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select * into v_req from app.early_leave_requests
   where id = p_request and organization_id = p_org and status = 'pending' for update;
  if not found then raise exception 'REQUEST_NOT_FOUND' using errcode = '42501'; end if;
  if exists (select 1 from app.employees where id = v_req.employee_id and auth_user_id = v_actor) then
    raise exception 'SELF_APPROVAL_FORBIDDEN' using errcode = '42501'; end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
  update app.early_leave_requests
     set status = case when p_approve then 'approved' else 'declined' end,
         decided_by_user_id = v_actor, decision_reason = trim(p_reason), decided_at = now()
   where id = p_request;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, v_actor, 'early_leave.' || case when p_approve then 'approved' else 'declined' end,
          'early_leave_request', p_request, trim(p_reason));
end $$;

-- Reviewer decision on a flagged event. Reviewer cannot review their own event.
create or replace function app.review_attendance_event(p_org uuid, p_event uuid, p_decision text, p_reason text)
returns uuid language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare v_ev app.attendance_events; v_actor text := app.current_auth_user_id(); v_id uuid;
begin
  if not app.has_organization_role(p_org, array['owner','admin','hr_manager','supervisor']) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select * into v_ev from app.attendance_events where id = p_event and organization_id = p_org;
  if not found then raise exception 'EVENT_NOT_FOUND' using errcode = '42501'; end if;
  if v_ev.event_status <> 'review' then raise exception 'NOT_IN_REVIEW' using errcode = '55000'; end if;
  if exists (select 1 from app.employees where id = v_ev.employee_id and auth_user_id = v_actor) then
    raise exception 'SELF_REVIEW_FORBIDDEN' using errcode = '42501'; end if;
  insert into app.attendance_reviews(organization_id, attendance_event_id, reviewer_user_id, decision, reason)
  values (p_org, p_event, v_actor, p_decision, p_reason) returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, v_actor, 'attendance.reviewed', 'attendance_event', p_event, p_reason);
  return v_id;
end $$;

-- Effective status = latest review decision, else the original server decision.
create or replace view app.attendance_events_effective with (security_invoker = true) as
select e.*, r.decision as review_decision, r.reason as review_reason, r.created_at as reviewed_at,
       case when r.decision = 'accepted' then 'accepted'
            when r.decision = 'rejected' then 'rejected'
            when r.decision = 'correction_requested' then 'review'
            else e.event_status end as effective_status
from app.attendance_events e
left join lateral (select decision, reason, created_at from app.attendance_reviews x
                   where x.attendance_event_id = e.id and x.organization_id = e.organization_id
                   order by created_at desc limit 1) r on true;

revoke all on function app.request_early_leave(uuid, date, text) from public;
revoke all on function app.decide_early_leave(uuid, uuid, boolean, text) from public;
revoke all on function app.review_attendance_event(uuid, uuid, text, text) from public;
