/**
 * Task domain model — statuses, priorities, queries and derived statistics.
 * Shared by tasks.js, dashboard.js, reports.js, calendar.js and the profiles,
 * so the same definition of "overdue" or "completed" is used everywhere.
 */

import {
  col, query, where, orderBy, limit as qLimit, getMany, onSnapshot
} from './api.js';
import { toMillis, dayKey, startOfWeek, startOfMonth, startOfYear, isToday } from './format.js';

export const TASK_STATUSES = {
  new:        { ar: 'جديدة',        color: 'var(--gray)',    badge: '',        icon: 'circle-dashed' },
  assigned:   { ar: 'مُسندة',       color: 'var(--info)',    badge: 'info',    icon: 'user-check' },
  inprogress: { ar: 'قيد التنفيذ',  color: 'var(--yellow)',  badge: 'brand',   icon: 'loader' },
  waiting:    { ar: 'بانتظار',      color: 'var(--purple)',  badge: 'purple',  icon: 'pause-circle' },
  review:     { ar: 'قيد المراجعة', color: 'var(--accent-6)', badge: 'warning', icon: 'eye' },
  completed:  { ar: 'مكتملة',       color: 'var(--success)', badge: 'success', icon: 'check-circle-2' },
  cancelled:  { ar: 'ملغاة',        color: 'var(--gray)',    badge: '',        icon: 'x-circle' }
};

/**
 * Board column order (overdue is derived, not stored).
 * Completed leads the board so finished work is the first thing on screen.
 */
export const BOARD_COLUMNS = ['completed', 'new', 'assigned', 'inprogress', 'waiting', 'review'];

export const PRIORITIES = {
  urgent: { ar: 'عاجلة',  color: 'var(--danger)',  badge: 'danger',  weight: 4 },
  high:   { ar: 'مرتفعة', color: 'var(--warning)', badge: 'warning', weight: 3 },
  medium: { ar: 'متوسطة', color: 'var(--info)',    badge: 'info',    weight: 2 },
  low:    { ar: 'منخفضة', color: 'var(--gray)',    badge: '',        weight: 1 }
};

export const OPEN_STATUSES = ['new', 'assigned', 'inprogress', 'waiting', 'review'];

/**
 * What kind of work a task is. The type decides three things: the department
 * it goes to, the colour it is drawn in everywhere, and what is counted when
 * it is finished (a publish records how many posts, images and videos went
 * out; a shoot counts as one session against the client's package).
 *
 * `design` and `video` keep their old keys so tasks written before the types
 * were renamed still read as a post and an edit.
 */
export const WORK_TYPES = {
  design:  { ar: 'بوست',   long: 'تصميم بوست',   icon: 'image',        color: '#EF4444', dept: 'design' },
  video:   { ar: 'مونتاج', long: 'مونتاج فيديو', icon: 'clapperboard', color: '#8B5CF6', dept: 'editing' },
  shoot:   { ar: 'تصوير',  long: 'جلسة تصوير',   icon: 'camera',       color: '#EAB308', dept: 'photography' },
  publish: { ar: 'نشر',    long: 'نشر محتوى',    icon: 'send',         color: '#22C55E', dept: 'accounts' },
  // Work on a client's website or online store: products put up, or the site
  // itself developed. It sits in the programming department, but goes to the
  // people who hold the WordPress title rather than to every programmer.
  web:     { ar: 'موقع',   long: 'نشر على الموقع', icon: 'globe',      color: '#F97316', dept: 'it',
             role: 'wordpress', team: 'مطوّر ورد بريس', teamShort: 'ورد بريس' },
  it:      { ar: 'تقني',   long: 'مهمة تقنية',   icon: 'cpu',          color: '#3B82F6', dept: 'it' },
  other:   { ar: 'أخرى',   long: 'مهمة أخرى',    icon: 'briefcase',    color: '#94A3B8', dept: null }
};

/** The types offered when adding a task, in the order they are shown. */
export const TASK_TYPE_ORDER = ['design', 'video', 'shoot', 'publish', 'web', 'it'];

/**
 * Types whose finishing asks what went out, because that is what the client's
 * package is counted in: a publish (posts, images, videos) and website work
 * (products put up, development done).
 */
export const RECORDED_TYPES = ['publish', 'web'];

