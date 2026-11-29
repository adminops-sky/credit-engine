'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../server');

const PW = 'Start-Pass-2026';
const NEW_PW = 'Better-Pass-2027x';
const GOOD = { name: 'عميل تجريبي', age: 40, edu: 'bach', job: 'gov', emp: 8, income: 25000, debt: 3000, late: 0, util: 20, area: 'tag', club: 'multi', school: 'intl', coll: 'full', amount: 100000 };

async function boot(env) {
  const app = await createApp(Object.assign({ DB_KIND: 'sqlite', SQLITE_PATH: ':memory:', INITIAL_ADMIN_USER: 'admin', INITIAL_ADMIN_PASSWORD: PW }, env || {}));
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = 'http://127.0.0.1:' + app.server.address().port;
  return app;
}
function client(base, extraHeaders) {
  let cookie = '';
  return {
    async req(method, p, body, headers) {
      const h = Object.assign({ 'X-CSRF': '1' }, extraHeaders || {}, headers || {});
      if (cookie) h.Cookie = cookie;
      if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
      const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
      (res.headers.getSetCookie() || []).forEach((s) => { const f = s.split(';')[0]; if (f.startsWith('cesid=')) cookie = f; });
      const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
      let data = null; try { data = JSON.parse(text); } catch (e) { data = text; }
      return { status: res.status, data, headers: res.headers, setCookie: res.headers.getSetCookie() };
    }
  };
}
async function loginAdmin(c) {
  assert.equal((await c.req('POST', '/api/login', { username: 'admin', password: PW })).status, 200);
  assert.equal((await c.req('POST', '/api/change-password', { current: PW, next: NEW_PW })).status, 200);
}

test('تحديد معدل الدخول يُحسب من القاعدة ويصمد عبر نسخ الخادم', async () => {
  const file = path.join(os.tmpdir(), 'ce-rate-' + Date.now() + '.db');
  const a = await boot({ SQLITE_PATH: file });
  const ca = client(a.base);
  for (let i = 0; i < 30; i++) {
    const r = await ca.req('POST', '/api/login', { username: 'nobody' + i, password: 'x' + i });
    assert.equal(r.status, 401, 'المحاولة ' + (i + 1));
  }
  await a.close();
  // نسخة جديدة (تشبه تشغيلًا بارِدًا آخر على الاستضافة) على القاعدة نفسها: ما زال الحظر قائمًا
  const b = await boot({ SQLITE_PATH: file });
  const cb = client(b.base);
  const blocked = await cb.req('POST', '/api/login', { username: 'admin', password: PW });
  assert.equal(blocked.status, 429);
  await b.close();
  ['', '-wal', '-shm'].forEach((x) => { try { fs.unlinkSync(file + x); } catch (e) { /* ignore */ } });
});

test('Vercel: كوكي Secure وHSTS وعنوان العميل من x-vercel-forwarded-for وحد الرفع 4 ميغابايت', async () => {
  const app = await boot({ VERCEL: '1' });
  const c = client(app.base, { 'x-vercel-forwarded-for': '203.0.113.7' });
  const r = await c.req('POST', '/api/login', { username: 'admin', password: PW });
  assert.equal(r.status, 200);
  assert.ok(/Secure/.test(r.setCookie.join(';')), 'الكوكي Secure');
  assert.ok(r.headers.get('strict-transport-security'));
  assert.equal((await c.req('POST', '/api/change-password', { current: PW, next: NEW_PW })).status, 200);
  const st = await c.req('GET', '/api/ai/status');
  assert.equal(st.data.maxDocMb, 4);
  const audit = await c.req('GET', '/api/audit');
  assert.ok(audit.data.items.some((x) => x.act === 'login' && x.ip === '203.0.113.7'), 'عنوان العميل الحقيقي في سجل التدقيق');
  await app.close();
});

test('رفع ملف أكبر من الحد يُرفض برسالة واضحة', async () => {
  const app = await boot({ MAX_DOC_MB: '1' });
  const c = client(app.base);
  await loginAdmin(c);
  const created = await c.req('POST', '/api/applications', GOOD);
  assert.equal(created.status, 201);
  const big = Buffer.alloc(2 * 1048576, 1);
  const up = await c.req('POST', '/api/applications/' + created.data.application.id + '/docs/bank', big, { 'Content-Type': 'application/octet-stream', 'X-Consent': '1', 'X-File-Name': 'a.xlsx' });
  assert.equal(up.status, 413);
  assert.ok(/1 ميغابايت/.test(up.data.error));
  await app.close();
});

test('حصة الذكاء الاصطناعي (30/ساعة) محفوظة في القاعدة', async () => {
  let called = 0;
  const app = await boot({ ANTHROPIC_API_KEY: 'test-key', _fetch: async () => { called++; throw new Error('يجب ألا يُستدعى'); } });
  const c = client(app.base);
  await loginAdmin(c);
  const me = (await c.req('GET', '/api/me')).data.user;
  const created = await c.req('POST', '/api/applications', GOOD);
  const now = Date.now();
  for (let i = 0; i < 30; i++) await app.db.run('INSERT INTO ai_usage (id, user_id, ts) VALUES (?,?,?)', ['q' + i, me.id, now - i * 1000]);
  const pdf = fs.readFileSync(path.join(__dirname, 'fixtures', 'iscore_sample.pdf'));
  const up = await c.req('POST', '/api/applications/' + created.data.application.id + '/docs/iscore', pdf, { 'Content-Type': 'application/octet-stream', 'X-Consent': '1', 'X-File-Name': 'i.pdf' });
  assert.equal(up.status, 429);
  assert.equal(called, 0, 'لم يُستدعَ النموذج بعد تجاوز الحصة');
  await app.close();
});

test('فحص الصحة مع القاعدة', async () => {
  const app = await boot();
  const c = client(app.base);
  const r = await c.req('GET', '/api/health?db=1');
  assert.equal(r.status, 200);
  assert.equal(r.data.db, true);
  await app.close();
});
