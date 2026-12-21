/**
 * Arabic RTL document export.
 *
 * Why it is done this way: embedding a TTF into jsPDF and calling `doc.text()`
 * with Arabic produces disconnected, reversed letters, because jsPDF does no
 * bidi reordering and no Arabic contextual shaping. So instead we let the
 * *browser* lay the document out — it shapes and orders Arabic correctly — and
 * then rasterise that layout into the PDF page.
 *
 *   downloadPdf()  → html2canvas + jsPDF, real .pdf file, perfect Arabic.
 *   printSheet()   → native print dialog ("Save as PDF"), vector text output.
 *
 * Both consume the same `.doc-sheet` markup defined in css/print.css.
 */

import { esc } from './dom.js';
import { formatDate, formatDateTime, formatDuration, formatMinor, toDate } from './format.js';
import { toastError, toastInfo } from './toast.js';
import { getOne } from './api.js';
import { dinarsInWords } from './arabic-words.js';

const A4 = { width: 794, height: 1123 }; // px @96dpi
/** The same paper turned on its side, for wide tables. */
const A4_LANDSCAPE = { width: A4.height, height: A4.width };
/** The page a sheet is laid out on: it says so itself, with `.doc-sheet--landscape`. */
const pageOf = (sheetEl) => (sheetEl?.classList.contains('doc-sheet--landscape') ? A4_LANDSCAPE : A4);

/* ------------------------------------------------------- company profile */

/**
 * Who is issuing the paper. Kept in `settings/app.letterhead`, edited from
 * Settings → النظام, so the names on a contract live in the database the
 * company controls rather than in this file — which sits in a public
 * repository.
 *
 * The defaults are the company's own name and address as its contracts
 * already print them. People's names have no default: a contract signed on
 * behalf of a blank is better than one signed on behalf of whoever happened
 * to be typed into the source code.
 */
export const COMPANY_DEFAULTS = Object.freeze({
  agencyName: 'Luma Agency',
  legalName: 'شركة لوما للدعاية والإعلان',
  address: 'الأردن – عمان – شارع وصفي التل',
  city: 'عمان',
  phone: '',
  email: '',
  website: '',
  representativeName: '',
  representativeTitle: 'مدير عام الشركة',
  signatories: [],          // [{ role, name }] — who signs a quotation
  tagline: 'نلتزم قبل أن نبدأ',
  bankName: '',
  iban: '',
  cliq: ''
});

let company = { ...COMPANY_DEFAULTS };
let companyRequest = null;

/** The profile as last loaded. Synchronous, so the sheet builders stay so. */
export function companyProfile() {
  return company;
}

/**
 * Load the letterhead once and keep it. Called at boot and again by Settings
 * after a save; pages that build sheets await it too, which costs nothing
 * once it has resolved.
 */
export function primeCompanyProfile(force = false) {
  if (companyRequest && !force) return companyRequest;
  companyRequest = getOne('settings', 'app')
    .then((settings) => {
      // Only what was filled in replaces a default: an empty field in the
      // form means "use the usual", not "print nothing".
      const letterhead = settings?.letterhead || {};
      company = {
        ...COMPANY_DEFAULTS,
        ...Object.fromEntries(Object.entries(letterhead).filter(([, v]) => v !== '' && v != null))
      };
      return company;
    })
    .catch(() => company);
  return companyRequest;
}

/* ------------------------------------------------------------ templates */

const REQUEST_TYPES = {
  leave:     { ar: 'طلب إجازة',            icon: 'calendar' },
  departure: { ar: 'طلب مغادرة / خروج مبكر', icon: 'log-out' },
  advance:   { ar: 'طلب سلفة على الراتب',   icon: 'wallet' },
  sick:      { ar: 'طلب إجازة مرضية',       icon: 'stethoscope' }
};

const STATUS_META = {
  draft:     { ar: 'مسودة',            cls: 'neutral' },
  submitted: { ar: 'مقدَّم',            cls: 'pending' },
  review:    { ar: 'قيد المراجعة',     cls: 'pending' },
  approved:  { ar: 'موافق عليه',       cls: 'approved' },
  rejected:  { ar: 'مرفوض',            cls: 'rejected' },
  cancelled: { ar: 'ملغى',             cls: 'neutral' }
};

function row(key, value, ltr = false) {
  return `<div class="doc-row">
    <span class="doc-row__k">${esc(key)}</span>
    <span class="doc-row__v${ltr ? ' ltr' : ''}">${esc(value ?? '—')}</span>
  </div>`;
}

/**
 * One line of the totals block; `grand` makes it the number people look for.
 * Figures carry no sign: a discount is a discount by its label, and
 * html2canvas draws a leading minus at the wrong end of a right-to-left line.
 */
function total(label, value, grand = false) {
  return `<div class="doc-totals__row${grand ? ' doc-totals__row--grand' : ''}">
    <span>${esc(label)}</span><span>${esc(value)}</span>
  </div>`;
}

function section(title, body) {
  return `<section class="doc-section">
    <div class="doc-section__title">${esc(title)}</div>
    ${body}
  </section>`;
}

/**
 * A bulleted list. `columns` sets it in two, the first half on the right.
 *
 * The two columns are two lists side by side, not CSS `columns`: html2canvas
 * cannot draw a multi-column box, and in the PDF one item's bullet came out
 * as a blue oval stretched across both columns, over the words.
 */
function list(items, { columns = false } = {}) {
  const lines = items.filter(Boolean);
  const ul = (part) => `<ul class="doc-list">${part.map((item) => `<li>${esc(item)}</li>`).join('')}</ul>`;
  if (!columns || lines.length < 2) return ul(lines);
  const half = Math.ceil(lines.length / 2);
  return `<div class="doc-list-cols">${ul(lines.slice(0, half))}${ul(lines.slice(half))}</div>`;
}

/* -------------------------------------------------------- printed forms */

/**
 * A blank on a printed form: its label, then a dotted line to write on. A
 * value fills the line, so the same form serves filled and blank copies.
 */
function fillLine(label, value = '', { full = false, ltr = false } = {}) {
  return `<div class="doc-fill${full ? ' doc-fill--full' : ''}">
    <span class="doc-fill__k">${esc(label)}</span>
    <span class="doc-fill__v${ltr ? ' ltr' : ''}">${esc(value)}</span>
  </div>`;
}

/** A tick box with its words. Ticked, the box is filled. */
function checkBox(label, on = false) {
  return `<span class="doc-check${on ? ' is-on' : ''}"><span class="doc-check__box"></span>${esc(label)}</span>`;
}

/** A question with its answers as tick boxes, all empty — for a blank form. */
function choiceLine(question, options) {
  return `<div class="doc-fill doc-fill--full">
    <span class="doc-fill__k">${esc(question)}</span>
    <span class="doc-checks">${options.map((o) => checkBox(o)).join('')}</span>
  </div>`;
}

/** A blank written inside a sentence: the value in bold, or a dotted gap. */
function inlineFill(value, width = '9em') {
  return value
    ? `<strong>${esc(value)}</strong>`
    : `<span style="display:inline-block;min-width:${width};border-bottom:1px dotted #8A909C"></span>`;
}

/** The time between two HH:MM values in Arabic, or '' if either is missing. */
function durationText(from, to) {
  if (!from || !to) return '';
  const [fh, fm] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  const minutes = (th * 60 + tm) - (fh * 60 + fm);
  if (!(minutes > 0)) return '';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours && `${hours} ساعة`, rest && `${rest} دقيقة`].filter(Boolean).join(' و');
}

/** Whole months between two dates, to the nearest; 0 when either is unknown. */
function monthsBetween(start, end) {
  const a = toDate(start);
  const b = toDate(end);
  if (!a || !b) return 0;
  return Math.round((b - a) / (30.44 * 24 * 3600 * 1000));
}

function monthsPhrase(months) {
  if (months === 1) return 'شهر';
  if (months === 2) return 'شهرين';
  if (months <= 10) return `${months} أشهر`;
  return `${months} شهراً`;
}

/**
 * The letterhead: a grey band with the mark in the corner the page starts
 * from and the issuer opposite it, then — below — who the paper is for
 * opposite what the paper is.
 *
 * @param {object} o
 * @param {string} o.title     the document's own name, set large
 * @param {string} [o.number]  its reference, if it has one
 * @param {string} [o.numberLabel]
 * @param {*}      [o.date]    defaults to today
 * @param {boolean} [o.blankDate] a form to date by hand: the date is a dotted line
 * @param {string} [o.dateLabel]
 * @param {Array<[string,string,boolean?]>} [o.meta] further [label, value, ltr] pairs
 * @param {{label:string, name:string, lines?:string[]}|Array} [o.party]
 *        one party, or several set side by side — a contract's two parties
 */
function sheetHeader({
  title, number = '', numberLabel = 'الرقم', date = new Date(), blankDate = false,
  dateLabel = 'التاريخ', meta = [], party = null
}) {
  const c = company;
  const contact = [c.phone, c.email, c.website].filter(Boolean);
  const pairs = [
    ...(number ? [[numberLabel, number, true]] : []),
    [dateLabel, blankDate ? '' : formatDate(date)],
    ...meta.filter(([, v]) => v)
  ];

  return `
    <header class="doc-band">
      <div class="doc-band__top">
        <div class="doc-brand">
          <img src="assets/logo/luma-mark-dark.png" alt="">
          <div>
            <div class="doc-brand__name">LUMA</div>
            <div class="doc-brand__word">AGENCY</div>
          </div>
        </div>
        <div class="doc-company">
          <div class="doc-company__name">${esc(c.legalName || c.agencyName)}</div>
          ${c.address ? `<div>${esc(c.address)}</div>` : ''}
          ${contact.length ? `<div class="doc-company__contact ltr">${contact
            .map((line) => `<span>${esc(line)}</span>`).join('')}</div>` : ''}
        </div>
      </div>

      <div class="doc-band__bottom">
        ${Array.isArray(party)
          ? `<div class="doc-parties">${party.map(partyBlock).join('')}</div>`
          : partyBlock(party)}
        <div class="doc-heading">
          <h1 class="doc-heading__title">${esc(title)}</h1>
          <dl class="doc-heading__meta">
            ${pairs.map(([k, v, ltr]) => `
              <dt>${esc(k)}</dt><dd${v === '' ? ' class="doc-blank"' : ''}${ltr ? '' : ' style="direction:rtl"'}>${esc(v)}</dd>`).join('')}
          </dl>
        </div>
      </div>
    </header>`;
}

