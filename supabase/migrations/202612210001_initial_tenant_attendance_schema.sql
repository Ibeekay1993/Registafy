-- Registafy initial tenant-aware schema.
-- Attendance writes are intentionally service-role/API-only; no authenticated INSERT policy is defined.
create extension if not exists pgcrypto;

create table public.tenants (
  id uuid primary key default gen_random_uuid(),
  legal_name text not null,
  display_name text not null,
  slug text not null unique,
  timezone text not null default 'Africa/Lagos',
  status text not null default 'trial' check (status in ('trial','active','suspended','closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.tenant_memberships (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  user_id uuid not null references auth.users(id) on delete restrict,
  role text not null check (role in ('owner','admin','hr_manager','supervisor','auditor','employee')),
  status text not null default 'active' check (status in ('invited','active','suspended','revoked')),
  created_at timestamptz not null default now(),
  unique (tenant_id,user_id),
  unique (id,tenant_id)
);

create table public.employees (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  membership_id uuid,
  employee_number text not null,
  first_name text not null,
  last_name text not null,
  work_email text,
  phone text,
  department text,
  job_title text,
  employment_status text not null default 'invited'
    check (employment_status in ('invited','active','suspended','on_leave','terminated','archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id,employee_number),
  unique (id,tenant_id),
  foreign key (membership_id,tenant_id) references public.tenant_memberships(id,tenant_id) on delete restrict
);

create table public.sites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  name text not null,
  address text,
  latitude numeric(10,7),
  longitude numeric(10,7),
  geofence_radius_m integer check (geofence_radius_m is null or geofence_radius_m between 25 and 5000),
  status text not null default 'active' check (status in ('active','inactive')),
  created_at timestamptz not null default now(),
  unique (id,tenant_id)
);

create table public.shifts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  name text not null,
  start_local time not null,
  end_local time not null,
  grace_period_minutes integer not null default 0 check (grace_period_minutes between 0 and 240),
  break_minutes integer not null default 0 check (break_minutes between 0 and 720),
  status text not null default 'active' check (status in ('active','inactive')),
  created_at timestamptz not null default now(),
  unique (id,tenant_id)
);

create table public.roster_assignments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  employee_id uuid not null,
  site_id uuid not null,
  shift_id uuid not null,
  work_date date not null,
  created_at timestamptz not null default now(),
  foreign key (employee_id,tenant_id) references public.employees(id,tenant_id) on delete restrict,
  foreign key (site_id,tenant_id) references public.sites(id,tenant_id) on delete restrict,
  foreign key (shift_id,tenant_id) references public.shifts(id,tenant_id) on delete restrict,
  unique (employee_id,work_date)
);

create table public.devices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  installation_key_hash text not null,
  platform text not null check (platform in ('android','ios','web')),
  integrity_state text not null default 'unknown' check (integrity_state in ('unknown','verified','limited','blocked')),
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id,installation_key_hash),
  unique (id,tenant_id)
);

create table public.employee_device_bindings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  employee_id uuid not null,
  device_id uuid not null,
  bound_at timestamptz not null default now(),
  released_at timestamptz,
  released_reason text,
  created_by uuid references auth.users(id) on delete restrict,
  foreign key (employee_id,tenant_id) references public.employees(id,tenant_id) on delete restrict,
  foreign key (device_id,tenant_id) references public.devices(id,tenant_id) on delete restrict
);
create unique index one_active_device_per_employee on public.employee_device_bindings(employee_id) where released_at is null;
create unique index one_active_employee_per_device on public.employee_device_bindings(device_id) where released_at is null;

create table public.attendance_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  employee_id uuid not null,
  site_id uuid,
  shift_id uuid,
  event_type text not null check (event_type in ('clock_in','clock_out','break_start','break_end')),
  occurred_at timestamptz not null default now(),
  received_at timestamptz not null default now(),
  source text not null check (source in ('android','ios','pwa','kiosk','admin_adjustment')),
  idempotency_key uuid not null,
  location_latitude numeric(10,7),
  location_longitude numeric(10,7),
  location_accuracy_m numeric(8,2),
  verification_state text not null default 'pending' check (verification_state in ('pending','accepted','review','rejected')),
  policy_reason text,
  device_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  foreign key (employee_id,tenant_id) references public.employees(id,tenant_id) on delete restrict,
  foreign key (site_id,tenant_id) references public.sites(id,tenant_id) on delete restrict,
  foreign key (shift_id,tenant_id) references public.shifts(id,tenant_id) on delete restrict,
  foreign key (device_id,tenant_id) references public.devices(id,tenant_id) on delete restrict,
  unique (tenant_id,idempotency_key),
  unique (id,tenant_id)
);
create index attendance_events_tenant_time on public.attendance_events(tenant_id,occurred_at desc);
create index attendance_events_employee_time on public.attendance_events(employee_id,occurred_at desc);

