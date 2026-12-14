/**
 * A client's month of work, three ways:
 *
 *   الباقة       what the contract promises each month (posts, videos, shoots,
 *                and for a client with a website or store, products put up and
 *                development done) against what was delivered, and what is
 *                still owed
 *   جدول النشر   the month's publishing as a calendar, for planning and for
 *                sending to the client
 *   نمو الصفحات  a screenshot of each page every month, read by the assistant
 *                into numbers (followers, posts…) so growth can be followed
 *
 * The first two are counted from the tasks themselves — a finished publish
 * carries how many posts, images and videos went out, a finished shoot is a
 * session — so nobody keeps a second tally that can drift from the work.
 */

import { session } from './auth.js';
import { can } from './permissions.js';
import { $, esc, attr, refreshIcons, emptyState, setBusy } from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, lightbox, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, onSnapshot, getMany, addDoc, updateDoc, deleteDoc,
  callFn, ts
} from './utils/api.js';
import {
  WORK_TYPES, PLATFORMS as PUBLISH_PLATFORMS, typeOf, outputOf, sumOutput, taskMonth,
  monthKeyOf, parsePackageQuota, isOpen, isOverdue, statusLabel
} from './utils/task-model.js';
import { AR_DAYS, AR_DAYS_SHORT, dayKey, formatDate, toMillis, monthTitle } from './utils/format.js';
import { sanitizeText, safeUrl } from './utils/sanitize.js';
import { compressImage, pickFiles } from './utils/upload.js';
import { lineChart } from './utils/charts.js';
import { PLATFORMS as SOCIAL_PLATFORMS } from './clients.js';

/* ------------------------------------------------------------------ months */

/** This month, "YYYY-MM", in the office's timezone. */
export const thisMonth = () => dayKey().slice(0, 7);

export function shiftMonth(key, step) {
  const [y, m] = key.split('-').map(Number);
  const date = new Date(y, m - 1 + step, 1, 12);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  return monthTitle(y, m - 1);
}

/** ◀ month ▶, with a "this month" shortcut when away from it. */
export function monthNav(key, { id = 'month' } = {}) {
  return `
    <div class="month-nav" data-month-nav="${attr(id)}">
      <button type="button" class="btn btn--ghost btn--icon btn--sm" data-month-step="-1" aria-label="الشهر السابق">
        <i data-lucide="chevron-right"></i></button>
      <span class="month-nav__label">${esc(monthLabel(key))}</span>
      <button type="button" class="btn btn--ghost btn--icon btn--sm" data-month-step="1" aria-label="الشهر التالي">
        <i data-lucide="chevron-left"></i></button>
      ${key !== thisMonth() ? '<button type="button" class="btn btn--secondary btn--sm" data-month-step="0">هذا الشهر</button>' : ''}
    </div>`;
}

/** Wire a monthNav inside `host`; `onChange(newKey)` gets the month moved to. */
export function bindMonthNav(host, getKey, onChange) {
  host.querySelector('[data-month-nav]')?.addEventListener('click', (e) => {
    const button = e.target.closest('[data-month-step]');
    if (!button) return;
    const step = Number(button.dataset.monthStep);
    onChange(step === 0 ? thisMonth() : shiftMonth(getKey(), step));
  });
}

/* ----------------------------------------------------------------- package */

/**
 * The lines a package is measured in, in the order they are shown.
 *
 * The website lines (`store`) are services for a client with a website or
 * online store: products put up on it and development done on it. They are
 * shown only for such a client, so everyone else's package stays three lines.
 */
const PACKAGE_LINES = [
  { key: 'posts',    label: 'البوستات المنشورة',   icon: 'image',        color: WORK_TYPES.design.color },
  { key: 'videos',   label: 'الفيديوهات المنشورة',  icon: 'video',        color: WORK_TYPES.video.color },
  { key: 'shoots',   label: 'جلسات التصوير',       icon: 'camera',       color: WORK_TYPES.shoot.color },
  { key: 'products', label: 'منتجات منشورة على الموقع', icon: 'package-plus', color: WORK_TYPES.web.color, store: true },
  { key: 'webDev',   label: 'أعمال تطوير الموقع',  icon: 'code-2',       color: WORK_TYPES.it.color,  store: true }
];

/** Does this client take website services (a site or an online store)? */
export function hasStore(client = {}) {
  const p = client.package || {};
  return !!(p.hasStore || Number(p.products) > 0 || Number(p.webDev) > 0);
}

/** A short line saying what a finished task delivered. */
export function detailOf(task) {
  const out = outputOf(task);
  if (task.workType === 'publish') {
    return [
      out.posts && `${out.posts} منشور`,
      out.images && `${out.images} صورة`,
      out.videos && `${out.videos} فيديو`
    ].filter(Boolean).join(' · ');
  }
  if (task.workType === 'web') {
    return [
      out.products && `${out.products} منتج على الموقع`,
      out.webDev && `${out.webDev} تطوير`
    ].filter(Boolean).join(' · ');
  }
  if (task.workType === 'shoot') return out.shoots > 1 ? `${out.shoots} جلسات` : 'جلسة';
  if (task.workType === 'design') return `${out.designs} تصميم`;
  if (task.workType === 'video') return `${out.edits} فيديو`;
  return '';
}

