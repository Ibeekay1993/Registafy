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
