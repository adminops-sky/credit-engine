'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../main');
const E = require('../lib/engine');

const PW = 'Start-Pass-2026', PW2 = 'Better-Pass-2027x';
const GOOD = { name: 'أحمد محمد علي', age: 38, edu: 'bach', job: 'priv', emp: 5, income: 20000, debt: 3000, late: 1, util: 40, area: 'nasr', club: 'basic', school: 'priv', coll: 'part', amount: 80000 };

async function boot(extra) {
  const app = await createApp(Object.assign({ DB_KIND: 'sqlite', SQLITE_PATH: ':memory:', INITIAL_ADMIN_USER: 'admin', INITIAL_ADMIN_PASSWORD: PW }, extra || {}));
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = 'http://127.0.0.1:' + app.server.address().port;
  return app;
}
function client(base) {
  let cookie = '';
  return {
    async req(method, p, body) {
      const h = { 'X-CSRF': '1' };
      if (cookie) h.Cookie = cookie;
      if (body !== undefined) h['Content-Type'] = 'application/json';
      const res = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      (res.headers.getSetCookie ? res.headers.getSetCookie() : []).forEach((s) => { const f = s.split(';')[0]; if (f.startsWith('cesid=')) cookie = f.endsWith('=') ? '' : f; });
      const t = await res.text(); let d; try { d = JSON.parse(t); } catch (e) { d = t; }
      return { status: res.status, data: d };
    }
  };
}
async function adminIn(app) {
  const c = client(app.base);
  await c.req('POST', '/api/login', { username: 'admin', password: PW });
  await c.req('POST', '/api/change-password', { current: PW, next: PW2 });
  return c;
}

test('البنود: إضافة بند مخصص وحفظه وتسجيل طلب بقيمته وفحصه', async () => {
  const app = await boot();
  try {
    const c = await adminIn(app);
    const cur = (await c.req('GET', '/api/config')).data.config;
    const cfg = E.clone(cur);
    cfg.w.payment -= 8;
    cfg.custom = [{ id: 'x_rel001', short: 'علاقة بنكية', reason: 'ضعف العلاقة البنكية', kind: 'opts', unit: '' }];
    cfg.w.x_rel001 = 8;
    cfg.opts.x_rel001 = [{ k: 'long', l: 'أكثر من 5 سنوات', r: 100 }, { k: 'none', l: 'لا توجد', r: 0 }];
    let put = await c.req('PUT', '/api/config', { cfg, baseVersion: cur.v });
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.config.custom.length, 1);
    // تجاوز 100% مرفوض
    const over = E.clone(put.data.config); over.w.x_rel001 += 3;
    put = await c.req('PUT', '/api/config', { cfg: over, baseVersion: put.data.config.v });
    assert.equal(put.status, 400); assert.match(put.data.error, /يتجاوز 100%/);
    // قيمة غير صالحة للبند
    assert.equal((await c.req('POST', '/api/applications', Object.assign({}, GOOD, { extra: { x_rel001: 'bogus' } }))).status, 400);
    // طلب بقيمة البند ثم بدونها
    const a1 = (await c.req('POST', '/api/applications', Object.assign({}, GOOD, { extra: { x_rel001: 'long' }, review: true }))).data.application;
    const a0 = (await c.req('POST', '/api/applications', Object.assign({}, GOOD, { name: 'سارة خالد', review: true }))).data.application;
    assert.ok(a1.result.max.x_rel001 > 0);
    assert.ok(a0.result.na.includes('x_rel001'));
    const got = (await c.req('GET', '/api/applications/' + a1.id)).data.application;
    assert.deepEqual(got.extra, { x_rel001: 'long' });
    // الخادم يحسب كما يحسب المحرك
    const expected = E.evaluate(Object.assign({}, GOOD, { extra: { x_rel001: 'long' } }), E.normalizeCfg(put.data ? (await c.req('GET', '/api/config')).data.config : cur));
    assert.equal(got.result.score, expected.score);
    // حذف البند ثم إعادة الفحص: لا يتأثر الطلب القديم ولا ينهار
    const cur2 = (await c.req('GET', '/api/config')).data.config;
    const cfg2 = E.clone(cur2); cfg2.custom = []; delete cfg2.w.x_rel001; cfg2.w.payment += 8;
    assert.equal((await c.req('PUT', '/api/config', { cfg: cfg2, baseVersion: cur2.v })).status, 200);
    assert.equal((await c.req('POST', `/api/applications/${a1.id}/review`)).status, 200);
    // تعطيل بند أساسي
    const cur3 = (await c.req('GET', '/api/config')).data.config;
    const cfg3 = E.clone(cur3); cfg3.off = { club: true };
    assert.equal((await c.req('PUT', '/api/config', { cfg: cfg3, baseVersion: cur3.v })).status, 200);
    const r3 = (await c.req('POST', `/api/applications/${a1.id}/review`)).data.application;
    assert.equal('club' in r3.result.max, false);
    const log = (await c.req('GET', '/api/audit')).data.items.filter((x) => x.act === 'config_updated').map((x) => x.info).join('|');
    assert.match(log, /بنود مضافة: علاقة بنكية/); assert.match(log, /بنود محذوفة/); assert.match(log, /البنود المعطلة: club/);
  } finally { await app.close(); }
});

test('البنود: ترقية قاعدة SQLite قديمة بلا عمود extra_json وإعدادات قديمة بأوزان 100', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-')), 'old.db');
  const raw = new DatabaseSync(f);
  const schema = fs.readFileSync(path.join(__dirname, '..', 'sql', 'schema.sqlite.sql'), 'utf8').replace(/,\s*extra_json\s+TEXT/, '');
  schema.split(/^\s*GO\s*$/mi).map((x) => x.trim()).filter(Boolean).forEach((x) => raw.exec(x));
  const oldCfg = { w: { payment: 22, dti: 22, emp: 12, job: 8, edu: 6, age: 5, area: 6, club: 3, school: 4, util: 6, coll: 6, iscore: 14, bkIncome: 6, bkBuffer: 5, bkRisk: 5 } };
  raw.prepare('INSERT INTO app_config (id, body, version, updated_at, updated_by) VALUES (1, ?, 3, ?, NULL)').run(JSON.stringify(oldCfg), Date.now());
  raw.close();
  const app = await boot({ SQLITE_PATH: f });
  try {
    const c = await adminIn(app);
    const cfg = (await c.req('GET', '/api/config')).data.config;
    assert.equal(cfg.v, 3);
    assert.ok(E.factorsOf(cfg).reduce((s, x) => s + cfg.w[x.id], 0) <= 100.0001);
    const r = await c.req('POST', '/api/applications', Object.assign({}, GOOD, { review: true }));
    assert.equal(r.status, 201);
  } finally { await app.close(); }
});
