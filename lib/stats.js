'use strict';
/* حساب مؤشرات لوحة المعلومات ونشاط المستخدمين من صفوف الطلبات الخفيفة */
const E = require('./engine');

function avg(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }
function pct(a, b) { return b > 0 ? Math.round(a / b * 100) : 0; }
function fmt(n) { return Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 }); }

/* rows: id, name, status, decision, score, dti, reason_primary, amount, created_at, reviewed_at, is_example */
function computeStats(rows, nowMs) {
  const s = {
    total: rows.length, pending: 0, reviewed: 0, approved: 0, review: 0, rejected: 0,
    reasons: {}, hist: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    amtApproved: 0, amtRequested: 0, oldestPendingDays: null, examples: 0
  };
  let scoreSum = 0, sumApp = 0, sumRej = 0, oldest = null;
  const dtiApp = [], dtiRej = [];
  rows.forEach((r) => {
    s.amtRequested += Number(r.amount) || 0;
    if (r.is_example) s.examples++;
    if (r.status !== 'reviewed') {
      s.pending++;
      if (oldest === null || r.created_at < oldest) oldest = r.created_at;
      return;
    }
    s.reviewed++;
    s[r.decision]++;
    scoreSum += r.score;
    s.hist[Math.min(9, Math.floor(r.score / 10))]++;
    if (r.decision === 'approved') {
      s.amtApproved += Number(r.amount) || 0;
      if (r.dti <= 200) dtiApp.push(r.dti);
      sumApp += r.score;
    }
    if (r.decision === 'rejected') {
      const k = r.reason_primary || 'other';
      s.reasons[k] = (s.reasons[k] || 0) + 1;
      if (r.dti <= 200) dtiRej.push(r.dti);
      sumRej += r.score;
    }
  });
  s.avgScore = s.reviewed ? scoreSum / s.reviewed : 0;
  if (oldest !== null) s.oldestPendingDays = Math.max(0, Math.floor((nowMs - oldest) / 864e5));

  const ins = [];
  if (!s.reviewed) {
    ins.push({ t: 'الفحص', v: 'لم يُفحص أي طلب بعد' });
  } else {
    ins.push({ t: 'نسبة القبول', v: pct(s.approved, s.reviewed) + '% (' + s.approved + ' من ' + s.reviewed + ')' });
    const keys = Object.keys(s.reasons).sort((a, b) => s.reasons[b] - s.reasons[a]);
    if (keys.length) ins.push({ t: 'أكثر أسباب الرفض', v: E.reasonLabel(keys[0]) + ' (' + pct(s.reasons[keys[0]], s.rejected) + '%)' });
    ins.push({
      t: 'متوسط الدرجة',
      v: fmt(s.avgScore) + (s.approved && s.rejected ? ' — مقبول ' + fmt(sumApp / s.approved) + ' / مرفوض ' + fmt(sumRej / s.rejected) : '')
    });
    if (dtiApp.length && dtiRej.length) ins.push({ t: 'متوسط الالتزام إلى الدخل', v: 'مقبول ' + fmt(avg(dtiApp)) + '% / مرفوض ' + fmt(avg(dtiRej)) + '%' });
    if (s.pending) ins.push({ t: 'بانتظار الفحص', v: s.pending + ' طلب، أقدمها منذ ' + s.oldestPendingDays + ' يومًا' });
    if (s.amtRequested) ins.push({ t: 'المبالغ', v: 'مقبول ' + fmt(s.amtApproved) + ' من ' + fmt(s.amtRequested) + ' مطلوبة' });
  }
  s.insights = ins;
  return s;
}

/* rows: created_by, reviewed_by, status, decision, created_at, reviewed_at → خريطة id → نشاط */
function userActivity(rows) {
  const m = {};
  const get = (id) => m[id] || (m[id] = { made: 0, rev: 0, ok: 0, mr: 0, rej: 0, lastActivity: 0 });
  rows.forEach((r) => {
    if (r.created_by) {
      const c = get(r.created_by);
      c.made++;
      c.lastActivity = Math.max(c.lastActivity, r.created_at || 0);
    }
    if (r.status === 'reviewed' && r.reviewed_by) {
      const v = get(r.reviewed_by);
      v.rev++;
      v.lastActivity = Math.max(v.lastActivity, r.reviewed_at || 0);
      if (r.decision === 'approved') v.ok++;
      else if (r.decision === 'rejected') v.rej++;
      else v.mr++;
    }
  });
  return m;
}

module.exports = { computeStats, userActivity };
