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
