/**
 * Home dashboard. Renders one of two layouts depending on the viewer:
 *   • dashboard.viewCompany, or a team lead who edits every task (the account
 *     manager runs the team) → the team view
 *   • otherwise              → personal employee view
 * Both are driven by live Firestore data, never by placeholder numbers.
 */

import { session } from './auth.js';
import { can, rolesLabel, isTeamLead, DEPARTMENT_META, departmentBadge } from './permissions.js';
import { $, $$, esc, attr, refreshIcons, avatarHTML, avatarWithPresence, avatarStack, emptyState } from './utils/dom.js';
import { reportError, toastSuccess } from './utils/toast.js';
import {
  col, query, where, orderBy, limit, onSnapshot, getMany, getDirectory, getUsers
} from './utils/api.js';
import {
  TASK_STATUSES, PRIORITIES, WORK_TYPES, TASK_TYPE_ORDER, summarize, dailySeries, isOverdue,
  typeOf, departmentOfTask, myTasksQuery, allTasksQuery, watchTasks
} from './utils/task-model.js';
import {
  formatDate, formatTime, formatDuration, timeAgo, toMillis, AR_DAYS_SHORT,
  startOfMonth, weekdayIndex, dayKey, isToday, monthTitle
} from './utils/format.js';
import { recordTable } from './utils/record-table.js';
import {
  watchAllPresence, presence, onSelfPresence, WORK_STATES,
  confirmStartBreak, confirmEndBreak
} from './utils/presence.js';
import { doughnutChart, barChart, releaseCharts } from './utils/charts.js';

export async function render(container, ctx) {
  const isManagerView = can(session.claims, 'dashboard.viewCompany') ||
    (can(session.claims, 'dashboard.viewTeam') && can(session.claims, 'tasks.editAll'));

  container.innerHTML = `
    <div class="page__inner">
      <div id="dash-announce"></div>
      <div id="dash-root"></div>
    </div>`;
  const root = $('#dash-root', container);
  const announceHost = $('#dash-announce', container);
  const scope = createScope(root);
  const teardown = () => scope.dispose();

  // Above everything else on purpose: a notice nobody scrolls to is a notice
  // nobody read.
  const { mountAnnouncements } = await import('./announcements.js');
  if (!scope.live) return teardown;
  scope.add(mountAnnouncements(announceHost));

  if (isManagerView) await renderManager(root, scope);
  else await renderEmployee(root, scope);

  return teardown;
}

/**
 * Everything one render of the dashboard owns: listener unsubscribes, timers
 * and charts.
 *
 * The router can only tear a page down with the function render() returns,
 * so it cannot do so before render() finishes — and the user may have left
 * by then, or left and come back, which starts a second render into the same
 * container and detaches this one's root. Until the teardown arrives, every
 * callback checks `live` before touching the page, and every element is
 * looked up inside `root` rather than the document, so a newer render's
 * elements are never mistaken for this one's. Anything registered after
 * dispose() is undone on the spot instead of being left running.
 */
function createScope(root) {
  const cleanups = [];
  const charts = [];
  let disposed = false;

  return {
    get live() { return !disposed && root.isConnected; },
    add(fn) {
      if (typeof fn !== 'function') return;
      if (disposed) { try { fn(); } catch {} return; }
      cleanups.push(fn);
    },
    chart(instance) {
      if (!instance) return;
      if (disposed) releaseCharts([instance]);
      else charts.push(instance);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanups.splice(0).forEach((fn) => { try { fn(); } catch {} });
      releaseCharts(charts.splice(0));
    }
  };
}

/* ========================================================================== */
/* Layout                                                                     */
/* ========================================================================== */

/**
 * The clients panel (each current client's month: done, not done, forgotten,
 * and the package cycle) heads the page for whoever follows clients: the team
 * view, or anyone who can see both clients and reports.
 */
function showClientsPanel(team) {
  return can(session.claims, 'clients.view') && (team || can(session.claims, 'reports.view'));
}

/** Mount the clients panel into a frame that has room for it. */
async function mountHomeClients(root, scope) {
  const host = $('#home-clients', root);
  if (!host) return;
  try {
    const { mountClientsPanel } = await import('./home-clients.js');
    if (scope.live) await mountClientsPanel(host, scope);
  } catch (err) {
    reportError(err, 'home clients panel');
  }
}

/**
 * Both home pages share one frame, top to bottom:
 *
 *   greeting + the day's main actions
 *   the clients this month        — for whoever follows clients
 *   the quick-add line            — a task in one line and Enter
 *   month progress · four numbers · the last two weeks as bars
 *   the open tasks as a sortable table, with the calendar beside it
 *   (team view) the team's open work, who is carrying what, who is in
 *
 * The employee sees their own work; whoever runs the company (or leads the
 * team, like the account manager) sees everyone's.
 */