create table public.attendance_reviews (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete restrict,
  attendance_event_id uuid not null,
  reviewer_user_id uuid not null references auth.users(id) on delete restrict,
  decision text not null check (decision in ('accepted','rejected','correction_requested')),
  reason text not null,
  created_at timestamptz not null default now(),
  foreign key (attendance_event_id,tenant_id) references public.attendance_events(id,tenant_id) on delete restrict
);

create table public.audit_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete restrict,
  actor_user_id uuid references auth.users(id) on delete restrict,
  action text not null,
  target_type text not null,
  target_id uuid,
  reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_events_tenant_time on public.audit_events(tenant_id,created_at desc);

create or replace function public.current_tenant_ids()
returns setof uuid
language sql stable security definer
set search_path = public
set row_security = off
as $$
  select tenant_id from public.tenant_memberships
  where user_id = auth.uid() and status = 'active'
$$;

create or replace function public.has_tenant_role(target_tenant uuid, allowed_roles text[])
returns boolean
language sql stable security definer
set search_path = public
set row_security = off
as $$
  select exists (
    select 1 from public.tenant_memberships
    where tenant_id = target_tenant and user_id = auth.uid()
      and status = 'active' and role = any(allowed_roles)
  )
$$;

alter table public.tenants enable row level security;
alter table public.tenant_memberships enable row level security;
alter table public.employees enable row level security;
alter table public.sites enable row level security;
alter table public.shifts enable row level security;
alter table public.roster_assignments enable row level security;
alter table public.devices enable row level security;
alter table public.employee_device_bindings enable row level security;
alter table public.attendance_events enable row level security;
alter table public.attendance_reviews enable row level security;
alter table public.audit_events enable row level security;

create policy tenant_members_can_read_workspace on public.tenants for select
  using (id in (select public.current_tenant_ids()));
create policy members_can_read_memberships on public.tenant_memberships for select
  using (tenant_id in (select public.current_tenant_ids()));
create policy admins_manage_memberships on public.tenant_memberships for all
  using (public.has_tenant_role(tenant_id,array['owner','admin']))
  with check (public.has_tenant_role(tenant_id,array['owner','admin']));

create policy tenant_staff_read_employees on public.employees for select
  using (tenant_id in (select public.current_tenant_ids()));
create policy tenant_admins_manage_employees on public.employees for all
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager']))
  with check (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager']));

create policy tenant_members_read_sites on public.sites for select
  using (tenant_id in (select public.current_tenant_ids()));
create policy tenant_admins_manage_sites on public.sites for all
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager']))
  with check (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager']));

create policy tenant_members_read_shifts on public.shifts for select
  using (tenant_id in (select public.current_tenant_ids()));
create policy tenant_admins_manage_shifts on public.shifts for all
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager']))
  with check (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager']));

create policy tenant_members_read_rosters on public.roster_assignments for select
  using (tenant_id in (select public.current_tenant_ids()));
create policy tenant_admins_manage_rosters on public.roster_assignments for all
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager','supervisor']))
  with check (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager','supervisor']));

create policy tenant_admins_read_devices on public.devices for select
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager','auditor']));
create policy tenant_admins_read_bindings on public.employee_device_bindings for select
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager','auditor']));

create policy employees_read_own_attendance on public.attendance_events for select
  using (
    tenant_id in (select public.current_tenant_ids())
    and (
      public.has_tenant_role(tenant_id,array['owner','admin','hr_manager','supervisor','auditor'])
      or exists (
        select 1 from public.employees e
        join public.tenant_memberships m on m.id=e.membership_id
        where e.id=attendance_events.employee_id and m.user_id=auth.uid() and m.status='active'
      )
    )
  );
create policy tenant_reviewers_read_reviews on public.attendance_reviews for select
  using (public.has_tenant_role(tenant_id,array['owner','admin','hr_manager','supervisor','auditor']));
create policy tenant_admins_read_audit on public.audit_events for select
  using (tenant_id is not null and public.has_tenant_role(tenant_id,array['owner','admin','auditor']));

-- No client policies for attendance INSERT/UPDATE/DELETE, reviews writes, audit writes,
-- device registration or binding changes. Those operations must go through a trusted
-- server-side function/API using a narrowly scoped service role and explicit validation.
