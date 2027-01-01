-- Runtime EXECUTE grants for default automatic schedule (migration 018).
grant execute on function app.get_default_schedule(uuid) to registafy_runtime;
grant execute on function app.save_default_schedule(uuid, boolean, text, uuid, time, time, integer[], integer) to registafy_runtime;
