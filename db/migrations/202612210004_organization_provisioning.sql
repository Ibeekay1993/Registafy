-- Server-only organisation provisioning and membership discovery.
-- The caller must verify the Neon Auth JWT and set app.auth_user_id transaction-locally.
-- The authenticated user ID is read from transaction context, never supplied as a body field.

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
  v_organization_id uuid;
begin
  v_user_id := app.current_auth_user_id();
  if v_user_id is null or length(trim(v_user_id)) = 0 then
    raise exception 'Authentication required' using errcode = '28000';
  end if;

  if p_email is null or length(trim(p_email)) < 5 then
    raise exception 'A verified account email is required' using errcode = '22023';
  end if;

  if p_timezone is null or not exists (
    select 1 from pg_catalog.pg_timezone_names where name = p_timezone
  ) then
    raise exception 'Invalid organisation timezone' using errcode = '22023';
  end if;

  insert into app.organizations (legal_name, display_name, slug, timezone, status)
  values (trim(p_legal_name), trim(p_display_name), lower(trim(p_slug)), p_timezone, 'pending')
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

create or replace function app.list_my_organizations()
returns table (
  organization_id uuid,
  legal_name text,
  display_name text,
  slug text,
  timezone text,
  organization_status text,
  member_role text
)
language sql
stable
security definer
set search_path = app, pg_temp
set row_security = off
as $$
  select o.id, o.legal_name, o.display_name, o.slug, o.timezone, o.status, m.role
  from app.organization_memberships m
  join app.organizations o on o.id = m.organization_id
  where m.auth_user_id = app.current_auth_user_id()
    and m.status = 'active'
  order by o.display_name
$$;

revoke all on function app.create_organization(text, text, text, text, text) from public;
revoke all on function app.list_my_organizations() from public;
