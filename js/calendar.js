/**
 * Calendar — month / week / day / agenda, in Arabic with Asia/Amman as the
 * reference timezone. Events come from three sources and are colour coded:
 *   • tasks (deadlines)      • calendarEvents (shoots, meetings, team events)
 *   • approved leave requests
 *
 * A shoot is booked here and becomes a task on its day (js/shoots.js). From
 * then on the two are one entry on the calendar: the booking, which knows the
 * hour and the place, linked to its task.
 *
 * Built in-house rather than with FullCalendar so the RTL layout, Arabic month
 * names and the soft event-card look stay under our control.
 */

import { session } from './auth.js';
import {
  can, DEPARTMENT_META, WORK_DEPARTMENTS, departmentsOf, membersOf
} from './permissions.js';
import {
  $, $$, esc, attr, refreshIcons, render as mount, emptyState, avatarHTML, avatarStack, setBusy, on
} from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, onSnapshot, addDoc, updateDoc, deleteDoc,
  getDirectory, getMany, countOf, ts
} from './utils/api.js';
import {
  AR_MONTHS, AR_DAYS, AR_DAYS_SHORT, formatDate, formatTime, formatDateTime,
  toMillis, toDate, toDateTimeInput, startOfMonth, startOfWeek, startOfDay,
  endOfDay, addDays, weekdayIndex, dayKey, isToday, monthTitle
} from './utils/format.js';
import { sanitizeText, sanitizeMultiline, extractFirstLink } from './utils/sanitize.js';
import {
  TASK_STATUSES, TASK_TYPE_ORDER, WORK_TYPES, typeOf, isOverdue, departmentOfTask,
  myTasksQuery, allTasksQuery, watchTasks
} from './utils/task-model.js';
import { syncShoot } from './shoots.js';
import { attachManagerAssistant } from './manager-ai.js';
import { buildSuggestions } from './ai-suggestions.js';
import { openDraft } from './ai-draft.js';

export const EVENT_TYPES = {
  shoot:    { ar: 'جلسة تصوير',   cls: 'shoot',    icon: 'camera',       color: WORK_TYPES.shoot.color },
  meeting:  { ar: 'اجتماع',       cls: 'meeting',  icon: 'users',        color: 'var(--info)' },
  deadline: { ar: 'موعد تسليم',   cls: 'deadline', icon: 'flag',         color: 'var(--danger)' },
  task:     { ar: 'مهمة',         cls: 'task',     icon: 'check-square', color: 'var(--yellow)' },
  leave:    { ar: 'إجازة',        cls: 'leave',    icon: 'palmtree',     color: 'var(--purple)' },
  event:    { ar: 'حدث',          cls: 'meeting',  icon: 'calendar',     color: 'var(--info)' },
  birthday: { ar: 'عيد ميلاد',    cls: 'birthday', icon: 'cake',         color: 'var(--success)' }
};

/** The kinds a person can book, in the order the form offers them. */
const BOOKABLE = ['shoot', 'meeting', 'deadline', 'event', 'birthday'];

/** The departments as the calendar lists them: the camera first. */
const DEPARTMENT_ORDER = ['photography', ...WORK_DEPARTMENTS.filter((key) => key !== 'photography')];

/** A photo shoot, whether it is still a booking or already a task. */
const isShoot = (e) => e.work === WORK_TYPES.shoot;

/** Shoots lead every day; everything else keeps the order it came in. */
const shootsFirst = (a, b) => Number(isShoot(b)) - Number(isShoot(a));

/** Shoots, then by the hour — for the lists that run through a day. */
const byDayOrder = (a, b) => shootsFirst(a, b) || a.at - b.at;

/**
 * The hour something happens at. A task due "by the end of the day" is stored
 * as 23:59, which is not an hour anyone meets at, so it has none to show.
 */
function hourOf(e) {
  if (e.kind === 'leave') return '';
  const hour = formatTime(e.kind === 'task' && e.raw.shootAt ? e.raw.shootAt : e.at);
  return e.kind === 'task' && hour === '23:59' ? '' : hour;
}

/** Whose faces go on an entry: who did it, whose it is, or everyone in it. */
function facesOf(e, people) {
  const raw = e.raw || {};
  const ids = e.kind === 'leave' ? [raw.employeeId]
    : e.kind === 'event' ? (raw.participants || [])
      : raw.status === 'completed' && raw.completedBy ? [raw.completedBy]
        : raw.responsibleId ? [raw.responsibleId] : (raw.assignees || []);
  return ids.map((id) => people[id]).filter(Boolean);
}

/** The departments an entry concerns. */
function departmentsOfItem(e, people) {
  if (isShoot(e)) return ['photography'];
  if (e.kind === 'task') return [departmentOfTask(e.raw)];
  return facesOf(e, people).flatMap(departmentsOf);
}

/** A place, as a link when what was written is (or contains) one. */
function placeHTML(place) {
  const href = extractFirstLink(place);
  if (!href) return esc(place);
  const words = place.replace(/\b(?:https?:\/\/|www\.)\S+/gi, '').trim();
  return `<a href="${attr(href)}" target="_blank" rel="noopener noreferrer">${esc(words || 'فتح الموقع على الخريطة')}</a>`;
}

/** A task is drawn in its kind's colour: design red, shoot yellow, edit purple, publish green. */
function toneOf(e) {
  return e.work ? ` style="--ev:${e.work.color}"` : '';
}

function iconOf(e) {
  return e.work?.icon || EVENT_TYPES[e.type]?.icon || 'calendar';
}

