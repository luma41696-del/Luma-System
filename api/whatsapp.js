/**
 * GET / POST /api/whatsapp  →  the WhatsApp webhook (server/whatsapp.js).
 *
 * Meta signs the raw request body, so the body must reach the handler
 * untouched — see server/vercel-bridge.js.
 */

'use strict';

const { handler } = require('../server/whatsapp');
const { bridge } = require('../server/vercel-bridge');

module.exports = bridge(handler);

module.exports.config = { api: { bodyParser: false } };