function frameHTML({ title, sub, actions, team, clients = showClientsPanel(team) }) {
  return `
    <section class="hello">
      <div class="hello__text">
        <div class="hello__eyebrow">${team ? 'لوحة الفريق' : 'لوحتي'}</div>
        <h1 class="hello__title">${title}</h1>
        <p class="hello__sub">${sub}</p>
      </div>
      <div class="hello__actions">
        <span class="pill-chip"><i data-lucide="calendar"></i>
          ${esc(monthTitle(new Date().getFullYear(), new Date().getMonth()))}</span>
        ${actions}
      </div>
    </section>

    ${clients ? '<div id="home-clients"></div>' : ''}
    <div id="break-banner"></div>
    <div id="quick-task"></div>

    <div class="dash-grid">
      <section class="card dash-progress dash-span-4" id="dash-progress">
        ${'<div class="skeleton skeleton--row"></div>'.repeat(4)}
      </section>

      <section class="kpi-grid dash-span-4" id="dash-kpis">
        ${'<div class="skeleton skeleton--card"></div>'.repeat(4)}
      </section>

      <section class="card dash-chart dash-span-4">
        <div class="card__head">
          <div>
            <div class="card__title">${team ? 'إنجاز الفريق' : 'إنجازي'}</div>
            <div class="card__sub">آخر 14 يوماً — المكتملة والجديدة</div>
          </div>
        </div>
        <div class="chart-box" style="height:210px"><canvas id="chart-daily"></canvas></div>
      </section>

      <div class="dash-span-8" id="rt-open"></div>

      <aside class="dash-span-4 dash-side">
        <section class="card card--pad-sm">
          <div class="card__head">
            <div class="card__title"><i data-lucide="calendar-days"></i> التقويم</div>
            <a class="card__link" href="#/calendar">التقويم الكامل</a>
          </div>
          <div id="mini-calendar"></div>
        </section>
        <section class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="${team ? 'inbox' : 'bell'}"></i> ${team ? 'طلبات بانتظار القرار' : 'آخر الإشعارات'}</div>
            <a class="card__link" href="${team ? '#/documents' : '#/notifications'}">الكل</a>
          </div>
          <div id="${team ? 'pending-requests' : 'latest-notifications'}">${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>
        </section>
      </aside>

      ${team ? `
      <div class="dash-span-8" id="rt-workload"></div>
      <aside class="dash-span-4 dash-side">
        <section class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="radio"></i> الفريق الآن</div>
            <a class="card__link" href="#/team">التفاصيل</a>
          </div>
          <div id="presence-summary"></div>
          <div class="list-divider"></div>
          <div id="team-now"></div>
        </section>
        <section class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="pie-chart"></i> توزيع المهام</div></div>
          <div class="chart-box" style="height:220px"><canvas id="chart-status"></canvas></div>
        </section>
      </aside>` : `
      <section class="card dash-span-8">
        <div class="card__head">
          <div class="card__title"><i data-lucide="history"></i> نشاطي الأخير</div>
        </div>
        <div id="my-activity"></div>
      </section>
      <aside class="dash-span-4 dash-side">
        <section class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="users"></i> الفريق الآن</div>
            <a class="card__link" href="#/team">الفريق</a>
          </div>
          <div id="team-now">${'<div class="skeleton skeleton--row"></div>'.repeat(3)}</div>
        </section>
      </aside>`}
    </div>`;
}

/* ========================================================================== */
/* Employee dashboard                                                         */
/* ========================================================================== */

