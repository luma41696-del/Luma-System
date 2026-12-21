/**
 * Finance — phase one: contracts, invoices and receipts.
 *
 * Everything that carries a figure is written by Cloud Functions
 * (functions/finance): numbers are allocated without collisions, and an
 * invoice's paid total is kept in step with its receipts inside a transaction.
 * This module reads, and asks the server to write.
 *
 * Amounts arrive as integer minor units (piastres) and are only converted at
 * the edges — `formatMinor` to show, `toMinor` to send.
 */

import { session } from './auth.js';
import { can } from './permissions.js';
import {
  $, $$, esc, attr, refreshIcons, render as mount, emptyState, setBusy, on
} from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, onSnapshot, getOne, getMany, callFn
} from './utils/api.js';
import {
  formatDate, formatDateTime, formatMinor, toMinor, timeAgo, toDateInput, daysBetween
} from './utils/format.js';
import { sanitizeText } from './utils/sanitize.js';
import { parsePackageQuota } from './utils/task-model.js';
import { createPagedFeed, mountLoadMore } from './utils/paging.js';
import { initAssistant, toggleAssistant, assistantAvailable } from './ai-assistant.js';
import {
  buildInvoiceSheet, buildContractSheet, buildExpenseSheet, buildReceiptSheet, buildAdBudgetSheet,
  buildQuoteSheet, companyProfile, primeCompanyProfile, downloadPdf, printSheet
} from './utils/pdf.js';
import { paintOverview, paintReports } from './finance-reports.js';
import { paintTreasury } from './finance-treasury.js';
import { paintPayroll } from './finance-payroll.js';
import { destroyAllCharts } from './utils/charts.js';

const VIEW_KEY = 'luma.financeTab';

export const EXPENSE_CATEGORIES = {
  rent:          'إيجار',
  subscriptions: 'اشتراكات',
  tools:         'أدوات وبرامج',
  transport:     'مواصلات',
  office:        'مصاريف مكتبية',
  salaries:      'رواتب',
  marketing:     'تسويق',
  freelancers:   'فريلانسرز وموردون',
  other:         'أخرى'
};

export const EXPENSE_STATUS = {
  pending:  { ar: 'بانتظار الاعتماد', badge: 'warning' },
  approved: { ar: 'معتمد',            badge: 'success' },
  rejected: { ar: 'مرفوض',            badge: 'danger' }
};

export const AD_PLATFORMS = {
  meta:     'Meta',
  google:   'Google',
  tiktok:   'TikTok',
  snapchat: 'Snapchat',
  linkedin: 'LinkedIn',
  other:    'أخرى'
};

export const INVOICE_STATUS = {
  unpaid:    { ar: 'غير مدفوعة', badge: 'warning' },
  partial:   { ar: 'مدفوعة جزئياً', badge: 'info' },
  paid:      { ar: 'مدفوعة',     badge: 'success' },
  overdue:   { ar: 'متأخرة',     badge: 'danger' },
  cancelled: { ar: 'ملغاة',      badge: '' }
};

export const PAYMENT_METHODS = {
  cash:   'نقداً',
  bank:   'حوالة بنكية',
  cliq:   'CliQ',
  cheque: 'شيك',
  other:  'أخرى'
};

export const BILLING_CYCLES = {
  monthly:   'شهري',
  quarterly: 'ربع سنوي',
  yearly:    'سنوي',
  one_time:  'دفعة واحدة'
};

/** Days before expiry at which a contract starts warning. */
const RENEWAL_WINDOW = 30;

/**
 * Firestore denies any read with no matching rule, which is what happens when
 * the finance collections are queried against a ruleset that predates them.
 * The raw message ("Missing or insufficient permissions") sends people looking
 * at user permissions, which is the wrong place — so say what it actually is.
 */
function readError(err, what) {
  const denied = err?.code === 'permission-denied'
    || /insufficient permissions/i.test(err?.message || '');
  return emptyState({
    icon: 'shield-alert',
    title: `تعذّر تحميل ${what}`,
    text: denied
      ? 'قواعد الحماية على الخادم لا تعرف بعد مجموعات القسم المالي. انشر القواعد والفهارس: firebase deploy --only firestore:rules,firestore:indexes'
      : (err?.message || 'خطأ غير معروف')
  });
}

export async function render(container, ctx) {
  if (ctx.params.id) return renderInvoice(container, ctx.params.id);
  return renderBoard(container, ctx);
}

/* ========================================================================== */
/* Board                                                                      */
/* ========================================================================== */

async function renderBoard(container, ctx) {
  const unsubs = [];
  const canManage = can(session.claims, 'finance.manage');
  let tab = ctx.query.tab || localStorage.getItem(VIEW_KEY) || 'overview';
  let statusFilter = 'all';

  const clients = await getMany(query(col('clients'), orderBy('name'), limit(300))).catch(() => []);

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">المالية</div>
          <div class="page-head__sub" id="fin-sub">العقود والفواتير وسندات القبض</div>
        </div>
        <div class="page-head__actions">
          ${assistantAvailable()
            ? `<button class="btn btn--ai" id="ai-assistant-btn">
                 <i data-lucide="sparkles"></i> Luma AI
               </button>` : ''}
          ${canManage ? `
            <button class="btn btn--ghost" id="new-expense"><i data-lucide="trending-down"></i> مصروف</button>
            <button class="btn btn--secondary" id="new-quote"><i data-lucide="file-text"></i> عرض سعر</button>
            <button class="btn btn--secondary" id="new-contract"><i data-lucide="file-signature"></i> عقد جديد</button>
            <button class="btn btn--primary" id="new-invoice"><i data-lucide="receipt"></i> فاتورة جديدة</button>` : ''}
        </div>
      </div>

      <div class="grid grid-4" id="fin-stats"></div>

      <div class="tabs mt-4" id="fin-tabs">
        <button class="tab" data-tab="overview"><i data-lucide="layout-dashboard"></i> لوحة التحكم</button>
        <button class="tab" data-tab="invoices"><i data-lucide="receipt"></i> الفواتير</button>
        <button class="tab" data-tab="quotes"><i data-lucide="file-text"></i> عروض الأسعار</button>
        <button class="tab" data-tab="contracts"><i data-lucide="file-signature"></i> العقود</button>
        <button class="tab" data-tab="receipts"><i data-lucide="hand-coins"></i> سندات القبض</button>
        <button class="tab" data-tab="expenses"><i data-lucide="trending-down"></i> المصاريف</button>
        <button class="tab" data-tab="ads"><i data-lucide="megaphone"></i> ميزانيات الإعلانات</button>
        <button class="tab" data-tab="treasury"><i data-lucide="landmark"></i> الصندوق والبنوك</button>
        <button class="tab" data-tab="payroll"><i data-lucide="users"></i> الرواتب</button>
        <button class="tab" data-tab="reports"><i data-lucide="bar-chart-3"></i> التقارير المالية</button>
      </div>

      <div id="fin-body"></div>
    </div>`;

  refreshIcons(container);

  $('#new-invoice')?.addEventListener('click', () => openInvoiceModal(clients));
  $('#new-contract')?.addEventListener('click', () => openContractModal(clients));
  $('#new-quote')?.addEventListener('click', () => openQuoteModal(clients));
  $('#new-expense')?.addEventListener('click', () => openExpenseModal(clients));
  $('#ai-assistant-btn')?.addEventListener('click', () => toggleAssistant());

  $('#fin-tabs').addEventListener('click', (e) => {
    const button = e.target.closest('[data-tab]');
    if (!button) return;
    tab = button.dataset.tab;
    localStorage.setItem(VIEW_KEY, tab);
    history.replaceState(null, '', `#/finance?tab=${tab}`);
    paintTab();
  });

  /* ------------------------------------------------------------- data */
  // The stats band always reflects every invoice, not just the loaded page,
  // so the headline figures cannot silently exclude older billing.
  let invoices = [];
  unsubs.push(onSnapshot(
    query(col('invoices'), orderBy('issueDate', 'desc'), limit(1000)),
    (snap) => { invoices = snap.docs.map((d) => ({ id: d.id, ...d.data() })); paintStats(); },
    (err) => console.warn('[luma] invoices', err.code)
  ));

  function paintStats() {
    const host = $('#fin-stats');
    if (!host) return;
    const live = invoices.filter((i) => i.status !== 'cancelled');
    const billed = live.reduce((sum, i) => sum + (i.total || 0), 0);
    const collected = live.reduce((sum, i) => sum + (i.paid || 0), 0);
    const overdue = live.filter((i) => i.status === 'overdue');

    host.innerHTML = `
      ${stat('receipt', 'brand', formatMinor(billed), 'إجمالي الفواتير')}
      ${stat('hand-coins', 'success', formatMinor(collected), 'المحصّل')}
      ${stat('wallet', 'warning', formatMinor(billed - collected), 'المتبقي')}
      ${stat('alert-triangle', 'danger', `${overdue.length}`, 'فواتير متأخرة')}`;
    refreshIcons(host);
  }

  function paintTab() {
    $$('#fin-tabs .tab').forEach((t) => t.classList.toggle('is-active', t.dataset.tab === tab));
    const host = $('#fin-body');
    // Chart.js keeps its own registry; leaving a tab must release it or the
    // canvases leak and re-rendering throws on a reused id.
    destroyAllCharts();
    unsubs.forEach((fn) => { try { fn(); } catch {} });
    unsubs.length = 0;

    // The stats listener is shared across tabs, so it is re-opened here.
    unsubs.push(onSnapshot(
      query(col('invoices'), orderBy('issueDate', 'desc'), limit(1000)),
      (snap) => { invoices = snap.docs.map((d) => ({ id: d.id, ...d.data() })); paintStats(); },
      () => {}
    ));

    if (tab === 'overview') paintOverview(host, unsubs);
    else if (tab === 'reports') paintReports(host, unsubs);
    else if (tab === 'treasury') paintTreasury(host, unsubs);
    else if (tab === 'payroll') paintPayroll(host, unsubs);
    else if (tab === 'invoices') paintInvoices(host, unsubs, () => statusFilter, (v) => { statusFilter = v; });
    else if (tab === 'contracts') paintContracts(host, unsubs, clients, canManage);
    else if (tab === 'quotes') paintQuotes(host, unsubs, clients, canManage);
    else if (tab === 'receipts') paintReceipts(host, unsubs);
    else if (tab === 'expenses') paintExpenses(host, unsubs, clients, canManage);
    else paintAdBudgets(host, unsubs, clients, canManage);
  }

  paintTab();

  // The assistant lives with the finance section and is torn down with the
  // route, so its panel cannot follow the user onto another page.
  const unmountAssistant = initAssistant();

  return () => {
    unmountAssistant();
    destroyAllCharts();
    unsubs.forEach((fn) => { try { fn(); } catch {} });
  };
}

