# النشر على Vercel

## كيف يعمل النظام بعد النشر

- **الواجهة** (`dist/`) تُخدم من Vercel كملفات ثابتة.
- **الدوال** (`api/`) تشغّل منطق الخادم نفسه — الصلاحيات وحماية التصعيد وسجل التدقيق والخزنة — عبر الجسر في `server/`. يصل إليها المتصفح على `/api/<name>`.
- **Firebase** يبقى للمصادقة وقاعدة البيانات والتخزين، والمتصفح يتصل بها مباشرة. لذلك يعمل الموقع من أي نطاق بشرط تسجيله في Firebase (القسم 4).

> ⚠️ الدوال الأصلية في `functions/` ما زالت تُنشر على Firebase (القسم 6)، وهذا يتطلب خطة **Blaze**. دوال `/api` على Vercel لا تحتاج Cloud Functions.

---

## 1. تجهيز المستودع

```powershell
cd "C:\Users\Dell\Desktop\Graphic Design\luma\programming"
git init
git add .
git commit -m "Luma Agency management system"
```

`.gitignore` يستبعد تلقائياً: `node_modules/` · `.env` · `.secret.local` · `emulator-data/` · `dist/` · `.vercel/` · ملفات حساب الخدمة.

ارفع المستودع إلى GitHub (مستودع **خاص**).

---

## 2. الربط مع Vercel

`vercel.com` ← **Add New…** ← **Project** ← **Import** ← اختر المستودع.

- **Framework Preset:** `Other` (اتركه كما هو)
- لا حاجة لتعديل أي حقل في الواجهة. الإعدادات تُقرأ تلقائياً من [`vercel.json`](vercel.json):

| الحقل | القيمة |
|---|---|
| Build command | `node build.js` |
| Output directory | `dist` |
| Node.js | 20 (من `engines` في `package.json`) |
| مهلة الدوال | 26 ثانية (`api/**/*.js`) |

### لماذا خطوة بناء؟

`build.js` ينسخ ملفات المتصفح فقط إلى `dist/`. نشر المجلد كاملاً كان سيضع على
الإنترنت:

- `functions/` — كود الخادم ومنطق التشفير
- `functions/scripts/` — سكربتات إنشاء المدير
- `emulator-data/` — **نسخة حسابات المصادقة مع بصمات كلمات المرور**
- `.env` و `.secret.local`

السكربت يفشل عمداً لو وجد أي ملف يشبه الأسرار داخل `dist/`.

---

## 3. متغيرات البيئة

Vercel ← المشروع ← **Settings** ← **Environment Variables**.

بعد أي تغيير أعد النشر: **Deployments** ← آخر نشر ← **⋯** ← **Redeploy**.

### أسرار الخادم (تُقرأ وقت التشغيل)

| المتغيّر | الوصف |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | **مطلوب.** ملف JSON لحساب الخدمة كاملاً، أو المحتوى نفسه بصيغة base64. من Firebase Console ← Project settings ← Service accounts ← Generate new private key. احذف الملف من جهازك بعد الرفع. |
| `VAULT_ENCRYPTION_KEY` | **مطلوب لخزنة العملاء.** يجب أن تكون القيمة **نفسها** المحفوظة في Firebase، وتظهر عبر `firebase functions:secrets:access VAULT_ENCRYPTION_KEY`. ⚠️ إن اختلفت القيمة لن تُفك بيانات الخزنة الموجودة. |
| `WHATSAPP_APP_SECRET` · `WHATSAPP_VERIFY_TOKEN` | واتساب (اختياري). راجع القسم 5. |
| `OPENAI_API_KEY` · `ANTHROPIC_API_KEY` · `GEMINI_API_KEY` | مفاتيح المساعد الذكي (اختياري). يضاف معها `AI_PROVIDER` أو `*_MODEL` عند الحاجة. |
| `LUMA_ALLOWED_ORIGIN` | (اختياري) النطاق المسموح لطلبات CORS. الافتراضي `*`. |

### مفاتيح عامة (تُحقن وقت البناء)

| المتغيّر | من أين تجلبه |
|---|---|
| `LUMA_APPCHECK_SITE_KEY` | Firebase ← App Check ← Web ← reCAPTCHA v3 |
| `LUMA_FCM_VAPID_KEY` | Firebase ← Project settings ← Cloud Messaging ← Web |

هذه مفاتيح عامة وليست أسراراً. بدونهما يعمل الموقع، لكن App Check وإشعارات الويب تبقى معطّلة. **أعد النشر** بعد تغييرها لأنها تُكتب داخل الصفحات وقت البناء.

> `LUMA_API_BASE` لا تحتاج إلى ضبطه. `build.js` يضبطه تلقائياً على `/api` عند البناء على Vercel.

---

