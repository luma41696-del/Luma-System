/**
 * Vercel (Node runtime) → the Netlify-style handler used under server/.
 *
 * The handlers in server/ take an event object
 *   { httpMethod, path, headers, queryStringParameters, body, isBase64Encoded }
 * and return { statusCode, headers, body }. Vercel calls (req, res) instead,
 * so this translates between the two. The handlers behind it do not change.
 *
 * The body is handed over as the exact bytes received. The WhatsApp webhook
 * checks Meta's signature over those bytes, so the api/ files that use this
 * turn Vercel's body parser off (`config.api.bodyParser = false`).
 *
 * If the body parser ran anyway, the stream is already consumed and only the
 * parsed body is left. Re-serialising it is fine for the callables. For the
 * WhatsApp webhook it would break the signature, which then fails closed (401).
 */

'use strict';

async function readRawBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length) return Buffer.concat(chunks);

  if (req.body === undefined || req.body === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  return Buffer.from(JSON.stringify(req.body), 'utf8');
}

function toEvent(req, raw) {
  const url = new URL(req.url || '/', 'http://localhost');
  return {
    httpMethod: req.method || 'GET',
    path: url.pathname,
    headers: req.headers || {},
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: raw.toString('base64'),
    isBase64Encoded: true
  };
}

/**
 * @param {(event: object) => Promise<{statusCode: number, headers?: object, body?: string}>} handler
 * @returns {(req: object, res: object) => Promise<void>} a Vercel Node function
 */
function bridge(handler) {
  return async function vercelFunction(req, res) {
    let result;
    try {
      const raw = await readRawBody(req);
      result = await handler(toEvent(req, raw));
    } catch (err) {
      console.error('[vercel] handler failed', err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Server error.');
      return;
    }

    res.statusCode = result.statusCode;
    for (const [name, value] of Object.entries(result.headers || {})) res.setHeader(name, value);
    res.end(result.body || '');
  };
}

module.exports = { bridge };
