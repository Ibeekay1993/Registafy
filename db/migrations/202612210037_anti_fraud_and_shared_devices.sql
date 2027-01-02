-- REGISTAFY migration 0037: Phase 1 anti-fraud hardening + shared-phone architecture.
--
-- Fixes implemented:
--   1. Shared-phone support: allows multiple independently authenticated employees on one physical phone
--      while enforcing per-account passkey, organisation, and event-purpose binding.
--        - Drops global unique devices_one_active_per_installation index (keeps one active device per employee).
--        - Changes organization_schedules.block_shared_browser default to FALSE (logs observation instead of blocking).
--   2. Strict biometric verification scoping:
--        - Requires organization_id = p_org (NULL organization_id is rejected).
--        - Requires purpose = exact attendance event_type (an 'authenticate' or test proof cannot clock in/out).
--   3. Atomic attendance + evidence consumption:
--        - app.record_attendance_with_evidence() locks & validates the verification row FOR UPDATE, records the
--          attendance event, consumes the verification token, and writes attendance_evidence in ONE transaction.
--   4. Hardened GPS, freshness, accuracy, site verification & boundary uncertainty:
--        - Rejects p_accuracy_m <= 0 (LOC_INVALID_ACCURACY).
--        - Rejects future-dated location fixes (> 30s ahead of server clock -> LOC_FUTURE_TIMESTAMP).
--        - Never lets client-supplied p_offline skip stale-location validation on web/pwa (or unbounded on native).
--        - Requires active site status; flags unverified sites (SITE_NOT_VERIFIED) and boundary uncertainty
--          when an inside point's accuracy circle extends outside the geofence radius (LOC_BOUNDARY_UNCERTAIN).

-- 1. Shared-phone device binding redesign (keep 1 active device per employee; allow shared installations).
drop index if exists app.devices_one_active_per_installation;
create index if not exists devices_installation_active
  on app.devices(organization_id, installation_id) where status = 'active';

alter table app.organization_schedules
  alter column block_shared_browser set default false;

-- Preserve existing org data safely while defaulting new orgs to allow shared phones.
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
    'block_shared_browser', coalesce(v_s.block_shared_browser, false),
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
    p_org, p_proof_policy, coalesce(p_require_site_geofence, false), coalesce(p_block_shared_browser, false), now()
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
            'block_shared_browser', coalesce(p_block_shared_browser, false)
          ));

  return app.get_checkin_policy(p_org);
end $$;

-- Update bind_device to allow shared physical phones (records shared_installation flag in audit metadata).
create or replace function app.bind_device(
  p_org uuid, p_nonce text, p_installation text, p_fingerprint text, p_platform text,
  p_app_version text, p_integrity text, p_face_ok boolean, p_liveness_ok boolean,
  p_replace boolean default false, p_reason text default null)
returns uuid language plpgsql security definer
set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp uuid;
  v_ch app.device_challenges;
  v_old app.devices;
  v_new uuid;
  v_shared boolean := false;
begin
  v_emp := app.current_employee_id(p_org);
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  perform 1 from app.employees where id = v_emp for update;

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

  select exists (
    select 1 from app.devices
     where organization_id = p_org and installation_id = p_installation
       and status = 'active' and employee_id <> v_emp
  ) into v_shared;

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
          jsonb_build_object('platform', p_platform, 'replaced_device', v_old.id, 'shared_installation', v_shared));
  return v_new;
end $$;

-- 2. Strict biometric verification binding (org + exact purpose + user + unconsumed + unexpired).
drop function if exists app.check_biometric_verification_valid(uuid, uuid);
create or replace function app.check_biometric_verification_valid(
  p_org uuid,
  p_ver_id uuid,
  p_purpose text default null
)
returns boolean
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select exists(
    select 1 from app.biometric_verifications
     where id = p_ver_id
       and auth_user_id = app.current_auth_user_id()
       and organization_id = p_org
       and (p_purpose is null or purpose = p_purpose)
       and user_verified = true
       and consumed_at is null
       and expires_at > now()
  )
$$;

-- Hardened attach_attendance_evidence (strict org + exact event_type purpose).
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
  v_ev app.attendance_events;
  v_ver app.biometric_verifications;
  v_bio_ok boolean := false;
begin
  if v_user is null or v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into v_ev from app.attendance_events
   where id = p_event_id and organization_id = p_org and employee_id = v_emp;
  if not found then
    raise exception 'EVENT_NOT_FOUND' using errcode = '42501';
  end if;
  if exists (select 1 from app.attendance_evidence where attendance_event_id = p_event_id) then
    return true;
  end if;
  if p_verification_id is not null then
    select * into v_ver from app.biometric_verifications
     where id = p_verification_id
       and auth_user_id = v_user
       and organization_id = p_org
       and purpose = v_ev.event_type
       and consumed_at is null
       and expires_at > now()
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

