/**
 * From the people who make it to the people who publish it.
 *
 * When a design or a video edit is finished, the content is ready to go out,
 * so a publish task appears for the accounts department: same client, same
 * notes, same files. The finished task stays where it is — it is the record of
 * who made the work, and what the client's package and the designer's own
 * numbers are counted from.
 *
 * One piece of work has one publish task. Its id is always
 * `publish_<task id>`, and both are written in one transaction, so a double
 * click and two open tabs still make one.
 *
 * Reopening the work takes the publish task back until it is finished again.
 * A publish task that has already gone out is history and is never touched.
 */

const { db, FieldValue, TIMEZONE } = require('../lib/admin');
const { departmentsOf } = require('../lib/departments');
const { notify } = require('../notifications/deliver');

const FINISHED = ['completed', 'cancelled'];

/** What each kind of work is called, as WORK_TYPES in js/utils/task-model.js. */
const MADE = {
  design: { long: 'تصميم بوست', done: 'التصميم' },
  video: { long: 'مونتاج فيديو', done: 'المونتاج' }
};
const PUBLISH_LONG = 'نشر محتوى';

const dayFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
});
const endOfDay = (date) => new Date(`${dayFormat.format(date)}T23:59:00+03:00`);
const text = (value, max) => String(value || '').trim().slice(0, max);

/**
 * The kind of work that is published once finished: 'design', 'video' or null.
 * A task with no kind of its own goes by its department. The same reading as
 * publishesAfter() in js/utils/task-model.js.
 */
function madeKind(task) {
  if (task.isPersonal || task.deleted) return null;
  if (MADE[task.workType]) return task.workType;
  if (task.workType && task.workType !== 'other') return null;
  return { design: 'design', editing: 'video' }[task.department] || null;
}

/** Everyone active in the department that publishes. */
async function publishers() {
  const snap = await db.collection('users').where('status', '==', 'active').get();
  return snap.docs.filter((doc) => departmentsOf(doc.data()).includes('accounts')).map((doc) => doc.id);
}

/** What the publish task takes from the finished one. */
function fieldsOf(source, taskId, kind, assignees, now) {
  const own = text(source.title, 200);
  // "تصميم بوست — Quick" is that kind's automatic name, so it becomes this
  // kind's. A name somebody wrote is kept as they wrote it.
  const title = (own.startsWith(MADE[kind].long)
    ? PUBLISH_LONG + own.slice(MADE[kind].long.length)
    : own) || PUBLISH_LONG;
  const due = source.dueAt?.toDate?.() || null;
  const today = endOfDay(now);
  const count = (value) => Math.max(1, Math.floor(Number(value) || 1));

  return {
    title,
    titleLower: title.toLowerCase(),
    description: text(source.description, 4000),
    project: text(source.project, 120),
    clientId: source.clientId || null,
    clientName: source.clientName || null,
    priority: source.priority || 'medium',
    // On the day that was planned, or today when that day has passed: the
    // publisher is not late for something that has only just reached them.
    dueAt: due && due > today ? due : today,
    // The files belong to the finished task, so removing one here only takes
    // it off this list (see paintAttachments in js/tasks.js).
    attachments: (source.attachments || []).map((file) => ({ ...file, shared: true })),
    // What the "what went out?" question starts on.
    expected: kind === 'video'
      ? { videos: count(source.videoCount) }
      : { posts: 1, images: count(source.imageCount) },
    assignees,
    responsibleId: assignees.length === 1 ? assignees[0] : null,
    status: assignees.length ? 'assigned' : 'new',
    sourceTaskId: taskId,
    sourceKind: kind,
    sourceByName: text(source.completedByName, 120)
  };
}

/**
 * Make a piece of work's publish task agree with the work.
 *
 * @param {string} taskId
 * @param {{actorId: string, mayWork: (task: object) => boolean, now?: Date}} options
 *   `mayWork` decides whether the caller may change the source task at all.
 * @returns {Promise<{outcome: 'handed'|'recalled'|'none'|'denied', people?: number}>}
 */
