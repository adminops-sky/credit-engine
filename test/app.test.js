'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../main');
const E = require('../lib/engine');
const A = require('../lib/auth');

const ADMIN_PW = 'Start-Pass-2026';
const NEW_ADMIN_PW = 'Better-Pass-2027x';

async function boot(extra) {
  const app = await createApp(Object.assign({ DB_KIND: 'sqlite', SQLITE_PATH: ':memory:', INITIAL_ADMIN_USER: 'admin', INITIAL_ADMIN_PASSWORD: ADMIN_PW }, extra || {}));
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = 'http://127.0.0.1:' + app.server.address().port;
  return app;
}

function client(base) {
  let cookie = '';
  const c = {
    async req(method, path, body, opts) {
      const headers = { 'X-CSRF': '1' };
      if (opts && opts.noCsrf) delete headers['X-CSRF'];
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      sc.forEach((s) => { const first = s.split(';')[0]; if (first.startsWith('cesid=')) cookie = first.endsWith('=') ? '' : first; });
      const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
      let data = null; try { data = JSON.parse(text); } catch (e) { data = text; }
      return { status: res.status, data, headers: res.headers, setCookie: sc };
    },
    login(u, p) { return c.req('POST', '/api/login', { username: u, password: p }); }
  };
  return c;
}

const GOOD = { name: 'عميل تجريبي', age: 40, edu: 'bach', job: 'gov', emp: 8, income: 25000, debt: 3000, late: 0, util: 20, area: 'tag', club: 'multi', school: 'intl', coll: 'full', amount: 100000 };
const BAD = { name: 'عميل ضعيف', age: 24, edu: 'sec', job: 'unst', emp: 0.5, income: 6000, debt: 2500, late: 4, util: 80, area: 'other', club: 'none', school: 'gov', coll: 'none', amount: 50000 };

async function adminClient(app) {
  const c = client(app.base);
  assert.equal((await c.login('admin', ADMIN_PW)).status, 200);
  assert.equal((await c.req('POST', '/api/change-password', { current: ADMIN_PW, next: NEW_ADMIN_PW })).status, 200);
  return c;
}

test('المحرك: الأوزان والقرارات وقواعد الرفض المباشر', () => {
  const cfg = E.normalizeCfg(E.DEFAULT_CFG);
  assert.equal(E.validateCfg(cfg), '');
  // العوامل الأساسية مجموع أوزانها 100، والاختيارية تُستبعد عند غياب مستنداتها فلا تغيّر الدرجة
  // مجموع كل الأوزان الفعلية المفعّلة 100 تمامًا، ولا يتجاوزه أبدًا
  const sum = E.factorsOf(cfg).reduce((s, f) => s + cfg.w[f.id], 0);
  assert.equal(sum, 100);
  const base = E.evaluate(GOOD, cfg);
  assert.deepEqual(base.na.sort(), ['bkBuffer', 'bkIncome', 'bkRisk', 'iscore']);
  assert.equal(Object.values(base.max).reduce((x, y) => x + y, 0).toFixed(0), '100');
  // وجود I-Score ضعيف يخفض الدرجة، والقوي لا يخفضها كثيرًا، وقاعدة الحد الأدنى تعمل عند تفعيلها فقط
  const weak = E.evaluate(Object.assign({}, GOOD, { iscore: 480 }), cfg);
  const strong = E.evaluate(Object.assign({}, GOOD, { iscore: 780 }), cfg);
  assert.ok(weak.score < base.score && strong.score >= weak.score);
  assert.equal(weak.na.includes('iscore'), false);
  assert.equal(weak.decision === 'rejected' && weak.ko.length > 0, false);
  const cfgKo = E.normalizeCfg(Object.assign({}, E.DEFAULT_CFG, { knock: Object.assign({}, E.DEFAULT_CFG.knock, { iscoreMin: { on: true, v: 500 } }) }));
  assert.ok(E.evaluate(Object.assign({}, GOOD, { iscore: 480 }), cfgKo).ko.includes('k:iscoreMin'));
  assert.equal(E.evaluate(GOOD, cfgKo).ko.length, 0);
  const good = E.evaluate(GOOD, cfg);
  assert.equal(good.decision, 'approved');
  assert.ok(good.score > 90 && good.score <= 100);
  const bad = E.evaluate(BAD, cfg);
  assert.equal(bad.decision, 'rejected');
  assert.ok(bad.reasons.length >= 1);
  // الدرجة العالية لا تنقذ طلبًا تنطبق عليه قاعدة رفض مباشر
  const ko = E.evaluate(Object.assign({}, GOOD, { debt: 20000 }), cfg);
  assert.equal(ko.decision, 'rejected');
  assert.ok(ko.reasons.includes('k:dti'));
  assert.equal(E.evaluate(Object.assign({}, GOOD, { age: 19 }), cfg).decision, 'rejected');
  assert.equal(E.evaluate(Object.assign({}, GOOD, { income: 0 }), cfg).decision, 'rejected');
  // تغيير الأوزان يغيّر النتيجة
  const heavy = E.normalizeCfg(E.DEFAULT_CFG); heavy.w.area = 80;
  const mid = { age: 34, edu: 'bach', job: 'priv', emp: 4, income: 15000, debt: 4500, late: 0, util: 35, area: 'other', club: 'basic', school: 'priv', coll: 'none' };
  assert.ok(E.evaluate(mid, heavy).score < E.evaluate(mid, cfg).score);
});

