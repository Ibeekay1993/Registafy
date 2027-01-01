-- Runtime EXECUTE grants for biometrics and management commands (migration 013).
-- Run after migrations 005, 010, and 012. Zero direct table or sequence privileges.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_biometric_challenge','consume_biometric_challenge','register_biometric_credential',
             'list_my_biometrics','get_biometric_credential_for_auth','record_biometric_verification',
             'revoke_my_biometric','attach_attendance_evidence','activate_organization',
             'revoke_invitation','update_employee_status','list_devices','toggle_site_status',
             'pending_invitation_count','list_members','list_attendance','my_attendance',
             'create_organization'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
