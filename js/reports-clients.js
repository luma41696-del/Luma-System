/**
 * تقرير العملاء — every client's month on one page.
 *
 * One row a client: what the package promises (posts, videos, shoots, and
 * the website lines for a client with a store) against what was delivered,
 * plus what was finished, what is still open and what is late. Opening a row
 * shows that client's statement (الكشف): each delivered piece of work with
 * what it put out and who did it, and what is still owed.
 *
 * The numbers are the client page's own (packageSummary), so the package tab
 * and this report can never disagree.
 */

import { esc, attr, refreshIcons, emptyState, setBusy } from './utils/dom.js';
import { toastSuccess, reportError } from './utils/toast.js';
import { col, query, where, orderBy, limit, getMany, getDirectory } from './utils/api.js';
import { typeOf, isOverdue } from './utils/task-model.js';
import { formatDate } from './utils/format.js';
import {
  packageSummary, detailOf, monthNav, thisMonth, shiftMonth, monthLabel, exportPackageReport
} from './client-work.js';

/**
 * Every client task that belongs to a month: due, finished or created in it,
 * plus (for the current month) whatever is still open from before and now
 * late. Each is a range on one field, which needs no extra index. The home
 * page's clients panel counts from this too, so the two always agree.
 * @param {string} month  "YYYY-MM"
 */
export async function loadClientMonthTasks(month) {
  const [y, m] = month.split('-').map(Number);
  const from = new Date(y, m - 1, 1);
  const to = new Date(y, m, 1);
  const range = (field) => getMany(query(col('tasks'),
    where(field, '>=', from), where(field, '<', to), orderBy(field), limit(1500)));
  const late = month === thisMonth()
    ? getMany(query(col('tasks'), where('dueAt', '<', from), orderBy('dueAt', 'desc'), limit(400)))
      .then((list) => list.filter(isOverdue))
    : Promise.resolve([]);
  const lists = await Promise.all([range('dueAt'), range('completedAt'), range('createdAt'), late]);
  const byId = new Map();
  for (const list of lists) for (const t of list) if (!t.deleted && t.clientId) byId.set(t.id, t);
  return [...byId.values()];
}

/**
 * @param {HTMLElement} container
 * @param {{tabs:string}} o  the reports page's tab strip, already marked up
 */
