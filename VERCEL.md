# النشر على Vercel — النظام على `luma-jo.com/system`

## كيف يعمل

```
                    luma-jo.com  (مشروع Vercel: web-luma — الموقع التعريفي)
                         │
     كل الصفحات ─────────┤
                         │  /system/*   ← إعادة توجيه داخلية (rewrite) فقط
                         ▼
          مشروع Vercel ثانٍ: luma-system  (هذا المستودع)
          ├─ /system/index.html · dashboard.html · js · css · assets
          └─ /system/api/<اسم الدالة>  →  api/system.js  (دالة Vercel واحدة)
                         │
                         ▼
                     Firebase  (المصادقة · Firestore · التخزين)
```

- الموقع التعريفي **لا يتغيّر**: أُضيف إلى `next.config.mjs` فيه سطر واحد يمرّر
  كل ما يبدأ بـ `/system` إلى مشروع النظام. المستخدم يبقى على
  `luma-jo.com/system` ولا يرى عنوان المشروع الثاني.
- الخادم (إنشاء الموظفين، الصلاحيات، الخزنة، الذكاء الاصطناعي…) يعمل كدالة
  Vercel في `api/system.js` بدل Netlify Functions. نفس الكود في `functions/`
  بلا أي تعديل في المنطق.
- Netlify لم يعد مستخدماً.

---

## 1. إنشاء مشروع النظام على Vercel

`vercel.com/new` ← **Import** ← اختر مستودع `Luma-System`.

- **Project Name:** `luma-system` (إن كان الاسم محجوزاً سيقترح Vercel اسماً آخر —
  لا مشكلة، فقط انسخ العنوان الناتج للخطوة 3).
- **Framework Preset:** Other — باقي الإعدادات تُقرأ من [`vercel.json`](vercel.json).
- **Root Directory:** جذر المستودع.

## 2. متغيرات البيئة (Settings ← Environment Variables)

انسخها من Netlify (Site configuration ← Environment variables) كما هي:

| المتغيّر | إلزامي | ملاحظة |
|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | ✅ | ملف حساب الخدمة كاملاً (JSON أو base64) |
| `VAULT_ENCRYPTION_KEY` | ✅ | **نفس القيمة بالضبط**، وإلا تتعذّر قراءة خزنة العملاء |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` | حسب المزوّد | المساعد الذكي |
| `LUMA_APPCHECK_SITE_KEY` | اختياري | App Check |
| `LUMA_FCM_VAPID_KEY` | اختياري | إشعارات المتصفح |
| `WHATSAPP_VERIFY_TOKEN` / `WHATSAPP_APP_SECRET` | اختياري | ربط واتساب |
| `LUMA_ALLOWED_ORIGIN` | اختياري | `https://luma-jo.com` لتقييد CORS |

بعد إضافتها: **Deployments ← Redeploy**.

تحقق: افتح `https://<عنوان-المشروع>.vercel.app/system/api/__health` — يجب أن
ترى `"serviceAccount": true` و `"firestore": "ok"`.

## 3. ربطه بالموقع التعريفي

في مشروع **web-luma** على Vercel ← Settings ← Environment Variables أضف:

```
LUMA_SYSTEM_ORIGIN = https://<عنوان-مشروع-النظام>.vercel.app
```

(إن كان العنوان بالضبط `https://luma-system.vercel.app` فهذا المتغيّر اختياري.)
ثم أعد نشر web-luma. الآن `https://luma-jo.com/system` يفتح صفحة الدخول.

## 4. Firebase ⚠️ إلزامي

Firebase Console ← **Authentication** ← **Settings** ← **Authorized domains** ←
**Add domain**:

```
luma-jo.com
```

وإن كان App Check مفعّلاً أضف `luma-jo.com` إلى نطاقات مفتاح reCAPTCHA.
وإن كان مفتاح Firebase Web مقيّداً بنطاقات (Google Cloud ← Credentials) أضف
`luma-jo.com/*`.

## 5. واتساب (إن كان مستخدماً)

غيّر عنوان الـ Webhook في Meta إلى:

```
https://luma-jo.com/system/api/whatsapp
```

## 6. إيقاف Netlify

بعد التأكد أن `luma-jo.com/system` يعمل: Netlify ← Site configuration ←
**Delete this site**. الملفات الخاصة بـ Netlify حُذفت من المستودع.

---

## الملفات

| الملف | دوره |
|---|---|
| `vercel.json` | البناء، المسارات (`/system/login`، `/system/api/*`)، الترويسات |
| `build.js` | ينسخ ملفات المتصفح فقط إلى `dist/system/` ويحقن عنوان الخادم |
| `api/system.js` | دالة Vercel الوحيدة — تستقبل الطلب وتسلّمه للمحوّل |
| `server/callable.js` | يشغّل دوال Firebase (`functions/`) عبر HTTP بنفس بروتوكولها |
| `server/whatsapp.js` | Webhook واتساب |
| `server/selftest.js` | اختبار سريع: `npm run test:api` |

### لماذا خطوة بناء؟

`build.js` ينسخ ملفات المتصفح فقط. نشر المجلد كاملاً كان سيضع على الإنترنت
كود الخادم و`emulator-data/` (بصمات كلمات المرور) و`.env`. السكربت يفشل عمداً
لو وجد أي ملف يشبه الأسرار داخل `dist/`.

### التشغيل محلياً

`start-luma.cmd` كما هو (يخدم المجلد على `localhost:8151`). كل المسارات داخل
التطبيق نسبية، فيعمل من الجذر محلياً ومن `/system/` على الموقع.
