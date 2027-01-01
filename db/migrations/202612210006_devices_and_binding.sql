-- REGISTAFY device binding (blueprint section 5): one active device per employee,
-- one active employee per device installation, transactional replacement.
-- Face/liveness and integrity results MUST be verified by the server handler
-- (provider signature, freshness, Play Integrity / App Attest) before these
-- functions are called. The database enforces the uniqueness rules.

create table if not exists app.devices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  employee_id uuid not null,
  installation_id text not null check (length(installation_id) between 16 and 200),
  key_fingerprint text not null check (length(key_fingerprint) between 16 and 200),
  platform text not null check (platform in ('android','ios','pwa')),
  app_version text,
  integrity_verdict text not null check (integrity_verdict in ('pass','weak','fail','unknown')),
  status text not null default 'active' check (status in ('pending','active','suspended','revoked','replaced')),
  status_reason text,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  status_changed_at timestamptz not null default now(),
  last_seen_at timestamptz,
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete restrict,
  unique (id, organization_id)
);
-- The two non-negotiable rules, enforced by the database so races cannot break them.
create unique index if not exists devices_one_active_per_employee
  on app.devices(employee_id) where status = 'active';
create unique index if not exists devices_one_active_per_installation
  on app.devices(installation_id) where status = 'active';
create index if not exists devices_org_status on app.devices(organization_id, status);

create table if not exists app.device_challenges (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  employee_id uuid not null,
  installation_id text not null,
  nonce text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete restrict
);

alter table app.devices enable row level security;
alter table app.device_challenges enable row level security;
drop policy if exists devices_read_scoped on app.devices;
create policy devices_read_scoped on app.devices for select
using (organization_id = app.current_organization_id()
  and (exists (select 1 from app.employees e where e.id = devices.employee_id
         and e.organization_id = devices.organization_id and e.auth_user_id = app.current_auth_user_id())
       or app.has_organization_role(organization_id, array['owner','admin','hr_manager','auditor'])));

-- Resolve the caller's active employee row from verified identity (never from input).
create or replace function app.current_employee_id(p_org uuid)
returns uuid language sql stable security definer
set search_path = app, pg_temp set row_security = off
as $$
  select e.id from app.employees e
  where e.organization_id = p_org and e.auth_user_id = app.current_auth_user_id()
    and e.employment_status = 'active'
$$;
revoke all on function app.current_employee_id(uuid) from public;

create or replace function app.request_device_challenge(p_org uuid, p_installation text)
returns text language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare v_emp uuid; v_nonce text;
begin
  v_emp := app.current_employee_id(p_org);
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  if p_installation is null or length(p_installation) < 16 then
    raise exception 'INVALID_INSTALLATION' using errcode = '22023'; end if;
  -- throttle: at most 5 challenges per employee per 10 minutes
  if (select count(*) from app.device_challenges
      where employee_id = v_emp and created_at > now() - interval '10 minutes') >= 5 then
    raise exception 'RATE_LIMITED' using errcode = '54000'; end if;
  v_nonce := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into app.device_challenges(organization_id, employee_id, installation_id, nonce, expires_at)
  values (p_org, v_emp, p_installation, v_nonce, now() + interval '5 minutes');
  return v_nonce;
end $$;

create or replace function app.bind_device(
  p_org uuid, p_nonce text, p_installation text, p_fingerprint text, p_platform text,
  p_app_version text, p_integrity text, p_face_ok boolean, p_liveness_ok boolean,
  p_replace boolean default false, p_reason text default null)
returns uuid language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare v_emp uuid; v_ch app.device_challenges; v_old app.devices; v_new uuid;
begin
  v_emp := app.current_employee_id(p_org);
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  perform 1 from app.employees where id = v_emp for update;   -- serialise per employee

  select * into v_ch from app.device_challenges
   where nonce = p_nonce and employee_id = v_emp and installation_id = p_installation
   for update;
  if not found or v_ch.used_at is not null or v_ch.expires_at < now() then
    raise exception 'CHALLENGE_INVALID' using errcode = '28000'; end if;
  update app.device_challenges set used_at = now() where id = v_ch.id;

  if coalesce(p_face_ok,false) is not true or coalesce(p_liveness_ok,false) is not true then
    raise exception 'FACE_PROOF_REQUIRED' using errcode = '28000'; end if;
  if p_integrity is distinct from 'pass' then
    raise exception 'INTEGRITY_REQUIRED' using errcode = '28000'; end if;
  if exists (select 1 from app.devices where installation_id = p_installation
             and status = 'active' and employee_id <> v_emp) then
    raise exception 'DEVICE_IN_USE' using errcode = '23505'; end if;

  select * into v_old from app.devices where employee_id = v_emp and status = 'active' for update;
  if found then
    if v_old.installation_id = p_installation then return v_old.id; end if;
    if not p_replace then raise exception 'DEVICE_ALREADY_BOUND' using errcode = '23505'; end if;
    if p_reason is null or length(trim(p_reason)) < 3 then
      raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
    update app.devices set status = 'replaced', status_reason = trim(p_reason),
           status_changed_at = now() where id = v_old.id;
  end if;

  insert into app.devices(organization_id, employee_id, installation_id, key_fingerprint,
                          platform, app_version, integrity_verdict, status, activated_at, last_seen_at)
  values (p_org, v_emp, p_installation, p_fingerprint, p_platform, p_app_version,
          p_integrity, 'active', now(), now())
  returning id into v_new;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason, metadata)
  values (p_org, app.current_auth_user_id(),
          case when v_old.id is null then 'device.bound' else 'device.replaced' end,
          'device', v_new, p_reason,
          jsonb_build_object('platform', p_platform, 'replaced_device', v_old.id));
  return v_new;
end $$;

-- Employee signs out: server releases the binding (clearing local tokens is not enough).
create or replace function app.release_my_device(p_org uuid, p_device uuid)
returns void language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare v_emp uuid;
begin
  v_emp := app.current_employee_id(p_org);
  update app.devices set status = 'revoked', status_reason = 'signed out',
         status_changed_at = now()
   where id = p_device and employee_id = v_emp and organization_id = p_org and status = 'active';
  if not found then raise exception 'DEVICE_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'device.released', 'device', p_device);
end $$;

-- Admin revoke (lost phone, ended employment). Reason is mandatory and audited.
create or replace function app.revoke_device(p_org uuid, p_device uuid, p_reason text)
returns void language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
begin
  if not app.has_organization_role(p_org, array['owner','admin','hr_manager']) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'REASON_REQUIRED' using errcode = '22023'; end if;
  update app.devices set status = 'revoked', status_reason = trim(p_reason), status_changed_at = now()
   where id = p_device and organization_id = p_org and status in ('active','suspended','pending');
  if not found then raise exception 'DEVICE_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, app.current_auth_user_id(), 'device.revoked', 'device', p_device, trim(p_reason));
end $$;

revoke all on function app.request_device_challenge(uuid, text) from public;
revoke all on function app.bind_device(uuid,text,text,text,text,text,text,boolean,boolean,boolean,text) from public;
revoke all on function app.release_my_device(uuid, uuid) from public;
revoke all on function app.revoke_device(uuid, uuid, text) from public;