/* ------------------------------------------------------------- invoices */

function paintInvoices(host, unsubs, getFilter, setFilter) {
  host.innerHTML = `
    <div class="filter-bar mt-4">
      <span class="filter-bar__label"><i data-lucide="filter"></i> تصفية</span>
      <select class="select" id="i-status" style="max-width:200px">
        <option value="all">كل الحالات</option>
        ${Object.entries(INVOICE_STATUS).map(([k, v]) =>
          `<option value="${k}">${esc(v.ar)}</option>`).join('')}
      </select>
    </div>
    <div id="inv-list" class="mt-4">${'<div class="skeleton skeleton--row"></div>'.repeat(4)}</div>`;
  refreshIcons(host);

  $('#i-status').value = getFilter();
  $('#i-status').addEventListener('change', (e) => { setFilter(e.target.value); paint(); });

  let rows = [];
  let detach = null;

  // Bound once: the list element outlives every repaint, so binding inside
  // paint() would add another handler each time the invoices change.
  unsubs.push(on($('#inv-list'), 'click', '[data-invoice]', (e, node) => {
    location.hash = `#/finance/${node.dataset.invoice}`;
  }));

  const feed = createPagedFeed({
    pageSize: 25,
    buildQuery: (max) => query(col('invoices'), orderBy('issueDate', 'desc'), limit(max)),
    subscribe: (q, onRows, onErr) => onSnapshot(q,
      (snap) => onRows(snap.docs.map((d) => ({ id: d.id, ...d.data() }))), onErr),
    onData: (data) => { rows = data; paint(); },
    onError: (err) => mount($('#inv-list'), readError(err, 'الفواتير'))
  });
  unsubs.push(feed.stop);

  function paint() {
    const list = $('#inv-list');
    if (!list) return;
    detach?.();
    const filter = getFilter();
    const shown = filter === 'all' ? rows : rows.filter((r) => r.status === filter);

    if (!shown.length) {
      mount(list, emptyState({
        icon: 'receipt', title: 'لا توجد فواتير',
        text: feed.state.hasMore ? 'لا نتائج ضمن المحمّل — حمّل المزيد.' : 'ابدأ بإصدار فاتورة للعميل.'
      }));
      detach = mountLoadMore(list, feed);
      return;
    }

    list.innerHTML = `
      <div class="table-wrap">
        <table class="table">
          <thead><tr>
            <th>رقم الفاتورة</th><th>العميل</th><th>الإصدار</th><th>الاستحقاق</th>
            <th>الإجمالي</th><th>المحصّل</th><th>المتبقي</th><th>الحالة</th>
          </tr></thead>
          <tbody>${shown.map((inv) => `
            <tr data-invoice="${attr(inv.id)}" style="cursor:pointer">
              <td class="is-strong ltr">${esc(inv.invoiceNo || '—')}</td>
              <td>${esc(inv.clientName || '—')}</td>
              <td class="num">${esc(inv.issueDate || '—')}</td>
              <td class="num" style="${inv.status === 'overdue' ? 'color:var(--danger)' : ''}">
                ${esc(inv.dueDate || '—')}</td>
              <td class="num">${esc(formatMinor(inv.total))}</td>
              <td class="num">${esc(formatMinor(inv.paid || 0))}</td>
              <td class="num fw-700">${esc(formatMinor(inv.balance ?? inv.total))}</td>
              <td><span class="badge badge--${attr(INVOICE_STATUS[inv.status]?.badge || '')}">
                ${esc(INVOICE_STATUS[inv.status]?.ar || inv.status)}</span></td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>`;

    detach = mountLoadMore(list, feed);
  }
}

/* ------------------------------------------------------------ contracts */

function paintContracts(host, unsubs, clients, canManage) {
  host.innerHTML = `<div id="con-list" class="mt-4">
    ${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>`;

  const contractSheet = (c) => buildContractSheet(c, {
    billingCycleLabel: BILLING_CYCLES[c.billingCycle] || c.billingCycle
  });

  // The buttons are delegated from the list once. Bound inside the snapshot
  // callback, every change to a contract added another set, and one click on
  // "تعديل" opened as many dialogs as there had been updates.
  let rows = [];
  const listEl = $('#con-list');
  const find = (id) => rows.find((r) => r.id === id);
  unsubs.push(
    on(listEl, 'click', '[data-edit-contract]', (e, node) => {
      const contract = find(node.dataset.editContract);
      if (contract) openContractModal(clients, contract);
    }),
    on(listEl, 'click', '[data-bill-contract]', (e, node) => {
      const contract = find(node.dataset.billContract);
      if (contract) openInvoiceModal(clients, contract);
    }),
    on(listEl, 'click', '[data-print-contract]', (e, node) => {
      const contract = find(node.dataset.printContract);
      if (contract) primeCompanyProfile().then(() => printSheet(contractSheet(contract)));
    }),
    on(listEl, 'click', '[data-pdf-contract]', async (e, node) => {
      const contract = find(node.dataset.pdfContract);
      if (!contract) return;
      setBusy(node, true);
      try {
        await downloadPdf(contractSheet(contract), `luma-contract-${contract.contractNo || contract.id.slice(0, 6)}`);
      } finally { setBusy(node, false); }
    })
  );

  unsubs.push(onSnapshot(
    query(col('contracts'), orderBy('startDate', 'desc'), limit(200)),
    (snap) => {
      rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const list = $('#con-list');
      if (!list) return;

      if (!rows.length) {
        mount(list, emptyState({
          icon: 'file-signature', title: 'لا توجد عقود',
          text: 'أضف عقد العميل لتتمكن من ربط الفواتير به.'
        }));
        return;
      }

      list.innerHTML = `<div class="grid grid-auto">${rows.map((c) => {
        const daysLeft = c.endDate ? daysBetween(new Date(), new Date(c.endDate)) : null;
        const expired = daysLeft !== null && new Date(c.endDate) < new Date();
        const expiring = !expired && daysLeft !== null && daysLeft <= RENEWAL_WINDOW;
        return `
          <div class="card">
            <div class="flex justify-between items-start gap-2">
              <div style="min-width:0">
                <div class="fw-700 truncate">${esc(c.title)}</div>
                <a class="fs-sm text-brand" href="#/clients/${attr(c.clientId)}">${esc(c.clientName || '')}</a>
              </div>
              <span class="badge badge--${expired ? 'danger' : expiring ? 'warning' : 'success'}">
                ${expired ? 'منتهٍ' : expiring ? `${daysLeft} يوم` : 'ساري'}
              </span>
            </div>
            <div class="list-divider"></div>
            <div class="kv"><span class="kv__k">قيمة الباقة</span>
              <span class="kv__v num fw-700">${esc(formatMinor(c.value))}</span></div>
            <div class="kv"><span class="kv__k">دورة الدفع</span>
              <span class="kv__v">${esc(BILLING_CYCLES[c.billingCycle] || c.billingCycle)}</span></div>
            <div class="kv"><span class="kv__k">المدة</span>
              <span class="kv__v num">${esc(c.startDate)} ← ${esc(c.endDate)}</span></div>
            <div class="kv"><span class="kv__k">رقم العقد</span>
              <span class="kv__v ltr">${esc(c.contractNo || '—')}</span></div>
            ${c.services?.length ? `<div class="tag-list mt-3">
              ${c.services.slice(0, 6).map((s) => `<span class="badge">${esc(s)}</span>`).join('')}
            </div>` : ''}
            <div class="flex gap-2 mt-3">
              <button class="btn btn--ghost btn--icon btn--sm" data-print-contract="${attr(c.id)}" title="طباعة">
                <i data-lucide="printer"></i></button>
              <button class="btn btn--ghost btn--icon btn--sm" data-pdf-contract="${attr(c.id)}" title="تصدير PDF">
                <i data-lucide="file-down"></i></button>
              ${canManage ? `
                <button class="btn btn--secondary btn--sm flex-1" data-edit-contract="${attr(c.id)}">
                  <i data-lucide="pencil"></i> تعديل</button>
                <button class="btn btn--primary btn--sm flex-1" data-bill-contract="${attr(c.id)}">
                  <i data-lucide="receipt"></i> إصدار فاتورة</button>` : ''}
            </div>
          </div>`;
      }).join('')}</div>`;

      refreshIcons(list);
    },
    (err) => mount($('#con-list'), readError(err, 'العقود'))
  ));
}

/* --------------------------------------------------------------- quotes */

export const QUOTE_STATUS = {
  draft:    { ar: 'مسودة',  badge: '' },
  sent:     { ar: 'مُرسل',  badge: 'info' },
  accepted: { ar: 'مقبول',  badge: 'success' },
  rejected: { ar: 'مرفوض',  badge: 'danger' }
};

/** How long a new quotation stays open, in days. */
const QUOTE_VALIDITY = 14;

/**
 * The terms a quotation starts with. Every one can be edited or removed in
 * the dialog; they are only here so nobody has to type the usual ones again.
 */
export const DEFAULT_QUOTE_TERMS = [
  'يُدفع المبلغ مقدماً في بداية كل شهر.',
  'يلتزم العميل بتزويد الوكالة بالمحتوى والمعلومات اللازمة في الوقت المناسب.',
  'لا تشمل الأسعار تكاليف الإعلانات الممولة، وتُدفع للمنصات بشكل منفصل.',
  'أي خدمات خارج نطاق هذا العرض تُسعَّر بشكل منفصل.'
];

/**
 * The ready-made offer for a monthly services package, as the agency quotes
 * it. It names no client and sets no date: the client is picked when the
 * offer is opened, and every field can be changed before it is saved.
 * Money is in minor units (600.00 د.أ = 60000).
 */
export const READY_QUOTE = Object.freeze({
  validDays: 7,
  services: Object.freeze([
    'إدارة صفحات التواصل الاجتماعي Facebook وInstagram',
    'تصميم 30 منشوراً إعلانياً وتسويقياً',
    'تصوير وإنتاج 3 فيديوهات Reels',
    'مونتاج الفيديوهات وإضافة المؤثرات البصرية والصوتية',
    'كتابة المحتوى والنصوص التسويقية والإعلانية',
    'إعداد الأفكار والسيناريوهات للفيديوهات',
    'إدارة الحملات الإعلانية الممولة وتحسين أدائها',
    'جدولة ونشر المحتوى على منصات التواصل الاجتماعي',
    'تطوير الهوية البصرية والمحافظة عليها',
    'إعداد الحملات التسويقية للمناسبات والعروض الموسمية',
    'تقديم الاستشارات والأفكار التسويقية',
    'متابعة وتحليل الأداء وتقديم التقارير الشهرية',
    'تقديم الدعم الفني المتعلق بالخدمات المتفق عليها'
  ]),
  items: Object.freeze([
    Object.freeze({ description: 'الاشتراك الشهري في باقة الخدمات', quantity: 3, unitPrice: 60000 })
  ]),
  billingNote: 'قيمة الاشتراك الشهري: 600 دينار أردني ولمدة 3 شهور',
  terms: Object.freeze([
    'يسري هذا العرض لمدة ثلاثة أشهر من تاريخ إصداره، وتخضع الأسعار والشروط للمراجعة والتحديث بعد انتهاء هذه المدة.',
    'تُدفع قيمة الاشتراك في بداية كل شهر.',
    'الميزانية الإعلانية الممولة غير مشمولة بقيمة الاشتراك الشهري.',
    'يتم تنسيق مواعيد التصوير مسبقاً مع إدارة العميل.',
    'يتم تنفيذ الأعمال وفق الخطة التسويقية المعتمدة.',
    'يتم تحديد عدد التصاميم والفيديوهات وزيارات التصوير وفق الاتفاق.',
    'تُحتسب الخدمات الإضافية خارج نطاق الاتفاق بشكل منفصل.'
  ])
});

function paintQuotes(host, unsubs, clients, canManage) {
  host.innerHTML = `<div id="qt-list" class="mt-4">
    ${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>`;

  let rows = [];
  const listEl = $('#qt-list');
  const find = (id) => rows.find((r) => r.id === id);
  const clientOf = (q) => clients.find((c) => c.id === q.clientId) || null;
  const sheetFor = async (q) => {
    await primeCompanyProfile();
    return buildQuoteSheet(q, { client: clientOf(q) });
  };

  unsubs.push(
    on(listEl, 'click', '[data-print-quote]', async (e, node) => {
      const quote = find(node.dataset.printQuote);
      if (quote) printSheet(await sheetFor(quote));
    }),
    on(listEl, 'click', '[data-pdf-quote]', async (e, node) => {
      const quote = find(node.dataset.pdfQuote);
      if (!quote) return;
      setBusy(node, true);
      try {
        await downloadPdf(await sheetFor(quote), `luma-quote-${quote.quoteNo || quote.id.slice(0, 6)}`);
      } finally { setBusy(node, false); }
    }),
    on(listEl, 'click', '[data-edit-quote]', (e, node) => {
      const quote = find(node.dataset.editQuote);
      if (quote) openQuoteModal(clients, quote);
    }),
    on(listEl, 'change', '[data-quote-status]', async (e, node) => {
      const quote = find(node.dataset.quoteStatus);
      if (!quote || node.value === quote.status) return;
      node.disabled = true;
      try {
        await callFn('setQuoteStatus', { quoteId: quote.id, status: node.value });
        toastSuccess(`العرض ${quote.quoteNo}: ${QUOTE_STATUS[node.value].ar}.`);
      } catch (err) {
        node.value = quote.status;
        reportError(err, 'quote-status');
      } finally { node.disabled = false; }
    })
  );

  unsubs.push(onSnapshot(
    query(col('quotes'), orderBy('issueDate', 'desc'), limit(200)),
    (snap) => {
      rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const list = $('#qt-list');
      if (!list) return;

      if (!rows.length) {
        mount(list, emptyState({
          icon: 'file-text', title: 'لا توجد عروض أسعار',
          text: canManage ? 'اكتب أول عرض سعر من زر «عرض سعر» في الأعلى.' : ''
        }));
        return;
      }

      const today = toDateInput(new Date());
      list.innerHTML = `
        <div class="table-wrap">
          <table class="table">
            <thead><tr>
              <th>رقم العرض</th><th>العميل</th><th>الموضوع</th><th>التاريخ</th>
              <th>صالح حتى</th><th>الإجمالي</th><th>الحالة</th><th></th>
            </tr></thead>
            <tbody>${rows.map((q) => {
              const open = q.status === 'draft' || q.status === 'sent';
              const lapsed = open && q.validUntil && q.validUntil < today;
              const meta = QUOTE_STATUS[q.status] || QUOTE_STATUS.draft;
              return `
                <tr>
                  <td class="is-strong ltr">${esc(q.quoteNo || '—')}</td>
                  <td>${q.clientId
                    ? `<a href="#/clients/${attr(q.clientId)}">${esc(q.clientName || '')}</a>`
                    : esc(q.clientName || '—')}</td>
                  <td class="truncate" style="max-width:260px">${esc(q.subject || '—')}</td>
                  <td class="num">${esc(q.issueDate || '—')}</td>
                  <td class="num" style="${lapsed ? 'color:var(--danger)' : ''}"
                      title="${lapsed ? 'انتهت صلاحية العرض' : ''}">${esc(q.validUntil || '—')}</td>
                  <td class="num fw-700">${esc(formatMinor(q.total))}</td>
                  <td>${canManage
                    ? `<select class="select select--sm" data-quote-status="${attr(q.id)}"
                               style="min-width:110px" aria-label="حالة العرض">
                         ${Object.entries(QUOTE_STATUS).map(([k, v]) =>
                           `<option value="${k}" ${q.status === k ? 'selected' : ''}>${esc(v.ar)}</option>`).join('')}
                       </select>`
                    : `<span class="badge badge--${attr(meta.badge)}">${esc(meta.ar)}</span>`}</td>
                  <td>
                    <div class="flex gap-1" style="justify-content:flex-end">
                      <button class="btn btn--ghost btn--icon btn--sm" data-print-quote="${attr(q.id)}" title="طباعة">
                        <i data-lucide="printer"></i></button>
                      <button class="btn btn--ghost btn--icon btn--sm" data-pdf-quote="${attr(q.id)}" title="تصدير PDF">
                        <i data-lucide="file-down"></i></button>
                      ${canManage ? `
                        <button class="btn btn--ghost btn--icon btn--sm" data-edit-quote="${attr(q.id)}" title="تعديل">
                          <i data-lucide="pencil"></i></button>` : ''}
                    </div>
                  </td>
                </tr>`;
            }).join('')}
            </tbody>
          </table>
        </div>`;
      refreshIcons(list);
    },
    (err) => mount($('#qt-list'), readError(err, 'عروض الأسعار'))
  ));
}

/* --------------------------------------------------------- quote modal */

/**
 * @param {object} [options]
 * @param {string} [options.leadId]  the sales deal the quotation is issued from;
 *   saveQuote links the two and lets the deal's salesperson save it
 * @param {Function} [options.onSaved]  called with saveQuote's result instead
 *   of moving to the finance page, and the save button says it exports too
 */
export function openQuoteModal(clients, quote = null, template = null, { leadId = '', onSaved = null } = {}) {
  const isEdit = !!quote;
  // What the form starts from: the saved quote when editing, the ready-made
  // offer when one was asked for, otherwise a blank form.
  const seed = quote || template;
  const agency = companyProfile().agencyName;
  const issue = quote?.issueDate || toDateInput(new Date());
  const validUntil = quote ? (quote.validUntil || '')
    : toDateInput(new Date(Date.now() + (template?.validDays ?? QUOTE_VALIDITY) * 86_400_000));
  const items = seed?.items?.length
    ? seed.items
    : [{ description: 'باقة الخدمات الشهرية', quantity: 1, unitPrice: 0 }];

  const lineRow = (item, index) => `
    <tr data-line="${index}">
      <td><input class="input" data-f="description" value="${attr(item.description)}"
                 placeholder="وصف الخدمة" maxlength="300"></td>
      <td style="width:90px"><input class="input ltr" data-f="quantity" type="number"
                 min="1" step="1" value="${attr(String(item.quantity))}"></td>
      <td style="width:130px"><input class="input ltr" data-f="unitPrice" type="number"
                 min="0" step="0.01" value="${(item.unitPrice / 100).toFixed(2)}"></td>
      <td class="num" data-total>${formatMinor(item.quantity * item.unitPrice)}</td>
      <td style="width:40px">
        <button class="icon-btn" data-rm-line="${index}" style="width:28px;height:28px" aria-label="حذف البند">
          <i data-lucide="x" class="icon-sm"></i></button>
      </td>
    </tr>`;

  openModal({
    title: isEdit ? `تعديل عرض السعر ${esc(quote.quoteNo || '')}` : template ? 'عرض سعر جاهز' : 'عرض سعر جديد',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="q-client">العميل</label>
          <select class="select" id="q-client">
            <option value="">— عميل جديد (اكتب الاسم) —</option>
            ${clients.map((c) => `<option value="${attr(c.id)}"
              ${seed?.clientId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="q-client-name">اسم العميل <span class="req">*</span></label>
          <input class="input" id="q-client-name" maxlength="200"
                 value="${attr(seed?.clientName || '')}" placeholder="اسم الشركة أو الشخص">
        </div>
        <div class="field">
          <label class="field__label" for="q-issue">تاريخ العرض <span class="req">*</span></label>
          <input class="input" id="q-issue" type="date" value="${attr(issue)}">
        </div>
        <div class="field">
          <label class="field__label" for="q-valid">صالح حتى</label>
          <input class="input" id="q-valid" type="date" value="${attr(validUntil)}">
        </div>
        <div class="field field--full">
          <label class="field__label" for="q-subject">الموضوع</label>
          <input class="input" id="q-subject" maxlength="300"
                 value="${attr(seed?.subject ?? `عرض سعر نطاق الخدمات الشهرية المقدمة من ${agency}`)}">
        </div>
        <div class="field field--full">
          <label class="field__label" for="q-intro">المقدمة</label>
          <textarea class="textarea" id="q-intro" rows="2" maxlength="2000">${esc(seed?.intro ??
            'يسرّنا أن نقدّم لكم عرض السعر التالي، آملين أن ينال إعجابكم ويكون بداية لتعاون مثمر.')}</textarea>
        </div>
        <div class="field field--full">
          <label class="field__label" for="q-services">نطاق الخدمات <span class="fs-xs text-muted">— خدمة في كل سطر</span></label>
          <textarea class="textarea" id="q-services" rows="5" maxlength="6000"
                    placeholder="إدارة حسابات التواصل الاجتماعي&#10;تصميم 12 منشوراً شهرياً&#10;إنتاج 4 فيديوهات ريلز">${esc((seed?.services || []).join('\n'))}</textarea>
        </div>
      </div>

      <div class="field">
        <label class="field__label">العرض المالي <span class="req">*</span></label>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>الوصف</th><th>الكمية</th><th>سعر الوحدة (د.أ)</th><th>الإجمالي</th><th></th></tr></thead>
            <tbody id="q-lines">${items.map(lineRow).join('')}</tbody>
          </table>
        </div>
        <button class="btn btn--ghost btn--sm mt-2" id="q-add-line"><i data-lucide="plus"></i> إضافة بند</button>
      </div>

      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="q-discount">الخصم (د.أ)</label>
          <input class="input ltr" id="q-discount" type="number" min="0" step="0.01"
                 value="${((seed?.discount || 0) / 100).toFixed(2)}">
        </div>
        <div class="field">
          <label class="field__label" for="q-billing">ملخص العرض <span class="fs-xs text-muted">— اختياري</span></label>
          <input class="input" id="q-billing" maxlength="300" value="${attr(seed?.billingNote || '')}"
                 placeholder="600 دينار أردني لمدة 3 شهور">
        </div>
      </div>

      <div class="card card--pad-sm" style="background:var(--bg-inset)">
        <div class="kv"><span class="kv__k">المجموع</span>
          <span class="kv__v num" id="q-subtotal">0.00 د.أ</span></div>
        <div class="kv"><span class="kv__k fw-700">الإجمالي</span>
          <span class="kv__v num fw-700" id="q-total">0.00 د.أ</span></div>
      </div>

      <div class="field mt-4">
        <label class="field__label" for="q-terms">الشروط والأحكام <span class="fs-xs text-muted">— شرط في كل سطر</span></label>
        <textarea class="textarea" id="q-terms" rows="4" maxlength="8000">${esc(
          (seed?.terms ?? DEFAULT_QUOTE_TERMS).join('\n'))}</textarea>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--secondary" id="q-preview"><i data-lucide="eye"></i> معاينة</button>
      <button class="btn btn--primary" id="q-save">${onSaved
        ? '<i data-lucide="file-down"></i> حفظ وتصدير'
        : `<i data-lucide="check"></i> ${isEdit ? 'حفظ' : 'حفظ العرض'}`}</button>`,
    onMount: (api) => {
      refreshIcons(api.root);

      // Picking a client fills the name; typing a name for someone who is
      // not a client yet clears the pick, so the two can never disagree.
      api.$('#q-client').addEventListener('change', (e) => {
        const client = clients.find((c) => c.id === e.target.value);
        if (client) api.$('#q-client-name').value = client.name || '';
      });
      api.$('#q-client-name').addEventListener('input', (e) => {
        const picked = clients.find((c) => c.id === api.$('#q-client').value);
        if (picked && e.target.value.trim() !== picked.name) api.$('#q-client').value = '';
      });

      const readLines = () => [...api.root.querySelectorAll('[data-line]')].map((tr) => ({
        description: tr.querySelector('[data-f="description"]').value.trim(),
        quantity: Number(tr.querySelector('[data-f="quantity"]').value) || 0,
        unitPrice: toMinor(tr.querySelector('[data-f="unitPrice"]').value)
      }));
      const linesOf = (id) => api.$(id).value.split('\n').map((s) => s.trim()).filter(Boolean);

      const recompute = () => {
        const lines = readLines();
        let subtotal = 0;
        [...api.root.querySelectorAll('[data-line]')].forEach((tr, i) => {
          const total = Math.round(lines[i].quantity * lines[i].unitPrice);
          tr.querySelector('[data-total]').textContent = formatMinor(total);
          subtotal += total;
        });
        api.$('#q-subtotal').textContent = formatMinor(subtotal);
        api.$('#q-total').textContent = formatMinor(subtotal - toMinor(api.$('#q-discount').value));
      };

      // Delegated from the table body, which lives as long as the dialog, so
      // adding a line never adds a second handler to the lines before it.
      const body = api.$('#q-lines');
      body.addEventListener('input', recompute);
      body.addEventListener('click', (e) => {
        const button = e.target.closest('[data-rm-line]');
        if (!button) return;
        if (body.querySelectorAll('[data-line]').length === 1) {
          toastError('العرض يحتاج بنداً واحداً على الأقل.');
          return;
        }
        button.closest('[data-line]').remove();
        recompute();
      });
      api.$('#q-discount').addEventListener('input', recompute);
      api.$('#q-add-line').addEventListener('click', () => {
        body.insertAdjacentHTML('beforeend',
          lineRow({ description: '', quantity: 1, unitPrice: 0 }, body.querySelectorAll('[data-line]').length));
        refreshIcons(body);
        recompute();
      });
      recompute();

      const collect = () => {
        const lines = readLines().map((l) => ({ ...l, total: Math.round(l.quantity * l.unitPrice) }));
        const subtotal = lines.reduce((sum, l) => sum + l.total, 0);
        const discount = toMinor(api.$('#q-discount').value);
        return {
          quoteId: quote?.id || '',
          clientId: api.$('#q-client').value,
          clientName: sanitizeText(api.$('#q-client-name').value, 200),
          issueDate: api.$('#q-issue').value,
          validUntil: api.$('#q-valid').value,
          subject: sanitizeText(api.$('#q-subject').value, 300),
          intro: sanitizeText(api.$('#q-intro').value, 2000),
          services: linesOf('#q-services'),
          billingNote: sanitizeText(api.$('#q-billing').value, 300),
          items: lines,
          subtotal,
          discount,
          total: subtotal - discount,
          terms: linesOf('#q-terms'),
          status: quote?.status || 'draft',
          ...(leadId ? { leadId } : {})
        };
      };

      const problem = (data) => {
        if (!data.clientName) return 'اختر العميل أو اكتب اسمه.';
        if (!data.issueDate) return 'حدد تاريخ العرض.';
        if (data.validUntil && data.validUntil < data.issueDate) return 'تاريخ انتهاء العرض قبل تاريخه.';
        if (data.items.some((l) => !l.description)) return 'أدخل وصفاً لكل بند.';
        if (data.items.some((l) => !(l.quantity > 0))) return 'الكمية يجب أن تكون أكبر من صفر.';
        if (data.discount > data.subtotal) return 'الخصم أكبر من قيمة العرض.';
        if (!(data.total > 0)) return 'إجمالي العرض يجب أن يكون أكبر من صفر.';
        return '';
      };

      // A look at the paper before it gets a number: printed straight from
      // the form, marked as a draft.
      api.$('#q-preview').addEventListener('click', async () => {
        const data = collect();
        const issue = problem(data);
        if (issue) return toastError(issue);
        await primeCompanyProfile();
        printSheet(buildQuoteSheet({ ...data, quoteNo: quote?.quoteNo || 'مسودة' }, {
          client: clients.find((c) => c.id === data.clientId) || null
        }));
      });

      api.$('#q-save').addEventListener('click', async () => {
        const data = collect();
        const issue = problem(data);
        if (issue) return toastError(issue);

        const button = api.$('#q-save');
        setBusy(button, true);
        try {
          const result = await callFn('saveQuote', data);
          toastSuccess(isEdit ? 'تم حفظ عرض السعر.' : `تم إنشاء عرض السعر ${result.quoteNo}.`);
          api.close();
          if (onSaved) {
            await onSaved(result);
            return;
          }
          // From the documents page the new paper simply appears in its list.
          if (!isEdit && !location.hash.startsWith('#/documents')) {
            localStorage.setItem(VIEW_KEY, 'quotes');
            if (!location.hash.includes('tab=quotes')) location.hash = '#/finance?tab=quotes';
          }
        } catch (err) { reportError(err, 'save-quote'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

/* ------------------------------------------------------------- receipts */

function paintReceipts(host, unsubs) {
  host.innerHTML = `<div id="rec-list" class="mt-4">
    ${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>`;

  unsubs.push(onSnapshot(
    query(col('payments'), orderBy('paidAt', 'desc'), limit(200)),
    (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const list = $('#rec-list');
      if (!list) return;

      if (!rows.length) {
        mount(list, emptyState({
          icon: 'hand-coins', title: 'لا توجد سندات قبض',
          text: 'تُنشأ السندات عند تسجيل دفعة على فاتورة.'
        }));
        return;
      }

      list.innerHTML = `
        <div class="table-wrap">
          <table class="table">
            <thead><tr>
              <th>رقم السند</th><th>الفاتورة</th><th>العميل</th>
              <th>التاريخ</th><th>الطريقة</th><th>المبلغ</th><th></th>
            </tr></thead>
            <tbody>${rows.map((p) => `
              <tr class="${p.voided ? 'is-muted' : ''}" data-receipt-row="${attr(p.invoiceId)}" style="cursor:pointer">
                <td class="is-strong ltr">${esc(p.receiptNo || '—')}
                  ${p.voided ? '<span class="badge badge--danger">ملغى</span>' : ''}</td>
                <td class="ltr">${esc(p.invoiceNo || '—')}</td>
                <td>${esc(p.clientName || '—')}</td>
                <td class="num">${esc(p.paidAt || '—')}</td>
                <td>${esc(PAYMENT_METHODS[p.method] || p.method)}</td>
                <td class="num fw-700" style="${p.voided ? 'text-decoration:line-through' : ''}">
                  ${esc(formatMinor(p.amount))}</td>
                <td>
                  <div class="flex gap-1">
                    <button class="btn btn--ghost btn--icon btn--sm" data-print-receipt="${attr(p.id)}" title="طباعة">
                      <i data-lucide="printer"></i></button>
                    <button class="btn btn--ghost btn--icon btn--sm" data-pdf-receipt="${attr(p.id)}" title="تصدير PDF">
                      <i data-lucide="file-down"></i></button>
                  </div>
                </td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>`;

      refreshIcons(list);

      const receiptSheet = (p) => buildReceiptSheet(p, { methodLabel: PAYMENT_METHODS[p.method] || p.method });

      on(list, 'click', '[data-receipt-row]', (e, node) => {
        if (e.target.closest('button')) return;
        location.hash = `#/finance/${node.dataset.receiptRow}`;
      });
      on(list, 'click', '[data-print-receipt]', (e, node) => {
        e.stopPropagation();
        const payment = rows.find((r) => r.id === node.dataset.printReceipt);
        if (payment) printSheet(receiptSheet(payment));
      });
      on(list, 'click', '[data-pdf-receipt]', async (e, node) => {
        e.stopPropagation();
        const payment = rows.find((r) => r.id === node.dataset.pdfReceipt);
        if (!payment) return;
        setBusy(node, true);
        try {
          await downloadPdf(receiptSheet(payment), `luma-receipt-${payment.receiptNo || payment.id.slice(0, 6)}`);
        } finally { setBusy(node, false); }
      });
    },
    (err) => mount($('#rec-list'), readError(err, 'سندات القبض'))
  ));
}

/* ------------------------------------------------------------- expenses */

function paintExpenses(host, unsubs, clients, canManage) {
  const canApprove = can(session.claims, 'finance.approve');
  host.innerHTML = `<div id="exp-list" class="mt-4">
    ${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>`;

  unsubs.push(onSnapshot(
    query(col('expenses'), orderBy('spentAt', 'desc'), limit(200)),
    (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const list = $('#exp-list');
      if (!list) return;

      if (!rows.length) {
        mount(list, emptyState({
          icon: 'trending-down', title: 'لا توجد مصاريف',
          text: 'سجّل مصاريف الوكالة ليتم احتسابها في صافي الربح بعد اعتمادها.'
        }));
        return;
      }

      const approved = rows.filter((r) => r.status === 'approved');
      const pending = rows.filter((r) => r.status === 'pending');

      list.innerHTML = `
        <div class="grid grid-3 mb-4">
          ${stat('check-circle-2', 'success', formatMinor(approved.reduce((s, r) => s + r.amount, 0)), 'مصاريف معتمدة')}
          ${stat('clock', 'warning', formatMinor(pending.reduce((s, r) => s + r.amount, 0)), 'بانتظار الاعتماد')}
          ${stat('hash', 'brand', String(rows.length), 'عدد القيود')}
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr>
              <th>الرقم</th><th>الوصف</th><th>التصنيف</th><th>العميل</th>
              <th>التاريخ</th><th>المبلغ</th><th>الحالة</th><th></th>${canApprove ? '<th></th>' : ''}
            </tr></thead>
            <tbody>${rows.map((e) => `
              <tr>
                <td class="ltr">${esc(e.expenseNo || '—')}</td>
                <td class="is-strong">${esc(e.description)}</td>
                <td>${esc(EXPENSE_CATEGORIES[e.category] || e.category)}</td>
                <td>${esc(e.clientName || '—')}</td>
                <td class="num">${esc(e.spentAt)}</td>
                <td class="num fw-700">${esc(formatMinor(e.amount))}</td>
                <td><span class="badge badge--${attr(EXPENSE_STATUS[e.status]?.badge || '')}">
                  ${esc(EXPENSE_STATUS[e.status]?.ar || e.status)}</span></td>
                <td>
                  <div class="flex gap-1">
                    <button class="btn btn--ghost btn--icon btn--sm" data-print-expense="${attr(e.id)}" title="طباعة">
                      <i data-lucide="printer"></i></button>
                    <button class="btn btn--ghost btn--icon btn--sm" data-pdf-expense="${attr(e.id)}" title="تصدير PDF">
                      <i data-lucide="file-down"></i></button>
                  </div>
                </td>
                ${canApprove ? `<td>${e.status === 'pending' ? `
                  <div class="flex gap-1">
                    <button class="btn btn--success btn--sm" data-approve="${attr(e.id)}">اعتماد</button>
                    <button class="btn btn--ghost btn--sm" data-reject="${attr(e.id)}">رفض</button>
                  </div>` : ''}</td>` : ''}
              </tr>`).join('')}
            </tbody>
          </table>
        </div>`;

      refreshIcons(list);

      const decide = async (expenseId, decision) => {
        try {
          await callFn('decideExpense', { expenseId, decision });
          toastSuccess(decision === 'approved' ? 'تم اعتماد المصروف.' : 'تم رفض المصروف.');
        } catch (err) { reportError(err, 'decide-expense'); }
      };
      on(list, 'click', '[data-approve]', (e, node) => decide(node.dataset.approve, 'approved'));
      on(list, 'click', '[data-reject]', (e, node) => decide(node.dataset.reject, 'rejected'));

      const expenseSheet = (exp) => buildExpenseSheet(exp, {
        categoryLabel: EXPENSE_CATEGORIES[exp.category] || exp.category,
        statusLabel: EXPENSE_STATUS[exp.status]?.ar || exp.status,
        statusTone: EXPENSE_STATUS[exp.status]?.badge || 'neutral'
      });
      on(list, 'click', '[data-print-expense]', (e, node) => {
        const expense = rows.find((r) => r.id === node.dataset.printExpense);
        if (expense) printSheet(expenseSheet(expense));
      });
      on(list, 'click', '[data-pdf-expense]', async (e, node) => {
        const expense = rows.find((r) => r.id === node.dataset.pdfExpense);
        if (!expense) return;
        setBusy(node, true);
        try {
          await downloadPdf(expenseSheet(expense), `luma-expense-${expense.expenseNo || expense.id.slice(0, 6)}`);
        } finally { setBusy(node, false); }
      });
    },
    (err) => mount($('#exp-list'), readError(err, 'المصاريف'))
  ));
}

function openExpenseModal(clients) {
  openModal({
    title: 'تسجيل مصروف',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="e-desc">الوصف <span class="req">*</span></label>
          <input class="input" id="e-desc" maxlength="300" placeholder="اشتراك Adobe لشهر آب">
        </div>
        <div class="field">
          <label class="field__label" for="e-amount">المبلغ (د.أ) <span class="req">*</span></label>
          <input class="input ltr" id="e-amount" type="number" min="0.01" step="0.01">
        </div>
        <div class="field">
          <label class="field__label" for="e-category">التصنيف <span class="req">*</span></label>
          <select class="select" id="e-category">
            ${Object.entries(EXPENSE_CATEGORIES).map(([k, v]) =>
              `<option value="${k}">${esc(v)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="e-date">التاريخ <span class="req">*</span></label>
          <input class="input" id="e-date" type="date" value="${toDateInput(new Date())}">
        </div>
        <div class="field">
          <label class="field__label" for="e-vendor">الجهة / المورد</label>
          <input class="input" id="e-vendor" maxlength="160">
        </div>
        <div class="field">
          <label class="field__label" for="e-client">مرتبط بعميل (اختياري)</label>
          <select class="select" id="e-client">
            <option value="">— مصروف عام —</option>
            ${clients.map((c) => `<option value="${attr(c.id)}">${esc(c.name)}</option>`).join('')}
          </select>
          <div class="field__hint">ربط المصروف بعميل يجعله جزءاً من حساب ربحية ذلك العميل.</div>
        </div>
        <div class="field field--full">
          <label class="field__label" for="e-notes">ملاحظات</label>
          <textarea class="textarea" id="e-notes" rows="2" maxlength="2000"></textarea>
        </div>
      </div>
      <div class="security-note">
        <i data-lucide="info"></i>
        <div>يُسجَّل المصروف بحالة «بانتظار الاعتماد» ولا يُحتسب في صافي الربح حتى يعتمده المسؤول.</div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="e-save"><i data-lucide="check"></i> تسجيل</button>`,
    onMount: (api) => {
      refreshIcons(api.root);
      api.$('#e-save').addEventListener('click', async () => {
        const description = sanitizeText(api.$('#e-desc').value, 300);
        const amount = toMinor(api.$('#e-amount').value);
        if (!description) return toastError('وصف المصروف مطلوب.');
        if (!(amount > 0)) return toastError('أدخل مبلغاً صحيحاً.');

        const button = api.$('#e-save');
        setBusy(button, true);
        try {
          await callFn('saveExpense', {
            description, amount,
            category: api.$('#e-category').value,
            spentAt: api.$('#e-date').value,
            vendor: sanitizeText(api.$('#e-vendor').value, 160),
            clientId: api.$('#e-client').value,
            notes: sanitizeText(api.$('#e-notes').value, 2000)
          });
          toastSuccess('تم تسجيل المصروف — بانتظار الاعتماد.');
          api.close();
        } catch (err) { reportError(err, 'save-expense'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

/* ---------------------------------------------------------- ad budgets */

function paintAdBudgets(host, unsubs, clients, canManage) {
  host.innerHTML = `
    <div class="security-note mt-4">
      <i data-lucide="info"></i>
      <div>
        ميزانية الإعلانات هي <strong>أموال العميل</strong> تمرّ عبر الوكالة —
        لا تُحتسب ضمن إيرادات الوكالة ولا أرباحها، ويظل المتبقي منها حقاً للعميل.
      </div>
    </div>
    ${canManage ? '<button class="btn btn--secondary mt-4" id="new-budget"><i data-lucide="plus"></i> ميزانية إعلانات</button>' : ''}
    <div id="ad-list" class="mt-4">${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>`;
  refreshIcons(host);

  $('#new-budget')?.addEventListener('click', () => openAdBudgetModal(clients));

  unsubs.push(onSnapshot(
    query(col('adBudgets'), orderBy('period', 'desc'), limit(200)),
    (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const list = $('#ad-list');
      if (!list) return;

      if (!rows.length) {
        mount(list, emptyState({
          icon: 'megaphone', title: 'لا توجد ميزانيات إعلانات',
          text: 'سجّل المبلغ الذي استلمته من العميل لإعلاناته، وتابع المصروف والمتبقي.'
        }));
        return;
      }

      const received = rows.reduce((s, b) => s + (b.received || 0), 0);
      const spent = rows.reduce((s, b) => s + (b.spent || 0), 0);

      list.innerHTML = `
        <div class="grid grid-3 mb-4">
          ${stat('download', 'info', formatMinor(received), 'إجمالي المستلم')}
          ${stat('upload', 'warning', formatMinor(spent), 'إجمالي المصروف')}
          ${stat('wallet', 'success', formatMinor(received - spent), 'المتبقي للعملاء')}
        </div>
        <div class="grid grid-auto">${rows.map((b) => {
          const remaining = (b.received || 0) - (b.spent || 0);
          const pct = b.received ? Math.round(((b.spent || 0) / b.received) * 100) : 0;
          return `
            <div class="card">
              <div class="flex justify-between items-start gap-2">
                <div style="min-width:0">
                  <div class="fw-700 truncate">${esc(b.clientName || '')}</div>
                  <div class="fs-xs text-muted">${esc(AD_PLATFORMS[b.platform] || b.platform)} · ${esc(b.period)}</div>
                </div>
                <span class="badge badge--${remaining > 0 ? 'success' : ''}">${pct}%</span>
              </div>
              <div class="progress mt-3"><div class="progress__bar" style="width:${Math.min(pct, 100)}%"></div></div>
              <div class="kv mt-3"><span class="kv__k">المستلم</span>
                <span class="kv__v num">${esc(formatMinor(b.received))}</span></div>
              <div class="kv"><span class="kv__k">المصروف</span>
                <span class="kv__v num">${esc(formatMinor(b.spent || 0))}</span></div>
              <div class="kv"><span class="kv__k fw-700">المتبقي</span>
                <span class="kv__v num fw-700">${esc(formatMinor(remaining))}</span></div>
              <div class="flex gap-2 mt-3">
                <button class="btn btn--ghost btn--icon btn--sm" data-print-budget="${attr(b.id)}" title="طباعة">
                  <i data-lucide="printer"></i></button>
                <button class="btn btn--ghost btn--icon btn--sm" data-pdf-budget="${attr(b.id)}" title="تصدير PDF">
                  <i data-lucide="file-down"></i></button>
                ${canManage && remaining > 0 ? `
                  <button class="btn btn--secondary btn--sm flex-1" data-spend="${attr(b.id)}">
                    <i data-lucide="minus-circle"></i> تسجيل صرف</button>` : ''}
              </div>
            </div>`;
        }).join('')}</div>`;

      refreshIcons(list);
      on(list, 'click', '[data-spend]', (e, node) => {
        const budget = rows.find((r) => r.id === node.dataset.spend);
        if (budget) openAdSpendModal(budget);
      });

      const budgetSheet = (b) => buildAdBudgetSheet(b, { platformLabel: AD_PLATFORMS[b.platform] || b.platform });
      on(list, 'click', '[data-print-budget]', (e, node) => {
        const budget = rows.find((r) => r.id === node.dataset.printBudget);
        if (budget) printSheet(budgetSheet(budget));
      });
      on(list, 'click', '[data-pdf-budget]', async (e, node) => {
        const budget = rows.find((r) => r.id === node.dataset.pdfBudget);
        if (!budget) return;
        setBusy(node, true);
        try {
          await downloadPdf(budgetSheet(budget), `luma-ad-budget-${budget.id}`);
        } finally { setBusy(node, false); }
      });
    },
    (err) => mount($('#ad-list'), readError(err, 'ميزانيات الإعلانات'))
  ));
}

function openAdBudgetModal(clients) {
  const now = new Date();
  const period = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  openModal({
    title: 'ميزانية إعلانات',
    size: 'sm',
    bodyHTML: `
      <div class="field">
        <label class="field__label" for="b-client">العميل <span class="req">*</span></label>
        <select class="select" id="b-client">
          <option value="">— اختر العميل —</option>
          ${clients.map((c) => `<option value="${attr(c.id)}">${esc(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="b-platform">المنصة <span class="req">*</span></label>
        <select class="select" id="b-platform">
          ${Object.entries(AD_PLATFORMS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="b-period">الشهر <span class="req">*</span></label>
        <input class="input ltr" id="b-period" type="month" value="${period}">
      </div>
      <div class="field">
        <label class="field__label" for="b-received">المبلغ المستلم من العميل (د.أ) <span class="req">*</span></label>
        <input class="input ltr" id="b-received" type="number" min="0" step="0.01">
      </div>
      <div class="field">
        <label class="field__label" for="b-notes">ملاحظات</label>
        <textarea class="textarea" id="b-notes" rows="2" maxlength="1000"></textarea>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="b-save"><i data-lucide="check"></i> حفظ</button>`,
    onMount: (api) => {
      refreshIcons(api.root);
      api.$('#b-save').addEventListener('click', async () => {
        const clientId = api.$('#b-client').value;
        const received = toMinor(api.$('#b-received').value);
        if (!clientId) return toastError('اختر العميل.');
        if (!(received >= 0)) return toastError('أدخل مبلغاً صحيحاً.');

        const button = api.$('#b-save');
        setBusy(button, true);
        try {
          await callFn('saveAdBudget', {
            clientId, received,
            platform: api.$('#b-platform').value,
            period: api.$('#b-period').value,
            notes: sanitizeText(api.$('#b-notes').value, 1000)
          });
          toastSuccess('تم حفظ ميزانية الإعلانات.');
          api.close();
        } catch (err) { reportError(err, 'save-ad-budget'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

function openAdSpendModal(budget) {
  const remaining = (budget.received || 0) - (budget.spent || 0);
  openModal({
    title: 'تسجيل صرف إعلاني',
    subtitle: `${budget.clientName} — المتبقي ${formatMinor(remaining)}`,
    size: 'sm',
    bodyHTML: `
      <div class="field">
        <label class="field__label" for="s-amount">المبلغ المصروف (د.أ) <span class="req">*</span></label>
        <input class="input ltr" id="s-amount" type="number" min="0.01" step="0.01"
               max="${(remaining / 100).toFixed(2)}">
        <div class="field__hint">لا يمكن أن يتجاوز الرصيد المتبقي في الميزانية.</div>
      </div>
      <div class="field">
        <label class="field__label" for="s-note">ملاحظة</label>
        <input class="input" id="s-note" maxlength="300" placeholder="حملة العرض الصيفي">
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="s-save">تسجيل</button>`,
    onMount: (api) => {
      api.$('#s-save').addEventListener('click', async () => {
        const amount = toMinor(api.$('#s-amount').value);
        if (!(amount > 0)) return toastError('أدخل مبلغاً صحيحاً.');
        if (amount > remaining) return toastError('المبلغ يتجاوز الرصيد المتبقي.');

        const button = api.$('#s-save');
        setBusy(button, true);
        try {
          await callFn('recordAdSpend', {
            budgetId: budget.id, amount, note: sanitizeText(api.$('#s-note').value, 300)
          });
          toastSuccess('تم تسجيل الصرف.');
          api.close();
        } catch (err) { reportError(err, 'ad-spend'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

/* ========================================================================== */
/* Invoice detail                                                             */
/* ========================================================================== */

async function renderInvoice(container, invoiceId) {
  const unsubs = [];
  const canManage = can(session.claims, 'finance.manage');
  const canVoid = can(session.claims, 'finance.void');

  container.innerHTML = `<div class="page__inner" id="inv-root">
    <div class="skeleton" style="height:320px;border-radius:var(--radius-lg)"></div></div>`;
  const root = $('#inv-root', container);
  let clientRequest = null;

  unsubs.push(onSnapshot(ref('invoices', invoiceId), (snap) => {
    if (!snap.exists()) {
      mount(root, emptyState({ icon: 'file-x', title: 'الفاتورة غير موجودة' }));
      return;
    }
    paint({ id: snap.id, ...snap.data() });
  }, (err) => mount(root, emptyState({
    icon: 'shield-alert', title: 'لا تملك صلاحية عرض هذه الفاتورة', text: err.message
  }))));

  function paint(inv) {
    const meta = INVOICE_STATUS[inv.status] || {};
    const balance = inv.balance ?? (inv.total - (inv.paid || 0));

    root.innerHTML = `
      <div class="page-head">
        <div>
          <div class="flex items-center gap-3" style="flex-wrap:wrap">
            <div class="page-head__title ltr">${esc(inv.invoiceNo || '')}</div>
            <span class="badge badge--${attr(meta.badge || '')}">${esc(meta.ar || inv.status)}</span>
          </div>
          <div class="page-head__sub">
            <a href="#/clients/${attr(inv.clientId)}">${esc(inv.clientName || '')}</a>
            · صدرت ${esc(inv.issueDate || '')}
            ${inv.dueDate ? ` · تستحق ${esc(inv.dueDate)}` : ''}
          </div>
        </div>
        <div class="page-head__actions">
          <a class="btn btn--ghost" href="#/finance"><i data-lucide="arrow-right"></i> رجوع</a>
          <button class="btn btn--secondary" id="print-invoice"><i data-lucide="printer"></i> طباعة</button>
          <button class="btn btn--secondary" id="pdf-invoice"><i data-lucide="file-down"></i> تصدير PDF</button>
          ${canManage && balance > 0 && inv.status !== 'cancelled'
            ? '<button class="btn btn--primary" id="add-payment"><i data-lucide="hand-coins"></i> تسجيل دفعة</button>' : ''}
          ${canVoid && (inv.paid || 0) === 0 && inv.status !== 'cancelled'
            ? '<button class="btn btn--outline-danger" id="cancel-invoice"><i data-lucide="x-circle"></i> إلغاء</button>' : ''}
        </div>
      </div>

      <div class="grid grid-3">
        ${stat('receipt', 'brand', formatMinor(inv.total), 'إجمالي الفاتورة')}
        ${stat('hand-coins', 'success', formatMinor(inv.paid || 0), 'المحصّل')}
        ${stat('wallet', balance > 0 ? 'warning' : 'success', formatMinor(balance), 'المتبقي')}
      </div>

      <div class="grid grid-main mt-4">
        <div class="flex-col gap-4">
          <div class="card">
            <div class="card__head"><div class="card__title"><i data-lucide="list"></i> بنود الفاتورة</div></div>
            <div class="table-wrap">
              <table class="table">
                <thead><tr><th>الوصف</th><th>الكمية</th><th>سعر الوحدة</th><th>الإجمالي</th></tr></thead>
                <tbody>${(inv.items || []).map((it) => `
                  <tr>
                    <td>${esc(it.description)}</td>
                    <td class="num">${esc(String(it.quantity))}</td>
                    <td class="num">${esc(formatMinor(it.unitPrice))}</td>
                    <td class="num fw-700">${esc(formatMinor(it.total))}</td>
                  </tr>`).join('')}
                </tbody>
              </table>
            </div>
            <div class="list-divider"></div>
            <div class="kv"><span class="kv__k">المجموع الفرعي</span>
              <span class="kv__v num">${esc(formatMinor(inv.subtotal))}</span></div>
            ${inv.discount ? `<div class="kv"><span class="kv__k">الخصم</span>
              <span class="kv__v num">− ${esc(formatMinor(inv.discount))}</span></div>` : ''}
            ${inv.tax ? `<div class="kv"><span class="kv__k">الضريبة (${esc(String(inv.taxRate))}%)</span>
              <span class="kv__v num">${esc(formatMinor(inv.tax))}</span></div>` : ''}
            <div class="kv"><span class="kv__k fw-700">الإجمالي</span>
              <span class="kv__v num fw-700">${esc(formatMinor(inv.total))}</span></div>
            ${inv.notes ? `<div class="list-divider"></div>
              <div class="fs-sm text-muted" style="white-space:pre-wrap">${esc(inv.notes)}</div>` : ''}
          </div>
        </div>

        <div class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="hand-coins"></i> سندات القبض</div></div>
          <div id="inv-receipts">${'<div class="skeleton skeleton--text"></div>'.repeat(2)}</div>
        </div>
      </div>`;

    refreshIcons(root);

    // The client's contact person and phone go under "فاتورة إلى", so the
    // client is read once — only when a sheet is actually wanted.
    const invoiceSheet = async () => {
      clientRequest ||= inv.clientId
        ? getOne('clients', inv.clientId).catch(() => null) : Promise.resolve(null);
      const [client] = await Promise.all([clientRequest, primeCompanyProfile()]);
      return buildInvoiceSheet(inv, {
        statusLabel: meta.ar || inv.status,
        statusTone: meta.badge || 'neutral',
        client
      });
    };
    $('#print-invoice')?.addEventListener('click', async () => printSheet(await invoiceSheet()));
    $('#pdf-invoice')?.addEventListener('click', async () => {
      const button = $('#pdf-invoice');
      setBusy(button, true);
      try {
        await downloadPdf(await invoiceSheet(), `luma-invoice-${inv.invoiceNo || inv.id.slice(0, 6)}`);
      } finally { setBusy(button, false); }
    });
    $('#add-payment')?.addEventListener('click', () => openPaymentModal(inv));
    $('#cancel-invoice')?.addEventListener('click', () => cancelInvoice(inv));
  }

  // Receipts live in their own listener so recording a payment refreshes the
  // list without re-rendering the whole invoice.
  unsubs.push(onSnapshot(
    query(col('payments'), where('invoiceId', '==', invoiceId), orderBy('paidAt', 'desc'), limit(100)),
    (snap) => {
      const node = $('#inv-receipts');
      if (!node) return;
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      node.innerHTML = rows.length ? rows.map((p) => `
        <div class="list-row">
          <div class="list-row__body">
            <div class="list-row__title ltr">${esc(p.receiptNo)}
              ${p.voided ? '<span class="badge badge--danger">ملغى</span>' : ''}</div>
            <div class="list-row__sub">
              ${esc(PAYMENT_METHODS[p.method] || p.method)} · ${esc(p.paidAt)}
              ${p.reference ? ` · ${esc(p.reference)}` : ''}
            </div>
          </div>
          <div style="text-align:end">
            <div class="num fw-700" style="${p.voided ? 'text-decoration:line-through' : ''}">
              ${esc(formatMinor(p.amount))}</div>
            ${canVoid && !p.voided
              ? `<button class="btn btn--ghost btn--sm mt-2" data-void="${attr(p.id)}">إلغاء السند</button>` : ''}
          </div>
        </div>`).join('')
        : '<div class="text-muted fs-sm">لم تُسجَّل أي دفعة بعد.</div>';

      $$('[data-void]', node).forEach((b) => b.addEventListener('click', () => voidPayment(b.dataset.void)));
    },
    (err) => console.warn('[luma] receipts', err.code)
  ));

  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}

/* ========================================================================== */
/* Actions                                                                    */
/* ========================================================================== */

function openPaymentModal(invoice) {
  const balance = invoice.balance ?? (invoice.total - (invoice.paid || 0));
  openModal({
    title: 'تسجيل دفعة',
    subtitle: `${invoice.invoiceNo} — المتبقي ${formatMinor(balance)}`,
    size: 'sm',
    bodyHTML: `
      <div class="field">
        <label class="field__label" for="p-amount">المبلغ (د.أ) <span class="req">*</span></label>
        <input class="input ltr" id="p-amount" type="number" min="0.01" step="0.01"
               value="${(balance / 100).toFixed(2)}">
        <div class="field__hint">لا يمكن أن يتجاوز المتبقي على الفاتورة.</div>
      </div>
      <div class="field">
        <label class="field__label" for="p-method">طريقة الدفع <span class="req">*</span></label>
        <select class="select" id="p-method">
          ${Object.entries(PAYMENT_METHODS).map(([k, v]) =>
            `<option value="${k}">${esc(v)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="p-date">تاريخ الدفع <span class="req">*</span></label>
        <input class="input" id="p-date" type="date" value="${toDateInput(new Date())}">
      </div>
      <div class="field">
        <label class="field__label" for="p-ref">المرجع (رقم الحوالة أو الشيك)</label>
        <input class="input ltr" id="p-ref" maxlength="120">
      </div>
      <div class="field">
        <label class="field__label" for="p-notes">ملاحظات</label>
        <textarea class="textarea" id="p-notes" rows="2" maxlength="1000"></textarea>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="p-save"><i data-lucide="check"></i> تسجيل السند</button>`,
    onMount: (api) => {
      refreshIcons(api.root);
      api.$('#p-save').addEventListener('click', async () => {
        const amount = toMinor(api.$('#p-amount').value);
        if (!(amount > 0)) return toastError('أدخل مبلغاً صحيحاً.');
        if (amount > balance) return toastError('المبلغ يتجاوز المتبقي على الفاتورة.');

        const button = api.$('#p-save');
        setBusy(button, true);
        try {
          const result = await callFn('recordPayment', {
            invoiceId: invoice.id,
            amount,
            method: api.$('#p-method').value,
            paidAt: api.$('#p-date').value,
            reference: sanitizeText(api.$('#p-ref').value, 120),
            notes: sanitizeText(api.$('#p-notes').value, 1000)
          });
          toastSuccess(`تم تسجيل السند ${result.receiptNo}.`);
          api.close();
        } catch (err) { reportError(err, 'record-payment'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

async function voidPayment(paymentId) {
  const reason = await promptReason('إلغاء سند القبض',
    'سيُعاد المبلغ إلى رصيد الفاتورة. السند يبقى في السجل مع سبب الإلغاء.');
  if (!reason) return;
  try {
    await callFn('voidPayment', { paymentId, reason });
    toastSuccess('تم إلغاء السند وتحديث رصيد الفاتورة.');
  } catch (err) { reportError(err, 'void-payment'); }
}

async function cancelInvoice(invoice) {
  const reason = await promptReason('إلغاء الفاتورة',
    `سيتم إلغاء الفاتورة ${invoice.invoiceNo}. لا يمكن التراجع.`);
  if (!reason) return;
  try {
    await callFn('cancelInvoice', { invoiceId: invoice.id, reason });
    toastSuccess('تم إلغاء الفاتورة.');
  } catch (err) { reportError(err, 'cancel-invoice'); }
}

/** Small reason prompt shared by the two irreversible actions. */
function promptReason(title, message) {
  return new Promise((resolve) => {
    openModal({
      title,
      size: 'sm',
      bodyHTML: `
        <div class="security-note mb-4" style="background:var(--danger-soft);border-color:rgba(248,113,113,.35)">
          <i data-lucide="alert-triangle" style="color:var(--danger)"></i>
          <div>${esc(message)}</div>
        </div>
        <div class="field">
          <label class="field__label" for="v-reason">السبب <span class="req">*</span></label>
          <textarea class="textarea" id="v-reason" rows="3" maxlength="500"></textarea>
        </div>`,
      footerHTML: `
        <button class="btn btn--ghost" data-modal-close>تراجع</button>
        <button class="btn btn--danger" id="v-go">تأكيد</button>`,
      onMount: (api) => {
        refreshIcons(api.root);
        api.$('#v-go').addEventListener('click', () => {
          const reason = sanitizeText(api.$('#v-reason').value, 500);
          if (!reason) return toastError('السبب مطلوب.');
          api.close();
          resolve(reason);
        });
      },
      onClose: () => resolve(null)
    });
  });
}

/* ------------------------------------------------------- invoice modal */

export function openInvoiceModal(clients, contract = null) {
  let items = contract
    ? [{ description: contract.title, quantity: 1, unitPrice: contract.value }]
    : [{ description: '', quantity: 1, unitPrice: 0 }];

  const lineRow = (item, index) => `
    <tr data-line="${index}">
      <td><input class="input" data-f="description" value="${attr(item.description)}"
                 placeholder="وصف الخدمة" maxlength="300"></td>
      <td style="width:90px"><input class="input ltr" data-f="quantity" type="number"
                 min="1" step="1" value="${item.quantity}"></td>
      <td style="width:130px"><input class="input ltr" data-f="unitPrice" type="number"
                 min="0" step="0.01" value="${(item.unitPrice / 100).toFixed(2)}"></td>
      <td class="num" data-total>${formatMinor(item.quantity * item.unitPrice)}</td>
      <td style="width:40px">
        <button class="icon-btn" data-rm-line="${index}" style="width:28px;height:28px">
          <i data-lucide="x" class="icon-sm"></i></button>
      </td>
    </tr>`;

  openModal({
    title: contract ? `فاتورة من العقد — ${contract.title}` : 'فاتورة جديدة',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="i-client">العميل <span class="req">*</span></label>
          <select class="select" id="i-client" ${contract ? 'disabled' : ''}>
            <option value="">— اختر العميل —</option>
            ${clients.map((c) => `<option value="${attr(c.id)}"
              ${contract?.clientId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="i-issue">تاريخ الإصدار <span class="req">*</span></label>
          <input class="input" id="i-issue" type="date" value="${toDateInput(new Date())}">
        </div>
        <div class="field">
          <label class="field__label" for="i-due">تاريخ الاستحقاق</label>
          <input class="input" id="i-due" type="date">
        </div>
      </div>

      <div class="field">
        <label class="field__label">البنود <span class="req">*</span></label>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>الوصف</th><th>الكمية</th><th>سعر الوحدة (د.أ)</th><th>الإجمالي</th><th></th></tr></thead>
            <tbody id="i-lines">${items.map(lineRow).join('')}</tbody>
          </table>
        </div>
        <button class="btn btn--ghost btn--sm mt-2" id="i-add-line"><i data-lucide="plus"></i> إضافة بند</button>
      </div>

      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="i-discount">الخصم (د.أ)</label>
          <input class="input ltr" id="i-discount" type="number" min="0" step="0.01" value="0">
        </div>
        <div class="field">
          <label class="field__label" for="i-tax">الضريبة (%)</label>
          <input class="input ltr" id="i-tax" type="number" min="0" max="100" step="0.1" value="0">
        </div>
      </div>

      <div class="card card--pad-sm" style="background:var(--bg-inset)">
        <div class="kv"><span class="kv__k">المجموع الفرعي</span>
          <span class="kv__v num" id="i-subtotal">0.00 د.أ</span></div>
        <div class="kv"><span class="kv__k fw-700">الإجمالي</span>
          <span class="kv__v num fw-700" id="i-total">0.00 د.أ</span></div>
      </div>

      <div class="field mt-4">
        <label class="field__label" for="i-notes">ملاحظات</label>
        <textarea class="textarea" id="i-notes" rows="2" maxlength="2000"></textarea>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="i-save"><i data-lucide="check"></i> إصدار الفاتورة</button>`,
    onMount: (api) => {
      refreshIcons(api.root);

      const readLines = () => [...api.root.querySelectorAll('[data-line]')].map((tr) => ({
        description: tr.querySelector('[data-f="description"]').value.trim(),
        quantity: Number(tr.querySelector('[data-f="quantity"]').value) || 0,
        unitPrice: toMinor(tr.querySelector('[data-f="unitPrice"]').value)
      }));

      const recompute = () => {
        const lines = readLines();
        let subtotal = 0;
        [...api.root.querySelectorAll('[data-line]')].forEach((tr, i) => {
          const total = Math.round(lines[i].quantity * lines[i].unitPrice);
          tr.querySelector('[data-total]').textContent = formatMinor(total);
          subtotal += total;
        });
        const discount = toMinor(api.$('#i-discount').value);
        const taxRate = Number(api.$('#i-tax').value) || 0;
        const tax = Math.round(subtotal * (taxRate / 100));
        api.$('#i-subtotal').textContent = formatMinor(subtotal);
        api.$('#i-total').textContent = formatMinor(subtotal + tax - discount);
      };

      const rebind = () => {
        api.root.querySelectorAll('[data-line] input').forEach((input) =>
          input.addEventListener('input', recompute));
        api.root.querySelectorAll('[data-rm-line]').forEach((b) => b.addEventListener('click', () => {
          const rows = [...api.root.querySelectorAll('[data-line]')];
          if (rows.length === 1) return toastError('الفاتورة تحتاج بنداً واحداً على الأقل.');
          b.closest('[data-line]').remove();
          recompute();
        }));
        refreshIcons(api.$('#i-lines'));
      };

      rebind();
      recompute();
      ['#i-discount', '#i-tax'].forEach((s) => api.$(s).addEventListener('input', recompute));

      api.$('#i-add-line').addEventListener('click', () => {
        const index = api.root.querySelectorAll('[data-line]').length;
        api.$('#i-lines').insertAdjacentHTML('beforeend',
          lineRow({ description: '', quantity: 1, unitPrice: 0 }, index));
        rebind();
        recompute();
      });

      api.$('#i-save').addEventListener('click', async () => {
        const clientId = contract ? contract.clientId : api.$('#i-client').value;
        if (!clientId) return toastError('اختر العميل.');
        const lines = readLines();
        if (lines.some((l) => !l.description)) return toastError('أدخل وصفاً لكل بند.');
        if (lines.some((l) => !(l.quantity > 0))) return toastError('الكمية يجب أن تكون أكبر من صفر.');

        const button = api.$('#i-save');
        setBusy(button, true);
        try {
          const result = await callFn('createInvoice', {
            clientId,
            contractId: contract?.id || '',
            issueDate: api.$('#i-issue').value,
            dueDate: api.$('#i-due').value,
            items: lines,
            discount: toMinor(api.$('#i-discount').value),
            taxRate: Number(api.$('#i-tax').value) || 0,
            notes: sanitizeText(api.$('#i-notes').value, 2000)
          });
          toastSuccess(`تم إصدار الفاتورة ${result.invoiceNo}.`);
          api.close();
          location.hash = `#/finance/${result.id}`;
        } catch (err) { reportError(err, 'create-invoice'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

/* ------------------------------------------------------ contract modal */

/**
 * A contract drafted from a quotation. The quotation counts its lines in
 * months (its duration column reads "3 شهور"), so the package runs that many
 * months from today and costs the quotation's total spread over them, billed
 * monthly: 3 × 600.00 د.أ quoted becomes 600.00 د.أ a month for three months.
 * Every value can still be changed in the dialog before it is saved.
 */
export function contractSeedFromQuote(quote, { clientId = '' } = {}) {
  const items = quote.items || [];
  const months = Math.max(1, Math.round(Math.max(1, ...items.map((i) => Number(i.quantity) || 1))));
  const start = new Date();
  const end = new Date(start.getFullYear(), start.getMonth() + months, start.getDate() - 1);
  return {
    clientId,
    title: ((items.length === 1 ? items[0].description : quote.subject) || 'باقة الخدمات').slice(0, 200),
    value: Math.round((quote.total || 0) / months),
    billingCycle: 'monthly',
    startDate: toDateInput(start),
    endDate: toDateInput(end),
    // saveContract holds a package to 30 services of up to 120 characters.
    services: (quote.services || []).slice(0, 30).map((s) => s.slice(0, 120)),
    notes: `بناءً على عرض السعر ${quote.quoteNo || ''}`.trim()
  };
}

/**
 * @param {object} [options]
 * @param {object} [options.seed]  a new contract's starting values, e.g. drafted
 *   from a quotation by contractSeedFromQuote
 * @param {string} [options.quoteId]  the quotation it is built on, and
 * @param {string} [options.leadId]  the won deal both belong to; saveContract
 *   links the three, and the client is then fixed to the deal's
 * @param {Function} [options.onSaved]  called with saveContract's result
 */
export function openContractModal(clients, contract = null, {
  seed = null, quoteId = '', leadId = '', onSaved = null
} = {}) {
  const isEdit = !!contract;
  const form = contract || seed;
  const fromDeal = !isEdit && !!leadId;
  // The monthly quantities: what was saved, else read off the services list.
  const quota = { posts: 0, videos: 0, shoots: 0, ...parsePackageQuota(form?.services || []), ...(form?.quota || {}) };
  openModal({
    title: isEdit ? 'تعديل العقد' : fromDeal ? 'عقد من عرض السعر' : 'عقد جديد',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="c-client">العميل <span class="req">*</span></label>
          <select class="select" id="c-client" ${isEdit || fromDeal ? 'disabled' : ''}>
            <option value="">— اختر العميل —</option>
            ${clients.map((c) => `<option value="${attr(c.id)}"
              ${form?.clientId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="c-title">اسم الباقة <span class="req">*</span></label>
          <input class="input" id="c-title" maxlength="200" value="${attr(form?.title || '')}"
                 placeholder="باقة إدارة السوشيال ميديا">
        </div>
        <div class="field">
          <label class="field__label" for="c-value">قيمة الباقة (د.أ) <span class="req">*</span></label>
          <input class="input ltr" id="c-value" type="number" min="1" step="0.01"
                 value="${form?.value ? (form.value / 100).toFixed(2) : ''}">
        </div>
        <div class="field">
          <label class="field__label" for="c-cycle">دورة الدفع <span class="req">*</span></label>
          <select class="select" id="c-cycle">
            ${Object.entries(BILLING_CYCLES).map(([k, v]) => `<option value="${k}"
              ${form?.billingCycle === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="c-start">تاريخ البداية <span class="req">*</span></label>
          <input class="input" id="c-start" type="date"
                 value="${attr(form?.startDate || toDateInput(new Date()))}">
        </div>
        <div class="field">
          <label class="field__label" for="c-end">تاريخ النهاية <span class="req">*</span></label>
          <input class="input" id="c-end" type="date" value="${attr(form?.endDate || '')}">
        </div>
        <div class="field field--full">
          <label class="field__label" for="c-services">الخدمات المشمولة</label>
          <input class="input" id="c-services" maxlength="4000"
                 value="${attr((form?.services || []).join('، '))}"
                 placeholder="تصميم، إدارة حسابات، تصوير — افصل بينها بفاصلة">
        </div>
        <div class="field field--full">
          <label class="field__label">الكمية الشهرية في الباقة</label>
          <div class="quota-row">
            <label class="quota-row__item"><span>بوست</span>
              <input class="input ltr" id="c-q-posts" type="number" min="0" max="999" step="1" value="${quota.posts || ''}"></label>
            <label class="quota-row__item"><span>فيديو</span>
              <input class="input ltr" id="c-q-videos" type="number" min="0" max="999" step="1" value="${quota.videos || ''}"></label>
            <label class="quota-row__item"><span>جلسة تصوير</span>
              <input class="input ltr" id="c-q-shoots" type="number" min="0" max="999" step="1" value="${quota.shoots || ''}"></label>
          </div>
          <div class="field__hint">تظهر في صفحة العميل مقابل ما نُشر وصُوّر فعلاً كل شهر.</div>
        </div>
        <div class="field field--full">
          <label class="field__label" for="c-notes">ملاحظات</label>
          <textarea class="textarea" id="c-notes" rows="2" maxlength="2000">${esc(form?.notes || '')}</textarea>
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="c-save">${onSaved ? '<i data-lucide="file-down"></i> إنشاء العقد وتصديره'
        : `<i data-lucide="check"></i> ${isEdit ? 'حفظ' : 'إنشاء العقد'}`}</button>`,
    onMount: (api) => {
      refreshIcons(api.root);
      // Fill the quantities from the services as they are typed, until someone
      // types a quantity themselves.
      let quotaTouched = !!form?.quota;
      ['posts', 'videos', 'shoots'].forEach((k) => api.$(`#c-q-${k}`).addEventListener('input', () => { quotaTouched = true; }));
      api.$('#c-services').addEventListener('input', () => {
        if (quotaTouched) return;
        const parsed = parsePackageQuota(api.$('#c-services').value.split(/[،,]/));
        ['posts', 'videos', 'shoots'].forEach((k) => { api.$(`#c-q-${k}`).value = parsed[k] || ''; });
      });
      api.$('#c-save').addEventListener('click', async () => {
        const clientId = isEdit ? contract.clientId : fromDeal ? seed.clientId : api.$('#c-client').value;
        const title = sanitizeText(api.$('#c-title').value, 200);
        const value = toMinor(api.$('#c-value').value);
        const startDate = api.$('#c-start').value;
        const endDate = api.$('#c-end').value;

        if (!clientId) return toastError('اختر العميل.');
        if (!title) return toastError('اسم الباقة مطلوب.');
        if (!(value > 0)) return toastError('أدخل قيمة صحيحة للباقة.');
        if (!startDate || !endDate) return toastError('حدد تاريخي البداية والنهاية.');
        if (new Date(endDate) <= new Date(startDate)) {
          return toastError('تاريخ النهاية يجب أن يكون بعد البداية.');
        }

        const button = api.$('#c-save');
        setBusy(button, true);
        try {
          const result = await callFn('saveContract', {
            contractId: contract?.id || '',
            clientId, title, value, startDate, endDate,
            billingCycle: api.$('#c-cycle').value,
            services: api.$('#c-services').value.split(/[،,]/).map((s) => s.trim()).filter(Boolean),
            notes: sanitizeText(api.$('#c-notes').value, 2000),
            quota: Object.fromEntries(['posts', 'videos', 'shoots'].map((k) =>
              [k, Math.max(0, Math.floor(Number(api.$(`#c-q-${k}`).value) || 0))])),
            ...(fromDeal ? { quoteId, leadId } : {})
          });
          toastSuccess(isEdit ? 'تم حفظ العقد.' : `تم إنشاء العقد ${result.contractNo}.`);
          api.close();
          if (onSaved) await onSaved(result);
        } catch (err) { reportError(err, 'save-contract'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

/* ------------------------------------------------------------- helpers */

function stat(icon, tone, value, label) {
  return `
    <div class="stat">
      <span class="stat__icon stat__icon--${attr(tone)}"><i data-lucide="${attr(icon)}"></i></span>
      <div class="stat__body">
        <div class="stat__value num" style="font-size:var(--fs-xl)">${esc(value)}</div>
        <div class="stat__label">${esc(label)}</div>
      </div>
    </div>`;
}