export async function render(container, ctx) {
  const unsubs = [];

  // Delegated listeners for whichever view is on screen. They go on #cal-body,
  // which is built once and then has only its contents replaced, so binding
  // them again on each paint stacked them — and one double-click ended up
  // opening one "new event" dialog per paint since the page was opened, which
  // is every month stepped through and every snapshot that arrived.
  let viewBindings = [];
  const bindView = (dispose) => viewBindings.push(dispose);
  const dropViewBindings = () => { viewBindings.forEach((fn) => fn()); viewBindings = []; };
  unsubs.push(dropViewBindings);

  const canSeeAll = can(session.claims, 'dashboard.viewCompany') || can(session.claims, 'tasks.editAll');

  let view = localStorage.getItem('luma.calView') || 'month';
  let cursor = ctx.query.date ? new Date(ctx.query.date) : new Date();
  if (isNaN(cursor)) cursor = new Date();

  let tasks = [];
  let events = [];
  let leaves = [];
  let filters = { employee: 'all', client: 'all', type: 'all' };
  let department = 'all';

  const [directory, clients] = await Promise.all([
    getDirectory().catch(() => []),
    can(session.claims, 'clients.view')
      ? getMany(query(col('clients'), orderBy('name'), limit(200))).catch(() => [])
      : Promise.resolve([])
  ]);
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">التقويم</div>
          <div class="page-head__sub">المواعيد والمهام والإجازات — بتوقيت عمّان</div>
        </div>
        <div class="page-head__actions">
          <div class="btn-group" id="cal-views">
            <button data-view="month">شهر</button>
            <button data-view="week">أسبوع</button>
            <button data-view="day">يوم</button>
            <button data-view="agenda">جدول</button>
          </div>
          ${can(session.claims, 'tasks.ai')
            ? `<button class="btn btn--ai" id="cal-ai-btn">
                 <i data-lucide="sparkles"></i> Luma AI
               </button>` : ''}
          <button class="btn btn--primary" id="cal-add"><i data-lucide="plus"></i> حدث جديد</button>
        </div>
      </div>

      ${can(session.claims, 'tasks.ai') ? '<div id="cal-ai" hidden></div>' : ''}

      <div class="cal-toolbar">
        <div class="cal-nav">
          <button class="topbar__icon-btn" id="cal-prev" aria-label="السابق">
            <i data-lucide="chevron-right"></i></button>
          <div class="cal-title" id="cal-title"></div>
          <button class="topbar__icon-btn" id="cal-next" aria-label="التالي">
            <i data-lucide="chevron-left"></i></button>
          <button class="btn btn--secondary btn--sm" id="cal-today">اليوم</button>
        </div>

        <div class="cal-filters">
          ${canSeeAll ? `
          <select class="select" id="f-employee" style="min-height:36px;font-size:var(--fs-sm)">
            <option value="all">كل الموظفين</option>
            ${directory.map((u) => `<option value="${attr(u.id)}">${esc(u.displayName)}</option>`).join('')}
          </select>` : ''}
          ${clients.length ? `
          <select class="select" id="f-client" style="min-height:36px;font-size:var(--fs-sm)">
            <option value="all">كل العملاء</option>
            ${clients.map((c) => `<option value="${attr(c.id)}">${esc(c.name)}</option>`).join('')}
          </select>` : ''}
          <select class="select" id="f-type" style="min-height:36px;font-size:var(--fs-sm)">
            <option value="all">كل الأنواع</option>
            ${Object.entries(EVENT_TYPES).map(([k, v]) => `<option value="${k}">${esc(v.ar)}</option>`).join('')}
          </select>
        </div>
      </div>

      <div class="cal-depts" id="cal-depts" role="group" aria-label="الأقسام"></div>
      <section class="cal-shoots" id="cal-shoots" hidden></section>

      <div id="cal-strip"></div>
      <div id="cal-body">${'<div class="skeleton skeleton--row"></div>'.repeat(5)}</div>

      <div class="legend mt-4">
        ${TASK_TYPE_ORDER.map((k) => `
          <span class="legend__item">
            <span class="legend__swatch cal-event cal-event--work" style="--ev:${WORK_TYPES[k].color};padding:0"></span>
            ${esc(WORK_TYPES[k].ar)}
          </span>`).join('')}
        ${Object.entries(EVENT_TYPES).filter(([k]) => k !== 'task' && k !== 'shoot').map(([, v]) => `
          <span class="legend__item">
            <span class="legend__swatch cal-event cal-event--${v.cls}" style="padding:0"></span>
            ${esc(v.ar)}
          </span>`).join('')}
      </div>
    </div>`;

  refreshIcons(container);

  /* ------------------------------------------------------------- wiring */
  const syncViewButtons = () =>
    $$('#cal-views button').forEach((b) => b.classList.toggle('is-active', b.dataset.view === view));
  syncViewButtons();

  $('#cal-views').addEventListener('click', (e) => {
    const button = e.target.closest('[data-view]');
    if (!button) return;
    view = button.dataset.view;
    localStorage.setItem('luma.calView', view);
    syncViewButtons();
    paint();
  });

  $('#cal-prev').addEventListener('click', () => { step(-1); });
  $('#cal-next').addEventListener('click', () => { step(1); });
  $('#cal-today').addEventListener('click', () => { cursor = new Date(); paint(); });
  $('#cal-add').addEventListener('click', () => openEventModal({ date: cursor }));

  $('#cal-depts').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-dept]');
    if (!chip) return;
    department = chip.dataset.dept;
    paint();
  });

  /* ------------------------------------------------------------- Luma AI */
  unsubs.push(attachManagerAssistant({
    button: $('#cal-ai-btn'),
    host: $('#cal-ai'),
    onDraft: (draft) => openDraft(draft),
    panel: {
      subtitle: 'المواعيد والأحداث وتوزيع المهام',
      suggestions: () => buildSuggestions({ page: 'calendar', tasks, directory, clients, events })
    }
  }));

  ['#f-employee', '#f-client', '#f-type'].forEach((sel) => {
    $(sel)?.addEventListener('change', () => {
      filters = {
        employee: $('#f-employee')?.value || 'all',
        client: $('#f-client')?.value || 'all',
        type: $('#f-type').value
      };
      paint();
    });
  });

  function step(direction) {
    if (view === 'month') cursor = new Date(cursor.getFullYear(), cursor.getMonth() + direction, 1);
    else if (view === 'week') cursor = addDays(cursor, direction * 7);
    else if (view === 'day') cursor = addDays(cursor, direction);
    else cursor = new Date(cursor.getFullYear(), cursor.getMonth() + direction, 1);
    paint();
  }

  /* --------------------------------------------------------------- data */
  const taskQuery = canSeeAll ? allTasksQuery() : myTasksQuery(session.uid);
  let liveTasks = [];
  const olderTasks = new Map();
  const wholeMonths = new Set();
  const mergeTasks = () => {
    const live = new Set(liveTasks.map((t) => t.id));
    tasks = [...liveTasks, ...[...olderTasks.values()].filter((t) => !live.has(t.id))]
      .filter((t) => !t.deleted && t.dueAt);
  };
  unsubs.push(watchTasks(taskQuery, (rows) => {
    liveTasks = rows;
    mergeTasks();
    paint();
  }));

  /**
   * The live list stops at the newest few hundred tasks, so a month further
   * back would be missing some without a word. Count what the month really
   * has, and only when that is more than what is here, fetch it.
   */
  async function completeMonth() {
    const key = dayKey(startOfMonth(cursor));
    if (!liveTasks.length || wholeMonths.has(key)) return;
    wholeMonths.add(key);
    // With the days of the months around it that share its weeks.
    const from = addDays(startOfMonth(cursor), -6);
    const to = endOfDay(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 6));
    const month = query(col('tasks'),
      ...(canSeeAll ? [] : [where('assignees', 'array-contains', session.uid)]),
      where('dueAt', '>=', from), where('dueAt', '<=', to));
    try {
      const here = [...new Map([...olderTasks.values(), ...liveTasks].map((t) => [t.id, t])).values()]
        .filter((t) => t.dueAt && toDate(t.dueAt) >= from && toDate(t.dueAt) <= to).length;
      if (await countOf(month) <= here) return;
      (await getMany(month)).forEach((t) => olderTasks.set(t.id, t));
      mergeTasks();
      if ($('#cal-body')) paint();
    } catch (err) {
      wholeMonths.delete(key);
      console.warn('[luma] older tasks', err.code || err.message);
    }
  }

  // Security Rules answer a list query only when it asks for nothing the
  // viewer may not read. Whoever runs the team may read every event; anyone
  // else asks for the three kinds they may, and the answers are put together.
  const readsEverything = can(session.claims, 'dashboard.viewCompany') || can(session.claims, 'dashboard.viewTeam');
  const eventQueries = readsEverything
    // Newest first, so that what a full list leaves out is the distant past.
    ? [query(col('calendarEvents'), orderBy('startAt', 'desc'), limit(500))]
    : [
      query(col('calendarEvents'), where('visibility', '==', 'team'), limit(500)),
      query(col('calendarEvents'), where('participants', 'array-contains', session.uid), limit(300)),
      query(col('calendarEvents'), where('createdBy', '==', session.uid), limit(300))
    ];
  const eventAnswers = eventQueries.map(() => []);
  eventQueries.forEach((q, i) => unsubs.push(onSnapshot(q,
    (snap) => {
      eventAnswers[i] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      events = [...new Map(eventAnswers.flat().map((e) => [e.id, e])).values()]
        .sort((a, b) => toMillis(a.startAt) - toMillis(b.startAt));
      paint();
    },
    (err) => console.warn('[luma] events', err.code)
  )));

  unsubs.push(onSnapshot(
    query(col('requests'), where('status', '==', 'approved'), orderBy('createdAt', 'desc'), limit(150)),
    (snap) => {
      leaves = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .filter((r) => ['leave', 'sick'].includes(r.type) && r.fromDate);
      paint();
    },
    () => {}
  ));

  /* ------------------------------------------------------------ painting */
  function collect() {
    const all = [];
    const booked = new Set(events.map((e) => e.id));
    const taskOfEvent = new Map();

    for (const task of tasks) {
      // A shoot that has become a task is still one shoot: drawn once, as its
      // booking, which carries the task along.
      if (task.eventId && booked.has(task.eventId)) {
        taskOfEvent.set(task.eventId, task);
        continue;
      }
      // Cancelled by what it came from: its booking was deleted, or the design
      // it was to publish was reopened.
      if ((task.eventId || task.recalledAt) && task.status === 'cancelled') continue;
      if (filters.employee !== 'all' && !(task.assignees || []).includes(filters.employee)) continue;
      if (filters.client !== 'all' && task.clientId !== filters.client) continue;
      all.push({
        id: `task:${task.id}`,
        sourceId: task.id,
        kind: 'task',
        work: typeOf(task),
        type: isOverdue(task) ? 'deadline' : 'task',
        title: task.title,
        at: toDate(task.dueAt),
        end: toDate(task.dueAt),
        meta: task.clientName || '',
        link: `#/tasks/${task.id}`,
        raw: task
      });
    }

    for (const event of events) {
      if (filters.employee !== 'all' && !(event.participants || []).includes(filters.employee)) continue;
      if (filters.client !== 'all' && event.clientId !== filters.client) continue;
      all.push({
        id: `event:${event.id}`,
        sourceId: event.id,
        kind: 'event',
        work: event.type === 'shoot' ? WORK_TYPES.shoot : undefined,
        type: event.type || 'event',
        title: event.title,
        at: toDate(event.startAt),
        end: toDate(event.endAt || event.startAt),
        meta: event.location || '',
        task: taskOfEvent.get(event.id) || null,
        raw: event
      });
    }

    for (const leave of leaves) {
      if (filters.employee !== 'all' && leave.employeeId !== filters.employee) continue;
      const from = startOfDay(leave.fromDate);
      const to = startOfDay(leave.toDate || leave.fromDate);
      for (let d = new Date(from); d <= to; d = addDays(d, 1)) {
        all.push({
          id: `leave:${leave.id}:${dayKey(d)}`,
          sourceId: leave.id,
          kind: 'leave',
          type: 'leave',
          title: `إجازة — ${people[leave.employeeId]?.displayName || 'موظف'}`,
          at: new Date(d),
          end: new Date(d),
          meta: leave.type === 'sick' ? 'مرضية' : '',
          link: `#/documents/${leave.id}`,
          raw: leave
        });
      }
    }

    if (filters.type === 'all') return all;
    if (filters.type === 'shoot') return all.filter(isShoot);
    return all.filter((e) => e.type === filters.type);
  }

  /** The days on screen, for counting what each department has in them. */
  function shownRange() {
    if (view === 'day') return [startOfDay(cursor), endOfDay(cursor)];
    if (view === 'week') return [startOfWeek(cursor), endOfDay(addDays(startOfWeek(cursor), 6))];
    return [startOfMonth(cursor), endOfDay(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0))];
  }

  function paintDepartments(pool) {
    const [from, to] = shownRange();
    const shown = pool.filter((e) => e.at >= from && e.at <= to);
    const count = Object.fromEntries(DEPARTMENT_ORDER.map((key) => [key, 0]));
    shown.forEach((e) => new Set(departmentsOfItem(e, people)).forEach((key) => {
      if (key in count) count[key] += 1;
    }));
    const chip = (key, label, icon, total, color = '') => `
      <button type="button" class="cal-dept${department === key ? ' is-on' : ''}" data-dept="${attr(key)}"
              aria-pressed="${department === key}"${color ? ` style="--dept:${color}"` : ''}>
        <i data-lucide="${attr(icon)}"></i><span>${esc(label)}</span><span class="cal-dept__count num">${total}</span>
      </button>`;
    $('#cal-depts').innerHTML = chip('all', 'كل الأقسام', 'layout-grid', shown.length)
      + DEPARTMENT_ORDER.map((key) => {
        const meta = DEPARTMENT_META[key];
        return chip(key, meta.ar, meta.icon, count[key], meta.color);
      }).join('');
  }

  /** The shoots still ahead, before anything else on the page. */
  function paintShoots(items) {
    const host = $('#cal-shoots');
    const today = startOfDay(new Date());
    const ahead = items
      .filter((e) => isShoot(e) && e.at >= today
        && !['completed', 'cancelled'].includes((e.task || (e.kind === 'task' ? e.raw : {})).status))
      .sort((a, b) => a.at - b.at)
      .slice(0, 12);
    host.hidden = !ahead.length;
    if (!ahead.length) { host.innerHTML = ''; return; }

    host.innerHTML = `
      <div class="cal-shoots__head">
        <i data-lucide="camera"></i> جلسات التصوير القادمة
        <span class="cal-shoots__count num">${ahead.length}</span>
      </div>
      <div class="cal-shoots__row">
        ${ahead.map((e) => `
          <button type="button" class="shoot-card${isToday(e.at) ? ' is-today' : ''}" data-event="${attr(e.id)}">
            <span class="shoot-card__day">
              <span>${esc(isToday(e.at) ? 'اليوم' : AR_DAYS_SHORT[weekdayIndex(e.at)])}</span>
              <strong class="num">${e.at.getDate()}</strong>
            </span>
            <span class="shoot-card__body">
              <span class="shoot-card__title">${esc(e.title)}</span>
              <span class="shoot-card__meta">
                <i data-lucide="clock"></i><span class="num">${esc(hourOf(e) || 'خلال اليوم')}</span>
                ${placeOf(e) ? `<i data-lucide="map-pin"></i><span class="truncate">${esc(placeOf(e))}</span>` : ''}
              </span>
            </span>
            ${facesHTML(e, 3)}
          </button>`).join('')}
      </div>`;
  }

  function placeOf(e) {
    const place = String(e.raw.location || '');
    return extractFirstLink(place) ? 'الموقع على الخريطة' : place;
  }

  function facesHTML(e, max) {
    const faces = facesOf(e, people);
    return faces.length
      ? `<span class="cal-faces" title="${attr(faces.map((u) => u.displayName).join('، '))}">${avatarStack(faces, max)}</span>`
      : '';
  }

  function paint() {
    dropViewBindings();
    completeMonth();
    const pool = collect().filter((e) => e.at).sort(shootsFirst);
    const items = department === 'all' ? pool
      : pool.filter((e) => departmentsOfItem(e, people).includes(department));
    paintDepartments(pool);
    paintShoots(items);
    bindEventClicks($('#cal-shoots'), items);

    const host = $('#cal-body');
    const strip = $('#cal-strip');

    if (view === 'month') {
      $('#cal-title').textContent = monthTitle(cursor.getFullYear(), cursor.getMonth());
      strip.innerHTML = '';
      renderMonth(host, cursor, items);
    } else if (view === 'week') {
      const start = startOfWeek(cursor);
      $('#cal-title').textContent =
        `${formatDate(start, { short: true })} — ${formatDate(addDays(start, 6), { short: true })}`;
      renderStrip(strip, start, 7);
      renderWeek(host, start, items);
    } else if (view === 'day') {
      $('#cal-title').textContent = `${AR_DAYS[weekdayIndex(cursor)]} ${formatDate(cursor)}`;
      renderStrip(strip, addDays(cursor, -3), 7);
      renderDay(host, cursor, items);
    } else {
      $('#cal-title').textContent = monthTitle(cursor.getFullYear(), cursor.getMonth());
      strip.innerHTML = '';
      renderAgenda(host, cursor, items);
    }

    refreshIcons(host);
    bindEventClicks(host, items);
  }

  /** Horizontal date navigator (reference image 2). */
  function renderStrip(host, start, count) {
    const days = Array.from({ length: count }, (_, i) => addDays(start, i));
    host.className = 'cal-strip';
    host.innerHTML = days.map((d) => `
      <button class="cal-day-pill${isToday(d) ? ' is-today' : ''}${dayKey(d) === dayKey(cursor) ? ' is-selected' : ''}"
              data-goto="${dayKey(d)}">
        <div class="cal-day-pill__dow">${esc(AR_DAYS_SHORT[weekdayIndex(d)])}</div>
        <div class="cal-day-pill__num num">${d.getDate()}</div>
      </button>`).join('');
    $$('[data-goto]', host).forEach((b) => b.addEventListener('click', () => {
      cursor = new Date(b.dataset.goto);
      paint();
    }));
  }

  function renderMonth(host, date, items) {
    const first = startOfMonth(date);
    const pad = weekdayIndex(first);
    const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    const prevMonthDays = new Date(date.getFullYear(), date.getMonth(), 0).getDate();

    const byDay = {};
    items.forEach((e) => {
      const key = dayKey(e.at);
      (byDay[key] ||= []).push(e);
    });

    const cells = [];
    for (let i = pad - 1; i >= 0; i--) {
      cells.push({ day: prevMonthDays - i, muted: true, date: new Date(date.getFullYear(), date.getMonth() - 1, prevMonthDays - i) });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ day: d, muted: false, date: new Date(date.getFullYear(), date.getMonth(), d) });
    }
    while (cells.length % 7 !== 0) {
      const next = cells.length - pad - daysInMonth + 1;
      cells.push({ day: next, muted: true, date: new Date(date.getFullYear(), date.getMonth() + 1, next) });
    }

    host.innerHTML = `
      <div class="cal-month">
        ${AR_DAYS_SHORT.map((d) => `<div class="cal-month__dow">${esc(d)}</div>`).join('')}
        ${cells.map((cell) => {
          const key = dayKey(cell.date);
          const dayEvents = byDay[key] || [];
          return `
            <div class="cal-cell${cell.muted ? ' is-muted' : ''}${isToday(cell.date) ? ' is-today' : ''}"
                 data-date="${key}">
              ${dayEvents.length
                ? `<button type="button" class="cal-cell__num num" data-day-list="${key}" title="قائمة اليوم">${cell.day}</button>`
                : `<span class="cal-cell__num num">${cell.day}</span>`}
              ${dayEvents.map((e) => eventChip(e)).join('')}
            </div>`;
        }).join('')}
      </div>`;

    enableDrop(host, items);
    bindView(on(host, 'dblclick', '.cal-cell', (e, cell) => {
      if (e.target.closest('[data-day-list], [data-event]')) return;
      openEventModal({ date: new Date(cell.dataset.date) });
    }));
    bindView(on(host, 'click', '[data-day-list]', (e, btn) => {
      openDayList(btn.dataset.dayList, byDay[btn.dataset.dayList] || []);
    }));
  }

  function renderWeek(host, start, items) {
    const hours = Array.from({ length: 14 }, (_, i) => i + 7); // 07:00 → 20:00
    const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
    // What has no hour between those — a task due by the end of its day, a
    // leave, an evening shoot — sits in one row above them.
    const outside = days.map((d) => items.filter((e) => dayKey(e.at) === dayKey(d)
      && (e.at.getHours() < 7 || e.at.getHours() > 20)));

    host.innerHTML = `
      <div class="cal-week">
        <div class="cal-week__head"></div>
        ${days.map((d) => `
          <div class="cal-week__head${isToday(d) ? ' is-today' : ''}">
            ${esc(AR_DAYS_SHORT[weekdayIndex(d)])}
            <div class="num" style="font-size:var(--fs-lg)">${d.getDate()}</div>
          </div>`).join('')}
        <div class="cal-week__time cal-week__time--day">خلال اليوم</div>
        ${outside.map((list) => `
          <div class="cal-week__day">
            ${list.map((e) => eventChip(e)).join('')}
          </div>`).join('')}
        ${hours.map((hour) => `
          <div class="cal-week__time num">${String(hour).padStart(2, '0')}:00</div>
          ${days.map((d) => {
            const slotStart = new Date(d); slotStart.setHours(hour, 0, 0, 0);
            const slotEnd = new Date(d); slotEnd.setHours(hour + 1, 0, 0, 0);
            const slotEvents = items.filter((e) => e.at >= slotStart && e.at < slotEnd);
            return `<div class="cal-week__slot" data-slot="${slotStart.toISOString()}">
              ${slotEvents.map((e) => eventChip(e)).join('')}</div>`;
          }).join('')}`).join('')}
      </div>`;

    bindView(on(host, 'dblclick', '.cal-week__slot',
      (e, slot) => openEventModal({ date: new Date(slot.dataset.slot) })));
  }

  function renderDay(host, date, items) {
    const dayEvents = items
      .filter((e) => dayKey(e.at) === dayKey(date))
      .sort(byDayOrder);

    host.innerHTML = `
      <div class="card">
        <div class="card__head">
          <div class="card__title">${esc(AR_DAYS[weekdayIndex(date)])} ${esc(formatDate(date))}</div>
          <span class="card__sub">${dayEvents.length} عنصر</span>
        </div>
        ${dayEvents.length ? dayEvents.map((e) => `
          <div class="list-row" data-event="${attr(e.id)}">
            <span class="stat__icon${e.work ? ' is-work' : ''}" style="width:38px;height:38px"${toneOf(e)}>
              <i data-lucide="${attr(iconOf(e))}"></i></span>
            <div class="list-row__body">
              <div class="list-row__title">${esc(e.title)}</div>
              <div class="list-row__sub">${esc(placeOf(e) || e.meta || EVENT_TYPES[e.type]?.ar || '')}</div>
            </div>
            ${facesHTML(e, 4)}
            ${hourOf(e) ? `<span class="badge num">${esc(hourOf(e))}</span>` : ''}
          </div>`).join('') : emptyState({ icon: 'calendar-off', title: 'لا مواعيد في هذا اليوم' })}
      </div>`;
  }

  function renderAgenda(host, date, items) {
    const from = startOfMonth(date).getTime();
    const to = new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59).getTime();
    const rows = items
      .filter((e) => e.at.getTime() >= from && e.at.getTime() <= to)
      .sort((a, b) => a.at - b.at);

    const grouped = {};
    rows.forEach((e) => { (grouped[dayKey(e.at)] ||= []).push(e); });
    Object.values(grouped).forEach((group) => group.sort(byDayOrder));

    host.innerHTML = Object.keys(grouped).length ? Object.entries(grouped).map(([key, group]) => `
      <div class="card mb-3">
        <div class="card__head">
          <div class="card__title">
            ${esc(AR_DAYS[weekdayIndex(new Date(key))])} · ${esc(formatDate(new Date(key)))}
          </div>
          <span class="card__sub">${group.length} عنصر</span>
        </div>
        ${group.map((e) => `
          <div class="list-row" data-event="${attr(e.id)}">
            <span class="stat__icon${e.work ? ' is-work' : ''}" style="width:34px;height:34px"${toneOf(e)}>
              <i data-lucide="${attr(iconOf(e))}"></i></span>
            <div class="list-row__body">
              <div class="list-row__title truncate">${esc(e.title)}</div>
              <div class="list-row__sub">${esc(placeOf(e) || e.meta || '')}</div>
            </div>
            ${facesHTML(e, 4)}
            ${hourOf(e) ? `<span class="badge num">${esc(hourOf(e))}</span>` : ''}
          </div>`).join('')}
      </div>`).join('') : emptyState({ icon: 'calendar-off', title: 'لا مواعيد هذا الشهر' });
  }

  /**
   * Only offer drag-to-reschedule when the write would actually succeed —
   * Security Rules let an assignee change a task's status but not its deadline,
   * so a draggable chip they cannot move would just produce an error toast.
   */
  function canReschedule(e) {
    if (e.kind === 'task') return can(session.claims, 'tasks.editAll');
    if (e.kind === 'event') {
      return e.raw?.createdBy === session.uid || can(session.claims, 'tasks.create');
    }
    return false;
  }

  function eventChip(e) {
    const cls = e.work ? 'work' : (EVENT_TYPES[e.type]?.cls || 'meeting');
    const late = e.kind === 'task' && e.type === 'deadline' ? ' is-late' : '';
    const about = [e.title, hourOf(e), placeOf(e)].filter(Boolean).join(' · ');
    return `<div class="cal-event cal-event--${cls}${late}" data-event="${attr(e.id)}"${toneOf(e)}
      draggable="${canReschedule(e)}" title="${attr(about)}">
      <i data-lucide="${attr(iconOf(e))}" class="cal-event__icon"></i>
      <span class="cal-event__title">${esc(e.title)}</span>
      ${facesHTML(e, 2)}</div>`;
  }

  /** Every item on one day, for a day the month cell cannot show in full. */
  function openDayList(key, dayItems) {
    const date = new Date(`${key}T12:00:00`);
    const list = [...dayItems].sort(byDayOrder);
    openModal({
      title: `${AR_DAYS[weekdayIndex(date)]} ${formatDate(date)}`,
      subtitle: `${list.length} عنصر`,
      size: 'sm',
      bodyHTML: `
        <div class="day-list">
          ${list.map((e) => `
            <button type="button" class="day-list__item" data-day-item="${attr(e.id)}"${toneOf(e)}>
              <i data-lucide="${attr(iconOf(e))}" class="day-list__icon"></i>
              <span class="day-list__body">
                <span class="day-list__title">${esc(e.title)}</span>
                <span class="day-list__sub">${esc([
                  e.work ? e.work.ar : (EVENT_TYPES[e.type]?.ar || ''),
                  hourOf(e),
                  placeOf(e) || e.meta
                ].filter(Boolean).join(' · '))}</span>
              </span>
              ${facesHTML(e, 3)}
            </button>`).join('')}
        </div>`,
      footerHTML: '<button class="btn btn--ghost" data-modal-close>إغلاق</button>',
      onMount: (api) => {
        refreshIcons(api.root);
        api.root.querySelectorAll('[data-day-item]').forEach((node) => node.addEventListener('click', () => {
          const item = list.find((i) => i.id === node.dataset.dayItem);
          api.close();
          if (item) openEventDetail(item, people);
        }));
      }
    });
  }

  function bindEventClicks(host, items) {
    bindView(on(host, 'click', '[data-event]', (ev, node) => {
      const item = items.find((i) => i.id === node.dataset.event);
      if (item) openEventDetail(item, people);
    }));
  }

  /** Drag an event chip onto another day to reschedule it. */
  function enableDrop(host, items) {
    let dragId = null;

    $$('[data-event][draggable="true"]', host).forEach((chip) => {
      chip.addEventListener('dragstart', (e) => {
        dragId = chip.dataset.event;
        chip.classList.add('is-dragging');
        e.dataTransfer.effectAllowed = 'move';
      });
      chip.addEventListener('dragend', () => {
        chip.classList.remove('is-dragging');
        dragId = null;
      });
    });

    $$('.cal-cell', host).forEach((cell) => {
      cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.classList.add('is-drop-target'); });
      cell.addEventListener('dragleave', () => cell.classList.remove('is-drop-target'));
      cell.addEventListener('drop', async (e) => {
        e.preventDefault();
        cell.classList.remove('is-drop-target');
        if (!dragId) return;
        const item = items.find((i) => i.id === dragId);
        if (!item) return;

        const target = new Date(cell.dataset.date);
        const original = item.at;
        target.setHours(original.getHours(), original.getMinutes(), 0, 0);

        try {
          if (item.kind === 'task') {
            await updateDoc(ref('tasks', item.sourceId), { dueAt: target, updatedAt: ts() });
          } else {
            const duration = item.end && item.end > item.at ? item.end - item.at : 3_600_000;
            await updateDoc(ref('calendarEvents', item.sourceId), {
              startAt: target, endAt: new Date(target.getTime() + duration), updatedAt: ts()
            });
            if (item.type === 'shoot') await syncShoot(item.sourceId).catch(warnShootTask);
          }
          toastSuccess(`تم النقل إلى ${formatDate(target)}.`);
        } catch (err) {
          reportError(err, 'calendar-drop');
        }
      });
    });
  }

  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}

