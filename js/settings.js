/**
 * Settings: personal preferences, security, the permission matrix and the
 * audit log. Which tabs appear depends on the viewer's claims.
 */

import { session, changeOwnPassword } from './auth.js';
import { mobileTab } from './mobile-link.js';
import {
  can, isAdmin, PERMISSIONS, PERMISSION_GROUPS, PERMISSION_PRESETS, ROLE_LABELS,
  JOB_ROLES, DEPARTMENTS, rolesLabel, departmentsLabel
} from './permissions.js';
import {
  $, $$, esc, attr, refreshIcons, render as mount, emptyState, setBusy, avatarHTML, debounce,
  PERSON_TINTS, personTint
} from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, getMany, getDirectory, getUsers,
  updateDoc, setDoc, getOne, callFn, ts, onSnapshot, deleteField
} from './utils/api.js';
import { formatDateTime, timeAgo, formatDate } from './utils/format.js';
import { checkPassword } from './utils/sanitize.js';
import { COMPANY_DEFAULTS, primeCompanyProfile } from './utils/pdf.js';
import { FCM_VAPID_KEY, APP_CHECK_SITE_KEY, TIMEZONE } from './firebase-config.js';
import { t, getLang, setLang } from './utils/i18n.js';
import { notifyPermission, requestNotifyPermission, permissionLabel } from './utils/browser-notify.js';
import {
  THEMES, THEME_META, getTheme, setTheme,
  glassEnabled, setGlass, getGlassStrength, setGlassStrength
} from './utils/theme.js';

const TABS = [
  { id: 'general',       labelKey: 'settings.tab.general',       icon: 'sliders-horizontal' },
  { id: 'notifications', labelKey: 'settings.tab.notifications', icon: 'bell' },
  { id: 'security',      labelKey: 'settings.tab.security',      icon: 'shield' },
  // Everyone links their own phone; the code only ever carries the claims the
  // browser session already had.
  { id: 'mobile',        labelKey: 'settings.tab.mobile',        icon: 'smartphone' },
  { id: 'permissions',   labelKey: 'settings.tab.permissions',   icon: 'key-round', perm: 'settings.manage' },
  { id: 'audit',         labelKey: 'settings.tab.audit',         icon: 'scroll-text', perm: 'settings.manage' },
  // Open to everyone: each person picks their own assistant here. Only the
  // company default inside the tab is gated on settings.manage.
  { id: 'ai',            labelKey: 'settings.tab.ai',            icon: 'sparkles' },
  { id: 'system',        labelKey: 'settings.tab.system',        icon: 'server-cog', perm: 'settings.manage' }
];

export async function render(container, ctx) {
  const unsubs = [];
  const tabs = TABS.filter((tab) => !tab.perm || can(session.claims, tab.perm) || isAdmin(session.claims));
  let active = ctx.params.tab && tabs.some((tab) => tab.id === ctx.params.tab) ? ctx.params.tab : tabs[0].id;

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">${esc(t('settings.pageTitle'))}</div>
          <div class="page-head__sub">${esc(t('settings.pageSub'))}</div>
        </div>
      </div>

      <div class="tabs" id="settings-tabs">
        ${tabs.map((tab) => `
          <button class="tab" data-tab="${attr(tab.id)}">
            <i data-lucide="${attr(tab.icon)}"></i> ${esc(t(tab.labelKey))}
          </button>`).join('')}
      </div>

      <div id="settings-body"></div>
    </div>`;

  refreshIcons(container);

  $('#settings-tabs').addEventListener('click', (e) => {
    const button = e.target.closest('[data-tab]');
    if (!button) return;
    active = button.dataset.tab;
    history.replaceState(null, '', `#/settings/${active}`);
    paint();
  });

  function paint() {
    $$('#settings-tabs .tab').forEach((node) => node.classList.toggle('is-active', node.dataset.tab === active));
    const host = $('#settings-body');
    if (active === 'general') generalTab(host);
    else if (active === 'notifications') notificationsTab(host);
    else if (active === 'security') securityTab(host);
    else if (active === 'mobile') mobileTab(host);
    else if (active === 'permissions') permissionsTab(host, unsubs);
    else if (active === 'audit') auditTab(host, unsubs);
    else if (active === 'ai') aiTab(host);
    else if (active === 'system') systemTab(host);
    refreshIcons(host);
  }

  paint();
  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}

/* ---------------------------------------------------------------- general */

