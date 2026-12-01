'use strict';
/*
 * خادم محرك التقييم الائتماني
 * - واجهة API بصيغة JSON وملفات الواجهة الثابتة
 * - حسابات محلية: كلمات سر بـ scrypt، جلسات بكوكي HttpOnly، قفل بعد المحاولات الفاشلة
 * - أدوار: admin (مدير) / analyst (محلل) / viewer (مشاهد)
 * - سجل تدقيق لكل عملية مهمة
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const E = require('./lib/engine');
const D = require('./lib/docs');
const { createAi } = require('./lib/ai');
const zlib = require('zlib');
const A = require('./lib/auth');
const { open, likeEscape } = require('./lib/db');
const { computeStats, userActivity } = require('./lib/stats');

const IDLE_MS = 60 * 60 * 1000;          // انتهاء الجلسة بعد ساعة بلا نشاط
const ABSOLUTE_MS = 12 * 60 * 60 * 1000; // أقصى عمر للجلسة 12 ساعة
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const ROLES = ['admin', 'analyst', 'viewer'];
const MAX_BODY = 200 * 1024;

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const bad = (m) => new HttpError(400, m);

function parseCookies(h) {
  const out = {};
  String(h || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  fs.readFileSync(file, 'utf8').split(/\r?\n/).forEach((line) => {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) return;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

async function createApp(env) {
  const db = await open(env);
  // على Vercel (المتغير VERCEL=1) يُفعَّل الاعتماد على الوسيط وكوكي Secure تلقائيًا ما لم يُعطَّلا صراحةً
  const onVercel = !!env.VERCEL;
  const trustProxy = env.TRUST_PROXY === 'true' || (onVercel && env.TRUST_PROXY !== 'false');
  const forceSecure = env.COOKIE_SECURE === 'true' || (onVercel && env.COOKIE_SECURE !== 'false');
  // حد رفع المستند: 4 ميغابايت على Vercel (حد المنصة 4.5)، و12 في غيرها. يمكن تغييره بـ MAX_DOC_MB
  const maxDoc = Math.floor((Number(env.MAX_DOC_MB) || (onVercel ? 4 : 12)) * 1048576);
  const ai = createAi(env, env._fetch);

  /* ---------- ملفات ثابتة تُحمَّل مرة واحدة ---------- */
  const pub = path.join(__dirname, 'public');
  const statics = {
    '/': ['index.html', path.join(pub, 'index.html')],
    '/index.html': ['index.html', path.join(pub, 'index.html')],
    '/app.css': ['app.css', path.join(pub, 'app.css')],
    '/app.js': ['app.js', path.join(pub, 'app.js')],
    '/engine.js': ['engine.js', path.join(__dirname, 'lib', 'engine.js')]
  };
  const staticData = {};
  Object.keys(statics).forEach((k) => { staticData[k] = fs.readFileSync(statics[k][1]); });

  /* ---------- أدوات ---------- */
  let chain = Promise.resolve();
  const locked = (fn) => { const p = chain.then(() => fn()); chain = p.catch(() => {}); return p; };

  // تحديد معدل الدخول لكل عنوان IP: يُحسب من سجل التدقيق في القاعدة، فيعمل عبر كل نسخ الخادم (serverless) وبعد إعادة التشغيل
  async function rateLimit(ip) {
    if (!ip) return;
    const r = await db.get("SELECT COUNT(*) AS n FROM audit_log WHERE ip = ? AND ts > ? AND act IN ('login', 'login_failed', 'login_blocked')", [ip, Date.now() - 10 * 60 * 1000]);
    if (Number(r.n) >= 30) throw new HttpError(429, 'محاولات كثيرة من هذا الجهاز. حاول بعد قليل.');
  }

  async function audit(c, act, target, info) {
    try {
      await db.run(
        'INSERT INTO audit_log (id, ts, user_id, username, act, target_id, info, ip) VALUES (?,?,?,?,?,?,?,?)',
        [A.newId(), Date.now(), c.user ? c.user.id : null, c.user ? c.user.username : (c.actor || null), act, target || null, info ? String(info).slice(0, 1000) : null, c.ip || null]
      );
    } catch (e) { console.error('audit failed:', e.message); }
  }

  async function getConfig() {
    const row = await db.get('SELECT body, version, updated_at, updated_by FROM app_config WHERE id = 1', []);
    const cfg = E.normalizeCfg(JSON.parse(row.body));
    cfg.v = row.version; cfg.updatedAt = row.updated_at; cfg.updatedBy = row.updated_by;
    return cfg;
  }

  async function userNames() {
    const rows = await db.all('SELECT id, display_name FROM users', []);
    const m = {};
    rows.forEach((r) => { m[r.id] = r.display_name; });
    return m;
  }
  const nameOf = (m, id) => (id ? (m[id] || 'مستخدم محذوف') : null);

  const publicUser = (u) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, mustChange: u.mustChange });

  /* ---------- الجلسات ---------- */
  async function loadSession(req) {
    const tok = parseCookies(req.headers.cookie).cesid;
    if (!tok) return null;
    const h = A.sha256(tok);
    const r = await db.get(
      'SELECT u.id, u.username, u.display_name, u.role, u.must_change, u.active, s.expires_at, s.last_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
      [h]
    );
    const now = Date.now();
    if (!r) return null;
    if (!r.active || r.expires_at < now || now - r.last_seen > IDLE_MS) {
      await db.run('DELETE FROM sessions WHERE token_hash = ?', [h]);
      return null;
    }
    if (now - r.last_seen > 60000) await db.run('UPDATE sessions SET last_seen = ? WHERE token_hash = ?', [now, h]);
    return { id: r.id, username: r.username, displayName: r.display_name, role: r.role, mustChange: !!r.must_change, tokenHash: h };
  }

  async function startSession(c, res, userId) {
    const tok = A.newToken();
    const now = Date.now();
    await db.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen) VALUES (?,?,?,?,?)', [A.sha256(tok), userId, now, now + ABSOLUTE_MS, now]);
    const secure = forceSecure || (trustProxy && c.req.headers['x-forwarded-proto'] === 'https');
    res.setHeader('Set-Cookie', 'cesid=' + encodeURIComponent(tok) + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' + Math.floor(ABSOLUTE_MS / 1000) + (secure ? '; Secure' : ''));
  }
  function clearCookie(res) {
    res.setHeader('Set-Cookie', 'cesid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  }
  async function purgeSessions() {
    try { await db.run('DELETE FROM sessions WHERE expires_at < ? OR last_seen < ?', [Date.now(), Date.now() - IDLE_MS]); } catch (e) { /* ignore */ }
  }
  const purgeTimer = setInterval(purgeSessions, 10 * 60 * 1000);
  purgeTimer.unref();

  /* ---------- الطلبات ---------- */
  const APP_COLS = ['id', 'name', 'age', 'edu', 'job', 'emp', 'income', 'debt', 'late', 'util', 'area', 'club', 'school', 'coll', 'amount', 'created_at', 'created_by', 'status', 'score', 'decision', 'dti', 'reason_primary', 'result_json', 'cfg_version', 'reviewed_at', 'reviewed_by', 'is_example', 'extra_json'];

  function validateApplication(b, cfg) {
    const out = {};
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (name.length < 2 || name.length > 120) throw bad('اسم العميل مطلوب (من حرفين إلى 120 حرفًا).');
    out.name = name;
    const num = (k, label, min, max, int) => {
      const raw = b[k];
      const v = (raw === '' || raw === null || raw === undefined) ? NaN : Number(raw);
      if (!isFinite(v) || v < min || v > max) throw bad(label + ': أدخل رقمًا بين ' + min + ' و' + max + '.');
      if (int && !Number.isInteger(v)) throw bad(label + ': أدخل رقمًا صحيحًا.');
      out[k] = v;
    };
    num('age', 'السن', 0, 120);
    num('emp', 'مدة التوظيف', 0, 80);
    num('income', 'الدخل الشهري', 0, 1e9);
    num('debt', 'الالتزامات الشهرية', 0, 1e9);
    num('late', 'مرات التأخر', 0, 100, true);
    num('util', 'استخدام الائتمان', 0, 100);
    num('amount', 'المبلغ المطلوب', 0, 1e10);
    const labels = { edu: 'المؤهل', job: 'الوظيفة', area: 'منطقة السكن', club: 'الأندية', school: 'مدارس الأبناء', coll: 'الضمانات' };
    E.OPT_FIELDS.forEach((k) => {
      const v = String(b[k] === undefined ? '' : b[k]);
      if (!cfg.opts[k].some((o) => o.k === v)) throw bad('قيمة غير صالحة في حقل ' + labels[k] + '.');
      out[k] = v;
    });
    // قيم البنود المخصصة المضافة من الإعدادات (اختيارية، ويُستبعد البند عند غياب قيمته)
    const extra = {};
    const inExtra = (b.extra && typeof b.extra === 'object') ? b.extra : {};
    (cfg.custom || []).forEach((c) => {
      const raw = inExtra[c.id];
      if (raw === undefined || raw === null || raw === '') return;
      if (c.kind === 'opts') {
        if (!(cfg.opts[c.id] || []).some((o) => o.k === String(raw))) throw bad('قيمة غير صالحة في حقل ' + c.short + '.');
        extra[c.id] = String(raw);
      } else {
        const v = Number(raw);
        if (!isFinite(v) || Math.abs(v) > 1e12) throw bad(c.short + ': أدخل رقمًا صحيحًا.');
        extra[c.id] = v;
      }
    });
    out.extra_json = Object.keys(extra).length ? JSON.stringify(extra) : null;
    return out;
  }

  function insertApp(o) {
    const vals = APP_COLS.map((k) => (o[k] === undefined ? null : o[k]));
    return db.run('INSERT INTO applications (' + APP_COLS.join(',') + ') VALUES (' + APP_COLS.map(() => '?').join(',') + ')', vals);
  }

  function appFromRow(r) {
    const o = {
      id: r.id, name: r.name, age: r.age, edu: r.edu, job: r.job, emp: r.emp, income: r.income, debt: r.debt, late: r.late,
      util: r.util, area: r.area, club: r.club, school: r.school, coll: r.coll, amount: r.amount,
      createdAt: r.created_at, createdBy: r.created_by, status: r.status === 'reviewed' ? 'reviewed' : 'pending',
      extra: (() => { try { return r.extra_json ? JSON.parse(r.extra_json) : {}; } catch (e) { return {}; } })(),
      example: !!r.is_example, reviewedAt: r.reviewed_at, reviewedBy: r.reviewed_by, cfgVersion: r.cfg_version, result: null
    };
    if (r.status === 'reviewed') {
      let j = {};
      try { j = JSON.parse(r.result_json || '{}'); } catch (e) { /* ignore */ }
      o.result = { score: r.score, decision: r.decision, dti: r.dti, points: j.points || {}, max: j.max || {}, reasons: j.reasons || [], na: j.na || [], docs: j.docs || [] };
    }
    return o;
  }

  async function doReview(row, user, cfg) {
    const docIn = {}, kinds = [];
    (await db.all("SELECT kind, inputs_json FROM application_docs WHERE application_id = ? AND status = 'confirmed'", [row.id])).forEach((d) => {
      try { Object.assign(docIn, JSON.parse(d.inputs_json || '{}')); kinds.push(d.kind); } catch (e) { /* تجاهل */ }
    });
    const r = E.evaluate(Object.assign(appFromRow(row), docIn), cfg);
    const reasonPrimary = r.decision !== 'approved' && r.reasons[0] ? r.reasons[0] : null;
    await db.run(
      'UPDATE applications SET status = ?, score = ?, decision = ?, dti = ?, reason_primary = ?, result_json = ?, cfg_version = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?',
      ['reviewed', r.score, r.decision, r.dti, reasonPrimary, JSON.stringify({ points: r.points, max: r.max, reasons: r.reasons, na: r.na, docs: kinds }), cfg.v, Date.now(), user ? user.id : null, row.id]
    );
    return r;
  }

  function fourEyesBlocked(cfg, row, user) {
    return !!(cfg.policy && cfg.policy.fourEyes && row.created_by && user && row.created_by === user.id);
  }

  function mulberry(seed) {
    return function () {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function makeExamples(cfg, now) {
    const rnd = mulberry(20261126), out = [];
    const first = ['أحمد', 'محمد', 'محمود', 'عمر', 'يوسف', 'كريم', 'هاني', 'طارق', 'خالد', 'مصطفى', 'سارة', 'منى', 'هبة', 'دينا', 'نهى', 'ريم', 'ياسمين', 'أميرة', 'إيمان', 'مريم'];
    const fam = ['السيد', 'عبد الله', 'حسن', 'الشريف', 'فؤاد', 'منصور', 'سالم', 'رضوان', 'البنا', 'عزت', 'نصر', 'حجازي', 'زكي', 'الجندي'];
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const byQ = (list, q) => {
      const s = list.slice().sort((a, b) => b.r - a.r);
      const i = Math.min(s.length - 1, Math.floor(((1 - q) * 0.65 + rnd() * 0.35) * s.length));
      return s[i].k;
    };
    for (let i = 0; i < 28; i++) {
      const q = rnd(), age = Math.round(22 + rnd() * 40);
      const income = Math.round((4000 + rnd() * 26000) / 500) * 500;
      const dtiT = Math.max(0.04, 0.62 - q * 0.5 + rnd() * 0.12);
      const debt = Math.round(income * dtiT / 50) * 50;
      const late = q > 0.7 ? 0 : q > 0.45 ? (rnd() < 0.6 ? 1 : 2) : q > 0.2 ? Math.floor(2 + rnd() * 3) : Math.floor(4 + rnd() * 4);
      const util = Math.round(Math.max(5, Math.min(98, 100 - q * 80 + (rnd() - 0.5) * 30)));
      const emp = Math.round(Math.max(0, Math.min(age - 20, q * 14 + rnd() * 3)) * 2) / 2;
      const created = now - Math.round((28 - i) * 864e5 * (0.8 + rnd() * 0.3));
      out.push({
        id: A.newId(), name: pick(first) + ' ' + pick(fam), age, edu: byQ(cfg.opts.edu, q), job: byQ(cfg.opts.job, q), emp, income, debt, late, util,
        area: byQ(cfg.opts.area, q), club: byQ(cfg.opts.club, q), school: byQ(cfg.opts.school, q), coll: byQ(cfg.opts.coll, q * 0.8),
        amount: Math.round((30000 + rnd() * 220000) / 5000) * 5000, created_at: created, created_by: null, status: 'pending', is_example: 1,
        _reviewed: i < 17, _reviewedAt: created + Math.round(rnd() * 30 * 36e5)
      });
    }
    return out;
  }

  const LITE = 'id, name, status, decision, score, dti, reason_primary, amount, created_at, reviewed_at, created_by, reviewed_by, is_example';

  /* ---------- جدول المسارات ---------- */
  const routes = [];
  function route(method, pattern, opts, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:([a-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, opts, handler });
  }
  const ANY = 'any', WRITE = 'write', ADMIN = 'admin';

  route('GET', '/api/health', { auth: false }, async (c) => {
    // /api/health?db=1 يتحقق من الاتصال بالقاعدة (لأدوات المراقبة)
    if (c.url.searchParams.get('db') === '1') { await db.get('SELECT 1 AS n', []); return { ok: true, db: true }; }
    return { ok: true };
  });

  route('POST', '/api/login', { auth: false }, async (c) => {
    await rateLimit(c.ip);
    await purgeSessions();
    const username = String((c.body && c.body.username) || '').trim().toLowerCase();
    const password = String((c.body && c.body.password) || '');
    if (!username || !password) throw bad('أدخل اسم المستخدم وكلمة السر.');
    c.actor = username;
    const u = await db.get('SELECT * FROM users WHERE username = ?', [username]);
    const now = Date.now();
    if (u && u.locked_until > now) {
      await audit(c, 'login_blocked', u.id, 'حساب مقفل مؤقتًا');
      throw new HttpError(429, 'تم قفل الحساب مؤقتًا بسبب كثرة المحاولات. حاول بعد ' + Math.ceil((u.locked_until - now) / 60000) + ' دقيقة.');
    }
    const ok = await A.verifyPassword(password, u ? u.pw_hash : await A.dummyHash());
    if (!u || !ok || !u.active) {
      if (u && !ok) {
        const f = u.failed_attempts + 1;
        if (f >= MAX_FAILS) await db.run('UPDATE users SET failed_attempts = 0, locked_until = ? WHERE id = ?', [now + LOCK_MS, u.id]);
        else await db.run('UPDATE users SET failed_attempts = ? WHERE id = ?', [f, u.id]);
      }
      await audit(c, 'login_failed', u ? u.id : null, null);
      throw new HttpError(401, 'اسم المستخدم أو كلمة السر غير صحيحة.');
    }
    await db.run('UPDATE users SET failed_attempts = 0, locked_until = 0, last_login = ? WHERE id = ?', [now, u.id]);
    await startSession(c, c.res, u.id);
    c.user = { id: u.id, username: u.username };
    await audit(c, 'login', u.id, null);
    return { user: { id: u.id, username: u.username, displayName: u.display_name, role: u.role, mustChange: !!u.must_change } };
  });

  route('POST', '/api/logout', { auth: false }, async (c) => {
    if (c.user) {
      await db.run('DELETE FROM sessions WHERE token_hash = ?', [c.user.tokenHash]);
      await audit(c, 'logout', c.user.id, null);
    }
    clearCookie(c.res);
    return { ok: true };
  });

  route('GET', '/api/me', { role: ANY, allowMustChange: true }, async (c) => ({ user: publicUser(c.user) }));

  route('POST', '/api/change-password', { role: ANY, allowMustChange: true }, async (c) => {
    const cur = String((c.body && c.body.current) || ''), next = String((c.body && c.body.next) || '');
    const u = await db.get('SELECT * FROM users WHERE id = ?', [c.user.id]);
    if (!(await A.verifyPassword(cur, u.pw_hash))) throw bad('كلمة السر الحالية غير صحيحة.');
    if (cur === next) throw bad('كلمة السر الجديدة يجب أن تختلف عن الحالية.');
    const pe = A.checkPasswordPolicy(next, u.username);
    if (pe) throw bad(pe);
    await db.run('UPDATE users SET pw_hash = ?, must_change = 0, failed_attempts = 0 WHERE id = ?', [await A.hashPassword(next), u.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [u.id, c.user.tokenHash]);
    await audit(c, 'password_changed', u.id, null);
    return { ok: true };
  });

  /* ----- الإعدادات ----- */
  route('GET', '/api/config', { role: ANY }, async () => {
    const cfg = await getConfig();
    cfg.updatedByName = nameOf(await userNames(), cfg.updatedBy);
    return { config: cfg };
  });

  route('PUT', '/api/config', { role: ADMIN }, async (c) => {
    const body = c.body || {};
    const cfg = E.normalizeCfg(body.cfg, true);
    const err = E.validateCfg(cfg);
    if (err) throw bad(err);
    const cur = await getConfig();
    if (Number(body.baseVersion) !== cur.v) throw new HttpError(409, 'عدّل مستخدم آخر الإعدادات أثناء عملك. حدّث الصفحة ثم أعد المحاولة.');
    const r = await db.run('UPDATE app_config SET body = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = 1 AND version = ?', [JSON.stringify(cfg), Date.now(), c.user.id, cur.v]);
    if (!r.changes) throw new HttpError(409, 'عدّل مستخدم آخر الإعدادات أثناء عملك. حدّث الصفحة ثم أعد المحاولة.');
    const ids = (x) => (x.custom || []).map((f) => f.id);
    const added = (cfg.custom || []).filter((f) => !ids(cur).includes(f.id)).map((f) => f.short);
    const removed = (cur.custom || []).filter((f) => !ids(cfg).includes(f.id)).map((f) => f.short);
    const offNow = Object.keys(cfg.off || {}).sort().join(','), offBefore = Object.keys(cur.off || {}).sort().join(',');
    const notes = [];
    if (added.length) notes.push('بنود مضافة: ' + added.join('، '));
    if (removed.length) notes.push('بنود محذوفة: ' + removed.join('، '));
    if (offNow !== offBefore) notes.push('البنود المعطلة: ' + (offNow || 'لا شيء'));
    await audit(c, 'config_updated', String(cur.v + 1), 'تم حفظ الإعدادات' + (notes.length ? ' — ' + notes.join(' | ') : ''));
    const out = await getConfig();
    out.updatedByName = c.user.displayName;
    return { config: out };
  });

  /* ----- الطلبات ----- */
  route('GET', '/api/applications', { role: ANY }, async (c) => {
    const where = [], params = [];
    const f = c.url.searchParams.get('status');
    if (f === 'pending') where.push("status <> 'reviewed'");
    else if (['approved', 'review', 'rejected'].includes(f)) { where.push("status = 'reviewed' AND decision = ?"); params.push(f); }
    const q = (c.url.searchParams.get('q') || '').trim().slice(0, 100);
    if (q) { where.push("name LIKE ? ESCAPE '\\'"); params.push('%' + likeEscape(q) + '%'); }
    const rows = await db.all('SELECT id, name, created_at, amount, status, score, decision, reason_primary, is_example FROM applications' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC', params);
    return {
      total: rows.length,
      items: rows.slice(0, 1000).map((r) => ({
        id: r.id, name: r.name, createdAt: r.created_at, amount: r.amount, status: r.status === 'reviewed' ? 'reviewed' : 'pending',
        score: r.score, decision: r.decision, reasonPrimary: r.reason_primary, example: !!r.is_example
      }))
    };
  });

  route('GET', '/api/applications.csv', { role: WRITE }, async (c) => {
    await getConfig(); // يحدّث سجل أسماء البنود المخصصة عبر نسخ الخادم
    const rows = await db.all('SELECT * FROM applications ORDER BY created_at DESC', []);
    const names = await userNames();
    const cell = (v) => {
      let s = v === null || v === undefined ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const head = ['رقم الطلب', 'الاسم', 'تاريخ التسجيل', 'الحالة', 'القرار', 'الدرجة', 'الالتزام إلى الدخل %', 'السبب الرئيسي', 'المبلغ المطلوب', 'سجّله', 'فحصه'];
    const lines = [head.map(cell).join(',')];
    rows.forEach((r) => {
      lines.push([
        r.id, r.name, new Date(r.created_at).toISOString(), r.status === 'reviewed' ? 'تم الفحص' : 'لم يُفحص', r.decision || '', r.score === null ? '' : r.score,
        r.dti === null ? '' : r.dti, r.reason_primary ? E.reasonLabel(r.reason_primary) : '', r.amount, nameOf(names, r.created_by) || '', nameOf(names, r.reviewed_by) || ''
      ].map(cell).join(','));
    });
    await audit(c, 'export_csv', null, rows.length + ' طلب');
    return { raw: true, type: 'text/csv; charset=utf-8', filename: 'applications.csv', body: '﻿' + lines.join('\r\n') };
  });

  route('POST', '/api/applications', { role: WRITE }, async (c) => {
    const cfg = await getConfig();
    const f = validateApplication(c.body || {}, cfg);
    const now = Date.now();
    const o = Object.assign({ id: A.newId(), created_at: now, created_by: c.user.id, status: 'pending', is_example: 0 }, f);
    await insertApp(o);
    await audit(c, 'app_created', o.id, f.name);
    let warning = null;
    if (c.body.review) {
      if (fourEyesBlocked(cfg, o, c.user)) warning = 'تم حفظ الطلب دون فحص: سياسة الفحص المزدوج تمنع فحص الطلب بمن سجّله.';
      else {
        const row = await db.get('SELECT * FROM applications WHERE id = ?', [o.id]);
        const r = await doReview(row, c.user, cfg);
        await audit(c, 'app_reviewed', o.id, r.decision + ' ' + r.score);
      }
    }
    const row = await db.get('SELECT * FROM applications WHERE id = ?', [o.id]);
    c.status = 201;
    return { application: appFromRow(row), warning };
  });

  route('GET', '/api/applications/:id', { role: ANY }, async (c) => {
    const row = await db.get('SELECT * FROM applications WHERE id = ?', [c.params.id]);
    if (!row) throw new HttpError(404, 'الطلب غير موجود.');
    const names = await userNames();
    const a = appFromRow(row);
    a.createdByName = nameOf(names, a.createdBy);
    a.reviewedByName = nameOf(names, a.reviewedBy);
    a.docs = (await db.all('SELECT * FROM application_docs WHERE application_id = ?', [row.id])).map((d) => docOut(d, names));
    return { application: a };
  });

  route('POST', '/api/applications/review-pending', { role: WRITE }, async (c) => {
    const cfg = await getConfig();
    const rows = await db.all("SELECT * FROM applications WHERE status <> 'reviewed'", []);
    let done = 0, skipped = 0;
    for (const row of rows) {
      if (fourEyesBlocked(cfg, row, c.user)) { skipped++; continue; }
      await doReview(row, c.user, cfg);
      done++;
    }
    await audit(c, 'review_pending', null, done + ' تم، ' + skipped + ' تخطي');
    return { reviewed: done, skipped };
  });

  route('POST', '/api/applications/reeval', { role: ADMIN }, async (c) => {
    const cfg = await getConfig();
    const rows = await db.all("SELECT * FROM applications WHERE status = 'reviewed'", []);
    for (const row of rows) await doReview(row, c.user, cfg);
    await audit(c, 'reevaluate_all', null, rows.length + ' طلب بإصدار إعدادات ' + cfg.v);
    return { reviewed: rows.length };
  });

  route('POST', '/api/applications/seed', { role: ADMIN }, async (c) => {
    const cfg = await getConfig();
    const ex = makeExamples(cfg, Date.now());
    for (const e of ex) {
      const o = Object.assign({}, e);
      const reviewed = o._reviewed, at = o._reviewedAt;
      delete o._reviewed; delete o._reviewedAt;
      await insertApp(o);
      if (reviewed) {
        const row = await db.get('SELECT * FROM applications WHERE id = ?', [o.id]);
        await doReview(row, null, cfg);
        await db.run('UPDATE applications SET reviewed_at = ? WHERE id = ?', [at, o.id]);
      }
    }
    await audit(c, 'seed_examples', null, ex.length + ' حالة');
    return { added: ex.length };
  });

  route('DELETE', '/api/applications/examples', { role: ADMIN }, async (c) => {
    await db.run('DELETE FROM application_docs WHERE application_id IN (SELECT id FROM applications WHERE is_example = 1)', []);
    const r = await db.run('DELETE FROM applications WHERE is_example = 1', []);
    await audit(c, 'delete_examples', null, r.changes + ' حالة');
    return { deleted: r.changes };
  });

  route('POST', '/api/applications/:id/review', { role: WRITE }, async (c) => {
    const cfg = await getConfig();
    const row = await db.get('SELECT * FROM applications WHERE id = ?', [c.params.id]);
    if (!row) throw new HttpError(404, 'الطلب غير موجود.');
    if (fourEyesBlocked(cfg, row, c.user)) throw new HttpError(403, 'سياسة الفحص المزدوج: لا يمكنك فحص طلب سجّلته بنفسك.');
    const r = await doReview(row, c.user, cfg);
    await audit(c, 'app_reviewed', row.id, r.decision + ' ' + r.score);
    const fresh = await db.get('SELECT * FROM applications WHERE id = ?', [row.id]);
    return { application: appFromRow(fresh) };
  });

  route('DELETE', '/api/applications/:id', { role: ADMIN }, async (c) => {
    const row = await db.get('SELECT id, name FROM applications WHERE id = ?', [c.params.id]);
    if (!row) throw new HttpError(404, 'الطلب غير موجود.');
    await db.run('DELETE FROM application_docs WHERE application_id = ?', [row.id]);
    await db.run('DELETE FROM applications WHERE id = ?', [row.id]);
    await audit(c, 'app_deleted', row.id, row.name);
    return { ok: true };
  });


  /* ----- مستندات الطلب: تقرير I-Score وكشف الحساب ----- */
  const DOC_KINDS = ['iscore', 'bank'];
  // حصة الذكاء الاصطناعي (30 في الساعة لكل مستخدم): تُحفظ في القاعدة لتصمد عبر نسخ الخادم
  async function aiQuota(userId) {
    const now = Date.now();
    await db.run('DELETE FROM ai_usage WHERE ts < ?', [now - 24 * 3600000]);
    const r = await db.get('SELECT COUNT(*) AS n FROM ai_usage WHERE user_id = ? AND ts > ?', [userId, now - 3600000]);
    if (Number(r.n) >= 30) throw new HttpError(429, 'تجاوزت حد تحليل المستندات بالذكاء الاصطناعي هذه الساعة (30). حاول لاحقًا.');
    await db.run('INSERT INTO ai_usage (id, user_id, ts) VALUES (?,?,?)', [A.newId(), userId, now]);
  }
  const inflateRaw = async (b) => new Uint8Array(zlib.inflateRawSync(Buffer.from(b), { maxOutputLength: D.LIMITS.maxUnzipped }));
  const parseJ = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };

  function docOut(d, names) {
    return {
      id: d.id, kind: d.kind, source: d.source, status: d.status, extracted: parseJ(d.extracted_json, null),
      inputs: parseJ(d.inputs_json, null), narrative: d.narrative, warnings: parseJ(d.warnings_json, []),
      fileName: d.file_name, fileSize: d.file_size, aiModel: d.ai_model, createdAt: d.created_at,
      createdByName: names ? nameOf(names, d.created_by) : null, confirmedAt: d.confirmed_at,
      confirmedByName: names ? nameOf(names, d.confirmed_by) : null
    };
  }

  function sniff(buf, kind) {
    if (buf.length < 8) throw bad('الملف فارغ أو صغير جدًا.');
    if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
    if (kind === 'iscore') throw bad('تقرير I-Score يجب أن يكون بصيغة PDF.');
    if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 3 && buf[3] === 4) return 'xlsx';
    if (buf[0] === 0xD0 && buf[1] === 0xCF && buf[2] === 0x11 && buf[3] === 0xE0) throw bad('صيغة Excel القديمة (xls) غير مدعومة. احفظ الملف بصيغة xlsx أو CSV ثم ارفعه.');
    if (!buf.subarray(0, 4096).includes(0)) return 'csv';
    throw bad('كشف الحساب يجب أن يكون PDF أو Excel (xlsx) أو CSV.');
  }
  function decodeCsv(buf) {
    const u = buf.toString('utf8');
    if (!u.includes(String.fromCharCode(65533))) return u;
    try { return new TextDecoder('windows-1256').decode(buf); } catch (e) { return u; }
  }
  function txnsFromAi(list) {
    const out = []; let dropped = 0;
    list.slice(0, D.LIMITS.maxRows).forEach((t) => {
      const date = D.parseDate(t && t.date), debit = D.parseAmount(t && t.debit), credit = D.parseAmount(t && t.credit), bal = D.parseAmount(t && t.balance);
      if (!date || (debit != null && isNaN(debit)) || (credit != null && isNaN(credit))) { dropped++; return; }
      out.push({ date, desc: String((t && t.desc) || '').slice(0, 200), debit: Math.abs(debit || 0), credit: Math.abs(credit || 0), balance: (bal == null || isNaN(bal)) ? null : bal });
    });
    return { out, dropped };
  }
  function cleanFileName(h) {
    let n = '';
    try { n = decodeURIComponent(String(h || '')); } catch (e) { n = String(h || ''); }
    return n.replace(/[\u0000-\u001f\u007f<>"\\/|?*]/g, '').slice(0, 200) || 'ملف';
  }
  async function loadApp(id) {
    const row = await db.get('SELECT * FROM applications WHERE id = ?', [id]);
    if (!row) throw new HttpError(404, 'الطلب غير موجود.');
    return row;
  }
  /* تغيير مستند معتمد يُرجع الطلب المفحوص إلى قائمة الانتظار لئلا تبقى درجة قديمة */
  async function revertIfReviewed(row) {
    if (row.status !== 'reviewed') return false;
    await db.run("UPDATE applications SET status = 'pending', score = NULL, decision = NULL, dti = NULL, reason_primary = NULL, result_json = NULL, cfg_version = NULL, reviewed_at = NULL, reviewed_by = NULL WHERE id = ?", [row.id]);
    return true;
  }

  route('GET', '/api/ai/status', { role: ANY }, async () => ({ enabled: ai.enabled, model: ai.enabled ? ai.model : null, maxDocMb: Math.floor(maxDoc / 1048576) }));

  route('POST', '/api/applications/:id/docs/:kind', { role: WRITE, binary: maxDoc }, async (c) => {
    const kind = c.params.kind;
    if (!DOC_KINDS.includes(kind)) throw new HttpError(404, 'نوع المستند غير معروف.');
    const row = await loadApp(c.params.id);
    if (c.req.headers['x-consent'] !== '1') throw bad('يلزم تأكيد وجود موافقة العميل على معالجة المستند قبل الرفع.');
    const buf = c.rawBody || Buffer.alloc(0);
    const type = sniff(buf, kind);
    const warnings = [];
    let extracted, narrative = null, aiModel = null, source, proposed;
    try {
      if (kind === 'iscore') {
        if (!ai.enabled) throw Object.assign(new Error('قراءة تقرير I-Score تحتاج تفعيل الذكاء الاصطناعي على الخادم (ANTHROPIC_API_KEY). يمكنك إدخال الدرجة يدويًا.'), { code: 'ai_disabled' });
        await aiQuota(c.user.id);
        const res = await ai.extractIscore(buf);
        aiModel = res.model; source = 'ai_pdf';
        const v = D.validateIscore(res.data);
        warnings.push(...v.errors);
        if (v.value.name && !D.nameMatches(row.name, v.value.name)) warnings.push('الاسم في التقرير («' + v.value.name + '») لا يطابق اسم العميل في الطلب. تأكد أن التقرير يخص العميل نفسه.');
        if (v.value.reportDate && Date.now() - Date.parse(v.value.reportDate) > 90 * 864e5) warnings.push('تاريخ التقرير أقدم من 90 يومًا.');
        if (v.value.writtenOff === true) warnings.push('يشير التقرير إلى تسهيل متعثر أو مشطوب أو عليه إجراء قانوني. راجع التقرير الأصلي.');
        narrative = v.value.summary || null;
        proposed = { iscore: v.value.score };
        extracted = { values: v.value, proposed };
      } else {
        let txns;
        if (type === 'xlsx') { source = 'excel'; txns = D.matrixToTxns(await D.readXlsx(new Uint8Array(buf), inflateRaw)); }
        else if (type === 'csv') { source = 'csv'; txns = D.matrixToTxns(D.parseCSV(decodeCsv(buf))); }
        else {
          if (!ai.enabled) throw Object.assign(new Error('قراءة كشف PDF تحتاج تفعيل الذكاء الاصطناعي على الخادم. ارفع الكشف بصيغة Excel أو CSV.'), { code: 'ai_disabled' });
          await aiQuota(c.user.id);
          const res = await ai.extractBankPdf(buf);
          aiModel = res.model; source = 'ai_pdf';
          const t = txnsFromAi(res.data.transactions);
          txns = { txns: t.out, warnings: t.dropped ? ['تم تجاهل ' + t.dropped + ' حركة غير مفهومة من قراءة PDF.'] : [] };
          warnings.push('قُرئ الكشف من PDF بالذكاء الاصطناعي وقد تحدث أخطاء نقل. افحص تطابق الأرصدة وراجع الأرقام الأساسية بالعين.');
          if (res.data.accountHolder && !D.nameMatches(row.name, String(res.data.accountHolder))) warnings.push('اسم صاحب الحساب في الكشف («' + String(res.data.accountHolder).slice(0, 80) + '») لا يطابق اسم العميل.');
        }
        warnings.push(...txns.warnings);
        const metrics = D.bankMetrics(txns.txns);
        warnings.push(...metrics.warnings);
        proposed = D.bankToInputs(metrics, row.income);
        if (ai.enabled) {
          try { await aiQuota(c.user.id); const n = await ai.narrateBank(metrics); narrative = n.text; aiModel = aiModel || n.model; }
          catch (e) { warnings.push('تعذّر إنشاء الملخص النصي بالذكاء الاصطناعي، والمؤشرات المحسوبة سليمة.'); }
        }
        extracted = { metrics, proposed };
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      const status = e.code === 'ai_disabled' ? 503 : e.code === 'ai_error' || e.code === 'ai_unreachable' ? 502 : 422;
      throw new HttpError(status, e.message || 'تعذّرت قراءة المستند.');
    }
    const id = A.newId();
    const hadConfirmed = await db.get("SELECT id FROM application_docs WHERE application_id = ? AND kind = ? AND status = 'confirmed'", [row.id, kind]);
    await db.run('DELETE FROM application_docs WHERE application_id = ? AND kind = ?', [row.id, kind]);
    await db.run(
      'INSERT INTO application_docs (id, application_id, kind, source, status, extracted_json, inputs_json, narrative, warnings_json, file_name, file_sha256, file_size, ai_model, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, row.id, kind, source, 'draft', JSON.stringify(extracted), null, narrative, JSON.stringify(warnings), cleanFileName(c.req.headers['x-file-name']), require('crypto').createHash('sha256').update(buf).digest('hex'), buf.length, aiModel, Date.now(), c.user.id]
    );
    const reverted = hadConfirmed ? await revertIfReviewed(row) : false;
    await audit(c, 'doc_uploaded', row.id, kind + ' ' + source + ' ' + buf.length + 'B' + (aiModel ? ' ' + aiModel : ''));
    const d = await db.get('SELECT * FROM application_docs WHERE id = ?', [id]);
    c.status = 201;
    return { doc: docOut(d, await userNames()), reverted };
  });

  function validateDocInputs(kind, inp) {
    inp = inp || {};
    const out = {};
    const pick = (k, label, min, max, int) => {
      const raw = inp[k];
      if (raw === null || raw === undefined || raw === '') { out[k] = null; return; }
      const v = Number(raw);
      if (!isFinite(v) || v < min || v > max || (int && !Number.isInteger(v))) throw bad(label + ': أدخل رقمًا بين ' + min + ' و' + max + (int ? ' صحيحًا' : '') + '.');
      out[k] = v;
    };
    if (kind === 'iscore') pick('iscore', 'درجة I-Score', 300, 900, true);
    else {
      pick('bkIncome', 'تطابق الدخل', 0, 10000);
      pick('bkBuffer', 'نسبة الرصيد', 0, 100000);
      pick('bkRisk', 'مؤشرات المخاطر', 0, 1000, true);
    }
    if (!Object.values(out).some((v) => v !== null)) throw bad('أدخل قيمة واحدة على الأقل لاعتمادها.');
    return out;
  }

  route('POST', '/api/applications/:id/docs/:kind/confirm', { role: WRITE }, async (c) => {
    const kind = c.params.kind;
    if (!DOC_KINDS.includes(kind)) throw new HttpError(404, 'نوع المستند غير معروف.');
    const row = await loadApp(c.params.id);
    const doc = await db.get('SELECT * FROM application_docs WHERE application_id = ? AND kind = ?', [row.id, kind]);
    if (!doc) throw new HttpError(404, 'لا يوجد مستند مرفوع لهذا النوع.');
    const inputs = validateDocInputs(kind, (c.body || {}).inputs);
    await db.run("UPDATE application_docs SET status = 'confirmed', inputs_json = ?, confirmed_at = ?, confirmed_by = ? WHERE id = ?", [JSON.stringify(inputs), Date.now(), c.user.id, doc.id]);
    const reverted = await revertIfReviewed(row);
    const ex = parseJ(doc.extracted_json, {});
    const edited = JSON.stringify(ex.proposed || {}) !== JSON.stringify(inputs);
    await audit(c, 'doc_confirmed', row.id, kind + ' ' + JSON.stringify(inputs) + (edited ? ' (عُدّلت القيم عن المقترحة)' : ''));
    const d = await db.get('SELECT * FROM application_docs WHERE id = ?', [doc.id]);
    return { doc: docOut(d, await userNames()), reverted };
  });

  route('POST', '/api/applications/:id/docs/iscore/manual', { role: WRITE }, async (c) => {
    const row = await loadApp(c.params.id);
    const inputs = validateDocInputs('iscore', (c.body || {}).inputs);
    await db.run("DELETE FROM application_docs WHERE application_id = ? AND kind = 'iscore'", [row.id]);
    const id = A.newId(), now = Date.now();
    await db.run(
      'INSERT INTO application_docs (id, application_id, kind, source, status, extracted_json, inputs_json, narrative, warnings_json, file_name, file_sha256, file_size, ai_model, created_at, created_by, confirmed_at, confirmed_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [id, row.id, 'iscore', 'manual', 'confirmed', JSON.stringify({ values: { score: inputs.iscore }, proposed: inputs }), JSON.stringify(inputs), null, JSON.stringify(['أُدخلت الدرجة يدويًا دون مستند.']), null, null, null, null, now, c.user.id, now, c.user.id]
    );
    const reverted = await revertIfReviewed(row);
    await audit(c, 'doc_manual', row.id, 'iscore ' + inputs.iscore);
    const d = await db.get('SELECT * FROM application_docs WHERE id = ?', [id]);
    c.status = 201;
    return { doc: docOut(d, await userNames()), reverted };
  });

  route('DELETE', '/api/applications/:id/docs/:kind', { role: WRITE }, async (c) => {
    const kind = c.params.kind;
    if (!DOC_KINDS.includes(kind)) throw new HttpError(404, 'نوع المستند غير معروف.');
    const row = await loadApp(c.params.id);
    const doc = await db.get('SELECT * FROM application_docs WHERE application_id = ? AND kind = ?', [row.id, kind]);
    if (!doc) throw new HttpError(404, 'لا يوجد مستند.');
    await db.run('DELETE FROM application_docs WHERE id = ?', [doc.id]);
    const reverted = doc.status === 'confirmed' ? await revertIfReviewed(row) : false;
    await audit(c, 'doc_deleted', row.id, kind);
    return { ok: true, reverted };
  });

  /* ----- المؤشرات ----- */
  route('GET', '/api/stats', { role: ANY }, async () => {
    await getConfig(); // يحدّث سجل أسماء البنود المخصصة عبر نسخ الخادم
    const rows = await db.all('SELECT ' + LITE + ' FROM applications', []);
    const s = computeStats(rows, Date.now());
    const recentRows = rows.filter((r) => r.status === 'reviewed').sort((a, b) => (b.reviewed_at || 0) - (a.reviewed_at || 0)).slice(0, 6);
    s.recent = [];
    if (recentRows.length) {
      const ids = recentRows.map((r) => r.id);
      const full = await db.all('SELECT * FROM applications WHERE id IN (' + ids.map(() => '?').join(',') + ')', ids);
      const byId = {};
      full.forEach((r) => { byId[r.id] = appFromRow(r); });
      recentRows.forEach((r) => {
        const a = byId[r.id];
        if (a) s.recent.push({ id: a.id, name: a.name, example: a.example, decision: a.result.decision, score: a.result.score, summary: E.summarize(a.result) });
      });
    }
    return { stats: s };
  });

  /* ----- المستخدمون ----- */
  route('GET', '/api/users', { role: ADMIN }, async () => {
    const users = await db.all('SELECT id, username, display_name, role, active, must_change, last_login, created_at FROM users ORDER BY created_at', []);
    const act = userActivity(await db.all('SELECT ' + LITE + ' FROM applications', []));
    return {
      users: users.map((u) => {
        const a = act[u.id] || { made: 0, rev: 0, ok: 0, mr: 0, rej: 0, lastActivity: 0 };
        return {
          id: u.id, username: u.username, displayName: u.display_name, role: u.role, active: !!u.active, mustChange: !!u.must_change,
          lastLogin: u.last_login, createdAt: u.created_at, made: a.made, reviewed: a.rev, approved: a.ok, review: a.mr, rejected: a.rej, lastActivity: a.lastActivity || null
        };
      })
    };
  });

  route('POST', '/api/users', { role: ADMIN }, async (c) => locked(async () => {
    const b = c.body || {};
    const username = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(username)) throw bad('اسم المستخدم: من 3 إلى 40 حرفًا إنجليزيًا صغيرًا أو أرقامًا أو (. _ -).');
    const displayName = String(b.displayName || '').trim();
    if (displayName.length < 2 || displayName.length > 100) throw bad('الاسم الظاهر مطلوب (من حرفين إلى 100 حرف).');
    if (!ROLES.includes(b.role)) throw bad('اختر دورًا صحيحًا.');
    if (await db.get('SELECT id FROM users WHERE username = ?', [username])) throw new HttpError(409, 'اسم المستخدم مستخدم بالفعل.');
    let temp = null, pw = String(b.password || '');
    if (pw) { const pe = A.checkPasswordPolicy(pw, username); if (pe) throw bad(pe); }
    else { pw = A.generatePassword(); temp = pw; }
    const id = A.newId();
    await db.run('INSERT INTO users (id, username, display_name, role, pw_hash, must_change, active, failed_attempts, locked_until, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [id, username, displayName, b.role, await A.hashPassword(pw), 1, 1, 0, 0, Date.now(), c.user.id]);
    await audit(c, 'user_created', id, username + ' (' + b.role + ')');
    c.status = 201;
    return { id, username, tempPassword: temp };
  }));

  route('PATCH', '/api/users/:id', { role: ADMIN }, async (c) => locked(async () => {
    const t = await db.get('SELECT * FROM users WHERE id = ?', [c.params.id]);
    if (!t) throw new HttpError(404, 'المستخدم غير موجود.');
    const b = c.body || {}, upd = {};
    if (b.displayName !== undefined) {
      const dn = String(b.displayName).trim();
      if (dn.length < 2 || dn.length > 100) throw bad('الاسم الظاهر مطلوب (من حرفين إلى 100 حرف).');
      upd.display_name = dn;
    }
    if (b.role !== undefined) { if (!ROLES.includes(b.role)) throw bad('اختر دورًا صحيحًا.'); upd.role = b.role; }
    if (b.active !== undefined) upd.active = b.active ? 1 : 0;
    const newRole = upd.role !== undefined ? upd.role : t.role;
    const newActive = upd.active !== undefined ? upd.active : t.active;
    if (t.id === c.user.id && !newActive) throw new HttpError(409, 'لا يمكنك تعطيل حسابك بنفسك.');
    if (t.role === 'admin' && t.active && (newRole !== 'admin' || !newActive)) {
      const n = await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?", [t.id]);
      if (Number(n.n) === 0) throw new HttpError(409, 'لا يمكن إزالة آخر مدير نشط في النظام.');
    }
    const keys = Object.keys(upd);
    if (keys.length) {
      await db.run('UPDATE users SET ' + keys.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?', keys.map((k) => upd[k]).concat([t.id]));
      if (upd.active === 0) await db.run('DELETE FROM sessions WHERE user_id = ?', [t.id]);
      await audit(c, 'user_updated', t.id, t.username + ': ' + keys.join(', '));
    }
    return { ok: true };
  }));

  route('POST', '/api/users/:id/reset-password', { role: ADMIN }, async (c) => locked(async () => {
    const t = await db.get('SELECT * FROM users WHERE id = ?', [c.params.id]);
    if (!t) throw new HttpError(404, 'المستخدم غير موجود.');
    let temp = null, pw = String((c.body && c.body.password) || '');
    if (pw) { const pe = A.checkPasswordPolicy(pw, t.username); if (pe) throw bad(pe); }
    else { pw = A.generatePassword(); temp = pw; }
    await db.run('UPDATE users SET pw_hash = ?, must_change = 1, failed_attempts = 0, locked_until = 0 WHERE id = ?', [await A.hashPassword(pw), t.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ?', [t.id]);
    await audit(c, 'password_reset', t.id, t.username);
    return { username: t.username, tempPassword: temp };
  }));

  route('DELETE', '/api/users/:id', { role: ADMIN }, async (c) => locked(async () => {
    const t = await db.get('SELECT * FROM users WHERE id = ?', [c.params.id]);
    if (!t) throw new HttpError(404, 'المستخدم غير موجود.');
    if (t.id === c.user.id) throw new HttpError(409, 'لا يمكنك حذف حسابك بنفسك.');
    if (t.role === 'admin' && t.active) {
      const n = await db.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?", [t.id]);
      if (Number(n.n) === 0) throw new HttpError(409, 'لا يمكن حذف آخر مدير نشط في النظام.');
    }
    await db.run('DELETE FROM sessions WHERE user_id = ?', [t.id]);
    await db.run('DELETE FROM users WHERE id = ?', [t.id]);
    await audit(c, 'user_deleted', t.id, t.username);
    return { ok: true };
  }));

  route('GET', '/api/audit', { role: ADMIN }, async () => {
    const rows = await db.all('SELECT ts, username, act, target_id, info, ip FROM audit_log WHERE ts > ? ORDER BY ts DESC', [Date.now() - 90 * 864e5]);
    return { items: rows.slice(0, 300).map((r) => ({ ts: r.ts, username: r.username, act: r.act, target: r.target_id, info: r.info, ip: r.ip })) };
  });

  /* ---------- معالجة الطلبات ---------- */
  function clientIp(req) {
    if (onVercel) {
      const v = String(req.headers['x-vercel-forwarded-for'] || '').split(',')[0].trim();
      if (v) return v;
    }
    if (trustProxy) {
      const xf = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      if (xf.length) return xf[xf.length - 1];
    }
    return req.socket.remoteAddress || '';
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  function readBody(req, max, asBuffer) {
    const limit = max || MAX_BODY;
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0;
      if (Number(req.headers['content-length']) > limit) { reject(new HttpError(413, 'حجم الملف كبير جدًا (الحد الأقصى ' + Math.floor(limit / 1048576) + ' ميغابايت).')); return; }
      req.on('data', (ch) => {
        size += ch.length;
        if (size > limit) { reject(new HttpError(413, 'حجم الملف كبير جدًا (الحد الأقصى ' + Math.floor(limit / 1048576) + ' ميغابايت).')); req.destroy(); return; }
        chunks.push(ch);
      });
      req.on('end', () => resolve(asBuffer ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  async function handleApi(req, res, url) {
    const c = { req, res, url, ip: clientIp(req), user: null, body: null, params: {}, status: 200 };
    const method = req.method;
    let matched = null, pathHit = false;
    for (const r of routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      pathHit = true;
      if (r.method !== method) continue;
      matched = r;
      r.keys.forEach((k, i) => { c.params[k] = decodeURIComponent(m[i + 1]); });
      break;
    }
    if (!matched) throw new HttpError(pathHit ? 405 : 404, pathHit ? 'الطريقة غير مسموحة.' : 'المسار غير موجود.');
    if (method !== 'GET' && req.headers['x-csrf'] !== '1') throw new HttpError(403, 'طلب مرفوض.');
    c.user = await loadSession(req);
    const o = matched.opts;
    if (o.auth !== false) {
      if (!c.user) throw new HttpError(401, 'سجّل الدخول للمتابعة.', 'auth');
      if (c.user.mustChange && !o.allowMustChange) throw new HttpError(403, 'يجب تغيير كلمة السر أولًا.', 'must_change');
      if (o.role === ADMIN && c.user.role !== 'admin') throw new HttpError(403, 'هذه العملية للمدير فقط.');
      if (o.role === WRITE && !['admin', 'analyst'].includes(c.user.role)) throw new HttpError(403, 'ليست لديك صلاحية تنفيذ هذه العملية.');
    }
    if (method !== 'GET') {
      if (o.binary) c.rawBody = await readBody(req, o.binary, true);
      else {
        const raw = await readBody(req);
        if (raw) {
          if (!String(req.headers['content-type'] || '').includes('application/json')) throw new HttpError(415, 'نوع المحتوى غير مدعوم.');
          try { c.body = JSON.parse(raw); } catch (e) { throw bad('صيغة البيانات غير صحيحة.'); }
        }
      }
    }
    const out = await matched.handler(c);
    if (out && out.raw) {
      res.writeHead(200, {
        'Content-Type': out.type, 'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="' + out.filename + '"'
      });
      res.end(out.body);
      return;
    }
    sendJson(res, c.status, out);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (forceSecure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        await handleApi(req, res, url);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'الطريقة غير مسموحة.');
      const data = staticData[url.pathname];
      if (!data) throw new HttpError(404, 'الصفحة غير موجودة.');
      const ext = path.extname(statics[url.pathname][0]);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (e) {
      if (res.headersSent) { res.end(); return; }
      if (e instanceof HttpError) {
        sendJson(res, e.status, { error: e.message, code: e.code || null });
      } else {
        console.error('خطأ غير متوقع:', e);
        sendJson(res, 500, { error: 'حدث خطأ في الخادم.' });
      }
    }
  });

  /* ---------- تهيئة أولية ---------- */
  if (!(await db.get('SELECT id FROM app_config WHERE id = 1', []))) {
    await db.run('INSERT INTO app_config (id, body, version, updated_at, updated_by) VALUES (1, ?, 1, ?, NULL)', [JSON.stringify(E.normalizeCfg(E.DEFAULT_CFG)), Date.now()]);
  }
  let bootstrap = null;
  const cnt = await db.get('SELECT COUNT(*) AS n FROM users', []);
  if (Number(cnt.n) === 0) {
    const uname = String(env.INITIAL_ADMIN_USER || 'admin').toLowerCase();
    let pw = env.INITIAL_ADMIN_PASSWORD || '';
    let generated = false;
    if (!pw || A.checkPasswordPolicy(pw, uname)) { pw = A.generatePassword(); generated = true; }
    await db.run('INSERT INTO users (id, username, display_name, role, pw_hash, must_change, active, failed_attempts, locked_until, created_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [A.newId(), uname, 'مدير النظام', 'admin', await A.hashPassword(pw), 1, 1, 0, 0, Date.now(), null]);
    bootstrap = { username: uname, password: pw, generated };
  }
  await purgeSessions();
  await getConfig(); // يملأ سجل أسماء البنود المخصصة لعرض أسباب الرفض

  return {
    server, db, bootstrap,
    async close() {
      clearInterval(purgeTimer);
      await new Promise((r) => (server.listening ? server.close(() => r()) : r()));
      if (server.closeAllConnections) server.closeAllConnections();
      await db.close();
    }
  };
}

module.exports = { createApp };

if (require.main === module) {
  loadEnvFile(path.join(__dirname, '.env'));
  createApp(process.env).then((app) => {
    const port = Number(process.env.PORT || 3000), host = process.env.HOST || '127.0.0.1';
    app.server.listen(port, host, () => {
      console.log('محرك التقييم الائتماني يعمل على http://' + host + ':' + port + '  (قاعدة البيانات: ' + app.db.kind + ')');
      if (app.bootstrap) {
        console.log('\n==== تم إنشاء حساب المدير الأول ====');
        console.log('اسم المستخدم: ' + app.bootstrap.username);
        console.log('كلمة السر:    ' + app.bootstrap.password + (app.bootstrap.generated ? '   (مؤقتة، تظهر مرة واحدة فقط)' : ''));
        console.log('سيُطلب تغيير كلمة السر عند أول دخول.\n');
      }
    });
    const stop = () => app.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((e) => {
    console.error('تعذر تشغيل الخادم:', e.message);
    process.exit(1);
  });
}
