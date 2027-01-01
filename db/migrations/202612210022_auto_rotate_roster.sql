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
