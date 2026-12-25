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
  assert.equal(response.status, status, method + ' ' + url.split('?')[0]);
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
  else write.updateMask = { fieldPaths: Object.keys(fields) };
  return request(db + ':commit', { user, status, body: { writes: [write] } });
}
const classPath = user => 'teachers/' + user.localId + '/classes/' + classId;
async function teacher() {
  const credentials = { email: randomBytes(8).toString('hex') + '@example.org', password: randomBytes(10).toString('hex'), returnSecureToken: true };
  const user = await account('signUp', credentials);
  await write(classPath(user), user, { name: '학급' }, 'createdAt', 403);
  await account('sendOobCode', { requestType: 'VERIFY_EMAIL', idToken: user.idToken });
  const { oobCodes } = await request(auth + '/emulator/v1/projects/' + project + '/oobCodes');
  const { oobCode } = oobCodes.find(x => x.email === credentials.email);
  await account('update', { oobCode });
  return account('signInWithPassword', credentials);
}

const owner = await teacher(), stranger = await teacher();
const student = await account('signUp', { returnSecureToken: true });
const other = await account('signUp', { returnSecureToken: true });
const session = { owner: owner.localId, classId, title: '수업', open: true };
const group = classPath(owner);
await write(group, owner, { name: '학급' }, 'createdAt');
await write(lesson, stranger, session, 'createdAt', 403);
await write(lesson, owner, session, 'createdAt');
await write(lesson, stranger, { open: false }, null, 403);
await write(lesson, owner, { owner: stranger.localId }, null, 403);
const entry = { submitter: student.localId, revision: 1, payload: '{}' };
await write(report, undefined, entry, 'submittedAt', 403);
await write(report, other, entry, 'submittedAt', 403);
await write(report, student, { ...entry, payload: '글'.repeat(18000) }, 'submittedAt', 403);
await write(report, student, entry, 'submittedAt');
await write(report, student, entry, 'submittedAt', 403);
await write(report, other, { ...entry, revision: 2, submitter: other.localId }, 'submittedAt', 403);
await write(report, student, { ...entry, revision: 2 }, 'submittedAt');
for (const path of [group, lesson, reports, report]) {
  await read(path, owner, 200);
  for (const actor of [student, stranger, undefined]) await read(path, actor, 403);
}
for (const actor of [student, stranger]) await remove(report, actor, 403);
await write(lesson, owner, { open: false });
await write(report, student, { ...entry, revision: 3 }, 'submittedAt', 403);
await write(reports + '/' + randomBytes(16).toString('hex'), student, entry, 'submittedAt', 403);
await read(report, owner, 200);
await remove(report, owner, 200);
console.log('PASS · verified owner, class privacy, student submissions, report isolation, revision, size, closure, deletion');
