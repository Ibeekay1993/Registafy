-- REGISTAFY runtime grants v17: EXECUTE-only access for migration 0041 early leave functions.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('request_early_leave','cancel_early_leave','decide_early_leave','list_early_leave')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