async function syncPublish(taskId, { actorId, mayWork, now = new Date() }) {
  const sourceRef = db.collection('tasks').doc(taskId);
  const target = db.collection('tasks').doc(`publish_${taskId}`);
  const team = await publishers();

  const result = await db.runTransaction(async (tx) => {
    const [sourceSnap, targetSnap] = await tx.getAll(sourceRef, target);
    if (!sourceSnap.exists) return { outcome: 'none' };
    const source = sourceSnap.data();
    if (!mayWork(source)) return { outcome: 'denied' };

    const kind = madeKind(source);
    const publish = targetSnap.exists ? targetSnap.data() : null;
    const stamp = FieldValue.serverTimestamp();
    const log = (type, line) => tx.create(target.collection('activity').doc(), {
      actorId, type, text: line, at: stamp
    });

    if (source.status !== 'completed') {
      if (!publish) {
        // Deleted by someone since: finishing the work again starts afresh.
        if (source.publishTaskId) tx.update(sourceRef, { publishTaskId: null });
        return { outcome: 'none' };
      }
      if (publish.deleted || FINISHED.includes(publish.status)) return { outcome: 'none' };
      tx.update(target, { status: 'cancelled', recalledAt: stamp, lastStatusAt: stamp, updatedAt: stamp });
      log('status', 'سُحبت من النشر لأن العمل عليها أُعيد فتحه');
      return { outcome: 'recalled' };
    }

    if (!kind) return { outcome: 'none' };
    const fields = fieldsOf(source, taskId, kind, team, now);

    if (publish) {
      // Only what this file took back is given again; anything else is where
      // the publishers put it.
      if (publish.deleted || publish.status !== 'cancelled' || !publish.recalledAt) {
        // Files added to the work after it was finished still reach them.
        const here = new Set((publish.attachments || []).map((file) => file.url));
        const added = fields.attachments.filter((file) => !here.has(file.url));
        if (added.length && !publish.deleted && !FINISHED.includes(publish.status)) {
          tx.update(target, { attachments: [...(publish.attachments || []), ...added], updatedAt: stamp });
        }
        return { outcome: 'none' };
      }
      tx.update(target, { ...fields, recalledAt: null, lastStatusAt: stamp, updatedAt: stamp });
      log('status', `عادت جاهزة للنشر بعد إنهاء ${MADE[kind].done}`);
      return { outcome: 'handed', fields, kind };
    }
    // Handed over before, and the publish task has been deleted since.
    if (source.publishTaskId) return { outcome: 'none' };

    // The same shape createTask() in js/tasks.js writes.
    tx.create(target, {
      ...fields,
      workType: 'publish',
      department: 'accounts',
      isPersonal: false,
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
      watchers: [source.createdBy].filter(Boolean),
      deleted: false,
      createdBy: source.createdBy || actorId,
      createdAt: stamp,
      updatedAt: stamp,
      // Announced below, by this function, so nothing else announces it.
      notifiedAt: stamp
    });
    log('create', `نقلها إلى النشر بعد إنهاء ${MADE[kind].done}`);
    tx.update(sourceRef, { publishTaskId: target.id });
    tx.create(sourceRef.collection('activity').doc(), {
      actorId, type: 'status', text: 'انتقلت إلى قسم النشر', at: stamp
    });
    return { outcome: 'handed', fields, kind };
  });

  if (result.outcome !== 'handed') return { outcome: result.outcome };

  const { fields, kind } = result;
  await notify(fields.assignees.filter((id) => id !== actorId), {
    kind: 'task_assigned',
    prefKey: 'taskAssigned',
    title: `جاهزة للنشر: ${fields.title}`,
    body: fields.sourceByName ? `أنهى ${MADE[kind].done}: ${fields.sourceByName}` : `انتهى ${MADE[kind].done}`,
    link: `#/tasks/${target.id}`,
    icon: 'send'
  });
  return { outcome: 'handed', people: fields.assignees.length };
}

module.exports = { syncPublish };
