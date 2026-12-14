/**
 * جدول النشر — every client's publishing for a month on one calendar.
 *
 * The same calendar a client's page shows, across all clients: what goes out
 * on which day, what has gone out, and what is late. Account managers plan
 * from here ("+" on a day adds a publish task), and the month can be sent to
 * a client as a PDF once the client filter narrows it to them.
 *
 * Who sees what follows the tasks themselves: managers read the whole month,
 * everyone else the tasks they are on.
 */

import { session } from './auth.js';
import { can } from './permissions.js';
import { esc, attr, refreshIcons } from './utils/dom.js';
import { col, query, where, orderBy, limit, getMany } from './utils/api.js';
import {
  WORK_TYPES, sumOutput, monthKeyOf, isOverdue, myTasksQuery, watchTasks
} from './utils/task-model.js';
import {
  thisMonth, shiftMonth, monthNav, renderSchedule, exportSchedule
} from './client-work.js';

export async function render(container) {
  const unsubs = [];
  const canSeeAll = can(session.claims, 'dashboard.viewCompany') || can(session.claims, 'tasks.editAll');
  const canAdd = can(session.claims, 'tasks.create');

  const state = { month: thisMonth(), client: 'all', pipeline: false };
  let tasks = [];

  const clients = can(session.claims, 'clients.view')
    ? await getMany(query(col('clients'), orderBy('name'), limit(300))).catch(() => [])
    : [];

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">جدول النشر</div>
          <div class="page-head__sub">ما يُنشر لكل عميل خلال الشهر، وما نُشر فعلاً</div>
        </div>
        <div class="page-head__actions">
          <button class="btn btn--ghost btn--sm" id="pub-print"><i data-lucide="printer"></i> طباعة</button>
          <button class="btn btn--secondary btn--sm" id="pub-pdf"><i data-lucide="file-down"></i> PDF</button>
          ${canAdd ? '<button class="btn btn--primary btn--sm" id="pub-new"><i data-lucide="plus"></i> نشر جديد</button>' : ''}
        </div>
      </div>

      <div class="pub-bar">
        <div id="pub-month"></div>
        <div class="pub-bar__filters">
          <select class="select select--sm" id="pub-client" aria-label="العميل">
            <option value="all">كل العملاء</option>
          </select>
          <label class="switch"><input type="checkbox" id="pub-pipe">
            <span class="switch__track"></span><span class="fs-sm">مراحل الإنتاج</span></label>
        </div>
      </div>

      <div id="pub-stats"></div>
      <div class="card mt-4" id="pub-cal"></div>
      <div id="pub-clients"></div>
    </div>`;
  refreshIcons(container);

  const $ = (sel) => container.querySelector(sel);

  /** The clients worth listing: the directory if readable, else those the tasks name. */
  function clientOptions() {
    const known = new Map(clients.map((c) => [c.id, c.name]));
    for (const t of tasks) if (t.clientId && !known.has(t.clientId)) known.set(t.clientId, t.clientName || '—');
    return [...known.entries()].sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'ar'));
  }

  function paintClientSelect() {
    const select = $('#pub-client');
    select.innerHTML = `<option value="all">كل العملاء</option>${clientOptions().map(([id, name]) =>
      `<option value="${attr(id)}" ${state.client === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}`;
  }

  const inMonth = () => tasks.filter((t) => !t.deleted && t.dueAt && monthKeyOf(t.dueAt) === state.month
    && t.status !== 'cancelled' && (state.client === 'all' || t.clientId === state.client));

  function paint() {
    $('#pub-month').innerHTML = monthNav(state.month);
    refreshIcons($('#pub-month'));

    const month = inMonth();
    // Social publishing and website publishing both go out to the client, so
    // both are on this page; each is counted in its own numbers below.
    const publishes = month.filter((t) => t.workType === 'publish' || t.workType === 'web');
    const published = publishes.filter((t) => t.status === 'completed');
    const late = publishes.filter(isOverdue);
    // sumOutput takes the tasks themselves: handing it outputs already worked
    // out (as this once did) counted everything as zero.
    const out = sumOutput(published);

    const stat = (icon, color, value, label) => `
      <div class="stat">
        <span class="stat__icon" style="background:color-mix(in srgb, ${color} 14%, transparent);color:${color}">
          <i data-lucide="${icon}"></i></span>
        <div class="stat__body">
          <div class="stat__value num">${value}</div>
          <div class="stat__label">${esc(label)}</div>
        </div>
      </div>`;
    $('#pub-stats').innerHTML = `
      <div class="grid pub-stats mt-4">
        ${stat('calendar-range', WORK_TYPES.publish.color, publishes.length, 'نشر مجدول')}
        ${stat('check-circle-2', '#22C55E', published.length, 'تم نشره')}
        ${stat('image', WORK_TYPES.design.color, out.posts, `بوست (${out.images} صورة)`)}
        ${stat('video', WORK_TYPES.video.color, out.videos, 'فيديو منشور')}
        ${stat('globe', WORK_TYPES.web.color, out.products, 'منتج على الموقع')}
        ${stat('alert-triangle', '#EF4444', late.length, 'متأخر')}
      </div>`;
    refreshIcons($('#pub-stats'));

    renderSchedule($('#pub-cal'), {
      tasks: month,
      month: state.month,
      pipeline: state.pipeline,
      showClient: state.client === 'all',
      onAdd: canAdd ? (day) => openNew(day) : null
    });

    // Per-client totals — only useful when the month is across clients.
    if (state.client !== 'all') { $('#pub-clients').innerHTML = ''; return; }
    const byClient = new Map();
    for (const t of publishes) {
      const key = t.clientId || '—';
      if (!byClient.has(key)) byClient.set(key, { name: t.clientName || 'بدون عميل', all: [], done: [] });
      const row = byClient.get(key);
      row.all.push(t);
      if (t.status === 'completed') row.done.push(t);
    }
    const rows = [...byClient.entries()].sort((a, b) => b[1].all.length - a[1].all.length);
    $('#pub-clients').innerHTML = rows.length ? `
      <div class="card mt-4">
        <div class="card__head"><div class="card__title">حسب العميل</div></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>العميل</th><th class="num">مجدول</th><th class="num">نُشر</th>
              <th class="num">بوست</th><th class="num">صور</th><th class="num">فيديو</th>
              <th class="num">منتجات الموقع</th><th></th></tr></thead>
            <tbody>${rows.map(([id, r]) => {
              const o = sumOutput(r.done);
              return `
                <tr>
                  <td><strong>${esc(r.name)}</strong></td>
                  <td class="num">${r.all.length}</td>
                  <td class="num">${r.done.length}</td>
                  <td class="num">${o.posts}</td>
                  <td class="num">${o.images}</td>
                  <td class="num">${o.videos}</td>
                  <td class="num">${o.products}</td>
                  <td>${id !== '—' ? `<button class="btn btn--ghost btn--sm" data-pick-client="${attr(id)}">عرض</button>` : ''}</td>
                </tr>`;
            }).join('')}</tbody>
          </table>
        </div>
      </div>` : '';
    $('#pub-clients').querySelectorAll('[data-pick-client]').forEach((b) => b.addEventListener('click', () => {
      state.client = b.dataset.pickClient;
      paintClientSelect();
      paint();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }));
  }

  async function openNew(day) {
    const { openNewTaskDialog } = await import('./task-add.js');
    openNewTaskDialog({ day, type: 'publish', clientId: state.client !== 'all' ? state.client : undefined });
  }

  /* --------------------------------------------------------------- data */
  // Managers read the month itself (a range on dueAt needs no extra index);
  // everyone else reads their own tasks, which the rules allow.
  let dataUnsub = null;
  function subscribe() {
    dataUnsub?.();
    if (canSeeAll) {
      const [y, m] = state.month.split('-').map(Number);
      const from = new Date(y, m - 1, 1);
      const to = new Date(y, m, 1);
      dataUnsub = watchTasks(
        query(col('tasks'), where('dueAt', '>=', from), where('dueAt', '<', to), orderBy('dueAt'), limit(600)),
        (rows) => { tasks = rows; paintClientSelect(); paint(); }
      );
    } else if (!dataUnsub) {
      dataUnsub = watchTasks(myTasksQuery(session.uid, 300), (rows) => {
        tasks = rows; paintClientSelect(); paint();
      });
    }
  }
  unsubs.push(() => dataUnsub?.());

  /* ------------------------------------------------------------- events */
  // The month nav is repainted with the page, so its clicks are taken here.
  $('#pub-month').addEventListener('click', (e) => {
    const button = e.target.closest('[data-month-step]');
    if (!button) return;
    const step = Number(button.dataset.monthStep);
    state.month = step === 0 ? thisMonth() : shiftMonth(state.month, step);
    if (canSeeAll) subscribe();
    paint();
  });
  $('#pub-client').addEventListener('change', (e) => { state.client = e.target.value; paint(); });
  $('#pub-pipe').addEventListener('change', (e) => { state.pipeline = e.target.checked; paint(); });
  $('#pub-new')?.addEventListener('click', () => openNew(undefined));

  const exportAs = (mode) => (e) => {
    const name = state.client === 'all' ? '' : (clientOptions().find(([id]) => id === state.client)?.[1] || '');
    exportSchedule({
      clientName: name, month: state.month, tasks: inMonth(),
      showClient: state.client === 'all', mode, button: e.currentTarget
    });
  };
  $('#pub-pdf').addEventListener('click', exportAs('pdf'));
  $('#pub-print').addEventListener('click', exportAs('print'));

  paintClientSelect();
  paint();
  subscribe();

  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}
