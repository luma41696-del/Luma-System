/**
 * The built-in official papers, opened in the designer.
 *
 * Each paper is built by the same function that prints it (utils/pdf.js), with
 * {{placeholders}} where the data goes. The sheet is then laid out off screen
 * and every line, box, table and logo on it is read back as a designer element.
 * So the copy being edited looks like the paper the system prints, with the
 * same words and the company's current letterhead.
 */

import {
  buildQuoteSheet, buildInvoiceSheet, buildContractSheet, buildEmploymentContractSheet,
  buildTerminationSheet, buildTrainingCertificateSheet, buildJobApplicationSheet,
  buildSalaryReceiptSheet, buildClientReportSheet, primeCompanyProfile, paginate
} from './utils/pdf.js';
import { formatDate, formatMinor } from './utils/format.js';
import { dinarsInWords } from './utils/arabic-words.js';
import { READY_QUOTE, DEFAULT_QUOTE_TERMS } from './finance.js';
import { TRAINING_TOPICS } from './papers.js';

const PAGE_H = 1123;
const ARABIC = /[\u0600-\u06FF]/;
const QUOTE_INTRO = 'يسرّنا أن نقدّم لكم عرض السعر التالي، آملين أن ينال إعجابكم ويكون بداية لتعاون مثمر.';

/* ============================================================== sources */

/*
 * The builders format the dates and amounts they are given, so a placeholder
 * cannot be passed in their place. Each gets a value nothing else on the page
 * could read as, and its printed form is swapped for the placeholder after.
 */
const day = (n, plusDays = 0) => new Date(Date.UTC(1971 + n, 0, 11 + plusDays, 12));
const dated = (date, token) => [formatDate(date), `{{${token}}}`];
const money = (minor, token) => [formatMinor(minor), `{{${token}}} د.أ`];
const figure = (value) => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const swap = (html, pairs) => pairs.reduce((s, [from, to]) => s.split(from).join(to), html);

const CLIENT = { contactPerson: '{{جهة الاتصال}}', phone: '{{هاتف العميل}}', email: '{{بريد العميل}}' };

function quotePaper(seed) {
  const issue = day(0);
  return swap(buildQuoteSheet({
    clientName: '{{العميل}}',
    issueDate: issue,
    validUntil: day(0, seed.validDays),
    intro: QUOTE_INTRO,
    services: seed.services,
    items: seed.items,
    subtotal: seed.total,
    total: seed.total,
    terms: seed.terms
  }, { client: CLIENT }), [dated(issue, 'التاريخ'), ...(seed.swaps || [])]);
}