/** Does finishing this task ask for its numbers first? */
export function recordsOutput(task = {}) {
  return RECORDED_TYPES.includes(task.workType);
}

/** A task's type, falling back to "other" for anything unknown or unset. */
export function typeOf(task = {}) {
  return WORK_TYPES[task.workType] || WORK_TYPES.other;
}

/** The department a task belongs to: its own, or the one its type implies. */
export function departmentOfTask(task = {}) {
  return task.department || WORK_TYPES[task.workType]?.dept || null;
}

/**
 * Work that is ready to go out once it is finished: a design or a video edit.
 * Finishing it opens a publish task for the accounts department (see
 * functions/publishing/handoff.js, which reads a task the same way). A task
 * with no kind of its own goes by its department; a personal one stays
 * personal.
 */
export function publishesAfter(task = {}) {
  if (task.isPersonal) return false;
  if (['design', 'video'].includes(task.workType)) return true;
  return (!task.workType || task.workType === 'other') && ['design', 'editing'].includes(task.department);
}

/** Where a publish can go out. Stored as keys on the task. */
export const PLATFORMS = {
  instagram: { ar: 'إنستغرام', icon: 'instagram' },
  facebook:  { ar: 'فيسبوك',   icon: 'facebook' },
  tiktok:    { ar: 'تيك توك',  icon: 'music-2' },
  snapchat:  { ar: 'سناب شات', icon: 'ghost' },
  linkedin:  { ar: 'لينكدإن',  icon: 'linkedin' },
  x:         { ar: 'X',        icon: 'twitter' },
  youtube:   { ar: 'يوتيوب',   icon: 'youtube' }
};

/**
 * What a finished task contributes to its client's package — the numbers the
 * package page, the client report and the publishing schedule all add up.
 *
 *   posts / images / videos  went out in a publish (counted from what was
 *                            entered when it was finished)
 *   shoots                   a finished shoot is one session
 *   designs / edits          finished production work, before publishing
 *   products / webDev        website work: products put up on the client's
 *                            site or store, and development jobs done on it
 */
export const EMPTY_OUTPUT = Object.freeze({
  posts: 0, images: 0, videos: 0, shoots: 0, designs: 0, edits: 0, products: 0, webDev: 0
});

export function outputOf(task = {}) {
  const out = { ...EMPTY_OUTPUT };
  if (task.status !== 'completed') return out;
  const n = (value) => Math.max(0, Number(value) || 0);
  if (task.workType === 'publish') {
    out.posts = n(task.published?.posts);
    out.images = n(task.published?.images);
    out.videos = n(task.published?.videos);
  } else if (task.workType === 'web') {
    out.products = n(task.published?.products);
    out.webDev = n(task.published?.webDev);
    // Finished with nothing recorded (before the question was asked, or by a
    // path that skipped it): it still happened, so it counts as one job.
    if (!out.products && !out.webDev) out.webDev = 1;
  } else if (task.workType === 'shoot') {
    out.shoots = n(task.shootCount) || 1;
  } else if (task.workType === 'design') {
    out.designs = n(task.imageCount) || 1;
  } else if (task.workType === 'video') {
    out.edits = n(task.videoCount) || 1;
  }
  return out;
}

/** outputOf, summed over many tasks. */
export function sumOutput(tasks = []) {
  const total = { ...EMPTY_OUTPUT };
  for (const task of tasks) {
    const out = outputOf(task);
    for (const key of Object.keys(total)) total[key] += out[key];
  }
  return total;
}

/** "YYYY-MM" for a date, in the office's timezone (via dayKey). */
export function monthKeyOf(value) {
  const ms = toMillis(value);
  return ms ? dayKey(ms).slice(0, 7) : null;
}

/**
 * The month a task's work belongs to: when it was finished if it was, else
 * when it is due. A post published on the 2nd for last month's plan still
 * counts on the day it went out — that is when the client saw it.
 */
export function taskMonth(task = {}) {
  return monthKeyOf(task.completedAt) || monthKeyOf(task.dueAt) || monthKeyOf(task.createdAt);
}

/**
 * Package quotas read out of a contract's service lines.
 *
 * Contracts and quotations are written as prose ("12 تصميم سوشيال ميديا",
 * "4 فيديو ريلز", "جلسة تصوير شهرية"), so the numbers are found in the words.
 * This is a starting point for the form, never the final word: the person
 * setting up the package sees it and corrects it.
 */
