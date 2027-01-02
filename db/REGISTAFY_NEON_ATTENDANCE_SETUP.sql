-- REGISTAFY full attendance, workspace, biometrics, face profiles, late tracking, security policies, invites, 7-day codes & rotation.

begin;

-- ========================================================================
-- db/migrations/202612210006_devices_and_binding.sql
-- ========================================================================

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

-- ========================================================================
-- db/migrations/202612210007_site_policy_risk_and_early_leave.sql
-- ========================================================================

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

-- ========================================================================
-- db/migrations/202612210008_tamper_evident_chain.sql
-- ========================================================================

-- Tamper-evident hash chain (blueprint 6.5) on attendance events and audit events.
-- Each row stores the hash of the previous row in the same organisation plus its own
-- content. Changing or deleting any old row breaks verification.

alter table app.attendance_events
  add column if not exists seq bigint generated always as identity,
  add column if not exists prev_hash text, add column if not exists hash text;
alter table app.audit_events
  add column if not exists seq bigint generated always as identity,
  add column if not exists prev_hash text, add column if not exists hash text;

create or replace function app.chain_hash() returns trigger
language plpgsql set timezone = 'UTC' set search_path = app, pg_temp
as $$
declare v_prev text; v_key uuid := coalesce(NEW.organization_id, '00000000-0000-0000-0000-000000000000'::uuid);
begin
  perform pg_advisory_xact_lock(hashtextextended(TG_TABLE_NAME || v_key::text, 0));
  execute format('select hash from app.%I where coalesce(organization_id, %L::uuid) = $1 and hash is not null order by seq desc limit 1',
                 TG_TABLE_NAME, '00000000-0000-0000-0000-000000000000') into v_prev using v_key;
  NEW.prev_hash := coalesce(v_prev, 'GENESIS');
  NEW.hash := encode(sha256(convert_to(NEW.prev_hash || (to_jsonb(NEW) - 'hash' - 'prev_hash')::text, 'UTF8')), 'hex');
  return NEW;
end $$;

drop trigger if exists attendance_events_chain on app.attendance_events;
create trigger attendance_events_chain before insert on app.attendance_events
  for each row execute function app.chain_hash();
drop trigger if exists audit_events_chain on app.audit_events;
create trigger audit_events_chain before insert on app.audit_events
  for each row execute function app.chain_hash();

create or replace function app.verify_chain(p_table text, p_org uuid)
returns boolean language plpgsql stable set timezone = 'UTC' set search_path = app, pg_temp
as $$
declare r record; v_prev text := null; v_expected text; v_key uuid := coalesce(p_org, '00000000-0000-0000-0000-000000000000'::uuid);
begin
  if p_table not in ('attendance_events','audit_events') then raise exception 'unsupported table'; end if;
  for r in execute format('select to_jsonb(t) as j from app.%I t where coalesce(t.organization_id, %L::uuid) = $1 and t.hash is not null order by t.seq',
                          p_table, '00000000-0000-0000-0000-000000000000') using v_key loop
    v_expected := encode(sha256(convert_to(
      coalesce(v_prev, 'GENESIS') || ((r.j - 'hash' - 'prev_hash')::text), 'UTF8')), 'hex');
    if (r.j->>'prev_hash') is distinct from coalesce(v_prev, 'GENESIS') or (r.j->>'hash') <> v_expected then
      return false; end if;
    v_prev := r.j->>'hash';
  end loop;
  return true;
end $$;
revoke all on function app.verify_chain(text, uuid) from public;

-- ========================================================================
-- db/migrations/202612210009_attendance_command.sql
-- ========================================================================

-- Server-authoritative attendance command (decisions D-011, D-012, D-013, D-016).
-- The client sends evidence; this function decides. It never trusts client time or GPS alone.
-- face_ok / liveness_ok / integrity_ok / second_factor MUST be set only by the server
-- handler after verifying the provider result, Play Integrity / App Attest token and
-- the rotating QR/NFC token. Rejected attempts are recorded too (append-only evidence).

create or replace function app.haversine_m(lat1 double precision, lng1 double precision,
                                           lat2 double precision, lng2 double precision)
returns double precision language sql immutable parallel safe as $$
  select 2 * 6371000 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)))
$$;

-- Returns (inside, boundary_distance_m). boundary_distance_m is 0 when inside, else metres to the edge.
create or replace function app.site_presence(p_site app.sites, p_lat double precision, p_lng double precision,
                                             out inside boolean, out boundary_m double precision)
language plpgsql immutable as $$
declare n int; i int; j int; xi double precision; yi double precision; xj double precision; yj double precision;
        px double precision; py double precision; sx double precision; sy double precision; qx double precision; qy double precision;
        dx double precision; dy double precision; t double precision; d double precision; best double precision := 1e12;
        k double precision := 111320; kx double precision;
begin
  if p_site.geofence_polygon is not null then
    n := jsonb_array_length(p_site.geofence_polygon);
    kx := k * cos(radians(p_lat));
    px := 0; py := 0;                       -- local metre frame centred on the point
    inside := false; j := n - 1;
    for i in 0 .. n - 1 loop
      yi := ((p_site.geofence_polygon->i->>0)::double precision - p_lat) * k;
      xi := ((p_site.geofence_polygon->i->>1)::double precision - p_lng) * kx;
      yj := ((p_site.geofence_polygon->j->>0)::double precision - p_lat) * k;
      xj := ((p_site.geofence_polygon->j->>1)::double precision - p_lng) * kx;
      if ((yi > py) <> (yj > py)) and (px < (xj - xi) * (py - yi) / (yj - yi) + xi) then inside := not inside; end if;
      sx := xj; sy := yj; qx := xi; qy := yi; dx := qx - sx; dy := qy - sy;
      t := case when dx = 0 and dy = 0 then 0 else greatest(0, least(1, ((px - sx) * dx + (py - sy) * dy) / (dx*dx + dy*dy))) end;
      d := sqrt(power(sx + t*dx - px, 2) + power(sy + t*dy - py, 2));
      if d < best then best := d; end if;
      j := i;
    end loop;
    boundary_m := case when inside then 0 else best end;
  elsif p_site.latitude is not null and p_site.geofence_radius_m is not null then
    d := app.haversine_m(p_site.latitude::double precision, p_site.longitude::double precision, p_lat, p_lng);
    inside := d <= p_site.geofence_radius_m;
    boundary_m := case when inside then 0 else d - p_site.geofence_radius_m end;
  else
    inside := null; boundary_m := null;
  end if;
end $$;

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
  v_emp app.employees; v_org app.organizations; v_dev app.devices; v_asg record; v_site app.sites;
  v_prev app.attendance_events; v_existing app.attendance_events; v_now timestamptz := now();
  v_inside boolean; v_edge double precision; v_today date; v_start timestamptz; v_end timestamptz;
  rej text[] := '{}'; hi text[] := '{}'; med text[] := '{}'; info text[] := '{}';
  v_status text; v_tier text; v_codes text[]; v_id uuid; v_dist numeric;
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

  perform pg_advisory_xact_lock(hashtextextended(v_emp.id::text, 7));       -- serialise per employee
  select * into v_existing from app.attendance_events where organization_id = p_org and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.employee_id <> v_emp.id then raise exception 'IDEMPOTENCY_CONFLICT' using errcode = '23505'; end if;
    return jsonb_build_object('event_id', v_existing.id, 'status', v_existing.event_status,
      'risk_tier', v_existing.risk_tier, 'reason_codes', v_existing.reason_codes, 'replayed', true);
  end if;

  -- device
  if p_source in ('android','ios') then
    select * into v_dev from app.devices where id = p_device and organization_id = p_org;
    if not found or v_dev.status <> 'active' or v_dev.employee_id <> v_emp.id then
      rej := array_append(rej, 'DEVICE_NOT_BOUND'::text); v_dev := null;
    else update app.devices set last_seen_at = v_now where id = v_dev.id; end if;
  else
    med := array_append(med, 'CHANNEL_WEAK_EVIDENCE'::text);
  end if;
  if p_integrity_ok is not true then rej := array_append(rej, 'DEVICE_INTEGRITY_FAIL'::text); end if;
  if p_face_ok is not true or p_liveness_ok is not true then hi := array_append(hi, 'FACE_FAILED'::text); end if;

  -- shift and site (supports overnight shifts)
  v_today := (v_now at time zone v_org.timezone)::date;
  select a.id, a.site_id, a.work_date, sh.start_local, sh.end_local, sh.crosses_midnight into v_asg
    from app.shift_assignments a join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;
  if not found then
    med := array_append(med, 'NO_SCHEDULED_SHIFT'::text);
  else
    v_start := ((v_asg.work_date + v_asg.start_local) at time zone v_org.timezone);
    v_end := ((v_asg.work_date + case when v_asg.crosses_midnight then 1 else 0 end + v_asg.end_local) at time zone v_org.timezone);
    select * into v_site from app.sites where id = v_asg.site_id and organization_id = p_org;
  end if;

  -- location (server decides; outside the boundary is blocked, never "approved by QR")
  if v_site.id is not null then
    if p_lat is null or p_lng is null or p_accuracy_m is null or p_location_captured_at is null then
      rej := array_append(rej, 'LOC_MISSING'::text);
    else
      select inside, boundary_m into v_inside, v_edge from app.site_presence(v_site, p_lat::double precision, p_lng::double precision);
      v_dist := v_edge;
      if v_inside is null then med := array_append(med, 'SITE_HAS_NO_GEOFENCE'::text);
      elsif not p_offline and p_location_captured_at < v_now - make_interval(secs => v_site.location_max_age_s) then
        rej := array_append(rej, 'LOC_STALE'::text);
      elsif not v_inside and v_edge > p_accuracy_m then rej := array_append(rej, 'LOC_OUTSIDE_FENCE'::text);
      elsif p_accuracy_m > v_site.accuracy_limit_m or not v_inside then
        if p_second_factor is null then rej := array_append(rej, 'LOC_LOW_ACCURACY'::text);
        else med := array_append(med, 'LOC_LOW_ACCURACY_SECOND_FACTOR'::text); end if;
      end if;
    end if;
  end if;

  -- time integrity
  if abs(coalesce(p_clock_offset_s, 0)) > 300 or
     (not p_offline and p_client_captured_at is not null and abs(extract(epoch from (v_now - p_client_captured_at))) > 300) then
    med := array_append(med, 'TIME_DRIFT'::text); end if;
  if p_offline and p_client_captured_at is not null and v_now - p_client_captured_at > interval '30 minutes' then
    info := array_append(info, 'DELAYED_SYNC'::text); end if;

  -- sequence rules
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
         and r.work_date = v_asg.work_date and r.status = 'approved') then
    rej := array_append(rej, 'EARLY_CLOCK_OUT'::text); end if;

  if array_length(rej,1) > 0 then
    v_status := 'rejected'; v_tier := case when rej && array['DEVICE_INTEGRITY_FAIL','DEVICE_NOT_BOUND'] then 'high' else 'medium' end;
  elsif array_length(hi,1) > 0 then v_status := 'review'; v_tier := 'high';
  elsif array_length(med,1) > 0 then v_status := 'review'; v_tier := 'medium';
  else v_status := 'accepted'; v_tier := 'low'; end if;
  v_codes := rej || hi || med || info;

  insert into app.attendance_events(organization_id, employee_id, site_id, shift_assignment_id, event_type, event_status, source,
      client_captured_at, idempotency_key, latitude, longitude, accuracy_m, location_captured_at, device_reference,
      policy_reason, created_by_user_id, risk_tier, reason_codes, distance_m, device_id, face_ok, liveness_ok,
      second_factor, clock_offset_s)
  values (p_org, v_emp.id, v_site.id, v_asg.id, p_event_type, v_status, p_source, p_client_captured_at, p_idempotency_key,
      p_lat, p_lng, p_accuracy_m, p_location_captured_at, p_device::text, array_to_string(v_codes, ','),
      app.current_auth_user_id(), v_tier, v_codes, round(v_dist, 1), v_dev.id, p_face_ok, p_liveness_ok,
      p_second_factor, p_clock_offset_s)
  returning id into v_id;

  if v_status <> 'accepted' then
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (p_org, app.current_auth_user_id(), 'attendance.' || v_status, 'attendance_event', v_id,
            jsonb_build_object('reason_codes', v_codes, 'risk_tier', v_tier));
  end if;
  return jsonb_build_object('event_id', v_id, 'status', v_status, 'risk_tier', v_tier, 'reason_codes', v_codes,
                            'server_time', v_now, 'replayed', false);