async function renderEmployee(root, scope) {
  const profile = session.profile || {};
  const firstName = (profile.displayName || '').split(' ')[0];
  const canCreate = can(session.claims, 'tasks.create');

  root.innerHTML = frameHTML({
    team: false,
    title: `${greeting()}، ${esc(firstName)}`,
    sub: `${esc(todayLine())} — تابع مهامك، راقب تقدّمك وحالة عملك.`,
    actions: `
      <span id="break-action"></span>
      <a class="btn btn--secondary" href="#/my-tasks"><i data-lucide="check-square"></i> مهامي</a>
      <button class="btn btn--primary" id="dash-new-task"><i data-lucide="plus"></i> ${canCreate ? 'مهمة جديدة' : 'مهمة شخصية'}</button>`
  });
  refreshIcons(root);

  $('#dash-new-task', root).addEventListener('click', async () => {
    (await import('./task-add.js')).openNewTaskDialog({ personal: !canCreate });
  });
  mountQuickTask($('#quick-task', root), scope, { personal: !canCreate });
  mountHomeClients(root, scope);

  /* ------------------------------------------------------ break controls */
  // One timer for the banner, replaced on every repaint rather than piling up.
  let breakTick = null;
  scope.add(() => clearInterval(breakTick));
  scope.add(onSelfPresence((state) => paintBreakArea(state)));

  function paintBreakArea(state) {
    if (!scope.live) return;
    clearInterval(breakTick);
    const onBreak = state.state === 'break';
    const host = $('#break-action', root);
    if (!host) return;
    host.innerHTML = onBreak
      ? `<button class="btn btn--success" id="break-toggle"><i data-lucide="play"></i> إنهاء الاستراحة</button>`
      : `<button class="btn btn--secondary" id="break-toggle"><i data-lucide="coffee"></i> استراحة</button>`;
    refreshIcons(host);
    $('#break-toggle', host).addEventListener('click', async () => {
      try { onBreak ? await confirmEndBreak() : await confirmStartBreak(); }
      catch (err) { reportError(err, 'break'); }
    });

    const banner = $('#break-banner', root);
    if (onBreak && state.breakStartedAt) {
      banner.innerHTML = `
        <div class="break-banner mb-4">
          <i data-lucide="coffee" class="icon-lg" style="color:var(--warning)"></i>
          <div class="flex-1">
            <div class="fw-700">أنت في استراحة الآن</div>
            <div class="fs-sm text-muted">بدأت الساعة ${esc(formatTime(state.breakStartedAt))}</div>
          </div>
          <div class="break-banner__timer num" id="banner-timer">00:00:00</div>
        </div>`;
      refreshIcons(banner);
      const node = $('#banner-timer', banner);
      breakTick = setInterval(() => {
        if (!scope.live) { clearInterval(breakTick); return; }
        const ms = Date.now() - state.breakStartedAt;
        const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
        const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
        const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
        node.textContent = `${h}:${m}:${s}`;
      }, 1000);
    } else {
      banner.innerHTML = '';
    }
  }

  /* ------------------------------------------------------------- tasks */
  const openTable = recordTable($('#rt-open', root), {
    id: 'home-mine',
    title: 'مهامي المفتوحة',
    icon: 'list-todo',
    columns: taskColumns({ withPeople: false }),
    sort: { key: 'due', dir: 'asc' },
    href: (t) => `#/tasks/${t.id}`,
    limit: 12,
    moreHref: '#/my-tasks',
    empty: { icon: 'coffee', title: 'لا مهام مفتوحة', text: 'كل شيء منجز — استغل الوقت في التخطيط.' }
  });

  scope.add(watchTasks(myTasksQuery(session.uid), (tasks) => {
    if (!scope.live) return;
    const $r = (sel) => $(sel, root);
    const live = tasks.filter((t) => !t.deleted);
    const stats = summarize(live, { uid: session.uid });

    paintProgress($r('#dash-progress'), live, stats, { team: false });
    $r('#dash-kpis').innerHTML = [
      kpi({ accent: true, icon: 'list-todo', label: 'مهامي المفتوحة', value: stats.open,
        chip: stats.completedToday ? `↑ ${stats.completedToday}` : '', chipUp: true, foot: 'أُنجزت اليوم' }),
      kpi({ icon: 'calendar-clock', label: 'مستحقة اليوم', value: stats.dueToday, foot: 'قبل نهاية اليوم' }),
      kpi({ icon: 'alert-triangle', label: 'متأخرة', value: stats.overdue,
        chip: stats.overdue ? 'تحتاج متابعة' : '', chipUp: false, foot: stats.overdue ? '' : 'لا شيء متأخر' }),
      kpi({ icon: 'check-check', label: 'أُنجزت هذا الأسبوع', value: stats.completedWeek,
        foot: `نسبة الإنجاز ${stats.completionRate}%` })
    ].join('');
    refreshIcons($r('#dash-kpis'));

    openTable.update(live.filter(isOpenTask));
    paintDailyChart(scope, live);
    renderMiniCalendar($r('#mini-calendar'), live);
    $r('#my-activity').innerHTML = buildActivity(live);
    refreshIcons($r('#my-activity'));
  }, (err) => {
    if (!scope.live) return;
    $('#dash-kpis', root).innerHTML = `<div class="card">${esc(err.message)}</div>`;
  }));

  /* ----------------------------------------------------- notifications */
  const paintNotifs = (items) => {
    if (!scope.live) return;
    const node = $('#latest-notifications', root);
    if (!node) return;
    node.innerHTML = items.length
      ? items.slice(0, 5).map((n) => `
          <a class="notif-row${n.read ? '' : ' is-unread'}" href="${attr(n.link || '#/notifications')}">
            <span class="notif-row__icon"><i data-lucide="${attr(n.icon || 'bell')}"></i></span>
            <div class="flex-1">
              <div class="notif-row__title">${esc(n.title || '')}</div>
              <div class="notif-row__text clamp-2">${esc(n.body || '')}</div>
              <div class="notif-row__time">${esc(timeAgo(n.createdAt))}</div>
            </div>
          </a>`).join('')
      : emptyState({ icon: 'bell-off', title: 'لا إشعارات', text: 'ستظهر هنا التنبيهات الجديدة.' });
    refreshIcons(node);
  };
  const notifHandler = (e) => paintNotifs(e.detail);
  window.addEventListener('luma:notifications', notifHandler);
  scope.add(() => window.removeEventListener('luma:notifications', notifHandler));
  getMany(query(col('notifications'), where('userId', '==', session.uid),
    orderBy('createdAt', 'desc'), limit(5))).then(paintNotifs).catch(() => paintNotifs([]));

  /* ------------------------------------------------------------- team */
  renderTeamNow($('#team-now', root), scope);
}

/* ========================================================================== */
/* Manager / team-lead dashboard                                              */
/* ========================================================================== */