/** Who the paper is for: a label, the name, and any lines under it. */
function partyBlock(party) {
  return `<div class="doc-party">
    ${party ? `
      <span class="doc-label">${esc(party.label)}</span>
      <div class="doc-party__name">${esc(party.name || '—')}</div>
      ${(party.lines || []).filter(Boolean).map((line) =>
        `<div class="doc-party__line"${/[؀-ۿ]/.test(line) ? '' : ' dir="ltr"'}>${esc(line)}</div>`).join('')}` : ''}
  </div>`;
}

/**
 * The foot of the page. Papers that ask for money say where to send it;
 * everything else carries the company's line instead.
 */
/**
 * The foot of every paper: the tagline or the bank details, and on the left
 * a stamp saying the system issued it and when. `stamp: false` leaves the
 * stamp off a paper the client keeps.
 */
function sheetFooter({ payment = false, reference = '', note = '', stamp = true } = {}) {
  const c = company;
  // Each item is its own box with its own direction. Run together as one
  // line, the Latin labels and account numbers were reordered by the bidi
  // algorithm — "IBAN:" ended up beside the CliQ alias in the PDF.
  const bank = [
    c.bankName && `<span dir="rtl"><b>البنك:</b> ${esc(c.bankName)}</span>`,
    c.iban && `<span dir="ltr"><b>IBAN:</b> ${esc(c.iban)}</span>`,
    c.cliq && `<span dir="ltr"><b>CliQ:</b> ${esc(c.cliq)}</span>`
  ].filter(Boolean);

  const lead = payment && bank.length
    ? `<div class="doc-footer__pay">
         <div>يرجى تحويل المبلغ إلى الحساب أدناه${reference ? ` مع ذكر الرقم ${esc(reference)}` : ''}.</div>
         <div class="doc-footer__bank">${bank.join('<span class="doc-footer__sep">•</span>')}</div>
       </div>`
    : `<div class="doc-footer__tagline">${esc(c.tagline ? `${c.tagline} — ${c.agencyName}` : c.agencyName)}</div>`;

  return `<footer class="doc-sheet__footer">
    ${lead}
    ${stamp ? `<div class="doc-footer__stamp">
      ${esc(note || 'صادر عن نظام إدارة لوما')}<br>${esc(formatDateTime(new Date()))}
    </div>` : ''}
  </footer>`;
}

function sheet(header, body, footer, { variant = '', landscape = false } = {}) {
  const cls = `${variant ? ` doc-sheet--${variant}` : ''}${landscape ? ' doc-sheet--landscape' : ''}`;
  return `<div class="doc-sheet${cls}">${header}<main class="doc-body">${body}</main>${footer}</div>`;
}

/**
 * The sales manager's name, from the signatories in Settings → النظام: the
 * one whose role mentions sales. Blank if none is set, so the line is signed
 * by hand rather than under someone else's name.
 */
function salesManagerName() {
  // «مبيعات» without the article too: «مدير مبيعات» is how it is often typed.
  return (company.signatories || []).find((s) => /مبيعات/.test(s?.role || ''))?.name || '';
}

/**
 * The chief executive's name: the signatory whose role says so, or else the
 * company's representative from the same settings, who signed as chief
 * executive before the sales manager joined the contract.
 */
function executiveName() {
  return (company.signatories || []).find((s) => /تنفيذي/.test(s?.role || ''))?.name
    || company.representativeName || '';
}

function signatures(parties) {
  return `<div class="doc-signatures">${parties.map((p) => `
    <div class="doc-sign">
      <div class="doc-sign__head">
        <div class="doc-sign__role">${esc(p.role)}</div>
        <div class="doc-sign__name">${esc(p.name || '')}</div>
      </div>
      <div class="doc-sign__line"></div>
      ${p.label === '' ? '' : `<div class="doc-sign__label">${esc(p.label ?? 'التوقيع')}</div>`}
    </div>`).join('')}</div>`;
}

/* ------------------------------------------------------ administrative */

/**
 * Build the printable HTML for an administrative request.
 * @param {object} request  Firestore request document (+ id)
 * @param {object} employee employee profile
 * @param {object} manager  approver profile (optional)
 */
export function buildRequestSheet(request, employee = {}, manager = {}) {
  if (request.type === 'departure') return buildDepartureSheet(request, employee, manager);

  const type = REQUEST_TYPES[request.type] || { ar: 'طلب إداري' };
  const status = STATUS_META[request.status] || STATUS_META.draft;

  const periodRows = [];
  if (request.fromDate) periodRows.push(row('من تاريخ', formatDate(request.fromDate)));
  if (request.toDate) periodRows.push(row('إلى تاريخ', formatDate(request.toDate)));
  if (request.days) periodRows.push(row('عدد الأيام', `${request.days}`));
  if (request.fromTime) periodRows.push(row('من الساعة', request.fromTime, true));
  if (request.toTime) periodRows.push(row('إلى الساعة', request.toTime, true));
  if (request.amount) periodRows.push(row('المبلغ المطلوب', `${request.amount} د.أ`));
  if (request.installments) periodRows.push(row('عدد الأقساط', `${request.installments}`));

  return sheet(
    sheetHeader({
      title: type.ar,
      number: request.requestNo || request.id?.slice(0, 8),
      numberLabel: 'رقم الطلب',
      date: request.createdAt,
      dateLabel: 'تاريخ التقديم',
      party: {
        label: 'مقدّم الطلب',
        name: employee.displayName,
        lines: [employee.rolesLabel, employee.departmentLabel || employee.department]
      }
    }),
    `
      ${section('بيانات الموظف', `<div class="doc-grid">
        ${row('الاسم', employee.displayName)}
        ${row('اسم المستخدم', employee.username, true)}
        ${row('رقم الهاتف', employee.phone, true)}
        ${row('البريد الإلكتروني', employee.personalEmail, true)}
      </div>`)}

      ${section('تفاصيل الطلب', `<div class="doc-grid">
        ${row('نوع الطلب', type.ar)}
        ${row('تاريخ التقديم', formatDate(request.createdAt))}
        ${periodRows.join('')}
      </div>`)}

      ${section('سبب الطلب', `<div class="doc-box">${esc(request.reason || 'لا يوجد')}</div>`)}

      ${section('قرار الإدارة', `
        <div class="doc-grid" style="margin-bottom:12px">
          ${row('الحالة', status.ar)}
          ${row('تاريخ القرار', request.decidedAt ? formatDate(request.decidedAt) : '—')}
          ${row('صاحب القرار', manager.displayName || '—')}
        </div>
        <span class="doc-status doc-status--${status.cls}">${esc(status.ar)}</span>
        ${request.managerResponse
          ? `<div class="doc-box" style="margin-top:12px">${esc(request.managerResponse)}</div>` : ''}`)}

      ${signatures([
        { role: 'الموظف', name: employee.displayName },
        { role: 'الإدارة', name: manager.displayName || '' }
      ])}
    `,
    sheetFooter()
  );
}

/** The three kinds of departure the company's form offers. */
export const DEPARTURE_KINDS = Object.freeze({
  personal:  'مغادرة شخصية',
  official:  'مغادرة رسمية (لأغراض العمل)',
  emergency: 'مغادرة طارئة'
});

/**
 * The company's departure form, as it was filed. Each line the form asks for
 * is filled from the request; the kind of departure and the decision are the
 * ticked boxes. Anything the request does not hold stays a blank line.
 */
function buildDepartureSheet(request, employee = {}, manager = {}) {
  const decision = request.status;

  return sheet(
    sheetHeader({
      title: 'نموذج طلب مغادرة',
      number: request.requestNo || request.id?.slice(0, 8),
      numberLabel: 'رقم الطلب',
      date: request.createdAt,
      dateLabel: 'التاريخ',
      party: {
        label: 'مقدّم الطلب',
        name: employee.displayName,
        lines: [employee.rolesLabel, employee.departmentLabel || employee.department]
      }
    }),
    `
      <div class="doc-fills">
        ${fillLine('اسم الموظف', employee.displayName || '')}
        ${fillLine('المسمى الوظيفي', employee.rolesLabel || '')}
      </div>

      ${section('تفاصيل المغادرة', `<div class="doc-fills">
        ${fillLine('تاريخ المغادرة', request.fromDate ? formatDate(request.fromDate) : '')}
        ${fillLine('وقت الخروج', request.fromTime || '', { ltr: true })}
        ${fillLine('وقت العودة المتوقع', request.toTime || '', { ltr: true })}
        ${fillLine('مدة المغادرة', durationText(request.fromTime, request.toTime))}
      </div>`)}

      ${section('نوع المغادرة', `<div class="doc-checks doc-checks--wide">
        ${Object.entries(DEPARTURE_KINDS).map(([key, label]) =>
          checkBox(label, request.departureKind === key)).join('')}
      </div>`)}

      ${section('سبب المغادرة', `<div class="doc-box doc-box--form">${esc(request.reason || '')}</div>`)}

      <div class="doc-fills doc-fills--sign">
        ${fillLine('اسم الموظف', employee.displayName || '')}
        ${fillLine('توقيع الموظف', '')}
      </div>

      <section class="doc-section doc-section--office">
        <div class="doc-section__title">خاص بالإدارة</div>
        <div class="doc-fill doc-fill--full">
          <span class="doc-fill__k">قرار الإدارة</span>
          <span class="doc-checks">
            ${checkBox('موافق', decision === 'approved')}
            ${checkBox('غير موافق', decision === 'rejected')}
          </span>
        </div>
        <div class="doc-fill doc-fill--full doc-fill--stack">
          <span class="doc-fill__k">ملاحظات الإدارة</span>
          <div class="doc-box doc-box--form">${esc(request.managerResponse || '')}</div>
        </div>
        <div class="doc-fills doc-fills--sign">
          ${fillLine('اسم المسؤول', manager.displayName || '')}
          ${fillLine('توقيع المسؤول', '')}
        </div>
      </section>
    `,
    sheetFooter()
  );
}

