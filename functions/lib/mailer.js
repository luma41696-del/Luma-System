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

/**
 * The house layout every email uses: right-to-left, the Luma mark, a title,
 * the message, one button, and a quiet footer.
 *
 * @param {{appUrl:string, heading:string, greeting?:string, paragraphs?:string[],
 *          button?:{label:string, href:string}, footnote?:string}} o
 *   All text is plain and escaped here; only `button.href` is a URL.
 */
function layout({ appUrl, heading, greeting = '', paragraphs = [], button = null, footnote = '' }) {
  const safeHref = button && /^https:\/\//i.test(button.href) ? button.href : '';
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#F3F5F8">
  <div dir="rtl" style="max-width:560px;margin:0 auto;padding:28px 16px;font-family:Tahoma,Arial,sans-serif;color:#171B22;line-height:1.9">
    <div style="text-align:right;margin-bottom:18px">
      <img src="${escapeHtml(appUrl)}assets/logo/luma-mark-yellow.png" width="40" height="40" alt="لوما"
           style="border-radius:10px;vertical-align:middle">
      <span style="font-weight:bold;font-size:15px;color:#071A2F;margin-right:8px;vertical-align:middle">نظام إدارة لوما</span>
    </div>
    <div style="background:#FFFFFF;border-radius:16px;padding:26px 24px;border:1px solid #E6EAF0">
      <h2 style="margin:0 0 12px;font-size:19px;color:#071A2F">${escapeHtml(heading)}</h2>
      ${greeting ? `<p style="margin:0 0 10px">${escapeHtml(greeting)}</p>` : ''}
      ${paragraphs.filter(Boolean).map((p) =>
        `<p style="margin:0 0 10px;white-space:pre-line">${escapeHtml(p)}</p>`).join('')}
      ${safeHref ? `
      <p style="margin:22px 0 4px">
        <a href="${escapeHtml(safeHref)}" style="display:inline-block;background:#1E6BFF;color:#FFFFFF;padding:11px 22px;
           border-radius:999px;text-decoration:none;font-weight:bold">${escapeHtml(button.label)}</a>
      </p>` : ''}
    </div>
    ${footnote ? `<p style="color:#7F8998;font-size:12px;margin:14px 4px 0">${escapeHtml(footnote)}</p>` : ''}
  </div>
</body>
</html>`;
}

/** A notification as an email: what happened, and a button to it. */
function notificationEmail({ appUrl, name, title, body, link }) {
  return {
    subject: `${title} — لوما`,
    html: layout({
      appUrl,
      heading: title,
      greeting: name ? `مرحباً ${name}،` : '',
      paragraphs: [body],
      button: { label: 'فتح في النظام', href: `${appUrl}dashboard.html${link || ''}` },
      footnote: 'وصلتك هذه الرسالة لأن إشعارات البريد مفعّلة في حسابك. يمكنك إيقافها من الإعدادات ← الإشعارات.'
    }),
    text: [title, body, `${appUrl}dashboard.html${link || ''}`].filter(Boolean).join('\n\n')
  };
}

module.exports = { mailerConfigured, sendEmail, sendBatch, layout, notificationEmail, escapeHtml };