end $$;
revoke all on function app.record_attendance_event(uuid,uuid,text,uuid,numeric,numeric,numeric,timestamptz,boolean,boolean,text,boolean,integer,boolean,timestamptz,text) from public;

-- ========================================================================
-- db/migrations/202612210011_workspace_commands.sql
-- ========================================================================

-- Role-gated read and write commands that power every role's pages.
-- Same rules as before: the runtime role gets EXECUTE only (migration 012), identity comes from
-- app.auth_user_id set by the verified server handler, and each command checks the caller's role.

-- The effective-status view from migration 007 was created before the hash-chain columns existed
-- (e.* is expanded at creation time). Recreate it so it includes seq, prev_hash and hash.
drop view if exists app.attendance_events_effective;
create view app.attendance_events_effective with (security_invoker = true) as
select e.*, r.decision as review_decision, r.reason as review_reason, r.created_at as reviewed_at,
       case when r.decision = 'accepted' then 'accepted'
            when r.decision = 'rejected' then 'rejected'
            when r.decision = 'correction_requested' then 'review'
            else e.event_status end as effective_status
from app.attendance_events e
left join lateral (select decision, reason, created_at from app.attendance_reviews x
                   where x.attendance_event_id = e.id and x.organization_id = e.organization_id
                   order by created_at desc limit 1) r on true;

create table if not exists app.member_invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  email text not null check (email = lower(email) and position('@' in email) > 1),
  role text not null check (role in ('admin','hr_manager','supervisor','auditor')),
  status text not null default 'pending' check (status in ('pending','accepted','revoked')),
  invited_by_user_id text not null,
  created_at timestamptz not null default now(),
  accepted_at timestamptz
);
create unique index if not exists member_invitations_pending_unique
  on app.member_invitations(organization_id, email) where status = 'pending';
alter table app.member_invitations enable row level security;

create or replace function app.require_role(p_org uuid, p_roles text[]) returns void
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off as $$
begin
  if not app.has_organization_role(p_org, p_roles) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;
end $$;

-- ---------- overview ----------
create or replace function app.org_overview(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare o app.organizations; v_role text; v_today date;
begin
  select m.role into v_role from app.organization_memberships m
   where m.organization_id = p_org and m.auth_user_id = app.current_auth_user_id() and m.status = 'active';
  if v_role is null then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  select * into o from app.organizations where id = p_org;
  v_today := (now() at time zone o.timezone)::date;
  return jsonb_build_object(
    'organization', jsonb_build_object('id', o.id, 'name', o.display_name, 'slug', o.slug, 'status', o.status, 'timezone', o.timezone),
    'role', v_role,
    'counts', jsonb_build_object(
      'employees_active', (select count(*) from app.employees where organization_id = p_org and employment_status = 'active'),
      'employees_invited', (select count(*) from app.employees where organization_id = p_org and employment_status = 'invited'),
      'sites', (select count(*) from app.sites where organization_id = p_org and status = 'active'),
      'events_today', (select count(*) from app.attendance_events where organization_id = p_org
                        and (server_received_at at time zone o.timezone)::date = v_today and event_status <> 'rejected'),
      'open_reviews', (select count(*) from app.attendance_events_effective where organization_id = p_org
                        and event_status = 'review' and effective_status = 'review'),
      'pending_early_leave', (select count(*) from app.early_leave_requests where organization_id = p_org and status = 'pending'),
      'active_devices', (select count(*) from app.devices where organization_id = p_org and status = 'active')));
end $$;

create or replace function app.start_trial(p_org uuid) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner']);
  update app.organizations set status = 'trial', updated_at = now() where id = p_org and status = 'pending';
  if not found then raise exception 'NOT_PENDING' using errcode = '55000'; end if;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, reason)
  values (p_org, app.current_auth_user_id(), 'organization.trial_started', 'organization', p_org, 'Owner started trial');
end $$;

-- ---------- people ----------
create or replace function app.list_members(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return jsonb_build_object(
   'members', (select coalesce(jsonb_agg(jsonb_build_object('email', email, 'role', role, 'status', status) order by role, email), '[]')
               from app.organization_memberships where organization_id = p_org),
   'invitations', (select coalesce(jsonb_agg(jsonb_build_object('email', email, 'role', role, 'status', status) order by created_at desc), '[]')
               from app.member_invitations where organization_id = p_org and status = 'pending'));
end $$;

create or replace function app.invite_member(p_org uuid, p_email text, p_role text) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid; v_email text := lower(trim(p_email));
begin
  perform app.require_role(p_org, array['owner','admin']);
  if p_role = 'admin' and not app.has_organization_role(p_org, array['owner']) then
    raise exception 'FORBIDDEN' using errcode = '42501'; end if;       -- only owners create admins
  insert into app.member_invitations(organization_id, email, role, invited_by_user_id)
  values (p_org, v_email, p_role, app.current_auth_user_id()) returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'member.invited', 'invitation', v_id, jsonb_build_object('role', p_role));
  return v_id;
end $$;

create or replace function app.list_employees(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'employee_number', employee_number,
            'name', first_name || ' ' || last_name, 'work_email', work_email, 'department', department,
            'job_title', job_title, 'status', employment_status) order by employee_number), '[]')
          from app.employees where organization_id = p_org);
end $$;

create or replace function app.create_employee(p_org uuid, p_number text, p_first text, p_last text,
  p_email text, p_phone text default null, p_department text default null, p_title text default null) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_email is null or position('@' in p_email) < 2 then raise exception 'EMAIL_REQUIRED' using errcode = '22023'; end if;
  insert into app.employees(organization_id, employee_number, first_name, last_name, work_email, phone, department, job_title, employment_status)
  values (p_org, trim(p_number), trim(p_first), trim(p_last), lower(trim(p_email)), p_phone, p_department, p_title, 'invited')
  returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'employee.created', 'employee', v_id);
  return v_id;
end $$;

-- Called by the server only after the identity's email is VERIFIED. Links invitations to the account.
create or replace function app.claim_invitations(p_email text) returns integer
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_user text := app.current_auth_user_id(); v_email text := lower(trim(p_email)); v_n integer := 0; r record; v_mid uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  for r in select * from app.member_invitations where email = v_email and status = 'pending' for update loop
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status, invited_by_user_id)
    values (r.organization_id, v_user, v_email, r.role, 'active', r.invited_by_user_id)
    on conflict (organization_id, auth_user_id) do nothing;
    update app.member_invitations set status = 'accepted', accepted_at = now() where id = r.id;
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (r.organization_id, v_user, 'member.joined', 'invitation', r.id, jsonb_build_object('role', r.role));
    v_n := v_n + 1;
  end loop;
  for r in select * from app.employees where lower(work_email) = v_email and auth_user_id is null and employment_status = 'invited' for update loop
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (r.organization_id, v_user, v_email, 'employee', 'active')
    on conflict (organization_id, auth_user_id) do nothing;
    select id into v_mid from app.organization_memberships where organization_id = r.organization_id and auth_user_id = v_user;
    update app.employees set auth_user_id = v_user, membership_id = v_mid, employment_status = 'active', updated_at = now() where id = r.id;
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
    values (r.organization_id, v_user, 'employee.activated', 'employee', r.id);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- ---------- sites, shifts, roster ----------
create or replace function app.list_sites(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor','employee']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'address', address, 'latitude', latitude,
           'longitude', longitude, 'radius_m', geofence_radius_m, 'polygon', geofence_polygon,
           'accuracy_limit_m', accuracy_limit_m, 'status', status) order by name), '[]')
          from app.sites where organization_id = p_org);
end $$;

create or replace function app.create_site(p_org uuid, p_name text, p_address text, p_lat numeric, p_lng numeric,
  p_radius integer, p_accuracy_limit integer default 50) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  insert into app.sites(organization_id, name, address, latitude, longitude, geofence_radius_m, accuracy_limit_m)
  values (p_org, trim(p_name), p_address, p_lat, p_lng, p_radius, p_accuracy_limit) returning id into v_id;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'site.created', 'site', v_id);
  return v_id;
end $$;

create or replace function app.create_shift(p_org uuid, p_name text, p_start time, p_end time, p_grace integer default 10) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  insert into app.shifts(organization_id, name, start_local, end_local, crosses_midnight, grace_period_minutes)
  values (p_org, trim(p_name), p_start, p_end, p_end <= p_start, p_grace) returning id into v_id;
  return v_id;
end $$;

create or replace function app.list_shifts(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'start', to_char(start_local,'HH24:MI'),
           'end', to_char(end_local,'HH24:MI'), 'crosses_midnight', crosses_midnight, 'grace', grace_period_minutes) order by start_local), '[]')
          from app.shifts where organization_id = p_org and status = 'active');
end $$;

create or replace function app.assign_shift(p_org uuid, p_employee uuid, p_site uuid, p_shift uuid, p_date date) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_id uuid;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor']);
  insert into app.shift_assignments(organization_id, employee_id, site_id, shift_id, work_date, assigned_by_user_id)
  values (p_org, p_employee, p_site, p_shift, p_date, app.current_auth_user_id()) returning id into v_id;
  return v_id;
end $$;

create or replace function app.list_assignments(p_org uuid, p_from date, p_days integer default 7) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'date', a.work_date, 'employee', e.first_name || ' ' || e.last_name,
           'site', s.name, 'shift', sh.name, 'start', to_char(sh.start_local,'HH24:MI'), 'end', to_char(sh.end_local,'HH24:MI'))
           order by a.work_date, e.employee_number), '[]')
          from app.shift_assignments a
          join app.employees e on e.id = a.employee_id and e.organization_id = a.organization_id
          join app.sites s on s.id = a.site_id and s.organization_id = a.organization_id
          join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
          where a.organization_id = p_org and a.work_date >= p_from and a.work_date < p_from + least(greatest(p_days,1),31));
end $$;

-- ---------- attendance ----------
create or replace function app.list_attendance(p_org uuid, p_limit integer default 50, p_only_review boolean default false) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(x order by (x->>'at') desc), '[]') from (
    select jsonb_build_object('id', v.id, 'employee', e.first_name || ' ' || e.last_name, 'employee_number', e.employee_number,
      'event_type', v.event_type, 'status', v.effective_status, 'original_status', v.event_status, 'risk_tier', v.risk_tier,
      'reason_codes', v.reason_codes, 'at', v.server_received_at, 'distance_m', v.distance_m,
      'face_ok', v.face_ok, 'review_decision', v.review_decision, 'review_reason', v.review_reason) as x
    from app.attendance_events_effective v
    join app.employees e on e.id = v.employee_id and e.organization_id = v.organization_id
    where v.organization_id = p_org
      and (not p_only_review or (v.event_status = 'review' and v.effective_status = 'review'))
    order by v.server_received_at desc limit least(greatest(p_limit,1),200)) s);