/** Printable employee / team report. `sections` = [{title, rows:[[k,v],…]}] */
/**
 * A report: a few summary figures, then tables.
 *
 * A table is { title, head, rows } and may also carry
 *   numeric  the column indexes holding figures, lined up on their edge
 *   foot     a totals row, set in bold under the rest
 *   compact  tighter rows, for long tables
 * `landscape` turns the page on its side for tables too wide for portrait.
 */
export function buildReportSheet({
  title, subtitle, periodLabel, employee = {}, sections = [], tables = [], landscape = false
}) {
  const cell = (table, tag, value, i) => {
    const num = (table.numeric || []).includes(i) ? ' class="num"' : '';
    return `<${tag}${num}>${esc(value)}</${tag}>`;
  };
  return sheet(
    sheetHeader({
      title,
      meta: [['الفترة', periodLabel]],
      party: employee.displayName
        ? { label: 'الموظف', name: employee.displayName, lines: [employee.rolesLabel] }
        : { label: 'النطاق', name: subtitle || 'الفريق كاملاً' }
    }),
    `
      ${sections.map((s) => section(s.title, `<div class="doc-grid">
        ${s.rows.map(([k, v]) => row(k, v)).join('')}
      </div>`)).join('')}
      ${tables.map((table) => section(table.title, `
        <table class="doc-table${table.compact ? ' doc-table--compact' : ''}">
          <thead><tr>${table.head.map((h, i) => cell(table, 'th', h, i)).join('')}</tr></thead>
          <tbody>${table.rows.map((r) =>
            `<tr>${r.map((c, i) => cell(table, 'td', c, i)).join('')}</tr>`).join('')}
            ${table.foot ? `<tr class="doc-table__sum">${table.foot.map((c, i) => cell(table, 'td', c, i)).join('')}</tr>` : ''}</tbody>
        </table>`)).join('')}
    `,
    sheetFooter({ note: 'تقرير آلي — البيانات مستخرجة من قاعدة بيانات النظام' }),
    { landscape }
  );
}

/* ---------------------------------------------------------------- money */

/** Finance status pill → the four tones `doc-status` supports. */
const TONE_CLASS = { success: 'approved', danger: 'rejected', warning: 'pending', neutral: 'neutral' };
const toneClass = (tone) => TONE_CLASS[tone] || 'neutral';

function itemsTable(items, { quantityLabel = 'الكمية', quantityUnit = '', unitPriceLabel = 'سعر الوحدة' } = {}) {
  return `
    <table class="doc-table">
      <colgroup><col><col style="width:70px"><col style="width:120px"><col style="width:120px"></colgroup>
      <thead><tr>
        <th>الوصف</th><th class="num">${esc(quantityLabel)}</th>
        <th class="num">${esc(unitPriceLabel)}</th><th class="num">المبلغ</th>
      </tr></thead>
      <tbody>${(items || []).map((it) => `
        <tr>
          <td>${esc(it.description)}</td>
          <td class="num">${esc(String(it.quantity))}${quantityUnit ? ` ${esc(quantityUnit)}` : ''}</td>
          <td class="num">${esc(formatMinor(it.unitPrice))}</td>
          <td class="num">${esc(formatMinor(it.total ?? Math.round(it.quantity * it.unitPrice)))}</td>
        </tr>`).join('')}
      </tbody>
    </table>`;
}

/** Invoice — items, totals, and the balance still owed. */
export function buildInvoiceSheet(invoice, { statusLabel, statusTone, client = null } = {}) {
  const balance = invoice.balance ?? (invoice.total - (invoice.paid || 0));
  const paid = invoice.paid || 0;
  return sheet(
    sheetHeader({
      title: 'فاتورة',
      number: invoice.invoiceNo,
      numberLabel: 'رقم الفاتورة',
      date: invoice.issueDate,
      dateLabel: 'تاريخ الإصدار',
      meta: [['تاريخ الاستحقاق', invoice.dueDate ? formatDate(invoice.dueDate) : '']],
      party: {
        label: 'فاتورة إلى',
        name: invoice.clientName,
        lines: [client?.contactPerson, client?.phone, client?.email]
      }
    }),
    `
      ${itemsTable(invoice.items)}

      <div class="doc-summary">
        <div class="doc-summary__note">
          ${statusLabel ? `
            <span class="doc-label">الحالة</span>
            <span class="doc-status doc-status--${toneClass(statusTone)}">${esc(statusLabel)}</span>` : ''}
          <span class="doc-label" style="margin-top:14px">${paid ? 'المتبقي كتابةً' : 'المبلغ كتابةً'}</span>
          <div class="doc-summary__words">${esc(dinarsInWords((paid ? balance : invoice.total) / 100))}</div>
        </div>
        <div class="doc-totals">
          ${total('المجموع الفرعي', formatMinor(invoice.subtotal))}
          ${invoice.discount ? total('الخصم', formatMinor(invoice.discount)) : ''}
          ${invoice.tax ? total(`الضريبة (${invoice.taxRate}%)`, formatMinor(invoice.tax)) : ''}
          ${paid ? total('الإجمالي', formatMinor(invoice.total)) : ''}
          ${paid ? total('المحصّل', formatMinor(paid)) : ''}
          ${total(paid ? 'المتبقي' : 'الإجمالي', formatMinor(paid ? balance : invoice.total), true)}
        </div>
      </div>

      ${invoice.notes ? section('ملاحظات', `<div class="doc-box">${esc(invoice.notes)}</div>`) : ''}
    `,
    sheetFooter({ payment: true, reference: invoice.invoiceNo })
  );
}

/** The months one payment of each billing cycle covers. */
const CYCLE_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };

/** How the contract says each billing cycle is paid. */
const CYCLE_PAYMENT = {
  monthly:   'يتم دفع قيمة الاشتراك شهرياً.',
  quarterly: 'يتم دفع قيمة الاشتراك كل ثلاثة أشهر.',
  yearly:    'يتم دفع قيمة الاشتراك سنوياً.',
  one_time:  'يتم دفع قيمة الباقة دفعة واحدة.'
};

/**
 * The monthly scope of services — the company's wording for a client package:
 * what is delivered, what it costs, how it is paid, and the terms that keep
 * extras and the ad budget outside it. The contract's own figures, services
 * and client fill the blanks.
 *
 * The contract's notes are not printed: they are the team's own ("as agreed
 * with …") and stay in the system, off the paper the client signs.
 */
export function buildContractSheet(contract, { billingCycleLabel } = {}) {
  const c = company;
  const months = Math.max(0, monthsBetween(contract.startDate, contract.endDate));

  // A contract stores one payment of its billing cycle. The monthly figure is
  // that payment spread over the months it covers, so a quarterly contract
  // still states the month's price the quotation quoted.
  const value = Number(contract.value) || 0;
  const oneTime = contract.billingCycle === 'one_time';
  const perMonth = oneTime
    ? (months ? Math.round(value / months) : null)
    : Math.round(value / (CYCLE_MONTHS[contract.billingCycle] || 1));
  const total = oneTime ? value : (perMonth != null && months ? perMonth * months : null);
  const services = contract.services || [];
  const client = contract.clientName || '—';

  return sheet(
    sheetHeader({
      title: 'نطاق الخدمات الشهرية',
      date: contract.startDate,
      dateLabel: 'التاريخ',
      // Both parties, the first on the right where the page starts.
      party: [
        { label: 'الطرف الأول', name: c.legalName || c.agencyName },
        { label: 'الطرف الثاني', name: contract.clientName }
      ]
    }),
    `
      <p class="doc-lead">
        يلتزم الطرف الأول <strong>${esc(c.agencyName)}</strong> بتقديم خدمات إدارة المحتوى والتسويق الرقمي
        للطرف الثاني <strong>${esc(client)}</strong>${months ? ` لمدة ${esc(monthsPhrase(months))}` : ''}،
        وفق الخطة التسويقية والمحتوى المعتمد والمتفق عليه بين الطرفين${services.length ? '، وتشمل الخدمات ما يلي:' : '.'}
      </p>

      ${services.length ? section(contract.title || 'الخدمات المشمولة', list(services, { columns: true })) : ''}

      ${section('الباقة الشهرية', `
        ${perMonth != null ? `<p class="doc-lead" style="margin-bottom:0">
          <strong>القيمة الشهرية: ${esc(formatMinor(perMonth))}</strong>
        </p>` : ''}
        ${months && total != null ? `<p class="doc-lead" style="margin-bottom:0">
          الإجمالي خلال ${esc(monthsPhrase(months))}: <strong>${esc(formatMinor(total))}</strong>
        </p>` : ''}
        <p class="doc-lead">تشمل جميع الخدمات المذكورة أعلاه وفق تفاصيل الباقة المتفق عليها.</p>`)}

      ${section('شروط الدفع', list([
        CYCLE_PAYMENT[contract.billingCycle] || `يتم دفع قيمة الاشتراك ${billingCycleLabel || ''}.`,
        'أي أعمال أو خدمات إضافية خارج نطاق الباقة يتم تسعيرها بشكل منفصل.',
        'الميزانية الإعلانية غير مشمولة في قيمة العرض.',
        'يبدأ تنفيذ العمل بعد اعتماد العرض واستلام المواد والمعلومات المطلوبة من العميل.'
      ]))}

      ${section('التزامنا', `<p class="doc-lead">يسعدنا في ${esc(c.agencyName)} أن نكون شريككم في بناء حضور رقمي احترافي، وتعزيز ظهور علامتكم التجارية والوصول إلى جمهوركم المستهدف من خلال محتوى واستراتيجية تسويقية فعالة.</p>`)}

      ${section('اعتماد العرض', `<p class="doc-lead">نأمل أن يحظى هذا العرض بقبولكم، ويسعدنا في ${esc(c.agencyName)} أن نكون شريكاً رقمياً لـ${esc(client)}، وأن نساهم في تعزيز حضورها على منصات التواصل الاجتماعي من خلال محتوى احترافي واستراتيجية تسويقية فعالة.</p>`)}

      <div class="doc-closing">
        <p class="doc-lead">وتفضلوا بقبول فائق الاحترام والتقدير.</p>
        ${signatures([
          { role: 'المدير التنفيذي', name: executiveName() },
          { role: 'مدير المبيعات', name: salesManagerName() },
          { role: 'الطرف الثاني', name: contract.clientName }
        ])}
      </div>
    `,
    sheetFooter({ stamp: false }),
    // One page, like a quotation: the same tighter spacing, scoped to it.
    { variant: 'scope' }
  );
}

