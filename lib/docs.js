/*
 * تحليل المستندات: قراءة كشف الحساب (Excel أو CSV) وحساب مؤشراته بالشيفرة (وليس بالنموذج)،
 * وفحص تطابق الأرصدة، وتحويل نتائج المستندات إلى مدخلات المحرك.
 * يعمل في الخادم (Node) وفي المتصفح (window.Docs) بنفس الشيفرة.
 * قراءة xlsx تحتاج دالة inflateRaw تُمرَّر من الخارج: zlib في Node أو DecompressionStream في المتصفح.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Docs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var LIMITS = { maxRows: 50000, maxZipEntries: 2000, maxUnzipped: 60 * 1024 * 1024 };

  /* ---------- أدوات النص والأرقام ---------- */
  function norm(s) {
    return String(s == null ? '' : s).toLowerCase()
      .replace(/[ً-ٰٟـ]/g, '')
      .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
      .replace(/\s+/g, ' ').trim();
  }
  function arDigits(s) {
    return String(s).replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 0x0660; })
      .replace(/[۰-۹]/g, function (d) { return d.charCodeAt(0) - 0x06F0; })
      .replace(/٫/g, '.').replace(/٬/g, ',');
  }
  /* يحوّل نص مبلغ إلى رقم. يعيد null للفارغ وNaN للنص غير الرقمي */
  function parseAmount(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? v : NaN;
    var s = arDigits(v).trim();
    if (!s || s === '-' || s === '—') return null;
    var neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    if (/(^|\s)(dr|مدين)\s*$/i.test(s)) { neg = true; }
    s = s.replace(/(cr|dr|دائن|مدين)/ig, '').replace(/[^\d.,\-+]/g, '');
    if (/-$/.test(s)) { neg = true; s = s.slice(0, -1); }
    if (/^-/.test(s)) { neg = !neg ? true : neg; s = s.slice(1); }
    s = s.replace(/^\+/, '');
    // الفاصل الأخير هو العشري إذا وُجد الفاصلان معًا. فاصلة وحدها: آلاف إن تلتها 3 أرقام، وإلا عشرية
    var lastDot = s.lastIndexOf('.'), lastCom = s.lastIndexOf(',');
    if (lastDot !== -1 && lastCom !== -1) {
      if (lastCom > lastDot) s = s.replace(/\./g, '').replace(',', '.');
      else s = s.replace(/,/g, '');
    } else if (lastCom !== -1) {
      if (/^\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, '');
      else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
      else return NaN;
    }
    if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return NaN;
    var n = parseFloat(s);
    return neg ? -n : n;
  }
  var MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function validYMD(y, m, d) {
    if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    var dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCMonth() !== m - 1) return null;
    return y + '-' + pad(m) + '-' + pad(d);
  }
  /* يعيد yyyy-mm-dd أو null. النص بصيغة يوم/شهر/سنة افتراضيًا */
  function parseDate(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) return validYMD(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
    var s = arDigits(v).trim(), m;
    if ((m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/))) return validYMD(+m[1], +m[2], +m[3]);
    if ((m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/))) {
      var y = +m[3]; if (y < 100) y += 2000;
      return validYMD(y, +m[2], +m[1]);
    }
    if ((m = s.match(/^(\d{1,2})[-\s\/]([A-Za-z]{3})[a-z]*[-\s\/,]*(\d{2,4})/))) {
      var mm = MONTHS[m[2].toLowerCase()], yy = +m[3]; if (yy < 100) yy += 2000;
      if (mm) return validYMD(yy, mm, +m[1]);
    }
    return null;
  }
  function serialToDate(n) {
    if (!isFinite(n) || n < 1 || n > 80000) return null;
    var ms = Math.round((n - 25569) * 86400000);
    var d = new Date(ms);
    return validYMD(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  /* ---------- CSV ---------- */
  function parseCSV(text) {
    text = String(text).replace(/^﻿/, '');
    var first = text.split(/\r?\n/, 1)[0] || '';
    var delim = [',', ';', '\t'].map(function (d) { return [d, first.split(d).length]; })
      .sort(function (a, b) { return b[1] - a[1]; })[0][0];
    var rows = [], row = [], cur = '', q = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
      } else if (c === '"') q = true;
      else if (c === delim) { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); cur = '';
        if (row.some(function (x) { return String(x).trim() !== ''; })) rows.push(row);
        row = [];
        if (rows.length > LIMITS.maxRows + 100) throw new Error('الملف كبير جدًا.');
      } else cur += c;
    }
    row.push(cur);
    if (row.some(function (x) { return String(x).trim() !== ''; })) rows.push(row);
    return rows;
  }

  /* ---------- xlsx (زيب + XML) ---------- */
  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 16777216; }
  function utf8(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    return Buffer.from(bytes).toString('utf8');
  }
  async function unzip(bytes, inflateRaw) {
    var eocd = -1, i;
    for (i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 5 && bytes[i + 3] === 6) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('الملف ليس ملف Excel صالحًا (xlsx).');
    var count = u16(bytes, eocd + 10), off = u32(bytes, eocd + 16);
    if (count > LIMITS.maxZipEntries) throw new Error('الملف يحتوي عددًا غير معتاد من الأجزاء.');
    var entries = {}, total = 0;
    for (i = 0; i < count; i++) {
      if (u32(bytes, off) !== 0x02014b50) throw new Error('بنية الملف تالفة.');
      var method = u16(bytes, off + 10), csize = u32(bytes, off + 20), usize = u32(bytes, off + 24);
      var nl = u16(bytes, off + 28), el = u16(bytes, off + 30), cl = u16(bytes, off + 32), lo = u32(bytes, off + 42);
      var name = utf8(bytes.subarray(off + 46, off + 46 + nl));
      total += usize;
      if (total > LIMITS.maxUnzipped) throw new Error('حجم الملف بعد الفك كبير جدًا.');
      entries[name] = { method: method, csize: csize, usize: usize, lo: lo };
      off += 46 + nl + el + cl;
    }
    return {
      names: Object.keys(entries),
      async read(name) {
        var e = entries[name]; if (!e) return null;
        if (u32(bytes, e.lo) !== 0x04034b50) throw new Error('بنية الملف تالفة.');
        var start = e.lo + 30 + u16(bytes, e.lo + 26) + u16(bytes, e.lo + 28);
        var data = bytes.subarray(start, start + e.csize);
        if (e.method === 0) return utf8(data);
        if (e.method !== 8) throw new Error('طريقة ضغط غير مدعومة.');
        var out = await inflateRaw(data);
        if (out.length > e.usize + 16) throw new Error('بنية الملف تالفة.');
        return utf8(out);
      }
    };
  }
  function xmlDecode(s) {
    return s.replace(/&#x([0-9a-f]+);/ig, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(+d); })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }
  function textOf(xml) {
    var out = '', re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g, m;
    while ((m = re.exec(xml))) out += m[1];
    return xmlDecode(out);
  }
  function colIndex(ref) {
    var m = /^([A-Z]+)/.exec(ref), n = 0;
    for (var i = 0; i < m[1].length; i++) n = n * 26 + (m[1].charCodeAt(i) - 64);
    return n - 1;
  }
  function isDateFmt(id, custom) {
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
    var f = custom[id];
    if (!f) return false;
    f = f.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
    return /[dmyhs]/i.test(f) && !/^[#0,.\s%]*$/.test(f);
  }

  async function readXlsx(bytes, inflateRaw) {
    var z = await unzip(bytes, inflateRaw);
    var wb = await z.read('xl/workbook.xml');
    if (!wb) throw new Error('الملف ليس مصنف Excel صالحًا.');
    var sheetPath = 'xl/worksheets/sheet1.xml';
    var sm = /<sheet\b[^>]*?r:id="([^"]+)"/.exec(wb);
    var rels = await z.read('xl/_rels/workbook.xml.rels');
    if (sm && rels) {
      var rm = new RegExp('<Relationship\\b[^>]*?Id="' + sm[1].replace(/[^\w]/g, '') + '"[^>]*>').exec(rels);
      var tm = rm && /Target="([^"]+)"/.exec(rm[0]);
      if (tm) sheetPath = tm[1].charAt(0) === '/' ? tm[1].slice(1) : 'xl/' + tm[1].replace(/^\.\//, '');
    }
    var sheet = await z.read(sheetPath);
    if (!sheet) throw new Error('تعذّر العثور على ورقة البيانات.');
    var shared = [], ss = await z.read('xl/sharedStrings.xml');
    if (ss) {
      var sre = /<si\b[^>]*>([\s\S]*?)<\/si>/g, sx;
      while ((sx = sre.exec(ss))) shared.push(textOf(sx[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')));
    }
    var custom = {}, xfDate = [], st = await z.read('xl/styles.xml');
    if (st) {
      var nre = /<numFmt\b[^>]*?numFmtId="(\d+)"[^>]*?formatCode="([^"]*)"/g, nx;
      while ((nx = nre.exec(st))) custom[+nx[1]] = xmlDecode(nx[2]);
      var cx = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(st);
      if (cx) {
        var xre = /<xf\b[^>]*?numFmtId="(\d+)"/g, xx;
        while ((xx = xre.exec(cx[1]))) xfDate.push(isDateFmt(+xx[1], custom));
      }
    }
    var rows = [], rre = /<row\b[^>]*>([\s\S]*?)<\/row>/g, rx;
    while ((rx = rre.exec(sheet))) {
      var arr = [], cre = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, cm;
      while ((cm = cre.exec(rx[1]))) {
        var at = cm[1], body = cm[2] || '';
        var ref = /\br="([A-Z]+\d+)"/.exec(at); if (!ref) continue;
        var t = (/\bt="([^"]+)"/.exec(at) || [])[1], sidx = (/\bs="(\d+)"/.exec(at) || [])[1];
        var vm = /<v>([\s\S]*?)<\/v>/.exec(body), val = null;
        if (t === 'inlineStr') val = textOf(body);
        else if (vm) {
          var raw = xmlDecode(vm[1]);
          if (t === 's') val = shared[+raw] != null ? shared[+raw] : '';
          else if (t === 'str' || t === 'e') val = raw;
          else if (t === 'b') val = raw === '1';
          else {
            var num = parseFloat(raw);
            val = (sidx != null && xfDate[+sidx]) ? (serialToDate(num) || num) : num;
          }
        }
        arr[colIndex(ref[1])] = val;
      }
      rows.push(Array.from(arr, function (x) { return x == null ? '' : x; }));
      if (rows.length > LIMITS.maxRows + 100) throw new Error('الملف كبير جدًا.');
    }
    return rows;
  }

  /* ---------- اكتشاف الأعمدة وتحويلها إلى حركات ---------- */
  var HEAD = {
    date: ['تاريخ', 'date', 'value date', 'posting date', 'transaction date'],
    desc: ['بيان', 'وصف', 'تفاصيل', 'شرح', 'description', 'details', 'narrative', 'particulars', 'remarks', 'reference'],
    debit: ['مدين', 'سحب', 'مسحوب', 'منصرف', 'debit', 'withdrawal', 'withdrawals', 'dr'],
    credit: ['دائن', 'ايداع', 'اداع', 'وارد', 'credit', 'deposit', 'deposits', 'cr'],
    amount: ['المبلغ', 'مبلغ', 'amount'],
    balance: ['رصيد', 'الرصيد', 'balance']
  };
  function headKind(cell) {
    var n = norm(cell);
    if (!n) return null;
    var order = ['balance', 'debit', 'credit', 'date', 'amount', 'desc'];
    for (var i = 0; i < order.length; i++) {
      var list = HEAD[order[i]];
      for (var j = 0; j < list.length; j++) {
        var k = norm(list[j]);
        if (n === k || (k.length > 3 && n.indexOf(k) !== -1)) return order[i];
      }
    }
    return null;
  }
  function detectColumns(matrix) {
    for (var r = 0; r < Math.min(matrix.length, 40); r++) {
      var map = {}, hits = 0;
      for (var c = 0; c < matrix[r].length; c++) {
        var k = headKind(matrix[r][c]);
        if (k && map[k] == null) { map[k] = c; hits++; }
      }
      if (map.date != null && (map.amount != null || map.debit != null || map.credit != null) && hits >= 3) {
        return { header: r, cols: map };
      }
    }
    return null;
  }
  var RISK_WORDS = ['مرتد', 'ارتجاع', 'رفض صرف', 'شيك مرتد', 'مكشوف', 'غرامه تاخير', 'رسوم تاخر', 'returned', 'bounced', 'dishonour', 'dishonor', 'nsf', 'insufficient', 'overdraft', 'unpaid'];
  function isRiskText(s) {
    var n = norm(s);
    for (var i = 0; i < RISK_WORDS.length; i++) if (n.indexOf(norm(RISK_WORDS[i])) !== -1) return true;
    return false;
  }

  /* يحوّل مصفوفة الجدول إلى حركات موحّدة. يعيد {txns, warnings} */
  function matrixToTxns(matrix) {
    var det = detectColumns(matrix);
    if (!det) throw new Error('لم أتعرّف على أعمدة الكشف. يلزم عمود تاريخ، وأعمدة مدين/دائن أو عمود مبلغ، ويفضل عمود رصيد.');
    var c = det.cols, txns = [], skipped = 0;
    for (var r = det.header + 1; r < matrix.length; r++) {
      var row = matrix[r];
      var date = parseDate(row[c.date]);
      if (!date) { if (row.some(function (x) { return String(x).trim() !== ''; })) skipped++; continue; }
      var debit = 0, credit = 0, bad = false;
      if (c.debit != null || c.credit != null) {
        var d = c.debit != null ? parseAmount(row[c.debit]) : null, cr = c.credit != null ? parseAmount(row[c.credit]) : null;
        if ((d != null && isNaN(d)) || (cr != null && isNaN(cr))) bad = true;
        debit = Math.abs(d || 0); credit = Math.abs(cr || 0);
      } else {
        var a = parseAmount(row[c.amount]);
        if (a != null && isNaN(a)) bad = true;
        else if (a != null) { if (a < 0) debit = -a; else credit = a; }
      }
      if (bad) { skipped++; continue; }
      var bal = c.balance != null ? parseAmount(row[c.balance]) : null;
      if (bal != null && isNaN(bal)) bal = null;
      txns.push({ date: date, desc: c.desc != null ? String(row[c.desc] == null ? '' : row[c.desc]).slice(0, 200) : '', debit: debit, credit: credit, balance: bal });
    }
    var warnings = [];
    if (skipped > 0) warnings.push('تم تجاهل ' + skipped + ' صفًا لا يحتوي تاريخًا أو مبلغًا صالحًا.');
    return { txns: txns, warnings: warnings };
  }

  /* ---------- حساب مؤشرات كشف الحساب (بالشيفرة) ---------- */
  function dayNum(ymd) { var p = ymd.split('-'); return Math.floor(Date.UTC(+p[0], +p[1] - 1, +p[2]) / 86400000); }
  function r2(x) { return Math.round(x * 100) / 100; }

  function reconcile(txns) {
    var checked = 0, bad = 0, prev = null;
    for (var i = 0; i < txns.length; i++) {
      var t = txns[i];
      if (t.balance != null) {
        if (prev != null) {
          checked++;
          if (Math.abs(prev + t.credit - t.debit - t.balance) > 0.5 + Math.abs(t.balance) * 0.00001) bad++;
        }
        prev = t.balance;
      }
    }
    return { checked: checked, bad: bad };
  }

  function bankMetrics(txnsIn) {
    var warnings = [];
    var txns = txnsIn.filter(function (t) { return t && t.date; });
    if (txns.length > LIMITS.maxRows) throw new Error('عدد الحركات يتجاوز الحد المسموح.');
    if (txns.length < 5) throw new Error('عدد الحركات المقروءة قليل جدًا للتحليل (' + txns.length + ').');
    // ترتيب زمني مستقر، والتعامل مع الكشف الأحدث أولًا بتجربة الاتجاهين
    var asis = txns.slice();
    var rev = txns.slice().reverse();
    var sorted = function (a) { return a.map(function (t, i) { return [t, i]; }).sort(function (x, y) { return x[0].date < y[0].date ? -1 : x[0].date > y[0].date ? 1 : x[1] - y[1]; }).map(function (x) { return x[0]; }); };
    var cands = [sorted(asis), sorted(rev)];
    var rc = cands.map(reconcile);
    var pick = rc[1].bad < rc[0].bad ? 1 : 0;
    var list = cands[pick], rec = rc[pick];

    var from = list[0].date, to = list[list.length - 1].date;
    var days = dayNum(to) - dayNum(from) + 1;
    var months = Math.max(1, days / 30.4375);
    var totalCredit = 0, totalDebit = 0, riskRows = [], monthly = {};
    list.forEach(function (t) {
      totalCredit += t.credit; totalDebit += t.debit;
      var m = t.date.slice(0, 7);
      monthly[m] = monthly[m] || { m: m, credit: 0, debit: 0, endBal: null };
      monthly[m].credit += t.credit; monthly[m].debit += t.debit;
      if (t.balance != null) monthly[m].endBal = t.balance;
      if (isRiskText(t.desc)) riskRows.push({ date: t.date, desc: t.desc });
    });
    // رصيد يومي مرجّح بالأيام (يُحمل آخر رصيد معروف)
    var avgBalance = null, minBalance = null, negDays = 0, hasBal = list.some(function (t) { return t.balance != null; });
    if (hasBal && days <= 3700) {
      var byDay = {};
      list.forEach(function (t) { if (t.balance != null) byDay[t.date] = t.balance; });
      var cur = null, sum = 0, n = 0, d0 = dayNum(from), min = Infinity;
      // الرصيد الافتتاحي قبل أول حركة
      var f = list.filter(function (t) { return t.balance != null; })[0];
      cur = f.balance + f.debit - f.credit;
      for (var d = d0; d <= dayNum(to); d++) {
        var key = new Date(d * 86400000).toISOString().slice(0, 10);
        if (byDay[key] != null) cur = byDay[key];
        sum += cur; n++; if (cur < min) min = cur; if (cur < 0) negDays++;
      }
      avgBalance = r2(sum / n); minBalance = r2(min);
    }
    var monthKeys = Object.keys(monthly).sort();
    if (months < 3) warnings.push('فترة الكشف أقل من 3 أشهر؛ المؤشرات أقل موثوقية.');
    if (rec.checked >= 5 && rec.bad / rec.checked > 0.02) {
      warnings.push('الأرصدة لا تتطابق مع الحركات في ' + rec.bad + ' من ' + rec.checked + ' حركة. قد يكون الكشف ناقصًا أو معدّلًا أو مقروءًا بشكل خاطئ، راجعه يدويًا.');
    }
    if (!hasBal) warnings.push('الكشف بلا عمود رصيد، فلا يمكن حساب متوسط الرصيد ولا التحقق من التطابق.');
    return {
      rowCount: list.length, from: from, to: to, months: r2(months),
      totalCredit: r2(totalCredit), totalDebit: r2(totalDebit),
      avgMonthlyCredit: r2(totalCredit / months), avgMonthlyDebit: r2(totalDebit / months),
      avgBalance: avgBalance, minBalance: minBalance, negativeDays: negDays,
      riskKeywordRows: riskRows.length, riskSamples: riskRows.slice(0, 5),
      reconChecked: rec.checked, reconMismatch: rec.bad,
      monthly: monthKeys.map(function (k) { var x = monthly[k]; return { m: x.m, credit: r2(x.credit), debit: r2(x.debit), endBal: x.endBal == null ? null : r2(x.endBal) }; }),
      warnings: warnings
    };
  }

  /* مدخلات المحرك المشتقة من المؤشرات. تُعرض للمحلل ويمكنه تعديلها قبل التأكيد */
  function bankToInputs(m, declaredIncome) {
    var out = { bkIncome: null, bkBuffer: null, bkRisk: null };
    if (declaredIncome > 0) out.bkIncome = Math.round(m.avgMonthlyCredit / declaredIncome * 1000) / 10;
    if (m.avgBalance != null && m.avgMonthlyDebit > 0) out.bkBuffer = Math.round(m.avgBalance / m.avgMonthlyDebit * 1000) / 10;
    out.bkRisk = m.riskKeywordRows + (m.negativeDays > 0 ? Math.min(5, Math.ceil(m.negativeDays / 3)) : 0);
    return out;
  }

  /* تطابق الاسم تقريبًا: يعيد true إذا اشترك الاسمان في كلمتين على الأقل (أو كلمة لاسم من كلمة) */
  function nameMatches(a, b) {
    var x = norm(a).split(' ').filter(function (w) { return w.length > 1; });
    var y = norm(b).split(' ').filter(function (w) { return w.length > 1; });
    if (!x.length || !y.length) return true; // لا يمكن الحكم
    var common = x.filter(function (w) { return y.indexOf(w) !== -1; }).length;
    return common >= Math.min(2, Math.min(x.length, y.length));
  }

  /* التحقق من استخراج الذكاء الاصطناعي لتقرير I-Score. يعيد {value, errors} */
  function validateIscore(o) {
    var errors = [], v = {};
    o = o || {};
    var sc = parseAmount(o.score);
    if (sc == null || isNaN(sc) || sc < 300 || sc > 900) { v.score = null; errors.push('لم تُقرأ درجة I-Score بشكل صالح (المتوقع بين 300 و900).'); } else v.score = Math.round(sc);
    ['activeFacilities', 'late30', 'late60', 'late90', 'inquiries6m'].forEach(function (k) {
      var n = parseAmount(o[k]); v[k] = (n == null || isNaN(n) || n < 0 || n > 1000) ? null : Math.round(n);
    });
    ['totalLimits', 'totalBalances', 'monthlyInstallments'].forEach(function (k) {
      var n = parseAmount(o[k]); v[k] = (n == null || isNaN(n) || n < 0) ? null : r2(n);
    });
    v.writtenOff = o.writtenOff === true ? true : (o.writtenOff === false ? false : null);
    v.reportDate = parseDate(o.reportDate);
    v.name = typeof o.name === 'string' ? o.name.slice(0, 120) : '';
    v.summary = typeof o.summary === 'string' ? o.summary.slice(0, 1500) : '';
    return { value: v, errors: errors };
  }

  /* استخراج نص PDF عبر pdf.js (للمتصفح): يجمّع عناصر النص في أسطر حسب الإحداثي الرأسي. lib = pdfjsLib */
  async function pdfToText(lib, bytes, maxChars) {
    var task = lib.getDocument({ data: bytes, isEvalSupported: false, disableFontFace: true });
    var doc = await task.promise, out = [], total = 0, n = Math.min(doc.numPages, 40);
    for (var p = 1; p <= n; p++) {
      var page = await doc.getPage(p), tc = await page.getTextContent(), rows = [];
      tc.items.forEach(function (it) {
        if (!it.str || !it.transform) return;
        var y = Math.round(it.transform[5] / 3), x = it.transform[4], row = null;
        for (var i = 0; i < rows.length; i++) if (rows[i].y === y) { row = rows[i]; break; }
        if (!row) { row = { y: y, parts: [] }; rows.push(row); }
        row.parts.push({ x: x, s: it.str });
      });
      rows.sort(function (a, b) { return b.y - a.y; });
      var lines = rows.map(function (r) { return r.parts.sort(function (a, b) { return a.x - b.x; }).map(function (q) { return q.s; }).join(' ').replace(/\s+/g, ' ').trim(); }).filter(Boolean);
      var txt = '--- صفحة ' + p + ' ---\n' + lines.join('\n');
      total += txt.length; out.push(txt);
      if (total > (maxChars || 120000)) break;
    }
    var text = out.join('\n').slice(0, maxChars || 120000);
    return { text: text, pages: doc.numPages, hasText: text.replace(/--- صفحة \d+ ---/g, '').trim().length > 20 };
  }

  return {
    LIMITS: LIMITS, norm: norm, parseAmount: parseAmount, parseDate: parseDate, parseCSV: parseCSV,
    readXlsx: readXlsx, detectColumns: detectColumns, matrixToTxns: matrixToTxns,
    bankMetrics: bankMetrics, bankToInputs: bankToInputs, nameMatches: nameMatches, validateIscore: validateIscore,
    reconcile: reconcile, pdfToText: pdfToText
  };
});