test('الإعدادات: التحقق يرفض القيم الخاطئة', () => {
  const v = (mut) => { const c = E.normalizeCfg(E.DEFAULT_CFG, true); mut(c); return E.validateCfg(c); };
  assert.notEqual(v((c) => { c.thresholds.review = 90; }), '');
  assert.notEqual(v((c) => { Object.keys(c.w).forEach((k) => { c.w[k] = 0; }); }), '');
  assert.notEqual(v((c) => { c.bands.dti[0].u = 60; }), '');
  assert.notEqual(v((c) => { c.opts.area[0].r = 150; }), '');
  assert.notEqual(v((c) => { c.opts.area[1].k = c.opts.area[0].k; }), '');
  assert.notEqual(v((c) => { c.w.dti = NaN; }), '');
});

test('كلمات السر: التجزئة والسياسة والتوليد', async () => {
  const h = await A.hashPassword('Another-Pass-77');
  assert.ok(h.startsWith('scrypt$'));
  assert.ok(!h.includes('Another'));
  assert.equal(await A.verifyPassword('Another-Pass-77', h), true);
  assert.equal(await A.verifyPassword('Another-Pass-78', h), false);
  assert.notEqual(A.checkPasswordPolicy('short1', 'u'), '');
  assert.notEqual(A.checkPasswordPolicy('onlyletterslong', 'u'), '');
  assert.notEqual(A.checkPasswordPolicy('password123', 'u'), '');
  assert.notEqual(A.checkPasswordPolicy('contains-ahmed-99', 'ahmed'), '');
  assert.equal(A.checkPasswordPolicy('Good-Pass-2026', 'ahmed'), '');
  for (let i = 0; i < 20; i++) assert.equal(A.checkPasswordPolicy(A.generatePassword(), 'مستخدم'), '');
});

