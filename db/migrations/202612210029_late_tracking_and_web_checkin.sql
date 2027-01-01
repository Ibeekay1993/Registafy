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
