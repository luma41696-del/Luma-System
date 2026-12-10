/**
 * The system's one Vercel function.
 *
 * Every backend call arrives here through the rewrite in vercel.json:
 *
 *   /system/api/<name>      ->  /api/system?fn=<name>
 *
 * and is handed to a host-neutral handler — the Firebase callables in
 * server/callable.js, or the WhatsApp webhook in server/whatsapp.js. Nothing
 * Vercel-specific lives anywhere else, so moving host again means rewriting
 * only this file.
 *
 * It uses the Web handler signature (a standard Request in, a Response out)
 * rather than (req, res): the WhatsApp signature check needs the exact bytes
 * that were sent, and the (req, res) helpers would already have parsed them.
 *
 * One function, not one per callable: every call shares the same warm
 * instance instead of each paying its own cold start.
 */

'use strict';

const callable = require('../server/callable');
const whatsapp = require('../server/whatsapp');

/** The callable's name: ?fn= from the rewrite, else the last path segment. */
function route(request) {
  const url = new URL(request.url);
  const segments = url.pathname.split('/').filter(Boolean);
  return { url, name: url.searchParams.get('fn') || segments[segments.length - 1] || '' };
}

function toResponse({ statusCode, headers, body }) {
  const empty = statusCode === 204 || statusCode === 304;
  return new Response(empty ? null : body, { status: statusCode, headers });
}

async function serve(request) {
  const { url, name } = route(request);
  const method = request.method.toUpperCase();
  const headers = Object.fromEntries(request.headers);
  const raw = method === 'POST' ? Buffer.from(await request.arrayBuffer()) : Buffer.alloc(0);

  if (name === 'whatsapp') {
    return toResponse(await whatsapp.handle({
      method, query: Object.fromEntries(url.searchParams), headers, raw
    }));
  }

  return toResponse(await callable.handle({
    method, path: url.pathname, name, headers, body: raw.toString('utf8')
  }));
}

exports.GET = serve;
exports.POST = serve;
exports.OPTIONS = serve;