/** The booking is saved; only the task that goes with it is behind. */
function warnShootTask(err) {
  console.warn('[luma] shoot task not updated', err);
  toastError('حُفظ الموعد في التقويم، لكن تعذّر تحديث مهمة التصوير المرتبطة به.');
}

/* ------------------------------------------------------------ event detail */

function openEventDetail(item, people = {}) {
  const type = EVENT_TYPES[item.type] || EVENT_TYPES.event;
  const raw = item.raw || {};
  const participants = (raw.participants || raw.assignees || []).map((id) => people[id]).filter(Boolean);
  const canEdit = item.kind === 'event' &&
    (raw.createdBy === session.uid || can(session.claims, 'tasks.create'));
  // Deleting is narrower than editing in firestore.rules.
  const canDelete = item.kind === 'event' &&
    (raw.createdBy === session.uid || can(session.claims, 'settings.manage'));
  const shoot = isShoot(item);
  const link = item.task ? `#/tasks/${item.task.id}` : item.link;
  const hour = hourOf(item);
  const about = item.kind === 'event' ? raw.clientName : item.meta;

  openModal({
    title: item.title,
    subtitle: shoot ? EVENT_TYPES.shoot.ar : type.ar,
    size: 'sm',
    bodyHTML: `
      <div class="kv"><span class="kv__k">${shoot ? 'موعد التصوير' : 'التاريخ'}</span>
        <span class="kv__v">${esc(AR_DAYS[weekdayIndex(item.at)])} ${esc(formatDate(item.at))}</span></div>
      ${hour ? `<div class="kv"><span class="kv__k">الوقت</span>
        <span class="kv__v num">${esc(hour)}${
          item.end && item.end > item.at ? ` — ${esc(formatTime(item.end))}` : ''}</span></div>` : ''}
      ${raw.location ? `<div class="kv"><span class="kv__k">${shoot ? 'موقع التصوير' : 'المكان'}</span>
        <span class="kv__v">${placeHTML(raw.location)}</span></div>` : ''}
      ${about ? `<div class="kv"><span class="kv__k">${item.kind === 'leave' ? 'تفاصيل' : 'العميل'}</span>
        <span class="kv__v">${esc(about)}</span></div>` : ''}
      ${item.task ? `<div class="kv"><span class="kv__k">المهمة</span>
        <span class="kv__v">${esc(TASK_STATUSES[item.task.status]?.ar || '')}</span></div>`
        : shoot && item.kind === 'event' && !raw.taskId ? `
        <div class="ev-note"><i data-lucide="calendar-clock"></i>
          <span>تنزل تلقائياً على المهام في يوم التصوير.</span></div>` : ''}
      ${raw.description ? `<div class="list-divider"></div>
        <div class="fs-sm" style="white-space:pre-wrap">${esc(raw.description)}</div>` : ''}
      ${participants.length ? `
        <div class="list-divider"></div>
        <div class="fs-xs text-muted mb-2">${shoot ? 'فريق التصوير' : 'المشاركون'}</div>
        <div class="ev-people">
          ${participants.map((u) => `
            <span class="ev-person">${avatarHTML(u, 'xs')}<span>${esc(u.displayName)}</span></span>`).join('')}
        </div>` : ''}`,
    footerHTML: `
      ${canDelete ? '<button class="btn btn--outline-danger" id="ev-del">حذف</button>' : ''}
      ${canEdit ? '<button class="btn btn--secondary" id="ev-edit">تعديل</button>' : ''}
      ${link ? `<a class="btn btn--primary" href="${attr(link)}" data-modal-close>${
        item.task || item.kind === 'task' ? 'فتح المهمة' : 'فتح'}</a>` : ''}
      <button class="btn btn--ghost" data-modal-close>إغلاق</button>`,
    onMount: (api) => {
      refreshIcons(api.root);
      api.$('#ev-edit')?.addEventListener('click', () => {
        api.close();
        openEventModal({ event: { id: item.sourceId, ...raw } });
      });
      api.$('#ev-del')?.addEventListener('click', async () => {
        const message = shoot && raw.taskId
          ? 'سيتم حذف جلسة التصوير من التقويم، وتُلغى مهمتها إن لم تكن مكتملة.'
          : 'سيتم حذف الحدث من التقويم.';
        if (!(await confirmDialog({ title: 'حذف الحدث', message, danger: true }))) return;
        try {
          await deleteDoc(ref('calendarEvents', item.sourceId));
          if (shoot && raw.taskId) await syncShoot(item.sourceId).catch(warnShootTask);
          toastSuccess('تم حذف الحدث.');
          api.close();
        } catch (err) { reportError(err, 'delete-event'); }
      });
    }
  });
}

