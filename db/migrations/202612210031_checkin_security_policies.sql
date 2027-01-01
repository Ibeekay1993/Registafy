-- REGISTAFY migration 0031: Server-enforced check-in security policies & anti-buddy-punching browser lock.
-- 1. Adds org-level check-in policy columns on app.organization_schedules (creates row lazily on save):
--      proof_policy: 'off' | 'any' (biometric OR live photo) | 'biometric' (WebAuthn only)
--      require_site_geofence: block clock-in if org has no default site boundary linked
--      block_shared_browser: block one browser/phone from clocking in 2 different employees within 20h
-- 2. Stores ONLY SHA-256(browser_token) in app.browser_device_claims (never raw tokens or IPs).

alter table app.organization_schedules
  add column if not exists proof_policy text not null default 'any'
    check (proof_policy in ('off', 'any', 'biometric')),
  add column if not exists require_site_geofence boolean not null default false,
  add column if not exists block_shared_browser boolean not null default true;

create table if not exists app.browser_device_claims (
  organization_id uuid not null references app.organizations(id) on delete restrict,
  browser_hash text not null check (browser_hash ~ '^[0-9a-f]{64}$'),
  employee_id uuid not null,
  last_event_at timestamptz not null default now(),
  primary key (organization_id, browser_hash),
  foreign key (employee_id, organization_id) references app.employees(id, organization_id) on delete cascade
);
create index if not exists browser_device_claims_emp
  on app.browser_device_claims(organization_id, employee_id, last_event_at desc);
alter table app.browser_device_claims enable row level security;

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

create or replace function app.save_checkin_policy(
  p_org uuid,
  p_proof_policy text,
  p_require_site_geofence boolean,
  p_block_shared_browser boolean
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_proof_policy not in ('off', 'any', 'biometric') then
    raise exception 'INVALID_PROOF_POLICY' using errcode = '22023';
  end if;

  insert into app.organization_schedules(
    organization_id, proof_policy, require_site_geofence, block_shared_browser, updated_at
  ) values (
    p_org, p_proof_policy, coalesce(p_require_site_geofence, false), coalesce(p_block_shared_browser, true), now()
  )
  on conflict (organization_id) do update set
    proof_policy = excluded.proof_policy,
    require_site_geofence = excluded.require_site_geofence,
    block_shared_browser = excluded.block_shared_browser,
    updated_at = now();

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'security.checkin_policy_updated', 'organization', p_org,
          jsonb_build_object(
            'proof_policy', p_proof_policy,
            'require_site_geofence', coalesce(p_require_site_geofence, false),
            'block_shared_browser', coalesce(p_block_shared_browser, true)
          ));

  return app.get_checkin_policy(p_org);
end $$;

-- Atomic check-and-claim: prevents a single browser/phone from clocking in 2 different employees within 20 hours.
create or replace function app.check_and_claim_browser(p_org uuid, p_browser_hash text)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp app.employees;
  v_claim app.browser_device_claims;
begin
  if p_browser_hash is null or p_browser_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('allowed', false, 'reason', 'BROWSER_TOKEN_REQUIRED');
  end if;

  select * into v_emp from app.employees
   where organization_id = p_org and auth_user_id = app.current_auth_user_id() and employment_status = 'active';
  if not found then
    raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_org::text || ':' || lower(p_browser_hash), 11));

  select * into v_claim from app.browser_device_claims
   where organization_id = p_org and browser_hash = lower(p_browser_hash)
   for update;

  if found and v_claim.employee_id <> v_emp.id and v_claim.last_event_at > now() - interval '20 hours' then
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (p_org, app.current_auth_user_id(), 'attendance.shared_browser_blocked', 'employee', v_emp.id,
            jsonb_build_object('previous_employee_id', v_claim.employee_id));
    return jsonb_build_object('allowed', false, 'reason', 'SHARED_DEVICE_BLOCKED');
  end if;

  insert into app.browser_device_claims(organization_id, browser_hash, employee_id, last_event_at)
  values (p_org, lower(p_browser_hash), v_emp.id, now())
  on conflict (organization_id, browser_hash) do update set
    employee_id = excluded.employee_id,
    last_event_at = now();

  return jsonb_build_object('allowed', true);
end $$;

-- Check whether a WebAuthn biometric verification belongs to the caller, is unconsumed, and not expired.
create or replace function app.check_biometric_verification_valid(p_org uuid, p_ver_id uuid)
returns boolean
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select exists(
    select 1 from app.biometric_verifications
     where id = p_ver_id
       and auth_user_id = app.current_auth_user_id()
       and (organization_id is null or organization_id = p_org)
       and user_verified = true
       and consumed_at is null
       and expires_at > now()
  )
$$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_checkin_policy','save_checkin_policy','check_and_claim_browser','check_biometric_verification_valid'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