/**
 * Everything the package tab, the overview card and the report need for one
 * month, computed once.
 */
export function packageSummary(client, tasks, monthKey) {
  const quota = { posts: 0, videos: 0, shoots: 0, products: 0, webDev: 0, ...(client.package || {}) };
  const finished = tasks
    .filter((t) => t.status === 'completed' && monthKeyOf(t.completedAt) === monthKey)
    .sort((a, b) => toMillis(a.completedAt) - toMillis(b.completedAt));
  const out = sumOutput(finished);
  const pending = tasks
    .filter((t) => isOpen(t) && (taskMonth(t) === monthKey || (isOverdue(t) && monthKey === thisMonth())))
    .sort((a, b) => toMillis(a.dueAt) - toMillis(b.dueAt));

  // Website lines show for a client who takes website services, and for
  // anyone whose month has website work in it anyway.
  const store = hasStore(client) || out.products > 0 || out.webDev > 0;

  return {
    quota,
    out,
    hasPackage: !!client.package,
    store,
    lines: PACKAGE_LINES
      .filter((line) => !line.store || store)
      .map((line) => ({
        ...line,
        quota: Number(quota[line.key]) || 0,
        done: out[line.key]
      })),
    finished,
    pending
  };
}

function ring(done, quota, color) {
  const pct = quota ? Math.min(100, Math.round((done / quota) * 100)) : 0;
  return `<div class="pkg-ring" style="--pct:${pct};--ring:${color}">
    <span class="num">${quota ? `${pct}%` : '—'}</span></div>`;
}

/** The compact card on the client's overview: this month, one ring a line. */
export function packageMini(client, tasks) {
  const s = packageSummary(client, tasks, thisMonth());
  if (!s.hasPackage) return '';
  return `
    <div class="card mt-4 pkg-mini">
      <div class="card__head">
        <div class="card__title"><i data-lucide="package"></i> الباقة — ${esc(monthLabel(thisMonth()))}</div>
        <button class="btn btn--ghost btn--sm" data-goto-tab="package">التفاصيل</button>
      </div>
      <div class="pkg-mini__rows${s.store ? ' has-store' : ''}">
        ${s.lines.map((l) => `
          <div class="pkg-mini__row">
            ${ring(l.done, l.quota, l.color)}
            <div>
              <div class="fw-700">${esc(l.label)}</div>
              <div class="fs-xs text-muted num">${l.done} من ${l.quota || '—'}${l.quota ? ` · متبقٍ ${Math.max(0, l.quota - l.done)}` : ''}</div>
            </div>
          </div>`).join('')}
      </div>
    </div>`;
}

/**
 * The package tab.
 * @param {{month:string}} state  survives repaints of the client page
 */
export function packageTab(host, client, tasks, people, state, repaint) {
  const s = packageSummary(client, tasks, state.month);
  const canEdit = can(session.claims, 'clients.edit');

  host.innerHTML = `
    <div class="pkg mt-4">
      <div class="pkg__bar">
        ${monthNav(state.month)}
        <div class="flex gap-2" style="flex-wrap:wrap">
          ${canEdit ? '<button class="btn btn--secondary btn--sm" id="pkg-edit"><i data-lucide="settings-2"></i> تحديد الباقة</button>' : ''}
          <button class="btn btn--ghost btn--sm" id="pkg-print"><i data-lucide="printer"></i> طباعة</button>
          <button class="btn btn--primary btn--sm" id="pkg-pdf"><i data-lucide="file-down"></i> تقرير PDF</button>
        </div>
      </div>

      ${!s.hasPackage ? `
        <div class="security-note mb-4">
          <i data-lucide="package-open"></i>
          <div>لم تُحدَّد مكوّنات باقة هذا العميل بعد (عدد البوستات والفيديوهات وجلسات التصوير شهرياً، ومنتجات الموقع إن كان له متجر).
            ${canEdit ? 'اضغط «تحديد الباقة» — تُقترح الأرقام من العقد إن وُجد.' : ''}</div>
        </div>` : ''}

      <div class="pkg-cards${s.store ? ' has-store' : ''}">
        ${s.lines.map((l) => `
          <div class="pkg-card" style="--ring:${l.color}">
            ${ring(l.done, l.quota, l.color)}
            <div class="pkg-card__body">
              <div class="pkg-card__label"><i data-lucide="${attr(l.icon)}"></i> ${esc(l.label)}</div>
              <div class="pkg-card__value num">${l.done}<span> / ${l.quota || '—'}</span></div>
              <div class="pkg-card__left">${l.quota
                ? (l.done >= l.quota ? 'مكتملة ✓' : `متبقٍ ${Math.max(0, l.quota - l.done)}`)
                : 'غير محددة في الباقة'}</div>
            </div>
          </div>`).join('')}
      </div>

      <div class="pkg-extra">
        <span><i data-lucide="images"></i> صور منشورة <b class="num">${s.out.images}</b></span>
        <span style="--t:${WORK_TYPES.design.color}"><i data-lucide="image"></i> تصاميم منجزة <b class="num">${s.out.designs}</b></span>
        <span style="--t:${WORK_TYPES.video.color}"><i data-lucide="clapperboard"></i> مونتاج منجز <b class="num">${s.out.edits}</b></span>
      </div>

      <div class="grid grid-2 mt-4">
        <div class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="check-circle-2"></i> ما تم إنجازه</div>
            <span class="badge badge--success num">${s.finished.length}</span>
          </div>
          ${s.finished.length ? s.finished.map((t) => workRow(t, people, true)).join('')
            : '<div class="text-muted fs-sm">لا شيء منجز في هذا الشهر بعد.</div>'}
        </div>
        <div class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="clock"></i> لم يتم بعد</div>
            <span class="badge badge--warning num">${s.pending.length}</span>
          </div>
          ${s.pending.length ? s.pending.map((t) => workRow(t, people, false)).join('')
            : '<div class="text-muted fs-sm">لا مهام مفتوحة لهذا الشهر.</div>'}
        </div>
      </div>
    </div>`;

  refreshIcons(host);
  bindMonthNav(host, () => state.month, (key) => { state.month = key; repaint(); });
  host.querySelector('#pkg-edit')?.addEventListener('click', () => openPackageModal(client));
  host.querySelector('#pkg-pdf')?.addEventListener('click', (e) =>
    exportPackageReport(client, tasks, state.month, people, 'pdf', e.currentTarget));
  host.querySelector('#pkg-print')?.addEventListener('click', (e) =>
    exportPackageReport(client, tasks, state.month, people, 'print', e.currentTarget));
  host.querySelectorAll('[data-open-task]').forEach((row) =>
    row.addEventListener('click', () => { location.hash = `#/tasks/${row.dataset.openTask}`; }));
}

