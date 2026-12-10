/**
 * The public WhatsApp webhook.
 *
 * Not a route on the callable adapter: Meta verifies the endpoint with a GET,
 * and that adapter answers everything but POST with 405. It also speaks the
 * callable protocol, which Meta does not.
 *
 * Endpoint: /system/api/whatsapp  (served by api/system.js)
 *   GET   — the one-time verification handshake
 *   POST  — inbound messages, signature-checked before anything is parsed
 */

'use strict';

const {
  verifySignature, handleVerification, extractMessages
} = require('../functions/whatsapp/webhook');
const { storeIncoming } = require('../functions/whatsapp/store');

const text = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  body
});

/**
 * @param {{ method: string, query: object, headers: object, raw: Buffer }} event
 *   `raw` must be exactly the bytes Meta sent — re-serialising parsed JSON
 *   changes key order and whitespace, and the signature would never match.
 */
exports.handle = async (event) => {
  if (event.method === 'GET') {
    const { status, body } = handleVerification(event.query || {});
    return text(status, body);
  }

  if (event.method !== 'POST') return text(405, 'Method not allowed.');

  const raw = event.raw || Buffer.alloc(0);
  const headers = {};
  for (const [k, v] of Object.entries(event.headers || {})) headers[k.toLowerCase()] = v;

  if (!verifySignature(raw, headers['x-hub-signature-256'])) {
    console.warn('[whatsapp] rejected an unsigned or mis-signed delivery');
    return text(401, 'Invalid signature.');
  }

  if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
    console.error('[whatsapp] FIREBASE_SERVICE_ACCOUNT is not configured');
    return text(500, 'Server not configured.');
  }

  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { return text(400, 'Malformed payload.'); }

  try {
    const messages = extractMessages(payload);
    const result = await storeIncoming(messages);
    console.log('[whatsapp] stored', result.stored, 'message(s) across', result.chats.length, 'chat(s)');
  } catch (err) {
    // Meta retries anything that is not a 2xx, and a retry of a message we
    // already stored is harmless — the message id is the document id. Failing
    // loudly here is better than swallowing a write error silently.
    console.error('[whatsapp] failed to store delivery', err);
    return text(500, 'Storage failed.');
  }

  // Meta only needs to know it was received; anything slower than a prompt
  // 200 gets retried.
  return text(200, 'OK');
};
