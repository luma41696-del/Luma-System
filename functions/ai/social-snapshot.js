/**
 * Social-snapshot callable — read a screenshot of a client's page (profile
 * header or insights screen) into numbers: followers, following, posts,
 * likes, reach, engagement, plus which platform and handle it shows.
 *
 * The image arrives as a data: URL the browser has already shrunk; it is read
 * once and nothing is stored here. The person sees what was read in the form
 * and corrects it before saving, so a misread number costs a glance, not a
 * wrong record.
 */

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { REGION } = require('../lib/admin');
const { requireAuth, requirePermission } = require('../lib/permissions');
const { writeAudit } = require('../lib/audit');
const { AIService } = require('./service');
const { AI_SECRETS, labelOf, envKeyOf } = require('./catalog');
const { assertAIConfigured } = require('./config');
const { enforceRateLimit } = require('./rate-limit');
const { providerError } = require('./errors');

const opts = { region: REGION, cors: true, secrets: AI_SECRETS };

/** ~1 MB of base64 — the browser sends well under half that. */
const MAX_DATA_URL = 1_400_000;
const DATA_URL = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/;

const PLATFORMS = ['instagram', 'facebook', 'tiktok', 'linkedin', 'youtube', 'x', 'snapchat', 'website'];
const NUMBERS = ['followers', 'following', 'posts', 'likes', 'reach', 'engagement'];

const SYSTEM_PROMPT = `أنت أداة تقرأ لقطة شاشة لصفحة على منصة تواصل اجتماعي (صفحة الحساب أو شاشة الإحصاءات) وتستخرج أرقامها.

أعد كائن JSON واحداً فقط، بلا أي نص قبله أو بعده وبلا علامات \`\`\`، بهذه المفاتيح:
{
  "platform": "instagram | facebook | tiktok | linkedin | youtube | x | snapchat | website | null",
  "handle": "اسم المستخدم كما يظهر بلا @، أو null",
  "followers": رقم أو null,
  "following": رقم أو null,
  "posts": رقم أو null,
  "likes": رقم أو null,
  "reach": رقم أو null,
  "engagement": رقم (نسبة مئوية بلا علامة %) أو null,
  "summary": "جملة أو جملتان بالعربية تصفان شكل الصفحة: الصورة والنبذة والهوية البصرية وأي ملاحظة ظاهرة"
}

قواعد:
- حوّل الاختصارات إلى أرقام كاملة: 12.5K = 12500، 1.2M = 1200000، 3 ألف = 3000.
- "reach" هو الوصول أو المشاهدات أو مرات الظهور للفترة الظاهرة إن وُجدت.
- لا تخمّن رقماً غير ظاهر في الصورة؛ ضع null.
- إن لم تكن الصورة لصفحة تواصل اجتماعي، أعد كل الأرقام null واذكر ذلك في summary.`;

/** A number from what the model wrote, or null. */
function toNumber(value, { decimal = false } = {}) {
  if (value === null || value === undefined || value === '') return null;
  let raw = String(value).trim().replace(/[,\s%]/g, '');
  // Arabic-Indic digits, in case the model copies them from the screenshot.
  raw = raw.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.');
  const unit = /([kmb])$/i.exec(raw);
  const n = Number(unit ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(n) || n < 0) return null;
  const scaled = unit ? n * { k: 1e3, m: 1e6, b: 1e9 }[unit[1].toLowerCase()] : n;
  return decimal ? Math.round(scaled * 100) / 100 : Math.round(scaled);
}

/** The first {...} in the reply, parsed. */
function parseReply(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

exports.readSocialSnapshot = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'clients.edit');

  const image = request.data?.image;
  if (typeof image !== 'string' || image.length > MAX_DATA_URL || !DATA_URL.test(image)) {
    throw new HttpsError('invalid-argument', 'الصورة غير صالحة أو كبيرة جداً.');
  }

  await assertAIConfigured(caller.uid);
  await enforceRateLimit(caller.uid);

  const startedAt = Date.now();
  let provider = null;
  let model = null;

  try {
    const built = await AIService.fromSettings(caller.uid);
    provider = built.provider;
    model = built.model;

    const result = await built.service.ask({
      system: SYSTEM_PROMPT,
      question: 'اقرأ لقطة الشاشة المرفقة وأعد JSON فقط.',
      images: [image]
    });

    const parsed = parseReply(String(result.text || ''));
    if (!parsed) throw new HttpsError('failed-precondition', 'لم يتمكّن المساعد من قراءة الصورة.');

    const out = {
      platform: PLATFORMS.includes(parsed.platform) ? parsed.platform : null,
      handle: typeof parsed.handle === 'string' ? parsed.handle.replace(/^@/, '').trim().slice(0, 80) : null,
      summary: typeof parsed.summary === 'string' ? parsed.summary.trim().slice(0, 600) : ''
    };
    for (const key of NUMBERS) out[key] = toNumber(parsed[key], { decimal: key === 'engagement' });

    await writeAudit({
      action: 'ai.readSocialSnapshot',
      caller,
      meta: { provider, model, durationMs: Date.now() - startedAt, success: true, platform: out.platform }
    });
    return out;
  } catch (err) {
    await writeAudit({
      action: 'ai.readSocialSnapshot',
      caller,
      meta: {
        provider, model, durationMs: Date.now() - startedAt, success: false,
        error: String(err.message || err).slice(0, 300)
      }
    });
    if (err instanceof HttpsError) throw err;
    console.error('[ai] readSocialSnapshot failed', err);
    throw providerError(err, { label: labelOf(provider), envKey: envKeyOf(provider) });
  }
});