function workRow(task, people, done) {
  const type = typeOf(task);
  const who = done
    ? (task.completedByName || people[task.completedBy]?.displayName || '')
    : (people[task.responsibleId]?.displayName || '');
  const when = done ? task.completedAt : task.dueAt;
  return `
    <div class="work-row${!done && isOverdue(task) ? ' is-late' : ''}" data-open-task="${attr(task.id)}"
         style="--type:${type.color}" role="link" tabindex="0">
      <span class="work-row__type"><i data-lucide="${attr(type.icon)}"></i></span>
      <div class="work-row__body">
        <div class="work-row__title">${esc(task.title)}</div>
        <div class="work-row__sub">
          ${esc(type.ar)}${done && detailOf(task) ? ` · ${esc(detailOf(task))}` : ''}${who ? ` · ${esc(who)}` : ''}
        </div>
      </div>
      <span class="work-row__date num">${when ? esc(formatDate(when, { short: true, withYear: false })) : '—'}</span>
    </div>`;
}

/** Set the package's monthly quotas, suggested from the contract when there is one. */
export async function openPackageModal(client) {
  const current = {
    posts: 0, videos: 0, shoots: 0, products: 0, webDev: 0, title: '', siteUrl: '',
    ...(client.package || {})
  };
  // A client already marked for web development starts with the website
  // services open; anyone can still switch them on or off here.
  const storeOn = hasStore(client) || (!client.package && (client.services || []).includes('web'));

  // The contract is only readable with finance access; without it the form
  // still opens, just without a suggestion.
  let contract = null;
  if (can(session.claims, 'finance.view')) {
    const rows = await getMany(query(col('contracts'), where('clientId', '==', client.id), limit(20))).catch(() => []);
    contract = rows
      .filter((c) => c.status !== 'ended' && c.status !== 'cancelled')
      .sort((a, b) => String(b.startDate || '').localeCompare(String(a.startDate || '')))[0] || null;
  }
  const suggested = contract ? { ...parsePackageQuota(contract.services), ...(contract.quota || {}) } : null;

  openModal({
    title: 'مكوّنات الباقة الشهرية',
    subtitle: client.name,
    size: 'sm',
    bodyHTML: `
      ${contract ? `
        <div class="security-note mb-4">
          <i data-lucide="file-signature"></i>
          <div>العقد ${esc(contract.contractNo || '')} — ${esc(contract.title || '')}
            <button type="button" class="btn btn--ghost btn--sm mt-2" id="pk-suggest">
              <i data-lucide="wand-2"></i> تعبئة من العقد</button></div>
        </div>` : ''}
      <div class="field">
        <label class="field__label" for="pk-title">اسم الباقة</label>
        <input class="input" id="pk-title" maxlength="120" value="${attr(current.title || contract?.title || '')}">
      </div>
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="pk-posts">بوستات شهرياً</label>
          <input class="input ltr" id="pk-posts" type="number" min="0" step="1" value="${attr(current.posts || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="pk-videos">فيديوهات شهرياً</label>
          <input class="input ltr" id="pk-videos" type="number" min="0" step="1" value="${attr(current.videos || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="pk-shoots">جلسات تصوير شهرياً</label>
          <input class="input ltr" id="pk-shoots" type="number" min="0" step="1" value="${attr(current.shoots || '')}">
        </div>
      </div>

      <div class="list-divider"></div>
      <label class="switch" style="display:flex;justify-content:space-between;align-items:center;padding:6px 0">
        <span>
          <span class="fw-700"><i data-lucide="globe" class="icon-sm"></i> للعميل موقع أو متجر إلكتروني</span>
          <span class="fs-xs text-muted" style="display:block">تُحسب خدمات النشر على الموقع وتطويره ضمن الباقة</span>
        </span>
        <span style="display:flex;align-items:center">
          <input type="checkbox" id="pk-store" ${storeOn ? 'checked' : ''}>
          <span class="switch__track"></span>
        </span>
      </label>
      <div id="pk-store-fields" ${storeOn ? '' : 'hidden'}>
        <div class="form-grid mt-3">
          <div class="field">
            <label class="field__label" for="pk-products">منتجات تُنشر على الموقع شهرياً</label>
            <input class="input ltr" id="pk-products" type="number" min="0" step="1" value="${attr(current.products || '')}">
          </div>
          <div class="field">
            <label class="field__label" for="pk-webdev">أعمال تطوير الموقع شهرياً</label>
            <input class="input ltr" id="pk-webdev" type="number" min="0" step="1" value="${attr(current.webDev || '')}">
          </div>
        </div>
        <div class="field">
          <label class="field__label" for="pk-site">رابط الموقع أو المتجر <span class="text-muted fs-xs">(اختياري)</span></label>
          <input class="input ltr" id="pk-site" type="url" placeholder="https://"
                 value="${attr(current.siteUrl || client.website || '')}">
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="pk-save"><i data-lucide="check"></i> حفظ</button>`,
    onMount: (api) => {
      api.$('#pk-store').addEventListener('change', (e) => { api.$('#pk-store-fields').hidden = !e.target.checked; });
      api.$('#pk-suggest')?.addEventListener('click', () => {
        api.$('#pk-posts').value = suggested.posts || '';
        api.$('#pk-videos').value = suggested.videos || '';
        api.$('#pk-shoots').value = suggested.shoots || '';
        if (suggested.products || suggested.webDev) {
          api.$('#pk-store').checked = true;
          api.$('#pk-store-fields').hidden = false;
          api.$('#pk-products').value = suggested.products || '';
          api.$('#pk-webdev').value = suggested.webDev || '';
        }
      });
      api.$('#pk-save').addEventListener('click', async () => {
        const n = (id) => Math.max(0, Math.floor(Number(api.$(id).value) || 0));
        const store = api.$('#pk-store').checked;
        const button = api.$('#pk-save');
        setBusy(button, true);
        try {
          await updateDoc(ref('clients', client.id), {
            package: {
              title: sanitizeText(api.$('#pk-title').value, 120),
              posts: n('#pk-posts'),
              videos: n('#pk-videos'),
              shoots: n('#pk-shoots'),
              hasStore: store,
              products: store ? n('#pk-products') : 0,
              webDev: store ? n('#pk-webdev') : 0,
              siteUrl: store ? safeUrl(api.$('#pk-site').value) : '',
              contractId: contract?.id || client.package?.contractId || null,
              updatedBy: session.uid
            },
            updatedAt: ts()
          });
          toastSuccess('تم حفظ مكوّنات الباقة.');
          api.close();
        } catch (err) {
          reportError(err, 'package-save');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}

/** The month's package report, as a PDF or straight to the printer. */
export async function exportPackageReport(client, tasks, monthKey, people, mode = 'pdf', button = null) {
  setBusy(button, true);
  try {
    const { buildPackageReportSheet, downloadPdf, printSheet, primeCompanyProfile } = await import('./utils/pdf.js');
    await primeCompanyProfile();
    const s = packageSummary(client, tasks, monthKey);
    const html = buildPackageReportSheet({
      clientName: client.name,
      contactPerson: client.contactPerson,
      packageName: client.package?.title || '',
      monthLabel: monthLabel(monthKey),
      lines: [
        ...s.lines.map((l) => ({ label: l.label, quota: l.quota, done: l.done })),
        { label: 'الصور في المنشورات', quota: 0, done: s.out.images }
      ],
      delivered: s.finished.map((t) => ({
        date: formatDate(t.completedAt, { short: true }),
        type: typeOf(t).ar,
        title: t.title,
        detail: detailOf(t),
        by: t.completedByName || people[t.completedBy]?.displayName || ''
      })),
      pending: s.pending.map((t) => ({
        type: typeOf(t).ar,
        title: t.title,
        date: t.dueAt ? formatDate(t.dueAt, { short: true }) : ''
      })),
      managerName: people[client.accountManagerId]?.displayName || ''
    });
    if (mode === 'print') printSheet(html);
    else await downloadPdf(html, `luma-package-${monthKey}`);
  } catch (err) {
    reportError(err, 'package-report');
  } finally {
    setBusy(button, false);
  }
}

/* ------------------------------------------------------ publishing schedule */

// What goes out to the client: social publishing, and website publishing.
const SCHEDULE_TYPES = ['publish', 'web'];
const PIPELINE_TYPES = ['design', 'video', 'shoot', 'publish', 'web'];

/**
 * A month of publishing as a calendar.
 *
 * @param {HTMLElement} host
 * @param {object} o
 * @param {object[]} o.tasks        tasks to place (any; filtered here)
 * @param {string}   o.month        "YYYY-MM"
 * @param {boolean}  [o.pipeline]   also show the design/edit/shoot steps
 * @param {boolean}  [o.showClient] name the client on each entry
 * @param {(day:string)=>void} [o.onAdd]  "+" on a day
 */
export function renderSchedule(host, { tasks, month, pipeline = false, showClient = false, onAdd = null }) {
  const types = pipeline ? PIPELINE_TYPES : SCHEDULE_TYPES;
  const entries = tasks.filter((t) => types.includes(t.workType) && t.dueAt
    && monthKeyOf(t.dueAt) === month && t.status !== 'cancelled');
  const byDay = new Map();
  for (const task of entries) {
    const key = dayKey(toMillis(task.dueAt));
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(task);
  }

  const [y, m] = month.split('-').map(Number);
  const first = new Date(y, m - 1, 1, 12);
  const days = new Date(y, m, 0).getDate();
  const today = dayKey();
  const keyOf = (d) => `${month}-${String(d).padStart(2, '0')}`;

  const entry = (t) => {
    const type = typeOf(t);
    const done = t.status === 'completed';
    const label = showClient && t.clientName ? t.clientName : t.title;
    return `<button type="button" class="sched-item${done ? ' is-done' : ''}${isOverdue(t) ? ' is-late' : ''}"
               style="--type:${type.color}" data-open-task="${attr(t.id)}" title="${attr(`${type.ar} — ${t.title}`)}">
              <i data-lucide="${attr(done ? 'check' : type.icon)}"></i><span>${esc(label)}</span></button>`;
  };

  const cells = [];
  for (let i = 0; i < first.getDay(); i += 1) cells.push('<div class="sched-cell is-blank"></div>');
  for (let d = 1; d <= days; d += 1) {
    const key = keyOf(d);
    const items = byDay.get(key) || [];
    cells.push(`
      <div class="sched-cell${key === today ? ' is-today' : ''}${key < today ? ' is-past' : ''}">
        <div class="sched-cell__head">
          <span class="sched-cell__num num">${d}</span>
          ${onAdd ? `<button type="button" class="sched-add" data-sched-add="${attr(key)}" aria-label="إضافة نشر">
            <i data-lucide="plus"></i></button>` : ''}
        </div>
        <div class="sched-cell__items">${items.map(entry).join('')}</div>
      </div>`);
  }

  // The agenda: the same entries as a list of days, which is what a phone shows.
  const agenda = [...byDay.keys()].sort().map((key) => {
    const date = new Date(`${key}T12:00:00`);
    return `
      <div class="sched-day${key === today ? ' is-today' : ''}">
        <div class="sched-day__date">
          <span class="num">${date.getDate()}</span><small>${esc(AR_DAYS_SHORT[date.getDay()])}</small>
        </div>
        <div class="sched-day__items">${byDay.get(key).map(entry).join('')}</div>
      </div>`;
  }).join('');

  const done = entries.filter((t) => t.status === 'completed').length;
  host.innerHTML = `
    <div class="sched">
      <div class="sched__legend">
        <span class="num">${entries.length}</span> مجدولة · <span class="num">${done}</span> منشورة
        ${pipeline ? PIPELINE_TYPES.map((k) => `<span class="sched__key" style="--type:${WORK_TYPES[k].color}">${esc(WORK_TYPES[k].ar)}</span>`).join('') : ''}
      </div>
      <div class="sched-grid">
        ${AR_DAYS_SHORT.map((d) => `<div class="sched-dow">${esc(d)}</div>`).join('')}
        ${cells.join('')}
      </div>
      <div class="sched-agenda">${agenda || emptyState({ icon: 'calendar-x', title: 'لا يوجد نشر مجدول هذا الشهر' })}</div>
    </div>`;
  refreshIcons(host);

  host.querySelectorAll('[data-open-task]').forEach((b) =>
    b.addEventListener('click', () => { location.hash = `#/tasks/${b.dataset.openTask}`; }));
  host.querySelectorAll('[data-sched-add]').forEach((b) =>
    b.addEventListener('click', () => onAdd?.(b.dataset.schedAdd)));
}

/** The month's publishing as a PDF or print, for the client. */
export async function exportSchedule({ clientName = '', month, tasks, showClient = false, mode = 'pdf', button = null }) {
  setBusy(button, true);
  try {
    const { buildPublishingScheduleSheet, downloadPdf, printSheet, primeCompanyProfile } = await import('./utils/pdf.js');
    await primeCompanyProfile();
    const rows = tasks
      .filter((t) => SCHEDULE_TYPES.includes(t.workType) && t.dueAt && monthKeyOf(t.dueAt) === month && t.status !== 'cancelled')
      .sort((a, b) => toMillis(a.dueAt) - toMillis(b.dueAt))
      .map((t) => ({
        date: formatDate(t.dueAt, { short: true }),
        day: AR_DAYS[new Date(toMillis(t.dueAt)).getDay()],
        client: t.clientName || '',
        content: t.description ? `${t.title} — ${t.description.split('\n')[0].slice(0, 90)}` : t.title,
        platforms: t.workType === 'web'
          ? 'الموقع الإلكتروني'
          : (t.platforms || []).map((k) => PUBLISH_PLATFORMS[k]?.ar || k).join('، '),
        status: t.status === 'completed' ? 'نُشر' : (isOverdue(t) ? 'متأخر' : statusLabel(t.status))
      }));
    const html = buildPublishingScheduleSheet({ clientName, monthLabel: monthLabel(month), rows, showClient });
    if (mode === 'print') printSheet(html);
    else await downloadPdf(html, `luma-schedule-${month}`);
  } catch (err) {
    reportError(err, 'schedule-export');
  } finally {
    setBusy(button, false);
  }
}

/** The schedule tab on a client's page. */
export function scheduleTab(host, client, tasks, state, repaint) {
  const canAdd = can(session.claims, 'tasks.create');
  host.innerHTML = `
    <div class="mt-4">
      <div class="pkg__bar">
        ${monthNav(state.month)}
        <div class="flex gap-2 items-center" style="flex-wrap:wrap">
          <label class="switch"><input type="checkbox" id="sch-pipe" ${state.pipeline ? 'checked' : ''}>
            <span class="switch__track"></span><span class="fs-sm">مراحل الإنتاج</span></label>
          <button class="btn btn--ghost btn--sm" id="sch-print"><i data-lucide="printer"></i> طباعة</button>
          <button class="btn btn--primary btn--sm" id="sch-pdf"><i data-lucide="file-down"></i> PDF للعميل</button>
        </div>
      </div>
      <div id="sch-host"></div>
    </div>`;
  refreshIcons(host);
  bindMonthNav(host, () => state.month, (key) => { state.month = key; repaint(); });
  host.querySelector('#sch-pipe').addEventListener('change', (e) => { state.pipeline = e.target.checked; repaint(); });

  renderSchedule(host.querySelector('#sch-host'), {
    tasks, month: state.month, pipeline: state.pipeline,
    onAdd: canAdd ? async (day) => (await import('./task-add.js')).openNewTaskDialog({
      day, type: 'publish', clientId: client.id
    }) : null
  });

  const run = (mode) => (e) => exportSchedule({
    clientName: client.name, month: state.month, tasks, mode, button: e.currentTarget
  });
  host.querySelector('#sch-pdf').addEventListener('click', run('pdf'));
  host.querySelector('#sch-print').addEventListener('click', run('print'));
}

/* ------------------------------------------------------------ page growth */

/** The numbers read off a page screenshot, in display order. */
const INSIGHT_FIELDS = [
  { key: 'followers', label: 'المتابعون' },
  { key: 'following', label: 'يتابع' },
  { key: 'posts',     label: 'عدد المنشورات' },
  { key: 'likes',     label: 'الإعجابات' },
  { key: 'reach',     label: 'الوصول / المشاهدات' },
  { key: 'engagement', label: 'نسبة التفاعل %', decimal: true }
];

const compact = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1e4) return `${(v / 1e3).toFixed(v >= 1e5 ? 0 : 1)}K`;
  return v.toLocaleString('en-US');
};

/** Re-encode a screenshot small enough to keep on the record and send to the reader. */
async function screenshotToDataUrl(file) {
  for (const [size, quality] of [[1400, 0.82], [1100, 0.76], [860, 0.7]]) {
    const shrunk = await compressImage(file, { maxSize: size, quality });
    if (shrunk.size <= 380 * 1024) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('تعذّرت قراءة الصورة.'));
        reader.readAsDataURL(shrunk);
      });
    }
  }
  throw new Error('الصورة كبيرة جداً — قصّها إلى الجزء الذي يظهر فيه عدد المتابعين.');
}

