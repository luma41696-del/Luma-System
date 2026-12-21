/**
 * Official papers, gathered where documents live: the ready-made and saved
 * quotations, invoices, client contracts, employment contracts, termination
 * notices, training certificates, blank job applications and monthly client
 * reports.
 *
 * Every saved paper can be printed or exported as a PDF. Quotations and
 * contracts can be edited, and removed where the record allows it (see the
 * delete callables in functions/finance). Invoices cannot be edited or removed:
 * they are the accounts, and the database refuses writes to them from the
 * browser. A wrong invoice is cancelled on the finance page and reissued.
 */

import { session } from './auth.js';
import { can, JOB_ROLES } from './permissions.js';
import {
  $, esc, attr, refreshIcons, render as mount, emptyState, setBusy, on
} from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, query, where, orderBy, limit, onSnapshot, getOne, getMany, getDirectory, callFn
} from './utils/api.js';
import { formatMinor, toDateInput, dayKey, monthTitle } from './utils/format.js';
import { dinarsInWords } from './utils/arabic-words.js';
import { clientTasksQuery } from './utils/task-model.js';
import {
  buildInvoiceSheet, buildContractSheet, buildQuoteSheet, buildTerminationSheet,
  buildTrainingCertificateSheet, buildJobApplicationSheet, buildSalaryReceiptSheet,
  primeCompanyProfile, downloadPdf, printSheet
} from './utils/pdf.js';
import {
  openQuoteModal, openContractModal, openInvoiceModal, READY_QUOTE,
  QUOTE_STATUS, INVOICE_STATUS, BILLING_CYCLES
} from './finance.js';

const KIND = {
  quote:    { ar: 'عرض سعر',  icon: 'file-text' },
  invoice:  { ar: 'فاتورة',   icon: 'receipt' },
  contract: { ar: 'عقد عميل', icon: 'file-signature' }
};

