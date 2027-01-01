"""Database tests for REGISTAFY. Applies every migration to a throwaway Postgres and checks
the security rules. Usage:
  REGISTAFY_TEST_DB=1 DATABASE_URL=postgresql://user:pass@localhost/registafy_test python tests/db/run.py
  python tests/db/run.py            # no DATABASE_URL: starts an embedded Postgres (pip install pgserver)
Refuses to run against any database whose name does not contain 'test'."""
import glob, os, sys, threading, uuid, tempfile
import psycopg2, psycopg2.extras

url = os.environ.get('DATABASE_URL')
if not url:
    import pgserver
    srv = pgserver.get_server(tempfile.mkdtemp()); url = srv.get_uri()
else:
    if os.environ.get('REGISTAFY_TEST_DB') != '1' or 'test' not in url.rsplit('/', 1)[-1]:
        sys.exit('Refusing to run: set REGISTAFY_TEST_DB=1 and use a database with "test" in its name.')

def conn():
    c = psycopg2.connect(url); c.autocommit = True; return c
su = conn(); cur = su.cursor()
cur.execute("drop schema if exists app cascade")
for role in ('registafy_runtime', 'registafy_probe'):
    cur.execute(f"do $$ begin if not exists (select from pg_roles where rolname='{role}') then create role {role} nologin; end if; end $$")
root = os.path.join(os.path.dirname(__file__), '..', '..', 'db', 'migrations')
for f in sorted(glob.glob(os.path.join(root, '*.sql'))):
    cur.execute(open(f, encoding='utf8').read())
cur.execute("grant usage on schema app to registafy_probe; grant select on all tables in schema app to registafy_probe")
cur.execute("grant execute on function app.current_auth_user_id(), app.current_organization_id(), app.has_organization_role(uuid, text[]) to registafy_probe")

passed = failed = 0
def check(name, ok, detail=''):
    global passed, failed
    if ok: passed += 1; print('  ok  ', name)
    else: failed += 1; print('  FAIL', name, detail)

def as_user(user, role='registafy_runtime', org=None):
    c = conn(); k = c.cursor(); k.execute(f"set role {role}")
    k.execute("select set_config('app.auth_user_id', %s, false)", (user,))
    if org: k.execute("select set_config('app.organization_id', %s, false)", (str(org),))
    return k
def expect_error(k, sql, args, needle):
    try: k.execute(sql, args); return False, 'no error'
    except psycopg2.Error as e:
        return needle in (e.pgerror or ''), (e.pgerror or '')[:120]

print('Tenant isolation')
owner1, owner2 = 'user-owner-1', 'user-owner-2'
k1 = as_user(owner1); k1.execute("select app.create_organization('Alpha Ltd','Alpha','alpha-test','a@x.ng')"); org1 = k1.fetchone()[0]
k2 = as_user(owner2); k2.execute("select app.create_organization('Beta Ltd','Beta','beta-test','b@x.ng')"); org2 = k2.fetchone()[0]
k1.execute("select count(*) from app.list_my_organizations()"); check('user sees only own organisation', k1.fetchone()[0] == 1)
cur.execute("update app.organizations set status='active'")
cur.execute("insert into app.sites(organization_id,name,latitude,longitude,geofence_radius_m) values (%s,'Alpha HQ',6.6018,3.3515,100),(%s,'Beta HQ',9.0,7.4,100)", (org1, org2))
k = as_user(owner1, 'registafy_probe', org1); k.execute("select count(*) from app.sites"); check('RLS: org1 context sees only org1 sites', k.fetchone()[0] == 1)
k = as_user(owner1, 'registafy_probe', org2); k.execute("select count(*) from app.sites"); check('RLS: org1 user cannot read org2 by switching context', k.fetchone()[0] == 0)
k = as_user('nobody', 'registafy_probe', org1); k.execute("select count(*) from app.sites"); check('RLS: non-member sees nothing', k.fetchone()[0] == 0)
k = as_user(owner1); ok, d = expect_error(k, "select count(*) from app.sites", (), 'permission denied'); check('runtime role has no direct table access', ok, d)

def mk_emp(org, n, user):
    cur.execute("insert into app.employees(organization_id,employee_number,first_name,last_name,auth_user_id,employment_status) values (%s,%s,'T',%s,%s,'active') returning id", (org, n, n, user))
    return cur.fetchone()[0]