test('المصادقة: تسجيل الدخول وتغيير كلمة السر الإجباري والجلسات', async () => {
  const app = await boot();
  try {
    const c = client(app.base);
    assert.equal((await c.req('GET', '/api/me')).status, 401);
    assert.equal((await c.req('GET', '/api/stats')).status, 401);
    assert.equal((await c.login('admin', 'wrong-password-1')).status, 401);
    const ok = await c.login('ADMIN', ADMIN_PW);
    assert.equal(ok.status, 200);
    assert.ok(ok.setCookie.join(';').includes('HttpOnly'));
    assert.ok(ok.setCookie.join(';').includes('SameSite=Strict'));
    assert.equal(ok.data.user.mustChange, true);
    // قبل تغيير كلمة السر تُحجب كل الواجهات الأخرى
    const blocked = await c.req('GET', '/api/config');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.code, 'must_change');
    assert.equal((await c.req('GET', '/api/me')).status, 200);
    // سياسة كلمة السر
    assert.equal((await c.req('POST', '/api/change-password', { current: ADMIN_PW, next: 'weak' })).status, 400);
    assert.equal((await c.req('POST', '/api/change-password', { current: 'خطأ-كلمة-سر', next: NEW_ADMIN_PW })).status, 400);
    assert.equal((await c.req('POST', '/api/change-password', { current: ADMIN_PW, next: NEW_ADMIN_PW })).status, 200);
    assert.equal((await c.req('GET', '/api/config')).status, 200);
    // الخروج يُبطل الجلسة
    assert.equal((await c.req('POST', '/api/logout', {})).status, 200);
    assert.equal((await c.req('GET', '/api/me')).status, 401);
    // كلمة السر القديمة لم تعد تعمل
    assert.equal((await client(app.base).login('admin', ADMIN_PW)).status, 401);
    assert.equal((await client(app.base).login('admin', NEW_ADMIN_PW)).status, 200);
    // كلمة السر لا تُخزَّن بنص صريح
    const row = await app.db.get('SELECT pw_hash FROM users WHERE username = ?', ['admin']);
    assert.ok(row.pw_hash.startsWith('scrypt$') && !row.pw_hash.includes(NEW_ADMIN_PW));
  } finally { await app.close(); }
});

test('الحماية: CSRF وقفل الحساب والرؤوس الأمنية', async () => {
  const app = await boot();
  try {
    const c = client(app.base);
    assert.equal((await c.req('POST', '/api/login', { username: 'admin', password: ADMIN_PW }, { noCsrf: true })).status, 403);
    for (let i = 0; i < 5; i++) assert.equal((await c.login('admin', 'wrong-password-' + i)).status, 401);
    const locked = await c.login('admin', ADMIN_PW);   // حتى لو كانت كلمة السر صحيحة
    assert.equal(locked.status, 429);
    const page = await fetch(app.base + '/');
    assert.equal(page.status, 200);
    assert.ok(page.headers.get('content-security-policy').includes("script-src 'self'"));
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(app.base + '/engine.js')).status, 200);
    assert.equal((await fetch(app.base + '/server.js')).status, 404);
    assert.equal((await fetch(app.base + '/main.js')).status, 404);
    assert.equal((await fetch(app.base + '/data/credit.db')).status, 404);
  } finally { await app.close(); }
});