export async function renderPapers(container, ctx) {
  const canFinance = can(session.claims, 'finance.view');
  const canManage = can(session.claims, 'finance.manage');
  const canEmployment = can(session.claims, 'employees.edit');
  const canPayslip = canEmployment || can(session.claims, 'finance.payroll');
  const canReport = can(session.claims, 'clients.view');
  const canDelete = can(session.claims, 'papers.delete');
  const canRequests = can(session.claims, 'documents.view');

  // What this person may make. The saved list below is shown to whoever may
  // read the finance records; each maker needs its own permission.
  const makers = [
    canManage && { key: 'ready-quote', icon: 'sparkles', title: 'عرض سعر جاهز', badge: 'جاهز',
      text: 'نطاق خدمات شهرية جاهز. اختر العميل وعدّل ما تريد قبل الحفظ.' },
    canManage && { key: 'quote', icon: 'file-text', title: 'عرض سعر جديد',
      text: 'عرض سعر يُكتب من الصفر.' },
    canManage && { key: 'contract', icon: 'file-signature', title: 'عقد عميل',
      text: 'باقة خدمات بمدة ودورة دفع.' },
    canManage && { key: 'invoice', icon: 'receipt', title: 'فاتورة',
      text: 'فاتورة لعميل بالبنود.' },
    canEmployment && { key: 'employment', icon: 'user-check', title: 'عقد عمل لموظف',
      text: 'يُعبّأ من بيانات الموظف، ويُطبع أو يُصدَّر PDF.' },
    canEmployment && { key: 'termination', icon: 'user-x', title: 'كتاب إنهاء خدمات',
      text: 'إشعار لموظف بإنهاء خدماته، مع تاريخ اعتبار الإنهاء.' },
    canPayslip && { key: 'salary-receipt', icon: 'wallet', title: 'سند استلام راتب',
      text: 'الراتب والبدلات والسلف المستقطعة على ورقة واحدة يوقّعها الموظف.' },
    canEmployment && { key: 'certificate', icon: 'award', title: 'شهادة إتمام تدريب',
      text: 'شهادة لمتدرّب بمحاور البرنامج وساعاته وفترته.' },
    canEmployment && { key: 'job-application', icon: 'clipboard-list', title: 'نموذج طلب توظيف',
      text: 'نموذج فارغ يُطبع ويُعبّأ باليد للمتقدمين.' },
    canReport && { key: 'report', icon: 'bar-chart-3', title: 'تقرير شهري لعميل',
      text: 'ملخص أعمال العميل لشهر محدد.' }
  ].filter(Boolean);

  const [clients, directory, officialDoc] = await Promise.all([
    getMany(query(col('clients'), orderBy('name'), limit(300))).catch(() => []),
    getDirectory().catch(() => []),
    getOne('settings', 'officialPapers').catch(() => null)
  ]);

  // Designs adopted as official papers (مصمم الأوراق). One that stands in for
  // a built-in paper takes its card; the rest are papers of their own.
  const official = Object.entries(officialDoc?.items || {});
  for (const [designId, item] of official) {
    const m = item.replaces && makers.find((x) => x.key === item.replaces);
    if (m) Object.assign(m, { key: `design:${designId}`, original: item.replaces, title: item.title || m.title,
      badge: 'معتمد', text: 'تصميم معتمد من مصمم الأوراق. النموذج الأصلي متاح من داخله.' });
  }
  makers.push(...official.filter(([, item]) => !item.replaces).map(([designId, item]) => ({
    key: `design:${designId}`, icon: item.icon || 'file-badge', title: item.title || 'مستند رسمي',
    badge: 'معتمد', text: 'مستند رسمي من مصمم الأوراق.'
  })));
  makers.push({ key: 'designer', icon: 'pen-tool', title: 'مصمم الأوراق', badge: 'جديد',
    text: 'صمّم ورقة بحرية مثل كانفا، واحفظها أو اعتمدها مستنداً رسمياً.' });
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  const clientOf = (id) => clients.find((c) => c.id === id) || null;

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">المستندات والطلبات</div>
          <div class="page-head__sub">الأوراق الرسمية: عروض الأسعار والفواتير والعقود والتقارير</div>
        </div>
      </div>

      <div class="tabs mb-4">
        ${canRequests ? '<a class="tab" href="#/documents">الطلبات</a>' : ''}
        <a class="tab is-active" href="#/documents?tab=papers">الأوراق الرسمية</a>
      </div>

      ${makers.length ? `
        <div class="fw-700 mb-3">إنشاء ورقة جديدة</div>
        <div class="grid grid-4 mb-4" id="pp-make">
          ${makers.map((m) => `
            <button class="card" data-make="${attr(m.key)}" style="text-align:start;cursor:pointer">
              <span class="stat__icon" style="background:var(--bg-inset);color:var(--yellow)">
                <i data-lucide="${attr(m.icon)}"></i></span>
              <div class="fw-700 mt-3">${esc(m.title)}
                ${m.badge ? `<span class="badge badge--brand">${esc(m.badge)}</span>` : ''}</div>
              <div class="fs-xs text-muted">${esc(m.text)}</div>
            </button>`).join('')}
        </div>` : ''}

      ${canFinance ? `
        <div class="flex items-center justify-between gap-3 mb-3" style="flex-wrap:wrap">
          <div class="fw-700">الأوراق المحفوظة</div>
          <select class="select" id="pp-kind" aria-label="نوع الورقة">
            <option value="all">كل الأوراق</option>
            ${Object.entries(KIND).map(([k, v]) => `<option value="${k}">${esc(v.ar)}</option>`).join('')}
          </select>
        </div>
        <div id="pp-list">${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>` : ''}
    </div>`;

  refreshIcons(container);

  const unsubs = [];

  $('#pp-make', container)?.addEventListener('click', (e) => {
    const card = e.target.closest('[data-make]');
    if (card) make(card.dataset.make);
  });

  function make(key) {
    if (key === 'designer') { location.hash = '#/designer'; return; }
    if (key.startsWith('design:')) {
      const original = makers.find((m) => m.key === key)?.original;
      return import('./designer.js')
        .then((d) => d.openOfficialPaper(key.slice(7), { original: original ? () => make(original) : null }))
        .catch((err) => reportError(err, 'official paper'));
    }
    if (key === 'ready-quote') return openQuoteModal(clients, null, READY_QUOTE);
    if (key === 'quote') return openQuoteModal(clients);
    if (key === 'contract') return openContractModal(clients);
    if (key === 'invoice') return openInvoiceModal(clients);

    if (key === 'employment') {
      return pick({
        title: 'عقد عمل لموظف',
        label: 'الموظف',
        empty: 'لا يوجد موظفون بعد.',
        options: directory
          .filter((u) => u.status !== 'disabled')
          .sort((a, b) => (a.displayName || '').localeCompare(b.displayName || '', 'ar'))
          .map((u) => ({ value: u.id, label: u.displayName || u.username || u.id })),
        action: 'متابعة',
        onPick: async (uid) => {
          const profile = await getOne('users', uid);
          if (!profile) throw new Error('الموظف غير موجود.');
          const { openEmploymentContract } = await import('./employee-profile.js');
          await openEmploymentContract(profile);
        }
      });
    }

    if (key === 'termination') {
      return openFillPaper({
        title: 'كتاب إنهاء خدمات',
        fields: [
          { id: 'name', label: 'الموظف', type: 'select', full: true,
            options: staffOptions(directory) },
          { id: 'date', label: 'تاريخ الكتاب', type: 'date', value: toDateInput(new Date()) },
          { id: 'effective', label: 'اعتباراً من تاريخ', type: 'date' }
        ],
        build: (v) => buildTerminationSheet({
          employeeName: v.name, date: v.date, effectiveDate: v.effective
        }),
        file: 'luma-termination'
      });
    }

    if (key === 'salary-receipt') return openSalaryReceipt(directory);

    if (key === 'certificate') {
      return openFillPaper({
        title: 'شهادة إتمام تدريب',
        fields: [
          { id: 'name', label: 'اسم المتدرّب', full: true },
          { id: 'field', label: 'مجال البرنامج', value: 'التسويق والإعلان' },
          { id: 'hours', label: 'عدد الساعات التدريبية', type: 'number', ltr: true },
          { id: 'from', label: 'من تاريخ', type: 'date' },
          { id: 'to', label: 'إلى تاريخ', type: 'date' },
          { id: 'date', label: 'تاريخ الشهادة', type: 'date', value: toDateInput(new Date()) },
          { id: 'topics', label: 'محاور البرنامج (سطر لكل محور)', type: 'textarea', full: true,
            value: TRAINING_TOPICS.join('\n') }
        ],
        build: (v) => buildTrainingCertificateSheet({
          traineeName: v.name, field: v.field, hours: v.hours, from: v.from, to: v.to,
          date: v.date,
          topics: v.topics.split('\n').map((line) => line.trim()).filter(Boolean)
        }),
        file: 'luma-certificate'
      });
    }

    if (key === 'job-application') {
      return openFillPaper({
        title: 'نموذج طلب توظيف',
        note: 'نموذج فارغ بلا بيانات: يُطبع أو يُصدَّر، ويُعبّأ باليد.',
        fields: [],
        build: () => buildJobApplicationSheet(),
        file: 'luma-job-application'
      });
    }

    if (key === 'report') {
      return pick({
        title: 'تقرير شهري لعميل',
        label: 'العميل',
        empty: 'لا يوجد عملاء بعد.',
        options: clients.map((c) => ({ value: c.id, label: c.name || c.id })),
        action: 'متابعة',
        onPick: async (clientId) => {
          const client = clientOf(clientId);
          if (!client) throw new Error('العميل غير موجود.');
          const tasks = (await getMany(clientTasksQuery(client.id))).filter((t) => !t.deleted);
          const { openMonthlyReport } = await import('./client-profile.js');
          openMonthlyReport(client, tasks, people);
        }
      });
    }
  }

  if (!canFinance) return teardown;

  /* ----------------------------------------------------- saved papers list */

  const data = { quote: [], invoice: [], contract: [] };
  let shown = [];

  const today = toDateInput(new Date());

  function rowsOf() {
    const rows = [
      ...data.quote.map((q) => ({
        kind: 'quote', id: q.id, raw: q, clientId: q.clientId,
        number: q.quoteNo, party: q.clientName, date: q.issueDate, amount: q.total,
        status: QUOTE_STATUS[q.status] || QUOTE_STATUS.draft,
        editable: canManage,
        deletable: canDelete && ['draft', 'rejected'].includes(q.status)
      })),
      ...data.invoice.map((inv) => ({
        kind: 'invoice', id: inv.id, raw: inv, clientId: inv.clientId,
        number: inv.invoiceNo, party: inv.clientName, date: inv.issueDate, amount: inv.total,
        status: INVOICE_STATUS[inv.status] || { ar: inv.status || '—', badge: '' },
        editable: false,
        deletable: false
      })),
      ...data.contract.map((c) => ({
        kind: 'contract', id: c.id, raw: c, clientId: c.clientId,
        number: c.contractNo, party: c.clientName, date: c.startDate, amount: c.value,
        status: c.endDate && c.endDate < today
          ? { ar: 'منتهٍ', badge: 'danger' }
          : { ar: 'ساري', badge: 'success' },
        editable: canManage,
        deletable: canDelete
      }))
    ];
    return rows.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  }

  function paintList() {
    const list = $('#pp-list', container);
    if (!list) return;
    const kind = $('#pp-kind', container).value;
    shown = rowsOf().filter((r) => kind === 'all' || r.kind === kind);

    if (!shown.length) {
      mount(list, emptyState({
        icon: 'files', title: 'لا توجد أوراق بعد',
        text: canManage ? 'أنشئ أول ورقة من الأزرار في الأعلى.' : ''
      }));
      return;
    }

    list.innerHTML = `
      <div class="table-wrap">
        <table class="table">
          <thead><tr>
            <th>النوع</th><th>الرقم</th><th>الطرف</th><th>التاريخ</th>
            <th>المبلغ</th><th>الحالة</th><th></th>
          </tr></thead>
          <tbody>${shown.map((r) => `
            <tr>
              <td><span class="flex items-center gap-2">
                <i data-lucide="${attr(KIND[r.kind].icon)}" class="icon-sm"></i>${esc(KIND[r.kind].ar)}</span></td>
              <td class="is-strong ltr">${esc(r.number || '—')}</td>
              <td>${r.clientId
                ? `<a href="#/clients/${attr(r.clientId)}">${esc(r.party || '')}</a>`
                : esc(r.party || '—')}</td>
              <td class="num">${esc(r.date || '—')}</td>
              <td class="num fw-700">${esc(formatMinor(r.amount || 0))}</td>
              <td><span class="${r.status.badge ? `badge badge--${attr(r.status.badge)}` : 'badge'}">${esc(r.status.ar)}</span></td>
              <td>
                <div class="flex gap-1" style="justify-content:flex-end">
                  <button class="btn btn--ghost btn--icon btn--sm" data-pp="print"
                          data-kind="${attr(r.kind)}" data-id="${attr(r.id)}" title="طباعة">
                    <i data-lucide="printer"></i></button>
                  <button class="btn btn--ghost btn--icon btn--sm" data-pp="pdf"
                          data-kind="${attr(r.kind)}" data-id="${attr(r.id)}" title="تصدير PDF">
                    <i data-lucide="file-down"></i></button>
                  ${r.editable ? `
                    <button class="btn btn--ghost btn--icon btn--sm" data-pp="edit"
                            data-kind="${attr(r.kind)}" data-id="${attr(r.id)}" title="تعديل">
                      <i data-lucide="pencil"></i></button>` : ''}
                  ${r.deletable ? `
                    <button class="btn btn--ghost btn--icon btn--sm" data-pp="delete"
                            data-kind="${attr(r.kind)}" data-id="${attr(r.id)}" title="حذف">
                      <i data-lucide="trash-2"></i></button>` : ''}
                  ${r.kind === 'invoice' ? `
                    <a class="btn btn--ghost btn--icon btn--sm" href="#/finance/${attr(r.id)}" title="فتح الفاتورة">
                      <i data-lucide="external-link"></i></a>` : ''}
                </div>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
    refreshIcons(list);
  }

  async function sheetFor(paper) {
    await primeCompanyProfile();
    const client = clientOf(paper.clientId);
    if (paper.kind === 'quote') return buildQuoteSheet(paper.raw, { client });
    if (paper.kind === 'invoice') {
      const meta = INVOICE_STATUS[paper.raw.status] || {};
      return buildInvoiceSheet(paper.raw, {
        statusLabel: meta.ar || paper.raw.status,
        statusTone: meta.badge || 'neutral',
        client
      });
    }
    return buildContractSheet(paper.raw, {
      billingCycleLabel: BILLING_CYCLES[paper.raw.billingCycle] || paper.raw.billingCycle
    });
  }

  const listEl = $('#pp-list', container);
  unsubs.push(on(listEl, 'click', '[data-pp]', async (e, node) => {
    const paper = shown.find((r) => r.kind === node.dataset.kind && r.id === node.dataset.id);
    if (!paper) return;

    if (node.dataset.pp === 'edit') {
      if (paper.kind === 'quote') openQuoteModal(clients, paper.raw);
      else openContractModal(clients, paper.raw);
      return;
    }

    if (node.dataset.pp === 'delete') {
      const label = KIND[paper.kind].ar;
      const ok = await confirmDialog({
        title: `حذف ${label} نهائياً؟`,
        message: `سيُحذف ${label} ${paper.number || ''} ولا يمكن استرجاعه.`,
        confirmText: 'حذف نهائي',
        danger: true
      });
      if (!ok) return;
      setBusy(node, true);
      try {
        if (paper.kind === 'quote') await callFn('deleteQuote', { quoteId: paper.id });
        else await callFn('deleteContract', { contractId: paper.id });
        toastSuccess(`تم حذف ${label}.`);
      } catch (err) {
        reportError(err, 'paper-delete');
      } finally {
        setBusy(node, false);
      }
      return;
    }

    setBusy(node, true);
    try {
      const sheet = await sheetFor(paper);
      if (node.dataset.pp === 'print') printSheet(sheet);
      else await downloadPdf(sheet, `luma-${paper.kind}-${paper.number || paper.id.slice(0, 6)}`);
    } catch (err) {
      reportError(err, 'paper-export');
    } finally {
      setBusy(node, false);
    }
  }));

  $('#pp-kind', container).addEventListener('change', paintList);

  // Three archives, each read newest first, painted together.
  [
    ['quote', query(col('quotes'), orderBy('issueDate', 'desc'), limit(200))],
    ['invoice', query(col('invoices'), orderBy('issueDate', 'desc'), limit(200))],
    ['contract', query(col('contracts'), orderBy('startDate', 'desc'), limit(200))]
  ].forEach(([kind, q]) => unsubs.push(onSnapshot(q,
    (snap) => {
      data[kind] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      paintList();
    },
    (err) => mount($('#pp-list', container), emptyState({
      icon: 'shield-alert', title: 'تعذّر تحميل الأوراق', text: err.message
    }))
  )));

  function teardown() {
    unsubs.forEach((fn) => { try { fn(); } catch {} });
  }
  return teardown;
}

/* -------------------------------------------------------- salary receipt */

const RECEIPT_ADDITIONS = [
  ['basic', 'الراتب الأساسي'],
  ['transport', 'بدل بنزين / مواصلات'],
  ['bonus', 'مكافأة / عمولة'],
  ['overtime', 'ساعات إضافية'],
  ['otherAllowances', 'بدلات أخرى']
];
const RECEIPT_DEDUCTIONS = [
  ['advances', 'السلف المستقطعة'],
  ['absence', 'غياب'],
  ['socialSecurity', 'الضمان الاجتماعي'],
  ['otherDeductions', 'خصومات أخرى']
];

const monthName = (key) => {
  const [y, m] = String(key || '').split('-').map(Number);
  return y && m ? monthTitle(y, m - 1) : '';
};

/**
 * سند استلام راتب — filled from the month's payroll sheet when there is one
 * (and the person may read it), else from the salary on file. Every amount
 * stays editable; the net and its words follow the figures until someone
 * writes the words themselves. Nothing is saved: it is a paper to print and
 * sign.
 */
function openSalaryReceipt(directory) {
  const staff = directory
    .filter((u) => u.status !== 'disabled')
    .sort((a, b) => (a.displayName || '').localeCompare(b.displayName || '', 'ar'));
  if (!staff.length) { toastError('لا يوجد موظفون بعد.'); return; }

  // The accountant signs the receipt: prefilled from whoever holds that role.
  const accountant = staff.find((u) => (u.roles || []).includes('accountant'));

  const money = (id, label) => `
    <div class="field">
      <label class="field__label" for="sr-${id}">${esc(label)}</label>
      <input class="input ltr" id="sr-${id}" type="number" min="0" step="0.01" placeholder="0">
    </div>`;

  openModal({
    title: 'سند استلام راتب',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="sr-emp">الموظف</label>
          <select class="select" id="sr-emp">
            ${staff.map((u) => `<option value="${attr(u.id)}">${esc(u.displayName || u.username || u.id)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="sr-month">عن شهر</label>
          <input class="input ltr" id="sr-month" type="month" value="${attr(dayKey().slice(0, 7))}">
        </div>
        <div class="field">
          <label class="field__label" for="sr-job">المسمى الوظيفي</label>
          <input class="input" id="sr-job" maxlength="120">
        </div>
        <div class="field">
          <label class="field__label" for="sr-nid">الرقم الوطني</label>
          <input class="input ltr" id="sr-nid" maxlength="20" placeholder="يُترك فارغاً ليُكتب باليد">
        </div>
      </div>

      <div class="sr-source fs-xs text-muted mt-2" id="sr-source"></div>

      <div class="sr-cols mt-3">
        <div class="sr-col">
          <div class="sr-col__head sr-col__head--plus"><i data-lucide="plus-circle"></i> الاستحقاقات</div>
          ${RECEIPT_ADDITIONS.map(([id, label]) => money(id, label)).join('')}
        </div>
        <div class="sr-col">
          <div class="sr-col__head sr-col__head--minus"><i data-lucide="minus-circle"></i> الاقتطاعات</div>
          ${RECEIPT_DEDUCTIONS.map(([id, label]) => money(id, label)).join('')}
        </div>
      </div>

      <div class="sr-net mt-3">
        <span>صافي المبلغ المستلم</span>
        <strong class="num" id="sr-net">0.00</strong> <small>د.أ</small>
      </div>

      <div class="form-grid mt-3">
        <div class="field field--full">
          <label class="field__label" for="sr-words">المبلغ كتابةً</label>
          <input class="input" id="sr-words" maxlength="200">
        </div>
        <div class="field field--full">
          <label class="field__label" for="sr-note">ملاحظة السلف (تظهر في السند)</label>
          <textarea class="textarea" id="sr-note" rows="2" maxlength="400"></textarea>
        </div>
        <div class="field">
          <label class="field__label" for="sr-method">طريقة التسليم</label>
          <select class="select" id="sr-method">
            <option value="cash">نقداً</option>
            <option value="bank">تحويل بنكي</option>
            <option value="cliq">كليك CliQ</option>
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="sr-date">تاريخ الاستلام</label>
          <input class="input" id="sr-date" type="date" value="${attr(toDateInput(new Date()))}">
        </div>
        <div class="field">
          <label class="field__label" for="sr-issuer">المحاسب</label>
          <input class="input" id="sr-issuer" maxlength="120" value="${attr(accountant?.displayName || '')}">
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إغلاق</button>
      <button class="btn btn--secondary" id="sr-print"><i data-lucide="printer"></i> طباعة</button>
      <button class="btn btn--primary" id="sr-pdf"><i data-lucide="file-down"></i> تنزيل PDF</button>`,
    onMount: (api) => {
      refreshIcons(api.root);
      const num = (id) => Math.max(0, Number(api.$(`#sr-${id}`).value) || 0);
      const set = (id, v) => { api.$(`#sr-${id}`).value = v ? String(Math.round(v * 100) / 100) : ''; };

      let wordsTouched = false;
      api.$('#sr-words').addEventListener('input', () => { wordsTouched = true; });

      const netNow = () => Math.max(0,
        RECEIPT_ADDITIONS.reduce((s, [id]) => s + num(id), 0)
        - RECEIPT_DEDUCTIONS.reduce((s, [id]) => s + num(id), 0));
      const refresh = () => {
        const net = netNow();
        api.$('#sr-net').textContent = net.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (!wordsTouched) api.$('#sr-words').value = net > 0 ? dinarsInWords(net) : '';
      };
      [...RECEIPT_ADDITIONS, ...RECEIPT_DEDUCTIONS].forEach(([id]) =>
        api.$(`#sr-${id}`).addEventListener('input', refresh));

      // Fill from the payroll sheet for the month, else from the salary on file.
      let loadSeq = 0;
      async function prefill() {
        const seq = ++loadSeq;
        const uid = api.$('#sr-emp').value;
        const month = api.$('#sr-month').value;
        const person = staff.find((u) => u.id === uid);
        api.$('#sr-job').value = (person?.roles || []).map((r) => JOB_ROLES[r]?.ar || r).join(' / ') || person?.jobTitle || '';
        [...RECEIPT_ADDITIONS, ...RECEIPT_DEDUCTIONS].forEach(([id]) => set(id, 0));
        api.$('#sr-note').value = '';
        const source = api.$('#sr-source');
        source.textContent = 'جارٍ جلب بيانات الراتب…';

        let line = null;
        let run = null;
        if (can(session.claims, 'finance.payroll') && /^\d{4}-\d{2}$/.test(month)) {
          const runs = await getMany(query(col('payrollRuns'), where('period', '==', month), limit(3))).catch(() => []);
          run = runs.find((r) => r.status === 'paid') || runs.find((r) => r.status === 'approved') || runs[0] || null;
          if (run) line = await getOne('payrollRuns', run.id, 'lines', uid).catch(() => null);
        }
        if (seq !== loadSeq) return;

        if (line) {
          const d = (v) => (Number(v) || 0) / 100;
          set('basic', d(line.baseSalary));
          set('otherAllowances', d(line.allowances));
          set('bonus', d(line.commission));
          set('overtime', d(line.overtime));
          set('advances', d(line.advanceDeduction));
          set('otherDeductions', d(line.otherDeductions));
          source.textContent = `عُبّئ من كشف الرواتب ${run.payrollNo || ''} لشهر ${monthName(month)}. عدّل ما يلزم قبل الطباعة.`;

          // The advance being recovered, with what is left of it, on the paper
          // the employee signs.
          const refs = line.advanceRefs || [];
          if (refs.length) {
            const notes = await Promise.all(refs.map(async (r) => {
              const req = await getOne('requests', r.requestId).catch(() => null);
              const due = (r.amount || 0) / 100;
              if (!req) return `قسط سلفة بقيمة ${due.toFixed(2)} د.أ`;
              const total = Number(req.amount) || 0;
              const recovered = (req.recoveredAmount || 0) / 100;
              const left = Math.max(0, total - recovered - (run.status === 'draft' ? due : 0));
              return `سلفة بقيمة ${total.toFixed(2)} د.أ: استُقطع منها ${due.toFixed(2)} د.أ هذا الشهر، والمتبقي ${left.toFixed(2)} د.أ`;
            }));
            if (seq === loadSeq) api.$('#sr-note').value = notes.join('\n');
          }
        } else if (can(session.claims, 'employees.viewSalary')) {
          const salary = await getOne('users', uid, 'private', 'salary').catch(() => null);
          if (seq !== loadSeq) return;
          set('basic', Number(salary?.amount) || 0);
          set('otherAllowances', Number(salary?.allowances) || 0);
          source.textContent = salary
            ? 'عُبّئ من الراتب المسجّل للموظف — لا يوجد كشف رواتب لهذا الشهر. أضف السلف والخصومات إن وُجدت.'
            : 'لا يوجد راتب مسجّل لهذا الموظف — أدخل المبالغ يدوياً.';
        } else {
          source.textContent = 'أدخل المبالغ يدوياً.';
        }
        refresh();
      }
      api.$('#sr-emp').addEventListener('change', prefill);
      api.$('#sr-month').addEventListener('change', prefill);
      prefill();

      const sheetNow = async () => {
        await primeCompanyProfile();
        const v = (id) => api.$(`#sr-${id}`).value.trim();
        const person = staff.find((u) => u.id === v('emp'));
        return buildSalaryReceiptSheet({
          employeeName: person?.displayName || '',
          nationalId: v('nid'),
          jobTitle: v('job'),
          monthLabel: monthName(v('month')),
          receivedOn: v('date') || new Date(),
          ...Object.fromEntries([...RECEIPT_ADDITIONS, ...RECEIPT_DEDUCTIONS].map(([id]) => [id, num(id)])),
          netWords: v('words'),
          advanceNote: v('note'),
          method: v('method'),
          issuerName: v('issuer')
        });
      };
      const run = (buttonId, action) => async () => {
        const button = api.$(buttonId);
        setBusy(button, true);
        try { await action(); } catch (err) { reportError(err, 'salary-receipt'); } finally { setBusy(button, false); }
      };
      api.$('#sr-print').addEventListener('click', run('#sr-print', async () => printSheet(await sheetNow())));
      api.$('#sr-pdf').addEventListener('click', run('#sr-pdf', async () =>
        downloadPdf(await sheetNow(), `luma-salary-receipt-${api.$('#sr-month').value || 'month'}`)));
    }
  });
}

