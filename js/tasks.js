/**
 * Tasks: list / kanban / table / calendar views, task detail, and the create
 * & edit modal. Route `/my-tasks` scopes to the signed-in user, `/tasks` shows
 * everything the viewer is allowed to read.
 */

import { session } from './auth.js';
import {
  can, JOB_ROLES, DEPARTMENT_META, WORK_DEPARTMENTS, departmentBadge, departmentsOf, membersOf
} from './permissions.js';
import {
  $, $$, esc, attr, refreshIcons, render as mount, avatarHTML, avatarStack, emptyState, debounce, on,
  personTint
} from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog, promptDialog, lightbox } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, onSnapshot, getOne, getMany, getUsers,
  getDirectory, addDoc, updateDoc, deleteDoc, setDoc, doc, ts, callFn, arrayUnion,
  announce
} from './utils/api.js';
import {
  TASK_STATUSES, PRIORITIES, WORK_TYPES, TASK_TYPE_ORDER, PLATFORMS, BOARD_COLUMNS, summarize,
  sortTasks, filterTasks, isOverdue, isOpen, progressOf, statusLabel, priorityLabel, myTasksQuery,
  allTasksQuery, birthFields, typeOf, departmentOfTask,
  watchTasks, workersOf, recordsOutput, publishesAfter
} from './utils/task-model.js';
import {
  formatDate, formatTime, formatDateTime, formatDuration, timeAgo, toMillis, toDateTimeInput,
  toDateTimeValue, formatBytes,
  dayKey, startOfWeek, addDays, AR_DAYS, AR_DAYS_SHORT, pluralAr
} from './utils/format.js';
import { sanitizeText, sanitizeMultiline, renderMessageBody, extractFirstLink } from './utils/sanitize.js';
import { uploadFile, pickFiles, paths, deleteFile } from './utils/upload.js';
import { uploadsEnabled, UPLOADS_DISABLED_MSG } from './features.js';
import { createPagedFeed, mountLoadMore } from './utils/paging.js';
import { dropdown } from './app.js';
import { mountTaskAssistant } from './task-ai.js';
import { attachManagerAssistant } from './manager-ai.js';
import { buildSuggestions } from './ai-suggestions.js';
import { openDraft } from './ai-draft.js';
import { openNewTaskDialog, askPublishCounts, teamFor } from './task-add.js';

const VIEW_KEY = 'luma.taskView';

/* ========================================================================== */
/* Route entry                                                                */
/* ========================================================================== */

export async function render(container, ctx) {
  if (ctx.params.id) return renderDetail(container, ctx.params.id);
  return renderBoard(container, ctx);
}

/* ========================================================================== */
/* Board / list                                                               */
/* ========================================================================== */

async function renderBoard(container, ctx) {
  const scopeMine = ctx.path === '/my-tasks';
  const canSeeAll = can(session.claims, 'tasks.editAll') || can(session.claims, 'dashboard.viewCompany');
  const canAssign = can(session.claims, 'tasks.assign') || can(session.claims, 'tasks.create');
  const unsubs = [];

  let tasks = [];
  // The week leads the switcher, so it is also what opens for anyone who has
  // not picked a view — the first segment of a control like this is the one
  // people read as the normal way to look at the page.
  let view = localStorage.getItem(VIEW_KEY) || 'week';
  let filters = {
    status: ctx.query.status || 'all',
    type: ctx.query.type || 'all',
    department: ctx.query.department || 'all',
    client: ctx.query.client || 'all',
    search: ''
  };

  // The week planner carries state the other views do not, and it has to
  // survive a repaint: a live snapshot lands whenever anyone else touches a
  // task, and it would otherwise send the user back to the current week.
  const week = {
    offset: 0,                 // weeks away from this one
    // On, so the week opens showing what was finished as well as what is left.
    // The toggle still takes it away, and a task ticked here still leaves the
    // grid a few seconds later — the difference is only where the week starts.
    showDone: true,
    // On a phone the week is one day at a time, picked from a strip of the
    // seven; this is the day showing. Null means today (or the week's first
    // day when looking at another week).
    selectedDay: null,
    undo: new Map(),           // ticked task id -> the status it had before
    timers: new Set()
  };
  unsubs.push(() => week.timers.forEach(clearTimeout));

  const [directory, clients] = await Promise.all([
    getDirectory().catch(() => []),
    can(session.claims, 'clients.view')
      ? getMany(query(col('clients'), orderBy('name'), limit(200))).catch(() => [])
      : Promise.resolve([])
  ]);
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  const clientsById = Object.fromEntries(clients.map((c) => [c.id, c]));

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">${scopeMine ? 'مهامي الشخصية' : 'مهام الفريق'}</div>
          <div class="page-head__sub" id="task-count">…</div>
        </div>
        <div class="page-head__actions">
          <div class="btn-group" id="view-switch">
            <button data-view="week" title="أسبوع"><i data-lucide="calendar-days"></i> أسبوع</button>
            <button data-view="list" title="قائمة"><i data-lucide="list"></i> قائمة</button>
            <button data-view="board" title="لوحة"><i data-lucide="columns-3"></i> لوحة</button>
            <button data-view="table" title="جدول"><i data-lucide="table"></i> جدول</button>
          </div>
          ${!scopeMine && canSeeAll ? '' : `<a class="btn btn--ghost" href="#/tasks">مهام الفريق</a>`}
          ${can(session.claims, 'tasks.ai')
            ? `<button class="btn btn--ai" id="manager-ai-btn">
                 <i data-lucide="sparkles"></i> Luma AI
               </button>` : ''}
          <button class="btn btn--primary" id="new-task"><i data-lucide="plus"></i> مهمة جديدة</button>
        </div>
      </div>

      ${can(session.claims, 'tasks.ai') ? '<div id="manager-ai" hidden></div>' : ''}

      ${!scopeMine && canSeeAll ? '<div id="task-workload"></div>' : ''}

      <div class="filter-bar">
        <span class="filter-bar__label"><i data-lucide="filter"></i> تصفية</span>
        <input class="input" id="f-search" type="search" placeholder="بحث في العنوان أو الوصف…">
        <select class="select" id="f-status">
          <option value="all">كل الحالات</option>
          <option value="open">المفتوحة</option>
          <option value="overdue">المتأخرة</option>
          ${Object.entries(TASK_STATUSES).map(([k, v]) => `<option value="${k}">${esc(v.ar)}</option>`).join('')}
        </select>
        <select class="select" id="f-type">
          <option value="all">كل الأنواع</option>
          ${[...TASK_TYPE_ORDER, 'other'].map((k) => `<option value="${k}">${esc(WORK_TYPES[k].ar)}</option>`).join('')}
        </select>
        <select class="select" id="f-department">
          <option value="all">كل الأقسام</option>
          ${WORK_DEPARTMENTS.map((k) => `<option value="${k}">${esc(DEPARTMENT_META[k].ar)}</option>`).join('')}
        </select>
        ${clients.length ? `
          <select class="select" id="f-client">
            <option value="all">كل العملاء</option>
            ${clients.map((c) => `<option value="${attr(c.id)}">${esc(c.name)}</option>`).join('')}
          </select>` : ''}
        <button class="btn btn--ghost btn--sm" id="f-reset"><i data-lucide="rotate-ccw"></i> إعادة تعيين</button>
      </div>

      <div class="grid grid-4 mb-4" id="task-stats"></div>
      <div id="task-view">${'<div class="skeleton skeleton--row"></div>'.repeat(5)}</div>
    </div>`;

  refreshIcons(container);

  $('#new-task').addEventListener('click', () => openNewTaskDialog({
    personal: !can(session.claims, 'tasks.create'),
    ...(filters.client !== 'all' ? { clientId: filters.client } : {})
  }));

  /* --------------------------------------------------- manager assistant */
  unsubs.push(attachManagerAssistant({
    button: $('#manager-ai-btn'),
    host: $('#manager-ai'),
    onDraft: (draft) => openDraft(draft),
    // A function, not an array: it runs when the panel opens, so the chips
    // count the tasks that are loaded by then rather than the empty list
    // this page starts with.
    panel: { suggestions: () => buildSuggestions({ page: 'tasks', tasks, directory, clients }) }
  }));

  /* --------------------------------------------------------- filters */
  const applyFilters = () => {
    filters.search = $('#f-search').value.trim();
    filters.status = $('#f-status').value;
    filters.type = $('#f-type').value;
    filters.department = $('#f-department').value;
    filters.client = $('#f-client')?.value || 'all';
    paint();
  };
  $('#f-search').addEventListener('input', debounce(applyFilters, 250));
  ['#f-status', '#f-type', '#f-department', '#f-client'].forEach((sel) => {
    $(sel)?.addEventListener('change', applyFilters);
  });
  unsubs.push(on(container, 'click', '[data-load]', (_, node) => {
    const key = node.dataset.load;
    // A second click on the same department clears it, so the strip is a
    // toggle rather than a trap you have to leave through the filter bar.
    filters.department = filters.department === key ? 'all' : key;
    $('#f-department').value = filters.department;
    paint();
  }));

  /* ----------------------------------------------------- week planner */
  // Bound on the container rather than per render, because the view repaints on
  // every snapshot and re-binding each time would run a handler twice for one
  // click. The disposers go into `unsubs`: the router gives every route the
  // same container and only swaps its contents, so a listener left behind here
  // fires again on the next visit to this page — which for "add" meant the
  // dialog opening once per visit made so far.

  unsubs.push(on(container, 'click', '[data-week]', (_, node) => {
    const act = node.dataset.week;
    if (act === 'prev') week.offset -= 1;
    else if (act === 'next') week.offset += 1;
    else week.offset = 0;
    paint();
  }));

  unsubs.push(on(container, 'click', '[data-strip-day]', (_, node) => {
    week.selectedDay = node.dataset.stripDay;
    paint();
  }));

  unsubs.push(on(container, 'change', '#week-done', (_, node) => {
    week.showDone = node.checked;
    paint();
  }));

  unsubs.push(on(container, 'click', '.week-task', (e, node) => {
    if (e.target.closest('button')) return;
    location.hash = `#/tasks/${node.dataset.task}`;
  }));

  unsubs.push(on(container, 'click', '[data-check]', async (_, button) => {
    const id = button.dataset.check;
    const task = tasks.find((t) => t.id === id);
    if (!task) return;
    const row = button.closest('.week-task');

    if (isFinished(task)) {
      // Ticking a finished row again puts it back where it came from. The
      // fallback matters for a task finished before this page was opened,
      // where there is no remembered status to return to.
      const previous = week.undo.get(id) || (canAssign ? 'assigned' : 'new');
      week.undo.delete(id);
      row?.classList.remove('is-done');
      try { await changeStatus(id, previous, task); }
      catch (err) { reportError(err, 'week-reopen'); paint(); }
      return;
    }

    // A publish (or website job) asks what went out before it can be ticked;
    // backing out of that leaves the row exactly as it was.
    let published = null;
    if (recordsOutput(task)) {
      published = await askPublishCounts(task);
      if (!published) return;
    }

    // Struck through straight away. The listener confirms it a moment later,
    // and waiting for the round trip makes the tick feel broken.
    row?.classList.add('is-done');
    week.undo.set(id, task.status);

    // It stays on screen, struck through, for a few seconds before it goes:
    // the row is about to vanish and a mis-click needs somewhere to go.
    const timer = setTimeout(() => {
      week.timers.delete(timer);
      week.undo.delete(id);
      paint();
    }, WEEK_LINGER_MS);
    week.timers.add(timer);

    try {
      await changeStatus(id, 'completed', task, { published });
    } catch (err) {
      week.undo.delete(id);
      row?.classList.remove('is-done');
      reportError(err, 'week-done');
      paint();
    }
  }));

  /* --------------------------------------------------------- quick add */

  // "أضف" on a day opens the add dialog already on that day, and on the
  // board's client when the board is filtered to one.
  unsubs.push(on(container, 'click', '[data-add]', (_, node) => openNewTaskDialog({
    day: node.dataset.add,
    personal: !canAssign,
    ...(filters.client !== 'all' ? { clientId: filters.client } : {}),
    ...(filters.type !== 'all' && TASK_TYPE_ORDER.includes(filters.type) ? { type: filters.type } : {})
  })));

  $('#f-status').value = filters.status;
  $('#f-type').value = filters.type;
  $('#f-department').value = filters.department;
  if ($('#f-client')) $('#f-client').value = filters.client;
  $('#f-reset').addEventListener('click', () => {
    $('#f-search').value = '';
    $('#f-status').value = 'all';
    $('#f-type').value = 'all';
    $('#f-department').value = 'all';
    if ($('#f-client')) $('#f-client').value = 'all';
    applyFilters();
  });

  /* ------------------------------------------------------ view switch */
  const syncViewButtons = () => {
    $$('#view-switch button').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
  };
  syncViewButtons();
  $('#view-switch').addEventListener('click', (e) => {
    const button = e.target.closest('[data-view]');
    if (!button) return;
    view = button.dataset.view;
    localStorage.setItem(VIEW_KEY, view);
    syncViewButtons();
    paint();
  });

  /* ----------------------------------------------------------- data */
  // Declared before the feed: Firestore can deliver a cached first page
  // synchronously, so paint() may run during createPagedFeed().
  let detachLoadMore = null;

  // Loaded a page at a time rather than in one large read, so the first paint
  // is fast on a big board and the rest arrives as the user scrolls.
  const feed = createPagedFeed({
    pageSize: 30,
    buildQuery: (max) => (scopeMine || !canSeeAll ? myTasksQuery(session.uid, max) : allTasksQuery(max)),
    subscribe: (q, onRows, onErr) => watchTasks(q, onRows, onErr),
    onData: (rows) => { tasks = rows.filter((t) => !t.deleted); paint(); },
    onError: (err) => mount($('#task-view'), `<div class="card">${esc(err.message)}</div>`)
  });
  unsubs.push(feed.stop);

  function paint() {
    // A listener can still deliver after the route has been torn down.
    if (!$('#task-count')) return;
    detachLoadMore?.();
    const filtered = filterTasks(tasks, filters);
    const stats = summarize(filtered);

    // Counts describe what is loaded, not the whole collection — the rest has
    // not been read yet, so claiming a total here would be a guess.
    $('#task-count').textContent = feed.state.hasMore
      ? `${filtered.length} من ${tasks.length} محمّلة — انزل لتحميل المزيد`
      : `${filtered.length} مهمة معروضة من أصل ${tasks.length}`;

    // Built from every loaded task, not the filtered set: the strip exists to
    // show who is busy, and filtering it by the board's own filter would only
    // ever tell you about the slice you are already looking at.
    const workload = $('#task-workload');
    if (workload) {
      workload.innerHTML = departmentStrip(tasks, directory, filters.department, feed.state.hasMore);
      refreshIcons(workload);
    }

    $('#task-stats').innerHTML = `
      ${statChip('list-todo', 'info', stats.open, 'مفتوحة')}
      ${statChip('loader', 'brand', stats.inProgress, 'قيد التنفيذ')}
      ${statChip('check-circle-2', 'success', stats.completed, 'مكتملة')}
      ${statChip('alert-triangle', 'danger', stats.overdue, 'متأخرة')}`;
    refreshIcons($('#task-stats'));

    const host = $('#task-view');
    // The week is the one view that still has work to do when it is empty:
    // its day cells are where a task is added, so an empty-state card in
    // their place would leave nowhere to add one.
    if (!filtered.length && view !== 'week') {
      mount(host, emptyState({
        icon: 'clipboard-list',
        title: 'لا توجد مهام',
        text: feed.state.hasMore
          ? 'لا توجد مهام مطابقة ضمن المحمّل حتى الآن — حمّل المزيد للبحث أعمق.'
          : 'لم يتم العثور على مهام مطابقة للتصفية الحالية.',
        action: '<button class="btn btn--primary" onclick="document.getElementById(\'new-task\').click()">إنشاء مهمة</button>'
      }));
      // Filtering happens over the loaded window, so a filter that matches
      // nothing yet still needs a way to reach further back.
      detachLoadMore = mountLoadMore(host, feed);
      return;
    }

    if (view === 'board') renderKanban(host, filtered, people, clientsById);
    else if (view === 'table') renderTable(host, filtered, people);
    else if (view === 'week') {
      renderWeek(host, filtered, people, {
        week, partial: feed.state.hasMore, showPeople: !scopeMine
      });
    } else renderList(host, filtered, people, clientsById);

    // The board scrolls sideways, so an intersection sentinel at the bottom
    // would never come into view — it gets an explicit button instead. The
    // week is short enough that a sentinel under it is on screen immediately,
    // which would page through the whole collection unasked.
    detachLoadMore = mountLoadMore(host, feed, { autoLoad: view === 'list' || view === 'table' });
  }

  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}