end $$;

create or replace function app.my_today(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_emp app.employees; o app.organizations; v_a record; v_last record; v_today date;
begin
  select * into v_emp from app.employees where organization_id = p_org and auth_user_id = app.current_auth_user_id() and employment_status = 'active';
  if not found then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into o from app.organizations where id = p_org;
  v_today := (now() at time zone o.timezone)::date;
  select a.work_date, a.site_id, s.name as site_name, s.latitude, s.longitude, s.geofence_radius_m, sh.name as shift_name,
         to_char(sh.start_local,'HH24:MI') as st, to_char(sh.end_local,'HH24:MI') as en, a.id as assignment_id into v_a
    from app.shift_assignments a join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
    join app.sites s on s.id = a.site_id and s.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;
  select event_type, effective_status, server_received_at into v_last from app.attendance_events_effective
   where employee_id = v_emp.id and organization_id = p_org and event_status <> 'rejected'
     and server_received_at > now() - interval '20 hours' order by seq desc limit 1;
  return jsonb_build_object('employee', jsonb_build_object('name', v_emp.first_name || ' ' || v_emp.last_name, 'number', v_emp.employee_number),
    'organization_status', o.status, 'timezone', o.timezone,
    'shift', case when v_a.assignment_id is null then null else jsonb_build_object('date', v_a.work_date, 'name', v_a.shift_name,
        'start', v_a.st, 'end', v_a.en, 'site', v_a.site_name) end,
    'last_event', case when v_last.event_type is null then null else jsonb_build_object('type', v_last.event_type,
        'status', v_last.effective_status, 'at', v_last.server_received_at) end,
    'clocked_in', coalesce(v_last.event_type in ('clock_in','break_start','break_end'), false),
    'device', (select jsonb_build_object('id', d.id, 'platform', d.platform) from app.devices d
                where d.employee_id = v_emp.id and d.status = 'active'),
    'early_leave', (select jsonb_build_object('id', r.id, 'status', r.status) from app.early_leave_requests r
                where r.employee_id = v_emp.id and r.work_date = v_a.work_date order by r.created_at desc limit 1));
end $$;

create or replace function app.my_attendance(p_org uuid, p_limit integer default 30) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_emp uuid := app.current_employee_id(p_org);
begin
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'event_type', event_type, 'status', effective_status,
            'reason_codes', reason_codes, 'at', server_received_at, 'review_reason', review_reason) order by server_received_at desc), '[]')
          from (select * from app.attendance_events_effective where employee_id = v_emp and organization_id = p_org
                order by server_received_at desc limit least(greatest(p_limit,1),100)) t);
end $$;

create or replace function app.list_early_leave(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare v_approver boolean := app.has_organization_role(p_org, array['owner','admin','hr_manager','supervisor']);
        v_emp uuid := app.current_employee_id(p_org);
begin
  if not v_approver and v_emp is null then raise exception 'FORBIDDEN' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'employee', e.first_name || ' ' || e.last_name, 'date', r.work_date,
            'reason', r.reason, 'status', r.status, 'decision_reason', r.decision_reason) order by r.created_at desc), '[]')
          from app.early_leave_requests r join app.employees e on e.id = r.employee_id and e.organization_id = r.organization_id
          where r.organization_id = p_org and (v_approver or r.employee_id = v_emp));
end $$;

-- ---------- audit ----------
create or replace function app.list_audit(p_org uuid, p_limit integer default 50) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','auditor']);
  return jsonb_build_object(
    'attendance_chain_ok', app.verify_chain('attendance_events', p_org),
    'audit_chain_ok', app.verify_chain('audit_events', p_org),
    'events', (select coalesce(jsonb_agg(jsonb_build_object('at', created_at, 'action', action, 'target_type', target_type,
               'reason', reason) order by created_at desc), '[]')
               from (select * from app.audit_events where organization_id = p_org order by created_at desc
                     limit least(greatest(p_limit,1),200)) t));
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('require_role','org_overview','start_trial','list_members','invite_member','list_employees',
             'create_employee','claim_invitations','list_sites','create_site','create_shift','list_shifts','assign_shift','list_assignments',
             'list_attendance','my_today','my_attendance','list_early_leave','list_audit')
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210013_biometrics_and_management.sql
-- ========================================================================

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

-- ========================================================================
-- db/migrations/202612210015_invite_tokens.sql
-- ========================================================================

-- REGISTAFY migration 0015: Invite-only worker & member onboarding via hashed single-use tokens.
-- Employees can no longer self-register openly; they must follow a valid organisation invite link.
-- Raw invite tokens are NEVER stored in PostgreSQL â€” only their SHA-256 hex digest.

create table if not exists app.invite_tokens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  kind text not null check (kind in ('employee', 'member')),
  employee_id uuid,
  member_invitation_id uuid,
  email text not null check (email = lower(email) and position('@' in email) > 1),
  role text not null check (role in ('admin', 'hr_manager', 'supervisor', 'auditor', 'employee')),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by_user_id text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  used_at timestamptz,
  used_by_user_id text,
  revoked_at timestamptz,
  check ((kind = 'employee' and employee_id is not null and member_invitation_id is null)
      or (kind = 'member' and member_invitation_id is not null and employee_id is null)),
  foreign key (employee_id, organization_id)
    references app.employees(id, organization_id) on delete restrict
);
create index if not exists invite_tokens_org_target
  on app.invite_tokens(organization_id, kind, email, created_at desc);
alter table app.invite_tokens enable row level security;

-- Create/rotate a hashed invite token for an invited employee or pending member invitation.
-- Caller must already hold the right role (checked in the public RPC wrapper).
create or replace function app.issue_invite_token(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_token_hash text,
  p_ttl_days integer default 7
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_email text;
  v_role text;
  v_emp_id uuid := null;
  v_mem_id uuid := null;
  v_id uuid;
  v_exp timestamptz := now() + make_interval(days => least(greatest(coalesce(p_ttl_days, 7), 1), 30));
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_TOKEN_HASH' using errcode = '22023';
  end if;

  if p_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
    select id, lower(trim(work_email)), 'employee'
      into v_emp_id, v_email, v_role
      from app.employees
     where id = p_target_id and organization_id = p_org and employment_status = 'invited';
    if not found or v_email is null then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'employee' and employee_id = v_emp_id
       and used_at is null and revoked_at is null;
  elsif p_kind = 'member' then
    perform app.require_role(p_org, array['owner','admin']);
    select id, lower(trim(email)), role
      into v_mem_id, v_email, v_role
      from app.member_invitations
     where id = p_target_id and organization_id = p_org and status = 'pending';
    if not found then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    if v_role = 'admin' and not app.has_organization_role(p_org, array['owner']) then
      raise exception 'FORBIDDEN' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'member' and member_invitation_id = v_mem_id
       and used_at is null and revoked_at is null;
  else
    raise exception 'INVALID_INVITE_KIND' using errcode = '22023';
  end if;

  insert into app.invite_tokens(
    organization_id, kind, employee_id, member_invitation_id, email, role, token_hash, created_by_user_id, expires_at
  ) values (
    p_org, p_kind, v_emp_id, v_mem_id, v_email, v_role, lower(p_token_hash), app.current_auth_user_id(), v_exp
  ) returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'invite.issued', 'invite_token', v_id,
          jsonb_build_object('kind', p_kind, 'role', v_role));

  return jsonb_build_object('invite_id', v_id, 'email', v_email, 'role', v_role, 'expires_at', v_exp);
end $$;

-- Public, non-sensitive invite preview by SHA-256 hash. Never returns tenant IDs or other rows.
create or replace function app.preview_invite_token(p_token_hash text)
returns jsonb
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select case
    when t.id is null then jsonb_build_object('valid', false, 'reason', 'not_found')
    when t.used_at is not null then jsonb_build_object('valid', false, 'reason', 'used')
    when t.revoked_at is not null then jsonb_build_object('valid', false, 'reason', 'revoked')
    when t.expires_at < now() then jsonb_build_object('valid', false, 'reason', 'expired')
    when o.status in ('suspended', 'closed') then jsonb_build_object('valid', false, 'reason', 'org_unavailable')
    else jsonb_build_object(
      'valid', true,
      'kind', t.kind,
      'organization_name', o.display_name,
      'email', t.email,
      'role', t.role,
      'first_name', e.first_name,
      'last_name', e.last_name,
      'expires_at', t.expires_at
    )
  end
  from (select 1) as seed
  left join app.invite_tokens t on t.token_hash = lower(trim(p_token_hash))
  left join app.organizations o on o.id = t.organization_id
  left join app.employees e on e.id = t.employee_id and e.organization_id = t.organization_id
  limit 1
$$;

-- Consume a single-use invite token for the currently authenticated user.
-- Enforces exact email match against the server-verified JWT email claim.
create or replace function app.accept_invite_token(p_token_hash text, p_verified_email text)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_email text := lower(trim(coalesce(p_verified_email, '')));
  v_tok app.invite_tokens;
  v_org app.organizations;
  v_mid uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if v_email = '' or position('@' in v_email) < 2 then raise exception 'EMAIL_REQUIRED' using errcode = '22023'; end if;

  select * into v_tok from app.invite_tokens
   where token_hash = lower(trim(p_token_hash))
   for update;
  if not found then raise exception 'INVITE_NOT_FOUND' using errcode = '42501'; end if;
  if v_tok.used_at is not null then raise exception 'INVITE_USED' using errcode = '55000'; end if;
  if v_tok.revoked_at is not null then raise exception 'INVITE_REVOKED' using errcode = '42501'; end if;
  if v_tok.expires_at < now() then raise exception 'INVITE_EXPIRED' using errcode = '55000'; end if;
  if v_tok.email <> v_email then raise exception 'INVITE_EMAIL_MISMATCH' using errcode = '42501'; end if;

  select * into v_org from app.organizations where id = v_tok.organization_id;
  if not found or v_org.status in ('suspended', 'closed') then
    raise exception 'ORG_UNAVAILABLE' using errcode = '42501';
  end if;

  if v_tok.kind = 'employee' then
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (v_tok.organization_id, v_user, v_email, 'employee', 'active')
    on conflict (organization_id, auth_user_id) do nothing;

    select id into v_mid from app.organization_memberships
     where organization_id = v_tok.organization_id and auth_user_id = v_user;

    update app.employees
       set auth_user_id = v_user, membership_id = v_mid, employment_status = 'active', updated_at = now()
     where id = v_tok.employee_id and organization_id = v_tok.organization_id and auth_user_id is null;

    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
    values (v_tok.organization_id, v_user, 'employee.activated_by_invite', 'employee', v_tok.employee_id);
  else
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (v_tok.organization_id, v_user, v_email, v_tok.role, 'active')
    on conflict (organization_id, auth_user_id) do nothing;

    update app.member_invitations
       set status = 'accepted', accepted_at = now()
     where id = v_tok.member_invitation_id and organization_id = v_tok.organization_id;

    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (v_tok.organization_id, v_user, 'member.joined_by_invite', 'invitation', v_tok.member_invitation_id,
            jsonb_build_object('role', v_tok.role));
  end if;

  update app.invite_tokens
     set used_at = now(), used_by_user_id = v_user
   where id = v_tok.id;

  return jsonb_build_object(
    'organization_id', v_org.id,
    'display_name', v_org.display_name,
    'organization_status', v_org.status,
    'role', v_tok.role,
    'dashboard_path', case v_tok.role
      when 'admin' then '/app/admin'
      when 'hr_manager' then '/app/hr'
      when 'supervisor' then '/app/supervisor'
      when 'auditor' then '/app/audit'
      else '/employee/home'
    end
  );