const SOURCES = {
  'ready-quote': () => quotePaper({
    validDays: READY_QUOTE.validDays,
    services: READY_QUOTE.services,
    items: READY_QUOTE.items,
    total: READY_QUOTE.items.reduce((s, it) => s + it.quantity * it.unitPrice, 0),
    terms: READY_QUOTE.terms
  }),

  quote: () => quotePaper({
    validDays: 14,
    services: ['اكتب الخدمة الأولى', 'اكتب الخدمة الثانية', 'اكتب الخدمة الثالثة', 'اكتب الخدمة الرابعة'],
    items: [{ description: '{{وصف الخدمة}}', quantity: '{{المدة}}', unitPrice: 11111101, total: 22222202 }],
    total: 33333303,
    terms: DEFAULT_QUOTE_TERMS,
    swaps: [money(11111101, 'سعر الوحدة'), money(22222202, 'مبلغ البند'), money(33333303, 'الإجمالي')]
  }),

  contract: () => {
    const start = day(0);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 3);
    return swap(buildContractSheet({
      clientName: '{{العميل}}', startDate: start, endDate: end, value: 12345601,
      billingCycle: 'monthly', title: 'الخدمات المشمولة', services: [...READY_QUOTE.services]
    }), [
      dated(start, 'التاريخ'),
      money(12345601, 'القيمة الشهرية'),
      money(12345601 * 3, 'إجمالي العقد')
    ]);
  },

  invoice: () => {
    const issue = day(0);
    const due = day(1);
    return swap(buildInvoiceSheet({
      invoiceNo: '{{رقم المستند}}', clientName: '{{العميل}}', issueDate: issue, dueDate: due,
      items: [{ description: '{{وصف البند}}', quantity: '{{الكمية}}', unitPrice: 11111101, total: 22222202 }],
      subtotal: 33333303, total: 44444404, paid: 0, discount: 0, tax: 0, notes: '{{ملاحظات}}'
    }, { client: CLIENT }), [
      dated(issue, 'التاريخ'), dated(due, 'تاريخ الاستحقاق'),
      money(11111101, 'سعر الوحدة'), money(22222202, 'مبلغ البند'),
      money(33333303, 'المجموع الفرعي'), money(44444404, 'الإجمالي'),
      [dinarsInWords(444444.04), '{{المبلغ كتابةً}}']
    ]);
  },

  employment: () => {
    const birth = day(1);
    const signed = day(2);
    const start = day(3);
    const end = new Date(start);
    end.setFullYear(end.getFullYear() + 1);
    end.setDate(end.getDate() - 1);
    return swap(buildEmploymentContractSheet({
      employeeName: '{{الموظف}}', jobTitle: '{{المسمى الوظيفي}}', nationality: '{{الجنسية}}',
      nationalId: '{{الرقم الوطني}}', birthPlace: '{{مكان الولادة}}', birthDate: birth,
      contractDate: signed, startDate: start, salary: '{{الراتب}}', salaryWords: '{{الراتب كتابةً}}',
      probationMonths: 3, dailyHours: 8, annualLeaveDays: 14
    }), [
      dated(birth, 'تاريخ الميلاد'), dated(signed, 'التاريخ'),
      dated(start, 'تاريخ المباشرة'), dated(end, 'تاريخ انتهاء العقد')
    ]);
  },

  termination: () => {
    const written = day(0);
    const effective = day(1);
    return swap(buildTerminationSheet({ employeeName: '{{الموظف}}', date: written, effectiveDate: effective }),
      [dated(written, 'التاريخ'), dated(effective, 'تاريخ إنهاء العمل')]);
  },

  'salary-receipt': () => {
    const values = {
      basic: [1000.01, 'الراتب الأساسي'], transport: [2000.02, 'بدل المواصلات'],
      bonus: [3000.03, 'المكافأة'], overtime: [4000.04, 'العمل الإضافي'],
      otherAllowances: [5000.05, 'بدلات أخرى'], advances: [100.06, 'السلف'],
      absence: [200.07, 'الغياب'], socialSecurity: [300.08, 'الضمان الاجتماعي'],
      otherDeductions: [400.09, 'خصومات أخرى']
    };
    const received = day(0);
    const sum = (keys) => keys.reduce((s, k) => s + values[k][0], 0);
    const gross = sum(['basic', 'transport', 'bonus', 'overtime', 'otherAllowances']);
    const deducted = sum(['advances', 'absence', 'socialSecurity', 'otherDeductions']);
    return swap(buildSalaryReceiptSheet({
      employeeName: '{{الموظف}}', jobTitle: '{{المسمى الوظيفي}}', nationalId: '{{الرقم الوطني}}',
      monthLabel: '{{الشهر}}', receivedOn: received, netWords: '{{المبلغ كتابةً}}', issuerName: '{{المحاسب}}',
      ...Object.fromEntries(Object.entries(values).map(([k, [v]]) => [k, v]))
    }), [
      dated(received, 'التاريخ'),
      [figure(gross), '{{إجمالي الاستحقاقات}}'],
      [figure(deducted), '{{إجمالي الاقتطاعات}}'],
      [figure(gross - deducted), '{{صافي الراتب}}'],
      ...Object.values(values).map(([v, token]) => [figure(v), `{{${token}}}`])
    ]);
  },

  certificate: () => {
    const from = day(1);
    const to = day(2);
    const issued = day(0);
    return swap(buildTrainingCertificateSheet({
      traineeName: '{{الاسم}}', field: '{{مجال التدريب}}', hours: '{{عدد الساعات}}',
      from, to, date: issued, topics: [...TRAINING_TOPICS]
    }), [dated(issued, 'التاريخ'), dated(from, 'تاريخ البداية'), dated(to, 'تاريخ النهاية')]);
  },

  'job-application': () => buildJobApplicationSheet(),

  report: () => swap(buildClientReportSheet({
    clientName: '{{العميل}}',
    contactPerson: '{{جهة الاتصال}}',
    packageName: '{{الباقة}}',
    monthLabel: '{{الشهر}}',
    completed: Array.from({ length: 5 }, () => ({
      title: 'اكتب العمل المنجز', typeLabel: 'النوع', output: 'المخرجات', doneLabel: 'التاريخ'
    })),
    open: [],
    designs: '{{التصاميم}}',
    videos: '{{الفيديو}}',
    notes: '{{ملاحظات}}',
    managerName: '{{مدير الحساب}}'
  }), [dated(new Date(), 'التاريخ')])
};