## 4. تسجيل نطاق Vercel في Firebase ⚠️ إلزامي

بدون هذه الخطوة سيفشل تسجيل الدخول برسالة `auth/unauthorized-domain`.

Firebase Console ← **Authentication** ← **Settings** ← **Authorized domains** ← **Add domain**، وأضف:

```
your-project.vercel.app
```

ولو ربطت نطاقاً خاصاً أضفه أيضاً. وعند استخدام App Check أضف النطاق نفسه في إعدادات reCAPTCHA.

---

## 5. عنوان Webhook الخاص بواتساب

في Meta ← **WhatsApp** ← **Configuration** ← **Callback URL**:

```
https://<your-domain>/api/whatsapp
```

**Verify token** يجب أن يطابق `WHATSAPP_VERIFY_TOKEN`.

> عنوان Netlify القديم `/.netlify/functions/whatsapp` لن يعمل بعد إيقاف موقع Netlify، فحدّثه هنا.

---

## 6. نشر القواعد والفهارس والدوال على Firebase

```powershell
firebase login
firebase use luma-web-d3550
firebase deploy --only firestore:rules,firestore:indexes,database,storage,functions
```

> `hosting` غير مطلوب — Vercel يتولى الواجهة.

---

## 7. إنشاء حساب المدير

```powershell
$env:GOOGLE_APPLICATION_CREDENTIALS="C:\path\to\service-account.json"
$env:LUMA_ADMIN_TEMP_PASSWORD="<كلمة مرور مؤقتة>"
node functions\scripts\seed-admin.js
```

ثم احذف ملف حساب الخدمة وامسح متغيرات البيئة.

---

## 8. الاختبار

- [ ] الموقع يفتح على `https://your-project.vercel.app`
- [ ] `https://your-project.vercel.app/api/__health` يعرض `"serviceAccount": true` و `"firestore": "ok"`
- [ ] تسجيل الدخول بـ `admin` يعمل (يثبت أن الدوال والنطاق مضبوطان)
- [ ] لوحة التحكم تعرض بيانات حقيقية
- [ ] وحدة تحكم المتصفح خالية من الأخطاء
- [ ] الخط العربي (Cairo) محمّل
- [ ] `/functions` و `/emulator-data` تعيدان 404
- [ ] Webhook واتساب يجتاز التحقق من Meta

---

## البناء والتجربة محلياً

```powershell
npm install
node build.js
node server/selftest.js
```

للمعاينة الثابتة: `npx serve dist`.

لتشغيل الدوال محلياً: `npm run dev` يشغّل `vercel dev`. ثبّت الأداة مرة واحدة بـ `npm install -g vercel`.

---

## بدائل إن لم ترغب بتفعيل Blaze

| الخيار | النتيجة |
|---|---|
| **تفعيل Blaze** (موصى به) | كل شيء يعمل. الحد المجاني 2 مليون استدعاء شهرياً، والتكلفة الفعلية صفر لفريق صغير. يحتاج بطاقة للتحقق فقط. |
| **إعادة بناء بدون دوال** | نقل الصلاحيات إلى قواعد الأمان وإنشاء الحسابات من المتصفح. عمل كبير، وخزنة بيانات العملاء تتعطل نهائياً لأن مفتاح التشفير لا يمكن أن يوجد في المتصفح. |
| **البقاء على التشغيل المحلي** | `start-luma.cmd` — يعمل بالكامل بلا تكلفة، لكن على جهازك فقط. |

---

## استكشاف الأخطاء

| العرض | السبب | الحل |
|---|---|---|
| `auth/unauthorized-domain` | النطاق غير مسجّل | القسم 4 |
| `404` على `/api/...` | ملف الدالة غير موجود في النشر | تأكد أن مجلد `api/` مرفوع إلى المستودع، ثم أعد النشر |
| `الخادم غير مهيأ` | `FIREBASE_SERVICE_ACCOUNT` غير مضبوط | القسم 3، ثم أعد النشر |
| `504` أو `FUNCTION_INVOCATION_TIMEOUT` | الدالة تجاوزت 26 ثانية | راجع السجلات، وارفع `maxDuration` في `vercel.json` ضمن حد خطتك |
| صفحة بيضاء أو فشل النشر | فشل `node build.js` | Deployments ← النشر ← **Build Logs** |
| الخط لا يظهر | `assets/` لم يُنسخ | شغّل `node build.js` محلياً وتحقق من `dist/assets/fonts` |
| فك تشفير الخزنة يفشل | `VAULT_ENCRYPTION_KEY` مختلف عن القيمة في Firebase | القسم 3 |
| واتساب لا يستقبل الرسائل | عنوان Webhook قديم أو سر خاطئ | القسم 5 |
| `The query requires an index` | الفهارس غير منشورة | `firebase deploy --only firestore:indexes` |
