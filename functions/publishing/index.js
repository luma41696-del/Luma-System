/**
 * The callable behind changeStatus() in js/tasks.js, asked after a design or
 * a video edit is finished or reopened.
 *
 * The browser cannot do this itself: a designer may not create work for
 * another department, and firestore.rules says so. The server can, because
 * the caller sends nothing but a task's id and everything written is read
 * from that task.
 *
 * Only callables may be exported here: server/callable.js serves every
 * function this module exports.
 */

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { REGION } = require('../lib/admin');
const { requireAuth, has } = require('../lib/permissions');
const { str, assert } = require('../lib/validate');
const { syncPublish } = require('./handoff');

exports.handToPublishing = onCall({ region: REGION, cors: true }, async (request) => {
  const caller = requireAuth(request);
  const taskId = str(request.data?.taskId, { required: true, max: 128, field: 'المعرّف' });
  assert(!taskId.includes('/'), 'المعرّف غير صالح.');

  const result = await syncPublish(taskId, {
    actorId: caller.uid,
    // Whoever may move the task along, as firestore.rules has it.
    mayWork: (task) => has(caller, 'tasks.editAll')
      || (task.assignees || []).includes(caller.uid)
      || task.createdBy === caller.uid
  });
  if (result.outcome === 'denied') {
    throw new HttpsError('permission-denied', 'لا تملك صلاحية على هذه المهمة.');
  }
  return result;
});