end $$;

-- Also revoke outstanding invite tokens when revoking a member invitation.
create or replace function app.revoke_invitation(p_org uuid, p_invitation uuid) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin']);
  update app.member_invitations set status = 'revoked'
   where id = p_invitation and organization_id = p_org and status = 'pending';
  if not found then raise exception 'INVITATION_NOT_FOUND' using errcode = '42501'; end if;
  update app.invite_tokens set revoked_at = now()
   where organization_id = p_org and kind = 'member' and member_invitation_id = p_invitation
     and used_at is null and revoked_at is null;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'member.invitation_revoked', 'invitation', p_invitation);
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('issue_invite_token','preview_invite_token','accept_invite_token','revoke_invitation')
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210017_auto_activate_free.sql
-- ========================================================================

-- REGISTAFY migration 0017: Auto-activate newly created organisations on the Free plan.
-- Owners should land straight inside an active workspace instead of a confusing pending/trial gate.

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
  values (trim(p_legal_name), trim(p_display_name), v_slug, p_timezone, 'active')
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
    v_organization_id, 'Initial organisation provisioning (Free plan)'
  );

  return v_organization_id;
end;
$$;

-- ========================================================================
-- db/migrations/202612210018_default_schedule.sql
-- ========================================================================

-- REGISTAFY migration 0018: Automatic default work schedule per organisation.
-- Workplaces running fixed hours (e.g. 08:00-16:00, 09:00-17:00, 08:00-14:00) no longer
-- need to manually assign shifts every day. Explicit shift_assignments still override it.

create table if not exists app.organization_schedules (
  organization_id uuid primary key references app.organizations(id) on delete restrict,
  enabled boolean not null default true,
  name text not null default 'Standard hours' check (length(trim(name)) between 2 and 80),
  default_site_id uuid,
  start_local time not null default '08:00',
  end_local time not null default '16:00',
  work_days integer[] not null default array[1,2,3,4,5], -- ISO DOW: 1=Mon ... 7=Sun
  grace_period_minutes integer not null default 10 check (grace_period_minutes between 0 and 240),
  updated_at timestamptz not null default now(),
  foreign key (default_site_id, organization_id) references app.sites(id, organization_id) on delete set null
);
alter table app.organization_schedules enable row level security;

create or replace function app.get_default_schedule(p_org uuid)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare s app.organization_schedules;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor','employee']);
  select * into s from app.organization_schedules where organization_id = p_org;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'enabled', s.enabled,
    'name', s.name,
    'site_id', s.default_site_id,
    'start', to_char(s.start_local, 'HH24:MI'),
    'end', to_char(s.end_local, 'HH24:MI'),
    'work_days', s.work_days,
    'grace', s.grace_period_minutes
  );
end $$;

create or replace function app.save_default_schedule(
  p_org uuid,
  p_enabled boolean,
  p_name text,
  p_site_id uuid,
  p_start time,
  p_end time,
  p_work_days integer[],
  p_grace integer default 10
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_days integer[];
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  select coalesce(array_agg(distinct d order by d), '{}')
    into v_days
    from unnest(coalesce(p_work_days, array[1,2,3,4,5])) as d
   where d between 1 and 7;
  if array_length(v_days, 1) is null then
    raise exception 'WORK_DAYS_REQUIRED' using errcode = '22023';
  end if;
  if p_site_id is not null and not exists (select 1 from app.sites where id = p_site_id and organization_id = p_org) then
    raise exception 'SITE_NOT_FOUND' using errcode = '23503';
  end if;

  insert into app.organization_schedules(organization_id, enabled, name, default_site_id, start_local, end_local, work_days, grace_period_minutes, updated_at)
  values (p_org, coalesce(p_enabled, true), trim(coalesce(nullif(p_name,''), 'Standard hours')), p_site_id, p_start, p_end, v_days, coalesce(p_grace, 10), now())
  on conflict (organization_id) do update set
    enabled = excluded.enabled,
    name = excluded.name,
    default_site_id = excluded.default_site_id,
    start_local = excluded.start_local,
    end_local = excluded.end_local,
    work_days = excluded.work_days,
    grace_period_minutes = excluded.grace_period_minutes,
    updated_at = now();

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'schedule.default_saved', 'organization', p_org,
          jsonb_build_object('enabled', p_enabled, 'start', to_char(p_start,'HH24:MI'), 'end', to_char(p_end,'HH24:MI'), 'work_days', v_days));

  return app.get_default_schedule(p_org);
end $$;

-- Update my_today to fall back to the organisation's default schedule when no manual shift exists.
create or replace function app.my_today(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
declare
  v_emp app.employees; o app.organizations; v_a record; v_def app.organization_schedules;
  v_def_site app.sites; v_last record; v_today date; v_dow integer; v_shift jsonb := null;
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
      if v_def.default_site_id is not null then
        select * into v_def_site from app.sites where id = v_def.default_site_id and organization_id = p_org;
      end if;
      v_shift := jsonb_build_object(
        'date', v_today,
        'name', v_def.name,
        'start', to_char(v_def.start_local, 'HH24:MI'),
        'end', to_char(v_def.end_local, 'HH24:MI'),
        'site', coalesce(v_def_site.name, 'Default site'),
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

-- Update record_attendance_event to fall back to default org schedule (site + closing time).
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
  v_inside boolean; v_edge double precision; v_today date; v_dow integer; v_work_date date;
  v_start timestamptz; v_end timestamptz;
  rej text[] := '{}'; hi text[] := '{}'; med text[] := '{}'; info text[] := '{}';
  v_status text; v_tier text; v_codes text[]; v_id uuid; v_dist numeric;
  v_asg_id uuid := null;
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
    return jsonb_build_object('event_id', v_existing.id, 'status', v_existing.event_status,
      'risk_tier', v_existing.risk_tier, 'reason_codes', v_existing.reason_codes, 'replayed', true);
  end if;

  if p_source in ('android','ios') then
    select * into v_dev from app.devices where id = p_device and organization_id = p_org;
    if not found or v_dev.status <> 'active' or v_dev.employee_id <> v_emp.id then
      rej := array_append(rej, 'DEVICE_NOT_BOUND'::text); v_dev := null;
    else update app.devices set last_seen_at = v_now where id = v_dev.id; end if;
  else
    med := array_append(med, 'CHANNEL_WEAK_EVIDENCE'::text);
  end if;
  if p_integrity_ok is not true then rej := array_append(rej, 'DEVICE_INTEGRITY_FAIL'::text); end if;
  if p_face_ok is not true or p_liveness_ok is not true then hi := array_append(hi, 'FACE_FAILED'::text); end if;

  v_today := (v_now at time zone v_org.timezone)::date;
  v_dow := extract(isodow from v_today)::integer;
  v_work_date := v_today;

  select a.id, a.site_id, a.work_date, sh.start_local, sh.end_local, sh.crosses_midnight into v_asg
    from app.shift_assignments a join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
   where a.employee_id = v_emp.id and a.organization_id = p_org
     and (a.work_date = v_today or (a.work_date = v_today - 1 and sh.crosses_midnight))
   order by a.work_date desc limit 1;

  if found then
    v_asg_id := v_asg.id;
    v_work_date := v_asg.work_date;
    v_start := ((v_asg.work_date + v_asg.start_local) at time zone v_org.timezone);
    v_end := ((v_asg.work_date + case when v_asg.crosses_midnight then 1 else 0 end + v_asg.end_local) at time zone v_org.timezone);
    select * into v_site from app.sites where id = v_asg.site_id and organization_id = p_org;
  else
    select * into v_def from app.organization_schedules where organization_id = p_org and enabled = true;
    if found and v_dow = any(v_def.work_days) then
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
    if p_lat is null or p_lng is null or p_accuracy_m is null or p_location_captured_at is null then
      rej := array_append(rej, 'LOC_MISSING'::text);
    else
      select inside, boundary_m into v_inside, v_edge from app.site_presence(v_site, p_lat::double precision, p_lng::double precision);
      v_dist := v_edge;
      if v_inside is null then med := array_append(med, 'SITE_HAS_NO_GEOFENCE'::text);
      elsif not p_offline and p_location_captured_at < v_now - make_interval(secs => v_site.location_max_age_s) then
        rej := array_append(rej, 'LOC_STALE'::text);
      elsif not v_inside and v_edge > p_accuracy_m then rej := array_append(rej, 'LOC_OUTSIDE_FENCE'::text);
      elsif p_accuracy_m > v_site.accuracy_limit_m or not v_inside then
        if p_second_factor is null then rej := array_append(rej, 'LOC_LOW_ACCURACY'::text);
        else med := array_append(med, 'LOC_LOW_ACCURACY_SECOND_FACTOR'::text); end if;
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

  if array_length(rej,1) > 0 then
    v_status := 'rejected'; v_tier := case when rej && array['DEVICE_INTEGRITY_FAIL','DEVICE_NOT_BOUND'] then 'high' else 'medium' end;
  elsif array_length(hi,1) > 0 then v_status := 'review'; v_tier := 'high';
  elsif array_length(med,1) > 0 then v_status := 'review'; v_tier := 'medium';
  else v_status := 'accepted'; v_tier := 'low'; end if;
  v_codes := rej || hi || med || info;

  insert into app.attendance_events(organization_id, employee_id, site_id, shift_assignment_id, event_type, event_status, source,
      client_captured_at, idempotency_key, latitude, longitude, accuracy_m, location_captured_at, device_reference,
      policy_reason, created_by_user_id, risk_tier, reason_codes, distance_m, device_id, face_ok, liveness_ok,
      second_factor, clock_offset_s)
  values (p_org, v_emp.id, v_site.id, v_asg_id, p_event_type, v_status, p_source, p_client_captured_at, p_idempotency_key,
      p_lat, p_lng, p_accuracy_m, p_location_captured_at, p_device::text, array_to_string(v_codes, ','),
      app.current_auth_user_id(), v_tier, v_codes, round(v_dist, 1), v_dev.id, p_face_ok, p_liveness_ok,
      p_second_factor, p_clock_offset_s)
  returning id into v_id;

  if v_status <> 'accepted' then
    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (p_org, app.current_auth_user_id(), 'attendance.' || v_status, 'attendance_event', v_id,
            jsonb_build_object('reason_codes', v_codes, 'risk_tier', v_tier));
  end if;
  return jsonb_build_object('event_id', v_id, 'status', v_status, 'risk_tier', v_tier, 'reason_codes', v_codes,
                            'server_time', v_now, 'replayed', false);
end $$;

revoke all on function app.get_default_schedule(uuid) from public;
revoke all on function app.save_default_schedule(uuid, boolean, text, uuid, time, time, integer[], integer) from public;

-- ========================================================================
-- db/migrations/202612210020_invite_tracking.sql
-- ========================================================================

-- REGISTAFY migration 0020: Track whether an invite link has been shared/sent and via which channel.
alter table app.invite_tokens
  add column if not exists sent_at timestamptz,
  add column if not exists sent_via text check (sent_via is null or sent_via in ('copy', 'whatsapp', 'email'));

create or replace function app.mark_invite_sent(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_via text
)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  if p_via not in ('copy', 'whatsapp', 'email') then
    raise exception 'INVALID_CHANNEL' using errcode = '22023';
  end if;
  if p_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
    update app.invite_tokens
       set sent_at = now(), sent_via = p_via
     where organization_id = p_org and kind = 'employee' and employee_id = p_target_id
       and used_at is null and revoked_at is null;
  elsif p_kind = 'member' then
    perform app.require_role(p_org, array['owner','admin']);
    update app.invite_tokens
       set sent_at = now(), sent_via = p_via
     where organization_id = p_org and kind = 'member' and member_invitation_id = p_target_id
       and used_at is null and revoked_at is null;
  else
    raise exception 'INVALID_KIND' using errcode = '22023';
  end if;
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
            'invite_sent_at', t.sent_at,
            'invite_sent_via', t.sent_via,
            'invite_expires_at', t.expires_at
          ) order by e.employee_number), '[]')
          from app.employees e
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

