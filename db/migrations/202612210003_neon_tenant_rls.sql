-- REGISTAFY tenant isolation policies for Neon PostgreSQL.
-- Runtime requests must verify the Neon Auth JWT first, then set these values
-- transaction-locally from verified claims. Never accept them from request JSON.
-- Use a dedicated non-owner runtime DB role; table owners bypass ordinary RLS.

create or replace function app.current_auth_user_id()
returns text language sql stable
as $$ select nullif(current_setting('app.auth_user_id', true), '') $$;

create or replace function app.current_organization_id()
returns uuid language sql stable
as $$ select nullif(current_setting('app.organization_id', true), '')::uuid $$;

create or replace function app.has_organization_role(target_org uuid, allowed_roles text[])
returns boolean
language sql stable security definer
set search_path = app, pg_temp
set row_security = off
as $$
  select exists (
    select 1
    from app.organization_memberships m
    where m.organization_id = target_org
      and m.auth_user_id = app.current_auth_user_id()
      and m.status = 'active'
      and m.role = any(allowed_roles)
  )
$$;

revoke all on function app.current_auth_user_id() from public;
revoke all on function app.current_organization_id() from public;
revoke all on function app.has_organization_role(uuid, text[]) from public;

alter table app.organizations enable row level security;
alter table app.organization_memberships enable row level security;
alter table app.employees enable row level security;
alter table app.sites enable row level security;
alter table app.shifts enable row level security;
alter table app.shift_assignments enable row level security;
alter table app.attendance_events enable row level security;
alter table app.attendance_reviews enable row level security;
alter table app.audit_events enable row level security;

drop policy if exists organization_member_read on app.organizations;
create policy organization_member_read on app.organizations for select
using (
  id = app.current_organization_id()
  and app.has_organization_role(id, array['owner','admin','hr_manager','supervisor','auditor','employee'])
);

drop policy if exists membership_read_self_or_admin on app.organization_memberships;
create policy membership_read_self_or_admin on app.organization_memberships for select
using (
  organization_id = app.current_organization_id()
  and (
    auth_user_id = app.current_auth_user_id()
    or app.has_organization_role(organization_id, array['owner','admin','hr_manager','auditor'])
  )
);

drop policy if exists employees_read_scoped on app.employees;
create policy employees_read_scoped on app.employees for select
using (
  organization_id = app.current_organization_id()
  and (
    auth_user_id = app.current_auth_user_id()
    or app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor'])
  )
);

drop policy if exists employees_manage_hr on app.employees;
create policy employees_insert_hr on app.employees for insert
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']));
create policy employees_update_hr on app.employees for update
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']))
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']));

drop policy if exists sites_read_member on app.sites;
create policy sites_read_member on app.sites for select
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor','employee']));

drop policy if exists sites_manage_hr on app.sites;
create policy sites_insert_hr on app.sites for insert
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']));
create policy sites_update_hr on app.sites for update
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']))
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']));

drop policy if exists shifts_read_member on app.shifts;
create policy shifts_read_member on app.shifts for select
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor','employee']));

drop policy if exists shifts_manage_hr on app.shifts;
create policy shifts_insert_hr on app.shifts for insert
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']));
create policy shifts_update_hr on app.shifts for update
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']))
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager']));

drop policy if exists assignments_read_member on app.shift_assignments;
create policy assignments_read_member on app.shift_assignments for select
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor','employee']));

drop policy if exists assignments_manage_supervisors on app.shift_assignments;
create policy assignments_insert_supervisors on app.shift_assignments for insert
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor']));
create policy assignments_update_supervisors on app.shift_assignments for update
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor']))
with check (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor']));

drop policy if exists attendance_read_scoped on app.attendance_events;
create policy attendance_read_scoped on app.attendance_events for select
using (
  organization_id = app.current_organization_id()
  and (
    exists (
      select 1 from app.employees e
      where e.id = attendance_events.employee_id
        and e.organization_id = attendance_events.organization_id
        and e.auth_user_id = app.current_auth_user_id()
    )
    or app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor'])
  )
);

drop policy if exists reviews_read_reviewers on app.attendance_reviews;
create policy reviews_read_reviewers on app.attendance_reviews for select
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','hr_manager','supervisor','auditor']));

drop policy if exists audit_read_privileged on app.audit_events;
create policy audit_read_privileged on app.audit_events for select
using (organization_id = app.current_organization_id()
  and app.has_organization_role(organization_id, array['owner','admin','auditor']));

-- Deliberately no authenticated-client write policies for memberships,
-- attendance events, attendance reviews or audit events. Those mutations must
-- be exposed only through verified, role-checked server-side commands.
