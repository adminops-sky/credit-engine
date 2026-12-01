/*
 * محرك التقييم الائتماني - منطق التقييم المشترك
 * يعمل في الخادم (Node) وفي المتصفح (window.Engine) بنفس الشيفرة،
 * فتكون المعاينة في الواجهة مطابقة للقرار النهائي الذي يحسبه الخادم.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Engine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FACTORS = [
    { id: 'payment', short: 'سجل السداد', reason: 'التأخر في السداد خلال آخر 12 شهرًا', kind: 'bands', unit: 'مرات تأخر' },
    { id: 'dti', short: 'الالتزام إلى الدخل', reason: 'ارتفاع نسبة الالتزامات إلى الدخل', kind: 'bands', unit: '%' },
    { id: 'emp', short: 'فترة التوظيف', reason: 'قصر فترة التوظيف أو مزاولة النشاط', kind: 'bands', unit: 'سنة' },
    { id: 'job', short: 'طبيعة الوظيفة', reason: 'طبيعة الوظيفة ودرجة استقرار الدخل', kind: 'opts' },
    { id: 'edu', short: 'المؤهل', reason: 'المؤهل الدراسي', kind: 'opts' },
    { id: 'age', short: 'السن', reason: 'الفئة العمرية', kind: 'bands', unit: 'سنة' },
    { id: 'area', short: 'منطقة السكن', reason: 'تصنيف منطقة السكن', kind: 'opts' },
    { id: 'club', short: 'الأندية', reason: 'غياب الاشتراكات والعضويات', kind: 'opts' },
    { id: 'school', short: 'مدارس الأبناء', reason: 'نوع مدارس الأبناء', kind: 'opts' },
    { id: 'util', short: 'استخدام الائتمان', reason: 'ارتفاع استخدام الحدود الائتمانية', kind: 'bands', unit: '%' },
    { id: 'coll', short: 'الضمانات', reason: 'غياب الضمانات', kind: 'opts' },
    /* عوامل اختيارية: تُحتسب فقط عند وجود بيانات مؤكدة من تقرير I-Score أو كشف الحساب، وإلا يُستبعد العامل ويُعاد توزيع وزنه */
    { id: 'iscore', short: 'درجة I-Score', reason: 'انخفاض درجة I-Score', kind: 'bands', unit: 'درجة', optional: true },
    { id: 'bkIncome', short: 'تطابق الدخل مع كشف الحساب', reason: 'ضعف تطابق الدخل المُعلن مع التحويلات في كشف الحساب', kind: 'bands', unit: '%', optional: true },
    { id: 'bkBuffer', short: 'رصيد كشف الحساب', reason: 'انخفاض متوسط الرصيد مقارنة بالمصروفات الشهرية', kind: 'bands', unit: '%', optional: true },
    { id: 'bkRisk', short: 'مخاطر كشف الحساب', reason: 'مؤشرات مخاطر في كشف الحساب (سحب على المكشوف أو شيكات مرتدة)', kind: 'bands', unit: 'حالة', optional: true }
  ];

  var KNOCK = {
    dti: { label: 'نسبة الالتزام إلى الدخل أعلى من', unit: '%', reason: 'تجاوز الحد الأقصى للالتزام إلى الدخل' },
    late: { label: 'عدد مرات التأخر يساوي أو يزيد على', unit: 'مرات', reason: 'كثرة التأخر في السداد' },
    ageMin: { label: 'السن أقل من', unit: 'سنة', reason: 'السن أقل من الحد الأدنى' },
    ageMax: { label: 'السن أكبر من', unit: 'سنة', reason: 'السن أكبر من الحد الأقصى' },
    income: { label: 'الدخل الشهري أقل من', unit: '', reason: 'الدخل أقل من الحد الأدنى' },
    iscoreMin: { label: 'درجة I-Score (إن وُجدت) أقل من', unit: 'درجة', reason: 'درجة I-Score أقل من الحد الأدنى' }
  };

  function has(v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)); }

  // مفاتيح الخيارات القائمة على قوائم
  var OPT_FIELDS = ['edu', 'job', 'area', 'club', 'school', 'coll'];

  var DEFAULT_CFG = {
    thresholds: { approve: 65, review: 50 },
    policy: { fourEyes: false },
    knock: {
      dti: { on: true, v: 60 },
      late: { on: true, v: 6 },
      ageMin: { on: true, v: 21 },
      ageMax: { on: true, v: 65 },
      income: { on: true, v: 3000 },
      iscoreMin: { on: false, v: 450 }
    },
    /* الأوزان نسب فعلية من 100، ومجموع البنود المفعّلة لا يتجاوز 100 */
    w: { payment: 16, dti: 16, emp: 9, job: 6, edu: 4, age: 4, area: 4, club: 2, school: 3, util: 4, coll: 4,
      iscore: 14, bkIncome: 6, bkBuffer: 4, bkRisk: 4 },
    off: {},
    custom: [],
    bands: {
      payment: [{ u: 1, r: 100 }, { u: 3, r: 62 }, { u: 6, r: 28 }, { u: null, r: 0 }],
      dti: [{ u: 20, r: 100 }, { u: 35, r: 70 }, { u: 50, r: 35 }, { u: null, r: 0 }],
      emp: [{ u: 1, r: 0 }, { u: 2, r: 40 }, { u: 5, r: 75 }, { u: null, r: 100 }],
      age: [{ u: 21, r: 20 }, { u: 26, r: 55 }, { u: 36, r: 90 }, { u: 46, r: 100 }, { u: 56, r: 80 }, { u: 61, r: 55 }, { u: null, r: 25 }],
      util: [{ u: 30, r: 100 }, { u: 50, r: 70 }, { u: 75, r: 35 }, { u: null, r: 0 }],
      iscore: [{ u: 450, r: 0 }, { u: 550, r: 30 }, { u: 650, r: 60 }, { u: 720, r: 85 }, { u: null, r: 100 }],
      bkIncome: [{ u: 50, r: 0 }, { u: 80, r: 40 }, { u: 100, r: 75 }, { u: null, r: 100 }],
      bkBuffer: [{ u: 10, r: 0 }, { u: 30, r: 40 }, { u: 60, r: 75 }, { u: null, r: 100 }],
      bkRisk: [{ u: 1, r: 100 }, { u: 3, r: 60 }, { u: 6, r: 25 }, { u: null, r: 0 }]
    },
    opts: {
      job: [
        { k: 'gov', l: 'موظف حكومي', r: 100 }, { k: 'corp', l: 'شركة كبرى أو بنك', r: 90 },
        { k: 'prof', l: 'مهن حرة (طبيب، مهندس، محامٍ)', r: 85 }, { k: 'priv', l: 'موظف قطاع خاص', r: 70 },
        { k: 'biz', l: 'صاحب نشاط تجاري', r: 60 }, { k: 'unst', l: 'عمل غير ثابت', r: 25 }
      ],
      edu: [
        { k: 'phd', l: 'دكتوراه أو ماجستير', r: 100 }, { k: 'bach', l: 'بكالوريوس أو ليسانس', r: 85 },
        { k: 'dip', l: 'دبلوم أو معهد فوق متوسط', r: 62 }, { k: 'sec', l: 'ثانوية عامة أو ما يعادلها', r: 42 },
        { k: 'low', l: 'أقل من ثانوي', r: 22 }
      ],
      area: [
        { k: 'tag', l: 'التجمع الخامس', r: 100 }, { k: 'zay', l: 'الشيخ زايد', r: 95 }, { k: 'maa', l: 'المعادي', r: 90 },
        { k: 'heli', l: 'مصر الجديدة', r: 85 }, { k: 'dok', l: 'الدقي والمهندسين', r: 80 }, { k: 'nasr', l: 'مدينة نصر', r: 75 },
        { k: 'oct', l: '6 أكتوبر', r: 70 }, { k: 'haram', l: 'الهرم وفيصل', r: 55 }, { k: 'other', l: 'مناطق أخرى', r: 40 }
      ],
      club: [
        { k: 'none', l: 'لا يوجد اشتراك', r: 35 }, { k: 'basic', l: 'نادٍ اجتماعي أو رياضي عادي', r: 65 },
        { k: 'major', l: 'نادٍ كبير بعضوية عاملة', r: 85 }, { k: 'multi', l: 'أكثر من نادٍ', r: 100 }
      ],
      school: [
        { k: 'nokids', l: 'لا يوجد أبناء في سن الدراسة', r: 60 }, { k: 'gov', l: 'مدارس حكومية', r: 55 },
        { k: 'priv', l: 'مدارس خاصة', r: 80 }, { k: 'intl', l: 'مدارس دولية', r: 95 }
      ],
      coll: [
        { k: 'full', l: 'ضمان كامل (عقار أو وديعة)', r: 100 }, { k: 'part', l: 'ضمان جزئي', r: 55 }, { k: 'none', l: 'بدون ضمان', r: 0 }
      ]
    }
  };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function r1(x) { return Math.round(x * 10) / 10; }

  function bandRate(b, v) {
    for (var i = 0; i < b.length; i++) { if (b[i].u == null || v < b[i].u) return +b[i].r || 0; }
    return 0;
  }
  function optRate(list, k) {
    for (var i = 0; i < list.length; i++) { if (list[i].k === k) return +list[i].r || 0; }
    return 0;
  }

  /* سجل أسماء البنود المخصصة لعرض الأسباب (يُحدَّث عند تطبيع أي إعدادات) */
  var CUSTOM = {};
  function isCid(x) { return /^x_[a-z0-9]{3,12}$/.test(String(x)); }

  /* البنود المفعّلة: الأساسية غير المعطلة ثم المخصصة */
  function factorsOf(cfg) {
    var off = (cfg && cfg.off) || {};
    var list = FACTORS.filter(function (f) { return !off[f.id]; });
    ((cfg && cfg.custom) || []).forEach(function (c) {
      list.push({ id: c.id, short: c.short, reason: c.reason, kind: c.kind, unit: c.unit || '', optional: true, custom: true });
    });
    return list;
  }
  function valueOf(a, f) { return f.custom ? ((a.extra || {})[f.id]) : a[f.id]; }
  function isActive(a, f, cfg) {
    if (!f.optional) return true;
    var v = valueOf(a, f);
    if (f.kind === 'opts') return v !== undefined && v !== null && v !== '' && (cfg.opts[f.id] || []).some(function (o) { return o.k === String(v); });
    return has(v);
  }

  /* تقييم طلب واحد وفق الإعدادات. a: بيانات الطلب، cfg: الإعدادات */
  function evaluate(a, cfg) {
    var dti = a.income > 0 ? (a.debt / a.income) * 100 : 999;
    var raw = {
      payment: bandRate(cfg.bands.payment, a.late), dti: bandRate(cfg.bands.dti, dti), emp: bandRate(cfg.bands.emp, a.emp),
      age: bandRate(cfg.bands.age, a.age), util: bandRate(cfg.bands.util, a.util),
      job: optRate(cfg.opts.job, a.job), edu: optRate(cfg.opts.edu, a.edu), area: optRate(cfg.opts.area, a.area),
      club: optRate(cfg.opts.club, a.club), school: optRate(cfg.opts.school, a.school), coll: optRate(cfg.opts.coll, a.coll)
    };
    /* العوامل الاختيارية والمخصصة تدخل في الحساب فقط عند توفر قيمتها، وإلا يُعاد توزيع وزنها */
    var FS = factorsOf(cfg), active = {}, na = [];
    FS.forEach(function (f) {
      active[f.id] = isActive(a, f, cfg);
      if (!active[f.id]) { na.push(f.id); raw[f.id] = 0; }
      else if (f.optional) {
        var v = valueOf(a, f);
        raw[f.id] = f.kind === 'opts' ? optRate(cfg.opts[f.id], String(v)) : bandRate(cfg.bands[f.id], Number(v));
      }
    });
    var W = 0;
    FS.forEach(function (f) { if (active[f.id]) W += Math.max(0, +cfg.w[f.id] || 0); });
    var points = {}, max = {}, total = 0;
    FS.forEach(function (f) {
      var w = active[f.id] ? Math.max(0, +cfg.w[f.id] || 0) : 0;
      max[f.id] = W > 0 ? w / W * 100 : 0;
      points[f.id] = max[f.id] * raw[f.id] / 100;
      total += points[f.id];
    });
    total = r1(total);
    var k = cfg.knock, ko = [];
    if (k.dti.on && dti > k.dti.v) ko.push('k:dti');
    if (k.late.on && a.late >= k.late.v) ko.push('k:late');
    if (k.ageMin.on && a.age < k.ageMin.v) ko.push('k:ageMin');
    if (k.ageMax.on && a.age > k.ageMax.v) ko.push('k:ageMax');
    if (k.income.on && a.income < k.income.v) ko.push('k:income');
    if (k.iscoreMin && k.iscoreMin.on && has(a.iscore) && Number(a.iscore) < k.iscoreMin.v) ko.push('k:iscoreMin');
    var loss = FS.map(function (f) { return { id: f.id, l: max[f.id] - points[f.id] }; })
      .filter(function (x) { return x.l > 0.05; })
      .sort(function (x, y) { return y.l - x.l; });
    var decision;
    if (ko.length) decision = 'rejected';
    else if (total >= cfg.thresholds.approve) decision = 'approved';
    else if (total >= cfg.thresholds.review) decision = 'review';
    else decision = 'rejected';
    var weak = loss.slice(0, 2).map(function (x) { return 'f:' + x.id; });
    var reasons = ko.length ? ko.concat(weak.slice(0, 1)) : (decision === 'approved' ? [] : weak);
    var p2 = {}, m2 = {};
    FS.forEach(function (f) { p2[f.id] = r1(points[f.id]); m2[f.id] = r1(max[f.id]); });
    return { score: total, decision: decision, dti: r1(dti), points: p2, max: m2, reasons: reasons, ko: ko, na: na };
  }

  function reasonLabel(id) {
    if (String(id).indexOf('k:') === 0) return KNOCK[id.slice(2)] ? KNOCK[id.slice(2)].reason : id;
    var fid = String(id).slice(2);
    var f = FACTORS.filter(function (x) { return x.id === fid; })[0];
    if (f) return f.reason;
    return CUSTOM[fid] ? CUSTOM[fid].reason : 'بند محذوف';
  }
  function shortName(id) {
    var f = FACTORS.filter(function (x) { return x.id === id; })[0];
    return f ? f.short : (CUSTOM[id] ? CUSTOM[id].short : 'بند محذوف');
  }

  /* الجزء الذي يُخزَّن من النتيجة */
  function slim(r) {
    return { score: r.score, decision: r.decision, dti: r.dti, points: r.points, max: r.max, reasons: r.reasons, na: r.na || [] };
  }

  function summarize(r) {
    if (!r) return 'بانتظار الفحص.';
    var ids = Object.keys(r.max).filter(function (id) { return (r.max[id] || 0) > 0; });
    if (!ids.length) return 'الدرجة ' + r.score + ' من 100.';
    var best = ids.slice().sort(function (x, y) { return (r.points[y] || 0) - (r.points[x] || 0); })[0];
    var worst = ids.slice().sort(function (x, y) {
      return ((r.max[y] || 0) - (r.points[y] || 0)) - ((r.max[x] || 0) - (r.points[x] || 0));
    })[0];
    var s = 'الدرجة ' + r.score + ' من 100. أقوى عامل: ' + shortName(best) + '. أضعف عامل: ' + shortName(worst) + '.';
    if (r.decision !== 'approved' && r.reasons && r.reasons[0]) s = 'السبب الرئيسي: ' + reasonLabel(r.reasons[0]) + '. ' + s;
    return s;
  }

  /*
   * تطبيع الإعدادات. الوضع strict (للمدخلات القادمة من المستخدم) يُبقي القيم غير الصالحة NaN
   * ليكشفها validateCfg، أما الوضع العادي فيعيد القيم الافتراضية.
   */
  function normalizeCfg(c, strict) {
    var d = clone(DEFAULT_CFG), o = c || {};
    var N = function (x, dflt) {
      var n = (x === null || x === undefined || x === '') ? NaN : Number(x);
      return (isFinite(n) || strict) ? n : dflt;
    };
    if (o.thresholds) {
      d.thresholds.approve = N(o.thresholds.approve, d.thresholds.approve);
      d.thresholds.review = N(o.thresholds.review, d.thresholds.review);
    }
    d.policy = { fourEyes: !!(o.policy && o.policy.fourEyes) };
    if (o.knock) {
      Object.keys(d.knock).forEach(function (k) {
        if (o.knock[k]) d.knock[k] = { on: !!o.knock[k].on, v: N(o.knock[k].v, d.knock[k].v) };
      });
    }
    if (o.w) {
      Object.keys(d.w).forEach(function (k) { if (o.w[k] != null) d.w[k] = N(o.w[k], d.w[k]); });
    }
    var mapBands = function (arr) {
      return arr.slice(0, 20).map(function (b, i, a2) { return { u: i === a2.length - 1 ? null : N(b && b.u, NaN), r: N(b && b.r, 0) }; });
    };
    var mapOpts = function (arr) {
      return arr.slice(0, 50).map(function (x) {
        return { k: String((x && x.k) || '').slice(0, 40), l: String((x && x.l) || '').slice(0, 120), r: N(x && x.r, 0) };
      });
    };
    if (o.bands) {
      Object.keys(d.bands).forEach(function (k) { if (Array.isArray(o.bands[k]) && o.bands[k].length) d.bands[k] = mapBands(o.bands[k]); });
    }
    if (o.opts) {
      Object.keys(d.opts).forEach(function (k) { if (Array.isArray(o.opts[k]) && o.opts[k].length) d.opts[k] = mapOpts(o.opts[k]); });
    }
    /* تعطيل البنود الأساسية والبنود المخصصة */
    d.off = {};
    if (o.off) FACTORS.forEach(function (f) { if (o.off[f.id] === true) d.off[f.id] = true; });
    d.custom = [];
    var seen = {};
    (Array.isArray(o.custom) ? o.custom : []).slice(0, 20).forEach(function (c) {
      if (!c || !isCid(c.id) || seen[c.id]) return;
      seen[c.id] = 1;
      var kind = c.kind === 'opts' ? 'opts' : 'bands', id = c.id;
      d.custom.push({ id: id, short: String(c.short || '').slice(0, 60), reason: String(c.reason || '').slice(0, 120), kind: kind, unit: String(c.unit || '').slice(0, 20) });
      d.w[id] = (o.w && o.w[id] != null) ? N(o.w[id], 0) : 0;
      if (kind === 'bands') d.bands[id] = (o.bands && Array.isArray(o.bands[id]) && o.bands[id].length) ? mapBands(o.bands[id]) : [{ u: null, r: 50 }];
      else d.opts[id] = (o.opts && Array.isArray(o.opts[id]) && o.opts[id].length) ? mapOpts(o.opts[id]) : [{ k: 'o1', l: 'خيار 1', r: 50 }];
    });
    d.custom.forEach(function (c) { CUSTOM[c.id] = { short: c.short, reason: c.reason || ('ضعف ' + c.short) }; });
    /* ترحيل الإعدادات القديمة: إن تجاوز مجموع الأوزان 100 تُصغَّر نسبيًا إلى 100 دون تغيير نسبها */
    if (!strict) {
      var fs = factorsOf(d), sum = 0, big = null;
      fs.forEach(function (f) { sum += Math.max(0, d.w[f.id] || 0); });
      if (sum > 100.0001) {
        var tot = 0;
        fs.forEach(function (f) {
          d.w[f.id] = Math.round(Math.max(0, d.w[f.id] || 0) * 100 / sum * 100) / 100;
          tot += d.w[f.id];
          if (!big || d.w[f.id] > d.w[big.id]) big = f;
        });
        if (big) d.w[big.id] = Math.round((d.w[big.id] + (100 - tot)) * 100) / 100;
      }
    }
    return d;
  }

  /* يعيد نص الخطأ أو سلسلة فارغة إذا كانت الإعدادات صالحة */
  function validateCfg(d) {
    var t = d.thresholds, i;
    if (!isFinite(t.approve) || !isFinite(t.review) || t.approve > 100 || t.review < 0 || t.review > t.approve) {
      return 'حد القبول يجب ألا يقل عن حد المراجعة، وكلاهما بين 0 و100.';
    }
    var FS = factorsOf(d), W = 0;
    for (i = 0; i < (d.custom || []).length; i++) {
      if (!String(d.custom[i].short).trim()) return 'اكتب اسمًا لكل بند مضاف.';
    }
    for (i = 0; i < FS.length; i++) {
      var w = +d.w[FS[i].id];
      if (!isFinite(w) || w < 0 || w > 100) return 'وزن ' + FS[i].short + ' يجب أن يكون بين 0 و100.';
      W += w;
    }
    if (W <= 0) return 'مجموع الأوزان يجب أن يكون أكبر من صفر.';
    if (W > 100.0001) return 'مجموع الأوزان ' + (Math.round(W * 100) / 100) + '% يتجاوز 100%. خفّض وزن بعض البنود أو عطّلها.';
    for (i = 0; i < FS.length; i++) {
      var f = FS[i];
      if (f.kind === 'bands') {
        var arr = d.bands[f.id], prev = -Infinity;
        for (var j = 0; j < arr.length; j++) {
          var r = arr[j].r;
          if (r == null || !isFinite(r) || r < 0 || r > 100) return 'معدلات ' + f.short + ' يجب أن تكون بين 0 و100.';
          if (j < arr.length - 1) {
            var u = arr[j].u;
            if (u == null || !isFinite(u)) return 'أدخل حدود شرائح ' + f.short + '.';
            if (u <= prev) return 'حدود شرائح ' + f.short + ' يجب أن تكون تصاعدية.';
            prev = u;
          }
        }
      } else {
        var ol = d.opts[f.id], seen = {};
        if (!ol.length) return 'أضف خيارًا واحدًا على الأقل في ' + f.short + '.';
        for (var m = 0; m < ol.length; m++) {
          if (!String(ol[m].l).trim()) return 'اكتب اسمًا لكل خيار في ' + f.short + '.';
          if (!ol[m].k || seen[ol[m].k]) return 'مفتاح خيار مكرر أو فارغ في ' + f.short + '.';
          seen[ol[m].k] = 1;
          var rr = ol[m].r;
          if (rr == null || !isFinite(rr) || rr < 0 || rr > 100) return 'معدلات ' + f.short + ' يجب أن تكون بين 0 و100.';
        }
      }
    }
    var ks = Object.keys(d.knock);
    for (i = 0; i < ks.length; i++) {
      var kv = d.knock[ks[i]].v;
      if (kv == null || !isFinite(kv) || kv < 0) return 'أدخل قيمة صحيحة لقواعد الرفض المباشر.';
    }
    return '';
  }

  return {
    FACTORS: FACTORS, factorsOf: factorsOf, isCustomId: isCid, KNOCK: KNOCK, OPT_FIELDS: OPT_FIELDS, DEFAULT_CFG: DEFAULT_CFG,
    evaluate: evaluate, reasonLabel: reasonLabel, slim: slim, summarize: summarize,
    normalizeCfg: normalizeCfg, validateCfg: validateCfg, clone: clone
  };
});