async function renderManager(root, scope) {
  const profile = session.profile || {};
  const lead = isTeamLead(profile);

  root.innerHTML = frameHTML({
    team: true,
    title: `${greeting()}، ${esc((profile.displayName || '').split(' ')[0])}`,
    sub: lead
      ? `${esc(todayLine())} — أنت مسؤول الفريق: وزّع المهام ورتّب أولوياتها وتابع الإنجاز.`
      : `${esc(todayLine())} — نظرة عامة على مهام الفريق وأداء الوكالة.`,
    actions: `
      <a class="btn btn--secondary" href="#/tasks"><i data-lucide="kanban-square"></i> لوحة المهام</a>
      ${can(session.claims, 'reports.view') ? '<a class="btn btn--secondary" href="#/reports"><i data-lucide="bar-chart-3"></i> التقارير</a>' : ''}
      <button class="btn btn--primary" id="dash-new-task"><i data-lucide="plus"></i> مهمة جديدة</button>`
  });
  refreshIcons(root);

  $('#dash-new-task', root).addEventListener('click', async () => {
    (await import('./task-add.js')).openNewTaskDialog();
  });
  mountQuickTask($('#quick-task', root), scope, { personal: false });
  mountHomeClients(root, scope);

  const directory = await getDirectory().catch(() => []);
  if (!scope.live) return;
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  const $r = (sel) => $(sel, root);

  const openTable = recordTable($r('#rt-open'), {
    id: 'home-team',
    title: 'مهام الفريق المفتوحة',
    icon: 'list-todo',
    columns: taskColumns({ withPeople: true, people }),
    sort: { key: 'due', dir: 'asc' },
    href: (t) => `#/tasks/${t.id}`,
    limit: 14,
    moreHref: '#/tasks',
    empty: { icon: 'check-circle-2', title: 'لا مهام مفتوحة', text: 'كل مهام الفريق منجزة.' }
  });

  const workloadTable = recordTable($r('#rt-workload'), {
    id: 'home-workload',
    title: 'حِمل العمل حسب الموظف',
    icon: 'users',
    columns: [
      { key: 'name', label: 'الموظف', sort: (r) => r.user.displayName || '', strong: true,
        render: (r) => `<span class="rt-person">${avatarHTML(r.user, 'xs')}<span>${esc(r.user.displayName || '')}</span></span>` },
      { key: 'role', label: 'المسمى', sort: (r) => rolesLabel(r.user.roles),
        render: (r) => `<span class="text-muted">${esc(rolesLabel(r.user.roles))}</span>` },
      { key: 'open', label: 'مفتوحة', sort: (r) => r.open, align: 'end',
        render: (r) => `<span class="num fw-700">${r.open}</span>` },
      { key: 'overdue', label: 'متأخرة', sort: (r) => r.overdue, align: 'end',
        render: (r) => r.overdue ? `<span class="rt-dot rt-dot--danger">${r.overdue}</span>` : '<span class="text-muted">—</span>' },
      { key: 'rate', label: 'الإنجاز', sort: (r) => r.rate,
        render: (r) => `<div class="rt-progress"><div class="progress"><div class="progress__bar" style="width:${r.rate}%"></div></div><span class="num">${r.rate}%</span></div>` }
    ],
    sort: { key: 'open', dir: 'desc' },
    href: (r) => `#/employees/${r.uid}`,
    moreHref: can(session.claims, 'employees.view') ? '#/employees' : '#/team',
    moreLabel: 'الفريق',
    empty: { icon: 'users', title: 'لا توجد مهام مُسندة بعد' }
  });

  /* ------------------------------------------------------------ tasks */
  scope.add(watchTasks(allTasksQuery(), (tasks) => {
    if (!scope.live) return;
    const live = tasks.filter((t) => !t.deleted);
    const stats = summarize(live);

    paintProgress($r('#dash-progress'), live, stats, { team: true });
    $r('#dash-kpis').innerHTML = [
      kpi({ accent: true, icon: 'layers', label: 'المهام المفتوحة', value: stats.open,
        chip: stats.completedToday ? `↑ ${stats.completedToday}` : '', chipUp: true, foot: 'أُنجزت اليوم' }),
      kpi({ icon: 'calendar-clock', label: 'مستحقة اليوم', value: stats.dueToday, foot: `${stats.inProgress} قيد التنفيذ` }),
      kpi({ icon: 'alert-triangle', label: 'متأخرة', value: stats.overdue,
        chip: stats.overdue ? 'تحتاج متابعة' : '', chipUp: false, foot: stats.overdue ? '' : 'لا شيء متأخر' }),
      kpi({ icon: 'eye', label: 'بانتظار المراجعة', value: stats.review, foot: `نسبة الإنجاز ${stats.completionRate}%` })
    ].join('');
    refreshIcons($r('#dash-kpis'));

    openTable.update(live.filter(isOpenTask));

    workloadTable.update(Object.entries(stats.byAssignee)
      .map(([uid, value]) => ({
        uid, user: people[uid], ...value,
        rate: value.total ? Math.round((value.completed / value.total) * 100) : 0
      }))
      .filter((r) => r.user && r.user.status !== 'disabled'));

    paintDailyChart(scope, live);
    renderMiniCalendar($r('#mini-calendar'), live);

    const statusKeys = Object.keys(TASK_STATUSES).filter((k) => stats.byStatus[k] > 0);
    scope.chart(doughnutChart('chart-status',
      statusKeys.map((k) => TASK_STATUSES[k].ar),
      statusKeys.map((k) => stats.byStatus[k]),
      statusKeys.map((k) => cssColor(TASK_STATUSES[k].color))));
  }));

  /* --------------------------------------------------------- requests */
  scope.add(onSnapshot(
    query(col('requests'), where('status', '==', 'submitted'), orderBy('createdAt', 'desc'), limit(6)),
    async (snap) => {
      if (!scope.live) return;
      const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const node = $r('#pending-requests');
      if (!node) return;
      if (!items.length) {
        node.innerHTML = emptyState({ icon: 'check-circle-2', title: 'لا طلبات معلّقة', text: 'كل الطلبات تمت معالجتها.' });
        refreshIcons(node);
        return;
      }
      const owners = await getUsers(items.map((r) => r.employeeId));
      if (!scope.live) return;
      const byId = Object.fromEntries(owners.map((u) => [u.id, u]));
      const TYPES = { leave: 'إجازة', departure: 'مغادرة', advance: 'سلفة', sick: 'إجازة مرضية' };
      node.innerHTML = items.map((r) => `
        <a class="list-row" href="#/documents/${attr(r.id)}">
          ${avatarHTML(byId[r.employeeId] || {})}
          <div class="list-row__body">
            <div class="list-row__title">${esc(byId[r.employeeId]?.displayName || 'موظف')}</div>
            <div class="list-row__sub">${esc(TYPES[r.type] || r.type)} · ${esc(timeAgo(r.createdAt))}</div>
          </div>
          <span class="badge badge--warning">بانتظار</span>
        </a>`).join('');
      refreshIcons(node);
    },
    (err) => {
      console.warn('[luma] requests', err.code);
      const node = $r('#pending-requests');
      if (node && scope.live) {
        node.innerHTML = emptyState({ icon: 'lock', title: 'الطلبات غير متاحة', text: 'تحتاج صلاحية اعتماد الطلبات.' });
        refreshIcons(node);
      }
    }
  ));

  /* --------------------------------------------------------- presence */
  renderTeamNow($r('#team-now'), scope, { summaryHost: $r('#presence-summary'), directory });
}

