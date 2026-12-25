/* Firebase 로컬 에뮬레이터 전용. 실제 계정, 프로젝트 키, 학생 기록은 사용하지 않는다. */
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';

const project = 'demo-yellow-house';
const auth = 'http://127.0.0.1:19099';
const root = 'projects/' + project + '/databases/(default)/documents';
const db = 'http://127.0.0.1:18080/v1/' + root;
const classId = randomBytes(10).toString('hex');
const code = String(randomInt(1e12)).padStart(12, '0');
const lesson = 'lessons/' + code;
const reports = lesson + '/reports';
const report = reports + '/' + randomBytes(16).toString('hex');

async function request(url, { user, body, status = 200, method = body ? 'POST' : 'GET' } = {}) {
  const response = await fetch(url, {
    method, redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(user && { Authorization: 'Bearer ' + user.idToken }) },
    body: JSON.stringify(body)
  });
  const target = body?.writes?.[0]?.update.name || url.split('?')[0];
  assert.equal(response.status, status, method + ' ' + target);
  return response.json();
}
const account = (action, body) => request(auth + '/identitytoolkit.googleapis.com/v1/accounts:' + action + '?key=demo', { body });
const read = (path, user, status) => request(db + '/' + path, { user, status });
const remove = (path, user, status) => request(db + '/' + path, { method: 'DELETE', user, status });
function write(path, user, data, timestamp, status) {
  const fields = Object.fromEntries(Object.entries(data).map(([key, value]) => {
    const type = { number: 'integerValue', string: 'stringValue', boolean: 'booleanValue' }[typeof value];
    return [key, { [type]: value }];
  }));
  const write = { update: { name: root + '/' + path, fields } };
  if (timestamp) write.updateTransforms = [{ fieldPath: timestamp, setToServerValue: 'REQUEST_TIME' }];
  if (!timestamp || timestamp === 'reviewedAt') write.updateMask = { fieldPaths: Object.keys(fields) };
  return request(db + ':commit', { user, status, body: { writes: [write] } });
}
const classPath = user => 'teachers/' + user.localId + '/classes/' + classId;
const access = user => 'teacherAccess/' + user.localId;
const application = user => ({ email: user.email, name: '미술 교사', school: '테스트 학교', status: 'pending' });
const review = (actor, user, status, expected) => write(access(user), actor, { status }, 'reviewedAt', expected);
const config = 'system/admin';
async function teacher(initializeAdmin = false) {
  const credentials = { email: randomBytes(8).toString('hex') + '@example.org', password: randomBytes(10).toString('hex'), returnSecureToken: true };
  const user = await account('signUp', credentials);
  await write(classPath(user), user, { name: '학급' }, 'createdAt', 403);
  await write(access(user), user, application(user), 'requestedAt', 403);
  if (initializeAdmin) {
    // 'owner'는 로컬 Firestore 에뮬레이터에서만 사용하는 관리자 토큰이다.
    await write(config, { idToken: 'owner' }, { email: credentials.email, uid: '' });
    await read(config, user, 403);
    await write(config, user, { uid: user.localId }, null, 403);
  }
  await account('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: user.idToken });
  const { oobCodes } = await request(auth + '/emulator/v1/projects/' + project + '/oobCodes');
  const { oobCode } = oobCodes.find(x => x.email === credentials.email);
  await account('update', { oobCode });
  return account('signInWithPassword', credentials);
}

const admin = await teacher(true), owner = await teacher(), stranger = await teacher();
const student = await account('signUp', { returnSecureToken: true });
const other = await account('signUp', { returnSecureToken: true });
const session = { owner: owner.localId, classId, title: '수업', open: true };
const group = classPath(owner);
await read(config, admin, 200);
for (const actor of [owner, student, undefined]) await read(config, actor, 403);
await write(config, owner, { uid: owner.localId }, null, 403);
await write(config, owner, { email: owner.email, uid: owner.localId }, null, 403);
await write(config, admin, { uid: owner.localId }, null, 403);
await write(config, admin, { uid: admin.localId, email: owner.email }, null, 403);
await write(access(admin), admin, application(admin), 'requestedAt', 403);
await write(group, owner, { name: '학급' }, 'createdAt', 403);
await write(access(student), student, application(owner), 'requestedAt', 403);
await write(access(stranger), owner, application(owner), 'requestedAt', 403);
for (const override of [{ status: 'approved' }, { status: 'admin' }, { email: admin.email }, { role: 'admin' },
  { name: '가'.repeat(41) }, { school: '가'.repeat(81) }]) {
  await write(access(owner), owner, { ...application(owner), ...override }, 'requestedAt', 403);
}
await write(access(owner), owner, application(owner), 'requestedAt');
await read(access(owner), owner, 200);
await read('teacherAccess', admin, 403);
await review(admin, owner, 'approved', 403);
await review(owner, owner, 'approved', 403);
await write(group, owner, { name: '학급' }, 'createdAt', 403);
await write(config, admin, { uid: admin.localId });
await write(config, admin, { uid: '' }, null, 403);
await write(config, admin, { uid: stranger.localId }, null, 403);
await remove(config, admin, 403);
await read('system', admin, 403);
await write(classPath(admin), admin, { name: '관리자 본인 학급' }, 'createdAt');
await read('teacherAccess', admin, 200);
await read(access(owner), admin, 200);
await review(admin, owner, 'admin', 403);
await write(access(owner), admin, { status: 'approved' }, null, 403);
await write(access(owner), admin, { status: 'approved', email: stranger.email }, 'reviewedAt', 403);
await review(admin, owner, 'approved');
await review(admin, owner, 'approved', 403);
await write(access(stranger), stranger, application(stranger), 'requestedAt');
await review(admin, stranger, 'revoked');
await review(admin, stranger, 'approved');
for (const actor of [student, stranger, undefined]) await read(access(owner), actor, 403);
for (const actor of [student, owner, stranger, undefined]) await read('teacherAccess', actor, 403);
for (const actor of [owner, stranger, admin]) await remove(access(owner), actor, 403);
await review(stranger, owner, 'revoked', 403);
await read(config, owner, 403);
await write(group, owner, { name: '학급' }, 'createdAt');
await write(lesson, stranger, session, 'createdAt', 403);
await write(lesson, owner, session, 'createdAt');
await write(lesson, stranger, { open: false }, null, 403);
await write(lesson, owner, { owner: stranger.localId }, null, 403);
const entry = { submitter: student.localId, revision: 1, payload: '{}' };
const adminLesson = 'lessons/' + String((Number(code) + 1) % 1e12).padStart(12, '0');
const adminReport = adminLesson + '/reports/' + randomBytes(16).toString('hex');
await write(adminLesson, admin, { ...session, owner: admin.localId }, 'createdAt');
await write(adminReport, student, entry, 'submittedAt');
await read(adminReport, admin, 200);
await read(adminReport, owner, 403);
await write(report, undefined, entry, 'submittedAt', 403);
await write(report, other, entry, 'submittedAt', 403);
await write(report, student, { ...entry, payload: '글'.repeat(18000) }, 'submittedAt', 403);
await write(report, student, entry, 'submittedAt');
await write(report, student, entry, 'submittedAt', 403);
await write(report, other, { ...entry, revision: 2, submitter: other.localId }, 'submittedAt', 403);
await write(report, student, { ...entry, revision: 2 }, 'submittedAt');
for (const path of [group, lesson, reports, report]) {
  await read(path, owner, 200);
  for (const actor of [student, stranger, admin, undefined]) await read(path, actor, 403);
}
for (const actor of [student, stranger, admin]) await remove(report, actor, 403);

// 기존 로그인 토큰과 열려 있는 수업 코드도 회수 직후부터 차단한다.
await review(admin, owner, 'revoked');
await read(access(owner), owner, 200);
await review(owner, owner, 'approved', 403);
await review(admin, owner, 'pending', 403);
await write(access(owner), owner, application(owner), 'requestedAt', 403);
for (const path of [group, lesson, reports, report]) await read(path, owner, 403);
await write(group + '2', owner, { name: '학급' }, 'createdAt', 403);
await write(lesson, owner, { open: false }, null, 403);
await remove(report, owner, 403);
await write(report, student, { ...entry, revision: 3 }, 'submittedAt', 403);
await write(reports + '/' + randomBytes(16).toString('hex'), student, entry, 'submittedAt', 403);
await review(admin, owner, 'approved');
await read(report, owner, 200);
await write(report, student, { ...entry, revision: 3 }, 'submittedAt');
await write(lesson, owner, { open: false });
await write(report, student, { ...entry, revision: 4 }, 'submittedAt', 403);
await write(reports + '/' + randomBytes(16).toString('hex'), student, entry, 'submittedAt', 403);
await read(report, owner, 200);
await remove(report, owner, 200);
console.log('PASS · administrator binding, teacher approval, revocation and restoration, class privacy, student submissions, report isolation, revision, size, closure, deletion');
