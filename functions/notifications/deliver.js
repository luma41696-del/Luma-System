/**
 * Delivering a notification: the Firestore document people see in the app,
 * the push message that reaches a device, and an email to the person's own
 * address (through Resend, once it is configured — see lib/mailer.js).
 *
 * Split out from the triggers so it can be reused by `dispatch.js`, which does
 * the same fan-out for deployments where Firestore triggers cannot run.
 * Whoever decides *who* hears about something, this is the only thing that
 * decides *how* they hear it.
 */

const { db, messaging, FieldValue } = require('../lib/admin');
const { mailerConfigured, sendBatch, notificationEmail } = require('../lib/mailer');
const { isValidEmail } = require('../lib/validate');

/** Where the web app is served, ending in a slash. */
const APP_URL = (process.env.LUMA_PUBLIC_URL || 'https://luma-jo.com/system/').replace(/\/?$/, '/');

/**
 * Notifications that are not emailed. A chat message is a conversation already
 * happening on screen; an email for every line would bury the inbox (and the
 * mail quota). A mention in chat is still emailed.
 */
const NOT_EMAILED = new Set(['chatMessage']);

/* -------------------------------------------------------------- delivery */

/**
 * @param {string[]} userIds
 * @param {{kind,title,body,link,icon,prefKey}} payload
 */
async function notify(userIds, payload) {
  try {
    await deliver(userIds, payload);
  } catch (err) {
    // Notifications are best-effort: an unhandled throw here would kill the
    // functions runtime and take any concurrent request down with it.
    console.error('[notify] delivery failed', payload?.kind, err);
  }
}

async function deliver(userIds, payload) {
  const recipients = [...new Set(userIds.filter(Boolean))];
  if (!recipients.length) return;

  const profiles = await db.getAll(
    ...recipients.map((uid) => db.collection('users').doc(uid))
  ).catch(() => []);

  const batch = db.batch();
  const tokens = [];
  const emails = [];
  const emailing = mailerConfigured() && !NOT_EMAILED.has(payload.prefKey);

  for (const snap of profiles) {
    if (!snap.exists) continue;
    const data = snap.data();
    if (data.status === 'disabled') continue;
    // An explicit `false` opts out; anything else (including undefined) opts in.
    if (payload.prefKey && data.notifPrefs?.[payload.prefKey] === false) continue;

    batch.set(db.collection('notifications').doc(), {
      userId: snap.id,
      kind: payload.kind,
      title: payload.title,
      body: payload.body || '',
      link: payload.link || null,
      icon: payload.icon || null,
      read: false,
      createdAt: FieldValue.serverTimestamp()
    });

    if (Array.isArray(data.fcmTokens)) tokens.push(...data.fcmTokens.slice(-3));

    // Email goes to the person's own address (`authEmail` is a sign-in
    // handle, not a mailbox), unless they turned email off in their settings.
    if (emailing && data.notifPrefs?.email !== false && isValidEmail(data.personalEmail)) {
      emails.push({
        to: String(data.personalEmail).trim(),
        ...notificationEmail({
          appUrl: APP_URL,
          name: data.displayName || '',
          title: payload.title,
          body: payload.body || '',
          link: payload.link || '',
          kind: payload.kind
        })
      });
    }
  }

  await batch.commit().catch((err) => console.error('[notify] batch failed', err));

  // Mail goes out alongside the push rather than ahead of it, so a slow mail
  // service never delays the device notification.
  const mailed = emails.length
    ? sendBatch(emails).catch((err) => console.warn('[notify] email delivery failed', err.message))
    : null;

  if (tokens.length) {
    try {
      const response = await messaging().sendEachForMulticast({
        tokens: [...new Set(tokens)].slice(0, 400),
        notification: { title: payload.title, body: payload.body || '' },
        webpush: {
          // Push links must be absolute HTTPS addresses. The system lives at
          // luma-jo.com/system/; LUMA_PUBLIC_URL overrides it for another host.
          fcmOptions: { link: `${APP_URL}dashboard.html${payload.link || ''}` },
          notification: { icon: `${APP_URL}assets/logo/luma-mark-yellow.png`, dir: 'rtl', lang: 'ar' }
        }
      });
      // Drop tokens the service rejected so the list does not grow stale.
      response.responses.forEach((result, index) => {
        if (!result.success && result.error?.code?.includes('registration-token-not-registered')) {
          const dead = [...new Set(tokens)][index];
          profiles.forEach((snap) => {
            if (snap.exists && (snap.data().fcmTokens || []).includes(dead)) {
              db.collection('users').doc(snap.id)
                .update({ fcmTokens: FieldValue.arrayRemove(dead) }).catch(() => {});
            }
          });
        }
      });
    } catch (err) {
      console.warn('[notify] push delivery failed', err.message);
    }
  }

  await mailed;
}

module.exports = { notify, deliver };
