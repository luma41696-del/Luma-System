/**
 * The callable behind js/shoots.js.
 *
 *   {}             bring in every shoot whose day has come
 *   { eventId }    make one booking's task agree with it, after a save or delete
 *
 * Open to every active employee on purpose: it takes no content from the
 * caller, only a booking's id, and works out everything else from the booking.
 * It exists because this deployment has no Firestore triggers — see
 * notifications/dispatch.js.
 *
 * Only callables may be exported here: server/callable.js serves every
 * function this module exports.
 */

const { onCall } = require('firebase-functions/v2/https');
const { REGION } = require('../lib/admin');
const { requireAuth } = require('../lib/permissions');
const { str, assert } = require('../lib/validate');
const { releaseDueShoots, syncShoot } = require('./release');

exports.syncShoots = onCall({ region: REGION, cors: true }, async (request) => {
  const caller = requireAuth(request);
  const eventId = str(request.data?.eventId, { max: 128, field: 'المعرّف' });
  if (!eventId) return { released: await releaseDueShoots() };

  assert(!eventId.includes('/'), 'المعرّف غير صالح.');
  return syncShoot(eventId, { actorId: caller.uid });
});