/* ========================================================================== */
/* Home widgets                                                               */
/* ========================================================================== */

const isOpenTask = (t) => t.status !== 'completed' && t.status !== 'cancelled';

/** The columns of a task table, CRM-style: subject, client, due, status, priority. */
function taskColumns({ withPeople, people = {} }) {
  const columns = [
    { key: 'title', label: 'المهمة', sort: (t) => t.title || '', strong: true,
      render: (t) => {
        const type = typeOf(t);
        return `<span class="rt-task" style="--ev:${type.color}">
          <span class="rt-task__icon"><i data-lucide="${attr(type.icon)}"></i></span>
          <span class="rt-task__title">${esc(t.title || '')}</span></span>`;
      } },
    { key: 'client', label: 'العميل', sort: (t) => t.clientName || '',
      render: (t) => t.clientName ? esc(t.clientName) : '<span class="text-muted">—</span>' }
  ];
  if (withPeople) {
    columns.push({ key: 'who', label: 'القسم / المسؤول',
      sort: (t) => people[t.responsibleId]?.displayName || DEPARTMENT_META[departmentOfTask(t)]?.short || '',
      render: (t) => {
        const owner = people[t.responsibleId];
        if (owner) return `<span class="rt-person">${avatarHTML(owner, 'xs')}<span>${esc(owner.displayName || '')}</span></span>`;
        return departmentBadge(departmentOfTask(t), { short: true }) ||
          avatarStack((t.assignees || []).map((id) => people[id]).filter(Boolean), 3);
      } });
  }
  columns.push(
    { key: 'due', label: 'تاريخ الاستحقاق', sort: (t) => toMillis(t.dueAt) || null,
      render: (t) => {
        if (!t.dueAt) return '<span class="text-muted">بدون موعد</span>';
        const late = isOverdue(t);
        return `<span class="num${late ? ' text-danger fw-700' : ''}">${esc(shortDue(t.dueAt))}</span>`;
      } },
    { key: 'status', label: 'الحالة', sort: (t) => Object.keys(TASK_STATUSES).indexOf(t.status),
      render: (t) => {
        if (isOverdue(t)) return '<span class="rt-dot rt-dot--danger">متأخرة</span>';
        const s = TASK_STATUSES[t.status] || {};
        return `<span class="rt-dot" style="--dot:${s.color || 'var(--gray)'}">${esc(s.ar || t.status || '')}</span>`;
      } },
    { key: 'priority', label: 'الأولوية', sort: (t) => PRIORITIES[t.priority]?.weight || 0,
      render: (t) => {
        const p = PRIORITIES[t.priority] || PRIORITIES.medium;
        return `<span class="rt-priority" style="--dot:${p.color}">${esc(p.ar)}</span>`;
      } }
  );
  return columns;
}