e1, e2, e3 = mk_emp(org1,'E1','emp-1'), mk_emp(org1,'E2','emp-2'), mk_emp(org1,'E3','emp-3')
mk_emp(org2,'X1','emp-x')

def bind(user, inst, replace=False, reason=None, face=True, org=org1, integrity='pass'):
    k = as_user(user); k.execute("select app.request_device_challenge(%s,%s)", (org, inst)); n = k.fetchone()[0]
    k.execute("select app.bind_device(%s,%s,%s,%s,'android','1.0',%s,%s,%s,%s,%s)", (org, n, inst, 'fp-' + inst, integrity, face, face, replace, reason))
    return k.fetchone()[0], n, k

print('Device binding')
I1, I2, I3 = 'install-aaaaaaaaaaaaaaaa', 'install-bbbbbbbbbbbbbbbb', 'install-cccccccccccccccc'
d1, nonce1, k = bind('emp-1', I1); check('employee binds first phone', d1 is not None)
ok, d = expect_error(k, "select app.bind_device(%s,%s,%s,'fp-x','android','1.0','pass',true,true,false,null)", (org1, nonce1, I1), 'CHALLENGE_INVALID'); check('challenge cannot be reused', ok, d)
try: bind('emp-1', I2); check('second phone without replace is blocked', False)
except psycopg2.Error as e: check('second phone without replace is blocked', 'DEVICE_ALREADY_BOUND' in e.pgerror)
try: bind('emp-2', I1); check('one phone cannot serve two employees', False)
except psycopg2.Error as e: check('one phone cannot serve two employees', 'DEVICE_IN_USE' in e.pgerror)
try: bind('emp-2', I2, face=False); check('face proof is required', False)
except psycopg2.Error as e: check('face proof is required', 'FACE_PROOF_REQUIRED' in e.pgerror)
try: bind('emp-2', I2, integrity='fail'); check('integrity pass is required', False)
except psycopg2.Error as e: check('integrity pass is required', 'INTEGRITY_REQUIRED' in e.pgerror)
d1b, _, _ = bind('emp-1', I2, replace=True, reason='new phone')
cur.execute("select count(*) filter (where status='active'), count(*) filter (where status='replaced') from app.devices where employee_id=%s", (e1,))
check('replacement leaves exactly one active and one replaced', cur.fetchone() == (1, 1))
# concurrency: two simultaneous binds for the same employee, different phones
res = []
def racer(inst):
    try: bind('emp-3', inst); res.append('ok')
    except psycopg2.Error as e: res.append('err')
ts = [threading.Thread(target=racer, args=(i,)) for i in (I3, 'install-dddddddddddddddd')]
[t.start() for t in ts]; [t.join() for t in ts]
check('concurrent binds: exactly one wins', sorted(res) == ['err', 'ok'], str(res))

print('Attendance decisions')
cur.execute("insert into app.shifts(organization_id,name,start_local,end_local) values (%s,'All day','00:00','23:59') returning id", (org1,)); sh = cur.fetchone()[0]
cur.execute("select id from app.sites where organization_id=%s", (org1,)); site = cur.fetchone()[0]
cur.execute("select (now() at time zone 'Africa/Lagos')::date"); today = cur.fetchone()[0]
for e in (e1, e2, e3): cur.execute("insert into app.shift_assignments(organization_id,employee_id,site_id,shift_id,work_date) values (%s,%s,%s,%s,%s)", (org1, e, site, sh, today))
ctx = {}
def ev(user, device, kind, lat=6.6018, lng=3.3515, acc=12, face=True, sf=None, off=0, integ=True, key=None, offline=False):
    k = as_user(user); key = key or uuid.uuid4()
    k.execute("select app.record_attendance_event(%s,%s,%s,%s,%s,%s,%s,now(),%s,%s,%s,%s,%s,%s,now(),'android')",
              (org1, device, kind, str(key), lat, lng, acc, face, face, sf, integ, off, offline))
    return k.fetchone()[0], key