export function parsePackageQuota(services = []) {
  const quota = { posts: 0, videos: 0, shoots: 0, products: 0, webDev: 0 };
  const lines = (Array.isArray(services) ? services : String(services || '').split(/[\n،,]/))
    .map((line) => String(line || '').trim())
    .filter(Boolean);
  const digits = (text) => text.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
  for (const raw of lines) {
    const line = digits(raw);
    const count = Number(line.match(/\d+/)?.[0]) || 0;
    // Website lines first: "رفع 50 منتج على المتجر" is products, not a post,
    // and "تطوير الموقع" is development, whatever else the line mentions.
    if (/منتج|متجر|product/i.test(line)) quota.products += count || 0;
    else if (/موقع|ووردبريس|ورد بريس|wordpress|website/i.test(line)) quota.webDev += count || 1;
    else if (/تصوير|جلس[ةه]/.test(line)) quota.shoots += count || 1;
    else if (/فيديو|ريلز|reels?|موشن|مونتاج/i.test(line)) quota.videos += count || 1;
    else if (/تصميم|بوست|منشور|post|ستوري|story/i.test(line)) quota.posts += count || 0;
  }
  return quota;
}

export function statusLabel(status) { return TASK_STATUSES[status]?.ar || status; }
export function priorityLabel(priority) { return PRIORITIES[priority]?.ar || priority; }

/** Overdue = has a deadline in the past and is neither completed nor cancelled. */
export function isOverdue(task) {
  if (!task?.dueAt) return false;
  if (task.status === 'completed' || task.status === 'cancelled') return false;
  return toMillis(task.dueAt) < Date.now();
}

export function isDueToday(task) {
  return !!task?.dueAt && isToday(task.dueAt) &&
    task.status !== 'completed' && task.status !== 'cancelled';
}

export function isOpen(task) {
  return OPEN_STATUSES.includes(task?.status);
}

/** Effective status used for display — folds "overdue" into the status chip. */
export function effectiveStatus(task) {
  return isOverdue(task) ? 'overdue' : task.status;
}

/**
 * Who actually worked on a task — distinct from who it was handed to
 * (`assignees`) and who opened it (`createdBy`).
 *
 * Creating a task is not working on it: a manager who writes up a job and
 * hands it off has contributed nothing to the work itself, and listing them
 * as a worker misreports who did it. The creator therefore only counts once
 * they are also assigned to the task.
 *
 * Applied on read as well as on write, so tasks recorded before this rule
 * existed report correctly too.
 */
export function workersOf(task = {}) {
  const assignees = task.assignees || [];
  return (task.contributors || [])
    .filter((id) => id !== task.createdBy || assignees.includes(id));
}

export function progressOf(task) {
  if (task.status === 'completed') return 100;
  if (typeof task.progress === 'number') return Math.max(0, Math.min(100, task.progress));
  const list = task.checklist || [];
  if (list.length) return Math.round((list.filter((i) => i.done).length / list.length) * 100);
  return { new: 0, assigned: 10, inprogress: 45, waiting: 45, review: 80 }[task.status] || 0;
}

/**
 * The dated fields a brand-new task needs, given the status it is born with.
 *
 * Work is often logged after it is done, so a task can be created already
 * finished or already under way. Assuming every new task starts fresh was
 * wrong in three places at once: the completion carried no date, so it counted
 * in none of the employee's totals; the card drew 0% under a "completed"
 * badge; and no start time was recorded for work that had clearly begun.
 *
 * `now` is passed in rather than taken here because the caller supplies a
 * Firestore server timestamp, and the client's clock is not trusted for dates
 * anyone is measured by.
 *
 * @param {string} status         the status chosen on the form
 * @param {{now: *, startedAt?: *}} options
 */
export function birthFields(status, { now, startedAt = null }) {
  const done = status === 'completed';
  const active = status === 'inprogress';

  return {
    lastStatusAt: now,
    completedAt: done ? now : null,
    // An explicit start date on the form always wins over an inferred one.
    startedAt: startedAt || (done || active ? now : null),
    progress: done ? 100 : 0
  };
}

/* ----------------------------------------------------------------- queries */