/**
 * The company's notice that an employee's service ends. Blanks left empty
 * print as lines to write on: the effective date and the name, if not given.
 */
export function buildTerminationSheet({ employeeName = '', date = new Date(), effectiveDate = '' } = {}) {
  const c = company;
  return sheet(
    sheetHeader({ title: 'كتاب إنهاء خدمات', date: date || new Date(), blankDate: !date, dateLabel: 'التاريخ' }),
    `
      <div class="doc-fills">${fillLine('المحترم/ة', employeeName, { full: true })}</div>

      <p class="doc-lead"><strong>الموضوع: إشعار بإنهاء خدمات</strong></p>
      <p class="doc-lead">تحيّة طيبة وبعد،،،</p>
      <p class="doc-lead">
        تود شركة لوما للدعاية والإعلان إعلامكم بقرارها إنهاء خدماتكم لدى الشركة، وذلك اعتباراً من تاريخ
        ${inlineFill(effectiveDate ? formatDate(effectiveDate) : '', '10em')}.
      </p>
      <p class="doc-lead">
        يرجى مراجعة الإدارة لاستكمال إجراءات إنهاء العمل، وتسليم جميع العهد والممتلكات والوثائق الخاصة
        بالشركة، وتسوية المستحقات المالية وفقاً لأحكام قانون العمل الأردني.
      </p>
      <p class="doc-lead">
        نشكر لكم الفترة التي قضيتموها بالعمل لدى الشركة، ونتمنى لكم التوفيق في مسيرتكم القادمة.
      </p>

      <div class="doc-closing">
        <p class="doc-lead">وتفضلوا بقبول فائق التقدير والاحترام،</p>
        <div class="doc-sign-stack">
          <div class="doc-sign__role">إدارة ${esc(c.legalName || c.agencyName)}</div>
          ${fillLine('الاسم', '')}
          ${fillLine('التوقيع', '')}
          ${fillLine('ختم الشركة', '')}
        </div>
      </div>
    `,
    sheetFooter()
  );
}

/**
 * The company's certificate that a trainee completed a training programme.
 * `supervisorName`, when given, signs beside the general manager.
 */
export function buildTrainingCertificateSheet({
  traineeName = '', field = '', from = '', to = '', hours = '', topics = [], date = new Date(),
  supervisorName = ''
} = {}) {
  return sheet(
    sheetHeader({ title: 'شهادة إتمام تدريب', date: date || new Date(), blankDate: !date, dateLabel: 'التاريخ' }),
    `
      <p class="doc-lead">
        تشهد إدارة شركة لوما للدعاية والإعلان بأن المتدرّب/ة ${inlineFill(traineeName, '14em')}
        قد أتمّ/ت بنجاح البرنامج التدريبي في مجال ${inlineFill(field, '12em')}،
        خلال الفترة الممتدة من ${inlineFill(from ? formatDate(from) : '', '8em')}
        ولغاية ${inlineFill(to ? formatDate(to) : '', '8em')}،
        بواقع ${inlineFill(hours, '4em')} ساعة تدريبية.
      </p>

      <p class="doc-lead">وقد اشتمل البرنامج التدريبي على المحاور التالية:</p>
      <div style="margin-bottom:16px">${list(topics)}</div>

      <p class="doc-lead">
        وقد لوحظ خلال فترة التدريب مستوى متميّز من الالتزام والانضباط المهني والكفاءة في أداء المهام الموكلة.
        وعليه، مُنحت هذه الشهادة توثيقاً لإتمام متطلبات البرنامج التدريبي بنجاح، وتقديراً للجهد المبذول
        والأداء المهني، مع تمنياتنا بدوام التوفيق والنجاح في المسيرة المهنية.
      </p>

      <div style="width:${supervisorName ? '100%' : '44%'}">
        ${signatures([
          ...(supervisorName ? [{ role: 'المشرف على التدريب', name: supervisorName }] : []),
          { role: 'المدير العام', name: company.representativeName }
        ])}
      </div>
    `,
    sheetFooter()
  );
}

/** The company's blank application form, for a candidate to fill in by hand. */
export function buildJobApplicationSheet() {
  const history = Array.from({ length: 3 }, () => '<tr><td></td><td></td><td></td><td></td></tr>').join('');

  return sheet(
    sheetHeader({ title: 'نموذج طلب توظيف', blankDate: true, dateLabel: 'التاريخ' }),
    `
      ${section('الوضع الوظيفي', `<div class="doc-fills">
        ${choiceLine('هل تعمل حالياً؟', ['نعم', 'لا'])}
        ${choiceLine('نوع الدوام المطلوب', ['كامل', 'جزئي'])}
        ${fillLine('متى يمكنك المباشرة بالعمل؟', '', { full: true })}
        ${fillLine('الراتب المتوقع (دينار أردني)', '')}
        ${fillLine('تاريخ تقديم الطلب', '')}
      </div>`)}

      ${section('البيانات الشخصية', `<div class="doc-fills">
        ${fillLine('الاسم الرباعي', '', { full: true })}
        ${fillLine('تاريخ الميلاد', '', { ltr: true })}
        ${fillLine('رقم الهاتف', '', { ltr: true })}
        ${fillLine('مكان السكن', '')}
        ${fillLine('التخصص', '')}
        ${fillLine('سنة التخرج', '')}
        ${fillLine('اسم الجامعة', '')}
        ${fillLine('الوظيفة المتقدم لها', '', { full: true })}
      </div>`)}

      ${section('الخبرة والمهارات', `<div class="doc-fills">
        ${fillLine('عدد سنوات الخبرة', '')}
        ${fillLine('ما البرامج والأدوات التي تتقن استخدامها؟', '', { full: true })}
        ${choiceLine('هل لديك القدرة على العمل ضمن فريق وتحمّل ضغط العمل؟', ['نعم', 'لا'])}
        ${fillLine('لماذا ترغب بالانضمام إلى شركة لوما؟', '', { full: true })}
      </div>
      <table class="doc-table doc-table--form">
        <thead><tr>
          <th>آخر شركة عملت بها</th><th>المسمى الوظيفي السابق</th><th>مدة العمل</th><th>سبب ترك العمل السابق</th>
        </tr></thead>
        <tbody>${history}</tbody>
      </table>`)}

      ${section('جهات الاتصال المهنية السابقة', `
        <p class="doc-lead">يرجى تزويدنا ببيانات شخصين سبق لك التعامل أو العمل معهما، ويمكن التواصل معهما للحصول على توصية مهنية.</p>
        ${['الشخص الأول', 'الشخص الثاني'].map((who) => `
          <div class="doc-fills" style="margin-bottom:10px">
            ${fillLine(`${who} — الاسم`, '')}
            ${fillLine('رقم الهاتف', '', { ltr: true })}
            ${fillLine('اسم الشركة / جهة العمل', '')}
            ${fillLine('صلة العمل', '')}
          </div>`).join('')}`)}
    `,
    sheetFooter()
  );
}

/** Expense record — what for, how much, and its approval state. */
export function buildExpenseSheet(expense, { categoryLabel, statusLabel, statusTone } = {}) {
  return sheet(
    sheetHeader({
      title: 'سند صرف',
      number: expense.expenseNo,
      numberLabel: 'رقم السند',
      date: expense.spentAt,
      party: { label: 'المستفيد', name: expense.vendor || '—', lines: [expense.clientName] }
    }),
    `
      ${section('تفاصيل المصروف', `<div class="doc-grid">
        ${row('الوصف', expense.description)}
        ${row('التصنيف', categoryLabel || expense.category)}
        ${row('التاريخ', formatDate(expense.spentAt))}
        ${row('العميل المرتبط', expense.clientName || 'مصروف عام')}
      </div>`)}

      <div class="doc-totals">${total('المبلغ', formatMinor(expense.amount), true)}</div>

      ${statusLabel ? `<div style="margin-top:18px">
        <span class="doc-status doc-status--${toneClass(statusTone)}">${esc(statusLabel)}</span>
      </div>` : ''}

      ${expense.notes ? section('ملاحظات', `<div class="doc-box">${esc(expense.notes)}</div>`) : ''}

      ${signatures([
        { role: 'اعتماد المحاسب' },
        { role: 'اعتماد الإدارة' }
      ])}
    `,
    sheetFooter()
  );
}

