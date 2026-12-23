/**
 * Photo shoots: booked on the calendar, a task on their day.
 *
 * The server does the work (functions/shoots/release.js). This asks it to: on
 * the first visit of each day for whatever is due, and right after a booking
 * is saved, moved or deleted for that booking. A nightly job asks too, so the
 * tasks are normally there before anyone arrives; asking twice changes nothing.
 */

import { callFn } from './utils/api.js';
import { dayKey } from './utils/format.js';

const DAY_KEY = 'luma.shootsDay';

/**
 * Make one booking's task agree with the booking.
 * @returns {Promise<{outcome: 'released'|'updated'|'cancelled'|'pending'|'none'}>}
 */
export function syncShoot(eventId) {
  return callFn('syncShoots', { eventId });
}

let asking = false;

async function releaseDue() {
  const today = dayKey();
  if (asking || localStorage.getItem(DAY_KEY) === today) return;
  asking = true;
  try {
    await callFn('syncShoots');
    localStorage.setItem(DAY_KEY, today);
  } catch (err) {
    // Not remembered as done, so the next visit asks again.
    console.warn('[luma] shoots not checked:', err.message);
  } finally {
    asking = false;
  }
}

/** Ask once a day, including in a tab that was left open overnight. */
export function startShootRelease() {
  releaseDue();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) releaseDue();
  });
}
