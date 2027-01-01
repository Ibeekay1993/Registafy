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
