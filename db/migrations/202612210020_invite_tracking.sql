-- REGISTAFY migration 0020: Track whether an invite link has been shared/sent and via which channel.
alter table app.invite_tokens
  add column if not exists sent_at timestamptz,
  add column if not exists sent_via text check (sent_via is null or sent_via in ('copy', 'whatsapp', 'email'));

create or replace function app.mark_invite_sent(
  p_org uuid,
  p_kind text,
  p_target_id uuid,
  p_via text
)
returns void
language plpgsql security definer set search_path = app, pg_temp set row_security = off
as $$
begin
  if p_via not in ('copy', 'whatsapp', 'email') then
    raise exception 'INVALID_CHANNEL' using errcode = '22023';
  end if;
  if p_kind = 'employee' then
    perform app.require_role(p_org, array['owner','admin','hr_manager']);
    update app.invite_tokens
       set sent_at = now(), sent_via = p_via
     where organization_id = p_org and kind = 'employee' and employee_id = p_target_id
       and used_at is null and revoked_at is null;
  elsif p_kind = 'member' then
    perform app.require_role(p_org, array['owner','admin']);
    update app.invite_tokens
       set sent_at = now(), sent_via = p_via
     where organization_id = p_org and kind = 'member' and member_invitation_id = p_target_id
       and used_at is null and revoked_at is null;
  else
    raise exception 'INVALID_KIND' using errcode = '22023';
  end if;
end $$;

create or replace function app.list_employees(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','supervisor','auditor']);
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'id', e.id,
            'employee_number', e.employee_number,
            'name', e.first_name || ' ' || e.last_name,
            'work_email', e.work_email,
            'department', e.department,
            'job_title', e.job_title,
            'status', e.employment_status,
            'invite_sent_at', t.sent_at,
            'invite_sent_via', t.sent_via,
            'invite_expires_at', t.expires_at
          ) order by e.employee_number), '[]')
          from app.employees e
          left join lateral (
            select sent_at, sent_via, expires_at
              from app.invite_tokens it
             where it.organization_id = e.organization_id
               and it.kind = 'employee'
               and it.employee_id = e.id
               and it.revoked_at is null
             order by it.created_at desc
             limit 1
          ) t on true
          where e.organization_id = p_org);
end $$;

create or replace function app.list_members(p_org uuid) returns jsonb
language plpgsql security definer set search_path = app, pg_temp set row_security = off as $$
begin
  perform app.require_role(p_org, array['owner','admin','hr_manager','auditor']);
  return jsonb_build_object(
   'members', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'email', email, 'role', role, 'status', status) order by role, email), '[]')
               from app.organization_memberships where organization_id = p_org),
   'invitations', (select coalesce(jsonb_agg(jsonb_build_object(
               'id', m.id, 'email', m.email, 'role', m.role, 'status', m.status, 'created_at', m.created_at,
               'invite_sent_at', t.sent_at, 'invite_sent_via', t.sent_via, 'invite_expires_at', t.expires_at
             ) order by m.created_at desc), '[]')
             from app.member_invitations m
             left join lateral (
               select sent_at, sent_via, expires_at
                 from app.invite_tokens it
                where it.organization_id = m.organization_id
                  and it.kind = 'member'
                  and it.member_invitation_id = m.id
                  and it.revoked_at is null
                order by it.created_at desc
                limit 1
             ) t on true
             where m.organization_id = p_org and m.status = 'pending'));
end $$;

revoke all on function app.mark_invite_sent(uuid, text, uuid, text) from public;