/** Receipt voucher — proof a payment against an invoice was collected. */
export function buildReceiptSheet(payment, { methodLabel } = {}) {
  return sheet(
    sheetHeader({
      title: 'سند قبض',
      number: payment.receiptNo,
      numberLabel: 'رقم السند',
      date: payment.paidAt,
      dateLabel: 'تاريخ الاستلام',
      meta: [['الفاتورة', payment.invoiceNo, true]],
      party: { label: 'استلمنا من', name: payment.clientName }
    }),
    `
      ${section('تفاصيل الدفعة', `<div class="doc-grid">
        ${row('طريقة الدفع', methodLabel || payment.method)}
        ${row('المرجع', payment.reference, true)}
        ${row('المبلغ كتابةً', dinarsInWords((payment.amount || 0) / 100))}
      </div>`)}

      <div class="doc-totals">${total('المبلغ المستلم', formatMinor(payment.amount), true)}</div>

      ${payment.voided ? `<div style="margin-top:18px">
        <span class="doc-status doc-status--rejected">سند ملغى</span></div>` : ''}

      ${payment.notes ? section('ملاحظات', `<div class="doc-box">${esc(payment.notes)}</div>`) : ''}

      ${signatures([
        { role: 'المستلم', name: company.legalName || company.agencyName },
        { role: 'الدافع', name: payment.clientName }
      ])}
    `,
    sheetFooter()
  );
}

/** Ad budget statement — received / spent / remaining for one client & month. */
export function buildAdBudgetSheet(budget, { platformLabel } = {}) {
  const remaining = (budget.received || 0) - (budget.spent || 0);
  return sheet(
    sheetHeader({
      title: 'كشف ميزانية إعلانات',
      number: budget.period,
      numberLabel: 'الشهر',
      meta: [['المنصة', platformLabel || budget.platform]],
      party: { label: 'العميل', name: budget.clientName }
    }),
    `
      <div class="doc-totals" style="width:100%">
        ${total('المستلم من العميل', formatMinor(budget.received))}
        ${total('المصروف على الإعلانات', formatMinor(budget.spent || 0))}
        ${total('المتبقي', formatMinor(remaining), true)}
      </div>

      ${section('ملاحظة', `<div class="doc-box">هذا المبلغ أموال العميل تمرّ عبر الوكالة لتغطية تكاليف الإعلانات على المنصة أعلاه، ولا تُحتسب ضمن إيرادات الوكالة أو أرباحها.</div>`)}

      ${budget.notes ? section('ملاحظات', `<div class="doc-box">${esc(budget.notes)}</div>`) : ''}
    `,
    sheetFooter()
  );
}

/* ------------------------------------------------------------ quotation */

/**
 * Price quotation — what the agency proposes to do for a client and for how
 * much, before there is a contract. Laid out the way the agency's own
 * quotations already read: a subject, a short introduction, the scope of
 * services as a list, the financial offer, the terms, and three signatures.
 */
/** Days from issue to the last day a quotation is open; 0 when unknown. */
function validityDays(issue, until) {
  if (!issue || !until) return 0;
  const days = Math.round((new Date(until) - new Date(issue)) / 86_400_000);
  return days > 0 ? days : 0;
}

/**
 * A quotation is one sheet: no number to quote back, no billing line beside
 * the totals, and the three signatures that close it. Its layout is scoped
 * under .doc-sheet--quote in print.css so the other papers keep theirs.
 */
export function buildQuoteSheet(quote, { client = null } = {}) {
  const subtotal = quote.subtotal ?? (quote.items || [])
    .reduce((sum, it) => sum + Math.round(it.quantity * it.unitPrice), 0);
  const grand = quote.total ?? subtotal - (quote.discount || 0);

  const days = validityDays(quote.issueDate, quote.validUntil);

  // Luma signs first, then the sales manager, then the client. The client's
  // line carries the company's name, which is who it signs for.
  const signers = [
    { role: 'توقيع شركة لوما', name: '', label: '' },
    { role: 'مدير المبيعات', name: salesManagerName(), label: '' },
    { role: 'توقيع العميل', name: quote.clientName || '', label: '' }
  ];

  return sheet(
    sheetHeader({
      title: 'عرض سعر',
      date: quote.issueDate,
      meta: [['صالح لمدة', days
        ? `${days} أيام`
        : (quote.validUntil ? formatDate(quote.validUntil) : '')]],
      party: {
        label: 'مقدّم إلى',
        name: quote.clientName,
        lines: [client?.contactPerson, client?.phone]
      }
    }),
    `
      ${quote.subject || quote.intro ? `<p class="doc-lead">
        ${quote.subject ? `<strong>${esc(quote.subject)}</strong>` : ''}
        ${quote.subject && quote.intro ? '<br>' : ''}${esc(quote.intro || '')}</p>` : ''}

      ${quote.services?.length
        ? section(`نطاق الخدمات المقدّمة من ${company.agencyName}`, list(quote.services, { columns: true }))
        : ''}

      ${section('العرض المالي', `
        ${itemsTable(quote.items, { quantityLabel: 'المدة', quantityUnit: 'شهور', unitPriceLabel: 'سعر الاشتراك' })}
        <div class="doc-summary">
          <div class="doc-summary__note"></div>
          <div class="doc-totals">
            ${quote.discount ? total('المجموع', formatMinor(subtotal)) : ''}
            ${quote.discount ? total('الخصم', formatMinor(quote.discount)) : ''}
            ${total('الإجمالي', formatMinor(grand), true)}
          </div>
        </div>`)}

      ${quote.terms?.length ? section('الشروط والأحكام', list(quote.terms)) : ''}

      <div class="doc-closing">
        <p class="doc-lead" style="margin:4px 0 0">مع خالص الاحترام والتقدير،</p>
        ${signatures(signers)}
      </div>
    `,
    sheetFooter({ payment: true }),
    { variant: 'quote' }
  );
}

/* ------------------------------------------------- employment contract */

const PROBATION = {
  1: 'الشهر الأول',
  2: 'الشهران الأولان',
  3: 'الأشهر الثلاثة الأولى',
  6: 'الأشهر الستة الأولى'
};

/** The contract's end: one calendar year from the start, less a day. */
function oneYearFrom(start) {
  const date = new Date(start);
  if (Number.isNaN(date.getTime())) return null;
  date.setFullYear(date.getFullYear() + 1);
  date.setDate(date.getDate() - 1);
  return date;
}

/**
 * Employment contract, built from the company's own template.
 *
 * The clauses are the template's, word for word where the template was
 * consistent, with the blanks filled from the form. Two places it was not,
 * and the generated contract corrects them rather than reproducing them:
 *
 *   - Clause four ended the term "بانتهاء السنة المالية في 1 حزيران الأول من
 *     نفس السنة تاريخ العقد", which names a date and contradicts "سنة واحدة
 *     ميلادية" before it. It now states the actual end date, a year from the
 *     start.
 *   - Clause thirteen counted "مقدمة وأربعة عشر بنداً" while the closing line
 *     counted thirteen. There are thirteen.
 */