test('المستخدمون: الإضافة والأدوار والحذف وحماية آخر مدير', async () => {
  const app = await boot();
  try {
    const admin = await adminClient(app);
    // إضافة محلل بكلمة سر مؤقتة مولّدة
    const mk = await admin.req('POST', '/api/users', { username: 'Sara.Ali', displayName: 'سارة علي', role: 'analyst' });
    assert.equal(mk.status, 201);
    assert.equal(mk.data.username, 'sara.ali');
    assert.ok(mk.data.tempPassword && mk.data.tempPassword.length >= 12);
    assert.equal((await admin.req('POST', '/api/users', { username: 'sara.ali', displayName: 'x2', role: 'viewer' })).status, 409);
    assert.equal((await admin.req('POST', '/api/users', { username: 'a b', displayName: 'مستخدم', role: 'viewer' })).status, 400);
    assert.equal((await admin.req('POST', '/api/users', { username: 'weakpw', displayName: 'مستخدم', role: 'viewer', password: 'abc' })).status, 400);
    const vw = await admin.req('POST', '/api/users', { username: 'viewer1', displayName: 'مشاهد', role: 'viewer', password: 'Viewer-Pass-2026' });
    assert.equal(vw.status, 201);
    assert.equal(vw.data.tempPassword, null);

    // الدخول الأول يفرض تغيير كلمة السر
    const sara = client(app.base);
    const l = await sara.login('sara.ali', mk.data.tempPassword);
    assert.equal(l.data.user.mustChange, true);
    assert.equal((await sara.req('GET', '/api/stats')).status, 403);
    assert.equal((await sara.req('POST', '/api/change-password', { current: mk.data.tempPassword, next: 'Sara-Own-Pass-1' })).status, 200);
    assert.equal((await sara.req('GET', '/api/stats')).status, 200);

    // المحلل لا يملك صلاحيات الإدارة
    for (const [m, p, b] of [['GET', '/api/users'], ['POST', '/api/users', { username: 'zzz', displayName: 'zz', role: 'viewer' }], ['PUT', '/api/config', { cfg: {}, baseVersion: 1 }], ['GET', '/api/audit'], ['POST', '/api/applications/seed', {}], ['POST', '/api/applications/reeval', {}]]) {
      assert.equal((await sara.req(m, p, b)).status, 403, m + ' ' + p);
    }
    // المشاهد لا يكتب
    const view = client(app.base);
    await view.login('viewer1', 'Viewer-Pass-2026');
    await view.req('POST', '/api/change-password', { current: 'Viewer-Pass-2026', next: 'Viewer-New-Pass-3' });
    assert.equal((await view.req('POST', '/api/applications', GOOD)).status, 403);
    assert.equal((await view.req('GET', '/api/stats')).status, 200);
    assert.equal((await view.req('GET', '/api/applications.csv')).status, 403);

    // تعطيل المستخدم يُنهي جلسته فورًا
    const list = (await admin.req('GET', '/api/users')).data.users;
    const saraRow = list.find((u) => u.username === 'sara.ali');
    assert.equal((await admin.req('PATCH', '/api/users/' + saraRow.id, { active: false })).status, 200);
    assert.equal((await sara.req('GET', '/api/me')).status, 401);
    assert.equal((await client(app.base).login('sara.ali', 'Sara-Own-Pass-1')).status, 401);
    assert.equal((await admin.req('PATCH', '/api/users/' + saraRow.id, { active: true })).status, 200);
    assert.equal((await client(app.base).login('sara.ali', 'Sara-Own-Pass-1')).status, 200);

    // إعادة تعيين كلمة السر تُبطل الجلسات الحالية وتفرض التغيير
    const sara2 = client(app.base);
    await sara2.login('sara.ali', 'Sara-Own-Pass-1');
    const rs = await admin.req('POST', '/api/users/' + saraRow.id + '/reset-password', {});
    assert.equal(rs.status, 200);
    assert.ok(rs.data.tempPassword);
    assert.equal((await sara2.req('GET', '/api/me')).status, 401);
    assert.equal((await client(app.base).login('sara.ali', 'Sara-Own-Pass-1')).status, 401);
    assert.equal((await client(app.base).login('sara.ali', rs.data.tempPassword)).data.user.mustChange, true);

    // حماية آخر مدير
    const me = list.find((u) => u.username === 'admin');
    assert.equal((await admin.req('DELETE', '/api/users/' + me.id)).status, 409);
    assert.equal((await admin.req('PATCH', '/api/users/' + me.id, { active: false })).status, 409);
    assert.equal((await admin.req('PATCH', '/api/users/' + me.id, { role: 'analyst' })).status, 409);
    // مع وجود مدير ثانٍ يمكن تخفيض الأول
    assert.equal((await admin.req('PATCH', '/api/users/' + saraRow.id, { role: 'admin' })).status, 200);
    assert.equal((await admin.req('PATCH', '/api/users/' + me.id, { role: 'analyst' })).status, 200);

    // الحذف
    const del = await client(app.base);
    assert.equal((await del.login('sara.ali', rs.data.tempPassword)).status, 200);
    await del.req('POST', '/api/change-password', { current: rs.data.tempPassword, next: 'Sara-Final-Pass-9' });
    const vwRow = (await del.req('GET', '/api/users')).data.users.find((u) => u.username === 'viewer1');
    assert.equal((await view.req('GET', '/api/me')).status, 200);
    assert.equal((await del.req('DELETE', '/api/users/' + vwRow.id)).status, 200);
    assert.equal((await view.req('GET', '/api/me')).status, 401);
    assert.equal((await del.req('GET', '/api/users')).data.users.some((u) => u.username === 'viewer1'), false);
  } finally { await app.close(); }
});

