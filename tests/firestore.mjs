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
function documentWrite(path, data, timestamp, deleteFields = []) {
  const fields = Object.fromEntries(Object.entries(data).map(([key, value]) => {
    const type = { number: 'integerValue', string: 'stringValue', boolean: 'booleanValue' }[typeof value];
    return [key, { [type]: value }];
  }));
  const write = { update: { name: root + '/' + path, fields } };
  if (timestamp) write.updateTransforms = [{ fieldPath: timestamp, setToServerValue: 'REQUEST_TIME' }];
  if (!timestamp || timestamp === 'reviewedAt') write.updateMask = { fieldPaths: [...Object.keys(fields), ...deleteFields] };
  return write;
}
const commit = (user, status, ...writes) => request(db + ':commit', { user, status, body: { writes } });
const write = (path, user, data, timestamp, status, deleteFields) =>
  commit(user, status, documentWrite(path, data, timestamp, deleteFields));
const classPath = user => 'teachers/' + user.localId + '/classes/' + classId;
const access = user => 'teacherAccess/' + user.localId;
const history = user => access(user) + '/decisionHistory';
const historyId = () => randomBytes(10).toString('hex');
const reviewWrite = (user, decision) => documentWrite(access(user), decision, 'reviewedAt');
const historyWrite = (user, decision) => documentWrite(history(user) + '/' + decision.lastReasonId,
  { status: decision.status, reason: decision.decisionReason }, 'reviewedAt');
const reviewWithReason = (actor, user, decision, status) =>
  commit(actor, status, reviewWrite(user, decision), historyWrite(user, decision));
