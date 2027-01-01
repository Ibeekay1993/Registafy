-- REGISTAFY migration 0015: Invite-only worker & member onboarding via hashed single-use tokens.
-- Employees can no longer self-register openly; they must follow a valid organisation invite link.
-- Raw invite tokens are NEVER stored in PostgreSQL — only their SHA-256 hex digest.

create table if not exists app.invite_tokens (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references app.organizations(id) on delete restrict,
  kind text not null check (kind in ('employee', 'member')),
  employee_id uuid,
  member_invitation_id uuid,
  email text not null check (email = lower(email) and position('@' in email) > 1),
  role text not null check (role in ('admin', 'hr_manager', 'supervisor', 'auditor', 'employee')),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  created_by_user_id text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days'),
  used_at timestamptz,
  used_by_user_id text,
  revoked_at timestamptz,
  check ((kind = 'employee' and employee_id is not null and member_invitation_id is null)
      or (kind = 'member' and member_invitation_id is not null and employee_id is null)),
  foreign key (employee_id, organization_id)
    references app.employees(id, organization_id) on delete restrict
);
create index if not exists invite_tokens_org_target
  on app.invite_tokens(organization_id, kind, email, created_at desc);
alter table app.invite_tokens enable row level security;

-- Create/rotate a hashed invite token for an invited employee or pending member invitation.
-- Caller must already hold the right role (checked in the public RPC wrapper).
create or replace function app.issue_invite_token(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_token_hash text,
  p_ttl_days integer default 7
)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_email text;
  v_role text;
  v_emp_id uuid := null;
  v_mem_id uuid := null;
  v_id uuid;
  v_exp timestamptz := now() + make_interval(days => least(greatest(coalesce(p_ttl_days, 7), 1), 30));
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_TOKEN_HASH' using errcode = '22023';
  end if;

  if p_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
    select id, lower(trim(work_email)), 'employee'
      into v_emp_id, v_email, v_role
      from app.employees
     where id = p_target_id and organization_id = p_org and employment_status = 'invited';
    if not found or v_email is null then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'employee' and employee_id = v_emp_id
       and used_at is null and revoked_at is null;
  elsif p_kind = 'member' then
    perform app.require_role(p_org, array['owner','admin']);
    select id, lower(trim(email)), role
      into v_mem_id, v_email, v_role
      from app.member_invitations
     where id = p_target_id and organization_id = p_org and status = 'pending';
    if not found then
      raise exception 'INVITE_TARGET_NOT_FOUND' using errcode = '42501';
    end if;
    if v_role = 'admin' and not app.has_organization_role(p_org, array['owner']) then
      raise exception 'FORBIDDEN' using errcode = '42501';
    end if;
    update app.invite_tokens
       set revoked_at = now()
     where organization_id = p_org and kind = 'member' and member_invitation_id = v_mem_id
       and used_at is null and revoked_at is null;
  else
    raise exception 'INVALID_INVITE_KIND' using errcode = '22023';
  end if;

  insert into app.invite_tokens(
    organization_id, kind, employee_id, member_invitation_id, email, role, token_hash, created_by_user_id, expires_at
  ) values (
    p_org, p_kind, v_emp_id, v_mem_id, v_email, v_role, lower(p_token_hash), app.current_auth_user_id(), v_exp
  ) returning id into v_id;

  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
  values (p_org, app.current_auth_user_id(), 'invite.issued', 'invite_token', v_id,
          jsonb_build_object('kind', p_kind, 'role', v_role));

  return jsonb_build_object('invite_id', v_id, 'email', v_email, 'role', v_role, 'expires_at', v_exp);
end $$;

-- Public, non-sensitive invite preview by SHA-256 hash. Never returns tenant IDs or other rows.
create or replace function app.preview_invite_token(p_token_hash text)
returns jsonb
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select case
    when t.id is null then jsonb_build_object('valid', false, 'reason', 'not_found')
    when t.used_at is not null then jsonb_build_object('valid', false, 'reason', 'used')
    when t.revoked_at is not null then jsonb_build_object('valid', false, 'reason', 'revoked')
    when t.expires_at < now() then jsonb_build_object('valid', false, 'reason', 'expired')
    when o.status in ('suspended', 'closed') then jsonb_build_object('valid', false, 'reason', 'org_unavailable')
    else jsonb_build_object(
      'valid', true,
      'kind', t.kind,
      'organization_name', o.display_name,
      'email', t.email,
      'role', t.role,
      'first_name', e.first_name,
      'last_name', e.last_name,
      'expires_at', t.expires_at
    )
  end
  from (select 1) as seed
  left join app.invite_tokens t on t.token_hash = lower(trim(p_token_hash))
  left join app.organizations o on o.id = t.organization_id
  left join app.employees e on e.id = t.employee_id and e.organization_id = t.organization_id
  limit 1
