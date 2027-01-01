-- REGISTAFY runtime grants v12: EXECUTE-only access for check-in security policies & browser claim guard.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_checkin_policy','save_checkin_policy','check_and_claim_browser','check_biometric_verification_valid'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