/** One of the four number cards. The accent one is the headline figure. */
function kpi({ accent = false, icon, label, value, chip = '', chipUp = true, foot = '' }) {
  return `
    <div class="kpi${accent ? ' kpi--accent' : ''}">
      <div class="kpi__top">
        <span class="kpi__label">${esc(label)}</span>
        <span class="kpi__icon"><i data-lucide="${attr(icon)}"></i></span>
      </div>
      <div class="kpi__value num">${esc(value)}</div>
      <div class="kpi__foot">
        ${chip ? `<span class="kpi__chip ${chipUp ? 'is-up' : 'is-down'}">${esc(chip)}</span>` : ''}
        <span>${esc(foot)}</span>
      </div>
    </div>`;
}

/**
 * The month at a glance: what share of this month's work is done, and how
 * much of each kind is still open — the four kinds as small tiles, the way a
 * balance card lists its wallets.
 */
function paintProgress(host, tasks, stats, { team }) {
  if (!host) return;
  const monthStart = startOfMonth().getTime();
  const month = tasks.filter((t) => (toMillis(t.dueAt) || toMillis(t.createdAt)) >= monthStart);
  const done = month.filter((t) => t.status === 'completed').length;
  const rate = month.length ? Math.round((done / month.length) * 100) : 0;
  const open = tasks.filter(isOpenTask);

  host.innerHTML = `
    <div class="card__head">
      <div class="card__title">${team ? 'إنجاز الفريق هذا الشهر' : 'إنجازي هذا الشهر'}</div>
      <span class="badge">${esc(monthTitle(new Date().getFullYear(), new Date().getMonth()))}</span>
    </div>
    <div class="dash-progress__value"><span class="num">${rate}</span><small>%</small></div>
    <div class="dash-progress__meta">
      <span class="kpi__chip is-up">${done} مكتملة</span>
      <span class="text-muted">من ${month.length} مهمة هذا الشهر</span>
    </div>
    <div class="progress progress--lg mt-3"><div class="progress__bar" style="width:${rate}%"></div></div>
    <div class="dash-progress__actions">
      <a class="btn btn--primary" href="${team ? '#/tasks' : '#/my-tasks'}"><i data-lucide="list-checks"></i> ${team ? 'كل المهام' : 'مهامي'}</a>
      <a class="btn btn--secondary" href="#/publishing"><i data-lucide="calendar-range"></i> جدول النشر</a>
    </div>
    <div class="type-tiles">
      <div class="type-tiles__head">المفتوحة حسب النوع <span class="text-muted">· ${open.length}</span></div>
      <div class="type-tiles__row">
        ${['design', 'video', 'shoot', 'publish', 'web'].map((key) => {
          const type = WORK_TYPES[key];
          const count = open.filter((t) => t.workType === key).length;
          // Website work is one person's line: shown when there is some open.
          if (key === 'web' && !count) return '';
          return `
            <div class="type-tile" style="--ev:${type.color}">
              <span class="type-tile__icon"><i data-lucide="${attr(type.icon)}"></i></span>
              <span class="type-tile__value num">${count}</span>
              <span class="type-tile__label">${esc(type.ar)}</span>
            </div>`;
        }).join('')}
      </div>
    </div>`;
  refreshIcons(host);
}

/** The last two weeks, completed against new, as paired bars. */
function paintDailyChart(scope, tasks) {
  const daily = dailySeries(tasks, 14);
  scope.chart(barChart('chart-daily',
    daily.map((d) => `${d.date.getDate()}`),
    [
      { label: 'مكتملة', data: daily.map((d) => d.completed), colorVar: '--chart-done',
        borderRadius: 999, barPercentage: 0.9, categoryPercentage: 0.78, maxBarThickness: 14 },
      { label: 'جديدة', data: daily.map((d) => d.created), colorVar: '--chart-new',
        borderRadius: 999, barPercentage: 0.9, categoryPercentage: 0.78, maxBarThickness: 14 }
    ]));
}

/**
 * The quick-add line: write what the job is, pick its kind and day, Enter.
 * It goes to the department that does that kind of work — the same as the
 * full dialog, which "تفاصيل" opens with whatever was already typed.
 */