export function buildEmploymentContractSheet(d) {
  const c = company;
  const start = d.startDate ? new Date(d.startDate) : null;
  const end = start ? oneYearFrom(start) : null;
  const probation = PROBATION[d.probationMonths] || `أول ${d.probationMonths} أشهر`;
  const blank = (value, width = '9em') => value
    ? `<strong>${esc(value)}</strong>`
    : `<span style="display:inline-block;min-width:${width};border-bottom:1px dotted #8A909C"></span>`;

  const clause = (n, title, body) => `
    <div class="doc-clause">
      <div class="doc-clause__head"><span>البند ${esc(n)}</span>${title ? ` — ${esc(title)}` : ''}</div>
      ${body}
    </div>`;

  return sheet(
    sheetHeader({
      title: 'عقد عمل',
      date: d.contractDate || new Date(),
      dateLabel: 'تاريخ العقد',
      meta: [['تاريخ المباشرة', start ? formatDate(start) : '']],
      party: {
        label: 'الطرف الثاني — العامل',
        name: d.employeeName,
        lines: [d.jobTitle, d.nationalId ? `الرقم الوطني ${d.nationalId}` : '']
      }
    }),
    `
      <section class="doc-section">
        <div class="doc-section__title">أطراف العقد</div>
        <p class="doc-lead" style="margin-bottom:8px">
          <strong>الطرف الأول (صاحب العمل):</strong> ${esc(c.legalName)}،
          ممثَّلة بالسيد ${blank(c.representativeName, '12em')} بصفته ${esc(c.representativeTitle)}،
          وعنوانها ${esc(c.address)}.
        </p>
        <p class="doc-lead" style="margin-bottom:8px">
          <strong>الطرف الثاني (العامل):</strong> ${blank(d.employeeName, '12em')}،
          من الجنسية (${blank(d.nationality)})، ويحمل رقماً وطنياً (${blank(d.nationalId, '10em')})،
          مكان الولادة (${blank(d.birthPlace)})، تاريخ الميلاد (${blank(d.birthDate ? formatDate(d.birthDate) : '')}).
        </p>
        <p class="doc-lead" style="margin-bottom:0">
          إن الطرف الأول يملك ${esc(c.legalName)} في ${esc(c.address)}، والطرف الثاني لديه المؤهلات
          التي تؤهله للعمل بوظيفة (${blank(d.jobTitle, '10em')}). فقد اتفق الطرفان وهما بكامل الأهلية
          من أجل التعاقد على ما يلي:
        </p>
      </section>

      ${clause('الأول', 'طبيعة العمل', `<p>
        موافقة الطرف الثاني على العمل تحت إدارة الطرف الأول وإشرافه، أو بإشراف النائب عنه، وفقاً لشروط
        عقد العمل هذا في وظيفة (${blank(d.jobTitle, '8em')}) أو أي عمل آخر يكلَّف به بشرط ألا يختلف بشكل
        جوهري عن المهام المكلَّف بها، وذلك وفق ما تقتضيه ضرورة العمل إذا ارتأى الطرف الأول ذلك ووافق
        الطرف الثاني عليه، بما لا يخالف قانون العمل الأردني.</p>`)}

      ${clause('الثاني', 'فترة التجربة', `<p>
        تكون ${esc(probation)} فترة اختبار يكون فيها العامل تحت التجربة، فإذا ثبت للطرف الأول أن الطرف
        الثاني غير مؤهل للعمل انتهت علاقة العمل بينهما وانفسخ العقد دون حاجة إلى إنذار العامل بشكل
        مسبق، ودون حصوله على تعويض أو مكافأة. ويملك الطرف الثاني الحق ذاته في ترك العمل إذا وجد أنه
        غير ملائم له، دون المطالبة بأي تعويضات قانونية أو مبالغ مالية لقاء فترة التجربة.</p>`)}

      ${clause('الثالث', 'المهام الإضافية', `<p>
        يجوز للطرف الأول تكليف الطرف الثاني بمهام وأعمال إضافية بشرط ألا تتعارض مع الإمكانيات
        والقدرات التي يمتلكها، وألا تختلف بشكل جوهري عن المهمة المذكورة في عقد العمل، وألا يكون
        في ذلك إجحاف بحق الطرف الثاني.</p>`)}

      ${clause('الرابع', 'مدة العقد', `<p>
        مدة هذا العقد سنة واحدة ميلادية، تبدأ من تاريخ مباشرة الطرف الثاني للعمل لدى الطرف الأول
        في ${blank(start ? formatDate(start) : '')}، وتنتهي في ${blank(end ? formatDate(end) : '')}.</p>`)}

      ${clause('الخامس', 'الأجر', `<p>
        يدفع الطرف الأول للطرف الثاني راتباً شهرياً وقدره: رقماً (${blank(d.salary ? `${d.salary} دينار أردني` : '', '7em')})،
        كتابةً (${blank(d.salaryWords, '16em')}).
        وكل عمل إضافي أو مهام إضافية يكلّف بها الطرف الأول الطرف الثاني تكون خاضعة لأحكام قانون
        العمل الأردني، ويُتفق عليها مسبقاً بموجب كتاب رسمي.</p>`)}

      ${clause('السادس', 'ساعات العمل', `<p>
        يبدأ الدوام الساعة ${esc(d.workStart || 'التاسعة صباحاً')} وينتهي الساعة
        ${esc(d.workEnd || 'السادسة مساءً')}، بحيث لا تتجاوز ساعات العمل الرسمي
        ${esc(String(d.dailyHours || 8))} ساعات عمل يومياً، تتخللها ساعة استراحة متواصلة أو متقطعة
        حسب ما يراه المسؤول المباشر مناسباً، ويجوز للطرف الأول تعديل ساعات الدوام وفق الحاجة.</p>`)}

      ${clause('السابع', 'الإجازات', `<p>
        يستحق الطرف الثاني إجازة سنوية مدفوعة الأجر مدتها ${esc(String(d.annualLeaveDays || 14))} يوماً
        عن كل سنة يقضيها في العمل، ويحق له الحصول عليها بشكل متصل أو متقطع بالتنسيق مع الطرف الأول.</p>`)}

      ${clause('الثامن', 'تعهدات الطرف الثاني', `<p>يتعهد الطرف الثاني للطرف الأول بما يلي:</p>${list([
        'أن يؤدي جميع الأعمال المكلَّف بها على قدر عالٍ من الدقة والاحترافية، ويولي هذه الوظيفة الاهتمام والعناية المناسبة.',
        'الالتزام بكامل القوانين والأنظمة المتبعة فنياً ومالياً وإدارياً، وتنفيذ كامل الإجراءات التي يمليها الطرف الأول.',
        'اتخاذ كامل إجراءات السلامة المهنية، واتباع الإجراءات الأمنية المعمول بها لدى الطرف الأول.',
        'الحفاظ على السرية التامة وعدم إفشاء أسرار العمل.',
        'تقديم التقارير الدورية عن سير العمل المكلَّف به.'
      ])}`)}

      ${clause('التاسع', 'العمل لدى الغير', `<p>
        لا يجوز للطرف الثاني أن يعمل لدى أي جهة أخرى، حتى خارج أوقات الدوام الرسمي، إلا بموافقة
        كتابية من الطرف الأول.</p>`)}

      ${clause('العاشر', 'صحة المعلومات', `<p>
        يقر الطرف الثاني ويتعهد بصحة المعلومات الواردة في سيرته الذاتية وشهاداته وجميع الأوراق التي
        عُيّن على أساسها في هذه الوظيفة، ويتعهد بالتبليغ عن أي تعديل في أرقام هواتفه أو مكان إقامته.</p>`)}

      ${clause('الحادي عشر', 'القانون الواجب التطبيق', `<p>
        يخضع هذا العقد لأحكام القوانين الأردنية وقانون العمل الأردني، خاصة فيما يتعلق بالعمل الإضافي
        والإجازات.</p>`)}

      ${clause('الثاني عشر', 'تسوية النزاعات', `<p>
        في حال نشوء أي نزاع عن هذا العقد، تكون محكمة صلح ${esc(c.city || 'عمان')} هي المحكمة المختصة
        بالنظر والفصل فيه.</p>`)}

      ${clause('الثالث عشر', 'نسخ العقد', `<p>
        حُرّر هذا العقد المؤلَّف من مقدمة وثلاثة عشر بنداً، بما فيها هذا البند، باللغة العربية وعلى
        نسختين، تسلّم كل طرف نسخة منه.</p>`)}

      <p class="doc-lead" style="margin-top:6px">
        تعهّد الطرفان بالموافقة على جميع بنود هذا العقد بعد قراءته جيداً وهما بكامل أهليتهما، وتمّ
        التوقيع على النسختين. حُرّر بتاريخ ${esc(formatDate(d.contractDate || new Date()))}.
      </p>

      ${signatures([
        { role: 'الطرف الأول', name: c.representativeName ? `${c.legalName} — ${c.representativeName}` : c.legalName },
        { role: 'الطرف الثاني', name: d.employeeName }
      ])}
    `,
    sheetFooter({ note: 'عقد عمل — نسخة من نسختين' })
  );
}

/* ------------------------------------------------ monthly client report */

/**
 * What was done for a client in one month: the number a client asks about
 * first (how much was delivered), then the work itself, what is still under
 * way, the advertising money if any passed through the agency, and the
 * account manager's notes.
 */
export function buildClientReportSheet(r) {
  const done = r.completed || [];
  const open = r.open || [];
  const ads = r.ads || [];

  return sheet(
    sheetHeader({
      title: 'تقرير شهري',
      dateLabel: 'تاريخ الإصدار',
      meta: [['عن شهر', r.monthLabel]],
      party: {
        label: 'مقدّم إلى',
        name: r.clientName,
        lines: [r.contactPerson, r.packageName]
      }
    }),
    `
      <p class="doc-lead">
        يسرّنا أن نضع بين أيديكم ملخّص ما أنجزه فريق ${esc(company.agencyName)} لحسابكم خلال
        شهر ${esc(r.monthLabel)}.
      </p>

      <div class="doc-stats">
        <div class="doc-stat"><div class="doc-stat__value">${done.length}</div>
          <div class="doc-stat__label">مهمة منجزة</div></div>
        <div class="doc-stat"><div class="doc-stat__value">${r.designs || 0}</div>
          <div class="doc-stat__label">تصميم</div></div>
        <div class="doc-stat"><div class="doc-stat__value">${r.videos || 0}</div>
          <div class="doc-stat__label">فيديو</div></div>
        <div class="doc-stat"><div class="doc-stat__value">${open.length}</div>
          <div class="doc-stat__label">قيد التنفيذ</div></div>
      </div>

      ${section('الأعمال المنجزة', done.length ? `
        <table class="doc-table">
          <thead><tr><th>العمل</th><th>النوع</th><th>المخرجات</th><th class="doc-date">تاريخ الإنجاز</th></tr></thead>
          <tbody>${done.map((t) => `
            <tr>
              <td>${esc(t.title)}</td>
              <td>${esc(t.typeLabel || '—')}</td>
              <td>${esc(t.output || '—')}</td>
              <td class="doc-date">${esc(t.doneLabel || '—')}</td>
            </tr>`).join('')}
          </tbody>
        </table>` : '<div class="doc-box">لم تُسجَّل أعمال منجزة خلال هذا الشهر.</div>')}

      ${open.length ? section('قيد التنفيذ', list(open.map((t) =>
        t.dueLabel ? `${t.title} — الموعد ${t.dueLabel}` : t.title))) : ''}

      ${ads.length ? section('الإعلانات الممولة', `
        <table class="doc-table">
          <thead><tr><th>المنصة</th><th class="num">المستلم</th><th class="num">المصروف</th><th class="num">المتبقي</th></tr></thead>
          <tbody>${ads.map((a) => `
            <tr>
              <td>${esc(a.platformLabel)}</td>
              <td class="num">${esc(formatMinor(a.received))}</td>
              <td class="num">${esc(formatMinor(a.spent || 0))}</td>
              <td class="num">${esc(formatMinor((a.received || 0) - (a.spent || 0)))}</td>
            </tr>`).join('')}
          </tbody>
        </table>`) : ''}

      ${r.notes ? section('ملاحظات وتوصيات', `<div class="doc-box">${esc(r.notes)}</div>`) : ''}

      ${signatures([
        { role: 'مدير الحساب', name: r.managerName || '' },
        { role: company.agencyName, name: '' }
      ])}
    `,
    sheetFooter()
  );
}

/* --------------------------------------------------- package & schedule */

/**
 * A client's package for one month: what the contract promises, what was
 * delivered against it and what is left — the page a client is sent to see
 * that the month was kept.
 *
 * @param {object} r
 * @param {string} r.clientName
 * @param {string} r.monthLabel
 * @param {string} [r.packageName]
 * @param {Array<{label:string, quota:number, done:number}>} r.lines
 * @param {Array<{date:string, type:string, title:string, detail:string, by:string}>} r.delivered
 * @param {Array<{date:string, type:string, title:string}>} r.pending
 * @param {string} [r.managerName]
 */