function generalTab(host) {
  const theme = getTheme();
  const glass = getGlassStrength();
  // What this person picked, if they picked. Empty means the colour is still
  // being handed out for them.
  const myTint = PERSON_TINTS.includes(session.profile?.tint) ? session.profile.tint : '';
  host.innerHTML = `
    <div class="grid grid-2 mt-4">
      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="palette"></i> ${esc(t('settings.appearance.title'))}</div></div>
        <div class="theme-picker mb-4" id="theme-picker">
          ${THEMES.map((key) => `
            <button type="button" class="theme-swatch theme-swatch--${key}${key === theme ? ' is-active' : ''}"
                    data-theme-choice="${key}">
              <span class="theme-swatch__preview" aria-hidden="true">
                <span class="theme-swatch__dot"></span>
              </span>
              <span class="theme-swatch__text">
                <span class="theme-swatch__label">${esc(t(THEME_META[key].labelKey))}</span>
                <span class="theme-swatch__hint">${esc(t(THEME_META[key].hintKey))}</span>
              </span>
              <i data-lucide="check" class="theme-swatch__check"></i>
            </button>`).join('')}
        </div>
        <label class="switch mb-3">
          <input type="checkbox" id="s-glass" ${glassEnabled() ? 'checked' : ''}>
          <span class="switch__track"></span>
          <span>${esc(t('settings.appearance.glass'))}</span>
        </label>
        <div class="field__hint mb-3">${esc(t('settings.appearance.glass.hint'))}</div>

        <div id="glass-strength" class="mb-4" ${glassEnabled() ? '' : 'hidden'}>
          <div class="field mb-3">
            <label class="field__label" for="s-glass-panel">
              ${esc(t('settings.appearance.glass.panel'))}
              <span class="num text-muted" id="s-glass-panel-val">${glass.panel}%</span>
            </label>
            <input class="range" id="s-glass-panel" type="range" min="0" max="100" step="5"
                   value="${glass.panel}">
          </div>
          <div class="field">
            <label class="field__label" for="s-glass-backdrop">
              ${esc(t('settings.appearance.glass.backdrop'))}
              <span class="num text-muted" id="s-glass-backdrop-val">${glass.backdrop}%</span>
            </label>
            <input class="range" id="s-glass-backdrop" type="range" min="0" max="100" step="5"
                   value="${glass.backdrop}">
          </div>
        </div>
        <label class="switch mb-4">
          <input type="checkbox" id="s-collapsed"
            ${localStorage.getItem('luma.sidebarCollapsed') === '1' ? 'checked' : ''}>
          <span class="switch__track"></span>
          <span>${esc(t('settings.appearance.collapsedStart'))}</span>
        </label>

        <div class="field">
          <label class="field__label">${esc(t('settings.appearance.myColour'))}</label>
          <div class="tint-picker" id="tint-picker">
            <button type="button" class="tint-swatch tint-swatch--auto${myTint ? '' : ' is-active'}"
                    data-tint="" title="${attr(t('settings.appearance.myColour.auto'))}"
                    style="--tint:${personTint(session.uid)}">
              <i data-lucide="wand-2"></i>
            </button>
            ${PERSON_TINTS.map((colour) => `
              <button type="button" class="tint-swatch${colour === myTint ? ' is-active' : ''}"
                      data-tint="${attr(colour)}" style="--tint:${colour}"
                      aria-label="${attr(colour)}" title="${attr(colour)}">
                <i data-lucide="check"></i>
              </button>`).join('')}
          </div>
          <div class="field__hint">${esc(t('settings.appearance.myColour.hint'))}</div>
        </div>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="languages"></i> ${esc(t('settings.language.title'))}</div></div>
        <div class="field">
          <label class="field__label" for="s-lang">${esc(t('settings.language.label'))}</label>
          <select class="select" id="s-lang">
            <option value="ar" ${getLang() === 'ar' ? 'selected' : ''}>${esc(t('settings.language.ar'))}</option>
            <option value="en" ${getLang() === 'en' ? 'selected' : ''}>${esc(t('settings.language.en'))}</option>
          </select>
          <div class="field__hint">${esc(t('settings.language.hint'))}</div>
        </div>
        <div class="kv"><span class="kv__k">${esc(t('settings.timezone'))}</span>
          <span class="kv__v ltr">${esc(TIMEZONE)}</span></div>
        <div class="kv"><span class="kv__k">${esc(t('settings.weekStart'))}</span><span class="kv__v">${esc(t('settings.weekStart.sunday'))}</span></div>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="user"></i> ${esc(t('settings.account.title'))}</div></div>
        <div class="flex gap-3 items-center mb-3">
          ${avatarHTML(session.profile || {}, 'lg')}
          <div>
            <div class="fw-700">${esc(session.profile?.displayName || '')}</div>
            <div class="fs-xs text-muted ltr">@${esc(session.profile?.username || '')}</div>
          </div>
        </div>
        <div class="kv"><span class="kv__k">${esc(t('settings.account.accountType'))}</span>
          <span class="kv__v">${esc(ROLE_LABELS[session.claims?.role] || t('common.employee'))}</span></div>
        <div class="kv"><span class="kv__k">${esc(t('settings.account.titles'))}</span>
          <span class="kv__v">${esc(rolesLabel(session.profile?.roles))}</span></div>
        <div class="kv"><span class="kv__k">${esc(t('settings.account.department'))}</span>
          <span class="kv__v">${esc(departmentsLabel(session.profile || {}))}</span></div>
        <a class="btn btn--secondary btn--block mt-3" href="#/profile">
          <i data-lucide="pencil"></i> ${esc(t('settings.account.editProfile'))}</a>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="key-round"></i> ${esc(t('settings.permissions.title'))}</div></div>
        <div class="tag-list">
          ${isAdmin(session.claims)
            ? `<span class="badge badge--brand">${esc(t('settings.permissions.allPermissions'))}</span>`
            : (session.permissions.map((p) => `<span class="badge">${esc(PERMISSIONS[p]?.ar || p)}</span>`).join('')
               || `<span class="text-muted fs-sm">${esc(t('settings.permissions.none'))}</span>`)}
        </div>
      </div>
    </div>`;

  $('#theme-picker').addEventListener('click', (e) => {
    const button = e.target.closest('[data-theme-choice]');
    if (!button) return;
    setTheme(button.dataset.themeChoice);
    $$('.theme-swatch', host).forEach((swatch) =>
      swatch.classList.toggle('is-active', swatch === button));
  });

  /* The colour this person is drawn in. Unlike the theme it is not a local
     preference — everyone else sees it, so it lives on the profile. */
  $('#tint-picker').addEventListener('click', async (e) => {
    const button = e.target.closest('[data-tint]');
    if (!button) return;

    const chosen = button.dataset.tint;
    const previous = $('.tint-swatch.is-active', host);
    // Marked before the write rather than after: the round trip is long enough
    // that waiting feels like the click missed, and the failure path below puts
    // it back.
    $$('.tint-swatch', host).forEach((swatch) =>
      swatch.classList.toggle('is-active', swatch === button));

    try {
      // Removed rather than stored empty when going back to automatic: the
      // assignment asks whether the field is one of the twelve, and a field
      // that is not there answers that more plainly than an empty string.
      await updateDoc(ref('users', session.uid), {
        tint: chosen || deleteField(),
        updatedAt: ts()
      });
      toastSuccess(t('settings.appearance.myColour.saved'));
    } catch (err) {
      $$('.tint-swatch', host).forEach((swatch) =>
        swatch.classList.toggle('is-active', swatch === previous));
      reportError(err, 'tint');
    }
  });

  $('#s-glass').addEventListener('change', (e) => {
    setGlass(e.target.checked);
    // The dials do nothing while the effect is off, so they are not offered.
    $('#glass-strength').hidden = !e.target.checked;
  });

  // `input` rather than `change`: the surfaces update under the slider as it
  // is dragged, which is the only way to judge a strength worth picking.
  const bindDial = (key) => {
    const slider = $(`#s-glass-${key}`);
    const label = $(`#s-glass-${key}-val`);
    slider.addEventListener('input', () => {
      label.textContent = `${slider.value}%`;
      setGlassStrength({ [key]: slider.value });
    });
  };
  bindDial('panel');
  bindDial('backdrop');

  $('#s-collapsed').addEventListener('change', (e) => {
    try { localStorage.setItem('luma.sidebarCollapsed', e.target.checked ? '1' : '0'); } catch {}
    document.getElementById('app-shell')?.classList.toggle('is-collapsed', e.target.checked);
  });

  $('#s-lang').addEventListener('change', (e) => {
    const next = e.target.value;
    if (next === getLang()) return;
    toastSuccess(t('settings.language.changed'));
    setTimeout(() => setLang(next), 400);
  });
}

/* ---------------------------------------------------------- notifications */