r, _ = ev('emp-1', d1b, 'clock_in'); check('inside site, good evidence: accepted, low risk', r['status'] == 'accepted' and r['risk_tier'] == 'low', str(r))
r2, key = ev('emp-1', d1b, 'clock_in'); check('second clock-in is rejected', 'ALREADY_CLOCKED_IN' in r2['reason_codes'])
r3, _ = ev('emp-1', d1b, 'clock_out'); check('clock-out before shift end is rejected', r3['status'] == 'rejected' and 'EARLY_CLOCK_OUT' in r3['reason_codes'])
k = as_user('emp-1'); k.execute("select app.request_early_leave(%s,%s,'Hospital appointment')", (org1, today)); req = k.fetchone()[0]
k = as_user('emp-1'); ok, d = expect_error(k, "select app.decide_early_leave(%s,%s,true,'ok')", (org1, req), 'FORBIDDEN'); check('employee cannot approve own early leave', ok, d)
cur.execute("insert into app.organization_memberships(organization_id,auth_user_id,email,role) values (%s,'sup-1','s@x.ng','supervisor')", (org1,))
k = as_user('sup-1'); k.execute("select app.decide_early_leave(%s,%s,true,'Approved')", (org1, req))
r4, _ = ev('emp-1', d1b, 'clock_out'); check('approved early leave allows clock-out', r4['status'] == 'accepted', str(r4))
d_e2, _, _ = bind('emp-2', I1)  # I1 was released by replacement above
r, _ = ev('emp-2', d_e2, 'clock_in', lat=6.6031, lng=3.3515); check('142 m outside: rejected (no QR bypass)', r['status'] == 'rejected' and 'LOC_OUTSIDE_FENCE' in r['reason_codes'], str(r))
r, _ = ev('emp-2', d_e2, 'clock_in', lat=6.6031, lng=3.3515, sf='qr'); check('outside with QR is still rejected', r['status'] == 'rejected', str(r))
r, _ = ev('emp-2', d_e2, 'clock_in', acc=120); check('weak GPS without second factor: rejected, retry', r['status'] == 'rejected' and 'LOC_LOW_ACCURACY' in r['reason_codes'], str(r))
r, _ = ev('emp-2', d_e2, 'clock_in', acc=120, sf='qr'); check('weak GPS with on-site QR: accepted for review (medium)', r['status'] == 'review' and r['risk_tier'] == 'medium', str(r))
cur.execute("select id from app.attendance_events where employee_id=%s and event_status='review'", (e2,)); rev_id = cur.fetchone()[0]
k = as_user('sup-1'); k.execute("select app.review_attendance_event(%s,%s,'accepted','Verified by supervisor on site')", (org1, rev_id))
cur.execute("select effective_status from app.attendance_events_effective where id=%s", (rev_id,)); check('review decision becomes effective status', cur.fetchone()[0] == 'accepted')
cur.execute("select id from app.attendance_events where employee_id=%s and event_status='accepted' limit 1", (e1,)); acc_id = cur.fetchone()[0]
ok, d = expect_error(as_user('sup-1'), "select app.review_attendance_event(%s,%s,'rejected','nope')", (org1, acc_id), 'NOT_IN_REVIEW'); check('only events in review can be reviewed', ok, d)
ok, d = expect_error(as_user('emp-1'), "select app.review_attendance_event(%s,%s,'accepted','self')", (org1, rev_id), 'FORBIDDEN'); check('employee cannot review events', ok, d)
# fresh employee for remaining cases
cur.execute("update app.devices set status='revoked' where employee_id=%s", (e3,))
d_e3, _, _ = bind('emp-3', 'install-eeeeeeeeeeeeeeee')
r, _ = ev('emp-3', d_e3, 'clock_in', face=False); check('face check failed: held for review, high risk', r['status'] == 'review' and r['risk_tier'] == 'high', str(r))
r, _ = ev('emp-3', d_e3, 'clock_out', off=0, integ=False); check('failed integrity: rejected, high risk', r['status'] == 'rejected' and r['risk_tier'] == 'high', str(r))
k = as_user('emp-3'); key = uuid.uuid4()
k.execute("select app.record_attendance_event(%s,%s,'break_start',%s,6.6018,3.3515,12,now(),true,true,null,true,7200,false,now(),'android')", (org1, d_e3, str(key)))
r = k.fetchone()[0]; check('phone clock 2h off: flagged TIME_DRIFT', 'TIME_DRIFT' in r['reason_codes'], str(r))
k.execute("select app.record_attendance_event(%s,%s,'break_start',%s,6.6018,3.3515,12,now(),true,true,null,true,7200,false,now(),'android')", (org1, d_e3, str(key)))
r_again = k.fetchone()[0]; check('replayed request returns the same event (idempotent)', r_again['replayed'] is True and r_again['event_id'] == r['event_id'])
k = as_user('emp-x'); ok, d = expect_error(k, "select app.record_attendance_event(%s,null,'clock_in',%s,6.6,3.3,10,now(),true,true,null,true,0,false,now(),'android')", (org1, str(uuid.uuid4())), 'EMPLOYEE_NOT_FOUND'); check('employee of another org cannot write here', ok, d)


