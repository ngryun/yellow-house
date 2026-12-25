// 노란 집 교사 승인 알림. 최고 관리자의 비공개 Apps Script에서만 실행한다.
const PROJECT = 'yellow-house-ngryun';
const DOCUMENTS = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
const TEACHER_PAGE = 'https://ngryun.github.io/yellow-house/#teacher';
const WATERMARK = 'lastNotifiedRequestTime';

function installNotifications() {
  ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL);
  runCheck_(true);
}

function checkApplications() {
  runCheck_(false);
}

function stopNotifications() {
  for (const trigger of notificationTriggers_()) ScriptApp.deleteTrigger(trigger);
  console.log('교사 승인 알림을 중지했습니다.');
}

function notificationTriggers_() {
  return ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'checkApplications');
}

function firestore_(path, body) {
  const options = {
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'x-goog-user-project': PROJECT
    },
    followRedirects: false,
    muteHttpExceptions: true
  };
  if (body) {
    options.method = 'post';
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }
  const response = UrlFetchApp.fetch(DOCUMENTS + path, options);
  const code = response.getResponseCode();
  const data = JSON.parse(response.getContentText());
  if (code !== 200 || data.error) {
    const reason = data.error?.details?.[0]?.reason || data.error?.status || 'ERROR';
    throw new Error('Firestore 조회 실패 (' + code + ', ' + reason + ')');
  }
  return data;
}

function pendingTimes_() {
  const rows = firestore_(':runQuery', { structuredQuery: {
    from: [{ collectionId: 'teacherAccess' }],
    select: { fields: [{ fieldPath: 'requestedAt' }] },
    where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'pending' } } }
  } });
  const times = [];
  for (const row of rows) {
    if (row.error) throw new Error('신청 조회를 완료하지 못했습니다.');
    if (!row.document) continue;
    // Firestore UTC 시각의 소수 자릿수를 맞춰 밀리초보다 짧은 차이도 보존한다.
    const time = row.document.fields.requestedAt.timestampValue;
    const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(time);
    if (!parts) throw new Error('신청 시각을 확인할 수 없습니다.');
    times.push(parts[1] + '.' + (parts[2] || '').padEnd(9, '0') + 'Z');
  }
  return times;
}

// 관리자가 결정할 때 예약한 안내만 처리한다. 이전의 거절·회수는 소급 발송하지 않는다.
function notifyDecisions_(store) {
  const rows = firestore_(':runQuery', { structuredQuery: {
    from: [{ collectionId: 'teacherAccess' }],
    select: { fields: [{ fieldPath: 'reviewedAt' }] },
    where: { fieldFilter: { field: { fieldPath: 'approvalMail' }, op: 'EQUAL', value: { stringValue: 'queued' } } }
  } });
  let completed = 0, failed = 0;
  for (const row of rows) {
    if (row.error) throw new Error('교사 안내 메일 목록을 확인하지 못했습니다.');
    if (!row.document) continue;
    try {
      if (notifyTeacher_(row.document, store)) completed++;
    } catch (error) {
      // 한 건의 실패로 다른 교사의 안내가 지연되거나 이메일이 로그에 남지 않게 한다.
      failed++;
    }
  }
  console.log('교사 안내 메일 처리 ' + completed + '건, 재시도 대상 ' + failed + '건');
  if (failed) throw new Error('교사 안내 메일 ' + failed + '건을 다음 확인 때 다시 처리합니다.');
}

function decisionMessage_(status, reason = '') {
  reason = reason.trim();
  if (status === 'approved') return {
    subject: '[노란 집] 교사 가입 신청이 승인되었습니다',
    lines: [
      '노란 집 교사 가입 신청이 승인되었습니다.',
      '아래 링크에서 신청하신 이메일로 로그인해 주세요.',
      TEACHER_PAGE,
      '',
      '처음 수업을 여실 때는 학급을 만든 뒤 ‘새 수업’을 선택하세요.',
      '학생들에게 수업 코드를 알려 주시면 모둠별 그림 대화와 편지를 모아 보실 수 있습니다.'
    ]
  };
  if (status === 'rejected') return {
    subject: '[노란 집] 교사 가입 신청이 거절되었습니다',
    lines: [
      '노란 집 교사 가입을 신청해 주셔서 감사합니다.',
      '이번 신청은 거절되어 현재 교사 계정으로 학급을 만들거나 수업을 운영할 수 없습니다.',
      '',
      ...(reason ? ['거절 사유', reason, ''] : []),
      '신청 결과에 대해 문의하실 사항이 있으면 이 메일에 답장해 주세요.'
    ]
  };
  if (status === 'revoked') return {
    subject: '[노란 집] 교사 권한이 회수되었습니다',
    lines: [
      '노란 집 교사 권한이 회수되어 학급 관리와 제출 기록 열람이 중지되었습니다.',
      '열어 두신 수업 코드로는 학생들이 새 기록을 제출할 수 없습니다. 기존 제출 기록은 보관됩니다.',
      '',
      ...(reason ? ['회수 사유', reason, ''] : []),
      '권한 회수에 대해 문의하실 사항이 있으면 이 메일에 답장해 주세요.'
    ]
  };
  return null;
}

