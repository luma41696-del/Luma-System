/**
 * Photo shoots: from the calendar to the task board.
 *
 * A shoot is booked on the calendar days or weeks ahead. It is work only on
 * the day itself, so that is when it becomes a task: the crew named on the
 * booking find it in their list that morning, with its hour and its place.
 *
 * Nothing here can happen twice. A shoot's task always has the same id —
 * `shoot_<event id>` — and it is written in the same transaction that stamps
 * the booking with it, so the nightly job, a phone and two open tabs may all
 * ask at once and one task comes out.
 *
 * Plain functions, no HTTP: `index.js` is the callable, `api/system.js` the
 * nightly job.
 */

const { db, FieldValue, TIMEZONE } = require('../lib/admin');
const { notify } = require('../notifications/deliver');

const DAY = 24 * 60 * 60 * 1000;

/**
 * How far back a missed shoot is still brought in. The job runs every night
 * and every first visit of the day, so this only matters after a long
 * weekend with nobody signed in.
 */
const LOOK_BACK = 7 * DAY;

/** Statuses a task may still be changed or cancelled in. */
const FINISHED = ['completed', 'cancelled'];

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
});
const hourFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hour12: false
});

const toDate = (value) => value?.toDate?.() || (value instanceof Date ? value : null);

/** The last minute of a moment's day in Amman (UTC+3 all year since 2022). */
const endOfDay = (date) => new Date(`${dayFormat.format(date)}T23:59:00+03:00`);

const taskRef = (eventId) => db.collection('tasks').doc(`shoot_${eventId}`);
const text = (value, max) => String(value || '').trim().slice(0, max);

/** What a booking says about its task. Rewritten whenever the booking changes. */
function fieldsOf(event) {
  const start = toDate(event.startAt);
  const end = toDate(event.endAt);
  const title = text(event.title, 200) || 'جلسة تصوير';
  return {
    title,
    titleLower: title.toLowerCase(),
    clientId: event.clientId || null,
    clientName: text(event.clientName, 140) || null,
    location: text(event.location, 200),
    shootAt: start,
    shootEndAt: end && end > start ? end : null,
    // Late from the morning after, like every task that is due on a day.
    dueAt: endOfDay(end && end > start ? end : start)
  };
}

/**
 * Who the task goes to.
 *
 * The crew on the booking, if whoever booked it may hand work to people.
 * Someone who may not can still book a shoot, and then it is a task of their
 * own: exactly what firestore.rules lets them create by hand.
 */
async function crewOf(tx, event) {
  const wanted = [...new Set([event.createdBy, ...(event.participants || [])])]
    .filter((id) => typeof id === 'string' && id && !id.includes('/'))
    .slice(0, 40);
  if (!wanted.length) return { assignees: [], personal: false };

  const people = await tx.getAll(...wanted.map((id) => db.collection('users').doc(id)));
  const active = new Map(people
    .filter((snap) => snap.exists && snap.data().status !== 'disabled')
    .map((snap) => [snap.id, snap.data()]));

  const author = active.get(event.createdBy);
  const mayAssign = author?.accountRole === 'admin' || (author?.perms || []).includes('tc');
  if (!mayAssign) {
    return { assignees: author ? [event.createdBy] : [], personal: true };
  }
  const crew = (event.participants || []).filter((id) => active.has(id));
  return { assignees: crew.length ? [...new Set(crew)] : [event.createdBy], personal: false };
}

/** Is this booking's day here (and not long gone)? */
function isDue(event, now) {
  const start = toDate(event.startAt);
  return !!start && start <= endOfDay(now) && start.getTime() >= now.getTime() - LOOK_BACK;
}

/**
 * Turn one booking into its task, if its day has come.
 *
 * @param {string} eventId
 * @param {{now?: Date, quietFor?: string}} [options]  `quietFor` is whoever is
 *   saving the booking right now; they need no notification about it.
 * @returns {Promise<string|null>} the task's id, or null when nothing was made
 */