print('Role pages')
def call(user, sql, args=()):
    k = as_user(user); k.execute(sql, args); return k.fetchone()[0]
cur.execute("insert into app.organization_memberships(organization_id,auth_user_id,email,role) values (%s,'hr-1','hr@x.ng','hr_manager'),(%s,'aud-1','aud@x.ng','auditor')", (org1, org1))
ov = call('owner-1' if False else owner1, "select app.org_overview(%s)", (org1,)); check('owner overview returns role and counts', ov['role'] == 'owner' and ov['counts']['sites'] >= 1, str(ov)[:120])
ok, d = expect_error(as_user('emp-1'), "select app.list_employees(%s)", (org1,), 'FORBIDDEN'); check('employee cannot list all employees', ok, d)
ok, d = expect_error(as_user('emp-1'), "select app.list_audit(%s)", (org1,), 'FORBIDDEN'); check('employee cannot read the audit log', ok, d)
ok, d = expect_error(as_user('sup-1'), "select app.list_audit(%s)", (org1,), 'FORBIDDEN'); check('supervisor cannot read the audit log', ok, d)
ok, d = expect_error(as_user('hr-1'), "select app.start_trial(%s)", (org1,), 'FORBIDDEN'); check('only the owner can start a trial', ok, d)
k = as_user('aud-1'); k.execute("select app.list_audit(%s)", (org1,)); au = k.fetchone()[0]; check('auditor sees audit log and chain status', au['attendance_chain_ok'] is True and au['audit_chain_ok'] is True)
ok, d = expect_error(as_user('aud-1'), "select app.create_site(%s,'X',null,6.6,3.3,100)", (org1,), 'FORBIDDEN'); check('auditor is read-only', ok, d)
eid = call('hr-1', "select app.create_employee(%s,'N100','Ada','Obi','ADA@Test.ng')", (org1,)); check('HR creates an invited employee', eid is not None)
ok, d = expect_error(as_user('sup-1'), "select app.create_employee(%s,'N101','A','B','a@b.ng')", (org1,), 'FORBIDDEN'); check('supervisor cannot create employees', ok, d)
n = call('ada-user', "select app.claim_invitations('ada@test.ng')"); check('verified email claims the employee invitation', n == 1)
cur.execute("select employment_status, auth_user_id from app.employees where id=%s", (eid,)); check('employee becomes active and linked', cur.fetchone() == ('active', 'ada-user'))
cur.execute("select role from app.organization_memberships where auth_user_id='ada-user'"); check('employee membership role is employee', cur.fetchone()[0] == 'employee')
check('claim is one-time', call('ada-user', "select app.claim_invitations('ada@test.ng')") == 0)
ok, d = expect_error(as_user('hr-1'), "select app.invite_member(%s,'boss@x.ng','admin')", (org1,), 'FORBIDDEN'); check('only owners can invite admins', ok, d)
call(owner1, "select app.invite_member(%s,'newsup@x.ng','supervisor')", (org1,))
check('invited supervisor joins on claim', call('newsup-user', "select app.claim_invitations('newsup@x.ng')") == 1)
k = as_user('newsup-user'); k.execute("select jsonb_array_length(app.list_attendance(%s, 20, true))", (org1,)); check('supervisor queue loads', k.fetchone()[0] >= 0)
t = call('emp-1', "select app.my_today(%s)", (org1,)); check('employee today view has shift and device', t['shift'] is not None and t['device'] is not None, str(t)[:120])
ok, d = expect_error(as_user('emp-x'), "select app.my_today(%s)", (org1,), 'EMPLOYEE_NOT_FOUND'); check('other-org employee cannot see this org today view', ok, d)