create or replace function app.list_members(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return jsonb_build_object(
   'members', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'email', email, 'role', role, 'status', status) order by role, email), '[]')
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

revoke all on function app.mark_invite_sent(uuid, text, uuid, text) from public;

-- ========================================================================
-- db/migrations/202612210022_auto_rotate_roster.sql
-- ========================================================================

-- REGISTAFY migration 022: Automatic week-on-week shift rotation & employee upcoming shifts.

create or replace function app.generate_rotating_roster(
  p_org uuid,
  p_employee_ids uuid[],
  p_site_id uuid,
  p_shift_ids uuid[],
  p_start_date date,
  p_weeks integer default 4,
  p_work_days integer[] default array[1,2,3,4,5],
  p_stagger boolean default true
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp_count integer := coalesce(array_length(p_employee_ids, 1), 0);
  v_shift_count integer := coalesce(array_length(p_shift_ids, 1), 0);
  v_weeks integer := least(greatest(coalesce(p_weeks, 4), 1), 12);
  v_days integer[];
  v_total_days integer;
  v_e_idx integer;
  v_d_offset integer;
  v_date date;
  v_dow integer;
  v_week_idx integer;
  v_shift_idx integer;
  v_emp uuid;
  v_shift uuid;
  v_created integer := 0;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor']);
  if v_emp_count = 0 then raise exception 'EMPLOYEES_REQUIRED' using errcode = '22023'; end if;
  if v_shift_count = 0 then raise exception 'SHIFTS_REQUIRED' using errcode = '22023'; end if;
  if p_start_date is null then raise exception 'START_DATE_REQUIRED' using errcode = '22023'; end if;
  if not exists (select 1 from app.sites where id = p_site_id and organization_id = p_org) then
    raise exception 'SITE_NOT_FOUND' using errcode = '23503';
  end if;

  select coalesce(array_agg(distinct d order by d), '{}')
    into v_days
    from unnest(coalesce(p_work_days, array[1,2,3,4,5])) as d
   where d between 1 and 7;
  if array_length(v_days, 1) is null then
    raise exception 'WORK_DAYS_REQUIRED' using errcode = '22023';
  end if;

  v_total_days := v_weeks * 7;

  for v_e_idx in 1 .. v_emp_count loop
    v_emp := p_employee_ids[v_e_idx];
    if not exists (select 1 from app.employees where id = v_emp and organization_id = p_org and employment_status = 'active') then
      continue;
    end if;

    for v_d_offset in 0 .. (v_total_days - 1) loop
      v_date := p_start_date + v_d_offset;
      v_dow := extract(isodow from v_date)::integer;
      if not (v_dow = any(v_days)) then
        continue;
      end if;

      v_week_idx := v_d_offset / 7;
      v_shift_idx := 1 + ((v_week_idx + case when p_stagger then v_e_idx - 1 else 0 end) % v_shift_count);
      v_shift := p_shift_ids[v_shift_idx];

      if not exists (select 1 from app.shifts where id = v_shift and organization_id = p_org) then
        continue;
      end if;

      if not exists (
        select 1 from app.shift_assignments
         where organization_id = p_org and employee_id = v_emp and work_date = v_date
      ) then
        insert into app.shift_assignments(organization_id, employee_id, site_id, shift_id, work_date, assigned_by_user_id)
        values (p_org, v_emp, p_site_id, v_shift, v_date, app.current_auth_user_id());
        v_created := v_created + 1;
      end if;
    end loop;
  end loop;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'roster.auto_generated', 'organization', p_org,
          jsonb_build_object('created', v_created, 'weeks', v_weeks, 'employees', v_emp_count, 'shifts', v_shift_count, 'start_date', p_start_date));

  return jsonb_build_object('created_count', v_created, 'weeks', v_weeks);
end $$;

-- Employee upcoming schedule (explicit/rotated shifts + default hours fallback).
create or replace function app.my_upcoming_shifts(p_org uuid, p_days integer default 14)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_emp uuid := app.current_employee_id(p_org);
  o app.organizations;
  v_def app.organization_schedules;
  v_def_site_name text;
  v_today date;
  v_days integer := least(greatest(coalesce(p_days, 14), 1), 31);
  v_out jsonb := '[]'::jsonb;
  v_i integer;
  v_d date;
  v_dow integer;
  v_rec record;
begin
  if v_emp is null then raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501'; end if;
  select * into o from app.organizations where id = p_org;
  v_today := (now() at time zone o.timezone)::date;
  select * into v_def from app.organization_schedules where organization_id = p_org and enabled = true;
  if v_def.default_site_id is not null then
    select name into v_def_site_name from app.sites where id = v_def.default_site_id and organization_id = p_org;
  end if;

  for v_i in 0 .. (v_days - 1) loop
    v_d := v_today + v_i;
    v_dow := extract(isodow from v_d)::integer;
    select sh.name as shift_name, to_char(sh.start_local,'HH24:MI') as st, to_char(sh.end_local,'HH24:MI') as en, s.name as site_name
      into v_rec
      from app.shift_assignments a
      join app.shifts sh on sh.id = a.shift_id and sh.organization_id = a.organization_id
      join app.sites s on s.id = a.site_id and s.organization_id = a.organization_id
     where a.organization_id = p_org and a.employee_id = v_emp and a.work_date = v_d
     limit 1;

    if found then
      v_out := v_out || jsonb_build_object('date', v_d, 'shift', v_rec.shift_name, 'start', v_rec.st, 'end', v_rec.en, 'site', v_rec.site_name, 'auto', false);
    elsif v_def.organization_id is not null and v_dow = any(v_def.work_days) then
      v_out := v_out || jsonb_build_object('date', v_d, 'shift', v_def.name, 'start', to_char(v_def.start_local,'HH24:MI'), 'end', to_char(v_def.end_local,'HH24:MI'), 'site', coalesce(v_def_site_name, 'Default site'), 'auto', true);
    end if;
  end loop;

  return v_out;
end $$;

revoke all on function app.generate_rotating_roster(uuid, uuid[], uuid, uuid[], date, integer, integer[], boolean) from public;
revoke all on function app.my_upcoming_shifts(uuid, integer) from public;

-- ========================================================================
-- db/migrations/202612210024_invite_codes.sql
-- ========================================================================

-- REGISTAFY migration 0024: Unique single-use 6-digit invite codes.
-- Gives every invited employee or member a personal 6-digit code alongside their one-click link.
-- Raw codes are NEVER stored â€” only their SHA-256 hex digest.
-- Active codes are unique across all unused, unrevoked invitations and expire immediately once used
-- (with a 365-day safety ceiling and per-IP rate limiting against brute-force guessing).

alter table app.invite_tokens
  add column if not exists code_hash text;

do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'invite_tokens_code_hash_hex'
       and conrelid = 'app.invite_tokens'::regclass
  ) then
    alter table app.invite_tokens
      add constraint invite_tokens_code_hash_hex
      check (code_hash is null or code_hash ~ '^[0-9a-f]{64}$');
  end if;
end $$;

create unique index if not exists invite_tokens_active_code_hash
  on app.invite_tokens(code_hash)
  where code_hash is not null and used_at is null and revoked_at is null;

-- NDPA-aligned brute-force throttle: stores only SHA-256(client_ip), never raw IPs.
create table if not exists app.invite_code_attempts (
  id uuid primary key default gen_random_uuid(),
  ip_hash text not null check (ip_hash ~ '^[0-9a-f]{64}$'),
  succeeded boolean not null default false,
  attempted_at timestamptz not null default now()
);
create index if not exists invite_code_attempts_lookup
  on app.invite_code_attempts(ip_hash, attempted_at desc)
  where succeeded = false;
alter table app.invite_code_attempts enable row level security;

-- Extend TTL ceiling in issue_invite_token up to 365 days so single-use invite codes stay valid until used.
create or replace function app.issue_invite_token(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_token_hash text,
  p_ttl_days integer default 365
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_email text;
  v_role text;
  v_emp_id uuid := null;
  v_mem_id uuid := null;
  v_id uuid;
  v_exp timestamptz := now() + make_interval(days => least(greatest(coalesce(p_ttl_days, 365), 1), 365));
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_TOKEN_HASH' using errcode = '22023';
  end if;

  if p_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
    select id, lower(trim(work_email)), 'employee'
      into v_emp_id, v_email, v_role
      from app.employees
     where id = p_target_id and organization_id = p_org and employment_status = 'invited';
    if not found or v_email is null then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'employee' and employee_id = v_emp_id
       and used_at is null and revoked_at is null;
  elsif p_kind = 'member' then
    perform app.require_role(p_org, array['owner','admin']);
    select id, lower(trim(email)), role
      into v_mem_id, v_email, v_role
      from app.member_invitations
     where id = p_target_id and organization_id = p_org and status = 'pending';
    if not found then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    if v_role = 'admin' and not app.has_organization_role(p_org, array['owner']) then
      raise exception 'FORBIDDEN' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'member' and member_invitation_id = v_mem_id
       and used_at is null and revoked_at is null;
  else
    raise exception 'INVALID_INVITE_KIND' using errcode = '22023';
  end if;

  insert into app.invite_tokens(
    organization_id, kind, employee_id, member_invitation_id, email, role, token_hash, created_by_user_id, expires_at
  ) values (
    p_org, p_kind, v_emp_id, v_mem_id, v_email, v_role, lower(p_token_hash), app.current_auth_user_id(), v_exp
  ) returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'invite.issued', 'invite_token', v_id,
          jsonb_build_object('kind', p_kind, 'role', v_role));

  return jsonb_build_object('invite_id', v_id, 'email', v_email, 'role', v_role, 'expires_at', v_exp);
end $$;

-- Attach a unique SHA-256 hashed 6-digit invite code to an active invite row.
create or replace function app.attach_invite_code(
  p_org uuid,
  p_invite_id uuid,
  p_code_hash text
)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_kind text;
begin
  if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_CODE_HASH' using errcode = '22023';
  end if;

  select kind into v_kind
    from app.invite_tokens
   where id = p_invite_id and organization_id = p_org and used_at is null and revoked_at is null;
  if not found then
    raise exception 'INVITE_NOT_FOUND' using errcode = '42501';
  end if;

  if v_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
  else
    perform app.require_role(p_org, array['owner','admin']);
  end if;

  update app.invite_tokens
     set code_hash = lower(p_code_hash)
   where id = p_invite_id and organization_id = p_org;
end $$;