/**
 * The status chip, shared by the card, the table and the detail page so all
 * three agree on what a status looks like.
 *
 * A task actually being worked on right now gets a live, pulsing dot — the
 * one status that describes something happening at this moment rather than a
 * state it is parked in.
 */
function statusBadge(task, { dot = false } = {}) {
  const status = TASK_STATUSES[task.status] || {};
  const overdue = isOverdue(task);
  const live = !overdue && task.status === 'inprogress';
  const tone = overdue ? 'danger' : (status.badge || '');
  const label = overdue ? 'متأخرة' : (status.ar || '');
  return `<span class="badge badge--${attr(tone)}${live ? ' badge--live' : ''}">
    ${dot || live ? '<span class="badge__dot"></span>' : ''}${esc(label)}
  </span>`;
}

function statChip(icon, tone, value, label) {
  return `
    <div class="stat">
      <span class="stat__icon stat__icon--${attr(tone)}"><i data-lucide="${attr(icon)}"></i></span>
      <div class="stat__body">
        <div class="stat__value num">${value}</div>
        <div class="stat__label">${esc(label)}</div>
      </div>
    </div>`;
}

/* -------------------------------------------------------------- list view */

/**
 * Tasks created today are shown in their own group above the rest, so what
 * landed today is obvious at a glance instead of being sorted in among older
 * work. `dayKey` is timezone-aware (Asia/Amman), so "today" means the office's
 * today, not the device's.
 */
/**
 * The list is split into one section per creation date, newest day first, so
 * the day's work is separated from everything before it instead of running
 * together. `dayKey` is timezone-aware (Asia/Amman), so a day boundary is the
 * office's, not the device's.
 */
function renderList(host, tasks, people, clientsById = {}) {
  const sorted = sortTasks(tasks);
  const today = dayKey();
  const yesterday = dayKey(Date.now() - 86_400_000);

  // Group by creation day, keeping sortTasks' ordering *within* each day.
  // The days themselves are then ordered newest-first: sortTasks ranks by
  // priority and due date, so insertion order would interleave the dates.
  const byDay = new Map();
  for (const task of sorted) {
    const key = task.createdAt ? dayKey(toMillis(task.createdAt)) : 'unknown';
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(task);
  }

  const days = [...byDay.keys()].sort((a, b) => {
    if (a === 'unknown') return 1;          // undated tasks sink to the bottom
    if (b === 'unknown') return -1;
    return b.localeCompare(a);              // dayKey is YYYY-MM-DD, so this is chronological
  });

  const heading = (key) => {
    if (key === today) return { label: 'مهام اليوم', icon: 'sparkles', cls: 'task-group--today' };
    if (key === yesterday) return { label: 'أمس', icon: 'history', cls: '' };
    if (key === 'unknown') return { label: 'بدون تاريخ', icon: 'calendar-off', cls: '' };
    return { label: formatDate(new Date(`${key}T12:00:00`)), icon: 'calendar', cls: '' };
  };

  // A single day needs no heading — there is nothing to separate it from.
  if (byDay.size <= 1) {
    host.innerHTML = `<div class="grid grid-auto">${sorted.map((t) => taskCard(t, people, clientsById)).join('')}</div>`;
  } else {
    host.innerHTML = days.map((key) => {
      const items = byDay.get(key);
      const { label, icon, cls } = heading(key);
      return `
        <section class="task-group ${cls}">
          <header class="task-group__head">
            <i data-lucide="${attr(icon)}"></i>
            <span class="task-group__title">${esc(label)}</span>
            <span class="task-group__count num">${items.length}</span>
          </header>
          <div class="grid grid-auto">${items.map((t) => taskCard(t, people, clientsById)).join('')}</div>
        </section>`;
    }).join('');
  }

  refreshIcons(host);
  bindCards(host);
}

/** The coloured chip naming a task's type — the same colour as its department. */
function typeChip(task) {
  const type = typeOf(task);
  return `<span class="type-chip" style="--type:${type.color}">
    <i data-lucide="${attr(type.icon)}"></i>${esc(type.ar)}</span>`;
}

/** What a finished publish or website job put out, as small chips. */
function publishedChips(task) {
  const p = task.published;
  if (!recordsOutput(task) || !p) return '';
  return [
    p.posts ? `<span class="task-chip"><i data-lucide="image" class="icon-sm"></i> ${p.posts} منشور · ${p.images || 0} صورة</span>` : '',
    p.videos ? `<span class="task-chip"><i data-lucide="video" class="icon-sm"></i> ${p.videos} فيديو</span>` : '',
    p.products ? `<span class="task-chip"><i data-lucide="package" class="icon-sm"></i> ${p.products} منتج على الموقع</span>` : '',
    p.webDev ? `<span class="task-chip"><i data-lucide="code-2" class="icon-sm"></i> ${p.webDev} تطوير</span>` : ''
  ].join('');
}

function taskCard(task, people, clientsById = {}) {
  const overdue = isOverdue(task);
  const progress = progressOf(task);
  const assignees = (task.assignees || []).map((id) => people[id]).filter(Boolean);
  const clientLogo = clientsById[task.clientId]?.logoURL;

  // Who actually worked on it — not the same as who it was handed to, and not
  // whoever opened the task (see workersOf).
  const workers = workersOf(task)
    .map((id) => people[id]?.displayName)
    .filter(Boolean);

  const live = !overdue && task.status === 'inprogress';
  const type = typeOf(task);

  return `
    <article class="task-card${overdue ? ' is-overdue' : ''}${live ? ' is-active' : ''}"
             data-priority="${attr(task.priority)}" style="--type:${type.color}"
             data-task="${attr(task.id)}" tabindex="0">
      <div class="task-card__top">
        <div class="flex-1 min-w-0">
          <div class="task-card__kind">${typeChip(task)}${departmentBadge(departmentOfTask(task), { short: true })}</div>
          <div class="task-card__title clamp-2">${esc(task.title)}</div>
          ${task.clientName ? `<div class="task-card__client">
            ${clientLogo
              ? `<img class="task-card__client-logo" src="${attr(clientLogo)}"
                     alt="" loading="lazy" data-fallback="briefcase">`
              : '<i data-lucide="briefcase" class="task-card__client-logo"></i>'}
            <span class="truncate">${esc(task.clientName)}</span>
          </div>` : ''}
        </div>
        ${statusBadge(task)}
      </div>

      ${task.description ? `<div class="task-card__desc clamp-2">${esc(task.description)}</div>` : ''}

      <div class="progress"><div class="progress__bar${progress === 100 ? ' progress__bar--success' : ''}"
        style="width:${progress}%"></div></div>

      <div class="task-card__meta">
        ${task.dueAt ? `<span class="task-chip${overdue ? ' task-chip--danger' : ''}">
          <i data-lucide="calendar" class="icon-sm"></i> ${esc(formatDate(task.dueAt, { short: true }))}
        </span>` : ''}
        ${shootChips(task)}
        ${task.priority && task.priority !== 'medium' ? `<span class="task-chip task-chip--priority">
          <span class="task-chip__dot"></span> ${esc(priorityLabel(task.priority))}
        </span>` : ''}
        ${publishedChips(task)}
        ${task.checklist?.length ? `<span class="task-chip"><i data-lucide="check-square" class="icon-sm"></i>
          ${task.checklist.filter((i) => i.done).length}/${task.checklist.length}</span>` : ''}
        ${task.commentCount ? `<span class="task-chip"><i data-lucide="message-square" class="icon-sm"></i> ${task.commentCount}</span>` : ''}
        ${task.attachments?.length ? `<span class="task-chip"><i data-lucide="paperclip" class="icon-sm"></i> ${task.attachments.length}</span>` : ''}
      </div>

      ${task.status === 'completed' && task.completedByName ? `
        <div class="task-card__workers task-card__workers--done" title="أنجزها">
          <i data-lucide="check-circle-2" class="icon-sm"></i>
          <span class="truncate">أنجزها ${esc(task.completedByName)}</span>
        </div>` : workers.length ? `
        <div class="task-card__workers" title="${attr(workers.join('، '))}">
          <i data-lucide="hammer" class="icon-sm"></i>
          <span class="truncate">${esc(workers.join('، '))}</span>
        </div>` : ''}

      <div class="task-card__foot">
        ${task.responsibleId && people[task.responsibleId]
          ? `<span class="task-card__owner">${avatarHTML(people[task.responsibleId], 'xs')}
               <span class="truncate">${esc(people[task.responsibleId].displayName)}</span></span>`
          : avatarStack(assignees, 3)}
        <span class="fs-2xs text-muted">${esc(timeAgo(task.updatedAt || task.createdAt))}</span>
      </div>
    </article>`;
}