/* =============================================================== reading */

/** A computed colour as hex, or '' when it paints nothing. */
function hex(value) {
  let parts;
  let m = /rgba?\(([^)]+)\)/.exec(value || '');
  if (m) parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  else {
    m = /color\(srgb ([^)]+)\)/.exec(value || '');
    if (!m) return '';
    parts = m[1].split(/[\s/]+/).filter(Boolean).map(Number).map((v, i) => (i < 3 ? v * 255 : v));
  }
  const [r, g, b, a = 1] = parts;
  if (!a) return '';
  return `#${[r, g, b].map((v) => Math.round(v * a + 255 * (1 - a)).toString(16).padStart(2, '0')).join('')}`.toUpperCase();
}

const px = (v) => parseFloat(v) || 0;
const lineHeightOf = (cs) => (cs.lineHeight === 'normal' ? px(cs.fontSize) * 1.5 : px(cs.lineHeight));

/** The words of a node, with bold runs marked **so**. */
function wordsOf(node, weight) {
  let out = '';
  for (const child of node.childNodes) {
    if (child.nodeType === 3) out += child.textContent.replace(/\s+/g, ' ');
    else if (child.nodeType === 1) {
      if (child.tagName === 'BR') { out += '\n'; continue; }
      const w = Number(getComputedStyle(child).fontWeight) || 400;
      const inner = wordsOf(child, w);
      const [, before, body, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
      out += w >= 600 && w > weight && body ? `${before}**${body}**${after}` : inner;
    }
  }
  return out;
}
const tidy = (s) => s.replace(/ *\n */g, '\n').replace(/ {2,}/g, (m) => (m.length > 2 ? '  ' : ' ')).trim();

/** Words, `br`s and plain inline runs only: the node can be one text element. */
function isTextBlock(node, cs) {
  if (/flex|grid|table/.test(cs.display) || !node.textContent.trim()) return false;
  return [...node.querySelectorAll('*')].every((el) => {
    if (el.tagName === 'BR') return true;
    const s = getComputedStyle(el);
    return s.display === 'inline' && !hex(s.backgroundColor) && !px(s.borderBottomWidth)
      && s.color === cs.color && s.fontSize === cs.fontSize;
  });
}

function read(sheet, f) {
  const origin = sheet.getBoundingClientRect();
  const found = [];
  const box = (r) => ({ x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height });
  const boxOf = (node) => box(node.getBoundingClientRect());

  /** Keep an element, on the page its middle falls on. */
  const keep = (el) => {
    const page = Math.max(0, Math.floor((el.y + Math.min(el.h, 16) / 2) / PAGE_H));
    el.y -= page * PAGE_H;
    found.push({ page, el });
  };

  function decorate(cs, r) {
    const fill = hex(cs.backgroundColor);
    const radius = px(cs.borderTopLeftRadius);
    if (fill) keep(f.S('rect', r.x, r.y, r.w, r.h, { fill, radius }));
    const sides = ['Top', 'Right', 'Bottom', 'Left'].map((n) => {
      const w = px(cs[`border${n}Width`]);
      const color = hex(cs[`border${n}Color`]);
      return w && color && cs[`border${n}Style`] !== 'none' ? { n, w, color, style: cs[`border${n}Style`] } : null;
    });
    if (sides.every(Boolean) && sides.every((s) => s.w === sides[0].w && s.color === sides[0].color)) {
      keep(f.S('rect', r.x, r.y, r.w, r.h, { fill: '', stroke: sides[0].color, sw: sides[0].w, radius }));
      return;
    }
    for (const s of sides.filter(Boolean)) {
      if (s.n === 'Top' || s.n === 'Bottom') {
        const y = s.n === 'Top' ? r.y + s.w / 2 : r.y + r.h - s.w / 2;
        keep(f.S('line', r.x, y - 3, r.w, 6, {
          fill: '', stroke: s.color, sw: s.w, name: 'خط',
          dash: s.style === 'dotted' ? 'dot' : s.style === 'dashed' ? 'dash' : ''
        }));
      } else {
        keep(f.S('rect', s.n === 'Left' ? r.x : r.x + r.w - s.w, r.y, s.w, r.h, { fill: s.color }));
      }
    }
  }

  /** The dot of a list item is a ::before, which cannot be measured: place it. */
  function bullet(node, cs, r) {
    if (node.tagName !== 'LI') return;
    const dot = getComputedStyle(node, '::before');
    const fill = hex(dot.backgroundColor);
    const w = px(dot.width);
    if (fill && w) keep(f.S('ellipse', r.x + r.w - 2 - w, r.y + px(cs.fontSize) * 0.8 + 1, w, px(dot.height), { fill, name: 'نقطة' }));
  }

  function addText(raw, r, cs, { inline = false, flexItem = false } = {}) {
    const text = tidy(raw);
    if (!text) return;
    const fs = px(cs.fontSize);
    const lineH = lineHeightOf(cs);
    const pad = (a, b) => px(cs[a]) + px(cs[b]);
    let x = r.x;
    let y = r.y;
    let w = r.w;
    let h = r.h;
    if (inline) y = r.y + r.h / 2 - Math.max(lineH, r.h) / 2;
    else {
      x += pad('borderLeftWidth', 'paddingLeft');
      y += pad('borderTopWidth', 'paddingTop');
      w -= pad('borderLeftWidth', 'paddingLeft') + pad('borderRightWidth', 'paddingRight');
      h -= pad('borderTopWidth', 'paddingTop') + pad('borderBottomWidth', 'paddingBottom');
    }
    let align = cs.textAlign;
    if (align === 'start') align = cs.direction === 'rtl' ? 'right' : 'left';
    if (align === 'end') align = cs.direction === 'rtl' ? 'left' : 'right';

    const hasToken = text.includes('{{');
    const nowrap = h < lineH * 1.5 && !text.includes('\n') && (inline || flexItem || w < 300);
    // A short box keeps to one line, so a name longer than its placeholder
    // runs on past it rather than folding onto the line below.
    w = Math.ceil(w) + 2;
    x = align === 'right' ? x - 2 : x;
    if (nowrap && align === 'center') { x -= 30; w += 60; }

    const el = f.T(text, x, y, w, {
      fs: Math.round(fs * 10) / 10,
      fw: Number(cs.fontWeight) || 400,
      color: hex(cs.color) || '#15171C',
      align: ['left', 'center', 'right', 'justify'].includes(align) ? align : 'right',
      lh: Math.round((lineH / fs) * 100) / 100,
      ls: px(cs.letterSpacing) || 0,
      nowrap,
      // A phone number or an e-mail filled into a placeholder keeps its order.
      dir: hasToken && !ARABIC.test(text.replace(/\{\{[^}]*\}\}/g, '')) ? 'auto'
        : (!hasToken && cs.direction === 'ltr' ? 'ltr' : '')
    });
    el.h = Math.round(Math.max(h, lineH));
    keep(el);
  }

  function table(node) {
    const spacer = (tr) => !tr.textContent.trim() && tr.children.length === 1 && tr.firstElementChild.colSpan > 1;
    const perPage = new Map();
    for (const tr of [...node.querySelectorAll('tr')].filter((tr) => !spacer(tr))) {
      const r = boxOf(tr);
      const page = Math.floor((r.y + r.h / 2) / PAGE_H);
      if (!perPage.has(page)) perPage.set(page, []);
      perPage.get(page).push(tr);
    }
    const width = node.getBoundingClientRect().width;
    for (const [, rows] of perPage) {
      const head = rows[0].parentElement.tagName === 'THEAD';
      const body = rows.find((tr) => tr.parentElement.tagName !== 'THEAD') || rows[0];
      const td = getComputedStyle(body.children[0]);
      const th = getComputedStyle(rows[0].children[0]);
      const cells = [...body.children].map((c) => getComputedStyle(c));
      const el = f.TB(
        rows.map((tr) => [...tr.children].map((c) => tidy(wordsOf(c, Number(getComputedStyle(c).fontWeight) || 400)))),
        boxOf(node).x, boxOf(rows[0]).y, width, {
          head,
          foot: rows[rows.length - 1].classList.contains('doc-table__sum'),
          zebra: false,
          look: 'lines',
          fs: px(td.fontSize),
          headFs: head ? px(th.fontSize) : 0,
          color: hex(td.color),
          headColor: hex(th.color),
          headBg: '',
          border: hex(td.borderBottomColor) || '#E4E6EB',
          lh: Math.round((lineHeightOf(td) / px(td.fontSize)) * 100) / 100,
          py: px(td.paddingBottom),
          rh: node.classList.contains('doc-table--form') ? px(td.height) : 0,
          cols: [...rows[0].children].map((c) => Math.round((c.getBoundingClientRect().width / width) * 1000) / 1000),
          aligns: cells.map((c) => (c.textAlign === 'left' || c.textAlign === 'center' ? c.textAlign : 'right')),
          dirs: cells.map((c) => (c.direction === 'ltr' ? 'ltr' : ''))
        });
      el.h = Math.round(rows.reduce((s, tr) => s + tr.getBoundingClientRect().height, 0));
      keep(el);
    }
  }

  function walk(node) {
    const cs = getComputedStyle(node);
    if (cs.display === 'none' || cs.visibility === 'hidden') return;
    const r = boxOf(node);
    const from = found.length;
    const flexItem = /flex|grid/.test(getComputedStyle(node.parentElement).display);
    if (node !== sheet) decorate(cs, r);
    bullet(node, cs, r);

    if (node.tagName === 'IMG') {
      keep(f.I(node.getAttribute('src'), r.x, r.y, r.w, r.h, { fit: 'contain', name: 'شعار لوما' }));
    } else if (node.tagName === 'TABLE') {
      table(node);
    } else if (isTextBlock(node, cs)) {
      addText(wordsOf(node, Number(cs.fontWeight) || 400), r, cs, { inline: cs.display === 'inline', flexItem });
    } else {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) walk(child);
        else if (child.nodeType === 3 && child.textContent.trim()) {
          // Measured without its outer spaces, which are what keeps it apart
          // from whatever stands beside it.
          const words = child.textContent;
          const range = document.createRange();
          range.setStart(child, words.length - words.trimStart().length);
          range.setEnd(child, words.trimEnd().length);
          addText(child.textContent.replace(/\s+/g, ' '), box(range.getBoundingClientRect()), cs, { inline: true });
        }
      }
    }
    // What is moved as one thing on paper is one group here.
    if (node.matches('.doc-brand, .doc-sign, .doc-sheet__footer, .doc-totals') && found.length - from > 1) {
      f.group(found.slice(from).map((x) => x.el));
    }
  }

  walk(sheet);
  const count = Math.max(1, ...found.map((x) => x.page + 1));
  return Array.from({ length: count }, (_, i) => ({
    ...f.blankPage(), els: found.filter((x) => x.page === i).map((x) => x.el)
  }));
}

