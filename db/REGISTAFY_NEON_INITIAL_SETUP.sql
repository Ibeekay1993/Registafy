-- REGISTAFY — combined initial Neon setup
-- Combines migrations 002, 003 and 004 in dependency order.
-- Run once in the dedicated Registafy Neon project's SQL Editor as the migration owner.
-- Do NOT run the legacy Supabase migration.
-- Migration 005 remains separate because the registafy_runtime role must exist first.
--
-- IMPORTANT: This script prepares schema, tenant RLS policies, and server-only
-- provisioning functions. It does NOT create the least-privilege runtime role,
-- grant runtime permissions, or activate REGISTAFY_ACCESS_ENABLED.
--
-- Review the script and confirm the target database before execution.

begin;

\n-- ============================================================================\n-- db/migrations/202612210002_neon_core_schema.sql\n-- ============================================================================\n\n-- REGISTAFY Neon PostgreSQL core schema
-- Apply only to the dedicated Registafy Neon project after reviewing this migration.
-- Identity is provided by Neon Managed Auth; auth subject IDs are stored as text.
-- All application data access must pass through authenticated server-side handlers.
-- Do not apply the legacy Supabase migration under supabase/migrations.

create schema if not exists app;

create table if not exists app.organizations (
  id uuid primary key default gen_random_uuid(),
  legal_name text not null check (length(trim(legal_name)) between 2 and 200),
  display_name text not null check (length(trim(display_name)) between 2 and 120),
  slug text not null unique check (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  timezone text not null default 'Africa/Lagos',
  status text not null default 'pending' check (status in ('pending','trial','active','suspended','closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, slug)
);

create table if not exists app.organization_memberships (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  auth_user_id text not null,
  email text not null,
  role text not null check (role in ('owner','admin','hr_manager','supervisor','auditor','employee')),
  status text not null default 'active' check (status in ('invited','active','suspended','revoked')),
  invited_by_user_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, auth_user_id),
  unique (id, organization_id)
);
create index if not exists organization_memberships_user_status
  on app.organization_memberships(auth_user_id, status);
create index if not exists organization_memberships_org_role
  on app.organization_memberships(organization_id, role, status);

create table if not exists app.employees (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  membership_id uuid,
  auth_user_id text,
  employee_number text not null,
  first_name text not null,
  last_name text not null,
  work_email text,
  phone text,
  department text,
  job_title text,
  employment_status text not null default 'invited'
    check (employment_status in ('invited','active','suspended','on_leave','terminated','archived')),
  hired_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, employee_number),
  unique (id, organization_id),
  foreign key (membership_id, organization_id)
    references app.organization_memberships(id, organization_id) on delete restrict
);
create unique index if not exists employees_org_auth_user
  on app.employees(organization_id, auth_user_id) where auth_user_id is not null;
create index if not exists employees_org_status
  on app.employees(organization_id, employment_status);

create table if not exists app.sites (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  name text not null,
  address text,
  latitude numeric(10,7),
  longitude numeric(10,7),
  geofence_radius_m integer check (geofence_radius_m is null or geofence_radius_m between 25 and 5000),
  status text not null default 'active' check (status in ('active','inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, organization_id),
  check ((latitude is null and longitude is null) or
         (latitude between -90 and 90 and longitude between -180 and 180))
);
create index if not exists sites_org_status on app.sites(organization_id, status);

create table if not exists app.shifts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  name text not null,
  start_local time not null,
  end_local time not null,
  crosses_midnight boolean not null default false,
  grace_period_minutes integer not null default 0 check (grace_period_minutes between 0 and 240),
  break_minutes integer not null default 0 check (break_minutes between 0 and 720),
  status text not null default 'active' check (status in ('active','inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, organization_id)
);

create table if not exists app.shift_assignments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  employee_id uuid not null,
  site_id uuid not null,
  shift_id uuid not null,
  work_date date not null,
  assigned_by_user_id text,
  created_at timestamptz not null default now(),
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete restrict,
  foreign key (site_id, organization_id) references app.sites(id, organization_id) on delete restrict,
  foreign key (shift_id, organization_id) references app.shifts(id, organization_id) on delete restrict,
  unique (id, organization_id)
);
create index if not exists shift_assignments_org_date
  on app.shift_assignments(organization_id, work_date);
create index if not exists shift_assignments_employee_date
  on app.shift_assignments(employee_id, work_date desc);

create table if not exists app.attendance_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  employee_id uuid not null,
  site_id uuid,
  shift_assignment_id uuid,
  event_type text not null check (event_type in ('clock_in','clock_out','break_start','break_end')),
  event_status text not null default 'pending' check (event_status in ('pending','accepted','review','rejected')),
  source text not null check (source in ('web','pwa','android','ios','kiosk','admin_adjustment')),
  server_received_at timestamptz not null default now(),
  client_captured_at timestamptz,
  idempotency_key uuid not null,
  latitude numeric(10,7),
  longitude numeric(10,7),
  accuracy_m numeric(8,2),
  location_captured_at timestamptz,
  device_reference text,
  policy_reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_by_user_id text not null,
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete restrict,
  foreign key (site_id, organization_id) references app.sites(id, organization_id) on delete restrict,
  foreign key (shift_assignment_id, organization_id) references app.shift_assignments(id, organization_id) on delete restrict,
  unique (organization_id, idempotency_key),
  unique (id, organization_id),
  check ((latitude is null and longitude is null) or
         (latitude between -90 and 90 and longitude between -180 and 180)),
  check (accuracy_m is null or accuracy_m >= 0)
);
create index if not exists attendance_events_org_received
  on app.attendance_events(organization_id, server_received_at desc);
create index if not exists attendance_events_employee_received
  on app.attendance_events(employee_id, server_received_at desc);
create index if not exists attendance_events_org_status
  on app.attendance_events(organization_id, event_status, server_received_at desc);

create table if not exists app.attendance_reviews (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  attendance_event_id uuid not null,
  reviewer_user_id text not null,
  decision text not null check (decision in ('accepted','rejected','correction_requested')),
  reason text not null check (length(trim(reason)) between 3 and 1000),
  created_at timestamptz not null default now(),
  foreign key (attendance_event_id, organization_id)
    references app.attendance_events(id, organization_id) on delete restrict
);
create index if not exists attendance_reviews_org_created
  on app.attendance_reviews(organization_id, created_at desc);

create table if not exists app.audit_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references app.organizations(id) on delete restrict,
  actor_user_id text,
  action text not null,
  target_type text not null,
  target_id uuid,
  reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_events_org_created
  on app.audit_events(organization_id, created_at desc);

-- Attendance and security audit history is append-only. Corrections are new linked
-- records/review events; an existing event is never silently rewritten or deleted.
create or replace function app.reject_immutable_mutation()
returns trigger language plpgsql as $$
begin
  raise exception 'This record is append-only; create a linked correction or review instead.'
    using errcode = '55000';
end;
$$;

drop trigger if exists attendance_events_immutable on app.attendance_events;
create trigger attendance_events_immutable
  before update or delete on app.attendance_events
  for each row execute function app.reject_immutable_mutation();

drop trigger if exists audit_events_immutable on app.audit_events;
create trigger audit_events_immutable
  before update or delete on app.audit_events
  for each row execute function app.reject_immutable_mutation();

comment on schema app is 'REGISTAFY application data. Access only through authenticated server-side operations.';
comment on table app.attendance_events is 'Append-only server-received attendance evidence; never treat client time or GPS alone as proof.';
comment on table app.organization_memberships is 'Authoritative tenant membership and application role grants; role checks are server-side.';\n\n\n-- ============================================================================\n-- db/migrations/202612210003_neon_tenant_rls.sql\n-- ============================================================================\n\n-- REGISTAFY tenant isolation policies for Neon PostgreSQL.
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
-- be exposed only through verified, role-checked server-side commands.\n\n\n-- ============================================================================\n-- db/migrations/202612210004_organization_provisioning.sql\n-- ============================================================================\n\n-- Server-only organisation provisioning and membership discovery.
-- The caller must verify the Neon Auth JWT and set app.auth_user_id transaction-locally.
-- The authenticated user ID is read from transaction context, never supplied as a body field.

create or replace function app.create_organization(
  p_legal_name text,
  p_display_name text,
  p_slug text,
  p_email text,
  p_timezone text default 'Africa/Lagos'
)
returns uuid
language plpgsql
security definer
set search_path = app, pg_temp
set row_security = off
as $$
declare
  v_user_id text;
  v_organization_id uuid;
begin
  v_user_id := app.current_auth_user_id();
  if v_user_id is null or length(trim(v_user_id)) = 0 then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if p_email is null or length(trim(p_email)) < 5 then
    raise exception 'A verified account email is required' using errcode = '22023';
  end if;

  if p_timezone is null or not exists (
    select 1 from pg_catalog.pg_timezone_names where name = p_timezone
  ) then
    raise exception 'Invalid organisation timezone' using errcode = '22023';
  end if;

  insert into app.organizations (legal_name, display_name, slug, timezone, status)
  values (trim(p_legal_name), trim(p_display_name), lower(trim(p_slug)), p_timezone, 'pending')
  returning id into v_organization_id;

  insert into app.organization_memberships (
    organization_id, auth_user_id, email, role, status
  ) values (
    v_organization_id, v_user_id, lower(trim(p_email)), 'owner', 'active'
  );

  insert into app.audit_events (
    organization_id, actor_user_id, action, target_type, target_id, reason
  ) values (
    v_organization_id, v_user_id, 'organization.created', 'organization',
    v_organization_id, 'Initial organisation provisioning'
  );

  return v_organization_id;
end;
$$;

create or replace function app.list_my_organizations()
returns table (
  organization_id uuid,
  legal_name text,
  display_name text,
  slug text,
  timezone text,
  organization_status text,
  member_role text
)
language sql
stable
security definer
set search_path = app, pg_temp
set row_security = off
as $$
  select o.id, o.legal_name, o.display_name, o.slug, o.timezone, o.status, m.role
  from app.organization_memberships m
  join app.organizations o on o.id = m.organization_id
  where m.auth_user_id = app.current_auth_user_id()
    and m.status = 'active'
  order by o.display_name
$$;

revoke all on function app.create_organization(text, text, text, text, text) from public;
revoke all on function app.list_my_organizations() from public;

commit;
