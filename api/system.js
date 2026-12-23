/**
 * The system's one Vercel function.
 *
 * Every backend call arrives here through the rewrite in vercel.json:
 *
 *   /system/api/<name>      ->  /api/system?fn=<name>
 *
 * (and once a night from the cron job in vercel.json, see `nightly` below)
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
const shoots = require('../functions/shoots/release');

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

/**
 * The nightly job: vercel.json asks for /api/system itself, just after
 * midnight in Amman, and the shoots booked for the new day become tasks.
 *
 * With CRON_SECRET set in the project, Vercel sends it and anything without it
 * is refused. Without one the job still runs: it takes no input, says nothing
 * about what it found, and running it again does nothing.
 */
const RUN_GAP = 60 * 1000;
let lastRun = 0;

async function nightly(request) {
  const secret = process.env.CRON_SECRET;
  const allowed = secret
    ? request.headers.get('authorization') === `Bearer ${secret}`
    : /^vercel-cron\//.test(request.headers.get('user-agent') || '');
  if (!allowed) return new Response(null, { status: 404 });

  if (Date.now() - lastRun < RUN_GAP) return new Response(null, { status: 204 });
  lastRun = Date.now();
  try {
    console.log(`[cron] shoots released: ${await shoots.releaseDueShoots()}`);
    return new Response(null, { status: 204 });
  } catch (err) {
    console.error('[cron] shoots failed', err);
    return new Response(null, { status: 500 });
  }
}

async function serve(request) {
  const { url, name } = route(request);
  const method = request.method.toUpperCase();
  if (method === 'GET' && url.pathname === '/api/system' && !url.searchParams.has('fn')) {
    return nightly(request);
  }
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
