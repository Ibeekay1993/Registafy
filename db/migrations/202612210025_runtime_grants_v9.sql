-- REGISTAFY runtime grants v9: EXECUTE-only access for single-use 6-digit invite codes.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'issue_invite_token','attach_invite_code','check_invite_code_rate_limit',
             'record_invite_code_attempt','preview_invite_code','accept_invite_code'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