export async function renderClientsReport(container, { tabs = '' } = {}) {
  const state = { month: thisMonth(), search: '', open: new Set(), onlyActive: true };
  let clients = [];
  let tasks = [];
  let rows = [];

  const [directory, clientList] = await Promise.all([
    getDirectory().catch(() => []),
    getMany(query(col('clients'), orderBy('name'), limit(500))).catch(() => [])
  ]);
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  clients = clientList;

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">التقارير والإحصائيات</div>
          <div class="page-head__sub">تقرير جميع العملاء: ما في الباقة، وما تم، وما بقي — لكل عميل كشفه</div>
        </div>
        <div class="page-head__actions">
          <button class="btn btn--secondary" id="rc-print"><i data-lucide="printer"></i> طباعة</button>
          <button class="btn btn--secondary" id="rc-csv"><i data-lucide="table"></i> CSV</button>
          <button class="btn btn--primary" id="rc-pdf"><i data-lucide="file-down"></i> تصدير PDF</button>
        </div>
      </div>
      ${tabs}

      <div class="pub-bar">
        <div id="rc-month"></div>
        <div class="pub-bar__filters">
          <input class="input input--sm" id="rc-search" type="search" placeholder="ابحث عن عميل…" aria-label="بحث">
          <label class="switch"><input type="checkbox" id="rc-active" checked>
            <span class="switch__track"></span><span class="fs-sm">العملاء النشطون فقط</span></label>
        </div>
      </div>

      <div id="rc-stats"></div>
      <div id="rc-body" class="mt-4">${'<div class="skeleton skeleton--row"></div>'.repeat(6)}</div>
    </div>`;
  refreshIcons(container);

  const $ = (sel) => container.querySelector(sel);

  /* --------------------------------------------------------------- data */
  // A month's tasks are those due, finished or created in it, plus (for the
  // current month) whatever is still open from before and now late. Each is
  // a range on one field, which needs no extra index.
  async function load() {
    tasks = await loadClientMonthTasks(state.month);
  }

  function compute() {
    const byClient = new Map();
    for (const t of tasks) {
      if (!byClient.has(t.clientId)) byClient.set(t.clientId, []);
      byClient.get(t.clientId).push(t);
    }
    // Clients the tasks name but the directory doesn't (archived, renamed)
    // still get their row, under the name the task carries.
    const known = new Set(clients.map((c) => c.id));
    const extra = [...byClient.keys()].filter((id) => !known.has(id)).map((id) => ({
      id, name: byClient.get(id)[0]?.clientName || '—', status: 'archived'
    }));

    rows = [...clients, ...extra].map((client) => {
      const own = byClient.get(client.id) || [];
      const s = packageSummary(client, own, state.month);
      return {
        client,
        s,
        late: s.pending.filter(isOverdue).length,
        manager: people[client.accountManagerId]?.displayName || ''
      };
    });
  }

  function visible() {
    const q = state.search.trim().toLowerCase();
    return rows.filter((r) => {
      if (state.onlyActive && r.client.status && r.client.status !== 'active'
          && !r.s.finished.length && !r.s.pending.length) return false;
      if (q && !String(r.client.name || '').toLowerCase().includes(q)) return false;
      return true;
    }).sort((a, b) =>
      (b.s.finished.length + b.s.pending.length) - (a.s.finished.length + a.s.pending.length)
      || String(a.client.name).localeCompare(String(b.client.name), 'ar'));
  }

  /* -------------------------------------------------------------- paint */
  const lineCell = (l) => {
    const pct = l.quota ? Math.min(100, Math.round((l.done / l.quota) * 100)) : 0;
    return `
      <span class="rc-line" style="--c:${l.color}" title="${attr(l.label)}">
        <i data-lucide="${attr(l.icon)}"></i>
        <span class="num"><b>${l.done}</b>/${l.quota || '—'}</span>
        ${l.quota ? `<span class="rc-line__bar"><span style="width:${pct}%"></span></span>` : ''}
      </span>`;
  };

  const workRow = (t, done) => {
    const type = typeOf(t);
    const who = done
      ? (t.completedByName || people[t.completedBy]?.displayName || '')
      : (people[t.responsibleId]?.displayName || '');
    const when = done ? t.completedAt : t.dueAt;
    const detail = done ? detailOf(t) : '';
    return `
      <tr class="${!done && isOverdue(t) ? 'is-late' : ''}" data-open-task="${attr(t.id)}">
        <td class="num">${when ? esc(formatDate(when, { short: true })) : '—'}</td>
        <td><span class="type-chip" style="--type:${type.color}"><i data-lucide="${attr(type.icon)}"></i>${esc(type.ar)}</span></td>
        <td class="is-strong">${esc(t.title)}</td>
        <td>${esc(detail || (done ? '—' : (isOverdue(t) ? 'متأخرة' : 'لم تتم بعد')))}</td>
        <td>${esc(who || '—')}</td>
      </tr>`;
  };

  const statement = (r) => `
    <tr class="rc-statement"><td colspan="7">
      <div class="rc-statement__inner">
        <div class="rc-statement__head">
          <div class="fw-700"><i data-lucide="file-text" class="icon-sm"></i> كشف ${esc(r.client.name)} — ${esc(monthLabel(state.month))}</div>
          <div class="flex gap-2">
            <a class="btn btn--ghost btn--sm" href="#/clients/${attr(r.client.id)}">صفحة العميل</a>
            <button class="btn btn--secondary btn--sm" data-client-pdf="${attr(r.client.id)}"><i data-lucide="file-down"></i> كشف PDF</button>
          </div>
        </div>
        ${r.s.finished.length || r.s.pending.length ? `
          <div class="table-wrap">
            <table class="table table--compact">
              <thead><tr><th>التاريخ</th><th>النوع</th><th>العمل</th><th>الناتج</th><th>المنفّذ</th></tr></thead>
              <tbody>
                ${r.s.finished.map((t) => workRow(t, true)).join('')}
                ${r.s.pending.length ? `<tr class="rc-sub"><td colspan="5">لم يتم بعد (${r.s.pending.length})</td></tr>` : ''}
                ${r.s.pending.map((t) => workRow(t, false)).join('')}
              </tbody>
            </table>
          </div>` : '<div class="text-muted fs-sm">لا أعمال لهذا العميل في هذا الشهر.</div>'}
      </div>
    </td></tr>`;

  function paint() {
    $('#rc-month').innerHTML = monthNav(state.month);
    refreshIcons($('#rc-month'));
    const list = visible();

    const sum = (fn) => list.reduce((n, r) => n + fn(r), 0);
    const finished = sum((r) => r.s.finished.length);
    const pending = sum((r) => r.s.pending.length);
    const late = sum((r) => r.late);
    const withPackage = list.filter((r) => r.s.hasPackage);
    const complete = withPackage.filter((r) => r.s.lines.every((l) => !l.quota || l.done >= l.quota)).length;
    const stat = (icon, tone, value, label) => `
      <div class="stat">
        <span class="stat__icon stat__icon--${attr(tone)}"><i data-lucide="${attr(icon)}"></i></span>
        <div class="stat__body">
          <div class="stat__value num">${esc(value)}</div>
          <div class="stat__label">${esc(label)}</div>
        </div>
      </div>`;
    $('#rc-stats').innerHTML = `
      <div class="grid grid-4 mt-4">
        ${stat('building-2', 'brand', list.length, 'عميل في التقرير')}
        ${stat('check-circle-2', 'success', finished, 'عمل منجز هذا الشهر')}
        ${stat('list-todo', 'info', pending, `لم يتم بعد · ${late} متأخر`)}
        ${stat('package-check', 'purple', `${complete} / ${withPackage.length}`, 'باقات اكتملت')}
      </div>`;
    refreshIcons($('#rc-stats'));

    if (!list.length) {
      $('#rc-body').innerHTML = emptyState({ icon: 'building-2', title: 'لا عملاء في هذا التقرير' });
      refreshIcons($('#rc-body'));
      return;
    }

    $('#rc-body').innerHTML = `
      <div class="card">
        <div class="table-wrap">
          <table class="table rc-table">
            <thead><tr>
              <th>العميل</th><th>الباقة</th><th>ما في الباقة</th>
              <th class="num">منجز</th><th class="num">لم يتم</th><th class="num">متأخر</th><th></th>
            </tr></thead>
            <tbody>
              ${list.map((r) => `
                <tr class="rc-row${state.open.has(r.client.id) ? ' is-open' : ''}" data-row="${attr(r.client.id)}" tabindex="0">
                  <td>
                    <div class="is-strong">${esc(r.client.name)}</div>
                    ${r.manager ? `<div class="fs-2xs text-muted">${esc(r.manager)}</div>` : ''}
                  </td>
                  <td>${r.s.hasPackage
                    ? `${esc(r.client.package?.title || 'باقة')}${r.s.store ? ' <span class="badge" title="له موقع أو متجر"><i data-lucide="globe" class="icon-sm"></i> متجر</span>' : ''}`
                    : '<span class="text-muted fs-sm">غير محددة</span>'}</td>
                  <td><div class="rc-lines">${r.s.hasPackage || r.s.finished.length ? r.s.lines.map(lineCell).join('') : '—'}</div></td>
                  <td class="num">${r.s.finished.length}</td>
                  <td class="num">${r.s.pending.length}</td>
                  <td class="num" style="color:${r.late ? 'var(--danger)' : 'inherit'}">${r.late}</td>
                  <td><button class="btn btn--ghost btn--sm" data-toggle="${attr(r.client.id)}">
                    <i data-lucide="${state.open.has(r.client.id) ? 'chevron-up' : 'chevron-down'}"></i> الكشف</button></td>
                </tr>
                ${state.open.has(r.client.id) ? statement(r) : ''}`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
    refreshIcons($('#rc-body'));
  }

  async function reload() {
    $('#rc-month').innerHTML = monthNav(state.month);
    refreshIcons($('#rc-month'));
    $('#rc-body').innerHTML = '<div class="skeleton skeleton--row"></div>'.repeat(6);
    try {
      await load();
      compute();
      paint();
    } catch (err) {
      $('#rc-body').innerHTML = emptyState({ icon: 'alert-triangle', title: 'تعذّر إنشاء التقرير', text: err.message });
      refreshIcons($('#rc-body'));
    }
  }

  /* ------------------------------------------------------------- events */
  // The month nav is repainted with the page, so its clicks are taken here.
  $('#rc-month').addEventListener('click', (e) => {
    const button = e.target.closest('[data-month-step]');
    if (!button) return;
    const step = Number(button.dataset.monthStep);
    state.month = step === 0 ? thisMonth() : shiftMonth(state.month, step);
    state.open.clear();
    reload();
  });
  $('#rc-search').addEventListener('input', (e) => { state.search = e.target.value; paint(); });
  $('#rc-active').addEventListener('change', (e) => { state.onlyActive = e.target.checked; paint(); });

  $('#rc-body').addEventListener('click', (e) => {
    const pdf = e.target.closest('[data-client-pdf]');
    if (pdf) {
      const r = rows.find((x) => x.client.id === pdf.dataset.clientPdf);
      if (r) exportClientStatement(r, pdf);
      return;
    }
    const taskRow = e.target.closest('[data-open-task]');
    if (taskRow) { location.hash = `#/tasks/${taskRow.dataset.openTask}`; return; }
    if (e.target.closest('a')) return;
    const row = e.target.closest('[data-row]');
    if (!row) return;
    const id = row.dataset.row;
    if (state.open.has(id)) state.open.delete(id); else state.open.add(id);
    paint();
  });
  $('#rc-body').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const row = e.target.closest('[data-row]');
    if (!row) return;
    const id = row.dataset.row;
    if (state.open.has(id)) state.open.delete(id); else state.open.add(id);
    paint();
  });

  /* ------------------------------------------------------------ exports */
  /**
   * What each client got this month, one column a kind of output: posts,
   * the images in them, videos, shoots, products put up on the website and
   * development on it. A figure with a package quota reads "done / quota".
   * The website columns are "—" for a client without a website or store.
   */
  const OUTPUT_COLUMNS = [
    { key: 'posts',    label: 'البوستات' },
    { key: 'images',   label: 'الصور' },
    { key: 'videos',   label: 'الفيديوهات' },
    { key: 'shoots',   label: 'جلسات التصوير' },
    { key: 'products', label: 'النشر على الموقع', store: true },
    { key: 'webDev',   label: 'تطوير الموقع', store: true }
  ];
  const quotaOf = (r, key) => Number(r.s.quota?.[key]) || 0;
  const figure = (done, quota) => (quota ? `${done} / ${quota}` : String(done));
  const outputCell = (r, c) => (c.store && !r.s.store ? '—' : figure(r.s.out[c.key] || 0, quotaOf(r, c.key)));
  const total = (list, fn) => list.reduce((n, r) => n + fn(r), 0);

  function sheet(list) {
    const counted = (key) => total(list, (r) => r.s.out[key] || 0);
    return sheetTools.buildReportSheet({
      title: 'تقرير العملاء',
      subtitle: 'ما في باقة كل عميل، وما تم، وما بقي',
      periodLabel: monthLabel(state.month),
      // The paper is the summary and the one table: each client's statement
      // stays on the screen and in the CSV.
      // Eight columns a client do not fit a portrait page.
      landscape: true,
      sections: [{
        title: 'الملخص',
        rows: [
          ['عدد العملاء', list.length],
          ['أعمال منجزة', total(list, (r) => r.s.finished.length)],
          ['لم يتم بعد', total(list, (r) => r.s.pending.length)],
          ['متأخر', total(list, (r) => r.late)],
          ['البوستات المنشورة', counted('posts')],
          ['الصور المنشورة', counted('images')],
          ['الفيديوهات المنشورة', counted('videos')],
          ['النشر على الموقع (منتجات)', counted('products')]
        ]
      }],
      tables: [
        {
          title: 'جميع العملاء',
          head: ['العميل', 'الباقة', ...OUTPUT_COLUMNS.map((c) => c.label)],
          numeric: [2, 3, 4, 5, 6, 7],
          compact: true,
          rows: list.map((r) => [
            r.client.name,
            r.client.package?.title || (r.s.hasPackage ? 'باقة' : '—'),
            ...OUTPUT_COLUMNS.map((c) => outputCell(r, c))
          ]),
          foot: [
            'المجموع', '',
            ...OUTPUT_COLUMNS.map((c) => figure(counted(c.key), total(list, (r) => quotaOf(r, c.key))))
          ]
        }
      ]
    });
  }

  let sheetTools = null;
  async function tools() {
    if (!sheetTools) {
      sheetTools = await import('./utils/pdf.js');
      await sheetTools.primeCompanyProfile?.();
    }
    return sheetTools;
  }

  /** One client's statement: the same PDF as the package tab on their page. */
  function exportClientStatement(r, button) {
    const own = tasks.filter((t) => t.clientId === r.client.id);
    return exportPackageReport(r.client, own, state.month, people, 'pdf', button);
  }

  $('#rc-print').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    setBusy(button, true);
    try { const t = await tools(); t.printSheet(sheet(visible())); }
    catch (err) { reportError(err, 'clients-report-print'); }
    finally { setBusy(button, false); }
  });
  $('#rc-pdf').addEventListener('click', async (e) => {
    const button = e.currentTarget;
    setBusy(button, true);
    try { const t = await tools(); await t.downloadPdf(sheet(visible()), `luma-clients-${state.month}`); }
    catch (err) { reportError(err, 'clients-report-pdf'); }
    finally { setBusy(button, false); }
  });
  $('#rc-csv').addEventListener('click', async () => {
    const t = await tools();
    const out = [];
    for (const r of visible()) {
      const base = { 'العميل': r.client.name, 'الباقة': r.client.package?.title || '' };
      for (const c of OUTPUT_COLUMNS) base[c.label] = outputCell(r, c);
      for (const task of r.s.finished) {
        out.push({ ...base, 'الحالة': 'منجز', 'التاريخ': formatDate(task.completedAt), 'النوع': typeOf(task).ar,
          'العمل': task.title, 'الناتج': detailOf(task), 'المنفّذ': task.completedByName || '' });
      }
      for (const task of r.s.pending) {
        out.push({ ...base, 'الحالة': isOverdue(task) ? 'متأخر' : 'لم يتم', 'التاريخ': task.dueAt ? formatDate(task.dueAt) : '',
          'النوع': typeOf(task).ar, 'العمل': task.title, 'الناتج': '', 'المنفّذ': people[task.responsibleId]?.displayName || '' });
      }
      if (!r.s.finished.length && !r.s.pending.length) out.push({ ...base, 'الحالة': 'لا أعمال' });
    }
    // Not every row has every column (a client with no work has no task
    // columns), so the header is all of them.
    const headers = [...new Set(out.flatMap((row) => Object.keys(row)))];
    t.downloadCsv(out, `luma-clients-${state.month}`, headers);
    toastSuccess('تم تصدير الملف.');
  });

  await reload();
}