export function buildPackageReportSheet(r) {
  const lines = r.lines || [];
  const delivered = r.delivered || [];
  const pending = r.pending || [];
  const pct = (l) => (l.quota ? Math.min(100, Math.round((l.done / l.quota) * 100)) : 0);

  return sheet(
    sheetHeader({
      title: 'تقرير الباقة الشهري',
      dateLabel: 'تاريخ الإصدار',
      meta: [['عن شهر', r.monthLabel]],
      party: { label: 'مقدّم إلى', name: r.clientName, lines: [r.contactPerson, r.packageName] }
    }),
    `
      <p class="doc-lead">
        ملخّص ما نُفِّذ من باقة ${esc(r.clientName)} خلال شهر ${esc(r.monthLabel)}، مقارنةً بما تنصّ عليه الباقة.
      </p>

      <div class="doc-stats">
        ${lines.map((l) => `
          <div class="doc-stat">
            <div class="doc-stat__value">${l.done}<span class="doc-stat__of"> / ${l.quota || '—'}</span></div>
            <div class="doc-stat__label">${esc(l.label)}</div>
          </div>`).join('')}
      </div>

      ${section('الباقة مقابل المنجز', `
        <table class="doc-table">
          <thead><tr><th>البند</th><th class="num">في الباقة</th><th class="num">المنجز</th>
            <th class="num">المتبقي</th><th class="num">نسبة الإنجاز</th></tr></thead>
          <tbody>${lines.map((l) => `
            <tr>
              <td>${esc(l.label)}</td>
              <td class="num">${l.quota || '—'}</td>
              <td class="num">${l.done}</td>
              <td class="num">${l.quota ? Math.max(0, l.quota - l.done) : '—'}</td>
              <td class="num">${l.quota ? `${pct(l)}%` : '—'}</td>
            </tr>`).join('')}
          </tbody>
        </table>`)}

      ${section('ما تم إنجازه', delivered.length ? `
        <table class="doc-table">
          <thead><tr><th class="doc-date">التاريخ</th><th>النوع</th><th>العمل</th><th>التفاصيل</th><th>المنفّذ</th></tr></thead>
          <tbody>${delivered.map((d) => `
            <tr>
              <td class="doc-date">${esc(d.date)}</td>
              <td>${esc(d.type)}</td>
              <td>${esc(d.title)}</td>
              <td>${esc(d.detail || '—')}</td>
              <td>${esc(d.by || '—')}</td>
            </tr>`).join('')}
          </tbody>
        </table>` : '<div class="doc-box">لم يُسجَّل عمل منجز لهذا الشهر بعد.</div>')}

      ${pending.length ? section('لم يتم بعد', list(pending.map((p) =>
        `${p.type} — ${p.title}${p.date ? ` (الموعد ${p.date})` : ''}`))) : ''}

      ${signatures([
        { role: 'مدير الحساب', name: r.managerName || '' },
        { role: 'العميل', name: r.clientName }
      ])}
    `,
    sheetFooter({ stamp: false })
  );
}

/**
 * A client's publishing schedule for a month: one row per planned publish,
 * in date order, for the client to see and approve what goes out when.
 *
 * @param {object} r
 * @param {string} r.clientName
 * @param {string} r.monthLabel
 * @param {Array<{date:string, day:string, content:string, platforms:string, status:string}>} r.rows
 */
export function buildPublishingScheduleSheet(r) {
  const rows = r.rows || [];
  return sheet(
    sheetHeader({
      title: 'جدول النشر',
      dateLabel: 'تاريخ الإصدار',
      meta: [['عن شهر', r.monthLabel]],
      party: { label: 'العميل', name: r.clientName || 'كل العملاء', lines: [] }
    }),
    `
      ${rows.length ? `
        <table class="doc-table doc-table--schedule">
          <thead><tr><th class="doc-date">التاريخ</th><th>اليوم</th>${r.showClient ? '<th>العميل</th>' : ''}
            <th>المحتوى</th><th>المنصات</th><th>الحالة</th></tr></thead>
          <tbody>${rows.map((row) => `
            <tr>
              <td class="doc-date">${esc(row.date)}</td>
              <td>${esc(row.day)}</td>
              ${r.showClient ? `<td>${esc(row.client || '—')}</td>` : ''}
              <td>${esc(row.content)}</td>
              <td>${esc(row.platforms || '—')}</td>
              <td>${esc(row.status)}</td>
            </tr>`).join('')}
          </tbody>
        </table>` : '<div class="doc-box">لا يوجد نشر مجدول لهذا الشهر.</div>'}

      <p class="doc-lead" style="margin-top:18px">
        مواعيد النشر تقريبية وقد تتغيّر بالاتفاق. يُرجى مراجعة الجدول وإبلاغ مدير الحساب بأي ملاحظات.
      </p>
    `,
    sheetFooter({ stamp: false })
  );
}

/* ---------------------------------------------------------- payroll paper */

/**
 * سند استلام راتب — an employee's signed receipt for one month's pay.
 *
 * Laid out to fit one A4 page: who, which month, every addition and every
 * deduction (advances among them, so an advance being recovered is on the
 * paper the employee signs), the net in figures and in words, how it was
 * paid, and two signatures.
 *
 * Amounts are dinars (numbers, not minor units). A blank amount prints as 0;
 * a blank name or ID prints as a line to write on.
 */
