-- REGISTAFY migration 0013: WebAuthn biometrics (fingerprint / Face ID / Windows Hello),
-- face-capture evidence metadata, reserved slug guard, and management commands.
-- Runtime role continues to receive EXECUTE only (migration 0014); zero table grants.

-- ---------- 1. WebAuthn platform biometric credentials ----------
create table if not exists app.biometric_credentials (
  id uuid primary key default gen_random_uuid(),
  auth_user_id text not null,
  credential_id text not null unique check (length(credential_id) between 16 and 1024),
  public_key_spki text not null check (length(public_key_spki) between 40 and 4096),
  algorithm integer not null check (algorithm in (-7, -257)), -- ES256 (-7) or RS256 (-257)
  sign_count bigint not null default 0 check (sign_count >= 0),
  device_label text not null default 'This device' check (length(trim(device_label)) between 1 and 80),
  transports text[] not null default '{}',
  status text not null default 'active' check (status in ('active', 'revoked')),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists biometric_credentials_user_status
  on app.biometric_credentials(auth_user_id, status);
alter table app.biometric_credentials enable row level security;

create table if not exists app.biometric_challenges (
  id uuid primary key default gen_random_uuid(),
  auth_user_id text not null,
  organization_id uuid references app.organizations(id) on delete restrict,
  challenge text not null unique check (length(challenge) between 24 and 256),
  purpose text not null check (purpose in ('register', 'authenticate', 'clock_in', 'clock_out', 'break_start', 'break_end', 'device_verify')),
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists biometric_challenges_user_created
  on app.biometric_challenges(auth_user_id, created_at desc);
alter table app.biometric_challenges enable row level security;

create table if not exists app.biometric_verifications (
  id uuid primary key default gen_random_uuid(),
  auth_user_id text not null,
  organization_id uuid references app.organizations(id) on delete restrict,
  credential_id uuid not null references app.biometric_credentials(id) on delete restrict,
  purpose text not null check (purpose in ('authenticate', 'clock_in', 'clock_out', 'break_start', 'break_end', 'device_verify')),
  user_verified boolean not null default false,
  verified_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  attendance_event_id uuid
);
create index if not exists biometric_verifications_lookup
  on app.biometric_verifications(auth_user_id, id, consumed_at);
alter table app.biometric_verifications enable row level security;

-- Append-only supplementary evidence attached to attendance events (avoids mutating
-- immutable attendance_events rows and keeps the 16-arg record_attendance_event stable).
create table if not exists app.attendance_evidence (
  attendance_event_id uuid primary key,
  organization_id uuid not null references app.organizations(id) on delete restrict,
  biometric_verification_id uuid references app.biometric_verifications(id) on delete restrict,
  biometric_verified boolean not null default false,
  face_capture_sha256 text check (face_capture_sha256 is null or face_capture_sha256 ~ '^[0-9a-f]{64}$'),
  face_provider text not null default 'none' check (face_provider in ('none', 'web_capture_only', 'external_pad', 'dev_override')),
  created_at timestamptz not null default now(),
  foreign key (attendance_event_id, organization_id)
    references app.attendance_events(id, organization_id) on delete restrict
);
alter table app.attendance_evidence enable row level security;

drop trigger if exists attendance_evidence_immutable on app.attendance_evidence;
create trigger attendance_evidence_immutable
  before update or delete on app.attendance_evidence
  for each row execute function app.reject_immutable_mutation();

create or replace function app.create_biometric_challenge(
  p_challenge text,
  p_purpose text,
  p_org uuid default null
)
returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_id uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if p_challenge is null or length(p_challenge) < 24 or length(p_challenge) > 256 then
    raise exception 'INVALID_CHALLENGE' using errcode = '22023';
  end if;
  if p_purpose not in ('register','authenticate','clock_in','clock_out','break_start','break_end','device_verify') then
    raise exception 'INVALID_PURPOSE' using errcode = '22023';
  end if;
  if (select count(*) from app.biometric_challenges
      where auth_user_id = v_user and created_at > now() - interval '10 minutes') >= 20 then
    raise exception 'RATE_LIMITED' using errcode = '54000';
  end if;
  insert into app.biometric_challenges(auth_user_id, organization_id, challenge, purpose, expires_at)
  values (v_user, p_org, p_challenge, p_purpose, now() + interval '5 minutes')
  returning id into v_id;
  return v_id;
end $$;

create or replace function app.consume_biometric_challenge(
  p_challenge text,
  p_purpose text
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_row app.biometric_challenges;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into v_row from app.biometric_challenges
   where challenge = p_challenge and auth_user_id = v_user and purpose = p_purpose
   for update;
  if not found or v_row.used_at is not null or v_row.expires_at < now() then
    raise exception 'CHALLENGE_INVALID' using errcode = '28000';
  end if;
  update app.biometric_challenges set used_at = now() where id = v_row.id;
  return jsonb_build_object('id', v_row.id, 'organization_id', v_row.organization_id, 'purpose', v_row.purpose);
end $$;

create or replace function app.register_biometric_credential(
  p_credential_id text,
  p_public_key_spki text,
  p_algorithm integer,
  p_device_label text default 'This device',
  p_transports text[] default '{}',
  p_sign_count bigint default 0
)
returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_id uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if (select count(*) from app.biometric_credentials where auth_user_id = v_user and status = 'active') >= 5 then
    raise exception 'CREDENTIAL_LIMIT_REACHED' using errcode = '54000';
  end if;
  insert into app.biometric_credentials(auth_user_id, credential_id, public_key_spki, algorithm, device_label, transports, sign_count)
  values (v_user, p_credential_id, p_public_key_spki, p_algorithm, left(trim(coalesce(nullif(p_device_label,''), 'This device')), 80), coalesce(p_transports, '{}'), greatest(coalesce(p_sign_count, 0), 0))
  returning id into v_id;
  insert into app.audit_events(actor_user_id, action, target_type, target_id, metadata)
  values (v_user, 'biometric.enrolled', 'biometric_credential', v_id, jsonb_build_object('label', left(trim(coalesce(nullif(p_device_label,''), 'This device')), 80)));
  return v_id;
end $$;

create or replace function app.list_my_biometrics()
returns jsonb
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id,
    'credential_id', credential_id,
    'device_label', device_label,
    'transports', transports,
    'status', status,
    'created_at', created_at,
    'last_used_at', last_used_at
  ) order by created_at desc), '[]'::jsonb)
  from app.biometric_credentials
  where auth_user_id = app.current_auth_user_id()
    and status = 'active'
