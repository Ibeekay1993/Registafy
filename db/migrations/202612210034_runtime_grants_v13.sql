-- REGISTAFY runtime grants v13: EXECUTE-only access for laptop -> phone GPS location capture handoff.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_location_capture','preview_location_capture','submit_location_capture','get_location_capture'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