-- Rate limit: allow up to 10 failed 6-digit code attempts per IP hash per 15 minutes.
create or replace function app.check_invite_code_rate_limit(p_ip_hash text)
returns boolean
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select (
    select count(*)
      from app.invite_code_attempts
     where ip_hash = lower(trim(p_ip_hash))
       and succeeded = false
       and attempted_at > now() - interval '15 minutes'
  ) < 10
$$;

create or replace function app.record_invite_code_attempt(p_ip_hash text, p_succeeded boolean)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  if p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;
  insert into app.invite_code_attempts(ip_hash, succeeded)
  values (lower(p_ip_hash), coalesce(p_succeeded, false));
  delete from app.invite_code_attempts where attempted_at < now() - interval '24 hours';
end $$;

-- Public non-sensitive preview by hashed 6-digit code.
-- Checks active (unused, unrevoked) row first; falls back to most recent matching row for honest error reason.
create or replace function app.preview_invite_code(p_code_hash text)
returns jsonb
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select case
    when t.id is null then jsonb_build_object('valid', false, 'reason', 'not_found')
    when t.used_at is not null then jsonb_build_object('valid', false, 'reason', 'used')
    when t.revoked_at is not null then jsonb_build_object('valid', false, 'reason', 'revoked')
    when t.expires_at < now() then jsonb_build_object('valid', false, 'reason', 'expired')
    when o.status in ('suspended', 'closed') then jsonb_build_object('valid', false, 'reason', 'org_unavailable')
    else jsonb_build_object(
      'valid', true,
      'kind', t.kind,
      'organization_name', o.display_name,
      'email', t.email,
      'role', t.role,
      'first_name', e.first_name,
      'last_name', e.last_name,
      'expires_at', t.expires_at
    )
  end
  from (select 1) as seed
  left join lateral (
    select *
      from app.invite_tokens it
     where it.code_hash = lower(trim(p_code_hash))
     order by (it.used_at is null and it.revoked_at is null) desc, it.created_at desc
     limit 1
  ) t on true
  left join app.organizations o on o.id = t.organization_id
  left join app.employees e on e.id = t.employee_id and e.organization_id = t.organization_id
  limit 1
$$;

-- Atomic single-use redemption by hashed 6-digit code.
-- Enforces exact email match against the server-verified JWT email claim and marks used_at immediately.
create or replace function app.accept_invite_code(p_code_hash text, p_verified_email text)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_email text := lower(trim(coalesce(p_verified_email, '')));
  v_tok app.invite_tokens;
  v_org app.organizations;
  v_mid uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if v_email = '' or position('@' in v_email) < 2 then raise exception 'EMAIL_REQUIRED' using errcode = '22023'; end if;

  select * into v_tok from app.invite_tokens
   where code_hash = lower(trim(p_code_hash))
     and used_at is null
     and revoked_at is null
   for update;
  if not found then
    if exists (select 1 from app.invite_tokens where code_hash = lower(trim(p_code_hash)) and used_at is not null) then
      raise exception 'INVITE_USED' using errcode = '55000';
    end if;
    raise exception 'INVITE_NOT_FOUND' using errcode = '42501';
  end if;
  if v_tok.expires_at < now() then raise exception 'INVITE_EXPIRED' using errcode = '55000'; end if;
  if v_tok.email <> v_email then raise exception 'INVITE_EMAIL_MISMATCH' using errcode = '42501'; end if;

  select * into v_org from app.organizations where id = v_tok.organization_id;
  if not found or v_org.status in ('suspended', 'closed') then
    raise exception 'ORG_UNAVAILABLE' using errcode = '42501';
  end if;

  if v_tok.kind = 'employee' then
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (v_tok.organization_id, v_user, v_email, 'employee', 'active')
    on conflict (organization_id, auth_user_id) do nothing;

    select id into v_mid from app.organization_memberships
     where organization_id = v_tok.organization_id and auth_user_id = v_user;

    update app.employees
       set auth_user_id = v_user, membership_id = v_mid, employment_status = 'active', updated_at = now()
     where id = v_tok.employee_id and organization_id = v_tok.organization_id and auth_user_id is null;

    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
    values (v_tok.organization_id, v_user, 'employee.activated_by_invite', 'employee', v_tok.employee_id);
  else
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (v_tok.organization_id, v_user, v_email, v_tok.role, 'active')
    on conflict (organization_id, auth_user_id) do nothing;

    update app.member_invitations
       set status = 'accepted', accepted_at = now()
     where id = v_tok.member_invitation_id and organization_id = v_tok.organization_id;

    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (v_tok.organization_id, v_user, 'member.joined_by_invite', 'invitation', v_tok.member_invitation_id,
            jsonb_build_object('role', v_tok.role));
  end if;

  update app.invite_tokens
     set used_at = now(), used_by_user_id = v_user
   where id = v_tok.id;

  return jsonb_build_object(
    'organization_id', v_org.id,
    'display_name', v_org.display_name,
    'organization_status', v_org.status,
    'role', v_tok.role,
    'dashboard_path', case v_tok.role
      when 'admin' then '/app/admin'
      when 'hr_manager' then '/app/hr'
      when 'supervisor' then '/app/supervisor'
      when 'auditor' then '/app/audit'
      else '/employee/home'
    end
  );
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'issue_invite_token','attach_invite_code','check_invite_code_rate_limit',
             'record_invite_code_attempt','preview_invite_code','accept_invite_code'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210026_invite_expiry_7d.sql
-- ========================================================================

-- REGISTAFY migration 0026: Enforce 7-day maximum expiry for invite links and 6-digit codes.
-- Invitations are strictly for activation, tied to one specific email/employee, single-use,
-- and expire automatically after at most 7 days (or immediately once used or revoked).

update app.invite_tokens
   set expires_at = now() + interval '7 days'
 where used_at is null
   and revoked_at is null
   and expires_at > now() + interval '7 days';

create or replace function app.issue_invite_token(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_token_hash text,
  p_ttl_days integer default 7
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_email text;
  v_role text;
  v_emp_id uuid := null;
  v_mem_id uuid := null;
  v_id uuid;
  v_exp timestamptz := now() + make_interval(days => least(greatest(coalesce(p_ttl_days, 7), 1), 7));
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_TOKEN_HASH' using errcode = '22023';
  end if;

  if p_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
    select id, lower(trim(work_email)), 'employee'
      into v_emp_id, v_email, v_role
      from app.employees
     where id = p_target_id and organization_id = p_org and employment_status = 'invited';
    if not found or v_email is null then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'employee' and employee_id = v_emp_id
       and used_at is null and revoked_at is null;
  elsif p_kind = 'member' then
    perform app.require_role(p_org, array['owner','admin']);
    select id, lower(trim(email)), role
      into v_mem_id, v_email, v_role
      from app.member_invitations
     where id = p_target_id and organization_id = p_org and status = 'pending';
    if not found then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    if v_role = 'admin' and not app.has_organization_role(p_org, array['owner']) then
      raise exception 'FORBIDDEN' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'member' and member_invitation_id = v_mem_id
       and used_at is null and revoked_at is null;
  else
    raise exception 'INVALID_INVITE_KIND' using errcode = '22023';
  end if;

  insert into app.invite_tokens(
    organization_id, kind, employee_id, member_invitation_id, email, role, token_hash, created_by_user_id, expires_at
  ) values (
    p_org, p_kind, v_emp_id, v_mem_id, v_email, v_role, lower(p_token_hash), app.current_auth_user_id(), v_exp
  ) returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'invite.issued', 'invite_token', v_id,
          jsonb_build_object('kind', p_kind, 'role', v_role, 'expires_in_days', least(greatest(coalesce(p_ttl_days, 7), 1), 7)));

  return jsonb_build_object('invite_id', v_id, 'email', v_email, 'role', v_role, 'expires_at', v_exp);
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname = 'issue_invite_token'
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to registafy_runtime', f);
  end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210027_face_profiles.sql
-- ========================================================================

-- REGISTAFY migration 0027: Enrolled employee reference face profiles (NDPA-aligned).
-- Stores one small compressed JPEG reference photo per employee with explicit consent
-- so missing profiles can be prompted on Today / Biometrics / People and supervisors can
-- visually verify identity until an external automated face-match/PAD provider is enabled.
-- NOTE: Automated biometric matching is NOT faked inside PostgreSQL.

create table if not exists app.employee_face_profiles (
  employee_id uuid primary key,
  organization_id uuid not null references app.organizations(id) on delete restrict,
  photo_data_url text not null check (
    photo_data_url like 'data:image/jpeg;base64,%'
    and length(photo_data_url) between 200 and 80000
  ),
  photo_sha256 text not null check (photo_sha256 ~ '^[0-9a-f]{64}$'),
  consent_given boolean not null check (consent_given = true),
  consent_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (employee_id, organization_id)
    references app.employees(id, organization_id) on delete cascade
);
create index if not exists employee_face_profiles_org
  on app.employee_face_profiles(organization_id, updated_at desc);
alter table app.employee_face_profiles enable row level security;

create or replace function app.get_my_face_profile(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp_id uuid;
  v_row app.employee_face_profiles;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select id into v_emp_id
    from app.employees
   where organization_id = p_org and auth_user_id = v_user
   limit 1;
  if v_emp_id is null then
    return jsonb_build_object('enrolled', false, 'applicable', false);
  end if;
  select * into v_row
    from app.employee_face_profiles
   where employee_id = v_emp_id and organization_id = p_org;
  if not found then
    return jsonb_build_object('enrolled', false, 'applicable', true);
  end if;
  return jsonb_build_object(
    'enrolled', true,
    'applicable', true,
    'photo_data_url', v_row.photo_data_url,
    'photo_sha256', v_row.photo_sha256,
    'consent_at', v_row.consent_at,
    'updated_at', v_row.updated_at
  );
end $$;

create or replace function app.save_my_face_photo(
  p_org uuid,
  p_data_url text,
  p_sha256 text,
  p_consent boolean
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp_id uuid;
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

  select id into v_emp_id
    from app.employees
   where organization_id = p_org and auth_user_id = v_user
   limit 1;
  if v_emp_id is null then
    raise exception 'EMPLOYEE_NOT_FOUND' using errcode = '42501';
  end if;

  insert into app.employee_face_profiles(employee_id, organization_id, photo_data_url, photo_sha256, consent_given, consent_at, updated_at)
  values (v_emp_id, p_org, p_data_url, lower(p_sha256), true, now(), now())
  on conflict (employee_id) do update
    set photo_data_url = excluded.photo_data_url,
        photo_sha256 = excluded.photo_sha256,
        consent_given = true,
        consent_at = now(),
        updated_at = now();

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, v_user, 'employee.face_profile_saved', 'employee', v_emp_id,
          jsonb_build_object('sha256', lower(p_sha256), 'consent', true));

  return jsonb_build_object('enrolled', true, 'photo_sha256', lower(p_sha256), 'updated_at', now());
end $$;

create or replace function app.delete_my_face_photo(p_org uuid)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_emp_id uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  select id into v_emp_id
    from app.employees
   where organization_id = p_org and auth_user_id = v_user
   limit 1;
  if v_emp_id is null then
    return jsonb_build_object('deleted', false);
  end if;

  delete from app.employee_face_profiles
   where employee_id = v_emp_id and organization_id = p_org;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, v_user, 'employee.face_profile_deleted', 'employee', v_emp_id);

  return jsonb_build_object('deleted', true);
end $$;

