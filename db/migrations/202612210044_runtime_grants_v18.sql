-- REGISTAFY runtime grants v18: EXECUTE-only access for app.check_my_location.
grant execute on function app.check_my_location(uuid, numeric, numeric, numeric) to registafy_runtime;