function mountQuickTask(host, scope, { personal }) {
  if (!host) return;
  let type = 'design';
  const today = dayKey();
  const tomorrow = dayKey(new Date(Date.now() + 86400000));

  host.innerHTML = `
    <form class="quick-task card" id="qt-form" autocomplete="off">
      <span class="quick-task__icon"><i data-lucide="plus"></i></span>
      <input class="quick-task__input" id="qt-title" maxlength="200"
             placeholder="${personal ? 'اكتب مهمة شخصية واضغط Enter…' : 'اكتب مهمة جديدة واضغط Enter — تُسند للقسم مباشرة…'}"
             aria-label="عنوان المهمة الجديدة">
      <div class="quick-task__types" role="radiogroup" aria-label="نوع المهمة">
        ${TASK_TYPE_ORDER.map((key) => `
          <button type="button" class="qt-type" data-type="${attr(key)}" role="radio" style="--ev:${WORK_TYPES[key].color}"
                  title="${attr(WORK_TYPES[key].long)}">
            <i data-lucide="${attr(WORK_TYPES[key].icon)}"></i><span>${esc(WORK_TYPES[key].ar)}</span>
          </button>`).join('')}
      </div>
      <select class="select select--sm quick-task__when" id="qt-day" aria-label="الموعد">
        <option value="${today}">اليوم</option>
        <option value="${tomorrow}">غداً</option>
        <option value="${dayKey(new Date(Date.now() + 2 * 86400000))}">بعد غد</option>
        <option value="${dayKey(new Date(Date.now() + 7 * 86400000))}">بعد أسبوع</option>
        <option value="">بدون موعد</option>
      </select>
      <select class="select select--sm quick-task__when" id="qt-priority" aria-label="الأولوية">
        ${Object.entries(PRIORITIES).map(([key, p]) => `<option value="${attr(key)}" ${key === 'medium' ? 'selected' : ''}>${esc(p.ar)}</option>`).join('')}
      </select>
      <button type="button" class="btn btn--ghost btn--sm" id="qt-more" title="فتح نموذج المهمة الكامل">تفاصيل</button>
      <button type="submit" class="btn btn--primary btn--sm" id="qt-add"><i data-lucide="corner-down-left"></i> إضافة</button>
    </form>`;
  refreshIcons(host);

  const form = $('#qt-form', host);
  const paintType = () => $$('.qt-type', host).forEach((b) => {
    const on = b.dataset.type === type;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-checked', String(on));
  });
  $$('.qt-type', host).forEach((b) => b.addEventListener('click', () => { type = b.dataset.type; paintType(); $('#qt-title', host).focus(); }));
  paintType();

  $('#qt-more', host).addEventListener('click', async () => {
    const title = $('#qt-title', host).value.trim();
    const day = $('#qt-day', host).value;
    (await import('./task-add.js')).openNewTaskDialog({
      personal, type, day: day || 'undated',
      defaults: { ...(title ? { title } : {}), priority: $('#qt-priority', host).value }
    });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#qt-title', host);
    const title = input.value.trim();
    if (!title) { input.focus(); return; }
    const button = $('#qt-add', host);
    button.classList.add('is-loading');
    try {
      const { quickCreateTask } = await import('./task-add.js');
      const result = await quickCreateTask({
        title, type, personal,
        day: $('#qt-day', host).value || null,
        priority: $('#qt-priority', host).value
      });
      if (!scope.live) return;
      input.value = '';
      input.focus();
      const dept = DEPARTMENT_META[result.department];
      toastSuccess(personal || !dept
        ? 'تمت إضافة المهمة.'
        : `أُضيفت المهمة إلى ${dept.ar}${result.members ? '' : ' — لا يوجد أعضاء في القسم بعد'}.`);
    } catch (err) {
      reportError(err, 'quick-task');
    } finally {
      button.classList.remove('is-loading');
    }
  });
}

/* ========================================================================== */
/* Shared pieces                                                              */
/* ========================================================================== */

function buildActivity(tasks, people = null) {
  const events = [];
  for (const task of tasks) {
    if (task.completedAt) {
      events.push({
        at: toMillis(task.completedAt), icon: 'check',
        text: `أُنجزت المهمة «${task.title}»`,
        who: people ? (task.assignees || [])[0] : null
      });
    }
    if (task.createdAt) {
      events.push({
        at: toMillis(task.createdAt), icon: 'plus',
        text: `أُضيفت المهمة «${task.title}»`,
        who: people ? task.createdBy : null
      });
    }
  }
  const latest = events.sort((a, b) => b.at - a.at).slice(0, 6);
  if (!latest.length) return emptyState({ icon: 'history', title: 'لا نشاط بعد' });

  return `<div class="timeline">${latest.map((e) => `
    <div class="timeline__item">
      <span class="timeline__dot"></span>
      <div class="timeline__text">
        ${people && e.who && people[e.who] ? `<strong>${esc(people[e.who].displayName)}</strong> — ` : ''}
        ${esc(e.text)}
      </div>
      <div class="timeline__time">${esc(timeAgo(e.at))}</div>
    </div>`).join('')}</div>`;
}

