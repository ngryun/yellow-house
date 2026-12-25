/* 실제 Google 계정이나 메일 없이 Apps Script의 각 실행을 별도 환경에서 검사한다. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
const owner = 'owner@example.org';
const teacherPage = 'https://ngryun.github.io/yellow-house/#teacher';
const root = 'projects/yellow-house-ngryun/databases/(default)/documents';
const api = 'https://firestore.googleapis.com/v1/' + root;
const token = 'mock-oauth-token';
const sent = [], pending = [], triggers = [], properties = new Map();
const approvals = new Map(), attempts = [];
const assertNoReason = (...values) => assert.doesNotMatch(JSON.stringify(values), /검증용사유/);
let user = 'student@example.org', busy = false, locked = false, failMail = false, failQuery = false;
let queries = 0, quota = 100;
let beforeRead, failRecipient, failCommit = false;

function addTrigger(handler, minutes) {
  const trigger = { getHandlerFunction: () => handler, minutes };
  triggers.push(trigger);
  return trigger;
}
const unrelated = addTrigger('otherTask', 10);
const ScriptApp = {
  AuthMode: { FULL: 'FULL' },
  requireAllScopes(mode) { assert.equal(mode, 'FULL'); },
  getOAuthToken: () => token,
  getProjectTriggers: () => [...triggers],
  deleteTrigger(trigger) { assert.ok(triggers.includes(trigger)); triggers.splice(triggers.indexOf(trigger), 1); },
  newTrigger(handler) {
    return {
      timeBased() { return this; },
      everyMinutes(minutes) { this.minutes = minutes; return this; },
      create() { return addTrigger(handler, this.minutes); }
    };
  }
};
const store = {
  getProperty: key => properties.get(key) ?? null,
  setProperty(key, value) { assertNoReason(key, value); properties.set(key, String(value)); return this; },
  deleteProperty(key) { properties.delete(key); return this; }
};
const lock = {
  tryLock() { if (busy || locked) return false; locked = true; return true; },
  releaseLock() { assert.ok(locked); locked = false; }
};
function response(data, status = 200) {
  return { getResponseCode: () => status, getContentText: () => JSON.stringify(data) };
}
function approvalRequest(url, options) {
  const { pathname, searchParams } = new URL(url);
  const doc = approvals.get(pathname.slice('/v1/'.length));
  assert.ok(doc, '요청 대상은 조회된 승인 신청이어야 합니다.');
  assert.equal((options.method || 'get').toLowerCase(), 'get');
  assert.deepEqual(searchParams.getAll('mask.fieldPaths').sort(), ['approvalMail', 'decisionReason', 'email', 'reviewedAt', 'status']);
  beforeRead?.(doc);
  return response(doc);
}
function fetch(url, options) {
  assert.ok(!url.includes(token));
  assertNoReason(decodeURIComponent(url), options);
  assert.equal(options.headers.Authorization, 'Bearer ' + token);
  if (url === api + '/system/admin?mask.fieldPaths=email') {
    assert.equal((options.method || 'get').toLowerCase(), 'get');
    return response({ fields: { email: { stringValue: owner } } });
  }
  if (url.startsWith(api + '/teacherAccess/')) return approvalRequest(url, options);
  assert.equal(options.method.toLowerCase(), 'post');
  if (url === api + ':commit') {
    const { writes } = JSON.parse(options.payload);
    const doc = approvals.get(writes[0].update.name);
    assert.deepEqual(writes, [{
      update: { name: doc.name, fields: { approvalMail: { stringValue: 'sent' } } },
      updateMask: { fieldPaths: ['approvalMail', 'decisionReason'] },
      currentDocument: { updateTime: doc.updateTime }
    }]);
    if (failCommit) return response({ error: { status: 'UNAVAILABLE' } }, 503);
    doc.fields.approvalMail.stringValue = 'sent';
    delete doc.fields.decisionReason;
    return response({ writeResults: [{}] });
  }
  assert.equal(url, api + ':runQuery');
  const { structuredQuery: query } = JSON.parse(options.payload);
  assert.deepEqual(query.from, [{ collectionId: 'teacherAccess' }]);
  if (query.where.fieldFilter.field.fieldPath === 'approvalMail') {
    assert.deepEqual(query.select.fields, [{ fieldPath: 'reviewedAt' }]);
    assert.deepEqual(query.where.fieldFilter, {
      field: { fieldPath: 'approvalMail' }, op: 'EQUAL', value: { stringValue: 'queued' }
    });
    const rows = [...approvals.values()].filter(doc => doc.fields.approvalMail?.stringValue === 'queued')
      .map(({ name, updateTime, fields }) => ({ document: { name, updateTime, fields: { reviewedAt: fields.reviewedAt } } }));
    return response(rows.length ? rows : [{ readTime: new Date().toISOString() }]);
  }
  assert.deepEqual(query.select.fields, [{ fieldPath: 'requestedAt' }]);
  assert.deepEqual(query.where.fieldFilter, {
    field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'pending' }
  });
  queries++;
  if (failQuery) return response({ error: { message: 'unavailable' } }, 503);
  return response(pending.length ? pending.map(document => ({ document })) : [{ readTime: new Date().toISOString() }]);
}
function sendEmail(message, subject, text) {
  const mail = typeof message === 'string' ? { to: message, subject, body: text } : message;
  attempts.push(mail.to);
  if (failMail || mail.to === failRecipient) throw new Error('mail unavailable');
  assert.ok(locked);
  if (!approvals.size) assert.equal(mail.to.toLowerCase(), owner);
  assert.ok(!mail.cc && !mail.bcc && !mail.htmlBody);
  const { body, ...headers } = mail;
  assertNoReason(headers);
  if (mail.to.toLowerCase() === owner) {
    assertNoReason(body);
    assert.ok(body.includes(teacherPage));
  } else {
    const doc = [...approvals.values()].find(entry => entry.fields.email.stringValue === mail.to);
    assert.ok(doc, '개별 안내 수신자는 신청 시 인증한 이메일과 일치해야 합니다.');
    const status = doc.fields.status.stringValue;
    const expected = { approved: /승인/, rejected: /거절/, revoked: /회수/ };
    assert.match(mail.subject, expected[status]);
    assert.match(body, expected[status]);
    assert.equal(body.includes(teacherPage), status === 'approved');
    assert.doesNotMatch(mail.subject + body, /@example.org/);
    const reason = doc.fields.decisionReason?.stringValue.trim();
    if (reason && status !== 'approved') {
      const title = status === 'rejected' ? '거절 사유' : '회수 사유';
      const section = '\n' + title + '\n' + reason + '\n';
      assert.ok(body.includes(section), '사유를 줄바꿈과 함께 일반 텍스트로 보냅니다.');
      assertNoReason(body.replace(section, ''));
    } else {
      assert.doesNotMatch(body, /거절 사유|회수 사유/);
      assertNoReason(body);
    }
  }
  assert.doesNotMatch(JSON.stringify(mail), /private-id|mock-oauth-token|teacherAccess/);
  sent.push(mail);
}
function run(name) {
  try {
    runInNewContext(source + '\n' + name + '();', {
      console: { log: assertNoReason, warn: assertNoReason, error: assertNoReason },
      Session: { getEffectiveUser: () => ({ getEmail: () => user }) },
      ScriptApp, UrlFetchApp: { fetch }, LockService: { getScriptLock: () => lock },
      PropertiesService: { getScriptProperties: () => store },
      MailApp: { sendEmail, getRemainingDailyQuota: () => quota }
    }, { timeout: 1000 });
  } finally { assert.equal(locked, false, '실행을 마칠 때 잠금을 해제해야 합니다.'); }
}
function apply(index) {
  pending.push({
    name: root + '/teacherAccess/private-id-' + index,
    fields: { requestedAt: { timestampValue: '2026-01-01T00:00:0' + index + '.123456Z' } }
  });
}
const check = () => run('checkApplications');
const install = () => run('installNotifications');
assert.throws(install);
assert.deepEqual(triggers, [unrelated]);
assert.equal(queries, 0);
user = owner.toUpperCase();
install();
assert.equal(triggers.length, 2);
assert.equal(triggers[1].getHandlerFunction(), 'checkApplications');
assert.equal(triggers[1].minutes, 5);
check();
assert.equal(sent.length, 0);
apply(1); apply(2);
busy = true; check(); busy = false;
assert.equal(sent.length, 0);
check();
assert.equal(sent.length, 1);
assert.match(sent[0].body, /2/);
pending.reverse();
check(); install(); check();
assert.equal(sent.length, 1);
assert.equal(triggers.length, 2);
pending.pop(); apply(3);
failQuery = true; assert.throws(check); failQuery = false;
failMail = true; assert.throws(check); failMail = false;
assert.equal(sent.length, 1);
check(); check();
assert.equal(sent.length, 2);
assert.match(sent[1].body, /1/);
assert.match(sent[1].body, /2/);
// 날짜 표기가 달라도 같은 초의 더 늦은 신청만 새 신청으로 본다.
pending.length = 0;
apply(4);
pending[0].fields.requestedAt.timestampValue = '2026-01-01T00:00:04Z';
check();
assert.equal(sent.length, 3);
apply(5);
pending[1].fields.requestedAt.timestampValue = '2026-01-01T00:00:04.000001Z';
quota = 0; assert.throws(check); quota = 100;
user = 'outsider@example.org'; assert.throws(check); user = owner;
assert.equal(sent.length, 3);
check(); check();
assert.equal(sent.length, 4);
assert.match(sent[3].subject, /1건/);

// 처리 결과는 신청자가 인증한 주소로만 따로 안내한다.
function decision(id, second, status, email = id + '@example.org') {
  const updateTime = '2026-01-02T10:00:' + String(second).padStart(2, '0') + '.123456Z';
  const doc = {
    name: root + '/teacherAccess/private-id-' + id, updateTime,
    fields: {
      email: { stringValue: email }, status: { stringValue: status },
      approvalMail: { stringValue: 'queued' }, reviewedAt: { timestampValue: updateTime }
    }
  };
  approvals.set(doc.name, doc);
  return doc;
}
const approve = (id, second, email) => decision(id, second, 'approved', email);
const deliveries = id => sent.filter(mail => mail.to === id + '@example.org').length;
const mailState = doc => doc.fields.approvalMail.stringValue;
pending.length = 0;
const legacy = approve('legacy', 1);
delete legacy.fields.approvalMail;
const cancelled = decision('legacy-revoked', 1, 'revoked');
cancelled.fields.approvalMail.stringValue = 'cancelled';
const first = approve('kim', 2), second = approve('lee', 2);
check(); check(); install();
assert.equal(sent.length, 6);
assert.equal(deliveries('kim'), 1);
assert.equal(deliveries('lee'), 1);
assert.equal(deliveries('legacy-revoked'), 0);
assert.equal(mailState(first), 'sent');
assert.equal(mailState(second), 'sent');
for (const mail of sent.slice(4)) {
  assert.match(mail.subject, /승인/);
  assert.doesNotMatch(mail.body, /@example.org/);
}

// 목록을 가져온 후 취소된 승인은 건너뛴다. 같은 교사를 다시 승인하면 새 안내는 한 번만 보낸다.
approve('kim', 3);
beforeRead = doc => {
  doc.fields.status.stringValue = 'revoked';
  doc.fields.approvalMail.stringValue = 'cancelled';
  doc.updateTime = '2026-01-02T10:00:04Z';
};
check(); beforeRead = undefined;
assert.equal(deliveries('kim'), 1);
approve('kim', 5);
check(); check();
assert.equal(deliveries('kim'), 2);

// 거절과 회수는 각기 다른 메일로 알린다. 대기 중이거나 알 수 없는 상태는 보내지 않는다.
const rejected = decision('reject', 15, 'rejected');
const revoked = decision('revoke', 15, 'revoked');
const skipped = [decision('pending', 15, 'pending'), decision('unknown', 15, 'unknown')];
const decisionStart = attempts.length;
check(); check(); install();
assert.deepEqual(attempts.slice(decisionStart).sort(), ['reject@example.org', 'revoke@example.org']);
assert.equal(mailState(rejected), 'sent');
assert.equal(mailState(revoked), 'sent');
for (const doc of skipped) {
  assert.equal(mailState(doc), 'queued');
  approvals.delete(doc.name);
}

// 개별 사유는 해당 교사의 본문에만 포함하고, 빈 사유와 승인 메일에서는 생략한다.
const personal = [
  [decision('reason-reject', 22, 'rejected'), '  검증용사유 1\n<소속> & 이름을 확인해 주세요.  '],
  [decision('reason-revoke', 22, 'revoked'), '검증용사유 2\nBcc: hidden@example.net'],
  [decision('blank-reject', 22, 'rejected'), ' \n\t '],
  [decision('blank-revoke', 22, 'revoked'), ''],
  [approve('reason-approve', 22), '검증용사유 3']
];
for (const [doc, reason] of personal) doc.fields.decisionReason = { stringValue: reason };
check(); check();
for (const [doc] of personal) {
  assert.equal(sent.filter(mail => mail.to === doc.fields.email.stringValue).length, 1);
  assert.equal(mailState(doc), 'sent');
  assert.ok(!('decisionReason' in doc.fields));
}

// 다음 실행 전에 결정이 바뀌면 최종 결과만 전달한다.
decision('resumed', 16, 'rejected');
approve('resumed', 17);
approve('stopped', 16);
decision('stopped', 17, 'revoked');
check(); check();
assert.equal(deliveries('resumed'), 1);
assert.equal(deliveries('stopped'), 1);

// 목록 조회와 개별 재확인 사이에 같은 문서가 바뀌면 이전 처리를 건너뛴다.
for (const [id, oldStatus, newStatus] of [
  ['late-revoke', 'approved', 'revoked'],
  ['late-approve', 'rejected', 'approved'],
  ['late-restore', 'revoked', 'approved']
]) {
  decision(id, 18, oldStatus);
  beforeRead = doc => Object.assign(doc, decision(id, 19, newStatus));
  check(); beforeRead = undefined;
  assert.equal(deliveries(id), 0);
  check(); check();
  assert.equal(deliveries(id), 1);
}

// 한 명의 발송 실패가 다른 교사의 메일과 재시도 상태에 영향을 주지 않는다.
const retry = decision('retry', 6, 'rejected'), ok = decision('ok', 7, 'revoked');
retry.fields.decisionReason = { stringValue: '검증용사유 재시도' };
apply(6);
failRecipient = 'retry@example.org';
assert.throws(check); failRecipient = undefined;
assert.equal(sent.filter(mail => mail.to.toLowerCase() === owner).length, 5);
assert.equal(mailState(retry), 'queued');
assert.equal(retry.fields.decisionReason.stringValue, '검증용사유 재시도');
assert.equal(mailState(ok), 'sent');
check(); check();
assert.equal(deliveries('ok'), 1);
assert.equal(deliveries('retry'), 1);
assert.ok(!('decisionReason' in retry.fields));

// 발송 직후 Firestore 기록이 실패하면 다음 실행에서는 저장만 재시도한다.
const delayed = decision('delayed', 8, 'revoked');
delayed.fields.decisionReason = { stringValue: '검증용사유 저장 실패' };
failCommit = true; assert.throws(check); failCommit = false;
assert.equal(deliveries('delayed'), 1);
assert.equal(mailState(delayed), 'queued');
assert.equal(delayed.fields.decisionReason.stringValue, '검증용사유 저장 실패');
check(); check();
assert.equal(deliveries('delayed'), 1);
assert.equal(mailState(delayed), 'sent');
assert.ok(!('decisionReason' in delayed.fields));

// 저장 실패 직후 회수와 재승인이 일어나면 이전 발송 이력으로 새 승인을 건너뛰지 않는다.
approve('changed', 13);
failCommit = true; assert.throws(check); failCommit = false;
beforeRead = doc => Object.assign(doc, approve('changed', 14));
check(); beforeRead = undefined;
assert.equal(deliveries('changed'), 1);
check(); check();
assert.equal(deliveries('changed'), 2);

// 발송 시각을 저장한 직후 같은 시각의 다른 결정으로 바뀌어도 새 결과를 누락하지 않는다.
const sameTime = approve('same-time', 20);
failCommit = true; assert.throws(check); failCommit = false;
const replacement = decision('same-time', 21, 'revoked');
replacement.fields.reviewedAt = sameTime.fields.reviewedAt;
check(); check();
assert.equal(deliveries('same-time'), 2);
assert.equal(mailState(replacement), 'sent');

const limited = approve('limited', 9);
quota = 0; assert.throws(check); quota = 100;
assert.equal(mailState(limited), 'queued');
assert.equal(deliveries('limited'), 0);
check(); check();
assert.equal(deliveries('limited'), 1);
const count = attempts.length;
approve('invalid', 10, 'bad-address');
decision('multiple', 11, 'rejected', 'a@example.org,b@example.org');
decision('header', 12, 'revoked', 'a@example.org\r\nBcc: b@example.org');
assert.throws(check);
assert.equal(attempts.length, count);
run('stopNotifications');
assert.deepEqual(triggers, [unrelated]);
console.log('PASS · admin digest, approval, rejection, revocation, optional reasons, supersession, reapproval, privacy, lock, quota, retries, stop');
