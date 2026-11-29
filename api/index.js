'use strict';
/* نقطة دخول Vercel (الدالة الوحيدة في المشروع). لا تضف ملف server.js أو app.js أو index.js في جذر المشروع: Vercel يكتشفها تلقائيًا كنقطة دخول بديلة وتفشل بخطأ التصدير.
    يُنشأ التطبيق مرة لكل نسخة تشغيل (instance) ثم تُمرَّر إليه كل الطلبات. */
const { createApp } = require('../main');

let appPromise = null;
function getApp() {
  if (!appPromise) {
    appPromise = createApp(process.env).catch((e) => { appPromise = null; throw e; });
  }
  return appPromise;
}

module.exports = async (req, res) => {
  try {
    const app = await getApp();
    app.server.emit('request', req, res);
  } catch (e) {
    console.error('startup failed:', e.message);
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ error: 'تعذر تشغيل الخادم.' }));
  }
};
