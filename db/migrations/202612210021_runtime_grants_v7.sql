-- Runtime EXECUTE grants for invite sent/activated tracking (migration 020).
grant execute on function app.mark_invite_sent(uuid, text, uuid, text) to registafy_runtime;
grant execute on function app.list_employees(uuid) to registafy_runtime;
grant execute on function app.list_members(uuid) to registafy_runtime;