/** A booked shoot's hour and place, on its card: what the crew needs first. */
function shootChips(task) {
  if (!task.shootAt) return '';
  const place = extractFirstLink(task.location) ? 'الموقع على الخريطة' : task.location;
  return `
    <span class="task-chip"><i data-lucide="clock" class="icon-sm"></i> ${esc(formatTime(task.shootAt))}</span>
    ${place ? `<span class="task-chip" title="${attr(place)}"><i data-lucide="map-pin" class="icon-sm"></i>
      <span class="truncate task-chip__place">${esc(place)}</span></span>` : ''}`;
}

/* --------------------------------------------------------------- workload */

/**
 * What each department is carrying, right now.
 *
 * Work goes to departments, so the question at a stand-up is no longer "who
 * is drowning" but "which desk is": eleven posts waiting on design while
 * editing has two is the imbalance worth seeing. The number is open tasks;
 * the ring turns red when any of them is already late, which is a different
 * problem from simply having a lot.
 *
 * The faces under each are the people in it, so the strip still answers who
 * is behind a department — and someone in no department shows up as a gap
 * to fix in their profile rather than silently getting nothing.
 */
function departmentStrip(tasks, directory, activeKey, partial) {
  const rows = WORK_DEPARTMENTS.map((key) => ({
    key,
    meta: DEPARTMENT_META[key],
    members: membersOf(key, directory),
    open: 0,
    overdue: 0
  }));
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));

  for (const task of tasks) {
    if (!isOpen(task)) continue;
    const row = byKey[departmentOfTask(task)];
    if (!row) continue;
    row.open += 1;
    if (isOverdue(task)) row.overdue += 1;
  }

  return `
    <div class="workload">
      <div class="workload__head">
        <span class="workload__title"><i data-lucide="gauge"></i> أحمال الأقسام</span>
        <span class="workload__note">${esc(partial
          ? 'ضمن المهام المحمّلة حتى الآن'
          : 'المهام المفتوحة لكل قسم')}</span>
      </div>
      <div class="dept-strip">
        ${rows.map((row) => `
          <button type="button"
                  class="dept-card${row.key === activeKey ? ' is-active' : ''}${row.open ? '' : ' is-free'}${row.overdue ? ' is-late' : ''}"
                  style="--dept:${row.meta.color}" data-load="${attr(row.key)}"
                  title="${attr(`${row.meta.ar} — ${row.open} مفتوحة${row.overdue ? ` منها ${row.overdue} متأخرة` : ''}`)}">
            <span class="dept-card__icon"><i data-lucide="${attr(row.meta.icon)}"></i></span>
            <span class="dept-card__body">
              <span class="dept-card__name">${esc(row.meta.short)}</span>
              <span class="dept-card__people">${row.members.length
                ? avatarStack(row.members, 3)
                : '<span class="fs-2xs text-muted">لا موظفين</span>'}</span>
            </span>
            <span class="dept-card__count num">${row.open}</span>
          </button>`).join('')}
      </div>
    </div>`;
}

function bindCards(host) {
  on(host, 'click', '[data-task]', (e, node) => {
    if (e.target.closest('button')) return;
    location.hash = `#/tasks/${node.dataset.task}`;
  });
  on(host, 'keydown', '[data-task]', (e, node) => {
    if (e.key === 'Enter') location.hash = `#/tasks/${node.dataset.task}`;
  });
}

/* ------------------------------------------------------------ kanban view */

function renderKanban(host, tasks, people, clientsById = {}) {
  const columns = BOARD_COLUMNS.map((status) => ({
    status,
    meta: TASK_STATUSES[status],
    items: sortTasks(tasks.filter((t) => t.status === status))
  }));

  host.innerHTML = `<div class="kanban">${columns.map((c) => `
    <section class="kanban__col" data-col="${attr(c.status)}">
      <header class="kanban__head">
        <span class="kanban__title">
          <span style="width:9px;height:9px;border-radius:50%;background:${c.meta.color};display:inline-block"></span>
          ${esc(c.meta.ar)}
        </span>
        <span class="kanban__count">${c.items.length}</span>
      </header>
      <div class="kanban__list">${c.items.map((t) => taskCard(t, people, clientsById)).join('')}</div>
    </section>`).join('')}</div>`;

  refreshIcons(host);
  bindCards(host);
  enableDragAndDrop(host, Object.fromEntries(tasks.map((t) => [t.id, t])));
  enableBoardPanning($('.kanban', host));
}

/**
 * Horizontal navigation for the board:
 *   ← / →            scroll one column at a time
 *   Home / End       jump to either end
 *   space + drag     grab and pan, like the hand tool in a design app
 *
 * Space is only hijacked while the pointer is over the board and the user is
 * not typing, so it never swallows a space in the search box.
 */
const BOARD_STEP = 320;                     // ≈ one column plus its gap
let boardKeysBound = false;                 // document listeners are bound once
let boardSpaceHeld = false;

/** The board currently on screen, looked up fresh so a repaint cannot strand us. */
function currentBoard() {
  return document.querySelector('.kanban');
}

function isTypingTarget(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
}

/**
 * Animate a horizontal scroll.
 *
 * `scrollTo({behavior:'smooth'})` is a no-op in some Chromium builds (notably
 * the desktop shell this app also ships in), which would leave the keyboard
 * shortcuts doing nothing at all. Tweening it by hand behaves identically
 * everywhere and respects a reduced-motion preference.
 */
let boardScrollAnim = null;
function smoothScrollTo(el, target) {
  const max = el.scrollWidth - el.clientWidth;
  // RTL containers scroll from 0 down to -max; LTR from 0 up to +max.
  const rtl = getComputedStyle(el).direction === 'rtl';
  const clamped = rtl ? Math.min(0, Math.max(-max, target)) : Math.max(0, Math.min(max, target));

  if (boardScrollAnim) cancelAnimationFrame(boardScrollAnim);

  // A hidden document produces no animation frames, so a tween would never
  // advance and the scroll would silently never happen. Jump straight there.
  if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    el.scrollLeft = clamped;
    return;
  }

  const from = el.scrollLeft;
  const distance = clamped - from;
  if (!distance) return;

  const DURATION = 260;
  const started = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - started) / DURATION);
    const eased = 1 - (1 - p) ** 3;                  // ease-out cubic
    el.scrollLeft = from + distance * eased;
    if (p < 1) boardScrollAnim = requestAnimationFrame(step);
  };
  boardScrollAnim = requestAnimationFrame(step);
}

/**
 * Bound once for the lifetime of the page. Re-rendering the board replaces the
 * element, so the handlers resolve it at event time instead of closing over a
 * particular one — otherwise every repaint would silently orphan the shortcuts.
 */
