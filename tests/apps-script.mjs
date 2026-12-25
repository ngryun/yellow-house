/* 실제 Google 계정이나 메일 없이 Apps Script의 각 실행을 별도 환경에서 검사한다. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../apps-script/Code.gs', import.meta.url), 'utf8');
const owner = 'owner@example.org';
const root = 'projects/yellow-house-ngryun/databases/(default)/documents';
const api = 'https://firestore.googleapis.com/v1/' + root;
const token = 'mock-oauth-token';
const sent = [], pending = [], triggers = [], properties = new Map();
const approvals = new Map(), attempts = [];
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
  setProperty(key, value) { properties.set(key, String(value)); return this; },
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
  assert.deepEqual(searchParams.getAll('mask.fieldPaths').sort(), ['approvalMail', 'email', 'reviewedAt', 'status']);
  beforeRead?.(doc);
  return response(doc);
}
function fetch(url, options) {
  assert.ok(!url.includes(token));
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
      updateMask: { fieldPaths: ['approvalMail'] },
      currentDocument: { updateTime: doc.updateTime }
    }]);
    if (failCommit) return response({ error: { status: 'UNAVAILABLE' } }, 503);
    doc.fields.approvalMail.stringValue = 'sent';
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
function sendEmail(message, subject, body) {
  const mail = typeof message === 'string' ? { to: message, subject, body } : message;
  attempts.push(mail.to);
  if (failMail || mail.to === failRecipient) throw new Error('mail unavailable');
  assert.ok(locked);
  if (!approvals.size) assert.equal(mail.to.toLowerCase(), owner);
  assert.ok(!mail.cc && !mail.bcc);
  assert.ok(mail.body.includes('https://ngryun.github.io/yellow-house/#teacher'));
  assert.doesNotMatch(JSON.stringify(mail), /private-id|mock-oauth-token|teacherAccess/);
  sent.push(mail);
}
function run(name) {
  try {
    runInNewContext(source + '\n' + name + '();', {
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

// 승인 안내는 인증한 신청자에게만 개별 전달한다. 이전 승인 문서에는 발송 표식이 없다.
function approve(id, second, email = id + '@example.org') {
  const updateTime = '2026-01-02T10:00:' + String(second).padStart(2, '0') + '.123456Z';
  const doc = {
    name: root + '/teacherAccess/private-id-' + id, updateTime,
    fields: {
      email: { stringValue: email }, status: { stringValue: 'approved' },
      approvalMail: { stringValue: 'queued' }, reviewedAt: { timestampValue: updateTime }
    }
  };
  approvals.set(doc.name, doc);
  return doc;
}
const deliveries = id => sent.filter(mail => mail.to === id + '@example.org').length;
const mailState = doc => doc.fields.approvalMail.stringValue;
pending.length = 0;
const legacy = approve('legacy', 1);
delete legacy.fields.approvalMail;
const first = approve('kim', 2), second = approve('lee', 2);
check(); check(); install();
assert.equal(sent.length, 6);
assert.equal(deliveries('kim'), 1);
assert.equal(deliveries('lee'), 1);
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

// 한 명의 발송 실패가 다른 교사의 메일과 재시도 상태에 영향을 주지 않는다.
const retry = approve('retry', 6), ok = approve('ok', 7);
apply(6);
failRecipient = 'retry@example.org';
assert.throws(check); failRecipient = undefined;
assert.equal(sent.filter(mail => mail.to.toLowerCase() === owner).length, 5);
assert.equal(mailState(retry), 'queued');
assert.equal(mailState(ok), 'sent');
check(); check();
assert.equal(deliveries('ok'), 1);
assert.equal(deliveries('retry'), 1);

// 발송 직후 Firestore 기록이 실패하면 다음 실행에서는 저장만 재시도한다.
const delayed = approve('delayed', 8);
failCommit = true; assert.throws(check); failCommit = false;
assert.equal(deliveries('delayed'), 1);
assert.equal(mailState(delayed), 'queued');
check(); check();
assert.equal(deliveries('delayed'), 1);
assert.equal(mailState(delayed), 'sent');

// 저장 실패 직후 회수와 재승인이 일어나면 이전 발송 이력으로 새 승인을 건너뛰지 않는다.
approve('changed', 13);
failCommit = true; assert.throws(check); failCommit = false;
beforeRead = doc => Object.assign(doc, approve('changed', 14));
check(); beforeRead = undefined;
assert.equal(deliveries('changed'), 1);
check(); check();
assert.equal(deliveries('changed'), 2);

const limited = approve('limited', 9);
quota = 0; assert.throws(check); quota = 100;
assert.equal(mailState(limited), 'queued');
assert.equal(deliveries('limited'), 0);
check(); check();
assert.equal(deliveries('limited'), 1);
const count = attempts.length;
approve('invalid', 10, 'bad-address');
approve('multiple', 11, 'a@example.org,b@example.org');
approve('header', 12, 'a@example.org\r\nBcc: b@example.org');
assert.throws(check);
assert.equal(attempts.length, count);
run('stopNotifications');
assert.deepEqual(triggers, [unrelated]);
console.log('PASS · admin digest, teacher approvals, privacy, revocation, reapproval, lock, quota, mail and commit retries, stop');