function renderTeamNow(host, scope, { summaryHost = null, directory = null } = {}) {
  if (!host) return;
  let people = directory;

  const paint = async (statuses) => {
    if (!scope.live) return;
    if (!people) people = await getDirectory().catch(() => []);
    if (!scope.live) return;
    const active = people.filter((u) => u.status !== 'disabled');

    if (summaryHost) {
      const counts = { working: 0, break: 0, online: 0, offline: 0 };
      active.forEach((u) => {
        const state = statuses[u.id]?.state || 'offline';
        counts[state] = (counts[state] || 0) + 1;
      });
      summaryHost.innerHTML = `
        <div class="grid grid-2 gap-2">
          ${miniStat('يعمل الآن', counts.working, 'var(--success)')}
          ${miniStat('استراحة', counts.break, 'var(--warning)')}
          ${miniStat('متصل', counts.online, 'var(--info)')}
          ${miniStat('غير متصل', counts.offline, 'var(--gray)')}
        </div>`;
    }

    const sorted = [...active].sort((a, b) => {
      const rank = { working: 0, break: 1, online: 2, offline: 3 };
      return (rank[statuses[a.id]?.state || 'offline']) - (rank[statuses[b.id]?.state || 'offline']);
    }).slice(0, 8);

    host.innerHTML = sorted.length ? sorted.map((u) => {
      const state = statuses[u.id]?.state || 'offline';
      const meta = WORK_STATES[state];
      const breakStart = statuses[u.id]?.breakStartedAt;
      return `
        <a class="list-row" href="#/employees/${attr(u.id)}">
          ${avatarWithPresence(u, state)}
          <div class="list-row__body">
            <div class="list-row__title truncate">${esc(u.displayName)}</div>
            <div class="list-row__sub truncate">${esc(rolesLabel(u.roles))}</div>
          </div>
          <div style="text-align:end">
            <div class="fs-xs" style="color:${meta.color}">${esc(meta.ar)}</div>
            ${state === 'break' && breakStart
              ? `<div class="fs-2xs text-muted num">${esc(formatDuration(Date.now() - breakStart))}</div>` : ''}
          </div>
        </a>`;
    }).join('') : emptyState({ icon: 'users', title: 'لا يوجد أعضاء فريق' });
    refreshIcons(host);
  };

  scope.add(watchAllPresence(paint));
}

function miniStat(label, value, color) {
  return `
    <div class="card card--flat card--pad-sm" style="padding:var(--sp-3)">
      <div class="fs-xl fw-700 num" style="color:${color}">${value}</div>
      <div class="fs-xs text-muted">${esc(label)}</div>
    </div>`;
}

/** Month grid with a dot on days that have tasks — the compact planner. */
function renderMiniCalendar(host, tasks) {
  if (!host) return;
  const now = new Date();
  const first = startOfMonth(now);
  const startPad = weekdayIndex(first);
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

  const marks = {};
  tasks.forEach((t) => {
    const due = toMillis(t.dueAt);
    if (!due) return;
    const key = dayKey(due);
    marks[key] = marks[key] || { count: 0, overdue: false };
    marks[key].count++;
    if (isOverdue(t)) marks[key].overdue = true;
  });

  const cells = [];
  for (let i = 0; i < startPad; i++) cells.push('<div></div>');
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(now.getFullYear(), now.getMonth(), day);
    const key = dayKey(date);
    const mark = marks[key];
    const today = isToday(date);
    cells.push(`
      <a href="#/calendar?date=${key}" class="mini-cal__day${today ? ' is-today' : ''}"
         style="aspect-ratio:1;display:grid;place-items:center;border-radius:50%;font-size:var(--fs-sm);
                position:relative;color:${today ? 'var(--text-on-brand)' : 'var(--text-secondary)'};
                background:${today ? 'var(--yellow)' : 'transparent'};font-weight:${today ? '800' : '500'}">
        <span class="num">${day}</span>
        ${mark ? `<span style="position:absolute;bottom:5px;width:5px;height:5px;border-radius:50%;
          background:${mark.overdue ? 'var(--danger)' : 'var(--yellow)'}"></span>` : ''}
      </a>`);
  }

  host.innerHTML = `
    <div class="fw-700 mb-3" style="text-align:center">
      ${esc(monthTitle(now.getFullYear(), now.getMonth()))}
    </div>
    <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:3px">
      ${AR_DAYS_SHORT.map((d) => `<div class="fs-2xs text-muted" style="text-align:center;padding-bottom:4px">${esc(d)}</div>`).join('')}
      ${cells.join('')}
    </div>`;
}

function greeting() {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Amman', hour: '2-digit', hour12: false
  }).format(new Date()));
  if (hour < 12) return 'صباح الخير';
  if (hour < 17) return 'مساء الخير';
  return 'مساء الخير';
}

const DAY_NAMES = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function todayLine() {
  const now = new Date();
  return `${DAY_NAMES[weekdayIndex(now)]} · ${formatDate(now)}`;
}

/** A due date the way a table wants it: «اليوم», «غداً», or «الخميس 18/12». */
function shortDue(value) {
  const date = new Date(toMillis(value));
  const key = dayKey(date);
  if (key === dayKey()) return 'اليوم';
  if (key === dayKey(new Date(Date.now() + 86400000))) return 'غداً';
  const year = date.getFullYear() === new Date().getFullYear() ? '' : `/${date.getFullYear()}`;
  return `${DAY_NAMES[weekdayIndex(date)]} ${date.getDate()}/${date.getMonth() + 1}${year}`;
}

function cssColor(value) {
  if (!value?.startsWith('var(')) return value;
  const name = value.slice(4, -1).trim();
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
}
