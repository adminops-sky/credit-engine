'use strict';
/*
 * تهيئة القاعدة مرة واحدة (آمن للتكرار): ينشئ الجداول والإعدادات الافتراضية وحساب المدير الأول، ثم يخرج دون تشغيل الخادم.
 * شغّله من جهازك بعد ضبط .env (DB_KIND وبيانات الاتصال، وINITIAL_ADMIN_PASSWORD):
 *     npm run db:init
 * ثم اضبط SKIP_SCHEMA=true على الاستضافة. أعد تشغيله بعد كل تحديث للمشروع يغيّر مخطط القاعدة.
 */
const fs = require('fs');
const path = require('path');
const { createApp } = require('../server');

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
  const kind = String(process.env.DB_KIND || 'sqlite').toLowerCase();
  console.log('نوع القاعدة: ' + kind);
  const app = await createApp(Object.assign({}, process.env, { SKIP_SCHEMA: 'false' }));
  console.log('✔ المخطط جاهز');
  if (app.bootstrap) {
    console.log('\n==== تم إنشاء حساب المدير الأول ====');
    console.log('اسم المستخدم: ' + app.bootstrap.username);
    console.log('كلمة السر:    ' + app.bootstrap.password + (app.bootstrap.generated ? '   (مؤقتة، تظهر مرة واحدة فقط، احفظها الآن)' : ''));
    console.log('سيُطلب تغيير كلمة السر عند أول دخول.');
  } else {
    console.log('✔ حساب المدير موجود مسبقًا، لم يتغير شيء.');
  }
  await app.close();
})().catch((e) => { console.error('✘ فشلت التهيئة: ' + e.message); process.exit(1); });