export function buildSalaryReceiptSheet(d) {
  const n = (v) => Math.max(0, Number(v) || 0);
  const money = (v) => n(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const additions = [
    ['بدل بنزين / مواصلات', d.transport],
    ['مكافأة / حافز', d.bonus],
    ['ساعات عمل إضافية', d.overtime],
    ['بدلات أخرى', d.otherAllowances]
  ];
  const deductions = [
    ['السلف المستقطعة', d.advances],
    ['غياب', d.absence],
    ['خصم الضمان الاجتماعي', d.socialSecurity],
    ['خصومات أخرى', d.otherDeductions]
  ];
  const gross = n(d.basic) + additions.reduce((s, [, v]) => s + n(v), 0);
  const deducted = deductions.reduce((s, [, v]) => s + n(v), 0);
  const net = Math.max(0, gross - deducted);
  const words = d.netWords || '';

  const amountRows = (rows) => rows.map(([label, value]) => `
    <tr><td>${esc(label)}</td><td class="num">${money(value)}</td></tr>`).join('');

  return sheet(
    sheetHeader({
      title: 'سند استلام راتب',
      dateLabel: 'تاريخ الاستلام',
      date: d.receivedOn || new Date(),
      meta: [['عن شهر', d.monthLabel]],
      party: { label: 'الموظف', name: d.employeeName || '', lines: [d.jobTitle] }
    }),
    `
      <p class="doc-lead doc-lead--tight">
        أقرّ أنا الموظف/ة ${inlineFill(d.employeeName, '12em')}، الرقم الوطني ${inlineFill(d.nationalId, '9em')}،
        المسمى الوظيفي ${inlineFill(d.jobTitle, '9em')}، بأنني استلمت من ${esc(company.legalName || company.agencyName)}
        راتبي المستحق عن شهر ${inlineFill(d.monthLabel, '7em')} وفق التفصيل التالي:
      </p>

      <div class="doc-pay">
        <table class="doc-table doc-table--compact">
          <thead><tr><th>الاستحقاقات</th><th class="num">المبلغ (د.أ)</th></tr></thead>
          <tbody>
            <tr><td><strong>الراتب الأساسي</strong></td><td class="num"><strong>${money(d.basic)}</strong></td></tr>
            ${amountRows(additions)}
            <tr class="doc-table__sum"><td>إجمالي الاستحقاقات</td><td class="num">${money(gross)}</td></tr>
          </tbody>
        </table>
        <table class="doc-table doc-table--compact">
          <thead><tr><th>الاقتطاعات</th><th class="num">المبلغ (د.أ)</th></tr></thead>
          <tbody>
            ${amountRows(deductions)}
            <tr class="doc-table__sum"><td>إجمالي الاقتطاعات</td><td class="num">${money(deducted)}</td></tr>
          </tbody>
        </table>
      </div>

      <div class="doc-net">
        <div class="doc-net__label">صافي المبلغ المستلم</div>
        <div class="doc-net__value">${money(net)} <span>دينار أردني</span></div>
      </div>
      <div class="doc-fill doc-fill--full">
        <span class="doc-fill__k">المبلغ كتابةً</span>
        <span class="doc-fill__v">${esc(words ? `${words} فقط لا غير` : '')}</span>
      </div>

      ${d.advanceNote ? `<div class="doc-box doc-box--note">${esc(d.advanceNote)}</div>` : ''}

      <div class="doc-fill doc-fill--full">
        <span class="doc-fill__k">طريقة تسليم الراتب</span>
        <span class="doc-checks">
          ${checkBox('نقداً', d.method === 'cash')}
          ${checkBox('تحويل بنكي', d.method === 'bank')}
          ${checkBox('كليك CliQ', d.method === 'cliq')}
        </span>
      </div>

      <p class="doc-lead doc-lead--tight">
        <strong>إقرار بالاستلام:</strong> أقرّ بأنني استلمت المبلغ المذكور أعلاه كاملاً، وأنه لا يوجد لي أي مستحقات
        أخرى عن الشهر المذكور سوى ما ورد في هذا السند.
      </p>

      ${signatures([
        { role: 'الموظف', name: d.employeeName || '' },
        { role: 'المحاسب', name: d.issuerName || '' }
      ])}
    `,
    // No "صادر عن … بتاريخ" stamp on the receipt: the date it was received is on the page.
    sheetFooter({ stamp: false }),
    { variant: 'receipt' }
  );
}

/* ---------------------------------------------------------- rendering */

function stage(html) {
  const host = document.createElement('div');
  host.className = 'pdf-stage print-root';
  host.innerHTML = html;
  document.body.append(host);
  return host;
}

async function ensureLibs() {
  const missing = [];
  if (!window.html2canvas) missing.push('html2canvas');
  if (!window.jspdf?.jsPDF) missing.push('jsPDF');
  if (missing.length) throw new Error(`مكتبة ${missing.join(' و ')} غير محمّلة.`);
}

/**
 * Push any block that would straddle a page edge onto the next page.
 *
 * The PDF is one tall image cut into A4 slices, and the cut falls wherever
 * the 1123rd pixel falls — through the middle of a line of text, half on one
 * page and half on the next. A one-page invoice never noticed; a thirteen-
 * clause contract cuts three sentences in half. So before the image is taken,
 * every block that would cross an edge is moved down to start the next page
 * instead, with a margin so it does not sit against the cut.
 *
 * Blocks are measured one at a time, in order, because moving one moves every
 * block after it.
 */
export function paginate(sheetEl) {
  const PAGE = pageOf(sheetEl).height;
  // The same margin at the head of a continuation page and at its foot, so
  // every break leaves equal space on either side of it.
  const TOP = 44;
  const BOTTOM = 44;
  const USABLE = PAGE - TOP - BOTTOM;
  // A sheet that already fits on one page has nothing to cut. Moving its
  // footer up to the margin must not be what spills it onto a second page,
  // which is what happened to a full one-page quotation.
  const onePage = sheetEl.scrollHeight <= PAGE + 16;
  // The last page's foot keeps that same margin.
  const footer = sheetEl.querySelector('.doc-sheet__footer');
  if (footer) footer.style.paddingBottom = `${BOTTOM}px`;
  if (onePage) {
    if (footer && sheetEl.scrollHeight > PAGE + 16) footer.style.paddingBottom = '';
    return;
  }

  const atoms = sheetEl.querySelectorAll([
    '.doc-lead', '.doc-clause', '.doc-section__title', '.doc-box', '.doc-row',
    '.doc-list li', '.doc-table thead', '.doc-table tbody tr', '.doc-totals__row',
    '.doc-stats', '.doc-summary', '.doc-closing', '.doc-signatures', '.doc-figure', '.doc-sheet__footer'
  ].join(','));

  const origin = sheetEl.getBoundingClientRect().top;
  for (const el of atoms) {
    // A clause or a list is measured as a whole only if it fits on a page;
    // longer ones are left to their own rows and lines.
    if (el.closest('.doc-clause') && el !== el.closest('.doc-clause') &&
        el.closest('.doc-clause').dataset.moved) continue;

    const box = el.getBoundingClientRect();
    const top = box.top - origin;
    const bottom = box.bottom - origin;
    const height = bottom - top;
    if (height <= 0 || height > USABLE) continue;

    const page = Math.floor(top / PAGE);
    // Already inside the page's margins: TOP from its head, BOTTOM from its foot.
    if (top >= page * PAGE + TOP && bottom <= (page + 1) * PAGE - BOTTOM) continue;

    // A block that starts in the head margin moves down to the margin's edge;
    // one that runs past the foot margin moves to the next page's head.
    const push = top < page * PAGE + TOP
      ? page * PAGE + TOP - top
      : (page + 1) * PAGE + TOP - top;
    // A table's first row never leaves its header and heading behind: the
    // whole section moves instead, as long as it is short enough to.
    const lead = el.matches('tbody tr:first-child')
      ? [el.closest('.doc-section'), el.closest('table')].find((box) =>
          box && box.getBoundingClientRect().height <= USABLE)
      : null;
    if (lead) {
      const leadTop = lead.getBoundingClientRect().top - origin;
      const shift = (Math.floor(leadTop / PAGE) + 1) * PAGE + TOP - leadTop;
      lead.style.marginTop = `${(parseFloat(getComputedStyle(lead).marginTop) || 0) + shift}px`;
    } else if (el.matches('tr')) {
      const spacer = document.createElement('tr');
      spacer.innerHTML = `<td colspan="${el.children.length}" style="height:${push}px;padding:0;border:0"></td>`;
      el.before(spacer);
    } else {
      el.style.marginTop = `${(parseFloat(getComputedStyle(el).marginTop) || 0) + push}px`;
      if (el.matches('.doc-clause')) el.dataset.moved = '1';
    }
  }

  // An orphaned section heading — last thing on a page, its content on the
  // next — is pushed after the fact, now that the content's position is known.
  for (const title of sheetEl.querySelectorAll('.doc-section__title')) {
    const top = title.getBoundingClientRect().top - origin;
    const next = title.nextElementSibling;
    if (!next) continue;
    const nextTop = next.getBoundingClientRect().top - origin;
    if (Math.floor(top / PAGE) !== Math.floor(nextTop / PAGE)) {
      const push = Math.ceil(top / PAGE) * PAGE + TOP - top;
      title.style.marginTop = `${push}px`;
    }
  }

  // Stretch the sheet to whole pages, so the footer — the body grows to fill
  // the space above it — sits at the foot of the last page rather than
  // wherever the content happened to stop. The 16px allowance matches the
  // blank strip downloadPdf already declines to make a page of.
  const pages = Math.max(1, Math.ceil((sheetEl.scrollHeight - 16) / PAGE));
  sheetEl.style.minHeight = `${pages * PAGE}px`;
}

/**
 * Rasterise a `.doc-sheet` into a multi-page A4 PDF and download it — on its
 * side when the sheet is `.doc-sheet--landscape`.
 * @param {string} html     markup from one of the build*Sheet helpers
 * @param {string} fileName without extension
 */
export async function downloadPdf(html, fileName = 'luma-document') {
  await primeCompanyProfile();
  const host = stage(html);
  try {
    await ensureLibs();
    await document.fonts?.ready;
    // The logo is not on any screen of the app, so its first read happens
    // here, and the snapshot below is taken at once. Wait for every image, or
    // the mark comes out of the PDF empty.
    await Promise.all([...host.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));

    const sheetEl = host.querySelector('.doc-sheet');
    const page = pageOf(sheetEl);
    paginate(sheetEl);

    const canvas = await window.html2canvas(sheetEl, {
      scale: 2,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
      windowWidth: page.width
    });

    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({
      orientation: page === A4_LANDSCAPE ? 'landscape' : 'portrait', unit: 'pt', format: 'a4'
    });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const imgH = (canvas.height * pageW) / canvas.width;

    let remaining = imgH;
    let position = 0;
    const image = canvas.toDataURL('image/jpeg', 0.94);

    pdf.addImage(image, 'JPEG', 0, 0, pageW, imgH, undefined, 'FAST');
    remaining -= pageH;
    // What spills past the last page edge by less than the footer's own
    // bottom padding (26px ≈ 19pt) is blank paper, not a page.
    while (remaining > 12) {
      position -= pageH;
      pdf.addPage();
      pdf.addImage(image, 'JPEG', 0, position, pageW, imgH, undefined, 'FAST');
      remaining -= pageH;
    }

    pdf.setProperties({ title: fileName, creator: 'Luma Agency Management System' });
    pdf.save(`${fileName}.pdf`);
    return true;
  } catch (err) {
    console.error('[luma] PDF export failed', err);
    toastError('تعذّر إنشاء ملف PDF. سيتم فتح نافذة الطباعة بدلاً من ذلك.');
    printSheet(html);
    return false;
  } finally {
    host.remove();
  }
}

/**
 * Native print path. Produces selectable (vector) Arabic text — the highest
 * quality output — at the cost of going through the browser's print dialog.
 */
export function printSheet(html) {
  const host = stage(html);
  host.classList.remove('pdf-stage');
  document.body.classList.add('is-printing');
  toastInfo('اختر "حفظ كملف PDF" من نافذة الطباعة.');

  // Chrome prints its date, the page address and the page count in the page's
  // margin. A quotation sets its own spacing inside the sheet, so it asks for
  // a page with no margin, and the browser has nowhere to put them. The same
  // holds for the monthly scope of services, which is one sheet too.
  let pageStyle = null;
  if (host.querySelector('.doc-sheet--quote, .doc-sheet--scope, .doc-sheet--receipt')) {
    pageStyle = document.createElement('style');
    pageStyle.textContent = '@page { size: A4; margin: 0; }';
    document.head.append(pageStyle);
  } else if (host.querySelector('.doc-sheet--landscape')) {
    // A wide report goes to the printer on its side, like its PDF.
    pageStyle = document.createElement('style');
    pageStyle.textContent = '@page { size: A4 landscape; margin: 10mm; }';
    document.head.append(pageStyle);
  }

  const cleanup = () => {
    document.body.classList.remove('is-printing');
    host.remove();
    pageStyle?.remove();
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);

  setTimeout(() => {
    window.print();
    setTimeout(cleanup, 1500);
  }, 220);
}

/* ------------------------------------------------------------- CSV --- */

/**
 * Export rows to CSV. A UTF-8 BOM is prepended so Excel on Windows opens the
 * Arabic text correctly instead of showing mojibake.
 */
export function downloadCsv(rows, fileName = 'luma-export', headers = null) {
  if (!rows?.length) { toastError('لا توجد بيانات للتصدير.'); return; }

  const cols = headers || Object.keys(rows[0]);
  const cell = (value) => {
    const str = value === null || value === undefined ? '' : String(value);
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };

  const csv = [
    cols.map(cell).join(','),
    ...rows.map((r) => cols.map((c) => cell(Array.isArray(r) ? r[cols.indexOf(c)] : r[c])).join(','))
  ].join('\r\n');

  const blob = new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), {
    href: url, download: `${fileName}.csv`
  });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export { REQUEST_TYPES, STATUS_META, formatDuration };