/** The page-growth tab: one screenshot per page per month, read into numbers. */
export function insightsTab(host, client, unsubs) {
  const canEdit = can(session.claims, 'clients.edit');
  host.innerHTML = `
    <div class="mt-4">
      <div class="pkg__bar">
        <div>
          <div class="fw-700">نمو صفحات العميل</div>
          <div class="fs-xs text-muted">ارفع لقطة شاشة لكل صفحة مرة كل شهر — يقرأ النظام الأرقام منها تلقائياً.</div>
        </div>
        ${canEdit ? '<button class="btn btn--primary btn--sm" id="ins-add"><i data-lucide="image-up"></i> رفع لقطة شاشة</button>' : ''}
      </div>
      <div id="ins-body">${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>
    </div>`;
  refreshIcons(host);
  host.querySelector('#ins-add')?.addEventListener('click', () => startSnapshot(client));

  unsubs.push(onSnapshot(
    query(col('clients', client.id, 'insights'), orderBy('month', 'desc'), limit(120)),
    (snap) => paintInsights(host.querySelector('#ins-body'), client, snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
    (err) => { host.querySelector('#ins-body').innerHTML = `<div class="card">${esc(err.message)}</div>`; }
  ));
}

function paintInsights(body, client, rows) {
  if (!body) return;
  const month = thisMonth();
  const platforms = [...new Set(rows.map((r) => r.platform))];
  const missing = !rows.some((r) => r.month === month);

  if (!rows.length) {
    body.innerHTML = emptyState({
      icon: 'trending-up',
      title: 'لا توجد لقطات بعد',
      text: 'ارفع لقطة شاشة لصفحة العميل (إنستغرام، فيسبوك، تيك توك…) ليُسجَّل عدد المتابعين وشكل الصفحة لهذا الشهر.'
    });
    refreshIcons(body);
    return;
  }

  const latestOf = (p) => rows.filter((r) => r.platform === p).sort((a, b) => b.month.localeCompare(a.month));
  body.innerHTML = `
    ${missing ? `
      <div class="security-note mb-4" style="border-color:rgba(251,191,36,.45);background:var(--warning-soft)">
        <i data-lucide="bell-ring" style="color:var(--warning)"></i>
        <div>لم تُرفع لقطات شهر ${esc(monthLabel(month))} بعد. حدّث بيانات الصفحات لهذا الشهر.</div>
      </div>` : ''}

    <div class="ins-cards">
      ${platforms.map((p) => {
        const [now, before] = latestOf(p);
        const delta = before ? (Number(now.followers) || 0) - (Number(before.followers) || 0) : null;
        const meta = SOCIAL_PLATFORMS[p] || { ar: p, icon: 'globe' };
        return `
          <div class="ins-card">
            <div class="ins-card__head"><i data-lucide="${attr(meta.icon)}"></i> ${esc(meta.ar)}
              ${now.handle ? `<span class="fs-xs text-muted ltr">@${esc(now.handle)}</span>` : ''}</div>
            <div class="ins-card__value num">${compact(now.followers)}</div>
            <div class="ins-card__label">متابع · ${esc(monthLabel(now.month))}</div>
            ${delta !== null ? `<div class="ins-card__delta ${delta >= 0 ? 'is-up' : 'is-down'}">
              <i data-lucide="${delta >= 0 ? 'trending-up' : 'trending-down'}"></i>
              <span class="num">${delta >= 0 ? '+' : '-'}${compact(Math.abs(delta))}</span>
              عن ${esc(monthLabel(before.month))}</div>` : ''}
          </div>`;
      }).join('')}
    </div>

    ${rows.length > 1 ? `
      <div class="card mt-4">
        <div class="card__head"><div class="card__title"><i data-lucide="line-chart"></i> المتابعون عبر الأشهر</div></div>
        <div class="chart-box" style="height:240px"><canvas id="ins-chart"></canvas></div>
      </div>` : ''}

    <div class="ins-timeline mt-4">
      ${[...new Set(rows.map((r) => r.month))].map((m) => `
        <section class="ins-month">
          <div class="ins-month__title">${esc(monthLabel(m))}</div>
          <div class="ins-month__grid">
            ${rows.filter((r) => r.month === m).map((r) => `
              <article class="ins-shot">
                ${r.image ? `<button type="button" class="ins-shot__img" data-zoom="${attr(r.id)}">
                  <img src="${attr(r.image)}" alt="${attr(SOCIAL_PLATFORMS[r.platform]?.ar || r.platform)}" loading="lazy"></button>` : ''}
                <div class="ins-shot__body">
                  <div class="fw-700">${esc(SOCIAL_PLATFORMS[r.platform]?.ar || r.platform)}</div>
                  <div class="ins-shot__nums">
                    ${INSIGHT_FIELDS.filter((f) => r[f.key] !== null && r[f.key] !== undefined && r[f.key] !== '')
                      .map((f) => `<span>${esc(f.label)} <b class="num">${f.decimal ? r[f.key] : compact(r[f.key])}</b></span>`).join('')}
                  </div>
                  ${r.notes ? `<div class="fs-xs text-muted mt-2">${esc(r.notes)}</div>` : ''}
                  ${can(session.claims, 'clients.edit') ? `
                    <button type="button" class="btn btn--ghost btn--sm mt-2" data-del-insight="${attr(r.id)}">
                      <i data-lucide="trash-2"></i> حذف</button>` : ''}
                </div>
              </article>`).join('')}
          </div>
        </section>`).join('')}
    </div>`;
  refreshIcons(body);

  body.querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
    const row = rows.find((r) => r.id === b.dataset.zoom);
    if (row?.image) lightbox(row.image);
  }));
  body.querySelectorAll('[data-del-insight]').forEach((b) => b.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'حذف اللقطة', message: 'ستُحذف هذه اللقطة وأرقامها من سجل العميل.', confirmText: 'حذف', danger: true
    });
    if (!ok) return;
    try { await deleteDoc(ref('clients', client.id, 'insights', b.dataset.delInsight)); }
    catch (err) { reportError(err, 'insight-delete'); }
  }));

  if (rows.length > 1) {
    const months = [...new Set(rows.map((r) => r.month))].sort();
    lineChart('ins-chart', months.map(monthLabel), platforms.map((p) => ({
      label: SOCIAL_PLATFORMS[p]?.ar || p,
      data: months.map((m) => Number(rows.find((r) => r.platform === p && r.month === m)?.followers) || null),
      spanGaps: true,
      fill: false
    })));
  }
}