$$;

create or replace function app.get_biometric_credential_for_auth(p_credential_id text)
returns jsonb
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select jsonb_build_object(
    'id', id,
    'credential_id', credential_id,
    'public_key_spki', public_key_spki,
    'algorithm', algorithm,
    'sign_count', sign_count,
    'device_label', device_label
  )
  from app.biometric_credentials
  where auth_user_id = app.current_auth_user_id()
    and credential_id = p_credential_id
    and status = 'active'
  limit 1
$$;

create or replace function app.record_biometric_verification(
  p_credential_uuid uuid,
  p_new_sign_count bigint,
  p_purpose text,
  p_org uuid default null,
  p_user_verified boolean default true
)
returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_cred app.biometric_credentials;
  v_id uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select * into v_cred from app.biometric_credentials
   where id = p_credential_uuid and auth_user_id = v_user and status = 'active' for update;
  if not found then raise exception 'CREDENTIAL_NOT_FOUND' using errcode = '42501'; end if;
  -- Replay protection: when authenticator tracks a nonzero counter, it must strictly increase.
  if v_cred.sign_count > 0 and p_new_sign_count <= v_cred.sign_count then
    raise exception 'SIGN_COUNT_REPLAY' using errcode = '28000';
  end if;
  update app.biometric_credentials
     set sign_count = greatest(p_new_sign_count, sign_count), last_used_at = now()
   where id = v_cred.id;
  insert into app.biometric_verifications(auth_user_id, organization_id, credential_id, purpose, user_verified, expires_at)
  values (v_user, p_org, v_cred.id, p_purpose, coalesce(p_user_verified, false), now() + interval '5 minutes')
  returning id into v_id;
  return v_id;
end $$;

create or replace function app.revoke_my_biometric(p_credential_uuid uuid)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  update app.biometric_credentials
     set status = 'revoked', revoked_at = now()
   where id = p_credential_uuid and auth_user_id = v_user and status = 'active';
  if not found then raise exception 'CREDENTIAL_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.audit_events(actor_user_id, action, target_type, target_id)
  values (v_user, 'biometric.revoked', 'biometric_credential', p_credential_uuid);