test('الطلبات: التسجيل والفحص والتحقق والمؤشرات والتصدير', async () => {
  const app = await boot();
  try {
    const admin = await adminClient(app);
    assert.equal((await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { age: 'abc' }))).status, 400);
    assert.equal((await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { area: 'nowhere' }))).status, 400);
    assert.equal((await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { name: ' ' }))).status, 400);
    assert.equal((await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { util: 400 }))).status, 400);
    assert.equal((await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { late: 1.5 }))).status, 400);

    const g = await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { review: true }));
    assert.equal(g.status, 201);
    assert.equal(g.data.application.status, 'reviewed');
    assert.equal(g.data.application.result.decision, 'approved');
    // الخادم يحسب النتيجة بنفسه ويطابق المحرك
    const expected = E.evaluate(GOOD, E.normalizeCfg(E.DEFAULT_CFG));
    assert.equal(g.data.application.result.score, expected.score);

    const b = await admin.req('POST', '/api/applications', Object.assign({}, BAD, { review: true }));
    assert.equal(b.data.application.result.decision, 'rejected');
    const p = await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { name: '=HYPERLINK("x")' }));
    assert.equal(p.data.application.status, 'pending');

    const st = (await admin.req('GET', '/api/stats')).data.stats;
    assert.equal(st.total, 3); assert.equal(st.reviewed, 2); assert.equal(st.pending, 1);
    assert.equal(st.approved, 1); assert.equal(st.rejected, 1);
    const reasonSum = Object.values(st.reasons).reduce((a, c) => a + c, 0);
    assert.equal(reasonSum, st.rejected);
    assert.equal(st.hist.reduce((a, c) => a + c, 0), st.reviewed);
    assert.equal(st.recent.length, 2);

    const pend = await admin.req('GET', '/api/applications?status=pending');
    assert.equal(pend.data.items.length, 1);
    assert.equal((await admin.req('GET', '/api/applications?status=rejected')).data.items.length, 1);
    assert.equal((await admin.req('GET', '/api/applications?q=' + encodeURIComponent('ضعيف'))).data.items.length, 1);
    assert.equal((await admin.req('GET', '/api/applications?q=' + encodeURIComponent('%'))).data.items.length, 0);

    const one = await admin.req('POST', '/api/applications/review-pending', {});
    assert.equal(one.data.reviewed, 1);
    const detail = await admin.req('GET', '/api/applications/' + g.data.application.id);
    assert.equal(detail.data.application.createdByName, 'مدير النظام');
    assert.equal(detail.data.application.cfgVersion, 1);

    // CSV: ترميز عربي وحماية من حقن المعادلات
    const csvRes = await admin.req('GET', '/api/applications.csv');
    assert.equal(csvRes.status, 200);
    assert.ok(String(csvRes.headers.get('content-disposition')).includes('applications.csv'));
    assert.ok(csvRes.data.startsWith('﻿'));
    assert.ok(csvRes.data.includes("'=HYPERLINK"));

    assert.equal((await admin.req('DELETE', '/api/applications/' + p.data.application.id)).status, 200);
    assert.equal((await admin.req('GET', '/api/applications/' + p.data.application.id)).status, 404);
  } finally { await app.close(); }
});