function notificationsTab(host) {
  const prefs = session.profile?.notifPrefs || {};
  const OPTIONS = [
    ['taskAssigned', 'إسناد مهمة جديدة لي'],
    ['taskDue', 'اقتراب موعد تسليم مهمة'],
    ['taskOverdue', 'تأخر مهمة عن موعدها'],
    ['taskComment', 'تعليق جديد على مهامي'],
    ['requestDecision', 'قرار على طلباتي الإدارية'],
    ['requestNew', 'طلب إداري جديد بانتظار قراري'],
    ['chatMessage', 'رسائل الدردشة الخاصة'],
    ['chatMention', 'الإشارة إليّ في الدردشة'],
    ['clientUpdated', 'تحديث بيانات عميل'],
    ['announcement', 'إعلانات الوكالة (عدا العاجلة)']
  ];

  const permission = notifyPermission();

  host.innerHTML = `
    <div class="grid grid-main mt-4">
      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="bell"></i> تفضيلات الإشعارات</div></div>
        <label class="switch" style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;
               border-bottom:1px solid var(--border-soft)">
          <span>
            <span class="fw-700"><i data-lucide="mail" class="icon-sm"></i> إرسال الإشعارات إلى بريدي الإلكتروني</span>
            <span class="fs-xs text-muted ltr" style="display:block">${session.profile?.personalEmail
              ? esc(session.profile.personalEmail)
              : `<span dir="rtl">لا يوجد بريد شخصي في ملفك — أضفه من <a href="#/employees/${attr(session.uid)}">ملفي ← تعديل البيانات</a>.</span>`}</span>
          </span>
          <span style="display:flex;align-items:center">
            <input type="checkbox" data-pref="email" ${prefs.email !== false ? 'checked' : ''}>
            <span class="switch__track"></span>
          </span>
        </label>
        ${OPTIONS.map(([key, label]) => `
          <label class="switch" style="display:flex;justify-content:space-between;padding:10px 0;
                 border-bottom:1px solid var(--border-soft)">
            <span>${esc(label)}</span>
            <span style="display:flex;align-items:center">
              <input type="checkbox" data-pref="${attr(key)}" ${prefs[key] !== false ? 'checked' : ''}>
              <span class="switch__track"></span>
            </span>
          </label>`).join('')}
        <button class="btn btn--primary mt-4" id="save-prefs"><i data-lucide="save"></i> حفظ التفضيلات</button>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="volume-2"></i> صوت التنبيه</div></div>
        <label class="switch" style="display:flex;justify-content:space-between;padding:10px 0">
          <span>تشغيل صوت عند وصول مهمة أو رسالة جديدة</span>
          <span style="display:flex;align-items:center">
            <input type="checkbox" id="s-sound">
            <span class="switch__track"></span>
          </span>
        </label>
        <p class="fs-xs text-muted" style="line-height:1.8">
          الصوت يعمل فقط عندما تكون خارج الموقع (تبويب آخر أو نافذة أخرى) — تماماً مثل واتساب،
          فلا يزعجك وأنت تعمل داخل النظام.
        </p>
        <button class="btn btn--secondary btn--block mt-3" id="s-sound-test">
          <i data-lucide="play"></i> تجربة الصوت
        </button>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="monitor-smartphone"></i> إشعارات المتصفح</div></div>
        <div class="kv"><span class="kv__k">الحالة</span>
          <span class="kv__v" style="color:${
            permission === 'granted' ? 'var(--success)' : permission === 'denied' ? 'var(--warning)' : 'inherit'
          }">${esc(permissionLabel(permission))}</span></div>
        ${permission === 'default'
          ? '<button class="btn btn--primary btn--block mt-3" id="ask-perm"><i data-lucide="bell"></i> تفعيل إشعارات المتصفح</button>' : ''}
        ${permission === 'denied' ? `
          <p class="fs-xs text-muted mt-3" style="line-height:1.9">
            المتصفح هو من يحجبها، ولا يستطيع الموقع إعادة طلب الإذن بعد الحظر.
            لإلغاء الحظر: اضغط أيقونة القفل بجانب عنوان الموقع ← إعدادات الموقع ←
            الإشعارات ← السماح، ثم أعد تحميل الصفحة.
          </p>
          <button class="btn btn--secondary btn--block mt-3" onclick="location.reload()">
            <i data-lucide="rotate-cw"></i> أعدت السماح — حدّث الصفحة
          </button>` : ''}
        <div class="list-divider"></div>
        <div class="kv"><span class="kv__k">Web Push (FCM)</span>
          <span class="kv__v">${FCM_VAPID_KEY ? 'مُعدّ' : 'غير مُعدّ'}</span></div>
        ${FCM_VAPID_KEY && permission === 'granted'
          ? '<button class="btn btn--ghost btn--block mt-3" id="reg-fcm">تسجيل هذا الجهاز للإشعارات</button>' : ''}
      </div>
    </div>`;

  $('#save-prefs').addEventListener('click', async () => {
    const next = {};
    $$('[data-pref]', host).forEach((box) => { next[box.dataset.pref] = box.checked; });
    const button = $('#save-prefs');
    setBusy(button, true);
    try {
      await updateDoc(ref('users', session.uid), { notifPrefs: next, updatedAt: ts() });
      toastSuccess('تم حفظ تفضيلات الإشعارات.');
    } catch (err) { reportError(err, 'notif-prefs'); }
    finally { setBusy(button, false); }
  });

  const soundBox = $('#s-sound');
  if (soundBox) {
    import('./utils/sound.js').then(({ soundEnabled, setSoundEnabled, playNotificationSound }) => {
      soundBox.checked = soundEnabled();
      soundBox.addEventListener('change', () => {
        setSoundEnabled(soundBox.checked);
        if (soundBox.checked) playNotificationSound({ force: true });
        toastSuccess(soundBox.checked ? 'تم تفعيل صوت التنبيه.' : 'تم كتم صوت التنبيه.');
      });
      $('#s-sound-test')?.addEventListener('click', () => playNotificationSound({ force: true }));
    });
  }

  $('#ask-perm')?.addEventListener('click', async () => {
    const result = await requestNotifyPermission();
    if (result === 'granted') toastSuccess('تم تفعيل إشعارات المتصفح.');
    else if (result === 'denied') toastError('تم رفض الإذن. يمكنك السماح به من إعدادات المتصفح.');
    notificationsTab(host);
    refreshIcons(host);
  });

  $('#reg-fcm')?.addEventListener('click', async () => {
    try {
      const { getMessaging, getToken } =
        await import('https://www.gstatic.com/firebasejs/12.17.0/firebase-messaging.js');
      const { app } = await import('./firebase-config.js');
      // Registered here, relative to this page, rather than left to the SDK:
      // its default looks for the worker at the server root, and the system is
      // served from /system/.
      const registration = await navigator.serviceWorker.register('firebase-messaging-sw.js', {
        scope: 'firebase-cloud-messaging-push-scope'
      });
      const token = await getToken(getMessaging(app), {
        vapidKey: FCM_VAPID_KEY, serviceWorkerRegistration: registration
      });
      await callFn('registerPushToken', { token });
      toastSuccess('تم تسجيل الجهاز لاستقبال الإشعارات.');
    } catch (err) {
      reportError(err, 'fcm');
    }
  });
}

/* --------------------------------------------------------------- security */

function securityTab(host) {
  host.innerHTML = `
    <div class="grid grid-main mt-4">
      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="lock"></i> كلمة المرور</div></div>
        <p class="fs-sm text-muted mb-4">
          يُنصح بتغيير كلمة المرور كل 90 يوماً وعدم استخدامها في أي خدمة أخرى.
        </p>
        <button class="btn btn--primary" id="change-pw"><i data-lucide="key-round"></i> تغيير كلمة المرور</button>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="shield-check"></i> حالة الحماية</div></div>
        <div class="kv"><span class="kv__k">App Check</span>
          <span class="kv__v">${APP_CHECK_SITE_KEY
            ? '<span class="badge badge--success">مفعّل</span>'
            : '<span class="badge badge--warning">غير مُعدّ</span>'}</span></div>
        <div class="kv"><span class="kv__k">تشفير النقل</span>
          <span class="kv__v"><span class="badge badge--success">HTTPS / TLS</span></span></div>
        <div class="kv"><span class="kv__k">التشفير عند التخزين</span>
          <span class="kv__v"><span class="badge badge--success">مفعّل (Firebase)</span></span></div>
        <div class="kv"><span class="kv__k">خزنة بيانات العملاء</span>
          <span class="kv__v"><span class="badge badge--success">AES-256-GCM</span></span></div>
        <div class="kv"><span class="kv__k">سجل التدقيق</span>
          <span class="kv__v"><span class="badge badge--success">فعّال</span></span></div>
        <div class="list-divider"></div>
        <p class="fs-xs text-muted">
          لا يتم تخزين كلمات المرور في قاعدة البيانات إطلاقاً — التحقق يتم عبر Firebase Authentication.
        </p>
      </div>
    </div>`;

  $('#change-pw').addEventListener('click', openPasswordModal);
}