end $$;

create or replace function app.attach_attendance_evidence(
  p_org uuid,
  p_event_id uuid,
  p_verification_id uuid default null,
  p_face_capture_sha256 text default null,
  p_face_provider text default 'none'
)
returns boolean
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp uuid := app.current_employee_id(p_org);
  v_ver app.biometric_verifications;
  v_bio_ok boolean := false;
begin
  if v_user is null or v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  if not exists (select 1 from app.attendance_events where id = p_event_id and organization_id = p_org and employee_id = v_emp) then
    raise exception 'EVENT_NOT_FOUND' using errcode = '42501';
  end if;
  if exists (select 1 from app.attendance_evidence where attendance_event_id = p_event_id) then
    return true;
  end if;
  if p_verification_id is not null then
    select * into v_ver from app.biometric_verifications
     where id = p_verification_id
       and auth_user_id = v_user
       and (organization_id is null or organization_id = p_org)
       and consumed_at is null
       and expires_at >= now()
     for update;
    if found and v_ver.user_verified then
      v_bio_ok := true;
      update app.biometric_verifications set consumed_at = now(), attendance_event_id = p_event_id where id = v_ver.id;
    end if;
  end if;
  insert into app.attendance_evidence(attendance_event_id, organization_id, biometric_verification_id, biometric_verified, face_capture_sha256, face_provider)
  values (p_event_id, p_org, case when v_bio_ok then p_verification_id else null end, v_bio_ok, nullif(lower(trim(p_face_capture_sha256)), ''), coalesce(nullif(p_face_provider,''), 'none'));
  return v_bio_ok;
end $$;

-- ---------- 2. Reserved slug guard on organisation creation ----------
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
  v_slug text;
  v_organization_id uuid;
begin
  v_user_id := app.current_auth_user_id();
  if v_user_id is null or length(trim(v_user_id)) = 0 then
    raise exception 'Authentication required' using errcode = '28000';
  end if;
  if p_email is null or length(trim(p_email)) < 5 then
    raise exception 'A verified account email is required' using errcode = '22023';
  end if;
  v_slug := lower(trim(p_slug));
  if v_slug = any(array['admin','api','app','www','workspace','employee','employees','login','signin','sign-in','signup','sign-up','register','support','billing','help','status','auth','mail','static','cdn','root','system','registafy']) then
    raise exception 'RESERVED_SLUG' using errcode = '23505';
  end if;
  if p_timezone is null or not exists (
    select 1 from pg_catalog.pg_timezone_names where name = p_timezone
  ) then
    raise exception 'Invalid organisation timezone' using errcode = '22023';
  end if;

  insert into app.organizations (legal_name, display_name, slug, timezone, status)
  values (trim(p_legal_name), trim(p_display_name), v_slug, p_timezone, 'pending')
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

-- ---------- 3. Additional operational management commands ----------
create or replace function app.activate_organization(p_org uuid) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner']);
  update app.organizations set status = 'active', updated_at = now() where id = p_org and status in ('pending','trial');
  if not found then raise exception 'NOT_ACTIVATABLE' using errcode = '55000'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, app.current_auth_user_id(), 'organization.activated', 'organization', p_org, 'Owner activated workspace');
end $$;

create or replace function app.list_members(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return jsonb_build_object(
   'members', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'email', email, 'role', role, 'status', status) order by role, email), '[]')
               from app.organization_memberships where organization_id = p_org),
   'invitations', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'email', email, 'role', role, 'status', status, 'created_at', created_at) order by created_at desc), '[]')
               from app.member_invitations where organization_id = p_org and status = 'pending'));
end $$;

create or replace function app.revoke_invitation(p_org uuid, p_invitation uuid) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin']);
  update app.member_invitations set status = 'revoked'
   where id = p_invitation and organization_id = p_org and status = 'pending';
  if not found then raise exception 'INVITATION_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'member.invitation_revoked', 'invitation', p_invitation);
end $$;

create or replace function app.update_employee_status(p_org uuid, p_employee uuid, p_status text, p_reason text default null) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_status not in ('invited','active','suspended','on_leave','terminated','archived') then
    raise exception 'INVALID_STATUS' using errcode = '22023';
  end if;
  update app.employees set employment_status = p_status, updated_at = now()
   where id = p_employee and organization_id = p_org;
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason, metadata)
  values (p_org, app.current_auth_user_id(), 'employee.status_updated', 'employee', p_employee, nullif(trim(coalesce(p_reason,'')), ''), jsonb_build_object('status', p_status));
