'use strict';
/*
 * فحص الاتصال بقاعدة البيانات: يُنشئ الجداول إن لم تكن موجودة ثم يجرّب كتابة وقراءة وحذف صف تجريبي،
 * بنص عربي وأعداد كسرية وأوقات كبيرة، ثم يطبع النتيجة. شغّله قبل أول تشغيل على SQL Server:
 *     npm run check:db
 */
const fs = require('fs');
const path = require('path');
const { open } = require('../lib/db');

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

(async () => {
  loadEnvFile(path.join(__dirname, '..', '.env'));
  const steps = [];
  const ok = (m) => { steps.push(m); console.log('  ✔ ' + m); };
  let db;
  try {
    console.log('نوع القاعدة: ' + (process.env.DB_KIND || 'sqlite'));
    db = await open(process.env);
    ok('الاتصال وإنشاء المخطط');

    const tables = ['users', 'sessions', 'app_config', 'applications', 'audit_log'];
    for (const t of tables) { await db.get('SELECT COUNT(*) AS n FROM ' + t, []); }
    ok('الجداول الخمسة موجودة: ' + tables.join(', '));

    await db.get('SELECT COUNT(*) AS n FROM ' + (db.kind === 'mssql' ? 'dbo.' : '') + 'vw_credit_applications', []);
    ok('عرض التقارير vw_credit_applications يعمل');

    const id = 'probe-' + Date.now();
    const ts = Date.now();
    const info = 'اختبار عربي ✓ 26.8';
    await db.run('INSERT INTO audit_log (id, ts, user_id, username, act, target_id, info, ip) VALUES (?,?,?,?,?,?,?,?)', [id, ts, null, 'probe', 'probe', null, info, '127.0.0.1']);
    const row = await db.get('SELECT ts, info FROM audit_log WHERE id = ?', [id]);
    if (!row) throw new Error('لم يُقرأ الصف التجريبي بعد كتابته.');
    if (Number(row.ts) !== ts) throw new Error('الوقت المخزَّن مختلف: ' + row.ts + ' بدل ' + ts);
    if (row.info !== info) throw new Error('النص العربي لم يُحفظ كما هو: ' + row.info);
    ok('كتابة وقراءة نص عربي وأوقات كبيرة دون فقد');

    const like = await db.all("SELECT id FROM audit_log WHERE info LIKE ? ESCAPE '\\'", ['%عربي%']);
    if (!like.some((r) => r.id === id)) throw new Error('البحث بـ LIKE لم يجد الصف.');
    ok('البحث بـ LIKE يعمل');

    const del = await db.run('DELETE FROM audit_log WHERE id = ?', [id]);
    if (del.changes !== 1) throw new Error('الحذف لم يؤثر على صف واحد.');
    ok('الحذف يعمل');

    console.log('\nالنتيجة: القاعدة جاهزة (' + steps.length + ' فحوص ناجحة).');
    await db.close();
  } catch (e) {
    console.error('\n✘ فشل الفحص: ' + e.message);
    if (db) { try { await db.close(); } catch (er) { /* ignore */ } }
    process.exit(1);
  }
})();