export function openPasswordModal() {
  openModal({
    title: 'تغيير كلمة المرور',
    size: 'sm',
    bodyHTML: `
      <div class="field">
        <label class="field__label" for="cp-current">كلمة المرور الحالية</label>
        <input class="input" id="cp-current" type="password" autocomplete="current-password">
      </div>
      <div class="field">
        <label class="field__label" for="cp-new">كلمة المرور الجديدة</label>
        <input class="input" id="cp-new" type="password" autocomplete="new-password">
        <div class="progress mt-2"><div class="progress__bar" id="cp-bar" style="width:0"></div></div>
        <ul class="field__hint" id="cp-rules" style="line-height:1.9;margin-top:8px"></ul>
      </div>
      <div class="field">
        <label class="field__label" for="cp-confirm">تأكيد كلمة المرور</label>
        <input class="input" id="cp-confirm" type="password" autocomplete="new-password">
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="cp-save">حفظ</button>`,
    onMount: (api) => {
      const RULES = [
        [(p) => p.length >= 10, '10 أحرف على الأقل'],
        [(p) => /[a-z]/.test(p), 'حرف إنجليزي صغير'],
        [(p) => /[A-Z]/.test(p), 'حرف إنجليزي كبير'],
        [(p) => /\d/.test(p), 'رقم'],
        [(p) => /[^A-Za-z0-9]/.test(p), 'رمز خاص']
      ];
      const paint = (value) => {
        api.$('#cp-rules').innerHTML = RULES.map(([test, label]) => {
          const ok = test(value);
          return `<li style="color:${ok ? 'var(--success)' : 'var(--text-muted)'}">
            ${ok ? '✓' : '○'} ${esc(label)}</li>`;
        }).join('');
        const score = RULES.filter(([test]) => test(value)).length;
        const bar = api.$('#cp-bar');
        bar.style.width = `${(score / RULES.length) * 100}%`;
        bar.className = 'progress__bar' + (score <= 2 ? ' progress__bar--danger'
          : score === RULES.length ? ' progress__bar--success' : '');
      };
      paint('');
      api.$('#cp-new').addEventListener('input', (e) => paint(e.target.value));

      api.$('#cp-save').addEventListener('click', async () => {
        const current = api.$('#cp-current').value;
        const next = api.$('#cp-new').value;
        const confirmValue = api.$('#cp-confirm').value;

        const policy = checkPassword(next);
        if (!policy.ok) return toastError(policy.issues[0]);
        if (next !== confirmValue) return toastError('كلمتا المرور غير متطابقتين.');

        const button = api.$('#cp-save');
        setBusy(button, true);
        try {
          await changeOwnPassword(current, next);
          toastSuccess('تم تغيير كلمة المرور.');
          api.close();
        } catch (err) { reportError(err, 'change-password'); }
        finally { setBusy(button, false); }
      });
    }
  });
}

/* ------------------------------------------------------ permission matrix */

async function permissionsTab(host, unsubs) {
  host.innerHTML = `
    <div class="security-note mt-4">
      <i data-lucide="shield-alert"></i>
      <div>
        تعديل الصلاحيات ينعكس على الموظف عبر Firebase custom claims، ويُطبَّق فعلياً على
        قواعد الأمان في الخادم — إخفاء زر في الواجهة ليس حماية بحد ذاته.
      </div>
    </div>

    <div class="card mt-4">
      <div class="card__head">
        <div class="card__title"><i data-lucide="key-round"></i> مصفوفة الصلاحيات</div>
        <div class="flex gap-2">
          <input class="input" id="pm-search" placeholder="بحث عن موظف…" style="min-height:34px;width:200px">
          <button class="btn btn--primary btn--sm" id="pm-save"><i data-lucide="save"></i> حفظ التغييرات</button>
        </div>
      </div>
      <div class="table-wrap" style="max-height:70vh">
        <table class="perm-matrix" id="pm-table">
          <thead><tr><th>الصلاحية</th></tr></thead>
          <tbody><tr><td>جارٍ التحميل…</td></tr></tbody>
        </table>
      </div>
    </div>`;

  refreshIcons(host);

  const directory = (await getDirectory().catch(() => [])).filter((u) => u.status !== 'disabled');
  const changed = new Map();   // uid -> Set(permission names)

  const state = new Map(directory.map((u) => [
    u.id,
    new Set(Object.entries(PERMISSIONS)
      .filter(([, meta]) => (u.perms || []).includes(meta.code))
      .map(([name]) => name))
  ]));

  const build = (filterTerm = '') => {
    const people = directory.filter((u) =>
      !filterTerm || u.displayName.toLowerCase().includes(filterTerm.toLowerCase()));

    const table = $('#pm-table');
    table.querySelector('thead').innerHTML = `
      <tr>
        <th style="min-width:220px">الصلاحية</th>
        ${people.map((u) => `
          <th style="text-align:center;min-width:88px">
            <div class="fs-2xs">${esc(u.displayName.split(' ')[0])}</div>
            <div class="fs-2xs text-muted">${esc(ROLE_LABELS[u.accountRole] || '')}</div>
          </th>`).join('')}
      </tr>`;

    table.querySelector('tbody').innerHTML = Object.entries(PERMISSION_GROUPS).map(([groupKey, groupLabel]) => `
      <tr class="perm-group"><td colspan="${people.length + 1}">${esc(groupLabel)}</td></tr>
      ${Object.entries(PERMISSIONS).filter(([, m]) => m.group === groupKey).map(([name, meta]) => `
        <tr>
          <td>${esc(meta.ar)}<div class="fs-2xs text-muted ltr">${esc(name)}</div></td>
          ${people.map((u) => {
            const isAdminAccount = u.accountRole === 'admin';
            return `<td style="text-align:center">
              <input type="checkbox" data-uid="${attr(u.id)}" data-perm="${attr(name)}"
                ${isAdminAccount || state.get(u.id)?.has(name) ? 'checked' : ''}
                ${isAdminAccount ? 'disabled title="مدير النظام يملك كل الصلاحيات"' : ''}>
            </td>`;
          }).join('')}
        </tr>`).join('')}`).join('');

    $$('[data-perm]', table).forEach((box) => box.addEventListener('change', () => {
      const uid = box.dataset.uid;
      const set = state.get(uid);
      if (box.checked) set.add(box.dataset.perm);
      else set.delete(box.dataset.perm);
      changed.set(uid, set);
      $('#pm-save').classList.add('is-dirty');
    }));
  };

  build();
  $('#pm-search').addEventListener('input', debounce((e) => build(e.target.value), 250));

  $('#pm-save').addEventListener('click', async () => {
    if (!changed.size) return toastError('لا توجد تغييرات للحفظ.');
    const ok = await confirmDialog({
      title: 'حفظ الصلاحيات',
      message: `سيتم تحديث صلاحيات ${changed.size} موظف. ستُطبَّق خلال دقيقة على أكثر تقدير.`,
      confirmText: 'حفظ'
    });
    if (!ok) return;

    const button = $('#pm-save');
    setBusy(button, true);
    try {
      for (const [uid, perms] of changed.entries()) {
        const user = directory.find((u) => u.id === uid);
        await callFn('updateEmployeeAccess', {
          uid,
          roles: user?.roles || [],
          accountRole: user?.accountRole || 'employee',
          permissions: [...perms]
        });
      }
      changed.clear();
      toastSuccess('تم حفظ الصلاحيات.');
    } catch (err) {
      reportError(err, 'permissions-save');
    } finally {
      setBusy(button, false);
    }
  });
}