$$;

-- Consume a single-use invite token for the currently authenticated user.
-- Enforces exact email match against the server-verified JWT email claim.
create or replace function app.accept_invite_token(p_token_hash text, p_verified_email text)
returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_user text := app.current_auth_user_id();
  v_email text := lower(trim(coalesce(p_verified_email, '')));
  v_tok app.invite_tokens;
  v_org app.organizations;
  v_mid uuid;
begin
  if v_user is null then raise exception 'Authentication required' using errcode = '28000'; end if;
  if v_email = '' or position('@' in v_email) < 2 then raise exception 'EMAIL_REQUIRED' using errcode = '22023'; end if;

  select * into v_tok from app.invite_tokens
   where token_hash = lower(trim(p_token_hash))
   for update;
  if not found then raise exception 'INVITE_NOT_FOUND' using errcode = '42501'; end if;
  if v_tok.used_at is not null then raise exception 'INVITE_USED' using errcode = '55000'; end if;
  if v_tok.revoked_at is not null then raise exception 'INVITE_REVOKED' using errcode = '42501'; end if;
  if v_tok.expires_at < now() then raise exception 'INVITE_EXPIRED' using errcode = '55000'; end if;
  if v_tok.email <> v_email then raise exception 'INVITE_EMAIL_MISMATCH' using errcode = '42501'; end if;

  select * into v_org from app.organizations where id = v_tok.organization_id;
  if not found or v_org.status in ('suspended', 'closed') then
    raise exception 'ORG_UNAVAILABLE' using errcode = '42501';
  end if;

  if v_tok.kind = 'employee' then
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (v_tok.organization_id, v_user, v_email, 'employee', 'active')
    on conflict (organization_id, auth_user_id) do nothing;

    select id into v_mid from app.organization_memberships
     where organization_id = v_tok.organization_id and auth_user_id = v_user;

    update app.employees
       set auth_user_id = v_user, membership_id = v_mid, employment_status = 'active', updated_at = now()
     where id = v_tok.employee_id and organization_id = v_tok.organization_id and auth_user_id is null;

    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
    values (v_tok.organization_id, v_user, 'employee.activated_by_invite', 'employee', v_tok.employee_id);
  else
    insert into app.organization_memberships(organization_id, auth_user_id, email, role, status)
    values (v_tok.organization_id, v_user, v_email, v_tok.role, 'active')
    on conflict (organization_id, auth_user_id) do nothing;

    update app.member_invitations
       set status = 'accepted', accepted_at = now()
     where id = v_tok.member_invitation_id and organization_id = v_tok.organization_id;

    insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id, metadata)
    values (v_tok.organization_id, v_user, 'member.joined_by_invite', 'invitation', v_tok.member_invitation_id,
            jsonb_build_object('role', v_tok.role));
  end if;

  update app.invite_tokens
     set used_at = now(), used_by_user_id = v_user
   where id = v_tok.id;

  return jsonb_build_object(
    'organization_id', v_org.id,
    'display_name', v_org.display_name,
    'organization_status', v_org.status,
    'role', v_tok.role,
    'dashboard_path', case v_tok.role
      when 'admin' then '/app/admin'
      when 'hr_manager' then '/app/hr'
      when 'supervisor' then '/app/supervisor'
      when 'auditor' then '/app/audit'
      else '/employee/home'
    end
  );
end $$;

-- Also revoke outstanding invite tokens when revoking a member invitation.
create or replace function app.revoke_invitation(p_org uuid, p_invitation uuid) returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin']);
  update app.member_invitations set status = 'revoked'
   where id = p_invitation and organization_id = p_org and status = 'pending';
  if not found then raise exception 'INVITATION_NOT_FOUND' using errcode = '42501'; end if;
  update app.invite_tokens set revoked_at = now()
   where organization_id = p_org and kind = 'member' and member_invitation_id = p_invitation
     and used_at is null and revoked_at is null;
  insert into app.audit_events(organization_id, actor_user_id, action, target_type, target_id)
  values (p_org, app.current_auth_user_id(), 'member.invitation_revoked', 'invitation', p_invitation);
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('issue_invite_token','preview_invite_token','accept_invite_token','revoke_invitation')
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