/** Pick a screenshot, read it, let the person check the numbers, save. */
async function startSnapshot(client) {
  const [file] = await pickFiles({ accept: 'image/*' });
  if (!file) return;
  let image;
  try {
    image = await screenshotToDataUrl(file);
  } catch (err) {
    toastError(err.message);
    return;
  }

  const accounts = await getMany(query(col('clients', client.id, 'social'), limit(20))).catch(() => []);
  const guessPlatform = accounts[0]?.platform || 'instagram';

  openModal({
    title: 'بيانات الصفحة من لقطة الشاشة',
    subtitle: client.name,
    size: 'lg',
    bodyHTML: `
      <div class="ins-read">
        <div class="ins-read__img"><img src="${attr(image)}" alt="لقطة الشاشة"></div>
        <div class="ins-read__form">
          <div class="ins-read__status" id="ir-status">
            <span class="spinner"></span> يقرأ النظام الأرقام من الصورة…
          </div>
          <div class="form-grid">
            <div class="field">
              <label class="field__label" for="ir-platform">المنصة</label>
              <select class="select" id="ir-platform">
                ${Object.entries(SOCIAL_PLATFORMS).filter(([k]) => k !== 'website').map(([k, v]) => `
                  <option value="${k}" ${k === guessPlatform ? 'selected' : ''}>${esc(v.ar)}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label class="field__label" for="ir-month">الشهر</label>
              <input class="input" id="ir-month" type="month" value="${attr(thisMonth())}">
            </div>
            <div class="field">
              <label class="field__label" for="ir-handle">اسم الحساب</label>
              <input class="input ltr" id="ir-handle" maxlength="80" placeholder="username">
            </div>
            ${INSIGHT_FIELDS.map((f) => `
              <div class="field">
                <label class="field__label" for="ir-${f.key}">${esc(f.label)}</label>
                <input class="input ltr" id="ir-${f.key}" type="number" min="0" step="${f.decimal ? '0.01' : '1'}">
              </div>`).join('')}
            <div class="field field--full">
              <label class="field__label" for="ir-notes">ملاحظات عن شكل الصفحة</label>
              <textarea class="textarea" id="ir-notes" rows="3" maxlength="1000"></textarea>
            </div>
          </div>
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="ir-save"><i data-lucide="check"></i> حفظ البيانات</button>`,
    onMount: async (api) => {
      const status = api.$('#ir-status');
      const setValue = (id, value) => {
        if (value === null || value === undefined || value === '') return;
        const input = api.$(id);
        if (input && !input.value) input.value = value;
      };
      try {
        const read = await callFn('readSocialSnapshot', { image });
        if (read.platform && SOCIAL_PLATFORMS[read.platform]) api.$('#ir-platform').value = read.platform;
        setValue('#ir-handle', read.handle);
        INSIGHT_FIELDS.forEach((f) => setValue(`#ir-${f.key}`, read[f.key]));
        setValue('#ir-notes', read.summary);
        status.innerHTML = '<i data-lucide="sparkles"></i> قُرئت الأرقام — راجعها قبل الحفظ.';
        status.classList.add('is-ok');
      } catch (err) {
        status.innerHTML = `<i data-lucide="pencil"></i> ${esc(err?.message || 'تعذّرت القراءة التلقائية')} — أدخل الأرقام يدوياً.`;
        status.classList.add('is-warn');
      }
      refreshIcons(status);

      api.$('#ir-save').addEventListener('click', async () => {
        const month = api.$('#ir-month').value;
        if (!/^\d{4}-\d{2}$/.test(month)) { toastError('اختر الشهر.'); return; }
        const num = (key, decimal) => {
          const raw = api.$(`#ir-${key}`).value;
          if (raw === '') return null;
          const v = Math.max(0, Number(raw) || 0);
          return decimal ? Math.round(v * 100) / 100 : Math.round(v);
        };
        const payload = {
          platform: api.$('#ir-platform').value,
          month,
          handle: sanitizeText(api.$('#ir-handle').value.replace(/^@/, ''), 80),
          notes: sanitizeText(api.$('#ir-notes').value, 1000),
          image,
          createdBy: session.uid,
          createdAt: ts()
        };
        INSIGHT_FIELDS.forEach((f) => { payload[f.key] = num(f.key, f.decimal); });
        if (payload.followers === null) { toastError('أدخل عدد المتابعين على الأقل.'); return; }

        const button = api.$('#ir-save');
        setBusy(button, true);
        try {
          await addDoc(col('clients', client.id, 'insights'), payload);
          // The month the page was last brought up to date — what the
          // reminder on the client list and page reads.
          if (month >= (client.insightsMonth || '')) {
            await updateDoc(ref('clients', client.id), { insightsMonth: month, updatedAt: ts() }).catch(() => {});
          }
          toastSuccess('تم حفظ بيانات الصفحة.');
          api.close();
        } catch (err) {
          reportError(err, 'insight-save');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}
