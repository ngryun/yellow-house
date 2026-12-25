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
let user = 'student@example.org', busy = false, locked = false, failMail = false, failQuery = false;
let queries = 0, quota = 100;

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
function fetch(url, options) {
  assert.ok(!url.includes(token));
  assert.equal(options.headers.Authorization, 'Bearer ' + token);
  if (url === api + '/system/admin?mask.fieldPaths=email') {
    assert.equal((options.method || 'get').toLowerCase(), 'get');
    return response({ fields: { email: { stringValue: owner } } });
  }
  assert.equal(url, api + ':runQuery');
  assert.equal(options.method.toLowerCase(), 'post');
  const { structuredQuery: query } = JSON.parse(options.payload);
  assert.deepEqual(query.from, [{ collectionId: 'teacherAccess' }]);
  assert.deepEqual(query.select.fields, [{ fieldPath: 'requestedAt' }]);
  assert.deepEqual(query.where.fieldFilter, {
    field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'pending' }
  });
  queries++;
  if (failQuery) return response({ error: { message: 'unavailable' } }, 503);
  return response(pending.length ? pending.map(document => ({ document })) : [{ readTime: new Date().toISOString() }]);
}
function sendEmail(message, subject, body) {
  if (failMail) throw new Error('mail unavailable');
  const mail = typeof message === 'string' ? { to: message, subject, body } : message;
  assert.ok(locked);
  assert.equal(mail.to.toLowerCase(), owner);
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
run('stopNotifications');
assert.deepEqual(triggers, [unrelated]);
console.log('PASS · admin email, query scope, 5-minute trigger, batching, lock, retry, deduplication, stop');
