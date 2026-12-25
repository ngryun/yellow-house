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

function firestore_(path, query) {
  const options = {
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'x-goog-user-project': PROJECT
    },
    followRedirects: false,
    muteHttpExceptions: true
  };
  if (query) {
    options.method = 'post';
    options.contentType = 'application/json';
    options.payload = JSON.stringify({ structuredQuery: query });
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
  const rows = firestore_(':runQuery', {
    from: [{ collectionId: 'teacherAccess' }],
    select: { fields: [{ fieldPath: 'requestedAt' }] },
    where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'pending' } } }
  });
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
    const times = pendingTimes_();
    const store = PropertiesService.getScriptProperties();
    const last = store.getProperty(WATERMARK) || '';
    const fresh = times.filter(time => time > last);
    if (install) {
      const existing = notificationTriggers_();
      if (!existing.length) ScriptApp.newTrigger('checkApplications').timeBased().everyMinutes(5).create();
      for (const extra of existing.slice(1)) ScriptApp.deleteTrigger(extra);
      console.log('관리자와 Firestore 연결을 확인했습니다. 알림 확인 주기는 5분입니다.');
    }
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
      // 메일 발송이 실패하면 기준 시각을 그대로 두어 다음 실행에서 다시 시도한다.
      store.setProperty(WATERMARK, fresh.sort().pop());
    }
    console.log('승인 대기 ' + times.length + '건, 새 신청 ' + fresh.length + '건');
  } finally {
    lock.releaseLock();
  }
}