create or replace function app.list_employee_face_status(p_org uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor']);
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'employee_id', f.employee_id,
      'enrolled', true,
      'updated_at', f.updated_at
    ))
    from app.employee_face_profiles f
    where f.organization_id = p_org
  ), '[]'::jsonb);
end $$;

create or replace function app.get_employee_face_photo(p_org uuid, p_employee_id uuid)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_row app.employee_face_profiles;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor']);
  select * into v_row
    from app.employee_face_profiles
   where employee_id = p_employee_id and organization_id = p_org;
  if not found then
    return jsonb_build_object('enrolled', false);
  end if;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'employee.face_profile_viewed', 'employee', p_employee_id);

  return jsonb_build_object(
    'enrolled', true,
    'photo_data_url', v_row.photo_data_url,
    'photo_sha256', v_row.photo_sha256,
    'updated_at', v_row.updated_at
  );
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_my_face_profile','save_my_face_photo','delete_my_face_photo',
             'list_employee_face_status','get_employee_face_photo'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210029_late_tracking_and_web_checkin.sql
-- ========================================================================

-- REGISTAFY migration 0029:
-- 1. Allow web/PWA clock-ins to record honestly (review/accepted) instead of hard-failing on
--    missing native Play Integrity / paid external PAD provider. Native Android/iOS integrity checks stay strict.
-- 2. Track late arrivals (late_minutes + LATE_CLOCK_IN reason code) while STILL recording the clock-in.
-- 3. Add app.lateness_report(org, period, from, to) for Daily / Monthly / Quarterly / Custom reporting.

alter table app.attendance_events
  add column if not exists late_minutes integer not null default 0 check (late_minutes >= 0);

create index if not exists attendance_events_late_lookup
  on app.attendance_events(organization_id, server_received_at desc)
  where event_type = 'clock_in' and late_minutes > 0;

-- Drop & recreate record_attendance_event with web-honest gating + late tracking.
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
  v_inside boolean; v_edge double precision; v_today date; v_dow integer; v_work_date date;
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
    -- Web / PWA browsers do not expose Play Integrity or App Attest; record honestly as web channel.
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
    if p_lat is null or p_lng is null or p_accuracy_m is null or p_location_captured_at is null then
      rej := array_append(rej, 'LOC_MISSING'::text);
    else
      select inside, boundary_m into v_inside, v_edge from app.site_presence(v_site, p_lat::double precision, p_lng::double precision);
      v_dist := v_edge;
      if v_inside is null then med := array_append(med, 'SITE_HAS_NO_GEOFENCE'::text);
      elsif not p_offline and p_location_captured_at < v_now - make_interval(secs => v_site.location_max_age_s) then
        rej := array_append(rej, 'LOC_STALE'::text);
      elsif not v_inside and v_edge > p_accuracy_m then rej := array_append(rej, 'LOC_OUTSIDE_FENCE'::text);
      elsif p_accuracy_m > v_site.accuracy_limit_m or not v_inside then
        if p_second_factor is null then rej := array_append(rej, 'LOC_LOW_ACCURACY'::text);
        else med := array_append(med, 'LOC_LOW_ACCURACY_SECOND_FACTOR'::text); end if;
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

  -- Record late arrival without blocking clock-in.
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

-- Lateness report by period: daily | monthly | quarterly | custom.
create or replace function app.lateness_report(
  p_org uuid,
  p_period text default 'daily',
  p_from date default null,
  p_to date default null
)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_org app.organizations;
  v_today date;
  v_from date;
  v_to date;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  select * into v_org from app.organizations where id = p_org;
  v_today := (now() at time zone v_org.timezone)::date;

  if p_period = 'daily' then
    v_from := coalesce(p_from, v_today);
    v_to := v_from;
  elsif p_period = 'monthly' then
    v_from := date_trunc('month', coalesce(p_from, v_today))::date;
    v_to := (v_from + interval '1 month' - interval '1 day')::date;
  elsif p_period = 'quarterly' then
    v_from := date_trunc('quarter', coalesce(p_from, v_today))::date;
    v_to := (v_from + interval '3 months' - interval '1 day')::date;
  elsif p_period = 'custom' then
    v_from := coalesce(p_from, v_today - 29);
    v_to := coalesce(p_to, v_today);
    if v_to < v_from then raise exception 'INVALID_RANGE' using errcode = '22023'; end if;
    if v_to - v_from > 366 then raise exception 'RANGE_TOO_LARGE' using errcode = '22023'; end if;
  else
    raise exception 'INVALID_PERIOD' using errcode = '22023';
  end if;

  return (
    with clock_ins as (
      select a.id, a.employee_id, a.server_received_at, a.late_minutes, a.event_status,
             (a.server_received_at at time zone v_org.timezone)::date as local_date,
             e.employee_number, e.first_name || ' ' || e.last_name as employee_name, e.department
        from app.attendance_events a
        join app.employees e on e.id = a.employee_id and e.organization_id = a.organization_id
       where a.organization_id = p_org
         and a.event_type = 'clock_in'
         and a.event_status <> 'rejected'
         and (a.server_received_at at time zone v_org.timezone)::date between v_from and v_to
    ),
    late_rows as (
      select * from clock_ins where late_minutes > 0
    ),
    by_emp as (
      select employee_id, employee_number, employee_name, department,
             count(*)::integer as late_count,
             sum(late_minutes)::integer as total_late_minutes,
             round(avg(late_minutes))::integer as avg_late_minutes,
             max(server_received_at) as last_late_at
        from late_rows
       group by employee_id, employee_number, employee_name, department
       order by late_count desc, total_late_minutes desc
    )
    select jsonb_build_object(
      'period', p_period,
      'from_date', v_from,
      'to_date', v_to,
      'timezone', v_org.timezone,
      'summary', jsonb_build_object(
        'total_clock_ins', (select count(*)::integer from clock_ins),
        'total_late_events', (select count(*)::integer from late_rows),
        'on_time_clock_ins', (select count(*)::integer from clock_ins where late_minutes = 0),
        'late_employees', (select count(*)::integer from by_emp),
        'total_late_minutes', coalesce((select sum(late_minutes)::integer from late_rows), 0)
      ),
      'employees', coalesce((select jsonb_agg(to_jsonb(by_emp)) from by_emp), '[]'::jsonb),
      'events', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', id,
          'date', local_date,
          'employee_number', employee_number,
          'name', employee_name,
          'department', department,
          'recorded_at', server_received_at,
          'late_minutes', late_minutes,
          'status', event_status
        ) order by server_received_at desc)
        from (select * from late_rows order by server_received_at desc limit 100) lr
      ), '[]'::jsonb)
    )
  );
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('record_attendance_event','lateness_report')
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210031_checkin_security_policies.sql
-- ========================================================================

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

-- ========================================================================
-- db/migrations/202612210033_location_capture_handoff.sql
-- ========================================================================

create table if not exists app.location_capture_sessions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete cascade,
  created_by_user_id text not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  captured_at timestamptz,
  latitude numeric(9, 6) check (latitude between -90 and 90),
  longitude numeric(9, 6) check (longitude between -180 and 180),
  accuracy_m numeric(8, 1) check (accuracy_m >= 0 and accuracy_m <= 5000),
  sample_count integer check (sample_count between 1 and 500),
  submit_count integer not null default 0 check (submit_count between 0 and 20)
);
create index if not exists location_capture_sessions_org_user
  on app.location_capture_sessions(organization_id, created_by_user_id, created_at desc);
alter table app.location_capture_sessions enable row level security;

create or replace function app.create_location_capture(p_org uuid, p_token_hash text)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_id uuid;
  v_expires timestamptz := now() + interval '15 minutes';
  v_recent integer;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_TOKEN' using errcode = '22023';
  end if;

  select count(*) into v_recent from app.location_capture_sessions
   where organization_id = p_org and created_by_user_id = app.current_auth_user_id()
     and created_at > now() - interval '1 hour';
  if v_recent >= 20 then
    raise exception 'CAPTURE_RATE_LIMIT' using errcode = '55000';
  end if;

  update app.location_capture_sessions
     set expires_at = now()
   where organization_id = p_org and created_by_user_id = app.current_auth_user_id()
     and expires_at > now();

  delete from app.location_capture_sessions where created_at < now() - interval '1 day';

  insert into app.location_capture_sessions(organization_id, created_by_user_id, token_hash, expires_at)
  values (p_org, app.current_auth_user_id(), lower(p_token_hash), v_expires)
  returning id into v_id;

  return jsonb_build_object('id', v_id, 'expires_at', v_expires);
end $$;

create or replace function app.preview_location_capture(p_token_hash text)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_s app.location_capture_sessions;
  v_org app.organizations;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('valid', false, 'reason', 'invalid');
  end if;
  select * into v_s from app.location_capture_sessions where token_hash = lower(p_token_hash);
  if not found then return jsonb_build_object('valid', false, 'reason', 'not_found'); end if;
  if v_s.expires_at <= now() then return jsonb_build_object('valid', false, 'reason', 'expired'); end if;
  select * into v_org from app.organizations where id = v_s.organization_id;
  if not found or v_org.status in ('suspended', 'closed') then
    return jsonb_build_object('valid', false, 'reason', 'org_unavailable');
  end if;
  return jsonb_build_object(
    'valid', true,
    'organization_name', v_org.display_name,
    'expires_at', v_s.expires_at,
    'captured', v_s.captured_at is not null
  );
end $$;