/* -------------------------------------------------------------- audit log */

function auditTab(host, unsubs) {
  host.innerHTML = `
    <div class="card mt-4">
      <div class="card__head">
        <div class="card__title"><i data-lucide="scroll-text"></i> سجل التدقيق</div>
        <span class="card__sub">سجل غير قابل للتعديل — يُكتب من الخادم فقط</span>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>الوقت</th><th>المنفّذ</th><th>الإجراء</th><th>السجل</th><th>تفاصيل</th></tr></thead>
          <tbody id="audit-rows">
            <tr><td colspan="5"><div class="skeleton skeleton--row"></div></td></tr>
          </tbody>
        </table>
      </div>
    </div>`;
  refreshIcons(host);

  const ACTIONS = {
    'employee.create': 'إنشاء حساب موظف',
    'employee.access': 'تعديل الصلاحيات',
    'employee.status': 'تغيير حالة الحساب',
    'employee.password_reset': 'إعادة تعيين كلمة المرور',
    'employee.salary': 'تعديل الراتب',
    'employee.banking': 'تعديل البيانات البنكية',
    'employee.leave': 'تعديل رصيد الإجازات',
    'employee.delete': 'حذف موظف نهائياً',
    'client.delete': 'حذف عميل نهائياً',
    'request.delete': 'حذف طلب نهائياً',
    'vault.add': 'إضافة بيانات دخول',
    'vault.update': 'تعديل بيانات دخول',
    'vault.delete': 'حذف بيانات دخول',
    'vault.reveal': 'عرض بيانات دخول',
    'request.decide': 'قرار على طلب',
    'auth.password_changed': 'تغيير كلمة المرور',
    'auth.login_locked': 'إيقاف مؤقت بعد محاولات فاشلة'
  };

  unsubs.push(onSnapshot(
    query(col('auditLogs'), orderBy('at', 'desc'), limit(200)),
    async (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const actors = await getUsers([...new Set(rows.map((r) => r.actorId).filter(Boolean))]);
      const byId = Object.fromEntries(actors.map((u) => [u.id, u]));
      const node = $('#audit-rows');
      if (!node) return;
      node.innerHTML = rows.length ? rows.map((r) => `
        <tr>
          <td class="num" style="white-space:nowrap">${esc(formatDateTime(r.at))}</td>
          <td class="is-strong">${esc(byId[r.actorId]?.displayName || r.actorName || '—')}</td>
          <td>${esc(ACTIONS[r.action] || r.action)}</td>
          <td class="fs-xs ltr">${esc(r.targetId || '—')}</td>
          <td class="fs-xs text-muted">${esc(summarizeMeta(r.meta))}</td>
        </tr>`).join('')
        : '<tr><td colspan="5">لا توجد سجلات بعد.</td></tr>';
    },
    (err) => {
      $('#audit-rows').innerHTML =
        `<tr><td colspan="5">${esc(err.message)}</td></tr>`;
    }
  ));
}

/**
 * Only the first few fields fit in the column, so the ones that explain a
 * failure are pulled to the front. `error` used to sit fifth and was cut off
 * every time — which made the audit trail silent about exactly the entries
 * someone opens it to investigate.
 */
const META_FIRST = ['error', 'reason', 'success'];

function summarizeMeta(meta) {
  if (!meta || typeof meta !== 'object') return '—';
  const entries = Object.entries(meta)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object');
  const rank = ([k]) => {
    const i = META_FIRST.indexOf(k);
    return i === -1 ? META_FIRST.length : i;
  };
  return entries
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, 4)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ') || '—';
}

/* ----------------------------------------------------------------- system */

/* ------------------------------------------------------------- AI provider */

/**
 * Which assistant answers you.
 *
 * Two levels, and everyone sees both. Anyone may pick their own provider from
 * their own account — it changes only their own questions, so it needs no
 * permission and cannot affect a colleague. Whoever does not pick gets the
 * company default, which stays behind `settings.manage` because it does apply
 * to everyone.
 *
 * No key is ever entered here. Keys are environment variables on the server;
 * what is saved is a provider name and a model name.
 */