test('الإعدادات: الحفظ والإصدارات والتعارض وإعادة الفحص والفحص المزدوج', async () => {
  const app = await boot();
  try {
    const admin = await adminClient(app);
    const cfg0 = (await admin.req('GET', '/api/config')).data.config;
    assert.equal(cfg0.v, 1);
    const a = await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { review: true }));
    assert.equal(a.data.application.result.decision, 'approved');

    // إعدادات غير صالحة
    const badCfg = E.clone(cfg0); badCfg.thresholds.review = 95;
    assert.equal((await admin.req('PUT', '/api/config', { cfg: badCfg, baseVersion: 1 })).status, 400);
    // رفع حد القبول فوق درجة الطلب
    const strict = E.clone(cfg0); strict.thresholds.approve = 100; strict.thresholds.review = 99;
    const saved = await admin.req('PUT', '/api/config', { cfg: strict, baseVersion: 1 });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.config.v, 2);
    // الطلب القديم يحتفظ بقراره إلى أن يُعاد فحصه
    assert.equal((await admin.req('GET', '/api/applications/' + a.data.application.id)).data.application.result.decision, 'approved');
    // تعارض الإصدارات
    assert.equal((await admin.req('PUT', '/api/config', { cfg: strict, baseVersion: 1 })).status, 409);
    assert.equal((await admin.req('POST', '/api/applications/reeval', {})).data.reviewed, 1);
    const after = (await admin.req('GET', '/api/applications/' + a.data.application.id)).data.application;
    assert.notEqual(after.result.decision, 'approved');
    assert.equal(after.cfgVersion, 2);

    // الفحص المزدوج
    const four = E.clone(saved.data.config); four.policy.fourEyes = true; four.thresholds = { approve: 65, review: 50 };
    assert.equal((await admin.req('PUT', '/api/config', { cfg: four, baseVersion: 2 })).status, 200);
    const mine = await admin.req('POST', '/api/applications', Object.assign({}, GOOD, { review: true }));
    assert.equal(mine.status, 201);
    assert.equal(mine.data.application.status, 'pending');
    assert.ok(mine.data.warning);
    assert.equal((await admin.req('POST', '/api/applications/' + mine.data.application.id + '/review', {})).status, 403);
    // محلل آخر يستطيع فحصه
    const mk = await admin.req('POST', '/api/users', { username: 'rev1', displayName: 'مراجع', role: 'analyst', password: 'Reviewer-Pass-1' });
    assert.equal(mk.status, 201);
    const rv = client(app.base);
    await rv.login('rev1', 'Reviewer-Pass-1');
    await rv.req('POST', '/api/change-password', { current: 'Reviewer-Pass-1', next: 'Reviewer-Pass-2' });
    const done = await rv.req('POST', '/api/applications/' + mine.data.application.id + '/review', {});
    assert.equal(done.status, 200);
    assert.equal(done.data.application.status, 'reviewed');

    // نشاط المستخدمين
    const users = (await admin.req('GET', '/api/users')).data.users;
    const u = users.find((x) => x.username === 'rev1');
    assert.equal(u.reviewed, 1); assert.equal(u.made, 0);
    const ad = users.find((x) => x.username === 'admin');
    assert.equal(ad.made, 2);
  } finally { await app.close(); }
});

test('الأمثلة التجريبية وسجل التدقيق', async () => {
  const app = await boot();
  try {
    const admin = await adminClient(app);
    assert.equal((await admin.req('POST', '/api/applications/seed', {})).data.added, 28);
    const st = (await admin.req('GET', '/api/stats')).data.stats;
    assert.equal(st.total, 28); assert.equal(st.examples, 28);
    assert.equal(st.reviewed, 17); assert.equal(st.pending, 11);
    assert.equal(st.approved + st.review + st.rejected, 17);
    assert.equal((await admin.req('DELETE', '/api/applications/examples')).data.deleted, 28);
    assert.equal((await admin.req('GET', '/api/stats')).data.stats.total, 0);
    const audit = (await admin.req('GET', '/api/audit')).data.items.map((x) => x.act);
    for (const a of ['login', 'password_changed', 'seed_examples', 'delete_examples']) assert.ok(audit.includes(a), a);
  } finally { await app.close(); }
});

