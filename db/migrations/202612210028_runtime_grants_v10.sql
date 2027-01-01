-- REGISTAFY runtime grants v10: EXECUTE-only access for reference face profiles.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_my_face_profile','save_my_face_photo','delete_my_face_photo',
             'list_employee_face_status','get_employee_face_photo'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
