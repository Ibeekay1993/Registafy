-- REGISTAFY runtime grants v16: EXECUTE-only access for migration 0039 functions.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_employee','update_employee_site','list_employees',
             'change_member_role','get_my_role_notifications','dismiss_role_notification','list_members',
             'get_my_face_profile','save_my_face_photo','delete_my_face_photo','revoke_my_biometric',
             'request_biometric_reset','list_biometric_reset_requests',
             'admin_reset_employee_biometrics','decide_biometric_reset_request',
             'get_checkin_policy','my_today','record_attendance_event','record_attendance_with_evidence','list_shared_device_alerts'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