test('المحرك: بنود مخصصة ومعطلة وسقف 100% للأوزان', () => {
  const GOODA = { income: 12000, debt: 2000, late: 0, emp: 6, age: 40, util: 20, job: 'gov', edu: 'bach', area: 'maa', club: 'basic', school: 'priv', coll: 'part' };
  const base = E.normalizeCfg(E.DEFAULT_CFG);
  const baseScore = E.evaluate(GOODA, base).score;
  // إضافة بند مخصص بخيارات: لا يؤثر إلا عند وجود قيمته في الطلب
  const raw = E.clone(base);
  raw.w.payment -= 10; // نفرغ 10% للبند الجديد
  raw.custom = [{ id: 'x_abc123', short: 'علاقة بنكية', reason: 'ضعف العلاقة البنكية', kind: 'opts', unit: '' }];
  raw.w.x_abc123 = 10;
  raw.opts = Object.assign({}, raw.opts, { x_abc123: [{ k: 'long', l: 'أكثر من 5 سنوات', r: 100 }, { k: 'none', l: 'لا توجد', r: 0 }] });
  const cfg = E.normalizeCfg(raw, true);
  assert.equal(E.validateCfg(cfg), '');
  const without = E.evaluate(GOODA, cfg);
  assert.ok(without.na.includes('x_abc123'));
  const strongC = E.evaluate(Object.assign({}, GOODA, { extra: { x_abc123: 'long' } }), cfg);
  const weakC = E.evaluate(Object.assign({}, GOODA, { extra: { x_abc123: 'none' } }), cfg);
  assert.ok(strongC.max.x_abc123 > 0 && strongC.score > weakC.score);
  assert.equal(E.evaluate(Object.assign({}, GOODA, { extra: { x_abc123: 'bogus' } }), cfg).na.includes('x_abc123'), true);
  assert.equal(E.reasonLabel('f:x_abc123'), 'ضعف العلاقة البنكية');
  // بند مخصص رقمي بشرائح
  const raw2 = E.clone(cfg);
  raw2.custom.push({ id: 'x_num01', short: 'سنوات العلاقة', reason: '', kind: 'bands', unit: 'سنة' });
  raw2.w.x_num01 = 0; raw2.bands.x_num01 = [{ u: 2, r: 20 }, { u: null, r: 100 }];
  const c2 = E.normalizeCfg(raw2, true);
  assert.equal(E.validateCfg(c2), '');
  assert.ok(E.evaluate(Object.assign({}, GOODA, { extra: { x_num01: 8 } }), c2).na.includes('x_num01') === false);
  // السقف: تجاوز 100% مرفوض برسالة واضحة
  const over = E.clone(cfg); over.w.payment += 5;
  assert.match(E.validateCfg(E.normalizeCfg(over, true)), /يتجاوز 100%/);
  // تعطيل بند أساسي يُخرجه من الحساب والسقف، وتبقى الدرجة على مقياس 100
  const off = E.clone(base); off.off = { club: true, school: true };
  const co = E.normalizeCfg(off, true);
  assert.equal(E.validateCfg(co), '');
  const ro = E.evaluate(GOODA, co);
  assert.equal('club' in ro.max, false);
  assert.ok(ro.score > 0 && ro.score <= 100);
  // حذف كل البنود غير ممكن: مجموع صفر
  const none = E.clone(base); none.off = {}; E.FACTORS.forEach((f) => { none.off[f.id] = true; });
  assert.match(E.validateCfg(E.normalizeCfg(none, true)), /أكبر من صفر/);
  // معرّف مخصص غير صالح يُتجاهل، واسم فارغ مرفوض
  const badId = E.clone(base); badId.custom = [{ id: 'x_<script>', short: 'س', kind: 'bands' }];
  assert.equal(E.normalizeCfg(badId, true).custom.length, 0);
  const noName = E.clone(cfg); noName.custom[0].short = '  ';
  assert.match(E.validateCfg(E.normalizeCfg(noName, true)), /اسمًا/);
  // ترحيل الإعدادات القديمة (أوزان 100 للأساسية + اختيارية افتراضية) يعطي مجموعًا لا يتجاوز 100 بنفس نسب الأساسية
  const legacy = E.normalizeCfg({ w: { payment: 22, dti: 22, emp: 12, job: 8, edu: 6, age: 5, area: 6, club: 3, school: 4, util: 6, coll: 6, iscore: 14, bkIncome: 6, bkBuffer: 5, bkRisk: 5 } });
  assert.ok(E.factorsOf(legacy).reduce((s, f) => s + legacy.w[f.id], 0) <= 100.0001);
  assert.ok(Math.abs(legacy.w.payment / legacy.w.job - 22 / 8) < 0.05);
  assert.equal(E.validateCfg(legacy), '');
  assert.ok(baseScore > 0);
});
