-- Runtime EXECUTE grants for automatic weekly shift rotation & worker schedule (migration 022).
grant execute on function app.generate_rotating_roster(uuid, uuid[], uuid, uuid[], date, integer, integer[], boolean) to registafy_runtime;
grant execute on function app.my_upcoming_shifts(uuid, integer) to registafy_runtime;
