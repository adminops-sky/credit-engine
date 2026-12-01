(function () {
'use strict';
var E = window.Engine, FACTORS = E.FACTORS, factorsOf = E.factorsOf, KNOCK = E.KNOCK, evaluate = E.evaluate, reasonLabel = E.reasonLabel, clone = E.clone;

/* ---------- أدوات ---------- */
var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
var fmt = function (n) { var x = Number(n); return isFinite(x) ? x.toLocaleString('en-US', { maximumFractionDigits: 1 }) : '—'; };
var pct = function (a, b) { return b > 0 ? Math.round(a / b * 100) : 0; };
var $ = function (s, r) { return (r || document).querySelector(s); };
var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
var dstr = function (ts) { try { return new Date(ts).toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short' }); } catch (e) { return ''; } };
var dtime = function (ts) { try { return new Date(ts).toLocaleString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };

var DEC = { pending: { l: 'لم تُفحص', c: 'muted' }, approved: { l: 'مقبول', c: 'good' }, review: { l: 'مراجعة يدوية', c: 'warn' }, rejected: { l: 'مرفوض', c: 'bad' } };
var ROLE_L = { admin: 'مدير النظام', analyst: 'محلل ائتمان', viewer: 'مشاهد' };
var ACT_L = {
  login: 'تسجيل دخول', login_failed: 'محاولة دخول فاشلة', login_blocked: 'محاولة على حساب مقفل', logout: 'تسجيل خروج',
  password_changed: 'تغيير كلمة السر', config_updated: 'تحديث الإعدادات', app_created: 'تسجيل طلب', app_reviewed: 'فحص طلب',
  app_deleted: 'حذف طلب', review_pending: 'فحص الطلبات المعلقة', reevaluate_all: 'إعادة فحص الطلبات', seed_examples: 'تحميل أمثلة',
  delete_examples: 'حذف الأمثلة', user_created: 'إضافة مستخدم', user_updated: 'تعديل مستخدم', password_reset: 'إعادة تعيين كلمة سر',
  user_deleted: 'حذف مستخدم', export_csv: 'تصدير CSV'
};
var FIELD_LABELS = { age: 'السن', edu: 'المؤهل', job: 'الوظيفة', emp: 'مدة التوظيف', income: 'الدخل الشهري', debt: 'الالتزامات الشهرية', late: 'مرات التأخر (12 شهرًا)', util: 'استخدام الائتمان', area: 'منطقة السكن', club: 'الأندية', school: 'مدارس الأبناء', coll: 'الضمانات', amount: 'المبلغ المطلوب' };

var stateOf = function (a) { return a.status === 'reviewed' && a.decision ? a.decision : 'pending'; };
var pill = function (st) { return '<span class="pill ' + DEC[st].c + '">' + DEC[st].l + '</span>'; };

var S = {
  booting: true, user: null, cfg: null, view: 'dash', stats: null, apps: null, users: null, audit: null,
  filter: 'all', q: '', draft: null, dirty: false, drawer: null, detail: null, formVals: null,
  tempPw: null, busy: false, armed: null, authMsg: '', authErr: '', ai: { enabled: false }
};
var canWrite = function () { return S.user && (S.user.role === 'admin' || S.user.role === 'analyst'); };
var canAdmin = function () { return S.user && S.user.role === 'admin'; };

/* ---------- الاتصال بالخادم ---------- */
async function api(method, path, body) {
  var opt = { method: method, headers: { 'X-CSRF': '1' }, credentials: 'same-origin' };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  var res, data = null;
  try { res = await fetch(path, opt); } catch (e) { var ne = new Error('تعذر الاتصال بالخادم. تحقق من الشبكة وأعد المحاولة.'); ne.status = 0; throw ne; }
  try { data = await res.json(); } catch (e) { /* قد لا يوجد جسم */ }
  if (!res.ok) {
    var err = new Error((data && data.error) || 'تعذر تنفيذ العملية.');
    err.status = res.status; err.code = data && data.code;
    if (res.status === 401 && path !== '/api/login' && path !== '/api/me') {
      S.user = null; S.authMsg = 'انتهت الجلسة. سجّل الدخول من جديد.'; render();
    } else if (err.code === 'must_change' && S.user) {
      S.user.mustChange = true; render();
    }
    throw err;
  }
  return data;
}

/* ---------- عناصر العرض المشتركة ---------- */
function ringSvg(score, dec) {
  var C = 2 * Math.PI * 52, cls = dec === 'approved' ? 'good' : dec === 'review' ? 'warn' : 'bad';
  var off = C - C * Math.max(0, Math.min(100, score)) / 100;
  return '<svg class="ring" viewBox="0 0 120 120" role="img" aria-label="الدرجة ' + fmt(score) + ' من 100"><circle class="trk" cx="60" cy="60" r="52" stroke-width="10"/><circle class="prg ' + cls + '" cx="60" cy="60" r="52" stroke-width="10" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + off.toFixed(1) + '" transform="rotate(-90 60 60)"/><text x="60" y="68" text-anchor="middle">' + fmt(score) + '</text></svg>';
}
function barsHtml(r) {
  return '<div class="bars">' + factorsOf(S.cfg).map(function (f) {
    var p = r.points[f.id] || 0, m = r.max[f.id] || 0;
    if (f.optional && m === 0) return '<div class="bar-row na"><div class="bar-top"><span>' + esc(f.short) + '</span><span>' + (f.custom ? 'غير محتسب (لم تُدخل قيمته)' : 'غير محتسب (لا يوجد مستند معتمد)') + '</span></div></div>';
    return '<div class="bar-row"><div class="bar-top"><span>' + esc(f.short) + '</span><span>' + fmt(p) + ' / ' + fmt(m) + '</span></div><div class="bar-track"><div class="bar-fill" style="width:' + (m > 0 ? p / m * 100 : 0) + '%"></div></div></div>';
  }).join('') + '</div>';
}
function notesHtml(r) {
  if (!r.reasons || !r.reasons.length) return '';
  return '<ul class="notes">' + r.reasons.map(function (id) { return '<li>' + esc(reasonLabel(id)) + '</li>'; }).join('') + '</ul>';
}
function optHtml(list, sel) { return list.map(function (o) { return '<option value="' + esc(o.k) + '"' + (o.k === sel ? ' selected' : '') + '>' + esc(o.l) + '</option>'; }).join(''); }
function toast(msg) { var t = $('#toast'); $('#toast-t').textContent = msg; t.hidden = false; clearTimeout(toast._t); toast._t = setTimeout(function () { t.hidden = true; }, 4200); }

/* ---------- تسجيل الدخول وتغيير كلمة السر ---------- */
function brandHtml() { return '<div class="brand"><span class="brand-mark" aria-hidden="true"></span><div><h1>محرك التقييم الائتماني</h1><div class="sub">وحدة قرارات الائتمان</div></div></div>'; }
function loginView() {
  return '<div class="auth">' + brandHtml() + '<form class="auth-card" id="login-form" autocomplete="on"><h2>تسجيل الدخول</h2><p>أدخل بيانات حسابك في النظام.</p>' +
    (S.authMsg ? '<div class="auth-err" role="alert">' + esc(S.authMsg) + '</div>' : '') +
    '<div class="field"><label for="lg-user">اسم المستخدم</label><input type="text" id="lg-user" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" dir="ltr" required></div>' +
    '<div class="field"><label for="lg-pass">كلمة السر</label><input type="password" id="lg-pass" name="password" autocomplete="current-password" dir="ltr" required></div>' +
    '<button class="btn btn-primary" type="submit">دخول</button></form></div>';
}
function changePwView(forced) {
  return '<div class="auth">' + (forced ? brandHtml() : '') + '<form class="auth-card" id="pw-form" autocomplete="off"><h2>' + (forced ? 'عيّن كلمة سر جديدة' : 'تغيير كلمة السر') + '</h2><p>' +
    (forced ? 'هذه كلمة سر مؤقتة. اختر كلمة سر خاصة بك للمتابعة.' : 'اختر كلمة سر جديدة. سيُنهى دخولك على الأجهزة الأخرى.') + ' يجب ألا تقل عن 10 أحرف وتحتوي على حروف وأرقام.</p>' +
    (S.authErr ? '<div class="auth-err" role="alert">' + esc(S.authErr) + '</div>' : '') +
    '<div class="field"><label for="pw-cur">كلمة السر الحالية</label><input type="password" id="pw-cur" autocomplete="current-password" dir="ltr" required></div>' +
    '<div class="field"><label for="pw-new">كلمة السر الجديدة</label><input type="password" id="pw-new" autocomplete="new-password" dir="ltr" required></div>' +
    '<div class="field"><label for="pw-new2">تأكيد كلمة السر الجديدة</label><input type="password" id="pw-new2" autocomplete="new-password" dir="ltr" required></div>' +
    '<button class="btn btn-primary" type="submit">حفظ كلمة السر</button>' +
    (forced ? '<button class="btn btn-quiet" type="button" data-action="logout" style="margin-top:8px">تسجيل الخروج</button>' : '') + '</form></div>';
}

/* ---------- لوحة المؤشرات ---------- */
function kpiHtml(s) {
  var it = function (l, v, sub, c) { return '<div class="kpi ' + (c || '') + '"><div class="kpi-l">' + l + '</div><div class="kpi-v">' + fmt(v) + '</div><div class="kpi-s">' + sub + '</div></div>'; };
  return '<div class="kpis">' +
    it('إجمالي الطلبات', s.total, 'كل الطلبات المسجلة') +
    it('تم فحصها', s.reviewed, pct(s.reviewed, s.total) + '% من الإجمالي') +
    it('لم تُفحص بعد', s.pending, s.pending ? 'بانتظار القرار' : 'لا يوجد معلق', s.pending ? 'is-attn' : '') +
    it('مقبولة', s.approved, pct(s.approved, s.reviewed) + '% من المفحوصة', 'is-good') +
    it('مراجعة يدوية', s.review, pct(s.review, s.reviewed) + '% من المفحوصة', 'is-warn') +
    it('مرفوضة', s.rejected, pct(s.rejected, s.reviewed) + '% من المفحوصة', 'is-bad') + '</div>';
}
function segHtml(s) {
  var parts = [['pending', 'لم تُفحص', s.pending], ['approved', 'مقبولة', s.approved], ['review', 'مراجعة يدوية', s.review], ['rejected', 'مرفوضة', s.rejected]], tot = Math.max(1, s.total);
  return '<div class="seg" role="img" aria-label="توزيع الطلبات حسب الحالة">' + parts.filter(function (p) { return p[2] > 0; }).map(function (p) { return '<i class="sg-' + p[0] + '" style="width:' + (p[2] / tot * 100) + '%"></i>'; }).join('') + '</div><ul class="legend">' + parts.map(function (p) { return '<li><span class="dot sg-' + p[0] + '"></span>' + p[1] + '<b>' + p[2] + '</b></li>'; }).join('') + '</ul>';
}
function reasonsHtml(s) {
  var keys = Object.keys(s.reasons).sort(function (a, b) { return s.reasons[b] - s.reasons[a]; });
  if (!keys.length) return '<p class="muted">لا توجد طلبات مرفوضة بعد.</p>';
  return keys.map(function (k) { var p = pct(s.reasons[k], s.rejected); return '<div class="rrow"><div class="rl">' + esc(reasonLabel(k)) + '</div><div class="rt"><i style="width:' + p + '%"></i></div><div class="rv">' + p + '%<span>' + s.reasons[k] + '</span></div></div>'; }).join('');
}
function histSvg(bins) {
  var mx = Math.max(1, Math.max.apply(null, bins)), W = 560, H = 200, pl = 10, pr = 10, pt = 22, pb = 26, iw = W - pl - pr, bw = iw / 10, ih = H - pt - pb;
  var th = S.cfg.thresholds, out = '<svg class="hist" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="توزيع الدرجات للطلبات المفحوصة">';
  out += '<line class="axis" x1="' + pl + '" x2="' + (W - pr) + '" y1="' + (H - pb) + '" y2="' + (H - pb) + '"/>';
  bins.forEach(function (b, i) {
    var h = ih * b / mx, x = pl + i * bw + 4, y = H - pb - h, mid = i * 10 + 5, z = mid >= th.approve ? 'z-good' : mid >= th.review ? 'z-warn' : 'z-bad';
    if (b > 0) { out += '<rect class="' + z + '" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + (bw - 8).toFixed(1) + '" height="' + h.toFixed(1) + '" rx="2"/><text class="cnt" x="' + (x + (bw - 8) / 2).toFixed(1) + '" y="' + (y - 4).toFixed(1) + '" text-anchor="middle">' + b + '</text>'; }
    out += '<text x="' + (pl + i * bw).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle">' + (i * 10) + '</text>';
  });
  out += '<text x="' + (W - pr) + '" y="' + (H - 8) + '" text-anchor="middle">100</text>';
  [[th.review, 'مراجعة'], [th.approve, 'قبول']].forEach(function (t) {
    var x = pl + iw * t[0] / 100;
    out += '<line class="th" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + (pt - 6) + '" y2="' + (H - pb) + '"/><text x="' + x.toFixed(1) + '" y="10" text-anchor="middle">' + t[1] + ' ' + t[0] + '</text>';
  });
  return out + '</svg>';
}
function caseHtml(a) {
  return '<button class="case" data-action="open" data-id="' + esc(a.id) + '"><div class="case-top"><span class="case-name">' + esc(a.name) + (a.example ? '<em class="tag">مثال</em>' : '') + '</span>' + pill(a.decision) + '</div><div class="case-score"><b>' + fmt(a.score) + '</b><span>من 100</span></div><p>' + esc(a.summary) + '</p></button>';
}
function emptyHtml() {
  return '<div class="empty"><h3>لا توجد طلبات بعد</h3><p>أضف أول طلب' + (canAdmin() ? '، أو حمّل حالات تجريبية لتجربة لوحة المؤشرات.' : '.') + '</p><div class="actions" style="justify-content:center">' +
    (canWrite() ? '<button class="btn btn-primary" data-action="nav" data-view="new">طلب جديد</button>' : '<span class="muted">ليست لديك صلاحية إضافة طلبات.</span>') +
    (canAdmin() ? '<button class="btn" data-action="seed">تحميل 28 حالة تجريبية</button>' : '') + '</div></div>';
}
function dashView() {
  var s = S.stats;
  var h = '<div class="head-row"><div><h2>لوحة المؤشرات</h2><p>ملخص الطلبات وقرارات الفحص وأسباب الرفض.</p></div><div class="actions">' + (s.pending && canWrite() ? '<button class="btn btn-primary" data-action="review-all">فحص الطلبات المعلقة (' + s.pending + ')</button>' : '') + '</div></div>';
  h += kpiHtml(s);
  if (!s.total) return h + emptyHtml();
  h += '<div class="grid-2"><section class="panel"><h3>حالة الطلبات</h3>' + segHtml(s) + '</section><section class="panel"><h3>أسباب الرفض</h3><p class="hint">نسبة كل سبب رئيسي من إجمالي الطلبات المرفوضة (' + s.rejected + ').</p>' + reasonsHtml(s) + '</section></div>';
  h += '<div class="grid-2"><section class="panel"><h3>توزيع الدرجات</h3><p class="hint">عدد الطلبات المفحوصة في كل فئة من 10 درجات، والخطان يمثلان حدّي المراجعة والقبول.</p>' + histSvg(s.hist) + '</section><section class="panel"><h3>نقاط هامة</h3><ul class="points">' + s.insights.map(function (i) { return '<li><span class="muted">' + esc(i.t) + '</span><b>' + esc(i.v) + '</b></li>'; }).join('') + '</ul></section></div>';
  if (s.recent.length) h += '<div class="section-title"><h3>ملخصات حالات الدراسة</h3><button data-action="nav" data-view="apps">عرض كل الطلبات</button></div><div class="cases">' + s.recent.map(caseHtml).join('') + '</div>';
  if (s.examples && canAdmin()) h += '<p class="muted" style="margin-top:24px;font-size:13px">بعض الحالات المعروضة أمثلة تجريبية (' + s.examples + '). <button class="btn btn-quiet" data-action="clear-examples" style="padding:0">حذف الأمثلة</button></p>';
  return h;
}

/* ---------- الطلبات ---------- */
function rowsHtml() {
  var q = S.q.trim(), list = (S.apps || []).filter(function (a) { return !q || (a.name || '').indexOf(q) >= 0; });
  if (!list.length) return '<tr><td colspan="7" class="muted" style="text-align:center;padding:28px">لا توجد طلبات مطابقة.</td></tr>';
  return list.map(function (a) {
    var st = stateOf(a), why = a.reasonPrimary && st !== 'approved' ? reasonLabel(a.reasonPrimary) : '—';
    return '<tr data-action="open" data-id="' + esc(a.id) + '" tabindex="0"><td>' + esc(a.name) + (a.example ? '<em class="tag">مثال</em>' : '') + '</td><td class="n">' + dstr(a.createdAt) + '</td><td class="n">' + fmt(a.amount) + '</td><td>' + pill(st) + '</td><td class="n score">' + (a.score != null ? fmt(a.score) : '—') + '</td><td>' + esc(why) + '</td><td>' + (st === 'pending' && canWrite() ? '<button class="btn btn-sm" data-action="review-one" data-id="' + esc(a.id) + '">فحص</button>' : '') + '</td></tr>';
  }).join('');
}
function listView() {
  var chips = [['all', 'الكل'], ['pending', 'لم تُفحص'], ['approved', 'مقبولة'], ['review', 'مراجعة يدوية'], ['rejected', 'مرفوضة']];
  var h = '<div class="head-row"><div><h2>الطلبات</h2><p>اضغط على أي طلب لعرض تفاصيل الفحص.</p></div><div class="actions">' + (canWrite() ? '<a class="btn" href="/api/applications.csv" download>تصدير CSV</a><button class="btn btn-primary" data-action="nav" data-view="new">طلب جديد</button>' : '') + '</div></div>';
  h += '<div class="toolbar">' + chips.map(function (c) { return '<button class="chip" data-action="filter" data-f="' + c[0] + '" aria-pressed="' + (S.filter === c[0]) + '">' + c[1] + '</button>'; }).join('') + '<input type="text" id="q" class="search" placeholder="بحث بالاسم" value="' + esc(S.q) + '" aria-label="بحث بالاسم"></div>';
  h += '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>الاسم</th><th>التاريخ</th><th>المبلغ</th><th>الحالة</th><th>الدرجة</th><th>السبب الرئيسي</th><th></th></tr></thead><tbody id="rows">' + rowsHtml() + '</tbody></table></div>';
  return h;
}

/* ---------- طلب جديد ---------- */
function defaultForm() {
  var o = S.cfg.opts, has = function (l, k) { return l.some(function (x) { return x.k === k; }) ? k : l[0].k; };
  return { name: '', age: 34, edu: has(o.edu, 'bach'), job: has(o.job, 'priv'), emp: 4, income: 15000, debt: 4500, late: 0, util: 35, area: has(o.area, 'nasr'), club: has(o.club, 'basic'), school: has(o.school, 'priv'), coll: has(o.coll, 'none'), amount: 80000, extra: {} };
}
function formView(v) {
  v = v || defaultForm(); var o = S.cfg.opts;
  var num = function (id, label, val, extra) { return '<div><label for="f-' + id + '">' + label + '</label><input type="number" id="f-' + id + '" value="' + esc(val) + '" ' + (extra || 'min="0"') + '></div>'; };
  var sel = function (id, label, list, val) { return '<div><label for="f-' + id + '">' + label + '</label><select id="f-' + id + '">' + optHtml(list, val) + '</select></div>'; };
  var h = '<div class="head-row"><div><h2>طلب جديد</h2><p>القيم المعبأة مبدئية للتجربة. عدّلها ببيانات العميل، والدرجة المتوقعة تتحدث فورًا.</p></div></div><div class="form-grid"><div>';
  h += '<div class="fgroup"><h3>البيانات الشخصية</h3><div class="fields"><div class="full"><label for="f-name">اسم العميل</label><input type="text" id="f-name" value="' + esc(v.name) + '" placeholder="الاسم الكامل" maxlength="120"></div>' + num('age', 'السن (سنة)', v.age, 'min="0" max="120"') + sel('edu', 'المؤهل الدراسي', o.edu, v.edu) + '</div></div>';
  h += '<div class="fgroup"><h3>العمل والدخل</h3><div class="fields">' + sel('job', 'طبيعة الوظيفة', o.job, v.job) + num('emp', 'مدة التوظيف أو مزاولة النشاط (سنة)', v.emp, 'min="0" step="0.5"') + num('income', 'صافي الدخل الشهري', v.income, 'min="0" step="100"') + num('debt', 'إجمالي الالتزامات الشهرية', v.debt, 'min="0" step="50"') + '<div class="derived full">نسبة الالتزام إلى الدخل: <b id="dti-out">—</b></div></div></div>';
  h += '<div class="fgroup"><h3>السجل الائتماني</h3><div class="fields">' + num('late', 'مرات التأخر في السداد خلال آخر 12 شهرًا', v.late, 'min="0" step="1"') + '<div><label for="f-util">استخدام الحدود الائتمانية الحالية</label><div class="range-line"><input type="range" id="f-util" min="0" max="100" step="1" value="' + esc(v.util) + '"><output id="util-out" for="f-util">' + esc(v.util) + '%</output></div></div></div></div>';
  h += '<div class="fgroup"><h3>الموقع والنمط الاجتماعي</h3><div class="fields">' + sel('area', 'منطقة السكن', o.area, v.area) + sel('club', 'الاشتراك في الأندية', o.club, v.club) + sel('school', 'مدارس الأبناء', o.school, v.school) + '</div></div>';
  var cu = S.cfg.custom || [];
  if (cu.length) {
    h += '<div class="fgroup"><h3>بنود إضافية</h3><p class="hint" style="margin:0 0 10px">اترك البند فارغًا إن لم تتوفر قيمته؛ يُستبعد من الحساب ويُعاد توزيع وزنه.</p><div class="fields">' + cu.map(function (c) {
      var val = v.extra && v.extra[c.id] !== undefined ? v.extra[c.id] : '';
      if (c.kind === 'opts') return '<div><label for="f-' + c.id + '">' + esc(c.short) + '</label><select id="f-' + c.id + '" data-extra="1"><option value="">غير محدد</option>' + optHtml(o[c.id] || [], val) + '</select></div>';
      return '<div><label for="f-' + c.id + '">' + esc(c.short) + (c.unit ? ' (' + esc(c.unit) + ')' : '') + '</label><input type="number" step="any" id="f-' + c.id + '" data-extra="1" value="' + esc(val) + '"></div>';
    }).join('') + '</div></div>';
  }
  h += '<div class="fgroup"><h3>الضمانات والمبلغ</h3><div class="fields">' + sel('coll', 'الضمانات', o.coll, v.coll) + num('amount', 'مبلغ التمويل المطلوب', v.amount, 'min="0" step="1000"') + '</div></div>';
  h += '<div class="actions"><button class="btn btn-primary" data-action="save-new" data-review="1">حفظ وفحص فوري</button><button class="btn" data-action="save-new" data-review="0">حفظ كطلب جديد دون فحص</button></div></div>';
  h += '<aside class="preview"><h3>الدرجة المتوقعة</h3><div id="pv"></div></aside></div>';
  return h;
}
function collectForm() {
  var n = function (id) { var x = parseFloat($('#f-' + id).value); return isFinite(x) ? x : 0; }, t = function (id) { return $('#f-' + id).value; };
  var extra = {};
  (S.cfg.custom || []).forEach(function (c) { var el = $('#f-' + c.id); if (el && el.value !== '') extra[c.id] = c.kind === 'opts' ? el.value : Number(el.value); });
  return { extra: extra, name: t('name').trim(), age: n('age'), edu: t('edu'), job: t('job'), emp: n('emp'), income: n('income'), debt: n('debt'), late: n('late'), util: n('util'), area: t('area'), club: t('club'), school: t('school'), coll: t('coll'), amount: n('amount') };
}
function updatePreview() {
  var box = $('#pv'); if (!box || !$('#f-age')) return;
  var a = collectForm(), r = evaluate(a, S.cfg);
  $('#util-out').textContent = a.util + '%';
  $('#dti-out').textContent = a.income > 0 ? fmt(r.dti) + '%' : 'غير محدد';
  box.innerHTML = '<div class="ring-box">' + ringSvg(r.score, r.decision) + '<div>' + pill(r.decision) + '<p class="muted" style="font-size:13px;margin-top:6px">الدرجة من 100. القبول من ' + S.cfg.thresholds.approve + '، والمراجعة اليدوية من ' + S.cfg.thresholds.review + '. القرار النهائي يحسبه الخادم عند الحفظ.</p></div></div>' + notesHtml(r) + barsHtml(r);
}

/* ---------- الإعدادات ---------- */
function setPath(obj, path, val) { var p = path.split('.'), o = obj; for (var i = 0; i < p.length - 1; i++) o = o[p[i]]; o[p[p.length - 1]] = val; }
function settingsView() {
  if (!S.draft) S.draft = clone(S.cfg);
  var d = S.draft, W = 0;
  FACTORS.forEach(function (f) { W += Math.max(0, +d.w[f.id] || 0); });
  var h = '<div class="head-row"><div><h2>الإعدادات</h2><p>كل معدل أو وزن أو حد تعدّله هنا يُطبَّق على الطلبات التي تُفحص بعد الحفظ.</p></div><div class="actions"><span class="dirty" id="dirty"' + (S.dirty ? '' : ' hidden') + '>تعديلات غير محفوظة</span><button class="btn btn-primary" data-action="save-cfg">حفظ الإعدادات</button><button class="btn" data-action="reset-cfg">استعادة الافتراضي</button></div></div>';
  h += '<section class="sx"><h3>حدود القرار</h3><p class="hint">الدرجة من 100: من حد القبول فأكثر تُقبل، ومن حد المراجعة إلى أقل من حد القبول تُحال لمراجعة يدوية، وما دون ذلك يُرفض.</p><div class="two"><div><label for="s-ap">حد القبول</label><input type="number" id="s-ap" min="0" max="100" data-path="thresholds.approve" value="' + esc(d.thresholds.approve) + '"></div><div><label for="s-rv">حد المراجعة اليدوية</label><input type="number" id="s-rv" min="0" max="100" data-path="thresholds.review" value="' + esc(d.thresholds.review) + '"></div></div></section>';
  h += '<section class="sx"><h3>سياسة الفحص المزدوج</h3><p class="hint">تمنع أي مستخدم من فحص طلب سجّله بنفسه، فيراجعه شخص آخر قبل القرار.</p><label class="check-line"><input type="checkbox" data-path="policy.fourEyes"' + (d.policy && d.policy.fourEyes ? ' checked' : '') + '> تفعيل الفحص المزدوج</label></section>';
  h += '<section class="sx"><h3>قواعد الرفض المباشر</h3><p class="hint">إذا انطبقت قاعدة مفعّلة يُرفض الطلب مهما بلغت درجته.</p>' + Object.keys(KNOCK).map(function (k) { var kr = d.knock[k]; return '<div class="krow"><input type="checkbox" data-path="knock.' + k + '.on" aria-label="تفعيل القاعدة"' + (kr.on ? ' checked' : '') + '><span>' + esc(KNOCK[k].label) + '</span><div class="kv"><input type="number" data-path="knock.' + k + '.v" value="' + esc(kr.v) + '" aria-label="' + esc(KNOCK[k].label) + '"></div><span class="u">' + esc(KNOCK[k].unit) + '</span></div>'; }).join('') + '</section>';
  var FS = factorsOf(d), offList = FACTORS.filter(function (f) { return d.off && d.off[f.id]; });
  h += '<section class="sx"><h3>أوزان البنود</h3><p class="hint">الوزن هو النسبة الفعلية للبند من 100، ولا يجوز أن يتجاوز مجموع البنود المفعّلة 100%. يمكنك تعطيل أي بند أساسي (يُستبعد من الحساب ويمكن إعادته)، أو إضافة بنود جديدة وحذفها. البنود المأخوذة من I-Score وكشف الحساب والبنود المضافة تُحتسب فقط عند وجود قيمتها للطلب، وإلا يُعاد توزيع وزنها على بقية البنود.</p><div class="wrow head"><span>البند</span><span>الوزن %</span><span style="text-align:end"></span></div>' +
    FS.map(function (f) {
      var act = f.custom ? '<button class="btn btn-sm btn-quiet" data-action="factor-del" data-id="' + f.id + '">' + (S.armed === 'fd' + f.id ? 'تأكيد الحذف' : 'حذف') + '</button>' : '<button class="btn btn-sm btn-quiet" data-action="factor-off" data-id="' + f.id + '">تعطيل</button>';
      return '<div class="wrow"><span>' + esc(f.short || '(بدون اسم)') + (f.custom ? '<em class="tag">مضاف</em>' : '') + '</span><input type="number" min="0" max="100" step="0.5" data-path="w.' + f.id + '" value="' + esc(d.w[f.id]) + '" aria-label="وزن ' + esc(f.short) + '"><span class="eff">' + act + '</span></div>';
    }).join('') +
    '<div class="wrow total"><span>المجموع</span><span id="wsum" class="num"></span><span class="eff" id="wstat"></span></div>';
  if (offList.length) h += '<h4 style="margin:16px 0 6px;font-size:14px;color:var(--muted);font-weight:500">بنود معطلة</h4>' + offList.map(function (f) { return '<div class="wrow"><span class="muted">' + esc(f.short) + '</span><span></span><span class="eff"><button class="btn btn-sm" data-action="factor-on" data-id="' + f.id + '">تفعيل</button></span></div>'; }).join('');
  h += '<h4 style="margin:18px 0 6px;font-size:14px;color:var(--muted);font-weight:500">إضافة بند جديد</h4><div class="fields" style="max-width:760px"><div><label for="nf-name">اسم البند</label><input type="text" id="nf-name" maxlength="60" placeholder="مثال: مدة التعامل مع البنك"></div><div><label for="nf-kind">نوع المدخل</label><select id="nf-kind"><option value="bands">رقم بشرائح (مثل عدد السنوات)</option><option value="opts">اختيار من قائمة</option></select></div><div><label for="nf-unit">الوحدة (للأرقام)</label><input type="text" id="nf-unit" maxlength="20" placeholder="سنة"></div><div><label for="nf-reason">نص سبب الرفض عند ضعفه (اختياري)</label><input type="text" id="nf-reason" maxlength="120"></div></div><div class="actions" style="margin-top:12px"><button class="btn" data-action="factor-add">إضافة البند</button></div></section>';
  h += '<section class="sx"><h3>معدلات المدخلات</h3><p class="hint">لكل مدخل معدل من 0 إلى 100 يُضرب في وزن البند. في الشرائح الرقمية تُطبَّق أول شريحة تكون القيمة فيها أقل من الحد.</p>' + FS.map(function (f) {
    var body = '';
    if (f.custom) {
      var ci = (d.custom || []).findIndex(function (c) { return c.id === f.id; });
      body += '<div class="fields" style="margin-bottom:10px"><div><label>اسم البند</label><input type="text" maxlength="60" data-path="custom.' + ci + '.short" value="' + esc(f.short) + '"></div><div><label>سبب الرفض عند ضعفه</label><input type="text" maxlength="120" data-path="custom.' + ci + '.reason" value="' + esc(f.reason) + '">' + '</div>' + (f.kind === 'bands' ? '<div><label>الوحدة</label><input type="text" maxlength="20" data-path="custom.' + ci + '.unit" value="' + esc(f.unit) + '"></div>' : '') + '</div>';
    }
    if (f.kind === 'bands') {
      body = d.bands[f.id].map(function (b, i, arr) { var last = i === arr.length - 1; return '<div class="rate-row"><div class="rr-l">' + (last ? 'غير ذلك' : 'أقل من <input type="number" step="any" data-path="bands.' + f.id + '.' + i + '.u" value="' + esc(b.u) + '" aria-label="حد الشريحة"> ' + esc(f.unit || '')) + '</div><div class="rr-r"><input type="number" min="0" max="100" data-path="bands.' + f.id + '.' + i + '.r" value="' + esc(b.r) + '" aria-label="المعدل"><span>%</span>' + (!last && arr.length > 2 ? '<button class="icon-btn" data-action="band-del" data-f="' + f.id + '" data-i="' + i + '" aria-label="حذف الشريحة">×</button>' : '') + '</div></div>'; }).join('') + '<button class="btn btn-quiet" data-action="band-add" data-f="' + f.id + '">إضافة شريحة</button>';
    } else {
      body = d.opts[f.id].map(function (o, i, arr) { return '<div class="rate-row"><div class="rr-l"><input type="text" data-path="opts.' + f.id + '.' + i + '.l" value="' + esc(o.l) + '" aria-label="اسم الخيار" maxlength="120"></div><div class="rr-r"><input type="number" min="0" max="100" data-path="opts.' + f.id + '.' + i + '.r" value="' + esc(o.r) + '" aria-label="المعدل"><span>%</span>' + (arr.length > 1 ? '<button class="icon-btn" data-action="opt-del" data-f="' + f.id + '" data-i="' + i + '" aria-label="حذف الخيار">×</button>' : '') + '</div></div>'; }).join('') + '<button class="btn btn-quiet" data-action="opt-add" data-f="' + f.id + '">إضافة خيار</button>';
    }
    return '<details class="fx" data-f="' + f.id + '"' + (S.openFx === f.id ? ' open' : '') + '><summary>' + esc(f.short || '(بدون اسم)') + '<span>' + (f.kind === 'bands' ? 'شرائح رقمية' : 'خيارات من قائمة') + '</span></summary><div class="fx-body">' + body + '</div></details>';
  }).join('') + '</section>';
  h += '<section class="sx"><h3>إعادة الفحص</h3><p class="hint">الطلبات المفحوصة تحتفظ بنتيجتها وقت الفحص. بعد تغيير الإعدادات يمكنك إعادة فحصها بالقواعد الجديدة.</p><button class="btn" data-action="reeval-all">إعادة فحص كل الطلبات المفحوصة</button><div class="note-box">العوامل غير المالية مثل منطقة السكن ومدارس الأبناء والأندية قد تعمل كبدائل غير مباشرة لخصائص محمية. راجع استخدامها مع إدارة المخاطر والالتزام قبل اعتماد الأوزان في قرارات حقيقية.</div></section>';
  if (S.cfg.updatedAt) h += '<p class="muted" style="font-size:13px">إصدار الإعدادات ' + S.cfg.v + '، آخر حفظ ' + dtime(S.cfg.updatedAt) + (S.cfg.updatedByName ? ' بواسطة ' + esc(S.cfg.updatedByName) : '') + '.</p>';
  return h;
}
function updateWeightsUi() {
  var d = S.draft, W = 0; factorsOf(d).forEach(function (f) { W += Math.max(0, +d.w[f.id] || 0); });
  W = Math.round(W * 100) / 100;
  var s1 = $('#wsum'); if (s1) s1.textContent = fmt(W) + '%';
  var st = $('#wstat');
  if (st) { st.textContent = W > 100 ? 'يتجاوز 100% بمقدار ' + fmt(Math.round((W - 100) * 100) / 100) + '%' : W === 100 ? 'مكتمل' : 'متبقٍ ' + fmt(Math.round((100 - W) * 100) / 100) + '% (تُحوَّل الدرجة إلى مقياس 100)'; st.style.color = W > 100 ? 'var(--bad)' : ''; }
  if (s1) s1.style.color = W > 100 ? 'var(--bad)' : '';
}

/* ---------- المستخدمون وسجل التدقيق ---------- */
function tempPwHtml() {
  return '<div class="temp-pw" role="alert"><h3>كلمة السر المؤقتة للمستخدم ' + esc(S.tempPw.username) + '</h3><p>تظهر هذه الكلمة مرة واحدة فقط ولا تُحفظ بنص صريح. سلّمها للمستخدم، وسيُطلب منه تغييرها عند أول دخول.</p><code>' + esc(S.tempPw.password) + '</code> <button class="btn btn-sm" data-action="copy-pw">نسخ</button> <button class="btn btn-sm btn-quiet" data-action="dismiss-pw">تم</button></div>';
}
function usersView() {
  var h = '<div class="head-row"><div><h2>المستخدمون</h2><p>حسابات النظام وأدوارها، ونشاط كل مستخدم في تسجيل الطلبات وفحصها.</p></div></div>';
  if (S.tempPw) h += tempPwHtml();
  h += '<form class="sx" id="add-user-form" autocomplete="off"><h3>إضافة مستخدم</h3><p class="hint">لا حاجة لحساب Claude. اترك كلمة السر فارغة ليولّد النظام كلمة مؤقتة قوية.</p><div class="fields" style="max-width:760px">' +
    '<div><label for="nu-user">اسم المستخدم (إنجليزي)</label><input type="text" id="nu-user" dir="ltr" autocapitalize="none" spellcheck="false" maxlength="40" required></div>' +
    '<div><label for="nu-name">الاسم الظاهر</label><input type="text" id="nu-name" maxlength="100" required></div>' +
    '<div><label for="nu-role">الدور</label><select id="nu-role"><option value="analyst">محلل ائتمان: يسجّل الطلبات ويفحصها</option><option value="viewer">مشاهد: عرض فقط</option><option value="admin">مدير النظام: كل الصلاحيات</option></select></div>' +
    '<div><label for="nu-pass">كلمة السر (اختياري)</label><input type="password" id="nu-pass" dir="ltr" autocomplete="new-password"></div></div>' +
    '<div class="actions" style="margin-top:14px"><button class="btn btn-primary" type="submit">إضافة المستخدم</button></div></form>';
  if (!S.users) return h + '<div class="empty"><h3>جارٍ التحميل</h3></div>';
  h += '<div class="tbl-wrap"><table class="tbl" style="min-width:900px"><thead><tr><th>المستخدم</th><th>الدور</th><th>الحالة</th><th>طلبات سجّلها</th><th>طلبات فحصها</th><th>مقبولة</th><th>مراجعة</th><th>مرفوضة</th><th>آخر دخول</th><th>آخر نشاط</th><th></th></tr></thead><tbody>' + S.users.map(function (u) {
    var me = u.id === S.user.id;
    return '<tr><td><div class="ucell"><span class="avatar" aria-hidden="true">' + esc((u.displayName || '?').trim().charAt(0)) + '</span><div><span class="uname">' + esc(u.displayName) + '</span>' + (me ? '<em class="tag">أنت</em>' : '') + '<small>' + esc(u.username) + '</small></div></div></td><td>' + esc(ROLE_L[u.role] || u.role) + '</td><td>' + (u.active ? '<span class="pill good">نشط</span>' : '<span class="pill muted">معطل</span>') + (u.mustChange ? '<em class="tag">كلمة سر مؤقتة</em>' : '') + '</td><td class="n sum">' + u.made + '</td><td class="n sum">' + u.reviewed + '</td><td class="n">' + u.approved + '</td><td class="n">' + u.review + '</td><td class="n">' + u.rejected + '</td><td class="n">' + (u.lastLogin ? dtime(u.lastLogin) : '—') + '</td><td class="n">' + (u.lastActivity ? dtime(u.lastActivity) : '—') + '</td><td><button class="btn btn-sm" data-action="open-user" data-id="' + esc(u.id) + '">إدارة</button></td></tr>';
  }).join('') + '</tbody></table></div>';
  return h;
}
function auditView() {
  var h = '<div class="head-row"><div><h2>سجل العمليات</h2><p>آخر العمليات المهمة في النظام خلال 90 يومًا (حتى 300 عملية).</p></div></div>';
  if (!S.audit) return h + '<div class="empty"><h3>جارٍ التحميل</h3></div>';
  if (!S.audit.length) return h + '<div class="empty"><h3>لا توجد عمليات مسجلة</h3></div>';
  return h + '<div class="tbl-wrap"><table class="tbl" style="min-width:760px"><thead><tr><th>الوقت</th><th>المستخدم</th><th>العملية</th><th>التفاصيل</th><th>العنوان</th></tr></thead><tbody>' + S.audit.map(function (r) {
    return '<tr><td class="n">' + dtime(r.ts) + '</td><td dir="ltr" style="text-align:start">' + esc(r.username || '—') + '</td><td>' + esc(ACT_L[r.act] || r.act) + '</td><td>' + esc(r.info || '') + '</td><td class="n" dir="ltr" style="text-align:start">' + esc(r.ip || '') + '</td></tr>';
  }).join('') + '</tbody></table></div>';
}

/* ---------- اللوحة الجانبية ---------- */
function appDrawerHtml(a) {
  var st = a.status === 'reviewed' ? a.result.decision : 'pending', r = a.result;
  var h = '<div class="sheet-head"><div><h2 id="dr-title">' + esc(a.name) + (a.example ? '<em class="tag">مثال</em>' : '') + '</h2><div style="margin-top:6px">' + pill(st) + '</div></div><button class="icon-btn" data-action="close" aria-label="إغلاق" style="color:var(--ink)">×</button></div>';
  if (r) h += '<div class="ring-box">' + ringSvg(r.score, r.decision) + '<div>' + notesHtml(r) + (r.reasons && r.reasons.length ? '' : '<p class="muted" style="font-size:13.5px">لا توجد ملاحظات سلبية رئيسية.</p>') + '</div></div><h4>تفصيل الدرجة حسب العامل</h4>' + barsHtml(r);
  else h += '<p class="muted">لم يُفحص هذا الطلب بعد.</p>';
  var customRows = (S.cfg.custom || []).map(function (c) {
    var v = a.extra && a.extra[c.id]; if (v === undefined) return '<div><dt>' + esc(c.short) + '</dt><dd>—</dd></div>';
    if (c.kind === 'opts') { var l = ((S.cfg.opts[c.id] || []).filter(function (x) { return x.k === v; })[0] || {}).l; v = l || v; } else v = fmt(v) + (c.unit ? ' ' + c.unit : '');
    return '<div><dt>' + esc(c.short) + '</dt><dd>' + esc(v) + '</dd></div>';
  }).join('');
  var rows = ['age', 'edu', 'job', 'emp', 'income', 'debt', 'late', 'util', 'area', 'club', 'school', 'coll', 'amount'].map(function (k) {
    var v = a[k];
    if (['edu', 'job', 'area', 'club', 'school', 'coll'].indexOf(k) >= 0) { var l = (S.cfg.opts[k] || []).filter(function (x) { return x.k === v; })[0]; v = l ? l.l : v; }
    else if (k === 'util') v = fmt(v) + '%'; else if (k === 'emp' || k === 'age') v = fmt(v) + ' سنة'; else v = fmt(v);
    return '<div><dt>' + FIELD_LABELS[k] + '</dt><dd>' + esc(v) + '</dd></div>';
  }).join('');
  if (r && r.dti <= 200) rows += '<div><dt>الالتزام إلى الدخل</dt><dd>' + fmt(r.dti) + '%</dd></div>';
  h += '<h4>بيانات الطلب</h4><dl class="dl">' + rows + customRows + '</dl>';
  h += '<h4>المستندات المساندة</h4><p class="muted" style="font-size:13px;margin-bottom:8px">تقرير I-Score وكشف الحساب مؤشرات مساعدة: لا تدخل التقييم إلا بعد أن يراجع المحلل القيم المستخرجة ويعتمدها.</p>' + docBlockHtml(a, 'iscore') + docBlockHtml(a, 'bank');
  h += '<h4>السجل</h4><dl class="dl"><div><dt>تاريخ التسجيل</dt><dd>' + dtime(a.createdAt) + '</dd></div>' + (a.reviewedAt ? '<div><dt>تاريخ الفحص</dt><dd>' + dtime(a.reviewedAt) + '</dd></div>' : '') + (a.createdByName ? '<div><dt>سُجّل بواسطة</dt><dd>' + esc(a.createdByName) + '</dd></div>' : '') + (a.reviewedByName ? '<div><dt>فُحص بواسطة</dt><dd>' + esc(a.reviewedByName) + '</dd></div>' : '') + (a.cfgVersion ? '<div><dt>إصدار الإعدادات</dt><dd>' + a.cfgVersion + '</dd></div>' : '') + '</dl>';
  h += '<div class="actions">' + (canWrite() ? '<button class="btn btn-primary" data-action="review-one" data-id="' + esc(a.id) + '">' + (r ? 'إعادة الفحص بالإعدادات الحالية' : 'فحص الآن') + '</button>' : '') + (canAdmin() ? '<button class="btn btn-danger" data-action="del-app" data-id="' + esc(a.id) + '">' + (S.armed === a.id ? 'تأكيد الحذف' : 'حذف الطلب') + '</button>' : '') + '</div>';
  return h;
}

/* ---------- المستندات المساندة (I-Score وكشف الحساب) ---------- */
var DOC_TITLES = { iscore: 'تقرير I-Score', bank: 'كشف حساب البنك' };
var SRC_LABEL = { ai_pdf: 'قراءة PDF بالذكاء الاصطناعي', excel: 'ملف Excel (حساب بالشيفرة)', csv: 'ملف CSV (حساب بالشيفرة)', manual: 'إدخال يدوي' };
function docInputsHtml(kind, doc) {
  var inp = doc.inputs || (doc.extracted && doc.extracted.proposed) || {};
  var f = function (k, label) { return '<div><label for="di-' + kind + '-' + k + '">' + label + '</label><input type="number" step="any" id="di-' + kind + '-' + k + '" data-doc-input="' + k + '" value="' + (inp[k] == null ? '' : esc(inp[k])) + '"></div>'; };
  return kind === 'iscore'
    ? f('iscore', 'درجة I-Score التي تدخل التقييم (300 إلى 900)')
    : f('bkIncome', 'متوسط التحويلات الشهرية إلى الدخل المعلن (%)') + f('bkBuffer', 'متوسط الرصيد إلى المصروفات الشهرية (%)') + f('bkRisk', 'عدد مؤشرات المخاطر');
}
function dlRows(pairs) {
  return '<dl class="dl">' + pairs.filter(function (p) { return p[1] != null && p[1] !== ''; }).map(function (p) { return '<div><dt>' + p[0] + '</dt><dd>' + esc(p[1]) + '</dd></div>'; }).join('') + '</dl>';
}
function docFactsHtml(kind, doc) {
  var x = doc.extracted || {};
  if (kind === 'iscore' && x.values) {
    var v = x.values;
    return dlRows([['الدرجة المقروءة', v.score == null ? 'غير مقروءة' : v.score], ['تاريخ التقرير', v.reportDate], ['تسهيلات قائمة', v.activeFacilities == null ? null : fmt(v.activeFacilities)],
      ['إجمالي الحدود', v.totalLimits == null ? null : fmt(v.totalLimits)], ['إجمالي الأرصدة', v.totalBalances == null ? null : fmt(v.totalBalances)], ['الأقساط الشهرية', v.monthlyInstallments == null ? null : fmt(v.monthlyInstallments)],
      ['تأخر 30 يومًا', v.late30], ['تأخر 60 يومًا', v.late60], ['تأخر 90 يومًا فأكثر', v.late90], ['استعلامات آخر 6 أشهر', v.inquiries6m],
      ['تعثر أو شطب', v.writtenOff === true ? 'نعم' : v.writtenOff === false ? 'لا' : null]]) +
      '<p class="muted" style="font-size:12.5px">الأقساط والتأخر المعروضة للاطلاع فقط؛ إن رأيت تحديث «الالتزامات الشهرية» أو «مرات التأخر» في الطلب فعدّلهما بنفسك.</p>';
  }
  if (kind === 'bank' && x.metrics) {
    var m = x.metrics;
    var h = dlRows([['الفترة', m.from + ' إلى ' + m.to + ' (' + fmt(m.months) + ' شهرًا)'], ['عدد الحركات', fmt(m.rowCount)], ['متوسط الوارد شهريًا', fmt(m.avgMonthlyCredit)], ['متوسط الصادر شهريًا', fmt(m.avgMonthlyDebit)],
      ['متوسط الرصيد', m.avgBalance == null ? null : fmt(m.avgBalance)], ['أدنى رصيد', m.minBalance == null ? null : fmt(m.minBalance)], ['أيام برصيد سالب', m.avgBalance == null ? null : fmt(m.negativeDays)],
      ['حركات بكلمات مخاطر', fmt(m.riskKeywordRows)], ['تطابق الأرصدة', m.reconChecked ? ((m.reconChecked - m.reconMismatch) + ' من ' + m.reconChecked + ' مطابقة') : null]]);
    if (m.riskSamples && m.riskSamples.length) h += '<ul class="notes">' + m.riskSamples.map(function (r) { return '<li>' + esc(r.date) + ' — ' + esc(r.desc) + '</li>'; }).join('') + '</ul>';
    if (m.monthly && m.monthly.length) h += '<div class="tbl-wrap"><table class="tbl" style="min-width:420px"><thead><tr><th>الشهر</th><th>وارد</th><th>صادر</th><th>رصيد آخر الشهر</th></tr></thead><tbody>' + m.monthly.slice(-12).map(function (r) { return '<tr><td>' + esc(r.m) + '</td><td class="num">' + fmt(r.credit) + '</td><td class="num">' + fmt(r.debit) + '</td><td class="num">' + (r.endBal == null ? '—' : fmt(r.endBal)) + '</td></tr>'; }).join('') + '</tbody></table></div>';
    return h;
  }
  return '';
}
function docBlockHtml(a, kind) {
  var doc = (a.docs || []).filter(function (d) { return d.kind === kind; })[0];
  var h = '<div class="docbox"><h5>' + DOC_TITLES[kind] + (doc ? ' <span class="pill ' + (doc.status === 'confirmed' ? 'good' : 'warn') + '">' + (doc.status === 'confirmed' ? 'معتمد' : 'مسودة بانتظار الاعتماد') + '</span>' : ' <span class="pill muted">غير مرفوع</span>') + '</h5>';
  if (doc) {
    h += '<p class="muted" style="font-size:13px">' + esc(SRC_LABEL[doc.source] || doc.source) + (doc.fileName ? ' · ' + esc(doc.fileName) : '') + ' · ' + dtime(doc.createdAt) + (doc.createdByName ? ' · ' + esc(doc.createdByName) : '') + '</p>';
    if (doc.warnings && doc.warnings.length) h += '<ul class="warns">' + doc.warnings.map(function (w) { return '<li>' + esc(w) + '</li>'; }).join('') + '</ul>';
    h += docFactsHtml(kind, doc);
    if (doc.narrative) h += '<div class="narr"><b>ملخص آلي (معلومة مساعدة فقط، لا يقرر شيئًا)</b><p>' + esc(doc.narrative) + '</p></div>';
    if (canWrite()) {
      h += '<div class="fields" style="margin-top:10px">' + docInputsHtml(kind, doc) + '</div><p class="muted" style="font-size:12.5px;margin-top:6px">راجع القيم وعدّلها إن لزم. لا تدخل التقييم إلا بعد اعتمادها.</p>' +
        '<div class="actions"><button class="btn btn-primary" data-action="doc-confirm" data-kind="' + kind + '" data-id="' + esc(a.id) + '">' + (doc.status === 'confirmed' ? 'تحديث القيم المعتمدة' : 'اعتماد القيم') + '</button><button class="btn" data-action="doc-delete" data-kind="' + kind + '" data-id="' + esc(a.id) + '">حذف المستند</button></div>';
    } else if (doc.inputs) h += dlRows(Object.keys(doc.inputs).map(function (k) { return [k, doc.inputs[k]]; }));
    if (doc.confirmedByName) h += '<p class="muted" style="font-size:12.5px;margin-top:6px">اعتمدها ' + esc(doc.confirmedByName) + ' · ' + dtime(doc.confirmedAt) + '</p>';
  }
  if (canWrite()) {
    var pdfOk = S.ai && S.ai.enabled, accept = kind === 'iscore' ? '.pdf,application/pdf' : '.xlsx,.csv,.pdf';
    h += '<details class="up"' + (doc ? '' : ' open') + '><summary>' + (doc ? 'استبدال المستند' : 'رفع المستند') + '</summary>';
    if (kind === 'iscore' && !pdfOk) h += '<p class="muted" style="font-size:13px">قراءة PDF تحتاج تفعيل الذكاء الاصطناعي على الخادم. يمكنك إدخال الدرجة يدويًا أدناه.</p>';
    else {
      h += '<input type="file" id="doc-file-' + kind + '" accept="' + accept + '" aria-label="اختر الملف">' +
        (kind === 'bank' && !pdfOk ? '<p class="muted" style="font-size:12.5px">كشوف PDF تحتاج تفعيل الذكاء الاصطناعي؛ Excel وCSV متاحان.</p>' : '') +
        '<label class="check-line" style="margin-top:8px"><input type="checkbox" id="doc-consent-' + kind + '"> أؤكد وجود موافقة العميل على معالجة هذا المستند، وأن ملفات PDF تُرسل إلى خدمة الذكاء الاصطناعي لقراءتها.</label>' +
        '<div class="actions"><button class="btn btn-primary" data-action="doc-upload" data-kind="' + kind + '" data-id="' + esc(a.id) + '">رفع وتحليل</button></div>';
    }
    if (kind === 'iscore') h += '<div class="fields" style="margin-top:10px"><div><label for="doc-manual-iscore">إدخال الدرجة يدويًا (300 إلى 900)</label><input type="number" id="doc-manual-iscore" min="300" max="900"></div></div><div class="actions"><button class="btn" data-action="doc-manual" data-id="' + esc(a.id) + '">اعتماد الدرجة المُدخلة</button></div>';
    h += '</details>';
  }
  return h + '</div>';
}
async function uploadDoc(id, kind, file) {
  var maxMb = (S.ai && S.ai.maxDocMb) || 12;
  if (file.size > maxMb * 1048576) throw new Error('حجم الملف أكبر من ' + maxMb + ' ميغابايت.');
  var res, data = null;
  try {
    res = await fetch('/api/applications/' + encodeURIComponent(id) + '/docs/' + kind, { method: 'POST', credentials: 'same-origin',
      headers: { 'X-CSRF': '1', 'X-Consent': '1', 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) }, body: file });
  } catch (e) { throw new Error('تعذر الاتصال بالخادم.'); }
  try { data = await res.json(); } catch (e) { /* لا جسم */ }
  if (!res.ok) { if (res.status === 401) { S.user = null; S.authMsg = 'انتهت الجلسة. سجّل الدخول من جديد.'; render(); } throw new Error((data && data.error) || 'تعذر رفع الملف.'); }
  return data;
}
async function afterDocChange(id, reverted, msg) {
  S.detail = (await api('GET', '/api/applications/' + encodeURIComponent(id))).application; renderDrawer();
  toast(msg + (reverted ? ' — أُعيد الطلب إلى قائمة الانتظار ليُفحص بالبيانات الجديدة.' : ''));
  await loadView(); renderChrome(); renderView();
}
function userDrawerHtml(u) {
  var me = u.id === S.user.id;
  return '<div class="sheet-head"><div><h2 id="dr-title">' + esc(u.displayName) + (me ? '<em class="tag">أنت</em>' : '') + '</h2><div class="muted" dir="ltr" style="text-align:start;margin-top:4px">' + esc(u.username) + '</div></div><button class="icon-btn" data-action="close" aria-label="إغلاق" style="color:var(--ink)">×</button></div>' +
    '<div class="field"><label for="u-name">الاسم الظاهر</label><input type="text" id="u-name" value="' + esc(u.displayName) + '" maxlength="100"></div>' +
    '<div class="field"><label for="u-role">الدور</label><select id="u-role"><option value="analyst"' + (u.role === 'analyst' ? ' selected' : '') + '>محلل ائتمان</option><option value="viewer"' + (u.role === 'viewer' ? ' selected' : '') + '>مشاهد</option><option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>مدير النظام</option></select></div>' +
    '<label class="check-line" style="margin-bottom:14px"><input type="checkbox" id="u-active"' + (u.active ? ' checked' : '') + (me ? ' disabled' : '') + '> الحساب نشط ويمكنه الدخول</label>' +
    '<div class="actions"><button class="btn btn-primary" data-action="save-user" data-id="' + esc(u.id) + '">حفظ التعديلات</button></div>' +
    '<h4>إعادة تعيين كلمة السر</h4><div class="field"><label for="u-pw">كلمة سر جديدة (اتركها فارغة لتوليد كلمة مؤقتة)</label><input type="password" id="u-pw" dir="ltr" autocomplete="new-password"></div>' +
    '<div class="actions" style="margin-top:0"><button class="btn" data-action="reset-pw" data-id="' + esc(u.id) + '">إعادة تعيين كلمة السر</button></div>' +
    '<p class="muted" style="font-size:13px;margin-top:8px">سيُنهى دخول المستخدم الحالي، وسيُطلب منه تغيير كلمة السر عند الدخول التالي.</p>' +
    (me ? '' : '<h4>حذف الحساب</h4><p class="muted" style="font-size:13px;margin-bottom:8px">تبقى الطلبات التي سجّلها أو فحصها محفوظة، وتظهر باسم «مستخدم محذوف». إن أردت منعه فقط من الدخول فعطّل الحساب بدل حذفه.</p><div class="actions" style="margin-top:0"><button class="btn btn-danger" data-action="del-user" data-id="' + esc(u.id) + '">' + (S.armed === u.id ? 'تأكيد الحذف' : 'حذف المستخدم') + '</button></div>');
}
function renderDrawer() {
  var d = S.drawer; if (!d) return;
  var html = '';
  if (d.type === 'app') { if (!S.detail) return; html = appDrawerHtml(S.detail); }
  else if (d.type === 'user') { var u = (S.users || []).filter(function (x) { return x.id === d.id; })[0]; if (!u) { closeDrawer(); return; } html = userDrawerHtml(u); }
  else if (d.type === 'pw') html = '<div class="sheet-head"><h2 id="dr-title">تغيير كلمة السر</h2><button class="icon-btn" data-action="close" aria-label="إغلاق" style="color:var(--ink)">×</button></div>' + changePwView(false);
  $('#sheet').innerHTML = html;
}
async function openApp(id) {
  S.armed = null; S.drawer = { type: 'app', id: id }; S.detail = null;
  $('#drawer').hidden = false; $('#sheet').innerHTML = '<p class="muted">جارٍ التحميل…</p>';
  try { S.detail = (await api('GET', '/api/applications/' + encodeURIComponent(id))).application; renderDrawer(); var b = $('#sheet .icon-btn'); if (b) b.focus(); }
  catch (e) { closeDrawer(); toast(e.message); }
}
function openUserDrawer(id) { S.armed = null; S.drawer = { type: 'user', id: id }; $('#drawer').hidden = false; renderDrawer(); var b = $('#sheet .icon-btn'); if (b) b.focus(); }
function closeDrawer() { S.drawer = null; S.detail = null; S.armed = null; S.authErr = ''; $('#drawer').hidden = true; }

/* ---------- الإطار والتنقل ---------- */
function tabsFor() {
  var t = [['dash', 'لوحة المؤشرات'], ['apps', 'الطلبات']];
  if (canWrite()) t.push(['new', 'طلب جديد']);
  if (canAdmin()) t.push(['users', 'المستخدمون'], ['settings', 'الإعدادات'], ['audit', 'سجل العمليات']);
  return t;
}
function renderChrome() {
  var u = S.user, name = u.displayName || u.username;
  $('#who').innerHTML = '<div class="avatar" aria-hidden="true">' + esc(name.trim().charAt(0)) + '</div><div><div class="who-name">' + esc(name) + '</div><div class="who-role">' + esc(ROLE_L[u.role] || u.role) + '</div></div><div class="who-btns"><button class="btn btn-sm" data-action="open-pw">كلمة السر</button><button class="btn btn-sm" data-action="logout">خروج</button></div>';
  var pend = S.stats ? S.stats.pending : 0;
  $('#tabs').innerHTML = tabsFor().map(function (t) { return '<button class="tab" role="tab" data-action="nav" data-view="' + t[0] + '" aria-selected="' + (S.view === t[0]) + '">' + t[1] + (t[0] === 'apps' && pend ? '<span class="badge">' + pend + '</span>' : '') + '</button>'; }).join('');
  $('#banner').hidden = true;
}
function renderView() {
  var v = $('#view');
  if (S.view === 'dash') v.innerHTML = S.stats ? dashView() : '<div class="empty"><h3>جارٍ التحميل</h3></div>';
  else if (S.view === 'apps') v.innerHTML = listView();
  else if (S.view === 'new') { v.innerHTML = formView(S.formVals); updatePreview(); }
  else if (S.view === 'users') v.innerHTML = usersView();
  else if (S.view === 'audit') v.innerHTML = auditView();
  else if (S.view === 'settings') {
    var open = $$('.fx[open]').map(function (x) { return x.dataset.f; });
    v.innerHTML = settingsView();
    updateWeightsUi();
    open.forEach(function (id) { var e = $('.fx[data-f="' + id + '"]'); if (e) e.open = true; });
  }
}
function render() {
  var top = $('#top'), view = $('#view');
  if (S.booting) { top.hidden = true; return; }
  if (!S.user) { top.hidden = true; $('#banner').hidden = true; closeDrawerSilent(); view.innerHTML = loginView(); return; }
  if (S.user.mustChange) { top.hidden = true; $('#banner').hidden = true; closeDrawerSilent(); view.innerHTML = changePwView(true); return; }
  top.hidden = false; renderChrome(); renderView();
}
function closeDrawerSilent() { S.drawer = null; S.detail = null; $('#drawer').hidden = true; }

async function loadView() {
  var v = S.view, jobs = [api('GET', '/api/stats').then(function (r) { S.stats = r.stats; })];
  if (v === 'apps') jobs.push(loadApps());
  else if (v === 'users') jobs.push(api('GET', '/api/users').then(function (r) { S.users = r.users; }));
  else if (v === 'audit') jobs.push(api('GET', '/api/audit').then(function (r) { S.audit = r.items; }));
  await Promise.all(jobs);
}
async function loadApps() {
  var r = await api('GET', '/api/applications' + (S.filter !== 'all' ? '?status=' + encodeURIComponent(S.filter) : ''));
  S.apps = r.items;
}
async function reload() {
  try { await loadView(); } catch (e) { if (S.user) toast(e.message); return; }
  render();
}
async function nav(view) {
  if (S.view === 'new' && $('#f-age')) S.formVals = collectForm();
  S.view = view; S.q = '';
  if (view === 'settings' && !S.dirty) S.draft = null;
  closeDrawerSilent(); render(); window.scrollTo(0, 0);
  try { await loadView(); if (S.view === view) render(); } catch (e) { if (S.user) toast(e.message); }
}
async function afterLogin() {
  S.cfg = (await api('GET', '/api/config')).config; E.normalizeCfg(S.cfg);
  try { S.ai = await api('GET', '/api/ai/status'); } catch (e) { S.ai = { enabled: false }; }
  S.view = 'dash'; S.stats = null;
  render();
  await loadView(); render();
}

/* ---------- الأحداث ---------- */
async function guard(fn) {
  if (S.busy) return; S.busy = true;
  try { await fn(); } catch (e) { toast(e.message || 'تعذر تنفيذ العملية.'); } finally { S.busy = false; }
}
async function onClick(e) {
  var t = e.target.closest('[data-action]'); if (!t) return;
  var act = t.dataset.action, id = t.dataset.id;
  if (act === 'nav') { await nav(t.dataset.view); }
  else if (act === 'filter') { S.filter = t.dataset.f; await guard(async function () { await loadApps(); renderView(); }); }
  else if (act === 'open') { await openApp(id); }
  else if (act === 'open-user') { openUserDrawer(id); }
  else if (act === 'open-pw') { S.drawer = { type: 'pw' }; S.authErr = ''; $('#drawer').hidden = false; renderDrawer(); var i = $('#pw-cur'); if (i) i.focus(); }
  else if (act === 'close') { closeDrawer(); }
  else if (act === 'logout') { try { await api('POST', '/api/logout', {}); } catch (er) { /* تجاهل */ } S.user = null; S.stats = null; S.cfg = null; S.authMsg = ''; S.tempPw = null; render(); }
  else if (act === 'doc-upload') {
    var dk = t.dataset.kind, fi = $('#doc-file-' + dk), ck = $('#doc-consent-' + dk);
    if (!fi || !fi.files.length) { toast('اختر ملفًا أولًا.'); return; }
    if (!ck || !ck.checked) { toast('أكّد موافقة العميل على معالجة المستند أولًا.'); return; }
    await guard(async function () {
      t.disabled = true; t.textContent = 'جارٍ التحليل… قد يستغرق دقيقة';
      try { var r = await uploadDoc(id, dk, fi.files[0]); await afterDocChange(id, r.reverted, 'تمت قراءة المستند. راجع القيم ثم اعتمدها'); }
      finally { t.disabled = false; }
    });
  }
  else if (act === 'doc-confirm') {
    var ck2 = t.dataset.kind, inputs = {};
    $$('#sheet [data-doc-input]').forEach(function (i) { if ($('#di-' + ck2 + '-' + i.dataset.docInput) === i) inputs[i.dataset.docInput] = i.value === '' ? null : Number(i.value); });
    await guard(async function () { var r = await api('POST', '/api/applications/' + encodeURIComponent(id) + '/docs/' + ck2 + '/confirm', { inputs: inputs }); await afterDocChange(id, r.reverted, 'تم اعتماد القيم'); });
  }
  else if (act === 'doc-manual') {
    var mv = $('#doc-manual-iscore'); var val = mv && mv.value !== '' ? Number(mv.value) : null;
    await guard(async function () { var r = await api('POST', '/api/applications/' + encodeURIComponent(id) + '/docs/iscore/manual', { inputs: { iscore: val } }); await afterDocChange(id, r.reverted, 'تم اعتماد الدرجة'); });
  }
  else if (act === 'doc-delete') {
    var dd = t.dataset.kind;
    if (S.armed !== id + dd) { S.armed = id + dd; t.textContent = 'تأكيد الحذف'; return; }
    S.armed = null;
    await guard(async function () { var r = await api('DELETE', '/api/applications/' + encodeURIComponent(id) + '/docs/' + dd); await afterDocChange(id, r.reverted, 'تم حذف المستند'); });
  }
  else if (act === 'review-one') {
    await guard(async function () {
      var r = await api('POST', '/api/applications/' + encodeURIComponent(id) + '/review', {});
      toast('تم الفحص: ' + DEC[r.application.result.decision].l);
      if (S.drawer && S.drawer.type === 'app') { S.detail = (await api('GET', '/api/applications/' + encodeURIComponent(id))).application; renderDrawer(); }
      await loadView(); renderChrome(); renderView();
    });
  }
  else if (act === 'review-all') { await guard(async function () { var r = await api('POST', '/api/applications/review-pending', {}); toast('تم فحص ' + r.reviewed + ' طلب' + (r.skipped ? ' وتخطي ' + r.skipped + ' بسبب الفحص المزدوج' : '')); await reload(); }); }
  else if (act === 'seed') { await guard(async function () { await api('POST', '/api/applications/seed', {}); toast('تم تحميل الحالات التجريبية'); await reload(); }); }
  else if (act === 'clear-examples') { await guard(async function () { await api('DELETE', '/api/applications/examples'); toast('تم حذف الأمثلة'); await reload(); }); }
  else if (act === 'del-app') {
    if (S.armed !== id) { S.armed = id; renderDrawer(); return; }
    await guard(async function () { await api('DELETE', '/api/applications/' + encodeURIComponent(id)); closeDrawer(); toast('تم حذف الطلب'); await reload(); });
  }
  else if (act === 'save-new') {
    await guard(async function () {
      var f = collectForm(); if (!f.name) { toast('اكتب اسم العميل أولًا.'); $('#f-name').focus(); return; }
      f.review = t.dataset.review === '1';
      var r = await api('POST', '/api/applications', f);
      S.formVals = null; S.view = 'apps'; S.filter = 'all'; S.q = '';
      await loadView(); render();
      toast(r.warning || (f.review ? 'تم الحفظ والفحص' : 'تم حفظ الطلب'));
      await openApp(r.application.id);
    });
  }
  else if (act === 'opt-add') { S.openFx = t.dataset.f; S.draft.opts[t.dataset.f].push({ k: 'o' + Date.now().toString(36), l: 'خيار جديد', r: 50 }); S.dirty = true; renderView(); }
  else if (act === 'opt-del') { S.openFx = t.dataset.f; S.draft.opts[t.dataset.f].splice(+t.dataset.i, 1); S.dirty = true; renderView(); }
  else if (act === 'band-add') {
    S.openFx = t.dataset.f; var bl = S.draft.bands[t.dataset.f], prevU = bl.length > 1 ? Number(bl[bl.length - 2].u) : 0;
    bl.splice(bl.length - 1, 0, { u: (isFinite(prevU) ? prevU : 0) + 10, r: 50 }); S.dirty = true; renderView();
  }
  else if (act === 'band-del') { S.openFx = t.dataset.f; S.draft.bands[t.dataset.f].splice(+t.dataset.i, 1); S.dirty = true; renderView(); }
  else if (act === 'factor-off') { S.draft.off = S.draft.off || {}; S.draft.off[id] = true; S.dirty = true; renderView(); toast('تم تعطيل البند. اضغط حفظ لتطبيق ذلك.'); }
  else if (act === 'factor-on') { if (S.draft.off) delete S.draft.off[id]; S.dirty = true; renderView(); }
  else if (act === 'factor-del') {
    if (S.armed !== 'fd' + id) { S.armed = 'fd' + id; renderView(); return; }
    S.armed = null;
    S.draft.custom = (S.draft.custom || []).filter(function (c) { return c.id !== id; });
    delete S.draft.w[id]; delete S.draft.bands[id]; delete S.draft.opts[id];
    S.dirty = true; renderView(); toast('تم حذف البند. اضغط حفظ لتطبيق ذلك.');
  }
  else if (act === 'factor-add') {
    var nm = ($('#nf-name').value || '').trim(), kind = $('#nf-kind').value;
    if (!nm) { toast('اكتب اسم البند أولًا.'); $('#nf-name').focus(); return; }
    if ((S.draft.custom || []).length >= 20) { toast('وصلت للحد الأقصى من البنود المضافة (20).'); return; }
    var nid = 'x_' + Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, 'k');
    while (nid.length < 5) nid += 'k';
    S.draft.custom = (S.draft.custom || []).concat([{ id: nid, short: nm, reason: ($('#nf-reason').value || '').trim() || ('ضعف ' + nm), kind: kind, unit: kind === 'bands' ? ($('#nf-unit').value || '').trim() : '' }]);
    S.draft.w[nid] = 0;
    if (kind === 'bands') S.draft.bands[nid] = [{ u: 10, r: 100 }, { u: null, r: 50 }];
    else S.draft.opts[nid] = [{ k: 'o1', l: 'خيار 1', r: 100 }, { k: 'o2', l: 'خيار 2', r: 50 }];
    S.openFx = nid; S.dirty = true; renderView(); toast('أُضيف البند بوزن 0%. حدّد وزنه ومعدلاته ثم احفظ.');
  }
  else if (act === 'reset-cfg') { var keep = { v: S.cfg.v }; S.draft = Object.assign(clone(E.DEFAULT_CFG), keep); S.dirty = true; renderView(); toast('تمت استعادة القيم الافتراضية. اضغط حفظ لتطبيقها.'); }
  else if (act === 'save-cfg') {
    await guard(async function () {
      var err = E.validateCfg(E.normalizeCfg(S.draft, true)); if (err) { toast(err); return; }
      var r = await api('PUT', '/api/config', { cfg: S.draft, baseVersion: S.cfg.v });
      S.cfg = r.config; E.normalizeCfg(S.cfg); S.dirty = false; S.draft = null; toast('تم حفظ الإعدادات'); renderView();
    });
  }
  else if (act === 'reeval-all') {
    await guard(async function () {
      if (S.dirty) { toast('احفظ الإعدادات أولًا ثم أعد الفحص.'); return; }
      var r = await api('POST', '/api/applications/reeval', {}); toast('تمت إعادة فحص ' + r.reviewed + ' طلب'); await loadView(); renderChrome();
    });
  }
  else if (act === 'save-user') {
    await guard(async function () {
      var body = { displayName: $('#u-name').value, role: $('#u-role').value, active: $('#u-active').checked };
      await api('PATCH', '/api/users/' + encodeURIComponent(id), body); toast('تم حفظ التعديلات'); S.users = (await api('GET', '/api/users')).users; renderDrawer(); renderView();
    });
  }
  else if (act === 'reset-pw') {
    await guard(async function () {
      var pw = $('#u-pw').value;
      var r = await api('POST', '/api/users/' + encodeURIComponent(id) + '/reset-password', pw ? { password: pw } : {});
      closeDrawer();
      S.tempPw = r.tempPassword ? { username: r.username, password: r.tempPassword } : null;
      toast(r.tempPassword ? 'تمت إعادة التعيين. انسخ كلمة السر المؤقتة.' : 'تم تعيين كلمة السر. سيُطلب من المستخدم تغييرها عند الدخول.');
      S.users = (await api('GET', '/api/users')).users; renderView();
    });
  }
  else if (act === 'del-user') {
    if (S.armed !== id) { S.armed = id; renderDrawer(); return; }
    await guard(async function () { await api('DELETE', '/api/users/' + encodeURIComponent(id)); closeDrawer(); toast('تم حذف المستخدم'); S.users = (await api('GET', '/api/users')).users; renderView(); });
  }
  else if (act === 'copy-pw') {
    var txt = S.tempPw ? S.tempPw.password : '';
    try { await navigator.clipboard.writeText(txt); toast('تم النسخ'); }
    catch (er) { var c = $('.temp-pw code'); if (c) { var rg = document.createRange(); rg.selectNodeContents(c); var sl = window.getSelection(); sl.removeAllRanges(); sl.addRange(rg); } toast('حدّد الكلمة وانسخها يدويًا.'); }
  }
  else if (act === 'dismiss-pw') { S.tempPw = null; renderView(); }
}
async function onSubmit(e) {
  e.preventDefault();
  var id = e.target.id;
  if (id === 'login-form') {
    await guard(async function () {
      try {
        var r = await api('POST', '/api/login', { username: $('#lg-user').value, password: $('#lg-pass').value });
        S.user = r.user; S.authMsg = '';
        if (S.user.mustChange) { S.authErr = ''; render(); return; }
        await afterLogin();
      } catch (er) { S.authMsg = er.message; render(); var u = $('#lg-user'); if (u) u.focus(); }
    });
  } else if (id === 'pw-form') {
    await guard(async function () {
      var n1 = $('#pw-new').value, n2 = $('#pw-new2').value;
      if (n1 !== n2) { S.authErr = 'تأكيد كلمة السر غير مطابق.'; refreshPwForm(); return; }
      try {
        await api('POST', '/api/change-password', { current: $('#pw-cur').value, next: n1 });
        S.authErr = ''; var forced = S.user.mustChange; S.user.mustChange = false;
        if (forced) { await afterLogin(); toast('تم تعيين كلمة السر'); }
        else { closeDrawer(); toast('تم تغيير كلمة السر'); }
      } catch (er) { S.authErr = er.message; refreshPwForm(); }
    });
  } else if (id === 'add-user-form') {
    await guard(async function () {
      var pw = $('#nu-pass').value;
      var body = { username: $('#nu-user').value, displayName: $('#nu-name').value, role: $('#nu-role').value }; if (pw) body.password = pw;
      var r = await api('POST', '/api/users', body);
      S.tempPw = r.tempPassword ? { username: r.username, password: r.tempPassword } : null;
      toast('تمت إضافة المستخدم'); S.users = (await api('GET', '/api/users')).users; renderView();
    });
  }
}
function refreshPwForm() {
  var forced = S.user && S.user.mustChange;
  if (forced) $('#view').innerHTML = changePwView(true); else { var f = $('#pw-form'); if (f) { var holder = document.createElement('div'); holder.innerHTML = changePwView(false); f.replaceWith(holder.firstChild.firstChild || holder.firstChild); } }
  var c = $('#pw-cur'); if (c) c.focus();
}
function onInput(e) {
  var t = e.target;
  if (t.id === 'q') { S.q = t.value; var rows = $('#rows'); if (rows) rows.innerHTML = rowsHtml(); return; }
  if (S.view === 'new' && t.id && t.id.indexOf('f-') === 0) { updatePreview(); return; }
  if (S.view === 'settings' && t.dataset && t.dataset.path && S.draft) {
    var v = t.type === 'checkbox' ? t.checked : t.type === 'number' ? (t.value === '' ? null : +t.value) : t.value;
    setPath(S.draft, t.dataset.path, v); S.dirty = true;
    var d = $('#dirty'); if (d) d.hidden = false;
    if (t.dataset.path.indexOf('w.') === 0) updateWeightsUi();
  }
}
function onKey(e) {
  if (e.key === 'Escape' && S.drawer) closeDrawer();
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('tr[data-action]')) { e.preventDefault(); openApp(e.target.dataset.id); }
}

async function boot() {
  document.addEventListener('click', onClick);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onInput);
  document.addEventListener('keydown', onKey);
  try {
    var r = await api('GET', '/api/me'); S.user = r.user;
    if (!S.user.mustChange) await afterLogin();
  } catch (e) { S.user = null; }
  S.booting = false; render();
}
boot();
})();
