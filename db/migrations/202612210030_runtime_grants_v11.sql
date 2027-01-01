-- REGISTAFY runtime grants v11: EXECUTE-only access for updated record_attendance_event & lateness_report.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('record_attendance_event','lateness_report')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