end $$;

create or replace function app.list_devices(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object(
    'id', d.id,
    'employee', e.first_name || ' ' || e.last_name,
    'employee_number', e.employee_number,
    'platform', d.platform,
    'status', d.status,
    'integrity', d.integrity_verdict,
    'activated_at', d.activated_at,
    'last_seen_at', d.last_seen_at,
    'status_reason', d.status_reason
  ) order by d.created_at desc), '[]')
  from app.devices d
  join app.employees e on e.id = d.employee_id and e.organization_id = d.organization_id
  where d.organization_id = p_org);
end $$;

create or replace function app.toggle_site_status(p_org uuid, p_site uuid, p_status text) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_status not in ('active','inactive') then raise exception 'INVALID_STATUS' using errcode = '22023'; end if;
  update app.sites set status = p_status, updated_at = now() where id = p_site and organization_id = p_org;
  if not found then raise exception 'SITE_NOT_FOUND' using errcode = '42501'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'site.status_updated', 'site', p_site, jsonb_build_object('status', p_status));
end $$;

-- Update attendance queries to expose biometric & face-capture evidence metadata.
create or replace function app.list_attendance(p_org uuid, p_limit integer default 50, p_only_review boolean default false) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(x order by (x->>'at') desc), '[]') from (
    select jsonb_build_object('id', v.id, 'employee', e.first_name || ' ' || e.last_name, 'employee_number', e.employee_number,
      'event_type', v.event_type, 'status', v.effective_status, 'original_status', v.event_status, 'risk_tier', v.risk_tier,
      'reason_codes', v.reason_codes, 'at', v.server_received_at, 'distance_m', v.distance_m,
      'face_ok', v.face_ok, 'review_decision', v.review_decision, 'review_reason', v.review_reason,
      'biometric_verified', coalesce(ev.biometric_verified, false),
      'face_capture_sha256', ev.face_capture_sha256,
      'face_provider', coalesce(ev.face_provider, 'none')) as x
    from app.attendance_events_effective v
    join app.employees e on e.id = v.employee_id and e.organization_id = v.organization_id
    left join app.attendance_evidence ev on ev.attendance_event_id = v.id and ev.organization_id = v.organization_id
    where v.organization_id = p_org
      and (not p_only_review or (v.event_status = 'review' and v.effective_status = 'review'))
    order by v.server_received_at desc limit least(greatest(p_limit,1),200)) s);
end $$;

create or replace function app.my_attendance(p_org uuid, p_limit integer default 30) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_emp uuid := app.current_employee_id(p_org);
begin
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'id', t.id, 'event_type', t.event_type, 'status', t.effective_status,
            'reason_codes', t.reason_codes, 'at', t.server_received_at, 'review_reason', t.review_reason,
            'biometric_verified', coalesce(ev.biometric_verified, false),
            'face_capture_sha256', ev.face_capture_sha256
          ) order by t.server_received_at desc), '[]')
          from (select * from app.attendance_events_effective where employee_id = v_emp and organization_id = p_org
                order by server_received_at desc limit least(greatest(p_limit,1),100)) t
          left join app.attendance_evidence ev on ev.attendance_event_id = t.id and ev.organization_id = t.organization_id);
end $$;

-- Check pending invitations/employee rows for the currently signed-in account's verified email.
-- Safe summary without granting access to other tenants.
create or replace function app.pending_invitation_count(p_email text) returns integer
language sql stable security definer set search_path = app, pg_temp set row_security = off as $$
  select (
    (select count(*)::integer from app.member_invitations where email = lower(trim(p_email)) and status = 'pending')
    + (select count(*)::integer from app.employees where lower(work_email) = lower(trim(p_email)) and auth_user_id is null and employment_status = 'invited')
  )
$$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_biometric_challenge','consume_biometric_challenge','register_biometric_credential',
             'list_my_biometrics','get_biometric_credential_for_auth','record_biometric_verification',
             'revoke_my_biometric','attach_attendance_evidence','activate_organization',
             'revoke_invitation','update_employee_status','list_devices','toggle_site_status',
             'pending_invitation_count'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
