-- REGISTAFY Neon Verification Query (read-only)
-- Paste into the Neon SQL Editor to check if schema, functions, runtime role and grants are ready.

select 'role_registafy_runtime' as check_name,
       case when exists (select 1 from pg_roles where rolname = 'registafy_runtime' and rolcanlogin and not rolsuper and not rolbypassrls)
            then 'OK' else 'MISSING_OR_UNSAFE' end as status
union all
select 'table_' || t.tablename,
       case when exists (select 1 from pg_tables where schemaname = 'app' and tablename = t.tablename)
            then 'OK' else 'MISSING' end
from (values
  ('organizations'), ('organization_memberships'), ('employees'),
  ('sites'), ('shifts'), ('shift_assignments'), ('attendance_events'),
  ('attendance_reviews'), ('audit_events'), ('devices'), ('device_challenges'),
  ('early_leave_requests'), ('member_invitations'), ('invite_tokens'), ('invite_code_attempts'), ('organization_schedules'),
  ('biometric_credentials'), ('biometric_challenges'), ('biometric_verifications'), ('attendance_evidence'),
  ('employee_face_profiles'), ('browser_device_claims'), ('location_capture_sessions')
) as t(tablename)
union all
select 'rls_disabled_tables',
       coalesce((select string_agg(tablename, ', ') from pg_tables where schemaname = 'app' and rowsecurity = false), 'OK (all enabled)')
union all
select 'runtime_table_grants_count',
       (select count(*)::text from information_schema.role_table_grants where grantee = 'registafy_runtime' and table_schema = 'app')
       || case when (select count(*) from information_schema.role_table_grants where grantee = 'registafy_runtime' and table_schema = 'app') = 0
               then ' (OK - zero direct table grants)' else ' (WARNING - revoke direct grants)' end
union all
select 'runtime_executable_functions',
       (select count(*)::text from information_schema.routine_privileges where grantee = 'registafy_runtime' and routine_schema = 'app' and privilege_type = 'EXECUTE');
