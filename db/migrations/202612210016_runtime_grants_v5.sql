-- Runtime EXECUTE grants for invite-token onboarding (migration 015).
-- Run after migrations 005, 010, 012, and 014. Zero direct table privileges.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('issue_invite_token','preview_invite_token','accept_invite_token','revoke_invitation')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
