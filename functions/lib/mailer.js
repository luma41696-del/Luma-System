/**
 * Email, sent through Resend (https://resend.com).
 *
 * Configured by two environment variables (Vercel → Settings → Environment
 * Variables), and silent until both are set:
 *
 *   RESEND_API_KEY   the API key from resend.com → API Keys ("re_…")
 *   RESEND_FROM      who the mail is from, on a domain verified in Resend,
 *                    e.g.  لوما <notifications@luma-jo.com>
 *
 * Sending is best-effort for notifications (the in-app notification and the
 * push already went out) and bounded in time, so a slow mail service can never
 * hold a request open.
 */

'use strict';

const API = 'https://api.resend.com';
const TIMEOUT_MS = 8000;
/** Resend takes at most this many messages in one batch call. */
const BATCH_MAX = 100;

function mailerConfigured() {
  return !!(process.env.RESEND_API_KEY && process.env.RESEND_FROM);
}

async function post(path, body, { idempotencyKey } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      const err = new Error(`Resend ${res.status}: ${(json && json.message) || text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send one message.
 * @param {{to:string|string[], subject:string, html:string, text?:string, replyTo?:string, idempotencyKey?:string}} m
 * @returns {Promise<{id?:string, skipped?:boolean}>}
 */
async function sendEmail({ to, subject, html, text, replyTo, idempotencyKey }) {
  if (!mailerConfigured()) return { skipped: true };
  const result = await post('/emails', {
    from: process.env.RESEND_FROM,
    to: Array.isArray(to) ? to : [to],
    subject,
    html,
    ...(text ? { text } : {}),
    ...(replyTo ? { reply_to: replyTo } : {})
  }, { idempotencyKey });
  return { id: result && result.id };
}

/**
 * Send many messages, a hundred per call.
 * @param {{to:string, subject:string, html:string, text?:string}[]} messages
 * @returns {Promise<{sent:number, skipped?:boolean}>}
 */
async function sendBatch(messages = []) {
  if (!mailerConfigured()) return { sent: 0, skipped: true };
  let sent = 0;
  for (let i = 0; i < messages.length; i += BATCH_MAX) {
    const chunk = messages.slice(i, i + BATCH_MAX).map((m) => ({
      from: process.env.RESEND_FROM,
      to: Array.isArray(m.to) ? m.to : [m.to],
      subject: m.subject,
      html: m.html,
      ...(m.text ? { text: m.text } : {})
    }));
    await post('/emails/batch', chunk);
    sent += chunk.length;
  }
  return { sent };
}

/* ---------------------------------------------------------------- templates */

const escapeHtml = (value) => String(value == null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** What each kind of notification is called on the chip above its title. */
const KIND_LABELS = {
  task_assigned: ['📌', 'مهمة جديدة'],
  task_completed: ['✅', 'مهمة منجزة'],
  task_comment: ['💬', 'تعليق على مهمة'],
  task_due: ['⏰', 'موعد تسليم'],
  task_overdue: ['⚠️', 'مهمة متأخرة'],
  request_new: ['📄', 'طلب جديد'],
  request_decided: ['📄', 'قرار على طلب'],
  request_message: ['📄', 'رسالة على طلب'],
  chat_message: ['💬', 'رسالة'],
  chat_mention: ['@', 'إشارة إليك'],
  announcement: ['📣', 'إعلان'],
  client_updated: ['💼', 'تحديث عميل']
};

/** Today's date in Amman, as the header shows it. */
function todayLabel() {
  try {
    return new Intl.DateTimeFormat('ar-JO-u-nu-latn', {
      timeZone: 'Asia/Amman', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    }).format(new Date());
  } catch { return ''; }
}

/**
 * The house layout every email uses, in the app's own look: a near-black band
 * with the Luma mark and what kind of message it is, the title big on it, then
 * a white card with the greeting, the message on a soft panel, one blue pill
 * button, and a quiet footer. Built from tables with inline styles, which is
 * what mail clients (Gmail, Outlook, Apple Mail) reliably render.
 *
 * @param {{appUrl:string, heading:string, greeting?:string, paragraphs?:string[],
 *          button?:{label:string, href:string}, footnote?:string, label?:string,
 *          icon?:string}} o
 *   All text is plain and escaped here; only `button.href` is a URL.
 */
function layout({
  appUrl, heading, greeting = '', paragraphs = [], button = null, footnote = '',
  label = 'إشعار', icon = '🔔'
}) {
  const safeHref = button && /^https:\/\//i.test(button.href) ? button.href : '';
  const home = escapeHtml(appUrl);
  const font = "'Cairo','Segoe UI',Tahoma,Arial,sans-serif";
  const body = paragraphs.filter(Boolean).map((p) => `
                <p style="margin:0 0 8px;white-space:pre-line;font-size:15px;line-height:1.9;color:#2A2A28">${escapeHtml(p)}</p>`).join('');

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light only">
  <title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:#ECECEA;-webkit-text-size-adjust:100%">
  <span style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escapeHtml(paragraphs.filter(Boolean)[0] || heading)}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ECECEA">
    <tr><td align="center" style="padding:32px 14px 40px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" dir="rtl"
             style="max-width:560px;font-family:${font};color:#171717">

        <!-- the dark band: mark, kind, date, title -->
        <tr><td style="background:#1C1C1C;border-radius:28px 28px 0 0;padding:26px 28px 30px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td align="right" valign="middle" style="font-family:${font}">
                <img src="${home}assets/logo/luma-mark-light.png" width="15" height="42" alt="لوما"
                     style="display:inline-block;vertical-align:middle;border:0">
                <span style="display:inline-block;vertical-align:middle;margin-right:10px;line-height:1.2">
                  <span style="display:block;color:#FFFFFF;font-size:16px;font-weight:700">لوما</span>
                  <span style="display:block;color:#9A9A96;font-size:10px;letter-spacing:2px">LUMA AGENCY</span>
                </span>
              </td>
              <td align="left" valign="middle" style="font-family:${font};color:#9A9A96;font-size:12px">${escapeHtml(todayLabel())}</td>
            </tr>
          </table>
          <div style="margin-top:26px">
            <span style="display:inline-block;background:#4070C8;color:#FFFFFF;border-radius:999px;padding:5px 14px;font-size:12px;font-weight:700">${escapeHtml(icon)}&nbsp; ${escapeHtml(label)}</span>
          </div>
          <h1 style="margin:14px 0 0;color:#FFFFFF;font-size:25px;line-height:1.45;font-weight:700">${escapeHtml(heading)}</h1>
        </td></tr>

        <!-- the message -->
        <tr><td style="background:#FFFFFF;border-radius:0 0 28px 28px;padding:28px 28px 32px">
          ${greeting ? `<p style="margin:0 0 14px;font-size:16px;font-weight:700;color:#171717">${escapeHtml(greeting)}</p>` : ''}
          ${body ? `
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr><td style="background:#F4F4F3;border-radius:18px;border-right:4px solid #4070C8;padding:16px 18px 8px">${body}
            </td></tr>
          </table>` : ''}
          ${safeHref ? `
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px">
            <tr><td style="background:#4070C8;border-radius:999px">
              <a href="${escapeHtml(safeHref)}" target="_blank"
                 style="display:inline-block;padding:14px 30px;color:#FFFFFF;font-family:${font};font-size:15px;font-weight:700;text-decoration:none;border-radius:999px">${escapeHtml(button.label)} &larr;</a>
            </td></tr>
          </table>
          <p style="margin:14px 0 0;font-size:12px;color:#8E8E8A;line-height:1.8">أو افتح الرابط: <a href="${escapeHtml(safeHref)}" style="color:#4070C8;word-break:break-all">${escapeHtml(safeHref)}</a></p>` : ''}
        </td></tr>

        <!-- footer -->
        <tr><td align="center" style="padding:20px 18px 0;font-family:${font}">
          ${footnote ? `<p style="margin:0 0 8px;color:#8E8E8A;font-size:12px;line-height:1.8">${escapeHtml(footnote)}</p>` : ''}
          <p style="margin:0;color:#B0B0AC;font-size:11px">Luma Agency · <a href="${home}" style="color:#8E8E8A;text-decoration:none">luma-jo.com</a></p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

/** A notification as an email: what happened, and a button to it. */
function notificationEmail({ appUrl, name, title, body, link, kind }) {
  const [icon, label] = KIND_LABELS[kind] || ['🔔', 'إشعار'];
  return {
    subject: `${title} — لوما`,
    html: layout({
      appUrl,
      heading: title,
      greeting: name ? `مرحباً ${name}،` : '',
      paragraphs: [body],
      button: { label: 'فتح في النظام', href: `${appUrl}dashboard.html${link || ''}` },
      footnote: 'وصلتك هذه الرسالة لأن إشعارات البريد مفعّلة في حسابك. يمكنك إيقافها من الإعدادات ← الإشعارات.',
      label,
      icon
    }),
    text: [title, body, `${appUrl}dashboard.html${link || ''}`].filter(Boolean).join('\n\n')
  };
}

module.exports = { mailerConfigured, sendEmail, sendBatch, layout, notificationEmail, escapeHtml };
