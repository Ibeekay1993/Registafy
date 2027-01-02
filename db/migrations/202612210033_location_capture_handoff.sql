-- REGISTAFY migration 0033: Laptop -> phone GPS handoff for setting an exact site location.
-- Laptops have no GPS chip, so browsers estimate their position from Wi-Fi / ISP data (often km off).
-- An owner/admin/HR on a laptop creates a short-lived capture session, scans a QR code with their phone,
-- the phone captures averaged high-accuracy GPS, and the laptop receives the coordinate to confirm & save.
-- Only SHA-256(token) is stored. Sessions expire after 15 minutes. The coordinate is never applied to a
-- site automatically: the signed-in admin must confirm and save it on the laptop.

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

  -- Only one live session per admin: expire any previous unfinished ones.
  update app.location_capture_sessions
     set expires_at = now()
   where organization_id = p_org and created_by_user_id = app.current_auth_user_id()
     and expires_at > now();

  -- Housekeeping: drop sessions older than 1 day.
  delete from app.location_capture_sessions where created_at < now() - interval '1 day';

  insert into app.location_capture_sessions(organization_id, created_by_user_id, token_hash, expires_at)
  values (p_org, app.current_auth_user_id(), lower(p_token_hash), v_expires)
  returning id into v_id;

  return jsonb_build_object('id', v_id, 'expires_at', v_expires);
end $$;

-- Public (token-holder) preview: returns only the organisation display name and expiry.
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

-- Public (token-holder) submit: stores the averaged phone GPS fix. Can be retaken a few times before expiry.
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

-- Laptop poll: only the admin who created the session can read the captured coordinate.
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
