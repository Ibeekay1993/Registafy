-- REGISTAFY runtime grants v15: EXECUTE-only access for Phase 1 anti-fraud & shared-phone commands.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_checkin_policy','save_checkin_policy','bind_device',
             'check_biometric_verification_valid','attach_attendance_evidence',
             'record_attendance_event','record_attendance_with_evidence'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