/** Tasks assigned to one employee. */
/**
 * Ordered by creation, not by due date.
 *
 * Firestore drops any document that lacks the field being ordered on, so
 * `orderBy('dueAt')` quietly hid every task without a deadline — which is most
 * personal ones. They existed, they were assigned, they showed up under "all
 * tasks", and they were missing from the one screen meant to list them.
 *
 * `createdAt` is written on every task, so nothing can fall out of the result
 * for want of a field, and this matches allTasksQuery so the two screens page
 * through the same order. Display order is a separate concern — sortTasks
 * handles it, and already puts undated tasks last instead of dropping them.
 */
export function myTasksQuery(uid, max = 200) {
  return query(col('tasks'), where('assignees', 'array-contains', uid),
    orderBy('createdAt', 'desc'), qLimit(max));
}

/** Every task in the company (needs dashboard.viewCompany / tasks.editAll). */
export function allTasksQuery(max = 400) {
  return query(col('tasks'), orderBy('createdAt', 'desc'), qLimit(max));
}

export function clientTasksQuery(clientId, max = 200) {
  return query(col('tasks'), where('clientId', '==', clientId),
    orderBy('createdAt', 'desc'), qLimit(max));
}

export async function fetchMyTasks(uid) {
  return getMany(myTasksQuery(uid));
}

export async function fetchAllTasks() {
  return getMany(allTasksQuery());
}

export function watchTasks(q, onData, onError) {
  return onSnapshot(q,
    (snap) => onData(snap.docs.map((d) => ({ id: d.id, ...d.data() }))),
    (err) => { console.warn('[luma] tasks listener', err.code); onError?.(err); });
}

/* -------------------------------------------------------------- statistics */

/**
 * Compute the numbers every dashboard, profile and report needs from a plain
 * array of task documents — one pass, no extra reads.
 */
export function summarize(tasks = [], { uid = null } = {}) {
  const today = dayKey();
  const weekStart = startOfWeek().getTime();
  const monthStart = startOfMonth().getTime();
  const yearStart = startOfYear().getTime();

  const stats = {
    total: tasks.length,
    completed: 0, completedToday: 0, completedWeek: 0, completedMonth: 0, completedYear: 0,
    open: 0, overdue: 0, dueToday: 0, inProgress: 0, review: 0, cancelled: 0,
    byStatus: {}, byPriority: {}, byClient: {}, byAssignee: {},
    totalTimeMs: 0, completionTimes: []
  };

  for (const status of Object.keys(TASK_STATUSES)) stats.byStatus[status] = 0;
  for (const priority of Object.keys(PRIORITIES)) stats.byPriority[priority] = 0;

  for (const task of tasks) {
    if (uid && !(task.assignees || []).includes(uid)) continue;

    stats.byStatus[task.status] = (stats.byStatus[task.status] || 0) + 1;
    stats.byPriority[task.priority] = (stats.byPriority[task.priority] || 0) + 1;
    stats.totalTimeMs += task.timeSpentMs || 0;

    if (task.clientId) {
      stats.byClient[task.clientId] ??= { name: task.clientName || '—', total: 0, completed: 0 };
      stats.byClient[task.clientId].total++;
    }
    for (const assignee of task.assignees || []) {
      stats.byAssignee[assignee] ??= { total: 0, completed: 0, overdue: 0, open: 0 };
      stats.byAssignee[assignee].total++;
    }

    if (task.status === 'completed') {
      stats.completed++;
      const done = toMillis(task.completedAt);
      if (done) {
        if (dayKey(done) === today) stats.completedToday++;
        if (done >= weekStart) stats.completedWeek++;
        if (done >= monthStart) stats.completedMonth++;
        if (done >= yearStart) stats.completedYear++;
        const started = toMillis(task.startedAt) || toMillis(task.createdAt);
        if (started && done > started) stats.completionTimes.push(done - started);
      }
      if (task.clientId) stats.byClient[task.clientId].completed++;
      for (const assignee of task.assignees || []) stats.byAssignee[assignee].completed++;
    } else if (task.status === 'cancelled') {
      stats.cancelled++;
    } else {
      stats.open++;
      for (const assignee of task.assignees || []) stats.byAssignee[assignee].open++;
      if (task.status === 'inprogress') stats.inProgress++;
      if (task.status === 'review') stats.review++;
      if (isOverdue(task)) {
        stats.overdue++;
        for (const assignee of task.assignees || []) stats.byAssignee[assignee].overdue++;
      }
      if (isDueToday(task)) stats.dueToday++;
    }
  }

  const closable = stats.completed + stats.open;
  stats.completionRate = closable ? Math.round((stats.completed / closable) * 100) : 0;
  stats.avgCompletionMs = stats.completionTimes.length
    ? Math.round(stats.completionTimes.reduce((a, b) => a + b, 0) / stats.completionTimes.length)
    : 0;

  return stats;
}

