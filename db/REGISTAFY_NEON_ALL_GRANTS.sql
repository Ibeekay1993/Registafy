-- REGISTAFY combined least-privilege runtime grants (EXECUTE only; zero table access).

begin;

-- ========================================================================
-- db/migrations/202612210005_neon_runtime_grants.sql
-- ========================================================================

-- REGISTAFY least-privilege runtime grants.
-- Run only AFTER creating the LOGIN role registafy_runtime in Neon Console
-- with a unique generated password. Never commit or paste that password.
-- Execute this migration as the Neon project owner / migration administrator.

grant usage on schema app to registafy_runtime;

-- The application may call only the two SECURITY DEFINER operations.
-- It receives no direct table privileges and cannot alter membership/role rows.
grant execute on function app.create_organization(text, text, text, text, text)
  to registafy_runtime;
grant execute on function app.list_my_organizations()
  to registafy_runtime;

-- Explicitly ensure the runtime role cannot perform direct table reads/writes.
revoke all privileges on all tables in schema app from registafy_runtime;
revoke all privileges on all sequences in schema app from registafy_runtime;

-- The RLS helper functions are not exposed directly to the runtime role.
revoke all on function app.current_auth_user_id() from registafy_runtime;
revoke all on function app.current_organization_id() from registafy_runtime;
revoke all on function app.has_organization_role(uuid, text[]) from registafy_runtime;

-- Default privileges must be set by the role that will own future migrations.
-- This migration does not grant those defaults automatically.

-- ========================================================================
-- db/migrations/202612210010_runtime_grants_v2.sql
-- ========================================================================

-- Extra runtime grants for the functions added in migrations 6-9.
-- Same rule as migration 5: the runtime role receives EXECUTE on commands only, never table access.
-- Run after migration 5 (needs the registafy_runtime login role).
grant execute on function app.request_device_challenge(uuid, text) to registafy_runtime;
grant execute on function app.bind_device(uuid,text,text,text,text,text,text,boolean,boolean,boolean,text) to registafy_runtime;
grant execute on function app.release_my_device(uuid, uuid) to registafy_runtime;
grant execute on function app.revoke_device(uuid, uuid, text) to registafy_runtime;
grant execute on function app.request_early_leave(uuid, date, text) to registafy_runtime;
grant execute on function app.decide_early_leave(uuid, uuid, boolean, text) to registafy_runtime;
grant execute on function app.review_attendance_event(uuid, uuid, text, text) to registafy_runtime;
grant execute on function app.record_attendance_event(uuid,uuid,text,uuid,numeric,numeric,numeric,timestamptz,boolean,boolean,text,boolean,integer,boolean,timestamptz,text) to registafy_runtime;
revoke all on function app.current_employee_id(uuid) from registafy_runtime;
revoke all on function app.verify_chain(text, uuid) from registafy_runtime;

-- ========================================================================
-- db/migrations/202612210012_runtime_grants_v3.sql
-- ========================================================================

-- Runtime EXECUTE grants for the role-page commands (migration 011). Run after migration 005.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('org_overview','start_trial','list_members','invite_member','list_employees',
             'create_employee','claim_invitations','list_sites','create_site','create_shift','list_shifts','assign_shift','list_assignments',
             'list_attendance','my_today','my_attendance','list_early_leave','list_audit')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;
revoke all on function app.require_role(uuid, text[]) from registafy_runtime;

-- ========================================================================
-- db/migrations/202612210014_runtime_grants_v4.sql
-- ========================================================================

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

-- ========================================================================
-- db/migrations/202612210016_runtime_grants_v5.sql
-- ========================================================================

-- Runtime EXECUTE grants for invite-token onboarding (migration 015).
-- Run after migrations 005, 010, 012, and 014. Zero direct table privileges.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('issue_invite_token','preview_invite_token','accept_invite_token','revoke_invitation')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210019_runtime_grants_v6.sql
-- ========================================================================

-- Runtime EXECUTE grants for default automatic schedule (migration 018).
grant execute on function app.get_default_schedule(uuid) to registafy_runtime;
grant execute on function app.save_default_schedule(uuid, boolean, text, uuid, time, time, integer[], integer) to registafy_runtime;

-- ========================================================================
-- db/migrations/202612210021_runtime_grants_v7.sql
-- ========================================================================

-- Runtime EXECUTE grants for invite sent/activated tracking (migration 020).
grant execute on function app.mark_invite_sent(uuid, text, uuid, text) to registafy_runtime;
grant execute on function app.list_employees(uuid) to registafy_runtime;
grant execute on function app.list_members(uuid) to registafy_runtime;

-- ========================================================================
-- db/migrations/202612210023_runtime_grants_v8.sql
-- ========================================================================

-- Runtime EXECUTE grants for automatic weekly shift rotation & worker schedule (migration 022).
grant execute on function app.generate_rotating_roster(uuid, uuid[], uuid, uuid[], date, integer, integer[], boolean) to registafy_runtime;
grant execute on function app.my_upcoming_shifts(uuid, integer) to registafy_runtime;

-- ========================================================================
-- db/migrations/202612210025_runtime_grants_v9.sql
-- ========================================================================

-- REGISTAFY runtime grants v9: EXECUTE-only access for single-use 6-digit invite codes.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'issue_invite_token','attach_invite_code','check_invite_code_rate_limit',
             'record_invite_code_attempt','preview_invite_code','accept_invite_code'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210028_runtime_grants_v10.sql
-- ========================================================================

-- REGISTAFY runtime grants v10: EXECUTE-only access for reference face profiles.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_my_face_profile','save_my_face_photo','delete_my_face_photo',
             'list_employee_face_status','get_employee_face_photo'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210030_runtime_grants_v11.sql
-- ========================================================================

-- REGISTAFY runtime grants v11: EXECUTE-only access for updated record_attendance_event & lateness_report.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('record_attendance_event','lateness_report')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210032_runtime_grants_v12.sql
-- ========================================================================

-- REGISTAFY runtime grants v12: EXECUTE-only access for check-in security policies & browser claim guard.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'get_checkin_policy','save_checkin_policy','check_and_claim_browser','check_biometric_verification_valid'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210034_runtime_grants_v13.sql
-- ========================================================================

-- REGISTAFY runtime grants v13: EXECUTE-only access for laptop -> phone GPS location capture handoff.

do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'create_location_capture','preview_location_capture','submit_location_capture','get_location_capture'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;

-- ========================================================================
-- db/migrations/202612210036_runtime_grants_v14.sql
-- ========================================================================

-- REGISTAFY runtime grants v14: EXECUTE-only access for updated site provenance & location capture commands.

do $ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in (
             'submit_location_capture','get_location_capture','list_sites','create_site','update_site_location'
           )
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $;

commit;

-- ============================================================
-- db/migrations/202612210038_runtime_grants_v15.sql
-- ============================================================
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


-- ============================================================
-- db/migrations/202612210040_runtime_grants_v16.sql
-- ============================================================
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


-- ============================================================
-- db/migrations/202612210042_runtime_grants_v17.sql
-- ============================================================
-- REGISTAFY runtime grants v17: EXECUTE-only access for migration 0041 early leave functions.
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'app' and p.proname in ('request_early_leave','cancel_early_leave','decide_early_leave','list_early_leave')
  loop execute format('grant execute on function %s to registafy_runtime', f); end loop;
end $$;


-- ============================================================
-- db/migrations/202612210044_runtime_grants_v18.sql
-- ============================================================
-- REGISTAFY runtime grants v18: EXECUTE-only access for app.check_my_location.
grant execute on function app.check_my_location(uuid, numeric, numeric, numeric) to registafy_runtime;