/* ------------------------------------------------------------- event modal */

/**
 * @param {object}  options
 * @param {object} [options.event]     an existing event, for editing
 * @param {Date}   [options.date]      the day that was clicked
 * @param {object} [options.defaults]  a proposal to open pre-filled (Luma AI);
 *                                     seeds the same fields without making
 *                                     this an edit of anything.
 */
export async function openEventModal({ event = null, date = new Date(), defaults = {} } = {}) {
  const isEdit = !!event;
  const directory = await getDirectory().catch(() => []);
  const clients = can(session.claims, 'clients.view')
    ? await getMany(query(col('clients'), orderBy('name'), limit(300))).catch(() => [])
    : [];

  // A shoot is what is booked here most, so a blank form starts as one. A
  // draft that names no kind (Luma AI) stays the meeting it always was.
  let type = event?.type || defaults.type || (defaults.title ? 'meeting' : 'shoot');
  if (!BOOKABLE.includes(type)) type = 'event';

  const mayAssign = can(session.claims, 'tasks.create');
  const named = event?.participants || (defaults.participants?.length ? defaults.participants : null);
  // Until someone is picked by hand, the list follows the kind: the
  // photographers for a shoot, whoever is booking for anything else.
  let picked = !!named;
  const usual = () => {
    const crew = type === 'shoot' && mayAssign ? membersOf('photography', directory).map((u) => u.id) : [];
    return crew.length ? crew : [session.uid];
  };
  let selected = new Set(named || usual());

  const clientId = event?.clientId || defaults.clientId || '';
  const offered = clients.filter((c) => (c.status || 'active') === 'active' || c.id === clientId);
  const staff = directory.filter((u) => u.status !== 'disabled' || selected.has(u.id));
  const teams = DEPARTMENT_ORDER
    .map((key) => ({ key, meta: DEPARTMENT_META[key], members: membersOf(key, directory).map((u) => u.id) }))
    .filter((team) => team.members.length);

  const defaultStart = toDateTimeInput(
    event?.startAt || defaults.startAt || new Date(new Date(date).setHours(10, 0, 0, 0))
  );
  const defaultEnd = toDateTimeInput(
    event?.endAt || defaults.endAt || new Date(new Date(date).setHours(11, 0, 0, 0))
  );
  const visibility = event?.visibility || defaults.visibility || 'team';

  openModal({
    title: isEdit ? 'تعديل الحدث' : 'حدث جديد',
    size: 'lg',
    bodyHTML: `
      <div class="field">
        <div class="nt-types ev-types" role="radiogroup" aria-label="نوع الحدث">
          ${BOOKABLE.map((key) => {
            const t = EVENT_TYPES[key];
            return `
              <button type="button" class="nt-type" role="radio" data-type="${attr(key)}" style="--type:${t.color}">
                <span class="nt-type__icon"><i data-lucide="${attr(t.icon)}"></i></span>
                <span class="nt-type__name">${esc(t.ar)}</span>
              </button>`;
          }).join('')}
        </div>
        <div class="ev-note" id="ev-shoot-note" hidden>
          <i data-lucide="calendar-clock"></i>
          <span>${mayAssign
            ? 'تنزل تلقائياً على مهام فريق التصوير في يوم الموعد، ويصلهم إشعار.'
            : 'تنزل تلقائياً على مهامك في يوم الموعد.'}</span>
        </div>
      </div>

      <div class="field">
        <label class="field__label" for="ev-title">العنوان <span class="req" id="ev-title-req">*</span></label>
        <input class="input" id="ev-title" maxlength="200" value="${attr(event?.title || defaults.title || '')}">
      </div>

      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="ev-start"><span id="ev-start-label"></span> <span class="req">*</span></label>
          <input class="input" id="ev-start" type="datetime-local" value="${attr(defaultStart)}">
        </div>
        <div class="field">
          <label class="field__label" for="ev-end" id="ev-end-label"></label>
          <input class="input" id="ev-end" type="datetime-local" value="${attr(defaultEnd)}">
        </div>
        <div class="field">
          <label class="field__label" for="ev-location" id="ev-location-label"></label>
          <input class="input" id="ev-location" maxlength="200" value="${attr(event?.location || defaults.location || '')}">
        </div>
        ${clients.length ? `
        <div class="field">
          <label class="field__label" for="ev-client">العميل</label>
          <select class="select" id="ev-client">
            <option value="">— بدون —</option>
            ${offered.map((c) => `<option value="${attr(c.id)}" ${
              clientId === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </div>` : ''}
      </div>

      <div class="field">
        <label class="field__label" id="ev-people-label"></label>
        ${teams.length ? `
        <div class="ev-teams">
          ${teams.map((team) => `
            <button type="button" class="cal-dept" data-team="${attr(team.key)}" style="--dept:${team.meta.color}">
              <i data-lucide="${attr(team.meta.icon)}"></i><span>${esc(team.meta.ar)}</span>
            </button>`).join('')}
        </div>` : ''}
        <div class="chip-select" id="ev-participants">
          ${staff.map((u) => `
            <button type="button" class="chip-toggle ev-pick" data-uid="${attr(u.id)}">
              ${avatarHTML(u, 'xs')}<span>${esc(u.displayName)}</span></button>`).join('')}
        </div>
      </div>

      <div class="field">
        <label class="field__label" for="ev-visibility">الظهور</label>
        <select class="select" id="ev-visibility">
          <option value="team" ${visibility === 'team' ? 'selected' : ''}>الفريق بالكامل</option>
          <option value="participants" ${visibility === 'participants' ? 'selected' : ''}>المشاركون فقط</option>
        </select>
      </div>

      <div class="field">
        <label class="field__label" for="ev-desc">الوصف</label>
        <textarea class="textarea" id="ev-desc" maxlength="2000">${esc(event?.description || defaults.description || '')}</textarea>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="ev-save"><i data-lucide="check"></i> حفظ</button>`,
    onMount: (api) => {
      const root = api.root;
      const clientSelect = api.$('#ev-client');
      const client = () => clients.find((c) => c.id === clientSelect?.value) || null;
      /** A shoot that nobody names is named after its client. */
      const shootTitle = () => [WORK_TYPES.shoot.long, client()?.name].filter(Boolean).join(' — ');

      const paintPeople = () => {
        $$('[data-uid]', root).forEach((chip) => {
          chip.classList.toggle('is-on', selected.has(chip.dataset.uid));
          chip.setAttribute('aria-pressed', String(selected.has(chip.dataset.uid)));
        });
        $$('[data-team]', root).forEach((chip) => {
          const { members } = teams.find((team) => team.key === chip.dataset.team);
          const all = members.every((id) => selected.has(id));
          chip.classList.toggle('is-on', all);
          chip.setAttribute('aria-pressed', String(all));
        });
      };

      const paintType = () => {
        const shoot = type === 'shoot';
        $$('[data-type]', root).forEach((b) => {
          b.classList.toggle('is-on', b.dataset.type === type);
          b.setAttribute('aria-checked', String(b.dataset.type === type));
        });
        api.$('#ev-shoot-note').hidden = !shoot;
        api.$('#ev-title-req').hidden = shoot;
        api.$('#ev-title').placeholder = shoot ? shootTitle() : 'مثال: اجتماع مراجعة حملة العميل';
        api.$('#ev-start-label').textContent = shoot ? 'موعد التصوير' : 'البداية';
        api.$('#ev-end-label').textContent = shoot ? 'نهاية التصوير' : 'النهاية';
        api.$('#ev-location-label').textContent = shoot ? 'موقع التصوير' : 'المكان / الرابط';
        api.$('#ev-location').placeholder = shoot ? 'اسم المكان أو رابط خرائط جوجل' : '';
        api.$('#ev-people-label').textContent = shoot ? 'فريق التصوير' : 'المشاركون';
      };

      paintType();
      paintPeople();
      refreshIcons(root);

      $$('[data-type]', root).forEach((b) => b.addEventListener('click', () => {
        type = b.dataset.type;
        if (!picked) { selected = new Set(usual()); paintPeople(); }
        paintType();
      }));
      clientSelect?.addEventListener('change', paintType);

      $$('[data-uid]', root).forEach((chip) => chip.addEventListener('click', () => {
        const uid = chip.dataset.uid;
        if (selected.has(uid)) selected.delete(uid); else selected.add(uid);
        picked = true;
        paintPeople();
      }));
      // A department's button takes in its whole team, or lets it go.
      $$('[data-team]', root).forEach((chip) => chip.addEventListener('click', () => {
        const { members } = teams.find((team) => team.key === chip.dataset.team);
        const all = members.every((id) => selected.has(id));
        members.forEach((id) => (all ? selected.delete(id) : selected.add(id)));
        picked = true;
        paintPeople();
      }));

      // Moving the start carries the end with it, so picking another day does
      // not leave the end behind on the old one.
      const startInput = api.$('#ev-start');
      const endInput = api.$('#ev-end');
      let startWas = new Date(startInput.value).getTime();
      startInput.addEventListener('change', () => {
        const start = new Date(startInput.value).getTime();
        const end = new Date(endInput.value).getTime();
        if (!isNaN(start) && !isNaN(startWas) && !isNaN(end)) {
          endInput.value = toDateTimeInput(new Date(end + start - startWas));
        }
        if (!isNaN(start)) startWas = start;
      });

      api.$('#ev-save').addEventListener('click', async () => {
        const shoot = type === 'shoot';
        const title = sanitizeText(api.$('#ev-title').value, 200)
          || (shoot ? sanitizeText(shootTitle(), 200) : '');
        const startValue = startInput.value;
        if (!title) return toastError('عنوان الحدث مطلوب.');
        if (!startValue) return toastError(shoot ? 'موعد التصوير مطلوب.' : 'تاريخ البداية مطلوب.');
        if (shoot && !selected.size) return toastError('اختر شخصاً واحداً على الأقل من فريق التصوير.');

        const endValue = endInput.value;
        const startAt = new Date(startValue);
        const endAt = endValue ? new Date(endValue) : new Date(startAt.getTime() + 3_600_000);
        if (endAt < startAt) return toastError('تاريخ النهاية يجب أن يكون بعد البداية.');

        const payload = {
          title,
          type,
          visibility: api.$('#ev-visibility').value,
          startAt,
          endAt,
          location: sanitizeText(api.$('#ev-location').value, 200),
          // Someone who cannot see the client list keeps whatever was set.
          clientId: clientSelect ? (clientSelect.value || null) : (event?.clientId || null),
          clientName: clientSelect
            ? (client() ? sanitizeText(client().name, 140) : null)
            : (event?.clientName || null),
          participants: [...selected],
          description: sanitizeMultiline(api.$('#ev-desc').value, 2000),
          updatedAt: ts()
        };

        const button = api.$('#ev-save');
        setBusy(button, true);
        try {
          let id = event?.id;
          if (isEdit) await updateDoc(ref('calendarEvents', id), payload);
          else id = (await addDoc(col('calendarEvents'), { ...payload, createdBy: session.uid, createdAt: ts() })).id;

          // Its task follows: made now if the day is here, or brought into line.
          let task = null;
          if (shoot || event?.type === 'shoot') task = await syncShoot(id).catch(warnShootTask);

          toastSuccess(
            task?.outcome === 'released' ? 'حُفظت جلسة التصوير ونزلت على المهام.'
              : task?.outcome === 'updated' ? 'تم تحديث جلسة التصوير ومهمتها.'
                : shoot && dayKey(startAt) > dayKey() ? `حُفظت جلسة التصوير، وتنزل على المهام يوم ${formatDate(startAt)}.`
                  : isEdit ? 'تم تحديث الحدث.' : 'تمت إضافة الحدث.');
          api.close();
        } catch (err) {
          reportError(err, 'save-event');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}
