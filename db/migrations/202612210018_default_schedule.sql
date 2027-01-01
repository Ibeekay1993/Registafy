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
