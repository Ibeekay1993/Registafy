-- REGISTAFY migration 0026: Enforce 7-day maximum expiry for invite links and 6-digit codes.
-- Invitations are strictly for activation, tied to one specific email/employee, single-use,
-- and expire automatically after at most 7 days (or immediately once used or revoked).

update app.invite_tokens
   set expires_at = now() + interval '7 days'
 where used_at is null
   and revoked_at is null
   and expires_at > now() + interval '7 days';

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
  v_exp timestamptz := now() + make_interval(days => least(greatest(coalesce(p_ttl_days, 7), 1), 7));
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
          jsonb_build_object('kind', p_kind, 'role', v_role, 'expires_in_days', least(greatest(coalesce(p_ttl_days, 7), 1), 7)));

  return jsonb_build_object('invite_id', v_id, 'email', v_email, 'role', v_role, 'expires_at', v_exp);
end $$;

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname = 'issue_invite_token'
  loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to registafy_runtime', f);
  end loop;
end $$;
