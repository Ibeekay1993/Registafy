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