async function aiTab(host) {
  host.innerHTML = '<div class="skeleton skeleton--row"></div>';

  let config;
  try {
    config = await callFn('getAIConfig', {});
  } catch (err) {
    mount(host, emptyState({
      icon: 'plug-zap', title: 'تعذّر قراءة إعدادات المساعد الذكي', text: err?.message || ''
    }));
    return;
  }

  const { providers, current, company, canManage } = config;
  const ready = providers.filter((p) => p.configured);
  // Drawing is a different capability from conversing — a provider can answer
  // without having an image model, so this list is not the same as `ready`.
  const drawers = providers.filter((p) => p.images);
  let myDrawer = current.imageProvider || '';
  let myImageModel = current.imageModel || '';
  let coDrawer = company.imageProvider || '';
  let coImageModel = company.imageModel || '';

  /**
   * The image models a provider offers, plus a free-text escape.
   *
   * Same shape as the conversation model picker, and free-text for the same
   * reason: vendors ship models faster than this catalog is updated, and an
   * operator who knows the exact name should not wait for a deploy.
   */
  const imageModelSelect = (id, providerId, chosen) => {
    const entry = drawers.find((p) => p.id === providerId);
    const list = entry?.imageModels || [];
    const value = chosen || entry?.defaultImageModel || '';
    const known = list.some((m) => m.id === value);
    return `
      <div class="field mt-3">
        <label class="field__label" for="${id}">نموذج الصور</label>
        <select class="select" id="${id}">
          ${list.map((m) => `
            <option value="${attr(m.id)}" ${value === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}
          <option value="__custom__" ${known ? '' : 'selected'}>أخرى — اكتب الاسم يدوياً</option>
        </select>
      </div>
      <div class="field" id="${id}-custom-field" ${known ? 'hidden' : ''}>
        <label class="field__label" for="${id}-custom">اسم النموذج</label>
        <input class="input ltr" id="${id}-custom" maxlength="80"
               value="${attr(value)}" placeholder="مثال: dall-e-3">
      </div>`;
  };
  const labelOf = (id) => providers.find((p) => p.id === id)?.label || id;

  /* ------------------------------------------------------------ my choice */
  // '' means "follow the company default" rather than any particular vendor.
  let mine = current.source === 'personal' ? current.provider : '';
  const myModels = {};
  providers.forEach((p) => {
    myModels[p.id] = p.id === current.provider ? current.model : p.defaultModel;
  });

  /* --------------------------------------------------------- company pick */
  let theirs = company.provider;
  const theirModels = {};
  providers.forEach((p) => {
    theirModels[p.id] = p.id === company.provider ? company.model : p.defaultModel;
  });

  const cardHTML = (p, selectedId, enabled) => `
    <button type="button"
            class="provider-card${p.id === selectedId ? ' is-on' : ''}${p.configured && enabled ? '' : ' is-disabled'}"
            data-pick="${attr(p.id)}" ${p.configured && enabled ? '' : 'disabled'}>
      <span class="provider-card__name">${esc(p.label)}</span>
      <span class="provider-card__vendor">${esc(p.vendor)}</span>
      <span class="provider-card__state">
        ${p.configured
          ? '<i data-lucide="check-circle-2" class="icon-sm"></i> جاهز'
          : `<i data-lucide="key-round" class="icon-sm"></i> ${esc(p.envKey)} غير مضبوط`}
      </span>
    </button>`;

  const modelSelect = (id, providerId, models, chosenModel) => {
    const entry = providers.find((p) => p.id === providerId);
    const known = (entry?.models || []).some((m) => m.id === chosenModel);
    return `
      <div class="field mt-3">
        <label class="field__label" for="${id}">النموذج</label>
        <select class="select" id="${id}">
          ${(entry?.models || []).map((m) => `
            <option value="${attr(m.id)}" ${chosenModel === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}
          <option value="__custom__" ${known ? '' : 'selected'}>أخرى — اكتب الاسم يدوياً</option>
        </select>
      </div>
      <div class="field" id="${id}-custom-field" hidden>
        <label class="field__label" for="${id}-custom">اسم النموذج</label>
        <input class="input ltr" id="${id}-custom" maxlength="80"
               value="${attr(chosenModel || '')}" placeholder="مثال: gpt-4o">
      </div>`;
  };

  const paint = () => {
    host.innerHTML = `
      <div class="grid grid-2 mt-4">

        <div class="card">
          <div class="card__head"><div class="card__title">
            <i data-lucide="user-round-cog"></i> المساعد الخاص بك
          </div></div>

          ${current.fellBack ? `
          <div class="notice notice--warn mb-3">
            <i data-lucide="triangle-alert"></i>
            المزوّد المحفوظ لا يملك مفتاحاً على الخادم، فيُستخدم
            <strong>${esc(labelOf(current.provider))}</strong> بدلاً منه.
          </div>` : ''}

          <p class="fs-sm text-secondary mb-3">
            يخصّك وحدك — لا يؤثر على بقية الفريق.
          </p>

          <div class="provider-picker" id="my-picker">
            <button type="button" class="provider-card${mine === '' ? ' is-on' : ''}" data-pick="">
              <span class="provider-card__name">افتراضي الشركة</span>
              <span class="provider-card__vendor">${esc(labelOf(company.provider))}</span>
              <span class="provider-card__state">
                <i data-lucide="building-2" class="icon-sm"></i> يتبع إعداد الوكالة
              </span>
            </button>
            ${ready.map((p) => cardHTML(p, mine, true)).join('')}
          </div>

          ${mine ? modelSelect('my-model', mine, myModels, myModels[mine]) : ''}

          <button class="btn btn--primary mt-3" id="my-save">
            <i data-lucide="save"></i> حفظ اختياري
          </button>

          ${drawers.length ? `
            <div class="list-divider"></div>
            <div class="field__label mb-2">
              <i data-lucide="image" class="icon-sm"></i> مزوّد توليد الصور
            </div>
            <p class="fs-2xs text-muted mb-2">
              حصة منفصلة عن المحادثة — إن نفدت حصة أحدهما، بدّل هنا.
            </p>
            <div class="provider-picker" id="drawer-picker">
              <button type="button" class="provider-card${myDrawer === '' ? ' is-on' : ''}" data-drawer="">
                <span class="provider-card__name">تلقائي</span>
                <span class="provider-card__vendor">الأسرع المتاح</span>
                <span class="provider-card__state">
                  <i data-lucide="zap" class="icon-sm"></i> يختاره النظام
                </span>
              </button>
              ${drawers.map((p) => `
                <button type="button" class="provider-card${p.id === myDrawer ? ' is-on' : ''}"
                        data-drawer="${attr(p.id)}">
                  <span class="provider-card__name">${esc(p.label)}</span>
                  <span class="provider-card__vendor">${esc(p.vendor)}</span>
                  <span class="provider-card__state">
                    <i data-lucide="check-circle-2" class="icon-sm"></i> جاهز
                  </span>
                </button>`).join('')}
            </div>
            ${myDrawer ? imageModelSelect('my-img-model', myDrawer, myImageModel) : ''}` : ''}
        </div>

        <div class="card">
          <div class="card__head"><div class="card__title">
            <i data-lucide="building-2"></i> افتراضي الشركة
          </div></div>
          <p class="fs-sm text-secondary mb-3">
            يُستخدم لكل من لم يختر مزوّداً خاصاً به.
          </p>

          <div class="provider-picker" id="co-picker">
            ${providers.map((p) => cardHTML(p, theirs, canManage)).join('')}
          </div>

          ${canManage ? `
            ${modelSelect('co-model', theirs, theirModels, theirModels[theirs])}
            <button class="btn btn--secondary mt-3" id="co-save">
              <i data-lucide="save"></i> حفظ الافتراضي
            </button>` : `
            <div class="field__hint mt-3">
              <i data-lucide="lock" class="icon-sm"></i>
              تغيير افتراضي الشركة يحتاج صلاحية «إدارة إعدادات النظام».
            </div>`}

          ${drawers.length ? `
            <div class="list-divider"></div>
            <div class="field__label mb-2">
              <i data-lucide="image" class="icon-sm"></i> توليد الصور — افتراضي الشركة
            </div>
            <p class="fs-2xs text-muted mb-2">
              لكل من لم يختر مزوّد صور خاصاً به.
            </p>
            <div class="provider-picker" id="co-drawer-picker">
              <button type="button" class="provider-card${coDrawer === '' ? ' is-on' : ''}${canManage ? '' : ' is-disabled'}"
                      data-co-drawer="" ${canManage ? '' : 'disabled'}>
                <span class="provider-card__name">تلقائي</span>
                <span class="provider-card__vendor">الأسرع المتاح</span>
                <span class="provider-card__state">
                  <i data-lucide="zap" class="icon-sm"></i> يختاره النظام
                </span>
              </button>
              ${drawers.map((p) => `
                <button type="button"
                        class="provider-card${p.id === coDrawer ? ' is-on' : ''}${canManage ? '' : ' is-disabled'}"
                        data-co-drawer="${attr(p.id)}" ${canManage ? '' : 'disabled'}>
                  <span class="provider-card__name">${esc(p.label)}</span>
                  <span class="provider-card__vendor">${esc(p.vendor)}</span>
                  <span class="provider-card__state">
                    <i data-lucide="check-circle-2" class="icon-sm"></i> جاهز
                  </span>
                </button>`).join('')}
            </div>
            ${canManage && coDrawer ? imageModelSelect('co-img-model', coDrawer, coImageModel) : ''}` : ''}
        </div>

        <div class="card">
          <div class="card__head"><div class="card__title">
            <i data-lucide="shield-check"></i> أين تُحفظ المفاتيح
          </div></div>
          <p class="fs-sm text-secondary">
            مفاتيح المزوّدين ليست جزءاً من هذه الإعدادات ولا تُحفظ في قاعدة البيانات.
            كل مفتاح متغيّر بيئة على الخادم، وما يُحفظ هنا هو اسم المزوّد واسم النموذج فقط.
          </p>
          <div class="list-divider"></div>
          ${providers.map((p) => `
            <div class="kv">
              <span class="kv__k">${esc(p.label)}</span>
              <span class="kv__v ltr fs-xs">${esc(p.envKey)}</span>
            </div>`).join('')}
          <p class="fs-xs text-muted mt-2">
            لإضافة مفتاح: أضف المتغيّر في إعدادات Vercel ‏(Environment Variables) ثم أعد النشر — سيظهر المزوّد جاهزاً هنا.
          </p>
        </div>
      </div>`;

    refreshIcons(host);
    wireModel('my-model', mine, myModels);
    wireModel('co-model', theirs, theirModels);

    wireModel('my-img-model', myDrawer, { [myDrawer]: myImageModel });
    wireModel('co-img-model', coDrawer, { [coDrawer]: coImageModel });

    /**
     * Switching provider saves immediately with that provider's current model;
     * changing only the model saves the pair again. One path either way, so a
     * model chosen without re-picking the provider is not silently dropped.
     */
    const saveDrawer = async ({ callable, provider, modelFieldId, onSaved, message }) => {
      try {
        // No field id means the provider is changing, so its model comes from
        // the server's default rather than from the box on screen — which is
        // still showing the *previous* provider's model.
        const model = provider && modelFieldId ? readModel(modelFieldId, '') : '';
        const saved = await callFn(callable,
          provider ? { provider, ...(model ? { model } : {}) } : {});
        onSaved(saved);
        paint();
        toastSuccess(message(saved));
      } catch (err) {
        toastError(err?.message || 'تعذّر حفظ الاختيار.');
      }
    };

    $$('#drawer-picker [data-drawer]', host).forEach((card) => {
      card.addEventListener('click', () => saveDrawer({
        callable: 'setMyImageProvider',
        provider: card.dataset.drawer,
        // A different provider means its own model, not the one on screen.
        modelFieldId: card.dataset.drawer === myDrawer ? 'my-img-model' : '',
        onSaved: (s) => {
          myDrawer = s.provider || '';
          myImageModel = s.model || '';
          current.imageProvider = myDrawer;
          current.imageModel = myImageModel;
        },
        message: (s) => (s.provider
          ? `ستُرسم صورك بواسطة ${labelOf(s.provider)}.`
          : 'يختار النظام مزوّد الصور تلقائياً.')
      }));
    });

    $('#my-img-model', host)?.addEventListener('change', () => saveDrawer({
      callable: 'setMyImageProvider',
      provider: myDrawer,
      modelFieldId: 'my-img-model',
      onSaved: (s) => { myImageModel = s.model || ''; current.imageModel = myImageModel; },
      message: (s) => `نموذج صورك الآن ${s.model}.`
    }));

    if (canManage) {
      $$('#co-drawer-picker [data-co-drawer]', host).forEach((card) => {
        card.addEventListener('click', () => saveDrawer({
          callable: 'setCompanyImageProvider',
          provider: card.dataset.coDrawer,
          modelFieldId: card.dataset.coDrawer === coDrawer ? 'co-img-model' : '',
          onSaved: (s) => {
            coDrawer = s.provider || '';
            coImageModel = s.model || '';
            company.imageProvider = coDrawer;
            company.imageModel = coImageModel;
          },
          message: (s) => (s.provider
            ? `افتراضي صور الشركة الآن ${labelOf(s.provider)}.`
            : 'يختار النظام مزوّد صور الشركة تلقائياً.')
        }));
      });

      $('#co-img-model', host)?.addEventListener('change', () => saveDrawer({
        callable: 'setCompanyImageProvider',
        provider: coDrawer,
        modelFieldId: 'co-img-model',
        onSaved: (s) => { coImageModel = s.model || ''; company.imageModel = coImageModel; },
        message: (s) => `نموذج صور الشركة الآن ${s.model}.`
      }));
    }

    $$('#my-picker [data-pick]', host).forEach((card) => {
      card.addEventListener('click', () => { mine = card.dataset.pick; paint(); });
    });
    if (canManage) {
      $$('#co-picker [data-pick]', host).forEach((card) => {
        card.addEventListener('click', () => { theirs = card.dataset.pick; paint(); });
      });
    }

    $('#my-save', host)?.addEventListener('click', async () => {
      const button = $('#my-save', host);
      setBusy(button, true);
      try {
        const saved = await callFn('setMyAIProvider', mine
          ? { provider: mine, model: readModel('my-model', myModels[mine]) }
          : {});
        current.source = saved.source;
        current.provider = saved.provider || company.provider;
        current.fellBack = false;
        if (saved.provider) myModels[saved.provider] = saved.model;
        toastSuccess(saved.provider
          ? `مساعدك الآن ${labelOf(saved.provider)}.`
          : 'تتبع الآن افتراضي الشركة.');
      } catch (err) {
        toastError(err?.message || 'تعذّر حفظ اختيارك.');
      } finally { setBusy(button, false); }
    });

    $('#co-save', host)?.addEventListener('click', async () => {
      const button = $('#co-save', host);
      setBusy(button, true);
      try {
        const saved = await callFn('setAIConfig', {
          provider: theirs, model: readModel('co-model', theirModels[theirs])
        });
        company.provider = saved.provider;
        company.model = saved.model;
        theirModels[saved.provider] = saved.model;
        toastSuccess(`افتراضي الشركة الآن ${labelOf(saved.provider)}.`);
      } catch (err) {
        toastError(err?.message || 'تعذّر حفظ الإعدادات.');
      } finally { setBusy(button, false); }
    });
  };

  /** Reveals the free-text box only when "أخرى" is picked. */
  function wireModel(id, providerId, store) {
    const select = $(`#${id}`, host);
    if (!select) return;
    const field = $(`#${id}-custom-field`, host);
    const sync = () => { field.hidden = select.value !== '__custom__'; };
    sync();
    select.addEventListener('change', () => {
      if (select.value !== '__custom__') store[providerId] = select.value;
      sync();
    });
  }

  function readModel(id, fallback) {
    const select = $(`#${id}`, host);
    if (!select) return fallback;
    return select.value === '__custom__'
      ? ($(`#${id}-custom`, host)?.value.trim() || fallback)
      : select.value;
  }

  paint();
}


async function systemTab(host) {
  host.innerHTML = `
    <div class="grid grid-2 mt-4">
      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="building"></i> بيانات الوكالة</div></div>
        <div class="field">
          <label class="field__label" for="sys-name">اسم الوكالة</label>
          <input class="input" id="sys-name" value="وكالة لوما">
        </div>
        <div class="field">
          <label class="field__label" for="sys-quota">رصيد الإجازات السنوي الافتراضي</label>
          <input class="input ltr" id="sys-quota" type="number" min="0" max="60" value="14">
        </div>
        <div class="field">
          <label class="field__label" for="sys-break">الحد اليومي لمدة الاستراحات (دقيقة)</label>
          <input class="input ltr" id="sys-break" type="number" min="0" max="240" value="60">
        </div>
        <div class="field">
          <label class="field__label" for="sys-workday">ساعات العمل اليومية</label>
          <input class="input ltr" id="sys-workday" type="number" min="1" max="16" value="8">
        </div>
        <button class="btn btn--primary" id="sys-save"><i data-lucide="save"></i> حفظ الإعدادات</button>
      </div>

      <div class="card">
        <div class="card__head"><div class="card__title"><i data-lucide="info"></i> معلومات النظام</div></div>
        <div class="kv"><span class="kv__k">مشروع Firebase</span><span class="kv__v ltr">luma-web-d3550</span></div>
        <div class="kv"><span class="kv__k">المنطقة الزمنية</span><span class="kv__v ltr">${esc(TIMEZONE)}</span></div>
        <div class="kv"><span class="kv__k">إصدار الواجهة</span><span class="kv__v ltr">1.0.0</span></div>
        <div class="kv"><span class="kv__k">App Check</span>
          <span class="kv__v">${APP_CHECK_SITE_KEY ? 'مفعّل' : 'غير مُعدّ'}</span></div>
        <div class="list-divider"></div>
        <p class="fs-xs text-muted">
          مفاتيح التشفير وحسابات الخدمة محفوظة في Google Secret Manager ولا توجد في كود الواجهة.
        </p>
      </div>
    </div>

    <div class="card mt-4">
      <div class="card__head">
        <div class="card__title"><i data-lucide="stamp"></i> بيانات المستندات الرسمية</div>
      </div>
      <p class="fs-sm text-muted mb-3">
        ما يُطبع في رأس الفواتير وعروض الأسعار والعقود وتذييلها. الحقل الفارغ يأخذ القيمة الظاهرة فيه.
      </p>
      <div class="form-grid">
        ${LETTERHEAD_FIELDS.map(([key, label, ltr]) => `
          <div class="field">
            <label class="field__label" for="lh-${key}">${esc(label)}</label>
            <input class="input${ltr ? ' ltr' : ''}" id="lh-${key}" maxlength="200"
                   placeholder="${attr(COMPANY_DEFAULTS[key] || '')}">
          </div>`).join('')}
      </div>

      <div class="field mt-2">
        <label class="field__label">الموقّعون على عروض الأسعار</label>
        <div class="fs-xs text-muted" style="margin-bottom:var(--sp-2)">يظهر كل منهم بجانب توقيع العميل أسفل العرض.</div>
        ${[0, 1, 2].map((i) => `
          <div class="form-grid" style="margin-bottom:var(--sp-2)">
            <input class="input" data-sign-role="${i}" maxlength="80" placeholder="${i === 0 ? 'مدير المبيعات' : i === 1 ? 'المدير التنفيذي' : 'الصفة'}">
            <input class="input" data-sign-name="${i}" maxlength="120" placeholder="الاسم">
          </div>`).join('')}
      </div>

      <button class="btn btn--primary" id="lh-save"><i data-lucide="save"></i> حفظ بيانات المستندات</button>
    </div>`;

  let settings = null;
  try {
    settings = await getOne('settings', 'app');
    if (settings) {
      $('#sys-name').value = settings.agencyName || 'وكالة لوما';
      $('#sys-quota').value = settings.defaultLeaveQuota ?? 14;
      $('#sys-break').value = settings.dailyBreakLimitMin ?? 60;
      $('#sys-workday').value = settings.workdayHours ?? 8;
    }
  } catch { /* first run — defaults stay */ }

  $('#sys-save').addEventListener('click', async () => {
    const button = $('#sys-save');
    setBusy(button, true);
    try {
      await setDoc(ref('settings', 'app'), {
        agencyName: $('#sys-name').value.trim().slice(0, 120),
        defaultLeaveQuota: Number($('#sys-quota').value) || 14,
        dailyBreakLimitMin: Number($('#sys-break').value) || 60,
        workdayHours: Number($('#sys-workday').value) || 8,
        updatedAt: ts(),
        updatedBy: session.uid
      }, { merge: true });
      toastSuccess('تم حفظ إعدادات النظام.');
    } catch (err) { reportError(err, 'system-settings'); }
    finally { setBusy(button, false); }
  });

  /* letterhead */
  const letterhead = settings?.letterhead || {};
  LETTERHEAD_FIELDS.forEach(([key]) => { $(`#lh-${key}`).value = letterhead[key] || ''; });
  (letterhead.signatories || []).slice(0, 3).forEach((s, i) => {
    $(`[data-sign-role="${i}"]`).value = s.role || '';
    $(`[data-sign-name="${i}"]`).value = s.name || '';
  });

  $('#lh-save').addEventListener('click', async () => {
    const button = $('#lh-save');
    const next = Object.fromEntries(LETTERHEAD_FIELDS.map(([key]) =>
      [key, $(`#lh-${key}`).value.trim().slice(0, 200)]));
    next.signatories = [0, 1, 2]
      .map((i) => ({
        role: $(`[data-sign-role="${i}"]`).value.trim().slice(0, 80),
        name: $(`[data-sign-name="${i}"]`).value.trim().slice(0, 120)
      }))
      .filter((s) => s.role || s.name);

    setBusy(button, true);
    try {
      await setDoc(ref('settings', 'app'), {
        letterhead: next,
        updatedAt: ts(),
        updatedBy: session.uid
      }, { merge: true });
      await primeCompanyProfile(true);
      toastSuccess('تم حفظ بيانات المستندات الرسمية.');
    } catch (err) { reportError(err, 'letterhead'); }
    finally { setBusy(button, false); }
  });
}

/** [key, label, left-to-right] — the letterhead's editable lines, in form order. */
const LETTERHEAD_FIELDS = [
  ['agencyName', 'الاسم التجاري'],
  ['legalName', 'الاسم القانوني للشركة'],
  ['address', 'العنوان'],
  ['city', 'المدينة (لمحكمة العقود)'],
  ['phone', 'الهاتف', true],
  ['email', 'البريد الإلكتروني', true],
  ['website', 'الموقع الإلكتروني', true],
  ['tagline', 'شعار التذييل'],
  ['representativeName', 'ممثل الشركة في عقود العمل'],
  ['representativeTitle', 'صفة الممثل'],
  ['bankName', 'البنك'],
  ['iban', 'رقم الآيبان (IBAN)', true],
  ['cliq', 'اسم CliQ', true]
];
