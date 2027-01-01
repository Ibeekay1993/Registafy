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
