'use strict';
/* كلمات السر والجلسات. لا يُخزَّن أي سر بنص صريح: كلمة السر بـ scrypt، ورمز الجلسة بـ SHA-256. */
const crypto = require('crypto');

const SCRYPT = { N: 32768, r: 8, p: 3, keylen: 32, maxmem: 128 * 1024 * 1024 };

function scrypt(pw, salt, N, r, p, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(pw, salt, keylen, { N, r, p, maxmem: SCRYPT.maxmem }, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(pw).normalize('NFKC'), salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}

async function verifyPassword(pw, stored) {
  const parts = String(stored).split('$');
  if (parts[0] !== 'scrypt' || parts.length !== 6) return false;
  const salt = Buffer.from(parts[4], 'base64');
  const want = Buffer.from(parts[5], 'base64');
  try {
    const got = await scrypt(String(pw).normalize('NFKC'), salt, +parts[1], +parts[2], +parts[3], want.length);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch (e) {
    return false;
  }
}

let dummy = null;
async function dummyHash() {
  if (!dummy) dummy = await hashPassword(crypto.randomBytes(12).toString('hex'));
  return dummy;
}

const COMMON = new Set([
  'password1234', 'password123', '1234567890', '12345678910', 'qwertyuiop1', 'admin12345', 'welcome1234',
  'changeme123', 'letmein1234', 'iloveyou123', 'p@ssw0rd123', 'abc1234567'
]);

/* يعيد نص الخطأ أو سلسلة فارغة */
function checkPasswordPolicy(pw, username) {
  pw = String(pw || '');
  if (pw.length < 10) return 'كلمة السر يجب ألا تقل عن 10 أحرف.';
  if (pw.length > 128) return 'كلمة السر طويلة جدًا (الحد الأقصى 128 حرفًا).';
  if (!/[A-Za-z؀-ۿ]/.test(pw) || !/[0-9٠-٩]/.test(pw)) return 'كلمة السر يجب أن تحتوي على حروف وأرقام.';
  if (/^(.)\1+$/.test(pw)) return 'كلمة السر ضعيفة جدًا.';
  if (COMMON.has(pw.toLowerCase())) return 'كلمة السر شائعة جدًا. اختر غيرها.';
  if (username && pw.toLowerCase().indexOf(String(username).toLowerCase()) >= 0) return 'كلمة السر يجب ألا تحتوي على اسم المستخدم.';
  return '';
}

/* كلمة سر مؤقتة قوية بحروف غير ملتبسة */
function generatePassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const all = letters + digits;
  const out = [letters[crypto.randomInt(letters.length)], digits[crypto.randomInt(digits.length)]];
  while (out.length < 14) out.push(all[crypto.randomInt(all.length)]);
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

function newToken() { return crypto.randomBytes(32).toString('base64url'); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function newId() { return crypto.randomUUID(); }

module.exports = { hashPassword, verifyPassword, dummyHash, checkPasswordPolicy, generatePassword, newToken, sha256, newId };
