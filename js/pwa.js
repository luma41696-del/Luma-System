/**
 * Installing the site on a phone — it stays a website, just one that opens
 * from the home screen in its own window, like an app.
 *
 *   • registers sw.js (network first; see that file)
 *   • keeps the browser's install prompt for when someone asks for it
 *   • offers it: a card on phones until installed or dismissed, and an item
 *     in the profile menu. iPhones have no prompt, so they get the two steps
 *     to do it from Safari's share sheet instead.
 */

import { esc, refreshIcons } from './utils/dom.js';
import { openModal } from './utils/modal.js';

let deferredPrompt = null;
const listeners = new Set();
const DISMISS_KEY = 'luma.installDismissedAt';
const DISMISS_FOR = 14 * 24 * 60 * 60 * 1000;

const notify = () => listeners.forEach((fn) => { try { fn(); } catch {} });

export const isStandalone = () =>
  window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;

export const isIos = () =>
  /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const isPhone = () => window.matchMedia?.('(max-width: 900px) and (pointer: coarse)').matches;

/** Worth offering: not installed already, and either a prompt is waiting or it is a phone. */
export function canOfferInstall() {
  if (isStandalone()) return false;
  return !!deferredPrompt || isIos() || isPhone();
}

export function onInstallChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function initPwa() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((err) => console.warn('[luma] sw', err?.message || err));
    }, { once: true });
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    hideInstallCard();
    notify();
  });

  // The card waits until the page has settled, so it is not the first thing seen.
  setTimeout(maybeShowInstallCard, 4000);
}

/** Ask to install: the browser's own dialog where there is one, the steps where not. */
export async function promptInstall() {
  if (deferredPrompt) {
    const prompt = deferredPrompt;
    deferredPrompt = null;
    prompt.prompt();
    const choice = await prompt.userChoice.catch(() => null);
    notify();
    if (choice?.outcome === 'accepted') hideInstallCard();
    return choice?.outcome === 'accepted';
  }
  openInstallSteps();
  return false;
}

function openInstallSteps() {
  const ios = isIos();
  const steps = ios
    ? [
      ['share', 'افتح الموقع في <strong>Safari</strong> واضغط زر <strong>المشاركة</strong> أسفل الشاشة.'],
      ['square-plus', 'اختر <strong>«إضافة إلى الشاشة الرئيسية»</strong> ثم <strong>إضافة</strong>.']
    ]
    : [
      ['more-vertical', 'افتح قائمة المتصفح <strong>⋮</strong> أعلى الشاشة.'],
      ['smartphone', 'اختر <strong>«تثبيت التطبيق»</strong> أو <strong>«إضافة إلى الشاشة الرئيسية»</strong>.']
    ];
  openModal({
    title: 'ثبّت لوما على هاتفك',
    size: 'sm',
    bodyHTML: `
      <div class="install-steps">
        <img src="assets/pwa/icon-192.png" alt="" class="install-steps__icon" width="72" height="72">
        <p class="text-muted fs-sm">تفتح من الشاشة الرئيسية بنافذتها الخاصة، وتبقى موقعاً يُحدَّث تلقائياً.</p>
        <ol class="install-steps__list">
          ${steps.map(([icon, text], i) => `
            <li><span class="install-steps__num num">${i + 1}</span>
              <i data-lucide="${icon}"></i><span>${text}</span></li>`).join('')}
        </ol>
      </div>`,
    footerHTML: '<button class="btn btn--primary" data-modal-close>تم</button>',
    onMount: (api) => refreshIcons(api.root)
  });
}

/* -------------------------------------------------------------- the card */

function dismissedRecently() {
  try { return Date.now() - Number(localStorage.getItem(DISMISS_KEY) || 0) < DISMISS_FOR; } catch { return false; }
}

function hideInstallCard() {
  document.getElementById('install-card')?.remove();
}

function maybeShowInstallCard() {
  if (!isPhone() || !canOfferInstall() || dismissedRecently() || document.getElementById('install-card')) return;
  const card = document.createElement('div');
  card.className = 'install-card';
  card.id = 'install-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'تثبيت لوما على الهاتف');
  card.innerHTML = `
    <img src="assets/pwa/icon-192.png" alt="" class="install-card__icon" width="44" height="44">
    <div class="install-card__text">
      <strong>${esc('ثبّت لوما على هاتفك')}</strong>
      <span>${esc('افتحها من الشاشة الرئيسية بضغطة، مثل التطبيق.')}</span>
    </div>
    <button class="btn btn--primary btn--sm" data-install>تثبيت</button>
    <button class="icon-btn install-card__close" data-dismiss aria-label="إخفاء"><i data-lucide="x"></i></button>`;
  document.body.appendChild(card);
  refreshIcons(card);
  requestAnimationFrame(() => card.classList.add('is-in'));

  card.querySelector('[data-install]').addEventListener('click', () => promptInstall());
  card.querySelector('[data-dismiss]').addEventListener('click', () => {
    try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch {}
    card.classList.remove('is-in');
    setTimeout(hideInstallCard, 250);
  });
}