function notifyTeacher_(queued, store) {
  const uid = queued.name.split('/').pop();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) throw new Error('알 수 없는 신청입니다.');
  const path = '/teacherAccess/' + uid;
  // 발송 전 결정이 바뀌면 이전 안내는 건너뛰고 다음 실행에서 새 결정을 처리한다.
  const current = firestore_(path + '?mask.fieldPaths=email&mask.fieldPaths=status&mask.fieldPaths=approvalMail&mask.fieldPaths=reviewedAt&mask.fieldPaths=decisionReason');
  const fields = current.fields;
  const reviewed = fields.reviewedAt?.timestampValue;
  const status = fields.status?.stringValue;
  const message = decisionMessage_(status, fields.decisionReason?.stringValue);
  if (!message || !reviewed || reviewed !== queued.fields.reviewedAt.timestampValue || !current.updateTime ||
      queued.updateTime !== current.updateTime ||
      fields.approvalMail?.stringValue !== 'queued') return false;

  const receipt = 'approvalMail:' + uid;
  // 이전 버전이 저장한 승인 메일의 발송 이력도 인정한다.
  const decision = status === 'approved' ? reviewed : status + ':' + reviewed;
  if (store.getProperty(receipt) !== decision) {
    const email = fields.email?.stringValue;
    if (!email || !/^[^@\s,;<>:"\\()\[\]\x00-\x1f\x7f]+@[^@\s,;<>:"\\()\[\]\x00-\x1f\x7f]+$/.test(email)) {
      throw new Error('개별 수신 주소를 확인하세요.');
    }
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('메일 발송 한도를 소진했습니다.');
    MailApp.sendEmail({
      to: email,
      name: '노란 집',
      subject: message.subject,
      body: ['선생님, 안녕하세요.', '', ...message.lines, '', '노란 집 드림'].join('\n')
    });
    // 전송 후 Firestore만 실패한 경우, 다음 실행은 상태 기록만 재시도한다.
    store.setProperty(receipt, decision);
  }
  // 발송 완료를 기록할 때 같은 결정의 임시 사유도 삭제한다.
  firestore_(':commit', { writes: [{
    update: { name: current.name, fields: { approvalMail: { stringValue: 'sent' } } },
    updateMask: { fieldPaths: ['approvalMail', 'decisionReason'] },
    currentDocument: { updateTime: current.updateTime }
  }] });
  store.deleteProperty(receipt);
  return true;
}

function runCheck_(install) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    if (install) throw new Error('다른 실행이 끝난 뒤 다시 설치하세요.');
    return;
  }
  try {
    const email = firestore_('/system/admin?mask.fieldPaths=email').fields.email.stringValue;
    if (!email || email.toLowerCase() !== Session.getEffectiveUser().getEmail().toLowerCase()) {
      throw new Error('등록된 최고 관리자의 Google 계정으로 실행하세요.');
    }
    const store = PropertiesService.getScriptProperties();
    if (install) {
      const existing = notificationTriggers_();
      if (!existing.length) ScriptApp.newTrigger('checkApplications').timeBased().everyMinutes(5).create();
      for (const extra of existing.slice(1)) ScriptApp.deleteTrigger(extra);
      console.log('관리자와 Firestore 연결을 확인했습니다. 알림 확인 주기는 5분입니다.');
    }
    let adminError;
    try { notifyAdmin_(email, store); } catch (error) { adminError = error; }
    notifyDecisions_(store);
    if (adminError) throw adminError;
  } finally {
    lock.releaseLock();
  }
}

function notifyAdmin_(email, store) {
  const times = pendingTimes_();
  const last = store.getProperty(WATERMARK) || '';
  const fresh = times.filter(time => time > last);
  if (fresh.length) {
    if (MailApp.getRemainingDailyQuota() < 1) throw new Error('오늘의 메일 발송 한도를 소진했습니다.');
    MailApp.sendEmail({
      to: email,
      name: '노란 집',
      subject: '[노란 집] 새 교사 가입 신청 ' + fresh.length + '건',
      body: [
        '새 교사 가입 신청이 ' + fresh.length + '건 접수되었습니다.',
        '현재 승인 대기 중인 신청은 총 ' + times.length + '건입니다.',
        '',
        '아래 링크에서 로그인한 뒤 ‘교사 승인 관리’를 눌러 확인하세요.',
        TEACHER_PAGE
      ].join('\n')
    });
    store.setProperty(WATERMARK, fresh.sort().pop());
  }
  console.log('승인 대기 ' + times.length + '건, 새 신청 ' + fresh.length + '건');
}
