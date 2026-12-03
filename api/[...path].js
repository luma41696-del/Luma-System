/**
 * POST /api/<callable>  →  the Firebase callables (server/callables.js).
 *
 * Vercel sends every /api/* request here unless a file with that exact name
 * exists in api/ (api/whatsapp.js takes precedence). The browser client posts
 * to /api/<name> — see js/utils/api.js.
 */

'use strict';

const { handler } = require('../server/callables');
const { bridge } = require('../server/vercel-bridge');

module.exports = bridge(handler);

// Read the body untouched; see server/vercel-bridge.js.
module.exports.config = { api: { bodyParser: false } };