/** Small corrections to the sheet before it is read. */
function prepare(sheet, key) {
  // A blank the settings leave empty: a run of dots that can be typed over.
  for (const gap of sheet.querySelectorAll('span[style*="dotted"]')) {
    if (!gap.textContent.trim()) gap.replaceWith('……………');
  }
  // The separators between contact details are drawn by CSS; write them out.
  for (const line of sheet.querySelectorAll('.doc-company__contact span + span')) line.before('  ·  ');
  // The dates under the title are as wide as their placeholders. Leave room
  // for a real date, or a long month name runs out into the margin.
  const meta = [...sheet.querySelectorAll('.doc-heading__meta dd')];
  if (meta.some((dd) => dd.textContent.includes('{{'))) {
    meta.forEach((dd) => { dd.style.minWidth = '11em'; dd.style.textAlign = 'right'; });
  }
  const stamp = sheet.querySelector('.doc-footer__stamp');
  if (stamp) stamp.innerHTML = `${stamp.firstChild.textContent.trim()}<br>{{التاريخ}}`;
  if (key === 'report') {
    const stats = sheet.querySelectorAll('.doc-stat__value');
    if (stats[0]) stats[0].textContent = '{{المهام}}';
    if (stats[3]) stats[3].textContent = '{{الجاري}}';
    // The figure is one line, however long the name waiting in its place.
    stats.forEach((s) => { s.style.whiteSpace = 'nowrap'; });
  }
}

/**
 * The pages of a built-in paper, as designer elements.
 * @param {string} key  one of the designer's REPLACEABLE keys
 * @param {object} f    the designer's element makers: T, S, I, TB, group, blankPage
 */
export async function buildPaperPages(key, f) {
  const source = SOURCES[key];
  if (!source) throw new Error('هذه الورقة غير معروفة.');
  await primeCompanyProfile();
  const host = document.createElement('div');
  host.className = 'pdf-stage print-root';
  host.innerHTML = source();
  document.body.append(host);
  try {
    await document.fonts?.ready;
    await Promise.all([...host.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
    const sheet = host.querySelector('.doc-sheet');
    prepare(sheet, key);
    paginate(sheet);
    return read(sheet, f);
  } finally {
    host.remove();
  }
}
