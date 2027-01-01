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
