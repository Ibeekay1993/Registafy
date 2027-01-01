-- REGISTAFY migration 0024: Unique single-use 6-digit invite codes.
-- Gives every invited employee or member a personal 6-digit code alongside their one-click link.
-- Raw codes are NEVER stored — only their SHA-256 hex digest.
-- Active codes are unique across all unused, unrevoked invitations and expire immediately once used
-- (with a 365-day safety ceiling and per-IP rate limiting against brute-force guessing).

alter table app.invite_tokens
  add column if not exists code_hash text;

do $$ begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'invite_tokens_code_hash_hex'
       and conrelid = 'app.invite_tokens'::regclass
  ) then
    alter table app.invite_tokens
      add constraint invite_tokens_code_hash_hex
      check (code_hash is null or code_hash ~ '^[0-9a-f]{64}$');
  end if;
end $$;

create unique index if not exists invite_tokens_active_code_hash
  on app.invite_tokens(code_hash)
  where code_hash is not null and used_at is null and revoked_at is null;

-- NDPA-aligned brute-force throttle: stores only SHA-256(client_ip), never raw IPs.
create table if not exists app.invite_code_attempts (
  id uuid primary key default gen_random_uuid(),
  ip_hash text not null check (ip_hash ~ '^[0-9a-f]{64}$'),
  succeeded boolean not null default false,
  attempted_at timestamptz not null default now()
);
create index if not exists invite_code_attempts_lookup
  on app.invite_code_attempts(ip_hash, attempted_at desc)
  where succeeded = false;
alter table app.invite_code_attempts enable row level security;

-- Extend TTL ceiling in issue_invite_token up to 365 days so single-use invite codes stay valid until used.
create or replace function app.issue_invite_token(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_token_hash text,
  p_ttl_days integer default 365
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
  v_exp timestamptz := now() + make_interval(days => least(greatest(coalesce(p_ttl_days, 365), 1), 365));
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

-- Attach a unique SHA-256 hashed 6-digit invite code to an active invite row.
create or replace function app.attach_invite_code(
  p_org uuid,
  p_invite_id uuid,
  p_code_hash text
)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
declare
  v_kind text;
begin
  if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_CODE_HASH' using errcode = '22023';
  end if;

  select kind into v_kind
    from app.invite_tokens
   where id = p_invite_id and organization_id = p_org and used_at is null and revoked_at is null;
  if not found then
    raise exception 'INVITE_NOT_FOUND' using errcode = '42501';
  end if;

  if v_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
  else
    perform app.require_role(p_org, array['owner','admin']);
  end if;

  update app.invite_tokens
     set code_hash = lower(p_code_hash)
   where id = p_invite_id and organization_id = p_org;
end $$;

-- Rate limit: allow up to 10 failed 6-digit code attempts per IP hash per 15 minutes.
create or replace function app.check_invite_code_rate_limit(p_ip_hash text)
returns boolean
language sql stable security definer set search_path = app, pg_temp set row_security = off
as $$
  select (
    select count(*)
      from app.invite_code_attempts
     where ip_hash = lower(trim(p_ip_hash))
       and succeeded = false
       and attempted_at > now() - interval '15 minutes'
  ) < 10
$$;

create or replace function app.record_invite_code_attempt(p_ip_hash text, p_succeeded boolean)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  if p_ip_hash is null or p_ip_hash !~ '^[0-9a-f]{64}$' then
    return;
  end if;
  insert into app.invite_code_attempts(ip_hash, succeeded)
  values (lower(p_ip_hash), coalesce(p_succeeded, false));
  delete from app.invite_code_attempts where attempted_at < now() - interval '24 hours';
end $$;

-- Public non-sensitive preview by hashed 6-digit code.
-- Checks active (unused, unrevoked) row first; falls back to most recent matching row for honest error reason.
create or replace function app.preview_invite_code(p_code_hash text)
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
  left join lateral (
    select *
      from app.invite_tokens it
     where it.code_hash = lower(trim(p_code_hash))
     order by (it.used_at is null and it.revoked_at is null) desc, it.created_at desc
     limit 1
  ) t on true
  left join app.organizations o on o.id = t.organization_id
  left join app.employees e on e.id = t.employee_id and e.organization_id = t.organization_id
  limit 1
$$;

-- Atomic single-use redemption by hashed 6-digit code.
-- Enforces exact email match against the server-verified JWT email claim and marks used_at immediately.
create or replace function app.accept_invite_code(p_code_hash text, p_verified_email text)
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
   where code_hash = lower(trim(p_code_hash))
     and used_at is null
     and revoked_at is null
   for update;
  if not found then
    if exists (select 1 from app.invite_tokens where code_hash = lower(trim(p_code_hash)) and used_at is not null) then
      raise exception 'INVITE_USED' using errcode = '55000';
    end if;
    raise exception 'INVITE_NOT_FOUND' using errcode = '42501';
  end if;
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

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'issue_invite_token','attach_invite_code','check_invite_code_rate_limit',
             'record_invite_code_attempt','preview_invite_code','accept_invite_code'
           )
  loop execute format('revoke all on function %s from public', f); end loop;
end $$;