function bindBoardKeys() {
  if (boardKeysBound) return;
  boardKeysBound = true;

  document.addEventListener('keydown', (e) => {
    const board = currentBoard();
    if (!board || isTypingTarget(document.activeElement)) return;

    // Only act when the board has focus or the pointer is over it, so arrows
    // still behave normally everywhere else on the page.
    if (!board.contains(document.activeElement) && !board.matches(':hover')) return;

    if (e.key === 'ArrowRight') { smoothScrollTo(board, board.scrollLeft + BOARD_STEP); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { smoothScrollTo(board, board.scrollLeft - BOARD_STEP); e.preventDefault(); }
    else if (e.key === 'Home') { smoothScrollTo(board, 0); e.preventDefault(); }
    else if (e.key === 'End') {
      // smoothScrollTo clamps to whichever end this direction uses.
      const rtl = getComputedStyle(board).direction === 'rtl';
      smoothScrollTo(board, rtl ? -board.scrollWidth : board.scrollWidth);
      e.preventDefault();
    } else if (e.code === 'Space' && !boardSpaceHeld) {
      boardSpaceHeld = true;
      board.classList.add('is-grabbable');
      e.preventDefault();                   // stop the page scrolling under us
    }
  });

  const releaseSpace = () => {
    boardSpaceHeld = false;
    currentBoard()?.classList.remove('is-grabbable', 'is-grabbing');
  };
  document.addEventListener('keyup', (e) => { if (e.code === 'Space') releaseSpace(); });
  // Releasing space in another tab would otherwise leave it stuck on.
  window.addEventListener('blur', releaseSpace);
}

/**
 * Horizontal navigation for the board:
 *   ← / →            scroll one column at a time
 *   Home / End       jump to either end
 *   space + drag     grab and pan, like the hand tool in a design app
 */
function enableBoardPanning(board) {
  if (!board) return;

  board.tabIndex = 0;                       // focusable, so it can take arrow keys
  board.setAttribute('role', 'group');
  board.setAttribute('aria-label', 'لوحة المهام — الأسهم للتنقل، أو مسافة + سحب بالفأرة');

  bindBoardKeys();

  // Pointer handlers live on the element itself, so they die with it.
  let panning = false;
  let startX = 0;
  let startScroll = 0;

  board.addEventListener('pointerdown', (e) => {
    if (!boardSpaceHeld || e.button !== 0) return;
    panning = true;
    startX = e.clientX;
    startScroll = board.scrollLeft;
    board.classList.add('is-grabbing');
    board.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });

  board.addEventListener('pointermove', (e) => {
    if (!panning) return;
    // Follow the pointer 1:1 — drag left, content goes left.
    board.scrollLeft = startScroll - (e.clientX - startX);
    e.preventDefault();
  });

  const endPan = () => { panning = false; board.classList.remove('is-grabbing'); };
  board.addEventListener('pointerup', endPan);
  board.addEventListener('pointercancel', endPan);
}

function enableDragAndDrop(host, byId = {}) {
  let dragged = null;

  $$('.task-card', host).forEach((card) => {
    card.draggable = true;
    card.addEventListener('dragstart', () => {
      dragged = card;
      card.classList.add('is-dragging');
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('is-dragging');
      dragged = null;
    });
  });

  $$('.kanban__col', host).forEach((column) => {
    column.addEventListener('dragover', (e) => {
      e.preventDefault();
      column.classList.add('is-drop-target');
    });
    column.addEventListener('dragleave', () => column.classList.remove('is-drop-target'));
    column.addEventListener('drop', async (e) => {
      e.preventDefault();
      column.classList.remove('is-drop-target');
      if (!dragged) return;
      const taskId = dragged.dataset.task;
      const status = column.dataset.col;
      try {
        if (!(await changeStatus(taskId, status, byId[taskId] || null))) return;
        toastSuccess(`تم نقل المهمة إلى «${statusLabel(status)}».`);
      } catch (err) {
        reportError(err, 'kanban-drop');
      }
    });
  });
}

/* ------------------------------------------------------------- table view */

function renderTable(host, tasks, people) {
  const sorted = sortTasks(tasks);
  host.innerHTML = `
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>المهمة</th><th>النوع</th><th>العميل</th><th>القسم</th>
            <th>الحالة</th><th>الموعد</th><th>أنجزها</th>
          </tr>
        </thead>
        <tbody>
          ${sorted.map((t) => {
            const progress = progressOf(t);
            const assignees = (t.assignees || []).map((id) => people[id]).filter(Boolean);
            return `
              <tr data-task="${attr(t.id)}" style="cursor:pointer">
                <td class="is-strong">${esc(t.title)}</td>
                <td>${typeChip(t)}</td>
                <td>${esc(t.clientName || '—')}</td>
                <td>${departmentBadge(departmentOfTask(t), { short: true }) || avatarStack(assignees, 3)}</td>
                <td>${statusBadge(t)}</td>
                <td class="num">${t.dueAt ? esc(formatDate(t.dueAt, { short: true })) : '—'}</td>
                <td>${t.status === 'completed' ? esc(t.completedByName || '—') : `
                  <div class="progress" style="min-width:90px"><div class="progress__bar" style="width:${progress}%"></div></div>`}</td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>`;
  refreshIcons(host);
  bindCards(host);
}

/* -------------------------------------------------------------- week view */

/** How long a ticked row stays on screen, struck through, before it goes. */
const WEEK_LINGER_MS = 4200;

/**
 * Finished as the week means it: off the grid. Cancelled counts — it is not
 * work anybody is going to do, and leaving it in a day it will never be done
 * on is the same lie as leaving a completed one there.
 */
const isFinished = (task) => task.status === 'completed' || task.status === 'cancelled';

/**
 * The week planner.
 *
 * The other three views answer "what is the state of all the work". This one
 * answers the question people actually have at nine in the morning: what am I
 * doing today, and what is coming. So it is one week, seven days wide; tasks
 * fall into the day they are due without anyone placing them there; and a task
 * that is finished leaves the grid. The page is meant to empty out as the week
 * goes on — that emptying is the whole point, and it is why finished work is
 * hidden rather than greyed out in place.
 *
 * Adding is a line of text: click a day, type, Enter, and the box stays open
 * for the next one. Everything else a task can carry is set afterwards in the
 * form. Asking for a priority, a client and a work type before a thought can
 * be written down is what stops people writing it down.
 *
 * Two trays sit under the grid so nothing falls off the week's edges: work
 * that is late from before it, and work with no date at all. Dragging out of
 * either onto a day is how it gets scheduled.
 */
function renderWeek(host, tasks, people, { week, partial, showPeople }) {
  // Cells are keyed first and dated second. The keys come from dayKey, which
  // is the office's timezone; building the date from the key back again keeps
  // the weekday name and the number on a cell agreeing with the tasks in it,
  // even on a device set to another zone.
  const first = addDays(startOfWeek(), week.offset * 7);
  const keys = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(first, i);
    date.setHours(12, 0, 0, 0);               // midday: no zone can round it to the day before
    return dayKey(date);
  });
  const dates = keys.map((key) => new Date(`${key}T12:00:00`));

  const today = dayKey();
  const startMs = dates[0].getTime();

  const byDay = new Map(keys.map((key) => [key, []]));
  const done = new Map(keys.map((key) => [key, 0]));
  const late = [];
  const undated = [];

  for (const task of tasks) {
    const finished = isFinished(task);
    const due = toMillis(task.dueAt);
    const key = due ? dayKey(due) : null;

    // Counted before it is filtered out, so a day can still say how much was
    // got through while showing none of it. Completed only: a cancelled task
    // leaves the grid the same way but it is not an afternoon's work.
    if (task.status === 'completed' && done.has(key)) done.set(key, done.get(key) + 1);

    // Finished work leaves the grid. It comes back with the toggle, and it
    // lingers for a moment right after it is ticked so the tick can be undone.
    if (finished && !week.showDone && !week.undo.has(task.id)) continue;

    if (!key) { undated.push(task); continue; }
    if (byDay.has(key)) byDay.get(key).push(task);
    else if (!finished && due < startMs) late.push(task);
  }

  // "13 – 19 سبتمبر" while the week sits inside one month, both months named
  // when it straddles two.
  const range = keys[0].slice(0, 7) === keys[6].slice(0, 7)
    ? `${Number(keys[0].slice(8))} – ${formatDate(dates[6], { short: true })}`
    : `${formatDate(dates[0], { withYear: false, short: true })} – ${formatDate(dates[6], { short: true })}`;
  // The day a phone shows: the one picked from the strip, else today when
  // today is in this week, else the week's first day.
  const selected = keys.includes(week.selectedDay) ? week.selectedDay
    : (keys.includes(today) ? today : keys[0]);

  const cell = (key, i) => weekDay(key, dates[i], byDay.get(key), done.get(key), {
    today, week, people, showPeople, selected: key === selected
  });

  // One pill per day, coloured by the kinds of work due that day — the strip
  // a phone uses in place of the seven columns it has no room for.
  const strip = keys.map((key, i) => {
    const items = byDay.get(key);
    const open = items.filter((t) => !isFinished(t));
    const colours = [...new Set(open.map((t) => typeOf(t).color))].slice(0, 4);
    return `
      <button type="button" class="week-pill${key === selected ? ' is-on' : ''}${key === today ? ' is-today' : ''}"
              data-strip-day="${attr(key)}" aria-pressed="${key === selected}">
        <span class="week-pill__name">${esc(AR_DAYS_SHORT[dates[i].getDay()])}</span>
        <span class="week-pill__date num">${dates[i].getDate()}</span>
        <span class="week-pill__dots">${colours.map((c) => `<i style="background:${c}"></i>`).join('')}</span>
      </button>`;
  }).join('');

  host.innerHTML = `
    <div class="week">
      <header class="week__bar">
        <div class="week__nav">
          <button class="btn btn--ghost btn--icon btn--sm" data-week="prev" aria-label="الأسبوع السابق">
            <i data-lucide="chevron-right"></i></button>
          <button class="btn btn--ghost btn--icon btn--sm" data-week="next" aria-label="الأسبوع التالي">
            <i data-lucide="chevron-left"></i></button>
          ${week.offset ? '<button class="btn btn--secondary btn--sm" data-week="today">هذا الأسبوع</button>' : ''}
        </div>
        <div class="week__range">${esc(range)}</div>
        <label class="switch week__toggle">
          <input type="checkbox" id="week-done" ${week.showDone ? 'checked' : ''}>
          <span class="switch__track"></span>
          <span>إظهار المنجزة</span>
        </label>
      </header>

      ${partial ? `
        <p class="week__note">
          <i data-lucide="info" class="icon-sm"></i>
          يعرض المهام المحمّلة حتى الآن — حمّل المزيد ليكتمل الأسبوع.
        </p>` : ''}

      <div class="week__strip" role="tablist" aria-label="أيام الأسبوع">${strip}</div>

      <div class="week__grid">${keys.map(cell).join('')}</div>

      <div class="week__trays">
        ${late.length ? weekTray({
          id: 'late', title: 'متأخرة', icon: 'alert-triangle', tone: 'is-late',
          items: late, week, people, showPeople
        }) : ''}
        ${weekTray({
          id: 'undated', title: 'بدون موعد', icon: 'calendar-off', tone: '',
          items: undated, week, people, showPeople,
          droppable: true, addable: true
        })}
      </div>
    </div>`;

  refreshIcons(host);
  enableWeekDrag(host);
}

function weekDay(key, date, items, doneCount, { today, week, people, showPeople, selected = false }) {
  const sorted = sortTasks(items);
  return `
    <section class="week-day${key === today ? ' is-today' : ''}${key < today ? ' is-past' : ''}${selected ? ' is-selected' : ''}"
             data-day="${attr(key)}">
      <header class="week-day__head">
        <span class="week-day__name">${esc(AR_DAYS_SHORT[date.getDay()])}</span>
        <span class="week-day__date num">${date.getDate()}</span>
        ${doneCount ? `<span class="week-day__done" title="منجزة في هذا اليوم">
          <i data-lucide="check" class="icon-sm"></i>${doneCount}</span>` : ''}
      </header>
      ${weekAddButton(key)}
      <div class="week-day__list">
        ${sorted.map((task) => weekTask(task, people, showPeople)).join('')}
      </div>
    </section>`;
}

/**
 * A tray for the work a seven-day grid has no cell for. The late one is a
 * reading surface only — nothing can be dropped into the past, and there is
 * no such thing as adding a task that is already late.
 */
function weekTray({ id, title, icon, tone, items, week, people, showPeople,
                    droppable = false, addable = false }) {
  const sorted = sortTasks(items);
  return `
    <section class="week-tray ${tone}" ${droppable ? `data-day="${attr(id)}"` : `data-tray="${attr(id)}"`}>
      <header class="week-tray__head">
        <i data-lucide="${attr(icon)}" class="icon-sm"></i>
        <span class="week-tray__title">${esc(title)}</span>
        <span class="week-tray__count num">${sorted.length}</span>
      </header>
      ${addable ? weekAddButton(id) : ''}
      <div class="week-tray__list">
        ${sorted.map((task) => weekTask(task, people, showPeople)).join('')}
      </div>
    </section>`;
}

/** Opens the quick-add dialog for this day. */
function weekAddButton(key) {
  return `<button class="week-add-btn" type="button" data-add="${attr(key)}">
            <i data-lucide="plus" class="icon-sm"></i> أضف</button>`;
}

/**
 * One line, not a card. A week is read down a column, and a column of cards is
 * three tasks tall before it needs scrolling.
 */
function weekTask(task, people, showPeople) {
  const finished = isFinished(task);
  const overdue = isOverdue(task);
  // The department is the colour; a face is only shown when someone in it was
  // named as responsible, because a stack of the whole department says nothing.
  const responsible = showPeople && task.responsibleId ? people[task.responsibleId] : null;

  // The row is painted in the colour of its kind of work: red posts, purple
  // edits, yellow shoots, green publishing. Not a mark on the row — the row.
  // A week of seven grey columns has to be read word by word; a week in four
  // colours shows at a glance how much of each is due and on which day.
  const tint = typeOf(task).color;

  // Being worked on right now is the one status that describes something
  // happening at this moment rather than a state the task is parked in, so it
  // is the only row that moves. Same rule the board's live badge uses: a task
  // that is both in progress and already late is late first.
  const live = !overdue && !finished && task.status === 'inprogress';

  return `
    <article class="week-task${tint ? ' is-owned' : ''}${finished ? ' is-done' : ''}${overdue ? ' is-late' : ''}${live ? ' is-active' : ''}"
             data-task="${attr(task.id)}" data-priority="${attr(task.priority)}"
             ${tint ? `style="--row-tint:${tint}"` : ''}
             title="${attr(task.title)}" draggable="true" tabindex="0">
      <button class="week-task__check" type="button" data-check="${attr(task.id)}"
              aria-pressed="${finished}"
              aria-label="${finished ? 'إعادة فتح المهمة' : 'إنهاء المهمة'}">
        <i data-lucide="check" class="icon-sm"></i>
      </button>
      <span class="week-task__title">${esc(task.title)}</span>
      ${live ? '<span class="week-task__live" title="قيد التنفيذ الآن"></span>' : ''}
      ${finished && task.completedByName
        ? `<span class="week-task__by" title="أنجزها ${attr(task.completedByName)}">${esc(task.completedByName.split(' ')[0])}</span>`
        : responsible ? avatarHTML(responsible, 'xs') : ''}
    </article>`;
}

/** Dragging a task from one day to another is how its deadline is moved. */
function enableWeekDrag(host) {
  let dragged = null;

  $$('.week-task', host).forEach((row) => {
    row.addEventListener('dragstart', (e) => {
      dragged = row;
      row.classList.add('is-dragging');
      e.dataTransfer.effectAllowed = 'move';
      // Firefox will not start a drag at all without a payload on it.
      e.dataTransfer.setData('text/plain', row.dataset.task);
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('is-dragging');
      dragged = null;
    });
  });

  // `section[data-day]`, not `[data-day]`: the add-box inside a cell carries
  // the same attribute, and a drop landing on it would fire the input's
  // handler and then the cell's as it bubbled — two writes for one drop.
  $$('section[data-day]', host).forEach((cell) => {
    cell.addEventListener('dragover', (e) => {
      e.preventDefault();
      cell.classList.add('is-drop-target');
    });
    cell.addEventListener('dragleave', () => cell.classList.remove('is-drop-target'));
    cell.addEventListener('drop', async (e) => {
      e.preventDefault();
      cell.classList.remove('is-drop-target');

      // Only our own rows: anything else dropped here is text from elsewhere
      // on the machine, and it names no task.
      if (!dragged) return;
      const id = dragged.dataset.task;
      const day = cell.dataset.day;
      const dueAt = day === 'undated' ? null : new Date(`${day}T23:59:00`);

      try {
        await updateDoc(ref('tasks', id), { dueAt, updatedAt: ts() });
        await logActivity(id, 'edit',
          dueAt ? `نقل الموعد إلى ${formatDate(dueAt)}` : 'أزال موعد التسليم');
        toastSuccess(dueAt ? 'تم تغيير الموعد.' : 'تمت إزالة الموعد.');
      } catch (err) {
        reportError(err, 'week-move');
      }
    });
  });
}

/* ========================================================================== */
/* Task detail                                                                */
/* ========================================================================== */

async function renderDetail(container, taskId) {
  const unsubs = [];
  // paintDetail subscribes to comments and activity, and it runs again on every
  // change to the task document. Its listeners live in their own bucket that is
  // torn down before each repaint, so they cannot stack up.
  const paintUnsubs = [];

  container.innerHTML = `<div class="page__inner" id="task-detail">
    <div class="skeleton skeleton--title"></div>
    <div class="skeleton" style="height:300px;border-radius:var(--radius-lg)"></div>
  </div>`;

  const root = $('#task-detail', container);

  unsubs.push(onSnapshot(ref('tasks', taskId), async (snap) => {
    if (!snap.exists()) {
      mount(root, emptyState({ icon: 'file-x', title: 'المهمة غير موجودة', text: 'ربما تم حذفها.' }));
      return;
    }
    paintUnsubs.forEach((fn) => { try { fn(); } catch {} });
    paintUnsubs.length = 0;

    const task = { id: snap.id, ...snap.data() };
    await paintDetail(root, task, paintUnsubs);
  }, (err) => {
    mount(root, emptyState({ icon: 'shield-alert', title: 'لا تملك صلاحية عرض هذه المهمة', text: err.message }));
  }));

  return () => [...unsubs, ...paintUnsubs].forEach((fn) => { try { fn(); } catch {} });
}

async function paintDetail(root, task, unsubs) {
  const assignees = await getUsers(task.assignees || []);
  const creator = await getUsers([task.createdBy]).then((r) => r[0]);
  const responsible = task.responsibleId
    ? (assignees.find((u) => u.id === task.responsibleId)
      || await getUsers([task.responsibleId]).then((r) => r[0]).catch(() => null))
    : null;
  // Best-effort: a viewer without clients.view simply sees the name with no logo.
  const client = task.clientId ? await getOne('clients', task.clientId).catch(() => null) : null;
  const overdue = isOverdue(task);
  const progress = progressOf(task);

  const isAssignee = (task.assignees || []).includes(session.uid);
  const canEdit = can(session.claims, 'tasks.editAll') || task.createdBy === session.uid;
  const canWork = canEdit || isAssignee;
  // Whether a link to the other half of the work (made / published) would open.
  const seesAll = can(session.claims, 'tasks.editAll') || can(session.claims, 'dashboard.viewCompany')
    || task.createdBy === session.uid;
  // Whoever recorded the finish on someone else's behalf.
  const recorder = task.completedRecordedBy && task.completedRecordedBy !== task.completedBy
    ? await getUsers([task.completedRecordedBy]).then((r) => r[0]).catch(() => null)
    : null;

  root.innerHTML = `
    <div class="page-head">
      <div class="flex-1" style="min-width:0">
        <div class="flex items-center gap-3 mb-3" style="flex-wrap:wrap">
          ${typeChip(task)}
          ${departmentBadge(departmentOfTask(task))}
          ${statusBadge(task, { dot: true })}
          ${task.priority && task.priority !== 'medium' ? `
          <span class="badge badge--${attr(PRIORITIES[task.priority]?.badge || '')}">
            ${esc(priorityLabel(task.priority))}
          </span>` : ''}
          ${task.isPersonal ? '<span class="badge">مهمة شخصية</span>' : ''}
        </div>
        <h1 class="page-head__title">${esc(task.title)}</h1>
        <div class="page-head__sub">
          أنشأها ${esc(creator?.displayName || '—')} · ${esc(timeAgo(task.createdAt))}
        </div>
      </div>
      <div class="page-head__actions">
        <a class="btn btn--ghost" href="#/my-tasks"><i data-lucide="arrow-right"></i> رجوع</a>
        ${canWork ? `<button class="btn btn--secondary" id="btn-status"><i data-lucide="refresh-cw"></i> تغيير الحالة</button>` : ''}
        ${canEdit ? `<button class="btn btn--secondary" id="btn-edit"><i data-lucide="pencil"></i> تعديل</button>` : ''}
        ${can(session.claims, 'tasks.delete') ? `<button class="btn btn--outline-danger btn--icon" id="btn-delete" title="حذف"><i data-lucide="trash-2"></i></button>` : ''}
      </div>
    </div>

    <div class="grid grid-main">
      <div class="flex-col gap-4">
        <div class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="align-right"></i> الوصف</div></div>
          <div class="fs-md" style="white-space:pre-wrap;line-height:1.9">
            ${task.description ? esc(task.description) : '<span class="text-muted">لا يوجد وصف.</span>'}
          </div>
        </div>

        <div class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="check-square"></i> قائمة التحقق</div>
            ${canWork ? '<button class="btn btn--ghost btn--sm" id="add-check"><i data-lucide="plus"></i> إضافة بند</button>' : ''}
          </div>
          <div id="checklist"></div>
        </div>

        <div class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="paperclip"></i> المرفقات</div>
            ${canWork && uploadsEnabled()
              ? '<button class="btn btn--ghost btn--sm" id="add-file"><i data-lucide="upload"></i> رفع ملف</button>'
              : `<span class="fs-2xs text-muted">${esc(UPLOADS_DISABLED_MSG)}</span>`}
          </div>
          <div id="attachments"></div>
        </div>

        ${can(session.claims, 'tasks.ai') ? '<div class="card" id="task-ai"></div>' : ''}

        <div class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="message-square"></i> التعليقات</div></div>
          <div id="comments">${'<div class="skeleton skeleton--row"></div>'.repeat(2)}</div>
          <div class="list-divider"></div>
          <div class="chat-composer">
            <textarea class="textarea" id="comment-input" rows="2" placeholder="اكتب تعليقاً…"></textarea>
            <button class="btn btn--primary btn--icon" id="comment-send" aria-label="إرسال">
              <i data-lucide="send"></i>
            </button>
          </div>
        </div>
      </div>

      <div class="flex-col gap-4">
        <div class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="info"></i> التفاصيل</div></div>
          <div class="kv"><span class="kv__k">التقدم</span><span class="kv__v num">${progress}%</span></div>
          <div class="progress mb-3"><div class="progress__bar${progress === 100 ? ' progress__bar--success' : ''}" style="width:${progress}%"></div></div>
          <div class="kv"><span class="kv__k">العميل</span><span class="kv__v">
            ${task.clientId ? `<a href="#/clients/${attr(task.clientId)}" class="flex items-center gap-2" style="display:inline-flex">
              ${avatarHTML({ name: task.clientName, photoURL: client?.logoURL }, 'xs')}
              ${esc(task.clientName || '—')}
            </a>` : '—'}
          </span></div>
          ${task.shootAt ? `
          <div class="kv"><span class="kv__k">موعد التصوير</span><span class="kv__v">${esc(formatDateTime(task.shootAt))}${
            task.shootEndAt ? ` — ${esc(formatTime(task.shootEndAt))}` : ''}</span></div>` : ''}
          ${task.location ? `
          <div class="kv"><span class="kv__k">موقع التصوير</span><span class="kv__v">${renderMessageBody(task.location)}</span></div>` : ''}
          <div class="kv"><span class="kv__k">المشروع</span><span class="kv__v">${esc(task.project || '—')}</span></div>
          <div class="kv"><span class="kv__k">تاريخ البدء</span><span class="kv__v">${esc(task.startedAt ? formatDate(task.startedAt) : '—')}</span></div>
          <div class="kv"><span class="kv__k">الموعد النهائي</span>
            <span class="kv__v" style="color:${overdue ? 'var(--danger)' : 'inherit'}">
              ${task.dueAt ? esc(formatDateTime(task.dueAt)) : '—'}</span></div>
          <div class="kv"><span class="kv__k">تاريخ الإنجاز</span><span class="kv__v">${esc(task.completedAt ? formatDateTime(task.completedAt) : '—')}</span></div>
          <div class="kv"><span class="kv__k">الوقت المستغرق</span><span class="kv__v num">${esc(formatDuration(task.timeSpentMs || 0))}</span></div>
          ${task.status === 'completed' ? `
          <div class="kv"><span class="kv__k">أنجزها</span><span class="kv__v fw-700">${esc(task.completedByName || '—')}</span></div>
          ${task.completedRecordedBy && task.completedRecordedBy !== task.completedBy ? `
          <div class="kv"><span class="kv__k">سجّل الإنجاز</span><span class="kv__v">${esc(recorder?.displayName || '—')}</span></div>` : ''}` : ''}
          ${task.workType === 'web' && task.published ? `
          <div class="kv"><span class="kv__k">منتجات نُشرت على الموقع</span><span class="kv__v num">${task.published.products || 0}</span></div>
          <div class="kv"><span class="kv__k">أعمال تطوير الموقع</span><span class="kv__v num">${task.published.webDev || 0}</span></div>` : ''}
          ${task.sourceTaskId ? `
          <div class="kv"><span class="kv__k">${task.sourceKind === 'video' ? 'المونتاج' : 'التصميم'}</span><span class="kv__v">
            ${esc(task.sourceByName || 'منتهٍ')}${seesAll
              ? ` · <a href="#/tasks/${attr(task.sourceTaskId)}">فتح المهمة</a>` : ''}</span></div>` : ''}
          ${task.status === 'completed' && task.publishTaskId ? `
          <div class="kv"><span class="kv__k">النشر</span><span class="kv__v">انتقلت إلى قسم النشر${seesAll
            ? ` · <a href="#/tasks/${attr(task.publishTaskId)}">فتح المهمة</a>` : ''}</span></div>` : ''}
          ${task.workType === 'publish' ? `
          <div class="kv"><span class="kv__k">المنصات</span><span class="kv__v">${esc(
            (task.platforms || []).map((k) => PLATFORMS[k]?.ar || k).join('، ') || '—')}</span></div>
          ${task.published ? `
          <div class="kv"><span class="kv__k">المنشورات</span><span class="kv__v num">${task.published.posts || 0}</span></div>
          <div class="kv"><span class="kv__k">الصور في المنشورات</span><span class="kv__v num">${task.published.images || 0}</span></div>
          <div class="kv"><span class="kv__k">الفيديوهات</span><span class="kv__v num">${task.published.videos || 0}</span></div>` : ''}` : ''}
          ${task.workType === 'design' ? `
          <div class="kv"><span class="kv__k">عدد الصور المصممة</span><span class="kv__v num">${task.imageCount ?? 0}</span></div>` : ''}
          ${task.workType === 'video' ? `
          <div class="kv"><span class="kv__k">عدد الفيديوهات</span><span class="kv__v num">${task.videoCount ?? 0}</span></div>
          <div class="kv"><span class="kv__k">مدة الفيديو</span><span class="kv__v">${esc(task.videoDuration || '—')}</span></div>` : ''}
        </div>

        <div class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="users"></i> ${departmentOfTask(task) && !task.isPersonal ? 'القسم' : 'المسؤولون'}</div>
            ${departmentOfTask(task) && !task.isPersonal ? departmentBadge(departmentOfTask(task)) : ''}
          </div>
          ${responsible ? `
            <div class="fs-xs text-muted mb-2">المسؤول المحدد</div>
            <a class="list-row" href="#/employees/${attr(responsible.id)}">
              ${avatarHTML(responsible)}
              <div class="list-row__body">
                <div class="list-row__title">${esc(responsible.displayName)}</div>
                <div class="list-row__sub">مسؤول عن المهمة</div>
              </div>
            </a>
            <div class="list-divider"></div>` : ''}
          ${assignees.length ? assignees.filter((u) => u.id !== responsible?.id).map((u) => `
            <a class="list-row" href="#/employees/${attr(u.id)}">
              ${avatarHTML(u)}
              <div class="list-row__body">
                <div class="list-row__title">${esc(u.displayName)}</div>
                <div class="list-row__sub">${esc((u.roles || []).map((r) => JOB_ROLES[r]?.ar || r).join(' + '))}</div>
              </div>
            </a>`).join('') : '<div class="text-muted fs-sm">لم يتم إسناد المهمة بعد.</div>'}
        </div>

        <div class="card">
          <div class="card__head">
            <div class="card__title"><i data-lucide="hammer"></i> من عمل على المهمة</div>
          </div>
          <div id="contributors">${'<div class="skeleton skeleton--row"></div>'.repeat(2)}</div>
        </div>

        ${canWork ? `
        <div class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="zap"></i> إجراءات سريعة</div></div>
          <div class="flex-col gap-2">
            ${task.status !== 'inprogress' && task.status !== 'completed'
              ? '<button class="btn btn--secondary btn--block" data-quick="inprogress"><i data-lucide="play"></i> بدء العمل</button>' : ''}
            ${task.status === 'inprogress'
              ? '<button class="btn btn--secondary btn--block" data-quick="waiting"><i data-lucide="pause"></i> إيقاف مؤقت</button>' : ''}
            ${task.status !== 'review' && task.status !== 'completed'
              ? '<button class="btn btn--secondary btn--block" data-quick="review"><i data-lucide="eye"></i> إرسال للمراجعة</button>' : ''}
            ${task.status !== 'completed'
              ? '<button class="btn btn--success btn--block" data-quick="completed"><i data-lucide="check"></i> إنهاء المهمة</button>'
              : '<button class="btn btn--secondary btn--block" data-quick="inprogress"><i data-lucide="rotate-ccw"></i> إعادة فتح</button>'}
            ${publishesAfter(task) && task.status !== 'completed' && task.status !== 'cancelled' ? `
              <div class="field__hint">بعد الإنهاء تنتقل المهمة تلقائياً إلى قسم النشر.</div>` : ''}
            ${publishesAfter(task) && task.status === 'completed' && !task.publishTaskId ? `
              <button class="btn btn--secondary btn--block" id="to-publishing">
                <i data-lucide="send"></i> نقل إلى قسم النشر</button>` : ''}
            ${!task.isPersonal ? `
              <button class="btn btn--secondary btn--block" id="done-by-other">
                <i data-lucide="user-check"></i>
                ${task.status !== 'completed' ? 'أنجزها أحد من الفريق' : 'تغيير من أنجزها'}</button>` : ''}
          </div>
        </div>` : ''}

        <div class="card">
          <div class="card__head"><div class="card__title"><i data-lucide="history"></i> سجل المهمة</div></div>
          <div id="activity">${'<div class="skeleton skeleton--text"></div>'.repeat(3)}</div>
        </div>
      </div>
    </div>`;

  refreshIcons(root);

  /* -------------------------------------------------------- assistant */
  // Torn down with the rest of the page so its state cannot follow the user
  // onto the next task.
  const assistantHost = $('#task-ai', root);
  if (assistantHost) unsubs.push(mountTaskAssistant(assistantHost, task));

  /* ----------------------------------------------------------- actions */
  $('#btn-edit')?.addEventListener('click', () => openTaskModal({ task }));
  $('#btn-status')?.addEventListener('click', () => openStatusPicker(task));
  $('#btn-delete')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'حذف المهمة',
      message: `سيتم حذف المهمة «${esc(task.title)}» نهائياً مع تعليقاتها. لا يمكن التراجع.`,
      confirmText: 'حذف',
      danger: true
    });
    if (!ok) return;
    try {
      await deleteDoc(ref('tasks', task.id));
      toastSuccess('تم حذف المهمة.');
      location.hash = '#/my-tasks';
    } catch (err) { reportError(err, 'delete-task'); }
  });

  $$('[data-quick]', root).forEach((button) => {
    button.addEventListener('click', async () => {
      try {
        if (!(await changeStatus(task.id, button.dataset.quick, task))) return;
        toastSuccess('تم تحديث حالة المهمة.');
      } catch (err) { reportError(err, 'quick-status'); }
    });
  });

  // The work was done by someone else in the team: pick them, and the task is
  // finished in their name (who recorded it is kept alongside).
  $('#done-by-other', root)?.addEventListener('click', (e) => pickCompleter(e.currentTarget, task));

  // For work finished before this existed, or when the hand-over failed.
  $('#to-publishing', root)?.addEventListener('click', async (e) => {
    const button = e.currentTarget;
    button.classList.add('is-loading');
    await handToPublishing(task.id);
    button.classList.remove('is-loading');
  });

  /* --------------------------------------------------------- checklist */
  paintChecklist(task, canWork);
  $('#add-check')?.addEventListener('click', async () => {
    const text = await promptDialog({ title: 'إضافة بند', label: 'نص البند', confirmText: 'إضافة' });
    if (!text) return;
    const list = [...(task.checklist || []), { id: crypto.randomUUID(), text: sanitizeText(text, 200), done: false }];
    await updateDoc(ref('tasks', task.id), { checklist: list, updatedAt: ts() });
  });

  /* -------------------------------------------------------- attachments */
  paintAttachments(task, canWork);
  $('#add-file')?.addEventListener('click', async () => {   // absent while uploads are off
    const [file] = await pickFiles({ accept: 'image/*,.pdf,.doc,.docx,.xlsx,.zip,.txt' });
    if (!file) return;
    try {
      toastSuccess('جارٍ الرفع…');
      const uploaded = await uploadFile(file, paths.task(task.id, file), { maxMB: 25 });
      await updateDoc(ref('tasks', task.id), {
        attachments: [...(task.attachments || []), {
          ...uploaded, uploadedBy: session.uid, uploadedAt: Date.now()
        }],
        updatedAt: ts()
      });
      await logActivity(task.id, 'attachment', `أضاف الملف ${file.name}`);
      if (task.status === 'completed' && task.publishTaskId) handToPublishing(task.id);
      toastSuccess('تم رفع الملف.');
    } catch (err) { reportError(err, 'upload'); }
  });

  /* ---------------------------------------------------------- comments */
  const sendComment = async () => {
    const input = $('#comment-input');
    const body = sanitizeMultiline(input.value, 4000);
    if (!body) return;
    input.value = '';
    try {
      const comment = await addDoc(col('tasks', task.id, 'comments'), {
        authorId: session.uid,
        authorName: session.profile?.displayName || '',
        body,
        createdAt: ts()
      });
      announce('task.comment', task.id, comment.id);
      await updateDoc(ref('tasks', task.id), {
        commentCount: (task.commentCount || 0) + 1,
        updatedAt: ts()
      }).catch(() => {});
    } catch (err) { reportError(err, 'comment'); }
  };
  $('#comment-send').addEventListener('click', sendComment);
  $('#comment-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendComment(); }
  });

  unsubs.push(onSnapshot(
    query(col('tasks', task.id, 'comments'), orderBy('createdAt', 'asc'), limit(100)),
    async (snap) => {
      const comments = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const authors = await getUsers([...new Set(comments.map((c) => c.authorId))]);
      const byId = Object.fromEntries(authors.map((u) => [u.id, u]));
      const node = $('#comments');
      if (!node) return;
      node.innerHTML = comments.length ? comments.map((c) => `
        <div class="flex gap-3 mb-3">
          ${avatarHTML(byId[c.authorId] || { displayName: c.authorName })}
          <div class="flex-1">
            <div class="flex items-center gap-2">
              <span class="fw-700 fs-sm">${esc(byId[c.authorId]?.displayName || c.authorName || 'مستخدم')}</span>
              <span class="fs-2xs text-muted">${esc(timeAgo(c.createdAt))}</span>
              ${c.authorId === session.uid
                ? `<button class="icon-btn" data-del-comment="${attr(c.id)}" style="width:24px;height:24px">
                     <i data-lucide="trash-2" class="icon-sm"></i></button>` : ''}
            </div>
            <div class="fs-md" style="white-space:pre-wrap">${renderMessageBody(c.body)}</div>
          </div>
        </div>`).join('') : '<div class="text-muted fs-sm">لا توجد تعليقات بعد.</div>';
      refreshIcons(node);

      $$('[data-del-comment]', node).forEach((b) => b.addEventListener('click', async () => {
        if (!(await confirmDialog({ title: 'حذف التعليق', message: 'سيتم حذف تعليقك.', danger: true }))) return;
        await deleteDoc(ref('tasks', task.id, 'comments', b.dataset.delComment));
      }));
    },
    () => {}
  ));

  /* ---------------------------------------------------------- activity */
  unsubs.push(onSnapshot(
    query(col('tasks', task.id, 'activity'), orderBy('at', 'desc'), limit(30)),
    async (snap) => {
      const events = snap.docs.map((d) => ({ id: d.id, ...d.data() }));

      // `task.contributors` is authoritative and complete; the activity log is
      // capped at 30 events, so it is only a fallback for tasks created before
      // the field existed (and it can under-report on long-running ones).
      // Either way the creation event never counts as work — opening a task is
      // not doing it — so it is excluded from the fallback the same way
      // workersOf excludes a hand-off creator from the stored list.
      const fromLog = [...new Set(
        events.filter((e) => e.type !== 'create').map((e) => e.actorId).filter(Boolean)
      )];
      const contributorIds = task.contributors?.length ? workersOf(task) : fromLog;

      // Names are needed for every actor in the log — the timeline below still
      // renders the creation event — not just for those counted as workers.
      const actors = await getUsers([...new Set([
        ...contributorIds,
        ...events.map((e) => e.actorId).filter(Boolean)
      ])]);
      const byId = Object.fromEntries(actors.map((u) => [u.id, u]));

      const node = $('#activity');
      if (node) {
        node.innerHTML = events.length ? `<div class="timeline">${events.map((e) => `
          <div class="timeline__item">
            <span class="timeline__dot"></span>
            <div class="timeline__text">
              <strong>${esc(byId[e.actorId]?.displayName || 'مستخدم')}</strong> ${esc(e.text)}
            </div>
            <div class="timeline__time">${esc(timeAgo(e.at))}</div>
          </div>`).join('')}</div>` : '<div class="text-muted fs-sm">لا يوجد سجل بعد.</div>';
      }

      paintContributors(contributorIds, byId, events);
    },
    () => {}
  ));

  /**
   * Everyone who actually did something on this task, newest contribution
   * first, with what they last did — distinct from "المسؤولون", which is only
   * who it was handed to.
   */
  function paintContributors(ids, byId, events) {
    const node = $('#contributors');
    if (!node) return;

    const lastByActor = new Map();
    for (const e of events) {                      // events arrive newest-first
      if (e.actorId && !lastByActor.has(e.actorId)) lastByActor.set(e.actorId, e);
    }

    const rows = ids
      .map((id) => ({ id, user: byId[id], last: lastByActor.get(id) }))
      .filter((r) => r.user)
      .sort((a, b) => toMillis(b.last?.at) - toMillis(a.last?.at));

    node.innerHTML = rows.length ? rows.map((r) => `
      <a class="list-row" href="#/employees/${attr(r.id)}">
        ${avatarHTML(r.user)}
        <div class="list-row__body">
          <div class="list-row__title">${esc(r.user.displayName)}</div>
          <div class="list-row__sub truncate">${
            r.last ? esc(r.last.text) : esc((r.user.roles || []).map((x) => JOB_ROLES[x]?.ar || x).join(' + '))
          }</div>
        </div>
        ${r.last ? `<span class="fs-2xs text-muted">${esc(timeAgo(r.last.at))}</span>` : ''}
      </a>`).join('')
      : '<div class="text-muted fs-sm">لم يعمل أحد على المهمة بعد.</div>';

    refreshIcons(node);
  }

  function paintChecklist(taskDoc, editable) {
    const host = $('#checklist');
    const list = taskDoc.checklist || [];
    if (!list.length) {
      host.innerHTML = '<div class="text-muted fs-sm">لا توجد بنود.</div>';
      return;
    }
    host.innerHTML = list.map((item) => `
      <label class="checklist-item${item.done ? ' is-done' : ''}">
        <input type="checkbox" ${item.done ? 'checked' : ''} ${editable ? '' : 'disabled'}
               data-check="${attr(item.id)}">
        <span class="checklist-item__text">${esc(item.text)}</span>
        ${editable ? `<button class="icon-btn" data-rm-check="${attr(item.id)}" style="width:26px;height:26px">
          <i data-lucide="x" class="icon-sm"></i></button>` : ''}
      </label>`).join('');
    refreshIcons(host);

    $$('[data-check]', host).forEach((box) => box.addEventListener('change', async () => {
      const next = list.map((i) => i.id === box.dataset.check ? { ...i, done: box.checked } : i);
      const done = next.filter((i) => i.done).length;
      await updateDoc(ref('tasks', taskDoc.id), {
        checklist: next,
        progress: Math.round((done / next.length) * 100),
        updatedAt: ts()
      });
    }));

    $$('[data-rm-check]', host).forEach((button) => button.addEventListener('click', async (e) => {
      e.preventDefault();
      const next = list.filter((i) => i.id !== button.dataset.rmCheck);
      await updateDoc(ref('tasks', taskDoc.id), { checklist: next, updatedAt: ts() });
    }));
  }

  function paintAttachments(taskDoc, editable) {
    const host = $('#attachments');
    const files = taskDoc.attachments || [];
    if (!files.length) {
      host.innerHTML = '<div class="text-muted fs-sm">لا توجد مرفقات.</div>';
      return;
    }
    host.innerHTML = `<div class="tag-list">${files.map((f, i) => `
      <span class="attachment-chip">
        <i data-lucide="${f.type?.startsWith('image/') ? 'image' : 'file'}" class="icon-sm"></i>
        <a href="${attr(f.url)}" target="_blank" rel="noopener noreferrer" class="truncate">${esc(f.name)}</a>
        <span class="text-muted fs-2xs">${esc(formatBytes(f.size))}</span>
        ${editable ? `<button class="icon-btn" data-rm-file="${i}" style="width:22px;height:22px">
          <i data-lucide="x" class="icon-sm"></i></button>` : ''}
      </span>`).join('')}</div>`;
    refreshIcons(host);

    $$('[data-rm-file]', host).forEach((button) => button.addEventListener('click', async () => {
      const index = Number(button.dataset.rmFile);
      const file = files[index];
      if (!(await confirmDialog({ title: 'حذف المرفق', message: `حذف «${esc(file.name)}»؟`, danger: true }))) return;
      try {
        // A file the publishers were given too is only taken off this list.
        if (!file.shared && !taskDoc.publishTaskId) await deleteFile(file.path);
        await updateDoc(ref('tasks', taskDoc.id), {
          attachments: files.filter((_, i) => i !== index), updatedAt: ts()
        });
        toastSuccess('تم حذف المرفق.');
      } catch (err) { reportError(err, 'delete-file'); }
    }));
  }
}

/* ========================================================================== */
/* Mutations                                                                  */
/* ========================================================================== */

/**
 * Move a task to a new status.
 *
 * Finishing records who finished it — the department was handed the work, and
 * this is where it says which person in it did it. Finishing a publish first
 * asks what went out (posts, images, videos), because that is what the
 * client's package is counted in; backing out of that question leaves the
 * task as it was and resolves false.
 *
 * `completedBy` ({id, displayName}) finishes it in someone else's name — the
 * colleague who actually did the work. The person recording it is kept in
 * `completedRecordedBy`, and is not counted as having worked on it.
 *
 * A finished design or video edit goes on to the accounts department to be
 * published, and comes back from them if it is reopened.
 *
 * @returns {Promise<boolean>} false when nothing was changed
 */
export async function changeStatus(taskId, status, task = null, { published = null, completedBy = null } = {}) {
  const patch = { status, lastStatusAt: ts(), updatedAt: ts() };
  const finishing = status === 'completed' && task?.status !== 'completed';
  const worker = completedBy && completedBy.id !== session.uid ? completedBy : null;

  if (finishing && recordsOutput(task) && !published) {
    published = await askPublishCounts(task);
    if (!published) return false;
  }

  if (status === 'inprogress' && !task?.startedAt) patch.startedAt = ts();
  if (finishing) {
    patch.completedAt = ts();
    patch.progress = 100;
    patch.completedBy = worker ? worker.id : session.uid;
    patch.completedByName = sanitizeText(worker ? worker.displayName : (session.profile?.displayName || ''), 120);
    if (worker) {
      patch.completedRecordedBy = session.uid;
      patch.contributors = arrayUnion(worker.id);
    }
    if (published) patch.published = published;
    if (task?.startedAt) {
      patch.timeSpentMs = (task.timeSpentMs || 0) + Math.max(0, Date.now() - toMillis(task.startedAt));
    }
  }
  if (status !== 'completed' && task?.status === 'completed') {
    patch.completedAt = null;
    patch.completedBy = null;
    patch.completedByName = null;
    if (task?.completedRecordedBy) patch.completedRecordedBy = null;
  }

  await updateDoc(ref('tasks', taskId), patch);
  if (finishing && worker) {
    await logActivity(taskId, 'status', `سجّل إنجاز المهمة باسم «${worker.displayName}»`, { contributor: false });
  } else {
    await logActivity(taskId, 'status', `غيّر الحالة إلى «${statusLabel(status)}»`);
  }

  // Not waited for: the status is saved, and what follows says so itself.
  const reopening = status !== 'completed' && task?.status === 'completed';
  if ((finishing || reopening) && (!task || publishesAfter(task))) handToPublishing(taskId);
  return true;
}

/**
 * Have the server make the publish task agree with a piece of finished (or
 * reopened) work. Says what happened, and never throws: the work itself is
 * already saved.
 */
async function handToPublishing(taskId) {
  try {
    const { outcome, people } = await callFn('handToPublishing', { taskId });
    if (outcome === 'handed') {
      toastSuccess(people
        ? 'انتقلت المهمة إلى قسم النشر (إدارة الحسابات).'
        : 'أُنشئت مهمة النشر، لكن لا يوجد موظفون في قسم إدارة الحسابات لإسنادها إليهم.');
    } else if (outcome === 'recalled') {
      toastSuccess('سُحبت مهمة النشر إلى أن تُنهى المهمة من جديد.');
    }
  } catch (err) {
    console.warn('[luma] not handed to publishing', err);
    toastError('حُفظت المهمة، لكن تعذّر نقلها إلى قسم النشر. افتح المهمة واضغط «نقل إلى قسم النشر».');
  }
}

/**
 * "Someone in the team did this": pick the colleague, and the task is finished
 * in their name — or, when it is already finished, the name is corrected.
 * The task's own people are offered first, then everyone else.
 */
async function pickCompleter(anchor, task) {
  const directory = (await getDirectory().catch(() => [])).filter((u) => u.status !== 'disabled');
  const own = new Set([...(task.assignees || []), ...(task.responsibleId ? [task.responsibleId] : [])]);
  const mine = directory.filter((u) => own.has(u.id));
  const others = directory.filter((u) => !own.has(u.id));
  const row = (u) => `
    <button type="button" class="dropdown__item" data-act="${attr(u.id)}">
      ${avatarHTML(u, 'xs')}<span class="truncate">${esc(u.displayName)}</span>
      ${u.id === task.completedBy ? '<i data-lucide="check" class="icon-sm" style="margin-inline-start:auto"></i>' : ''}
    </button>`;

  dropdown(anchor, `
    ${mine.length ? `<div class="dropdown__header">فريق المهمة</div>${mine.map(row).join('')}` : ''}
    ${others.length ? `<div class="dropdown__header">باقي الفريق</div>${others.map(row).join('')}` : ''}`,
  async (id, close) => {
    close();
    const person = directory.find((u) => u.id === id);
    if (!person) return;
    try {
      if (task.status === 'completed') {
        if (person.id === task.completedBy) return;
        await setCompleter(task, person);
        toastSuccess(`أصبحت المهمة مسجّلة باسم ${person.displayName}.`);
        return;
      }
      if (!(await changeStatus(task.id, 'completed', task, { completedBy: person }))) return;
      toastSuccess(`تم إنهاء المهمة باسم ${person.displayName}.`);
    } catch (err) { reportError(err, 'done-by-other'); }
  });
}

/** Correct who finished an already-finished task. */
async function setCompleter(task, person) {
  const self = person.id === session.uid;
  await updateDoc(ref('tasks', task.id), {
    completedBy: person.id,
    completedByName: sanitizeText(person.displayName || '', 120),
    completedRecordedBy: self ? null : session.uid,
    ...(self ? {} : { contributors: arrayUnion(person.id) }),
    updatedAt: ts()
  });
  await logActivity(task.id, 'status', `غيّر من أنجز المهمة إلى «${person.displayName}»`, { contributor: false });
}

/**
 * Write a new task, and everything that has to be true alongside it.
 *
 * Shared by the full form and the week planner's quick-add dialog, so a task
 * added in two keystrokes is the same shape as one filled in field by field.
 * The defaults below are what the form would have submitted had the user left
 * every optional control alone — without them a quick-added task would be
 * missing fields the rest of the app reads without checking.
 */
export async function createTask(fields) {
  const now = ts();
  const status = fields.status || 'new';

  const created = await addDoc(col('tasks'), {
    description: '', project: '',
    clientId: null, clientName: null,
    priority: 'medium', status, checklist: [],
    workType: 'other', imageCount: null, videoCount: null, videoDuration: null,
    department: null, responsibleId: null, platforms: [],
    dueAt: null, startedAt: null,
    ...fields,
    // Born finished (the full form allows it): the author is who finished it.
    ...(status === 'completed' ? {
      completedBy: session.uid,
      completedByName: sanitizeText(session.profile?.displayName || '', 120)
    } : {}),
    titleLower: fields.title.toLowerCase(),
    createdBy: session.uid,
    createdAt: now,
    // A task can be created already finished or already under way; see
    // birthFields for why assuming otherwise was wrong in three places.
    ...birthFields(status, { now, startedAt: fields.startedAt || null }),
    timeSpentMs: 0,
    commentCount: 0,
    attachments: [],
    watchers: [session.uid],
    deleted: false,
    updatedAt: now
  });

  await logActivity(created.id, 'create', 'أنشأ المهمة');

  // A second entry, because "created" and "completed" are two facts and the
  // log is what a person reads to find out what happened. This one also
  // records the contributor, which the 'create' entry deliberately does not.
  if (status === 'completed') {
    await logActivity(created.id, 'status', `غيّر الحالة إلى «${statusLabel('completed')}»`);
  }

  announce('task.created', created.id);
  return created;
}

async function logActivity(taskId, type, text, { contributor = true } = {}) {
  try {
    await addDoc(col('tasks', taskId, 'activity'), {
      actorId: session.uid,
      type,
      text: sanitizeText(text, 300),
      at: ts()
    });
  } catch (err) {
    console.warn('[luma] activity log failed', err.code);
  }

  // Anyone who *works* on a task is a contributor, whether or not they were
  // ever assigned to it. Kept on the task itself so the detail page can list
  // them without paging through the whole activity log.
  //
  // Creating the task is the exception: opening a job and handing it to
  // someone else is not doing it, and recording the author here would credit
  // them with work they never did. So is recording that a colleague finished
  // it: the work is theirs, not the recorder's.
  if (type === 'create' || !contributor) return;

  // arrayUnion is idempotent in content but still costs a write and still
  // re-triggers every task listener, so a already-recorded actor is skipped.
  const seenKey = `${taskId}:${session.uid}`;
  if (recordedContributors.has(seenKey)) return;
  try {
    await updateDoc(ref('tasks', taskId), { contributors: arrayUnion(session.uid) });
    recordedContributors.add(seenKey);
  } catch (err) {
    console.warn('[luma] contributor update failed', err.code);
  }
}

/** `taskId:uid` pairs already written this session — see logActivity. */
const recordedContributors = new Set();

function openStatusPicker(task) {
  openModal({
    title: 'تغيير حالة المهمة',
    size: 'sm',
    bodyHTML: `<div class="flex-col gap-2">${Object.entries(TASK_STATUSES).map(([key, meta]) => `
      <button class="btn btn--secondary btn--block" data-status="${attr(key)}"
              style="justify-content:flex-start;${key === task.status ? 'border-color:var(--yellow)' : ''}">
        <span style="width:9px;height:9px;border-radius:50%;background:${meta.color}"></span>
        ${esc(meta.ar)}
      </button>`).join('')}</div>`,
    onMount: (api) => {
      $$('[data-status]', api.root).forEach((button) => button.addEventListener('click', async () => {
        api.close();
        try {
          if (!(await changeStatus(task.id, button.dataset.status, task))) return;
          toastSuccess('تم تحديث الحالة.');
        } catch (err) { reportError(err, 'status'); }
      }));
    }
  });
}

/* ========================================================================== */
/* Create / edit modal                                                        */
/* ========================================================================== */

/** Deliverable count fields, shape depends on the work type. */
function outputFieldsFor(workType, task = null) {
  if (workType === 'design') {
    return `
      <div class="field">
        <label class="field__label" for="t-image-count">عدد الصور المصممة</label>
        <input class="input ltr" id="t-image-count" type="number" min="0" step="1"
               value="${task?.imageCount ?? ''}" placeholder="0">
      </div>`;
  }
  if (workType === 'video') {
    return `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="t-video-count">عدد الفيديوهات</label>
          <input class="input ltr" id="t-video-count" type="number" min="0" step="1"
                 value="${task?.videoCount ?? ''}" placeholder="0">
        </div>
        <div class="field">
          <label class="field__label" for="t-video-duration">مدة الفيديو</label>
          <input class="input" id="t-video-duration" maxlength="40"
                 value="${attr(task?.videoDuration || '')}" placeholder="مثال: 3 دقائق">
        </div>
      </div>`;
  }
  return '';
}

/**
 * @param {{task?:object, personal?:boolean, clientId?:string, defaults?:object}} options
 */
export async function openTaskModal({ task = null, personal = false, clientId = '', defaults = {} } = {}) {
  const isEdit = !!task;
  const canAssign = can(session.claims, 'tasks.assign') || can(session.claims, 'tasks.create');
  const canAI = can(session.claims, 'tasks.ai');

  // A new task is added through the department form: type, client, day,
  // optional owner and notes. This full form is for editing one that exists.
  if (!isEdit) {
    return openNewTaskDialog({
      personal: personal || !canAssign,
      ...(clientId ? { clientId } : {}),
      defaults
    });
  }

  const [directory, clients] = await Promise.all([
    canAssign ? getDirectory().catch(() => []) : Promise.resolve([]),
    can(session.claims, 'clients.view')
      ? getMany(query(col('clients'), orderBy('name'), limit(200))).catch(() => [])
      : Promise.resolve([])
  ]);

  // `defaults` also seeds the assignee and client, so a draft handed over by
  // the assistant opens as a filled-in form rather than a blank one the user
  // has to retype from the chat above it.
  const selected = new Set(
    task?.assignees
    || defaults.assignees
    || (personal || !canAssign ? [session.uid] : [])
  );
  let selectedClientId = task?.clientId || clientId || defaults.clientId || '';

  // A new task opens with today's date already in the deadline, ready to be
  // changed. A task with no deadline sits outside every count the app keeps —
  // due today, overdue, the week planner — and the empty field is the one
  // people skip. Only when creating: filling it in on a task that has gone
  // without a deadline until now would add one the moment it is saved, which
  // is not what opening a form to change something else means.
  const dueFieldValue = task?.dueAt
    ? toDateTimeInput(task.dueAt)
    : toDateTimeValue(defaults.dueAt || (isEdit ? '' : dayKey()));

  const modal = openModal({
    title: isEdit ? 'تعديل المهمة' : (personal ? 'مهمة شخصية جديدة' : 'مهمة جديدة'),
    subtitle: personal ? 'ستظهر لك وحدك ضمن مهامك الشخصية' : '',
    size: 'lg',
    bodyHTML: `
      <form id="task-form">
        <div class="field">
          <label class="field__label" for="t-title">عنوان المهمة <span class="req">*</span></label>
          <div class="input-group">
            <input class="input" id="t-title" required maxlength="200"
                   value="${attr(task?.title || defaults.title || '')}"
                   placeholder="مثال: تصميم منشورات إنستغرام لشهر آب">
            ${canAI ? `
            <button type="button" class="input-group__btn input-group__btn--ai" id="t-title-ai"
                    title="تصحيح إملائي وصياغة أفضل" aria-label="تصحيح وصياغة العنوان بالذكاء الاصطناعي">
              <i data-lucide="sparkles"></i>
            </button>` : ''}
          </div>
        </div>

        <div class="field">
          <label class="field__label" for="t-desc">الوصف</label>
          <div class="input-group input-group--top">
            <textarea class="textarea" id="t-desc" maxlength="4000" rows="3"
              placeholder="تفاصيل المهمة والمتطلبات…">${esc(task?.description || defaults.description || '')}</textarea>
            ${canAI ? `
            <button type="button" class="input-group__btn input-group__btn--ai" id="t-desc-ai"
                    title="تصحيح إملائي وصياغة أفضل" aria-label="تصحيح وصياغة الوصف بالذكاء الاصطناعي">
              <i data-lucide="sparkles"></i>
            </button>` : ''}
          </div>
        </div>

        <div class="form-grid">
          ${canAssign && clients.length ? `
          <div class="field">
            <label class="field__label">العميل</label>
            <button type="button" class="client-picker" id="t-client-btn"></button>
          </div>` : ''}

          <div class="field">
            <label class="field__label" for="t-project">المشروع</label>
            <input class="input" id="t-project" maxlength="120"
                   value="${attr(task?.project || defaults.project || '')}" placeholder="اسم المشروع أو الحملة">
          </div>

          <div class="field">
            <label class="field__label" for="t-worktype">نوع المهمة</label>
            <select class="select" id="t-worktype">
              ${Object.entries(WORK_TYPES).map(([k, v]) => `
                <option value="${k}" ${(task?.workType || 'other') === k ? 'selected' : ''}>${esc(v.long)}</option>`).join('')}
            </select>
          </div>

          ${canAssign && !personal && !task?.isPersonal ? `
          <div class="field">
            <label class="field__label" for="t-dept">القسم</label>
            <select class="select" id="t-dept">
              ${WORK_DEPARTMENTS.map((k) => `
                <option value="${k}" ${departmentOfTask(task || {}) === k ? 'selected' : ''}>${esc(DEPARTMENT_META[k].ar)}</option>`).join('')}
            </select>
          </div>

          <div class="field">
            <label class="field__label" for="t-resp">المسؤول <span class="text-muted fs-xs">(اختياري)</span></label>
            <select class="select" id="t-resp">
              <option value="">— القسم كاملاً —</option>
              ${directory.filter((u) => u.status !== 'disabled').map((u) => `
                <option value="${attr(u.id)}" ${task?.responsibleId === u.id ? 'selected' : ''}>${esc(u.displayName)}</option>`).join('')}
            </select>
          </div>` : ''}

          <div class="field">
            <label class="field__label" for="t-priority">الأولوية</label>
            <select class="select" id="t-priority">
              ${Object.entries(PRIORITIES).map(([k, v]) => `
                <option value="${k}" ${(task?.priority || defaults.priority || 'medium') === k ? 'selected' : ''}>${esc(v.ar)}</option>`).join('')}
            </select>
          </div>

          <div class="field">
            <label class="field__label" for="t-status">الحالة</label>
            <select class="select" id="t-status">
              ${Object.entries(TASK_STATUSES).map(([k, v]) => `
                <option value="${k}" ${(task?.status || (canAssign && !personal ? 'assigned' : 'new')) === k ? 'selected' : ''}>
                  ${esc(v.ar)}</option>`).join('')}
            </select>
          </div>

          <div class="field">
            <label class="field__label" for="t-due">الموعد النهائي</label>
            <input class="input" id="t-due" type="datetime-local"
                   value="${attr(dueFieldValue)}">
          </div>

          <div class="field">
            <label class="field__label" for="t-start">تاريخ البدء</label>
            <input class="input" id="t-start" type="datetime-local"
                   value="${attr(task?.startedAt ? toDateTimeInput(task.startedAt) : '')}">
          </div>
        </div>

        <div id="t-output-fields">${outputFieldsFor(task?.workType || 'other', task)}</div>


        <div class="field">
          <label class="field__label">قائمة التحقق</label>
          <div id="t-checklist" class="flex-col gap-2"></div>
          <button type="button" class="btn btn--ghost btn--sm mt-2" id="t-add-check">
            <i data-lucide="plus"></i> إضافة بند
          </button>
        </div>
      </form>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="t-save">
        <i data-lucide="check"></i> ${isEdit ? 'حفظ التعديلات' : 'إنشاء المهمة'}
      </button>`,
    onMount: (api) => {
      refreshIcons(api.root);

      /* AI polish — spelling and phrasing for the title/description, applied
         in place. The other field is sent along only as context so the model
         understands what the text is about; only the clicked field is rewritten. */
      if (canAI) {
        const polish = async (field, button) => {
          const fieldEl = field === 'title' ? api.$('#t-title') : api.$('#t-desc');
          const text = fieldEl.value.trim();
          if (!text) return;
          const other = field === 'title' ? api.$('#t-desc').value : api.$('#t-title').value;
          const group = button.closest('.input-group');

          button.classList.add('is-busy');
          button.disabled = true;
          group?.classList.add('is-polishing');
          // Read-only rather than disabled: the shimmer plays over the text
          // as-is, and a keystroke landing mid-request can't be overwritten
          // by the correction once it lands.
          fieldEl.readOnly = true;
          try {
            const { text: polished } = await callFn('polishTaskText', {
              field, text, [field === 'title' ? 'description' : 'title']: other
            });
            if (polished) fieldEl.value = polished;
          } catch (err) {
            toastError(err?.message || 'تعذّر تصحيح النص.');
          } finally {
            button.classList.remove('is-busy');
            button.disabled = false;
            group?.classList.remove('is-polishing');
            fieldEl.readOnly = false;
          }
        };
        api.$('#t-title-ai')?.addEventListener('click', (e) => polish('title', e.currentTarget));
        api.$('#t-desc-ai')?.addEventListener('click', (e) => polish('description', e.currentTarget));
      }

      /* client picker — a native <select> cannot show a logo per option */
      const clientBtn = api.$('#t-client-btn');
      const paintClientButton = () => {
        if (!clientBtn) return;
        const client = clients.find((c) => c.id === selectedClientId);
        clientBtn.innerHTML = client
          ? `${avatarHTML({ name: client.name, photoURL: client.logoURL }, 'xs')}
             <span class="client-picker__name">${esc(client.name)}</span>
             <i data-lucide="chevron-down" class="client-picker__chevron"></i>`
          : `<span class="client-picker__placeholder">
               <i data-lucide="briefcase" class="icon-sm"></i> — بدون عميل —
             </span>
             <i data-lucide="chevron-down" class="client-picker__chevron"></i>`;
        refreshIcons(clientBtn);
      };
      paintClientButton();
      clientBtn?.addEventListener('click', () => {
        const rows = [
          `<button type="button" class="dropdown__item" data-act="__none__">
             <i data-lucide="ban" class="icon-sm"></i> — بدون عميل —
           </button>`,
          ...clients.map((c) => `
            <button type="button" class="dropdown__item" data-act="${attr(c.id)}">
              ${avatarHTML({ name: c.name, photoURL: c.logoURL }, 'xs')}
              <span class="truncate">${esc(c.name)}</span>
            </button>`)
        ].join('');
        dropdown(clientBtn, rows, (act, close) => {
          selectedClientId = act === '__none__' ? '' : act;
          paintClientButton();
          close();
        });
      });

      /* deliverable count fields — shape follows the chosen work type, and
         the department follows the type unless someone changes it after */
      api.$('#t-worktype').addEventListener('change', (e) => {
        api.$('#t-output-fields').innerHTML = outputFieldsFor(e.target.value);
        const dept = WORK_TYPES[e.target.value]?.dept;
        if (dept && api.$('#t-dept')) api.$('#t-dept').value = dept;
      });

      /* checklist editor */
      let checklist = [...(task?.checklist || [])];
      const paintChecks = () => {
        const host = api.$('#t-checklist');
        host.innerHTML = checklist.map((item, i) => `
          <div class="flex gap-2 items-center">
            <input class="input" data-ci="${i}" value="${attr(item.text)}" maxlength="200">
            <button type="button" class="btn btn--ghost btn--icon btn--sm" data-rc="${i}">
              <i data-lucide="x"></i></button>
          </div>`).join('');
        refreshIcons(host);
        host.querySelectorAll('[data-ci]').forEach((input) => input.addEventListener('input', () => {
          checklist[Number(input.dataset.ci)].text = input.value;
        }));
        host.querySelectorAll('[data-rc]').forEach((button) => button.addEventListener('click', () => {
          checklist.splice(Number(button.dataset.rc), 1);
          paintChecks();
        }));
      };
      paintChecks();
      api.$('#t-add-check').addEventListener('click', () => {
        checklist.push({ id: crypto.randomUUID(), text: '', done: false });
        paintChecks();
      });

      /* save */
      api.$('#t-save').addEventListener('click', async () => {
        const title = sanitizeText(api.$('#t-title').value, 200);
        if (!title) { toastError('عنوان المهمة مطلوب.'); return; }

        const selectedClient = clients.find((c) => c.id === selectedClientId);
        const dueValue = api.$('#t-due').value;
        const startValue = api.$('#t-start').value;
        const workType = api.$('#t-worktype').value;

        // The department's people, re-read when the department changes; kept
        // as they were when it did not, so nobody added by hand is dropped.
        const deptSelect = api.$('#t-dept');
        const department = deptSelect ? deptSelect.value : (task?.department || WORK_TYPES[workType]?.dept || null);
        const responsibleId = api.$('#t-resp') ? (api.$('#t-resp').value || null) : (task?.responsibleId || null);
        let assignees = [...selected];
        if (deptSelect) {
          // Website work goes to its own people inside the department (the
          // WordPress developers), so switching to or from it re-reads them too.
          const typeTeamChanged = workType !== task?.workType
            && !!(WORK_TYPES[workType]?.role || WORK_TYPES[task?.workType]?.role);
          const team = department === WORK_TYPES[workType]?.dept
            ? teamFor(workType, directory)
            : membersOf(department, directory);
          const base = department !== task?.department || typeTeamChanged
            ? team.map((u) => u.id)
            : assignees;
          assignees = [...new Set([...base, ...(responsibleId ? [responsibleId] : [])])];
        }
        if (!assignees.length && !canAssign) assignees = [session.uid];

        const payload = {
          title,
          titleLower: title.toLowerCase(),
          description: sanitizeMultiline(api.$('#t-desc').value, 4000),
          project: sanitizeText(api.$('#t-project').value, 120),
          clientId: selectedClient?.id || null,
          clientName: selectedClient ? sanitizeText(selectedClient.name, 140) : null,
          priority: api.$('#t-priority').value,
          status: api.$('#t-status').value,
          assignees,
          dueAt: dueValue ? new Date(dueValue) : null,
          startedAt: startValue ? new Date(startValue) : (task?.startedAt || null),
          checklist: checklist.filter((c) => c.text.trim()),
          isPersonal: personal || (!canAssign) || !!task?.isPersonal,
          workType,
          department,
          responsibleId,
          roleTags: WORK_TYPES[workType]?.role ? [WORK_TYPES[workType].role] : [],
          imageCount: workType === 'design' ? (Number(api.$('#t-image-count')?.value) || 0) : null,
          videoCount: workType === 'video' ? (Number(api.$('#t-video-count')?.value) || 0) : null,
          videoDuration: workType === 'video' ? sanitizeText(api.$('#t-video-duration')?.value || '', 40) : null,
          updatedAt: ts()
        };

        const button = api.$('#t-save');
        button.classList.add('is-loading');
        try {
          if (isEdit) {
            // A status changed here goes the way every status change does, so
            // finishing from the form is dated, credited and handed on too.
            const { status, ...details } = payload;
            await updateDoc(ref('tasks', task.id), details);
            await logActivity(task.id, 'edit', 'عدّل تفاصيل المهمة');
            if (status !== task.status) await changeStatus(task.id, status, { ...task, ...details });
            toastSuccess('تم حفظ التعديلات.');
          } else {
            await createTask(payload);
            toastSuccess('تم إنشاء المهمة بنجاح.');
          }
          api.close();
        } catch (err) {
          reportError(err, 'save-task');
        } finally {
          button.classList.remove('is-loading');
        }
      });
    }
  });

  return modal;
}
