-- Runtime EXECUTE grants for the role-page commands (migration 011). Run after migration 005.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('org_overview','start_trial','list_members','invite_member','list_employees',
             'create_employee','claim_invitations','list_sites','create_site','create_shift','list_shifts','assign_shift','list_assignments',
             'list_attendance','my_today','my_attendance','list_early_leave','list_audit')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
revoke all on function app.require_role(uuid, text[]) from registafy_runtime;