create or replace function app.submit_location_capture(
  p_token_hash text,
  p_lat numeric,
  p_lng numeric,
  p_accuracy numeric,
  p_samples integer
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_s app.location_capture_sessions;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'CAPTURE_NOT_FOUND' using errcode = '22023';
  end if;
  if p_lat is null or p_lng is null or p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180
     or p_accuracy is null or p_accuracy < 0 or p_accuracy > 5000
     or p_samples is null or p_samples < 1 or p_samples > 500 then
    raise exception 'INVALID_COORDINATES' using errcode = '22023';
  end if;

  select * into v_s from app.location_capture_sessions where token_hash = lower(p_token_hash) for update;
  if not found then raise exception 'CAPTURE_NOT_FOUND' using errcode = '22023'; end if;
  if v_s.expires_at <= now() then raise exception 'CAPTURE_EXPIRED' using errcode = '55000'; end if;
  if v_s.submit_count >= 10 then raise exception 'CAPTURE_LIMIT' using errcode = '55000'; end if;

  update app.location_capture_sessions
     set latitude = round(p_lat, 6),
         longitude = round(p_lng, 6),
         accuracy_m = round(p_accuracy, 1),
         sample_count = p_samples,
         captured_at = now(),
         submit_count = submit_count + 1
   where id = v_s.id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (v_s.organization_id, v_s.created_by_user_id, 'site.location_captured_by_phone', 'location_capture', v_s.id,
          jsonb_build_object('accuracy_m', round(p_accuracy, 1), 'samples', p_samples));

  return jsonb_build_object('ok', true);
end $$;

create or replace function app.get_location_capture(p_org uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_s app.location_capture_sessions;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  select * into v_s from app.location_capture_sessions
   where id = p_id and organization_id = p_org and created_by_user_id = app.current_auth_user_id();
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_s.captured_at is not null then
    return jsonb_build_object(
      'status', 'captured',
      'latitude', v_s.latitude,
      'longitude', v_s.longitude,
      'accuracy_m', v_s.accuracy_m,
      'samples', v_s.sample_count,
      'captured_at', v_s.captured_at,
      'expires_at', v_s.expires_at
    );
  end if;
  if v_s.expires_at <= now() then return jsonb_build_object('status', 'expired'); end if;
  return jsonb_build_object('status', 'pending', 'expires_at', v_s.expires_at);
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_location_capture','preview_location_capture','submit_location_capture','get_location_capture'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210035_site_location_provenance.sql
-- ========================================================================

-- REGISTAFY migration 0035: Honest site-location provenance, nullable non-GPS accuracy,
-- explicit admin verification, site coordinate update command, and future-timestamp guard on clock-in.
--
-- Principles enforced:
--   1. Coordinates from manual map placement, geocoding, Plus Codes, or Google Maps links are NOT
--      GPS measurements and MUST store source_accuracy_m = NULL (never fabricated 5 m / 15 m values).
--   2. app.sites records location_source, source_accuracy_m, admin_verified, and verified_at separately
--      from geofence_radius_m (workplace boundary) and accuracy_limit_m (employee clock-in GPS threshold).
--   3. Existing sites can be updated cleanly via app.update_site_location without creating duplicates.

-- 1. Allow NULL accuracy_m and record location_source on phone handoff capture sessions.
alter table app.location_capture_sessions
  alter column accuracy_m drop not null,
  add column if not exists location_source text not null default 'device_gps';

alter table app.location_capture_sessions
  drop constraint if exists location_capture_sessions_accuracy_m_check,
  drop constraint if exists location_capture_sessions_source_check;

alter table app.location_capture_sessions
  add constraint location_capture_sessions_accuracy_m_check
    check (accuracy_m is null or (accuracy_m > 0 and accuracy_m <= 5000)),
  add constraint location_capture_sessions_source_check
    check (location_source in (
      'device_gps','google_maps_pin','google_maps_query','google_maps_viewport','plus_code','geocoded_search','manual_pin'
    ));

-- 2. Add provenance and explicit verification metadata to app.sites.
alter table app.sites
  add column if not exists location_source text not null default 'manual_pin',
  add column if not exists source_accuracy_m numeric(8, 1),
  add column if not exists admin_verified boolean not null default false,
  add column if not exists verified_at timestamptz;

alter table app.sites
  drop constraint if exists sites_location_source_check,
  drop constraint if exists sites_source_accuracy_check;

alter table app.sites
  add constraint sites_location_source_check
    check (location_source in (
      'device_gps','phone_handoff','google_maps_pin','google_maps_query','google_maps_viewport','plus_code','geocoded_search','manual_pin'
    )),
  add constraint sites_source_accuracy_check
    check (source_accuracy_m is null or (source_accuracy_m > 0 and source_accuracy_m <= 5000));

-- 3. Update phone handoff submit & get functions to preserve honest nullable accuracy and source.
drop function if exists app.submit_location_capture(text, numeric, numeric, numeric, integer);
create or replace function app.submit_location_capture(
  p_token_hash text,
  p_lat numeric,
  p_lng numeric,
  p_accuracy numeric default null,
  p_samples integer default 1,
  p_source text default 'device_gps'
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $
declare
  v_s app.location_capture_sessions;
  v_src text := coalesce(nullif(trim(p_source), ''), 'device_gps');
  v_acc numeric := case when v_src = 'device_gps' then round(p_accuracy, 1) else null end;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64} then
    raise exception 'CAPTURE_NOT_FOUND' using errcode = '22023';
  end if;
  if v_src not in ('device_gps','google_maps_pin','google_maps_query','google_maps_viewport','plus_code','geocoded_search','manual_pin') then
    raise exception 'INVALID_LOCATION_SOURCE' using errcode = '22023';
  end if;
  if p_lat is null or p_lng is null or p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180
     or (v_src = 'device_gps' and (v_acc is null or v_acc <= 0 or v_acc > 5000))
     or p_samples is null or p_samples < 1 or p_samples > 500 then
    raise exception 'INVALID_COORDINATES' using errcode = '22023';
  end if;

  select * into v_s from app.location_capture_sessions where token_hash = lower(p_token_hash) for update;
  if not found then raise exception 'CAPTURE_NOT_FOUND' using errcode = '22023'; end if;
  if v_s.expires_at <= now() then raise exception 'CAPTURE_EXPIRED' using errcode = '55000'; end if;
  if v_s.submit_count >= 10 then raise exception 'CAPTURE_LIMIT' using errcode = '55000'; end if;

  update app.location_capture_sessions
     set latitude = round(p_lat, 6),
         longitude = round(p_lng, 6),
         accuracy_m = v_acc,
         sample_count = p_samples,
         location_source = v_src,
         captured_at = now(),
         submit_count = submit_count + 1
   where id = v_s.id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (v_s.organization_id, v_s.created_by_user_id, 'site.location_captured_by_phone', 'location_capture', v_s.id,
          jsonb_build_object('location_source', v_src, 'accuracy_m', v_acc, 'samples', p_samples));

  return jsonb_build_object('ok', true);
end $;

create or replace function app.get_location_capture(p_org uuid, p_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = app, pg_temp set row_security = off
as $
declare
  v_s app.location_capture_sessions;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  select * into v_s from app.location_capture_sessions
   where id = p_id and organization_id = p_org and created_by_user_id = app.current_auth_user_id();
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if v_s.captured_at is not null then
    return jsonb_build_object(
      'status', 'captured',
      'latitude', v_s.latitude,
      'longitude', v_s.longitude,
      'accuracy_m', v_s.accuracy_m,
      'location_source', v_s.location_source,
      'samples', v_s.sample_count,
      'captured_at', v_s.captured_at,
      'expires_at', v_s.expires_at
    );
  end if;
  if v_s.expires_at <= now() then return jsonb_build_object('status', 'expired'); end if;
  return jsonb_build_object('status', 'pending', 'expires_at', v_s.expires_at);
end $;

-- 4. Update list_sites, create_site, and add update_site_location with provenance & verification.
create or replace function app.list_sites(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor','employee']);
  return (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'name', name,
          'address', address,
          'latitude', latitude,
          'longitude', longitude,
          'radius_m', geofence_radius_m,
          'polygon', geofence_polygon,
          'accuracy_limit_m', accuracy_limit_m,
          'location_source', location_source,
          'source_accuracy_m', source_accuracy_m,
          'admin_verified', admin_verified,
          'verified_at', verified_at,
          'status', status
        ) order by name
      ),
      '[]'
    )
    from app.sites where organization_id = p_org
  );
end $;

drop function if exists app.create_site(uuid, text, text, numeric, numeric, integer, integer);
create or replace function app.create_site(
  p_org uuid,
  p_name text,
  p_address text,
  p_lat numeric,
  p_lng numeric,
  p_radius integer,
  p_accuracy_limit integer default 50,
  p_location_source text default 'manual_pin',
  p_source_accuracy_m numeric default null,
  p_admin_verified boolean default false
) returns uuid
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $
declare
  v_id uuid;
  v_src text := coalesce(nullif(trim(p_location_source), ''), 'manual_pin');
  v_acc numeric := case when v_src in ('device_gps','phone_handoff') and p_source_accuracy_m is not null
                        then round(p_source_accuracy_m, 1) else null end;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_lat is null or p_lng is null or p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180 then
    raise exception 'INVALID_COORDINATES' using errcode = '22023';
  end if;
  if v_src not in ('device_gps','phone_handoff','google_maps_pin','google_maps_query','google_maps_viewport','plus_code','geocoded_search','manual_pin') then
    raise exception 'INVALID_LOCATION_SOURCE' using errcode = '22023';
  end if;
  if p_admin_verified is not true then
    raise exception 'SITE_VERIFICATION_REQUIRED' using errcode = '22023';
  end if;

  insert into app.sites(
    organization_id, name, address, latitude, longitude, geofence_radius_m, accuracy_limit_m,
    location_source, source_accuracy_m, admin_verified, verified_at
  )
  values (
    p_org, trim(p_name), nullif(trim(coalesce(p_address, '')), ''), round(p_lat, 7), round(p_lng, 7),
    p_radius, p_accuracy_limit, v_src, v_acc, true, now()
  )
  returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'site.created', 'site', v_id,
          jsonb_build_object(
            'latitude', round(p_lat, 7),
            'longitude', round(p_lng, 7),
            'radius_m', p_radius,
            'accuracy_limit_m', p_accuracy_limit,
            'location_source', v_src,
            'source_accuracy_m', v_acc,
            'admin_verified', true
          ));
  return v_id;
end $;

create or replace function app.update_site_location(
  p_org uuid,
  p_site_id uuid,
  p_name text,
  p_address text,
  p_lat numeric,
  p_lng numeric,
  p_radius integer,
  p_accuracy_limit integer default 50,
  p_location_source text default 'manual_pin',
  p_source_accuracy_m numeric default null,
  p_admin_verified boolean default false
) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $
declare
  v_src text := coalesce(nullif(trim(p_location_source), ''), 'manual_pin');
  v_acc numeric := case when v_src in ('device_gps','phone_handoff') and p_source_accuracy_m is not null
                        then round(p_source_accuracy_m, 1) else null end;
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager']);
  if p_lat is null or p_lng is null or p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180 then
    raise exception 'INVALID_COORDINATES' using errcode = '22023';
  end if;
  if v_src not in ('device_gps','phone_handoff','google_maps_pin','google_maps_query','google_maps_viewport','plus_code','geocoded_search','manual_pin') then
    raise exception 'INVALID_LOCATION_SOURCE' using errcode = '22023';
  end if;
  if p_admin_verified is not true then
    raise exception 'SITE_VERIFICATION_REQUIRED' using errcode = '22023';
  end if;

  update app.sites
     set name = trim(p_name),
         address = nullif(trim(coalesce(p_address, '')), ''),
         latitude = round(p_lat, 7),
         longitude = round(p_lng, 7),
         geofence_radius_m = p_radius,
         accuracy_limit_m = p_accuracy_limit,
         location_source = v_src,
         source_accuracy_m = v_acc,
         admin_verified = true,
         verified_at = now(),
         updated_at = now()
   where id = p_site_id and organization_id = p_org;

  if not found then
    raise exception 'SITE_NOT_FOUND' using errcode = '22023';
  end if;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'site.location_updated', 'site', p_site_id,
          jsonb_build_object(
            'latitude', round(p_lat, 7),
            'longitude', round(p_lng, 7),
            'radius_m', p_radius,
            'accuracy_limit_m', p_accuracy_limit,
            'location_source', v_src,
            'source_accuracy_m', v_acc,
            'admin_verified', true
          ));

  return jsonb_build_object('id', p_site_id, 'updated', true);
end $;

do $ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'submit_location_capture','get_location_capture','list_sites','create_site','update_site_location'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $;

commit;

-- ============================================================
-- db/migrations/202612210037_anti_fraud_and_shared_devices.sql
-- ============================================================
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


-- ============================================================
-- db/migrations/202612210039_kyc_lock_roles_sites_shared_block.sql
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
                  'Same device spotted — blocked by anti-fraud policy',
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
-- db/migrations/202612210041_early_leave_upgrade.sql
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
-- db/migrations/202612210043_location_precheck.sql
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
      'message', format('GPS accuracy is too wide (±%s m; max allowed ±%s m). Wait a moment and retry location.', round(p_accuracy_m::numeric, 0), v_site.accuracy_limit_m)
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
      when v_boundary_uncertain then format('Inside %s (near boundary — supervisor may review).', v_site.name)
      else format('Location confirmed at %s.', v_site.name)
    end
  );
end $$;

revoke all on function app.check_my_location(uuid, numeric, numeric, numeric) from public;