/** Completed-per-day series for the productivity chart. */
export function dailySeries(tasks, days = 7) {
  const buckets = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    buckets.push({ key: dayKey(date), date, completed: 0, created: 0 });
  }
  const index = Object.fromEntries(buckets.map((b) => [b.key, b]));

  for (const task of tasks) {
    const created = toMillis(task.createdAt);
    if (created && index[dayKey(created)]) index[dayKey(created)].created++;
    if (task.status === 'completed') {
      const done = toMillis(task.completedAt);
      if (done && index[dayKey(done)]) index[dayKey(done)].completed++;
    }
  }
  return buckets;
}

/** Monthly series across the current year. */
export function monthlySeries(tasks) {
  const months = Array.from({ length: 12 }, () => ({ completed: 0, created: 0 }));
  const year = new Date().getFullYear();
  for (const task of tasks) {
    const created = new Date(toMillis(task.createdAt));
    if (created.getFullYear() === year) months[created.getMonth()].created++;
    if (task.status === 'completed') {
      const done = new Date(toMillis(task.completedAt));
      if (done.getFullYear() === year) months[done.getMonth()].completed++;
    }
  }
  return months;
}

/** Sort helper: urgent + soonest deadline first, completed last. */
export function sortTasks(tasks, mode = 'smart') {
  const copy = [...tasks];
  if (mode === 'due') return copy.sort((a, b) => (toMillis(a.dueAt) || 8e15) - (toMillis(b.dueAt) || 8e15));
  if (mode === 'created') return copy.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  if (mode === 'priority') {
    return copy.sort((a, b) => (PRIORITIES[b.priority]?.weight || 0) - (PRIORITIES[a.priority]?.weight || 0));
  }
  return copy.sort((a, b) => {
    const aDone = a.status === 'completed' || a.status === 'cancelled';
    const bDone = b.status === 'completed' || b.status === 'cancelled';
    if (aDone !== bDone) return aDone ? 1 : -1;
    const aOver = isOverdue(a), bOver = isOverdue(b);
    if (aOver !== bOver) return aOver ? -1 : 1;
    const weight = (PRIORITIES[b.priority]?.weight || 0) - (PRIORITIES[a.priority]?.weight || 0);
    if (weight) return weight;
    return (toMillis(a.dueAt) || 8e15) - (toMillis(b.dueAt) || 8e15);
  });
}

/** Apply the filter bar. */
export function filterTasks(tasks, filters = {}) {
  return tasks.filter((task) => {
    if (filters.status && filters.status !== 'all') {
      if (filters.status === 'overdue') { if (!isOverdue(task)) return false; }
      else if (filters.status === 'open') { if (!isOpen(task)) return false; }
      else if (task.status !== filters.status) return false;
    }
    if (filters.priority && filters.priority !== 'all' && task.priority !== filters.priority) return false;
    if (filters.assignee && filters.assignee !== 'all' && !(task.assignees || []).includes(filters.assignee)) return false;
    if (filters.client && filters.client !== 'all' && task.clientId !== filters.client) return false;
    if (filters.department && filters.department !== 'all' && departmentOfTask(task) !== filters.department) return false;
    if (filters.type && filters.type !== 'all' && (task.workType || 'other') !== filters.type) return false;
    if (filters.creator && filters.creator !== 'all' && task.createdBy !== filters.creator) return false;
    if (filters.project && filters.project !== 'all' && task.project !== filters.project) return false;
    if (filters.role && filters.role !== 'all' && !(task.roleTags || []).includes(filters.role)) return false;
    if (filters.from && toMillis(task.dueAt) && toMillis(task.dueAt) < new Date(filters.from).getTime()) return false;
    if (filters.to && toMillis(task.dueAt) && toMillis(task.dueAt) > new Date(filters.to).getTime() + 86_399_000) return false;
    if (filters.search) {
      const needle = filters.search.toLowerCase();
      const haystack = `${task.title} ${task.description || ''} ${task.clientName || ''} ${task.project || ''}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
}
