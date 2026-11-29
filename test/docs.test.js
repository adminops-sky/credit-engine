'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const D = require('../lib/docs');

const inflate = async (b) => new Uint8Array(zlib.inflateRawSync(b));
const fx = (n) => path.join(__dirname, 'fixtures', n);

test('المستندات: تحويل المبالغ والتواريخ', () => {
  assert.equal(D.parseAmount('1,234.50'), 1234.5);
  assert.equal(D.parseAmount('(500.00)'), -500);
  assert.equal(D.parseAmount('١٢٣٤٫٥'), 1234.5);
  assert.equal(D.parseAmount('2.500,75'), 2500.75);
  assert.equal(D.parseAmount('1,5'), 1.5);
  assert.ok(isNaN(D.parseAmount('1,2,3')));
  assert.equal(D.parseAmount(''), null);
  assert.ok(isNaN(D.parseAmount('abc')));
  assert.equal(D.parseDate('05/03/2026'), '2026-03-05');
  assert.equal(D.parseDate('2026-03-05'), '2026-03-05');
  assert.equal(D.parseDate('٠٥/٠٣/٢٠٢٦'), '2026-03-05');
  assert.equal(D.parseDate('31/02/2026'), null);
});

test('المستندات: xlsx وCSV (أحدث أولًا) يعطيان المؤشرات نفسها', async () => {
  const x = await D.readXlsx(new Uint8Array(fs.readFileSync(fx('statement.xlsx'))), inflate);
  const mx = D.bankMetrics(D.matrixToTxns(x).txns);
  const c = D.parseCSV(fs.readFileSync(fx('statement_rev.csv'), 'utf8'));
  const mc = D.bankMetrics(D.matrixToTxns(c).txns);
  for (const k of ['rowCount', 'from', 'to', 'totalCredit', 'totalDebit', 'avgBalance', 'minBalance', 'riskKeywordRows', 'reconMismatch']) {
    assert.deepEqual(mx[k], mc[k], k);
  }
  assert.equal(mx.reconMismatch, 0);
  assert.equal(mx.totalCredit, 84000);
  assert.equal(mx.riskKeywordRows, 1);
  assert.equal(mx.negativeDays, 0);
  const inp = D.bankToInputs(mx, 20000);
  assert.ok(inp.bkIncome > 70 && inp.bkIncome < 73 && inp.bkRisk === 1);
});

test('المستندات: كشف معدَّل الأرصدة يُنبَّه إليه', () => {
  const c = D.parseCSV(fs.readFileSync(fx('statement_rev.csv'), 'utf8'));
  const t = D.matrixToTxns(c).txns;
  t.filter((_, i) => i % 3 === 0).forEach((x) => { x.balance += 5000; });
  const m = D.bankMetrics(t);
  assert.ok(m.reconMismatch > 0);
  assert.ok(m.warnings.some((w) => w.includes('لا تتطابق')));
});

test('المستندات: ملفات غير صالحة ترفض برسالة واضحة', async () => {
  await assert.rejects(() => D.readXlsx(new Uint8Array(Buffer.from('not a zip at all, just text')), inflate), /xlsx/);
  assert.throws(() => D.matrixToTxns([['a', 'b'], ['1', '2']]), /أعمدة/);
  assert.throws(() => D.bankMetrics([{ date: '2026-01-01', debit: 1, credit: 0, balance: null }]), /قليل/);
  // قنبلة ضغط: ملف يعلن حجمًا ضخمًا
  const z = Buffer.from(fs.readFileSync(fx('statement.xlsx')));
  const eocd = z.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  const cd = z.readUInt32LE(eocd + 16);
  z.writeUInt32LE(0x7fffffff, cd + 24);
  await assert.rejects(() => D.readXlsx(new Uint8Array(z), inflate), /كبير/);
});

test('المستندات: التحقق من استخراج I-Score ومطابقة الاسم', () => {
  const ok = D.validateIscore({ score: '712', late30: 1, totalLimits: '50,000', writtenOff: false, name: 'أحمد محمد علي', reportDate: '01/10/2026' });
  assert.equal(ok.value.score, 712); assert.equal(ok.value.late30, 1); assert.equal(ok.value.totalLimits, 50000);
  assert.equal(ok.errors.length, 0);
  assert.ok(D.validateIscore({ score: 1200 }).errors.length > 0);
  assert.ok(D.validateIscore({}).errors.length > 0);
  assert.equal(D.nameMatches('أحمد محمد علي حسن', 'احمد محمد علي'), true);
  assert.equal(D.nameMatches('أحمد محمد علي', 'سارة إبراهيم خالد'), false);
});
