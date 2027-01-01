-- Tamper-evident hash chain (blueprint 6.5) on attendance events and audit events.
-- Each row stores the hash of the previous row in the same organisation plus its own
-- content. Changing or deleting any old row breaks verification.

alter table app.attendance_events
  add column if not exists seq bigint generated always as identity,
  add column if not exists prev_hash text, add column if not exists hash text;
alter table app.audit_events
  add column if not exists seq bigint generated always as identity,
  add column if not exists prev_hash text, add column if not exists hash text;

create or replace function app.chain_hash() returns trigger
language plpgsql set timezone = 'UTC' set search_path = app, pg_temp
as $$
declare v_prev text; v_key uuid := coalesce(NEW.organization_id, '00000000-0000-0000-0000-000000000000'::uuid);
begin
  perform pg_advisory_xact_lock(hashtextextended(TG_TABLE_NAME || v_key::text, 0));
  execute format('select hash from app.%I where coalesce(organization_id, %L::uuid) = $1 and hash is not null order by seq desc limit 1',
                 TG_TABLE_NAME, '00000000-0000-0000-0000-000000000000') into v_prev using v_key;
  NEW.prev_hash := coalesce(v_prev, 'GENESIS');
  NEW.hash := encode(sha256(convert_to(NEW.prev_hash || (to_jsonb(NEW) - 'hash' - 'prev_hash')::text, 'UTF8')), 'hex');
  return NEW;
end $$;

drop trigger if exists attendance_events_chain on app.attendance_events;
create trigger attendance_events_chain before insert on app.attendance_events
  for each row execute function app.chain_hash();
drop trigger if exists audit_events_chain on app.audit_events;
create trigger audit_events_chain before insert on app.audit_events
  for each row execute function app.chain_hash();

create or replace function app.verify_chain(p_table text, p_org uuid)
returns boolean language plpgsql stable set timezone = 'UTC' set search_path = app, pg_temp
as $$
declare r record; v_prev text := null; v_expected text; v_key uuid := coalesce(p_org, '00000000-0000-0000-0000-000000000000'::uuid);
begin
  if p_table not in ('attendance_events','audit_events') then raise exception 'unsupported table'; end if;
  for r in execute format('select to_jsonb(t) as j from app.%I t where coalesce(t.organization_id, %L::uuid) = $1 and t.hash is not null order by t.seq',
                          p_table, '00000000-0000-0000-0000-000000000000') using v_key loop
    v_expected := encode(sha256(convert_to(
      coalesce(v_prev, 'GENESIS') || ((r.j - 'hash' - 'prev_hash')::text), 'UTF8')), 'hex');
    if (r.j->>'prev_hash') is distinct from coalesce(v_prev, 'GENESIS') or (r.j->>'hash') <> v_expected then
      return false; end if;
    v_prev := r.j->>'hash';
  end loop;
  return true;
end $$;
revoke all on function app.verify_chain(text, uuid) from public;
