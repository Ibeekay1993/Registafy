-- REGISTAFY runtime grants v14: EXECUTE-only access for updated site provenance & location capture commands.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'submit_location_capture','get_location_capture','list_sites','create_site','update_site_location'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
