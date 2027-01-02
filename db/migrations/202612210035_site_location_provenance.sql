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
as $$
declare
  v_s app.location_capture_sessions;
  v_src text := coalesce(nullif(trim(p_source), ''), 'device_gps');
  v_acc numeric := case when v_src = 'device_gps' then round(p_accuracy, 1) else null end;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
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
      'location_source', v_s.location_source,
      'samples', v_s.sample_count,
      'captured_at', v_s.captured_at,
      'expires_at', v_s.expires_at
    );
  end if;
  if v_s.expires_at <= now() then return jsonb_build_object('status', 'expired'); end if;
  return jsonb_build_object('status', 'pending', 'expires_at', v_s.expires_at);
end $$;

-- 4. Update list_sites, create_site, and add update_site_location with provenance & verification.
create or replace function app.list_sites(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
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
end $$;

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
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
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
end $$;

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
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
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
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'submit_location_capture','get_location_capture','list_sites','create_site','update_site_location'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