print('Polygon geofence')
cur.execute("insert into app.sites(organization_id,name,geofence_polygon) values (%s,'Poly','[[6.6000,3.3500],[6.6000,3.3530],[6.6030,3.3530],[6.6030,3.3500]]'::jsonb) returning id", (org1,)); poly = cur.fetchone()[0]
cur.execute("select (app.site_presence(s, 6.6015, 3.3515)).inside, (app.site_presence(s, 6.6060, 3.3515)).inside, round(((app.site_presence(s, 6.6060, 3.3515)).boundary_m)::numeric) from app.sites s where id=%s", (poly,))
a, b, dist = cur.fetchone(); check('point inside polygon is inside', a is True); check('point outside polygon is outside', b is False)
check('outside distance to nearest edge is about 334 m', 320 <= dist <= 350, str(dist))

print('Biometrics and management')
ok, d = expect_error(as_user(owner1), "select app.create_organization('Admin Co','Admin','admin','a@x.ng')", (), 'RESERVED_SLUG'); check('reserved slug is blocked', ok, d)
b_ch = call('emp-1', "select app.create_biometric_challenge('test-challenge-1234567890abcdef','register',%s)", (org1,))
check('biometric challenge created', b_ch is not None)
b_used = call('emp-1', "select app.consume_biometric_challenge('test-challenge-1234567890abcdef','register')")
check('biometric challenge consumed once', b_used['purpose'] == 'register')
ok, d = expect_error(as_user('emp-1'), "select app.consume_biometric_challenge('test-challenge-1234567890abcdef','register')", (), 'CHALLENGE_INVALID'); check('biometric challenge cannot be reused', ok, d)
cred_id = call('emp-1', "select app.register_biometric_credential('cred-id-abcdefghijklmnop','spki-placeholder-key-material-0123456789abcdef0123456789',-7,'My Phone',array['internal'],0)")
check('biometric credential enrolled', cred_id is not None)
creds = call('emp-1', "select app.list_my_biometrics()"); check('user lists own active biometric credentials', len(creds) == 1)
ver_id = call('emp-1', "select app.record_biometric_verification(%s,1,'clock_in',%s,true)", (cred_id, org1))
check('biometric verification recorded', ver_id is not None)
ok, d = expect_error(as_user('emp-1'), "select app.record_biometric_verification(%s,1,'clock_in',%s,true)", (cred_id, org1), 'SIGN_COUNT_REPLAY'); check('sign count replay blocked', ok, d)
cur.execute("select id from app.attendance_events where employee_id=%s limit 1", (e1,)); sample_ev = cur.fetchone()[0]
check('biometric evidence attached to attendance event', call('emp-1', "select app.attach_attendance_evidence(%s,%s,%s,%s,'web_capture_only')", (org1, sample_ev, ver_id, 'a'*64)) is True)
cur.execute("update app.organizations set status='trial' where id=%s", (org1,))
check('organisation activation works for owner', call(owner1, "select app.activate_organization(%s)", (org1,)) is None)
cur.execute("select status from app.organizations where id=%s", (org1,)); check('organisation status is now active', cur.fetchone()[0] == 'active')
devs = call(owner1, "select app.list_devices(%s)", (org1,)); check('owner lists bound devices', len(devs) >= 1)
ok, d = expect_error(as_user('emp-1'), "select app.list_devices(%s)", (org1,), 'FORBIDDEN'); check('employee cannot list org devices', ok, d)

print('Integrity')
cur.execute("select app.verify_chain('attendance_events', %s)", (org1,)); check('attendance hash chain verifies', cur.fetchone()[0] is True)
cur.execute("select app.verify_chain('audit_events', %s)", (org1,)); check('audit hash chain verifies', cur.fetchone()[0] is True)
ok, d = expect_error(su.cursor(), "update app.attendance_events set latitude = 1", (), 'append-only'); check('events cannot be updated', ok, d)
ok, d = expect_error(su.cursor(), "delete from app.audit_events", (), 'append-only'); check('audit cannot be deleted', ok, d)
cur.execute("alter table app.attendance_events disable trigger attendance_events_immutable")
cur.execute("update app.attendance_events set accuracy_m = 1 where id = (select id from app.attendance_events where organization_id=%s order by seq limit 1)", (org1,))
cur.execute("alter table app.attendance_events enable trigger attendance_events_immutable")
cur.execute("select app.verify_chain('attendance_events', %s)", (org1,)); check('tampering with an old row is detected', cur.fetchone()[0] is False)

print(f'\n{passed} passed, {failed} failed'); sys.exit(1 if failed else 0)