async function releaseShoot(eventId, { now = new Date(), quietFor = null } = {}) {
  const eventRef = db.collection('calendarEvents').doc(eventId);
  const target = taskRef(eventId);

  const made = await db.runTransaction(async (tx) => {
    const [eventSnap, taskSnap] = await tx.getAll(eventRef, target);
    if (!eventSnap.exists) return null;
    const event = eventSnap.data();
    if (event.type !== 'shoot' || event.taskId || !isDue(event, now)) return null;

    // Already there: a run that made it was cut off before anyone heard.
    if (taskSnap.exists) {
      tx.update(eventRef, { taskId: target.id });
      return null;
    }

    const { assignees, personal } = await crewOf(tx, event);
    if (!assignees.length) return null;

    const stamp = FieldValue.serverTimestamp();
    const fields = fieldsOf(event);
    // The same shape createTask() in js/tasks.js writes.
    tx.create(target, {
      ...fields,
      description: text(event.description, 4000),
      project: '',
      eventId,
      workType: 'shoot',
      department: 'photography',
      responsibleId: assignees.length === 1 ? assignees[0] : null,
      assignees,
      isPersonal: personal,
      status: personal ? 'new' : 'assigned',
      priority: 'medium',
      progress: 0,
      checklist: [],
      roleTags: [],
      platforms: [],
      imageCount: null,
      videoCount: null,
      videoDuration: null,
      startedAt: null,
      completedAt: null,
      lastStatusAt: stamp,
      timeSpentMs: 0,
      commentCount: 0,
      attachments: [],
      watchers: [event.createdBy],
      deleted: false,
      createdBy: event.createdBy,
      createdAt: stamp,
      updatedAt: stamp,
      // Announced below, by this function, so nothing else announces it.
      notifiedAt: stamp
    });
    tx.create(target.collection('activity').doc(), {
      actorId: event.createdBy,
      type: 'create',
      text: 'نزلت تلقائياً من التقويم في يوم التصوير',
      at: stamp
    });
    tx.update(eventRef, { taskId: target.id, releasedAt: stamp });
    return { assignees, fields };
  });

  if (!made) return null;

  await notify(made.assignees.filter((id) => id !== quietFor), {
    kind: 'task_assigned',
    prefKey: 'taskAssigned',
    title: `تصوير اليوم: ${made.fields.title}`,
    body: [`الساعة ${hourFormat.format(made.fields.shootAt)}`, made.fields.location]
      .filter(Boolean).join(' · '),
    link: `#/tasks/${target.id}`,
    icon: 'camera'
  });
  return target.id;
}

/** Bring in every shoot whose day has come. */
async function releaseDueShoots({ now = new Date() } = {}) {
  const snap = await db.collection('calendarEvents')
    .where('startAt', '>=', new Date(now.getTime() - LOOK_BACK))
    .where('startAt', '<=', endOfDay(now))
    .get();

  let released = 0;
  for (const doc of snap.docs) {
    const event = doc.data();
    if (event.type !== 'shoot' || event.taskId) continue;
    // One booking that cannot be brought in must not hold up the rest.
    try {
      if (await releaseShoot(doc.id, { now })) released += 1;
    } catch (err) {
      console.error('[shoots] could not release', doc.id, err);
    }
  }
  return released;
}

/**
 * Make a booking's task agree with the booking, after it was saved or deleted.
 *
 * Everything written is read from the booking itself, so whoever calls can
 * change nothing they were not already allowed to change there.
 *
 *   not here yet     -> made now if its day has come, else left for its day
 *   already a task   -> its hour, place, client, name and crew follow
 *   booking gone, or
 *   no longer a shoot -> the task is cancelled
 *
 * A finished task is history and is never touched.
 */
async function syncShoot(eventId, { now = new Date(), actorId = null } = {}) {
  const eventRef = db.collection('calendarEvents').doc(eventId);
  const target = taskRef(eventId);
  const stamp = FieldValue.serverTimestamp();

  const outcome = await db.runTransaction(async (tx) => {
    const [eventSnap, taskSnap] = await tx.getAll(eventRef, target);
    const event = eventSnap.exists ? eventSnap.data() : null;
    const task = taskSnap.exists ? taskSnap.data() : null;
    const open = task && !task.deleted && !FINISHED.includes(task.status);

    if (!event || event.type !== 'shoot') {
      // Only a task this file made: the id alone could be anyone's.
      if (!open || task.eventId !== eventId) return 'none';
      tx.update(target, { status: 'cancelled', lastStatusAt: stamp, updatedAt: stamp });
      tx.create(target.collection('activity').doc(), {
        actorId: actorId || task.createdBy,
        type: 'status',
        text: 'أُلغيت لأن موعد التصوير أُزيل من التقويم',
        at: stamp
      });
      return 'cancelled';
    }

    if (!event.taskId) return 'pending';
    if (!open || task.eventId !== eventId) return 'none';

    const { assignees, personal } = await crewOf(tx, event);
    tx.update(target, {
      ...fieldsOf(event),
      ...(assignees.length ? {
        assignees,
        isPersonal: personal,
        responsibleId: assignees.length === 1 ? assignees[0] : null
      } : {}),
      updatedAt: stamp
    });
    return 'updated';
  });

  if (outcome !== 'pending') return { outcome };
  const taskId = await releaseShoot(eventId, { now, quietFor: actorId });
  return { outcome: taskId ? 'released' : 'pending' };
}

module.exports = { releaseShoot, releaseDueShoots, syncShoot };