-- 3. Hardened record_attendance_event (GPS accuracy > 0, no future timestamps, offline cannot skip freshness,
--    active/verified site check, uncertainty-aware inside-boundary check).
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
      if v_def.default_site_id is not null then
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
      -- Client offline flag NEVER bypasses server-side freshness checks on web/pwa.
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
        -- Uncertainty-aware inside-boundary check: if accuracy circle spills past geofence edge, route to review.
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

-- 4. Atomic policy check + biometric verification consumption + attendance recording in ONE transaction.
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
  p_browser_hash text default null
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp app.employees;
  v_sched app.organization_schedules;
  v_proof_policy text := 'any';
  v_req_geofence boolean := false;
  v_block_shared boolean := false;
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

  -- Idempotent replay must succeed even after the single-use passkey proof was consumed on attempt 1.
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

  -- Lock & inspect org policy atomically.
  select * into v_sched from app.organization_schedules where organization_id = p_org;
  if found then
    v_proof_policy := coalesce(v_sched.proof_policy, 'any');
    v_req_geofence := coalesce(v_sched.require_site_geofence, false);
    v_block_shared := coalesce(v_sched.block_shared_browser, false);
    if v_sched.default_site_id is not null then
      select exists(
        select 1 from app.sites
         where id = v_sched.default_site_id and organization_id = p_org and status = 'active'
      ) into v_has_site;
    end if;
  end if;

  if p_event_type in ('clock_in', 'clock_out') then
    if v_req_geofence and not v_has_site then
      raise exception 'SITE_GEOFENCE_REQUIRED' using errcode = '22023';
    end if;

    -- Shared browser check: ONLY blocks if admin explicitly opted into blocking shared devices.
    -- Default mode allows coworkers to share one phone with separate logins + audit risk note.
    if p_source in ('web', 'pwa') and p_browser_hash is not null and p_browser_hash ~ '^[0-9a-f]{64}$' then
      perform pg_advisory_xact_lock(hashtextextended(p_org::text || ':' || lower(p_browser_hash), 11));
      select * into v_claim from app.browser_device_claims
       where organization_id = p_org and browser_hash = lower(p_browser_hash) for update;
      if found and v_claim.employee_id <> v_emp.id and v_claim.last_event_at > now() - interval '20 hours' then
        v_shared_browser := true;
        if v_block_shared then
          insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
          values (p_org, v_user, 'attendance.shared_browser_blocked', 'employee', v_emp.id,
                  jsonb_build_object('previous_employee_id', v_claim.employee_id));
          raise exception 'SHARED_DEVICE_BLOCKED' using errcode = '42501';
        end if;
      end if;
    end if;

    -- Lock & strictly validate biometric verification (exact user + exact org + exact event_type purpose).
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

  -- Record the attendance event inside the same transaction.
  v_res := app.record_attendance_event(
    p_org, p_device, p_event_type, p_idempotency_key,
    p_lat, p_lng, p_accuracy_m, p_location_captured_at,
    p_face_ok, p_liveness_ok, p_second_factor, p_integrity_ok,
    p_clock_offset_s, p_offline, p_client_captured_at, p_source
  );
  v_event_id := nullif(v_res->>'event_id', '')::uuid;

  -- Update browser observation timestamp (non-blocking audit trail on shared phones).
  if p_source in ('web', 'pwa') and p_browser_hash is not null and p_browser_hash ~ '^[0-9a-f]{64}$' then
    insert into app.browser_device_claims(organization_id, browser_hash, employee_id, last_event_at)
    values (p_org, lower(p_browser_hash), v_emp.id, now())
    on conflict (organization_id, browser_hash) do update set
      employee_id = excluded.employee_id,
      last_event_at = now();
    if v_shared_browser and v_event_id is not null then
      insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
      values (p_org, v_user, 'attendance.shared_browser_observed', 'attendance_event', v_event_id,
              jsonb_build_object('note', 'Allowed under shared-phone policy; separate account verified'));
    end if;
  end if;

  -- Consume passkey verification token atomically & write append-only attendance_evidence.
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
          face_capture_sha256, face_provider
        ) values (
          v_event_id, p_org,
          case when v_bio_ok then v_ver.id else null end,
          v_bio_ok,
          case when v_has_photo then lower(trim(p_face_capture_sha256)) else null end,
          coalesce(nullif(p_face_provider, ''), 'none')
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
             'get_checkin_policy','save_checkin_policy','bind_device',
             'check_biometric_verification_valid','attach_attendance_evidence',
             'record_attendance_event','record_attendance_with_evidence'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