async function checkHistory(user, decision, record) {
  const path = history(user) + '/' + decision.lastReasonId;
  const saved = await read(path, admin, 200);
  assert.deepEqual(saved.fields, {
    status: { stringValue: decision.status },
    reason: { stringValue: decision.decisionReason },
    reviewedAt: record.fields.reviewedAt
  });
}
const application = user => ({ email: user.email, name: '미술 교사', school: '테스트 학교', status: 'pending' });
const review = (actor, user, status, expected) => write(access(user), actor, {
  status, approvalMail: 'queued'
}, 'reviewedAt', expected);
const config = 'system/admin';
// 'owner'는 로컬 Firestore 에뮬레이터에서만 사용하는 관리자 토큰이다.
const server = { idToken: 'owner' };
async function checkMail(user, decision, state = 'queued') {
  const record = await read(access(user), user, 200);
  assert.equal(record.fields.status.stringValue, decision);
  assert.equal(record.fields.approvalMail.stringValue, state);
  assert.equal(record.fields.email.stringValue, user.email);
  return record;
}
// 실제 발송 없이 서버가 해당 결정에 대해서만 완료를 기록하는 과정을 재현한다.
function markSent(record, status = 200) {
  return commit(server, status, {
    update: { name: record.name, fields: { approvalMail: { stringValue: 'sent' } } },
    updateMask: { fieldPaths: ['approvalMail', 'decisionReason'] },
    currentDocument: { updateTime: record.updateTime }
  });
}
async function teacher(initializeAdmin = false) {
  const credentials = { email: randomBytes(8).toString('hex') + '@example.org', password: randomBytes(10).toString('hex'), returnSecureToken: true };
  const user = await account('signUp', credentials);
  await write(classPath(user), user, { name: '학급' }, 'createdAt', 403);
  await write(access(user), user, application(user), 'requestedAt', 403);
  if (initializeAdmin) {
    await write(config, server, { email: credentials.email, uid: '' });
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
for (const override of [{ status: 'approved' }, { status: 'admin' }, { status: 'rejected' }, { status: 'revoked' },
  { email: admin.email }, { role: 'admin' },
  { approvalMail: 'queued' }, { approvalMail: 'sent' }, { decisionReason: '신청자 입력' }, { lastReasonId: historyId() },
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
const approve = { status: 'approved', approvalMail: 'queued' };
await write(access(owner), admin, approve, null, 403);
await write(access(owner), admin, { status: 'approved' }, 'reviewedAt', 403);
await write(access(owner), admin, { ...approve, email: stranger.email }, 'reviewedAt', 403);
await write(access(owner), admin, { ...approve, decisionReason: '승인 사유' }, 'reviewedAt', 403);
await reviewWithReason(admin, owner, { ...approve, decisionReason: '승인 사유', lastReasonId: historyId() }, 403);
await write(access(owner), admin, { ...approve, approvalMail: 'sent' }, 'reviewedAt', 403);
await write(access(owner), admin, { ...approve, approvalMail: 'cancelled' }, 'reviewedAt', 403);
await review(admin, owner, 'revoked', 403);
await review(admin, owner, 'approved');
await review(admin, owner, 'approved', 403);
const queued = await checkMail(owner, 'approved');
for (const actor of [admin, owner, stranger, student, undefined]) {
  await write(access(owner), actor, { approvalMail: 'sent' }, 'reviewedAt', 403);
}
await markSent(queued);
const sent = await checkMail(owner, 'approved', 'sent');
assert.equal(sent.fields.reviewedAt.timestampValue, queued.fields.reviewedAt.timestampValue);
await markSent(queued, 400);
for (const actor of [admin, owner, stranger, student, undefined]) {
  await write(access(owner), actor, { approvalMail: 'queued' }, null, 403);
  await review(actor, owner, 'approved', 403);
}
await write(access(owner), admin, { status: 'revoked' }, 'reviewedAt', 403);
await review(admin, owner, 'rejected', 403);
await write(access(owner), admin, { status: 'revoked', approvalMail: 'cancelled' }, 'reviewedAt', 403);
await write(access(owner), admin, { status: 'revoked', approvalMail: 'queued', email: stranger.email }, 'reviewedAt', 403);

// 사유를 입력하지 않는 기존 방식으로도 거절 메일을 예약할 수 있다.
const applicant = await teacher();
await write(access(applicant), applicant, application(applicant), 'requestedAt');
await review(admin, applicant, 'rejected');
assert.ok(!('decisionReason' in (await checkMail(applicant, 'rejected')).fields));
assert.equal((await read(history(applicant), admin, 200)).documents?.length ?? 0, 0);

// 신청 거절은 대기 중에만 가능하다. 재승인하면 이전 메일의 완료 처리가 차단된다.
await write(access(stranger), stranger, application(stranger), 'requestedAt');
await review(stranger, stranger, 'rejected', 403);
await write(access(stranger), admin, { status: 'rejected', approvalMail: 'queued', email: owner.email }, 'reviewedAt', 403);
await write(access(stranger), admin, { status: 'rejected', approvalMail: 'sent' }, 'reviewedAt', 403);
// 결정과 사유 이력은 한 번에 저장하며, 대상자·사유·상태·시각이 모두 같아야 한다.
const reject = { status: 'rejected', approvalMail: 'queued', decisionReason: '가'.repeat(500), lastReasonId: historyId() };
const firstPath = history(stranger) + '/' + reject.lastReasonId;
const firstReview = reviewWrite(stranger, reject);
await commit(admin, 403, firstReview);
await commit(admin, 403, historyWrite(stranger, reject));
await commit(admin, 403, firstReview, historyWrite(owner, reject));
await commit(admin, 403, firstReview, historyWrite(stranger, { ...reject, lastReasonId: historyId() }));
await commit(admin, 403, firstReview, historyWrite(stranger, { ...reject, decisionReason: '다른 사유' }));
await commit(admin, 403, firstReview, historyWrite(stranger, { ...reject, status: 'revoked' }));
const firstData = { status: reject.status, reason: reject.decisionReason };
await commit(admin, 403, firstReview, documentWrite(firstPath, firstData));
await commit(admin, 403, firstReview, documentWrite(firstPath, { ...firstData, email: stranger.email }, 'reviewedAt'));
await write(access(stranger), admin, { status: 'rejected', approvalMail: 'queued', decisionReason: '기록 누락' }, 'reviewedAt', 403);
await reviewWithReason(admin, stranger, { ...reject, lastReasonId: 'wrong-id' }, 403);
for (const decisionReason of [false, 42, '', '가'.repeat(501)]) {
  await reviewWithReason(admin, stranger, { ...reject, decisionReason }, 403);
}
for (const actor of [stranger, owner, student, undefined]) {
  await reviewWithReason(actor, stranger, reject, 403);
}
assert.equal((await read(access(stranger), admin)).fields.status.stringValue, 'pending');
await reviewWithReason(admin, stranger, reject);
const rejected = await checkMail(stranger, 'rejected');
assert.equal(rejected.fields.decisionReason.stringValue, reject.decisionReason);
assert.equal(rejected.fields.lastReasonId.stringValue, reject.lastReasonId);
await checkHistory(stranger, reject, rejected);
for (const actor of [stranger, owner, student, undefined]) {
  await read(firstPath, actor, 403);
  await read(history(stranger), actor, 403);
}
for (const actor of [admin, stranger, owner, student, undefined]) {
  await write(firstPath, actor, { reason: '수정' }, null, 403);
  await remove(firstPath, actor, 403);
}
await commit(admin, 403, historyWrite(stranger, { ...reject, lastReasonId: historyId() }));
await read(access(stranger), owner, 403);
await write(access(stranger), admin, { decisionReason: '변경' }, 'reviewedAt', 403);
await write(access(stranger), stranger, { decisionReason: '변경' }, 'reviewedAt', 403);
await review(admin, stranger, 'rejected', 403);
await review(admin, stranger, 'revoked', 403);
await review(stranger, stranger, 'approved', 403);
await write(classPath(stranger), stranger, { name: '학급' }, 'createdAt', 403);
// 재승인 시 이전 사유를 남긴 채 승인 메일을 예약할 수 없다.
await review(admin, stranger, 'approved', 403);
await write(access(stranger), admin, approve, 'reviewedAt', 403, ['decisionReason', 'lastReasonId']);
await write(access(stranger), admin, { ...approve, lastReasonId: historyId() }, 'reviewedAt', 403, ['decisionReason']);
await write(access(stranger), admin, approve, 'reviewedAt', 200, ['decisionReason']);
await markSent(rejected, 400);
const reapproved = await checkMail(stranger, 'approved');
assert.ok(!('decisionReason' in reapproved.fields));
assert.equal(reapproved.fields.lastReasonId.stringValue, reject.lastReasonId);
await checkHistory(stranger, reject, rejected);
await read(firstPath, stranger, 403);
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
const revoke = { status: 'revoked', approvalMail: 'queued', decisionReason: '소속 변경\n관리자에게 문의해 주세요.', lastReasonId: historyId() };
await reviewWithReason(admin, stranger, { ...revoke, decisionReason: '가'.repeat(501) }, 403);
await reviewWithReason(admin, stranger, { ...revoke, lastReasonId: reject.lastReasonId }, 403);
await reviewWithReason(admin, stranger, revoke);
await markSent(reapproved, 400);
const revoked = await checkMail(stranger, 'revoked');
assert.equal(revoked.fields.decisionReason.stringValue, revoke.decisionReason);
await markSent(revoked);
const sentRevocation = await checkMail(stranger, 'revoked', 'sent');
assert.ok(!('decisionReason' in sentRevocation.fields));
assert.equal(sentRevocation.fields.lastReasonId.stringValue, revoke.lastReasonId);
await checkHistory(stranger, revoke, revoked);
await checkHistory(stranger, reject, rejected);
await review(admin, stranger, 'revoked', 403);
await review(admin, stranger, 'rejected', 403);

// 종전 버전의 회수·거절 건은 새 결정을 내릴 때까지 메일을 예약하지 않는다.
await write(access(stranger), server, { approvalMail: 'cancelled' });
await checkMail(stranger, 'revoked', 'cancelled');
await write(classPath(stranger), stranger, { name: '학급' }, 'createdAt', 403);
await review(admin, stranger, 'revoked', 403);
await review(admin, stranger, 'approved');
await checkMail(stranger, 'approved');

// 사유를 비운 다음 결정도 이전 이력에 영향을 주지 않는다.
await write(access(stranger), admin, { status: 'revoked', approvalMail: 'queued', decisionReason: '' }, 'reviewedAt');
const blank = await checkMail(stranger, 'revoked');
assert.equal(blank.fields.lastReasonId.stringValue, revoke.lastReasonId);
await markSent(blank);
await review(admin, stranger, 'approved');
const records = await read(history(stranger), admin, 200);
assert.deepEqual(records.documents.map(row => row.name).sort(),
  [firstPath, history(stranger) + '/' + revoke.lastReasonId].map(path => root + '/' + path).sort());
await checkHistory(stranger, revoke, revoked);
await checkHistory(stranger, reject, rejected);

// 기존 로그인 토큰과 열려 있는 수업 코드도 회수 직후부터 차단한다.
await review(admin, owner, 'revoked');
const withdrawn = await checkMail(owner, 'revoked');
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
await markSent(withdrawn, 400);
await checkMail(owner, 'approved');
await read(report, owner, 200);
await write(report, student, { ...entry, revision: 3 }, 'submittedAt');
await write(lesson, owner, { open: false });
await write(report, student, { ...entry, revision: 4 }, 'submittedAt', 403);
await write(reports + '/' + randomBytes(16).toString('hex'), student, entry, 'submittedAt', 403);
await read(report, owner, 200);
await remove(report, owner, 200);
console.log('PASS · admin binding, rejection, approval, revocation, admin-only decision history, legacy restoration, mail queue and stale writes, class privacy, submissions, revision, size, closure, deletion');