/** The topics the company's training certificate lists by default. */
export const TRAINING_TOPICS = [
  'التخطيط للحملات الإعلانية',
  'التصميم الجرافيكي وإنتاج المحتوى البصري',
  'التواصل مع العملاء وإدارة علاقاتهم',
  'تطوير المهارات المهنية والعمل ضمن فريق'
];

/** Active staff, by name, for a paper that names one. */
function staffOptions(directory) {
  return directory
    .filter((u) => u.status !== 'disabled')
    .map((u) => u.displayName || u.username)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'ar'))
    .map((name) => ({ value: name, label: name }));
}

/**
 * A paper filled in on screen, then printed or exported. Nothing is saved:
 * as with the employment contract, a blank the form leaves empty prints as a
 * line to write on.
 */
function openFillPaper({ title, note = '', fields, build, file }) {
  const control = (f) => {
    const id = `fp-${f.id}`;
    const wrap = (inner) => `
      <div class="field${f.full ? ' field--full' : ''}">
        <label class="field__label" for="${id}">${esc(f.label)}</label>
        ${inner}
      </div>`;

    if (f.type === 'select') {
      return wrap(`<select class="select" id="${id}">
        <option value="">— بدون اختيار: يُعبّأ باليد —</option>
        ${f.options.map((o) => `<option value="${attr(o.value)}">${esc(o.label)}</option>`).join('')}
      </select>`);
    }
    if (f.type === 'textarea') {
      return wrap(`<textarea class="textarea" id="${id}" rows="5" maxlength="1000">${esc(f.value || '')}</textarea>`);
    }
    return wrap(`<input class="input${f.ltr ? ' ltr' : ''}" id="${id}" type="${f.type || 'text'}"
      maxlength="200" value="${attr(f.value || '')}">`);
  };

  openModal({
    title,
    size: 'lg',
    bodyHTML: `
      ${note ? `<div class="security-note mb-4"><i data-lucide="info"></i><div>${esc(note)}</div></div>` : ''}
      ${fields.length ? `<div class="form-grid">${fields.map(control).join('')}</div>` : ''}`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إغلاق</button>
      <button class="btn btn--secondary" id="fp-print"><i data-lucide="printer"></i> طباعة</button>
      <button class="btn btn--primary" id="fp-pdf"><i data-lucide="file-down"></i> تنزيل PDF</button>`,
    onMount: (api) => {
      refreshIcons(api.root);

      const values = () => Object.fromEntries(fields.map((f) => [
        f.id, (api.$(`#fp-${f.id}`)?.value ?? '').trim()
      ]));
      const sheetNow = async () => {
        await primeCompanyProfile();
        return build(values());
      };

      const run = async (buttonId, action) => {
        const button = api.$(buttonId);
        setBusy(button, true);
        try {
          await action();
        } catch (err) {
          reportError(err, 'paper-fill');
        } finally {
          setBusy(button, false);
        }
      };

      api.$('#fp-print').addEventListener('click', () =>
        run('#fp-print', async () => printSheet(await sheetNow())));
      api.$('#fp-pdf').addEventListener('click', () =>
        run('#fp-pdf', async () => downloadPdf(await sheetNow(), file)));
    }
  });
}

/**
 * A small dialog that asks which client or employee a paper is for, then
 * hands the choice on. The picker closes only once the next step has opened.
 */
function pick({ title, label, empty, options, action, onPick }) {
  if (!options.length) {
    toastError(empty);
    return;
  }
  openModal({
    title,
    size: 'sm',
    bodyHTML: `
      <div class="field">
        <label class="field__label" for="pp-pick">${esc(label)}</label>
        <select class="select" id="pp-pick">
          ${options.map((o) => `<option value="${attr(o.value)}">${esc(o.label)}</option>`).join('')}
        </select>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="pp-pick-go">${esc(action)}</button>`,
    onMount: (api) => {
      api.$('#pp-pick-go').addEventListener('click', async () => {
        const button = api.$('#pp-pick-go');
        setBusy(button, true);
        try {
          await onPick(api.$('#pp-pick').value);
          api.close();
        } catch (err) {
          reportError(err, 'papers-pick');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}
