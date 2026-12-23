/**
 * Luma Agency — application shell.
 *
 * Owns everything that lives outside the routed page: sidebar, topbar, global
 * search, notifications badge, work-status pill, theme, drawer and the router.
 */

import { session, onSession, onSessionLost, requireAuth, signOutUser } from './auth.js';
import {
  visibleNavItems, rolesLabel, ROLE_LABELS, can, canAny, isManager, departmentsLabel
} from './permissions.js';
import { startRouter, stopRouter, onRouteChange, navigate, ROUTES } from './router.js';
import { initReader } from './ai-reader.js';
import {
  $, $$, esc, attr, el, render, refreshIcons, bootIcons, debounce, avatarHTML
} from './utils/dom.js';
import { toast, toastError, toastSuccess, reportError } from './utils/toast.js';
import { confirmDialog, openModal } from './utils/modal.js';
import {
  initPresence, detachPresence, onSelfPresence, setWorkState, confirmStartBreak, confirmEndBreak, presence
} from './utils/presence.js';
import { formatStopwatch, formatDuration, timeAgo } from './utils/format.js';
import { initSound, playNotificationSound, isAway } from './utils/sound.js';
import {
  col, query, where, orderBy, limit, onSnapshot, getMany, updateDoc, ref, ts, callFn, getDirectory
} from './utils/api.js';
import { t, applyStaticI18n } from './utils/i18n.js';
import { showBrowserNotification } from './utils/browser-notify.js';
import { kindOf } from './utils/notification-kinds.js';
import { THEME_META, getTheme, cycleTheme, syncThemeColor } from './utils/theme.js';
import { initPwa, canOfferInstall, promptInstall } from './pwa.js';
import { startShootRelease } from './shoots.js';

/* -------------------------------------------------------------- elements */

const shell = $('#app-shell');
const pageContainer = $('#page-container');

const teardown = [];
function track(unsub) { if (typeof unsub === 'function') teardown.push(unsub); }
/** Run every tracked unsubscribe once; later calls find the list empty. */
function runTeardown() {
  teardown.splice(0).forEach((fn) => { try { fn(); } catch {} });
}

/**
 * The session ended underneath the page (see onSessionLost in auth.js). Stop
 * every listener before the refusals come in — shell, routed page, presence —
 * and hand over to the login page, which says why.
 */
let leaving = false;
function leaveEndedSession(reason) {
  if (leaving) return;
  leaving = true;
  runTeardown();
  stopRouter();
  detachPresence();

  const params = new URLSearchParams();
  if (reason === 'expired') params.set('expired', '1');
  if (location.hash && location.hash !== '#/') params.set('next', location.hash);
  const search = params.toString();
  location.replace(`index.html${search ? `?${search}` : ''}`);
}

/**
 * The header only grows an edge once something is behind it.
 *
 * Bound once to the scroll container rather than per page: the router swaps
 * what is inside `#page-container`, never the element itself, so one listener
 * covers every screen and no page has to remember to opt in.
 */
function watchPageScroll() {
  const main = document.querySelector('.main');
  if (!pageContainer || !main) return;
  const sync = () => main.classList.toggle('is-scrolled', pageContainer.scrollTop > 4);
  pageContainer.addEventListener('scroll', sync, { passive: true });
  // Also on navigation: a new page starts at the top, and the old page's
  // scrolled state must not linger over it.
  onRouteChange?.(sync);
  sync();
}

/* ---------------------------------------------------------------- intro */

/**
 * Take the splash away.
 *
 * Called from every exit the bootstrap has, including the failing one: an
 * intro that outlives the load it was covering is not a flourish, it is a
 * locked door. The element is removed rather than left hidden so it cannot
 * catch a stray click once it is invisible.
 */
function hideIntro() {
  const intro = document.getElementById('intro');
  if (!intro || intro.classList.contains('is-done')) return;

  intro.classList.add('is-done');

  // `transitionend` is the tidy path, but it is not a promise: a browser that
  // collapses the transition, or a tab throttled in the background, may never
  // send it. The class alone already makes the overlay invisible and
  // untouchable, so the timer is only there to take the empty node away.
  const drop = () => intro.remove();
  intro.addEventListener('transitionend', drop, { once: true });
  setTimeout(drop, 1000);
}

/**
 * A tap on a sidebar icon animates that icon.
 *
 * Delegated, because buildNav() replaces the whole list whenever the session's
 * permissions change and per-item listeners would go with it. The class is
 * taken off on animationend so a second tap replays it rather than doing
 * nothing.
 */
function wireNavTaps() {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return;

  sidebar.addEventListener('pointerdown', (event) => {
    const item = event.target.closest('.nav-item');
    if (!item) return;

    item.classList.remove('is-tapped');
    // Read a layout property so the removal lands before the class returns;
    // otherwise the browser coalesces both and the animation never restarts.
    void item.offsetWidth;
    item.classList.add('is-tapped');
  });

  sidebar.addEventListener('animationend', (event) => {
    if (event.animationName === 'nav-pop') {
      event.target.closest('.nav-item')?.classList.remove('is-tapped');
    }
  });
}

/* ------------------------------------------------------------ bootstrap */

(async function bootstrap() {
  bootIcons();
  applyStaticI18n();
  initSound();
  initPwa();
  if (!(await requireAuth())) {
    // Heading to the login page — let the intro go with this document.
    hideIntro();
    return;
  }

  // A temporary password must be replaced before anything else loads.
  if (session.profile?.mustChangePassword) {
    hideIntro();
    location.replace('index.html');
    return;
  }

  onSessionLost(leaveEndedSession);

  applyStoredSidebarState();
  wireChrome();
  wireNavTaps();
  paintIdentity();
  buildNav();

  onSession(() => { paintIdentity(); buildNav(); });

  await initPresence(session.uid, session.profile || {});
  mountStatusPill();
  watchNotifications();
  warmDirectory();
  startShootRelease();

  onRouteChange(onRouteChanged);
  watchPageScroll();
  initReader();
  await startRouter(pageContainer);
  hideIntro();

  window.addEventListener('beforeunload', runTeardown);
})().catch((err) => {
  console.error('[luma] bootstrap failed', err);
  hideIntro();
  render(pageContainer, `
    <div class="page__inner"><div class="empty-state error-state">
      <div class="empty-state__icon"><i data-lucide="alert-triangle"></i></div>
      <div class="empty-state__title">${esc(t('boot.failedTitle'))}</div>
      <p class="empty-state__text">${esc(err?.message || '')}</p>
      <button class="btn btn--secondary" onclick="location.reload()">${esc(t('boot.reload'))}</button>
    </div></div>`);
});

/* -------------------------------------------------------------- identity */

function paintIdentity() {
  const profile = session.profile || {};
  const name = profile.displayName || t('common.employee');
  const roleText = profile.roles?.length
    ? rolesLabel(profile.roles)
    : ROLE_LABELS[session.claims?.role] || t('common.employee');
  // The department leads: work is handed to departments now, so which one a
  // person sits in is what tells them (and anyone looking) what lands on them.
  const deptText = departmentsLabel(profile, '');

  $('#sidebar-name').textContent = name;
  $('#sidebar-role').textContent = deptText || roleText;
  $('#sidebar-role').title = deptText ? `${deptText} — ${roleText}` : roleText;
  $('#topbar-name').textContent = name.split(' ')[0];

  $('#sidebar-avatar').innerHTML =
    `${avatarHTML(profile)}<span class="presence presence--${attr(presence.state)}"></span>`;
  $('#topbar-avatar').innerHTML = avatarHTML(profile, 'sm');
}

/* ------------------------------------------------------------------ nav */

function buildNav() {
  const items = visibleNavItems(session.claims);
  const currentPath = location.hash.replace('#', '') || '/';

  $('#nav-primary').innerHTML = items.map((item) => {
    const isActive = currentPath === item.route.replace('#', '') ||
      (item.route !== '#/' && currentPath.startsWith(item.route.replace('#', '')));
    const label = t(item.labelKey);
    return `
      <a class="nav-item${isActive ? ' is-active' : ''}" href="${attr(item.route)}"
         data-nav="${attr(item.id)}" data-label="${attr(label)}">
        <i data-lucide="${attr(item.icon)}"></i>
        <span class="nav-item__label">${esc(label)}</span>
        <span class="nav-item__badge" data-badge="${attr(item.id)}" hidden></span>
      </a>`;
  }).join('');

  // The phone's bottom bar: the team's tasks for whoever runs them, else one's own.
  const teamTasks = can(session.claims, 'tasks.editAll') || can(session.claims, 'dashboard.viewCompany');

  // The top pills: the places used every day. The rail still holds everything.
  const topNav = $('#top-nav');
  if (topNav) {
    const visible = new Set(items.map((item) => item.id));
    const pills = [
      { id: 'home', route: '#/', label: t('nav.home'), icon: 'layout-dashboard' },
      { id: 'tasks', route: teamTasks ? '#/tasks' : '#/my-tasks', label: teamTasks ? 'المهام' : t('nav.myTasks'), icon: 'check-square' },
      { id: 'calendar', route: '#/calendar', label: t('nav.calendar'), icon: 'calendar-days' },
      { id: 'publishing', route: '#/publishing', label: t('nav.publishing'), icon: 'calendar-range' },
      { id: 'clients', route: '#/clients', label: t('nav.clients'), icon: 'briefcase' },
      { id: 'reports', route: '#/reports', label: t('nav.reports'), icon: 'bar-chart-3' }
    ].filter((pill) => pill.id === 'tasks' || visible.has(pill.id));
    topNav.innerHTML = pills.map((pill) => `
      <a class="top-nav__item" href="${attr(pill.route)}" data-top="${attr(pill.id)}"
         title="${attr(pill.label)}" aria-label="${attr(pill.label)}">
        <i data-lucide="${attr(pill.icon)}"></i><span>${esc(pill.label)}</span>
      </a>`).join('');
    refreshIcons(topNav);
    markTopNav(location.hash.replace('#', '') || '/');
  }
  $('#bnav-tasks')?.setAttribute('href', teamTasks ? '#/tasks' : '#/my-tasks');
  const tasksLabel = $('#bnav-tasks-label');
  if (tasksLabel) tasksLabel.textContent = teamTasks ? 'المهام' : 'مهامي';

  // Contextual call-to-action under the nav.
  const cta = $('#sidebar-cta');
  if (can(session.claims, 'tasks.create')) {
    cta.innerHTML = `
      <button class="btn btn--primary btn--block" id="cta-new-task">
        <i data-lucide="plus"></i> ${esc(t('sidebar.newTask'))}
      </button>`;
    $('#cta-new-task').addEventListener('click', () => openQuickTask());
  } else {
    cta.innerHTML = `
      <button class="btn btn--secondary btn--block" id="cta-new-personal">
        <i data-lucide="plus"></i> ${esc(t('sidebar.personalTask'))}
      </button>`;
    $('#cta-new-personal').addEventListener('click', () => openQuickTask({ personal: true }));
  }

  refreshIcons($('#sidebar'));
}

function onRouteChanged({ route, path }) {
  const item = visibleNavItems(session.claims).find(
    (nav) => nav.route.replace('#', '') === path ||
      (nav.route !== '#/' && path.startsWith(nav.route.replace('#', '')))
  );

  $$('.nav-item').forEach((node) => {
    node.classList.toggle('is-active', !!item && node.dataset.nav === item.id);
  });
  markTopNav(path);

  // Bottom bar: which of its four places this page belongs to, if any.
  const bnav = path === '/' ? 'home'
    : (path.startsWith('/tasks') || path.startsWith('/my-tasks')) ? 'tasks'
      : path.startsWith('/publishing') ? 'publishing' : null;
  $$('.bottom-nav__item').forEach((node) => node.classList.toggle('is-active', node.dataset.bnav === bnav));
  $('.topbar')?.classList.toggle('is-searching', false);

  // A page about one thing (a client, a task, an invoice) has a parent to go
  // back to. The phone shows a back button for it, and lets the page's own
  // heading name the thing; on a list page the header's title is enough.
  const parent = route?.path?.includes(':') ? (route.crumbKeys || route.crumbs || []).at(-1)?.[1] : null;
  shell.classList.toggle('is-detail', !!parent);
  const back = $('#topbar-back');
  if (back) {
    back.hidden = !parent;
    if (parent) back.setAttribute('href', parent);
  }

  const title = route?.titleKey ? t(route.titleKey) : (route?.title || t('app.brand'));
  $('#page-title').textContent = title;
  document.title = `${title} · ${t('app.name')}`;

  const crumbs = [[t('nav.home'), '#/'], ...(route?.crumbKeys || []).map(([key, href]) => [t(key), href])];
  $('#breadcrumbs').innerHTML = crumbs
    .map(([label, href]) => `<a href="${attr(href)}">${esc(label)}</a>`)
    .concat(route && route.path !== '/' ? [`<span>${esc(title)}</span>`] : [])
    .join('<span class="breadcrumbs__sep">/</span>');

  closeDrawer();
}

/** Light the top pill that the current page belongs to. */
function markTopNav(path) {
  const id = path === '/' ? 'home'
    : (path.startsWith('/tasks') || path.startsWith('/my-tasks')) ? 'tasks'
      : ['calendar', 'publishing', 'clients', 'reports'].find((key) => path.startsWith(`/${key}`)) || null;
  $$('.top-nav__item').forEach((node) => node.classList.toggle('is-active', node.dataset.top === id));
}

/** Today, in the top bar's date pill. */
function paintTopbarDate() {
  const node = $('#topbar-date');
  if (!node) return;
  const now = new Date();
  const days = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
  node.textContent = `${days[now.getDay()]} ${now.getDate()}/${now.getMonth() + 1}`;
}

/* ---------------------------------------------------------------- chrome */

function wireChrome() {
  paintTopbarDate();
  /* theme ---------------------------------------------------------------- */
  const themeButton = $('#theme-toggle');
  const syncThemeIcon = () => {
    const theme = getTheme();
    const meta = THEME_META[theme];
    themeButton.innerHTML = `<i data-lucide="${meta.icon}"></i>`;
    themeButton.classList.toggle('is-on', theme !== 'dark');
    themeButton.title = t(meta.labelKey);
    themeButton.setAttribute('aria-label', t(meta.labelKey));
    refreshIcons(themeButton);
  };
  syncThemeIcon();
  syncThemeColor();
  themeButton.addEventListener('click', () => {
    cycleTheme();
    syncThemeIcon();
  });

  /* sidebar collapse ------------------------------------------------------ */
  $('#collapse-toggle').addEventListener('click', () => {
    const collapsed = shell.classList.toggle('is-collapsed');
    try { localStorage.setItem('luma.sidebarCollapsed', collapsed ? '1' : '0'); } catch {}
    $('#collapse-toggle').innerHTML =
      `<i data-lucide="${collapsed ? 'panel-right-open' : 'panel-right-close'}"></i>`;
    refreshIcons($('#collapse-toggle'));
  });

  /* mobile drawer --------------------------------------------------------- */
  $('#drawer-toggle').addEventListener('click', () => {
    shell.classList.toggle('is-drawer-open');
    $('#drawer-backdrop').classList.toggle('is-open', shell.classList.contains('is-drawer-open'));
  });
  $('#drawer-backdrop').addEventListener('click', closeDrawer);

  /* phone bottom bar ------------------------------------------------------ */
  $('#bnav-more')?.addEventListener('click', () => {
    shell.classList.add('is-drawer-open');
    $('#drawer-backdrop').classList.add('is-open');
  });
  $('#bnav-add')?.addEventListener('click', () => openQuickTask({ personal: !can(session.claims, 'tasks.create') }));

  /* phone search: the field takes over the bar while it is in use ---------- */
  const topbar = $('.topbar');
  $('#search-toggle')?.addEventListener('click', () => {
    topbar.classList.add('is-searching');
    $('#global-search').focus();
  });
  $('#global-search').addEventListener('blur', () => {
    // Late, so a tap on a result lands before the field folds away.
    setTimeout(() => {
      if (document.activeElement !== $('#global-search') && $('#search-results').hidden) {
        topbar.classList.toggle('is-searching', false);
      }
    }, 200);
  });

  /* logout ---------------------------------------------------------------- */
  $('#logout-btn').addEventListener('click', doLogout);

  /* help ------------------------------------------------------------------ */
  $('#help-btn').addEventListener('click', openHelp);

  /* quick add ------------------------------------------------------------- */
  $('#quick-add').addEventListener('click', (e) => openQuickAddMenu(e.currentTarget));
  $('#mobile-fab').addEventListener('click', (e) => openQuickAddMenu(e.currentTarget));

  /* profile menu ---------------------------------------------------------- */
  $('#profile-btn').addEventListener('click', (e) => openProfileMenu(e.currentTarget));

  /* notifications --------------------------------------------------------- */
  $('#notif-btn').addEventListener('click', (e) => openNotificationsMenu(e.currentTarget));

  /* search ---------------------------------------------------------------- */
  wireSearch();

  /* keyboard shortcuts ---------------------------------------------------- */
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      // On narrower screens the field is folded behind its button.
      $('.topbar')?.classList.add('is-searching');
      $('#global-search').focus();
      $('#global-search').select();
    }
    if (e.key === 'Escape') {
      $('#search-results').hidden = true;
      $('.topbar')?.classList.toggle('is-searching', false);
      closeDrawer();
    }
  });

  $('#sidebar-search').addEventListener('focus', () => {
    $('#global-search').focus();
    closeDrawer();
  });
}

function closeDrawer() {
  shell.classList.remove('is-drawer-open');
  $('#drawer-backdrop').classList.remove('is-open');
}

function applyStoredSidebarState() {
  if (document.documentElement.dataset.sidebar === 'collapsed') {
    shell.classList.add('is-collapsed');
    $('#collapse-toggle').innerHTML = '<i data-lucide="panel-right-open"></i>';
  }
}

async function doLogout() {
  const ok = await confirmDialog({
    title: t('logout.title'),
    message: t('logout.message'),
    confirmText: t('logout.confirm'),
    danger: true,
    icon: 'log-out'
  });
  if (!ok) return;
  runTeardown();
  await signOutUser();
  location.replace('index.html');
}

/* -------------------------------------------------------- work status pill */

function mountStatusPill() {
  const host = $('#status-pill-host');

  let timer = null;
  const paint = (state) => {
    const onBreak = state.state === 'break';
    const elapsed = onBreak && state.breakStartedAt ? Date.now() - state.breakStartedAt : 0;

    host.innerHTML = `
      <button class="status-pill" data-state="${attr(state.state)}" id="status-btn"
              title="${attr(t('status.changeHint'))}">
        <span class="status-pill__dot"></span>
        <span>${esc(t(`status.state.${state.state || 'offline'}`))}</span>
        ${onBreak ? `<span class="num" id="break-timer">${formatStopwatch(elapsed)}</span>` : ''}
      </button>`;

    $('#status-btn').addEventListener('click', () => openStatusMenu($('#status-btn')));

    clearInterval(timer);
    if (onBreak) {
      timer = setInterval(() => {
        const node = $('#break-timer');
        if (!node) { clearInterval(timer); return; }
        node.textContent = formatStopwatch(Date.now() - state.breakStartedAt);
      }, 1000);
      track(() => clearInterval(timer));
    }
  };

  track(onSelfPresence(paint));
}

function openStatusMenu(anchor) {
  const onBreak = presence.state === 'break';
  dropdown(anchor, `
    <div class="dropdown__header">${esc(t('status.title'))}</div>
    ${onBreak
      ? `<button class="dropdown__item" data-act="end-break">
           <i data-lucide="play"></i> ${esc(t('status.endBreak'))}
         </button>`
      : `<button class="dropdown__item" data-act="start-break">
           <i data-lucide="coffee"></i> ${esc(t('status.startBreak'))}
         </button>
         <button class="dropdown__item" data-act="working">
           <i data-lucide="activity"></i> ${esc(t('status.setWorking'))}
         </button>
         <button class="dropdown__item" data-act="online">
           <i data-lucide="circle"></i> ${esc(t('status.setOnline'))}
         </button>`}
    <div class="dropdown__sep"></div>
    <div class="dropdown__header">
      ${esc(t('status.todayBreaks', { duration: formatDuration(presence.todayBreakMs) }))}
    </div>`,
    async (action, close) => {
      close();
      try {
        if (action === 'start-break') await confirmStartBreak();
        else if (action === 'end-break') await confirmEndBreak();
        else if (action) await setWorkState(action);
      } catch (err) { reportError(err, 'status'); }
    });
}

/* ------------------------------------------------------------ dropdowns */

function dropdown(anchor, html, onSelect) {
  $$('.dropdown').forEach((node) => node.remove());

  const menu = el('div', { class: 'dropdown', role: 'menu', html });
  document.body.append(menu);

  // Position after the menu is in the DOM, so offsetWidth/Height are real.
  // The menu is anchored to the button's near edge (right edge in RTL, left in
  // LTR) and then clamped into the viewport, so it can never slide off-screen
  // and get clipped.
  const GAP = 8;
  const EDGE = 12;
  const rect = anchor.getBoundingClientRect();
  menu.style.position = 'fixed';

  const width = menu.offsetWidth;
  const height = menu.offsetHeight;

  const left = document.documentElement.dir === 'rtl'
    ? rect.right - width          // align right edges
    : rect.left;                  // align left edges
  menu.style.left = `${Math.max(EDGE, Math.min(left, window.innerWidth - width - EDGE))}px`;

  // Flip above the anchor when there is no room below it.
  const below = rect.bottom + GAP;
  menu.style.top = below + height > window.innerHeight - EDGE && rect.top - GAP - height > EDGE
    ? `${rect.top - GAP - height}px`
    : `${Math.min(below, Math.max(EDGE, window.innerHeight - height - EDGE))}px`;

  refreshIcons(menu);

  const close = () => {
    menu.remove();
    document.removeEventListener('mousedown', onOutside, true);
  };
  const onOutside = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close(); };
  setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);

  menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-act]');
    if (item) onSelect?.(item.dataset.act, close);
  });

  return close;
}

function openProfileMenu(anchor) {
  dropdown(anchor, `
    <div class="dropdown__header">${esc(session.profile?.displayName || '')}</div>
    <a class="dropdown__item" href="#/profile"><i data-lucide="user"></i> ${esc(t('profileMenu.myProfile'))}</a>
    <a class="dropdown__item" href="#/my-tasks"><i data-lucide="check-square"></i> ${esc(t('profileMenu.myTasks'))}</a>
    <a class="dropdown__item" href="#/documents"><i data-lucide="file-text"></i> ${esc(t('profileMenu.myRequests'))}</a>
    <a class="dropdown__item" href="#/settings"><i data-lucide="settings"></i> ${esc(t('profileMenu.settings'))}</a>
    ${canOfferInstall() ? '<button class="dropdown__item" data-act="install"><i data-lucide="smartphone"></i> تثبيت على الهاتف</button>' : ''}
    <div class="dropdown__sep"></div>
    <button class="dropdown__item" data-act="password"><i data-lucide="key-round"></i> ${esc(t('profileMenu.changePassword'))}</button>
    <button class="dropdown__item dropdown__item--danger" data-act="logout">
      <i data-lucide="log-out"></i> ${esc(t('profileMenu.logout'))}
    </button>`,
    async (action, close) => {
      close();
      if (action === 'logout') doLogout();
      if (action === 'password') (await import('./settings.js')).openPasswordModal();
      if (action === 'install') promptInstall();
    });
}

function openQuickAddMenu(anchor) {
  const claims = session.claims;
  dropdown(anchor, `
    <div class="dropdown__header">${esc(t('quickAdd.title'))}</div>
    <button class="dropdown__item" data-act="task"><i data-lucide="check-square"></i> ${esc(t('quickAdd.task'))}</button>
    ${can(claims, 'clients.create')
      ? `<button class="dropdown__item" data-act="client"><i data-lucide="briefcase"></i> ${esc(t('quickAdd.client'))}</button>` : ''}
    ${canAny(claims, ['sales.view', 'sales.manage'])
      ? `<button class="dropdown__item" data-act="lead"><i data-lucide="handshake"></i> ${esc(t('quickAdd.lead'))}</button>` : ''}
    ${can(claims, 'employees.create')
      ? `<button class="dropdown__item" data-act="employee"><i data-lucide="user-plus"></i> ${esc(t('quickAdd.employee'))}</button>` : ''}
    <button class="dropdown__item" data-act="request"><i data-lucide="file-plus"></i> ${esc(t('quickAdd.request'))}</button>
    <button class="dropdown__item" data-act="event"><i data-lucide="calendar-plus"></i> ${esc(t('quickAdd.event'))}</button>
    ${can(claims, 'announcements.manage')
      ? `<button class="dropdown__item" data-act="announcement"><i data-lucide="megaphone"></i> ${esc(t('quickAdd.announcement'))}</button>` : ''}`,
    async (action, close) => {
      close();
      try {
        if (action === 'task') return openQuickTask({ personal: !can(claims, 'tasks.create') });
        if (action === 'client') return (await import('./clients.js')).openClientModal();
        if (action === 'lead') return (await import('./sales.js')).openLeadModal();
        if (action === 'employee') return (await import('./employees.js')).openEmployeeModal();
        if (action === 'request') return (await import('./documents.js')).openRequestModal();
        if (action === 'event') return (await import('./calendar.js')).openEventModal();
        if (action === 'announcement') return (await import('./announcements.js')).openAnnouncementModal();
      } catch (err) { reportError(err, 'quick-add'); }
    });
}

async function openQuickTask(options = {}) {
  try {
    const mod = await import('./tasks.js');
    mod.openTaskModal(options);
  } catch (err) { reportError(err, 'task-modal'); }
}

/* --------------------------------------------------------- notifications */

/**
 * The last snapshot the listener below delivered.
 *
 * The bell's popover reads this rather than querying: the listener is already
 * holding the thirty newest, so opening the menu costs nothing and shows what
 * the dot is about without a round trip or a page change.
 */
let latestNotifications = [];

/** How many fit in the popover before it stops being a glance. */
const NOTIF_PREVIEW = 6;

/** Toasts shown at once before the rest are summarised into one. */
const NOTIF_TOAST_MAX = 3;

/**
 * Announce notifications that arrived while the page was being looked at.
 *
 * The dot on the bell says a number changed; it does not say what happened,
 * and nobody watches a dot. A toast says what arrived, next to the work the
 * person is already doing, and clicking it goes there — which is the whole
 * distance between "you have a notification" and having read it.
 */
function showArrivalToasts(arrivals) {
  arrivals.slice(0, NOTIF_TOAST_MAX).forEach((n) => {
    const kind = kindOf(n.kind);
    toast(n.body || '', {
      type: 'info',
      title: n.title || kind.ar,
      icon: n.icon || kind.icon,
      duration: 6000,
      onClick: () => {
        // Acting on it is reading it.
        updateDoc(ref('notifications', n.id), { read: true, readAt: ts() })
          .catch((err) => console.warn('[luma] mark read', err.code));
        navigate(n.link || '#/notifications');
      }
    });
  });

  // Six at once would be a wall of toasts covering the page they are about.
  const rest = arrivals.length - NOTIF_TOAST_MAX;
  if (rest > 0) {
    // Written out rather than run through pluralAr: the adjective has to agree
    // with the noun too, and "إشعار أخرى" is not a sentence.
    const more = rest === 1 ? 'إشعار آخر'
      : rest === 2 ? 'إشعاران آخران'
      : `${rest} إشعارات أخرى`;
    toast(more, { type: 'info', icon: 'bell', onClick: () => navigate('#/notifications') });
  }
}

function openNotificationsMenu(anchor) {
  // A second click on the bell puts it away. Matching on our own menu rather
  // than on any open dropdown, so clicking the bell while the profile menu is
  // open opens this one instead of just closing that one.
  const open = document.querySelector('.dropdown .notif-menu');
  if (open) { open.closest('.dropdown').remove(); return; }

  const items = latestNotifications.slice(0, NOTIF_PREVIEW);
  const unread = latestNotifications.filter((n) => !n.read).length;

  const rows = items.length
    ? items.map((n) => {
        const kind = kindOf(n.kind);
        return `
          <button class="dropdown__item notif-mini${n.read ? '' : ' is-unread'}"
                  data-act="open:${attr(n.id)}">
            <span class="notif-mini__icon"><i data-lucide="${attr(n.icon || kind.icon)}"></i></span>
            <span class="notif-mini__body">
              <span class="notif-mini__title">${esc(n.title || kind.ar)}</span>
              ${n.body ? `<span class="notif-mini__text">${esc(n.body)}</span>` : ''}
            </span>
            <span class="notif-mini__time">${esc(timeAgo(n.createdAt))}</span>
          </button>`;
      }).join('')
    : `<div class="notif-mini__empty">${esc(t('notifications.noneYet'))}</div>`;

  dropdown(anchor, `
    <div class="notif-menu">
      <div class="dropdown__header">
        ${esc(t('nav.notifications'))}${unread ? ` · ${unread}` : ''}
      </div>
      ${rows}
      <div class="dropdown__sep"></div>
      <button class="dropdown__item" data-act="__all__">
        <i data-lucide="list"></i> ${esc(t('notifications.showMore'))}
      </button>
    </div>`, (act, close) => {
    close();
    if (act === '__all__') { navigate('#/notifications'); return; }

    const id = act.slice(5);
    const item = latestNotifications.find((n) => n.id === id);
    // Reading it in the popover is still reading it.
    if (item && !item.read) {
      updateDoc(ref('notifications', id), { read: true, readAt: ts() })
        .catch((err) => console.warn('[luma] mark read', err.code));
    }
    // A notification with nowhere to go still deserves somewhere to go.
    navigate(item?.link || '#/notifications');
  });
}

function watchNotifications() {
  const q = query(
    col('notifications'),
    where('userId', '==', session.uid),
    orderBy('createdAt', 'desc'),
    limit(30)
  );

  track(onSnapshot(q, (snap) => {
    const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    latestNotifications = items;
    const unread = items.filter((n) => !n.read);

    $('#notif-dot').hidden = unread.length === 0;
    const count = $('#notif-count');
    if (count) {
      count.textContent = unread.length > 99 ? '99+' : String(unread.length);
      count.hidden = unread.length === 0;
    }
    const badge = $('[data-badge="notifications"]');
    if (badge) {
      badge.textContent = unread.length > 99 ? '99+' : String(unread.length);
      badge.hidden = unread.length === 0;
    }

    // Anything that genuinely just arrived — not the initial snapshot, and not
    // an old unread being re-delivered.
    const arrivals = snap.docChanges()
      .filter((change) => change.type === 'added')
      .map((change) => ({ id: change.doc.id, ...change.doc.data() }))
      .filter((n) => !n.read && Date.now() - (n.createdAt?.toMillis?.() || 0) < 15000);

    if (arrivals.length) {
      if (isAway()) {
        // Looking elsewhere: a sound, and the desktop notification that can
        // reach them outside the tab. The latter is a no-op unless permission
        // was granted, which they can only do from the banner on the
        // notifications page or from Settings.
        playNotificationSound();
        arrivals.forEach((n) => showBrowserNotification({
          title: n.title || t('common.newNotification'),
          body: n.body || '',
          tag: n.id,
          link: n.link || ''
        }));
      } else {
        // Looking at the page: say it on the page. No sound — beeping at
        // someone already reading the screen is what makes people mute an app
        // — and no desktop notification, which would say the same thing twice.
        showArrivalToasts(arrivals);
      }
    }

    window.dispatchEvent(new CustomEvent('luma:notifications', { detail: items }));
  }, (err) => console.warn('[luma] notifications listener', err.code)));

  // Unread request count for managers.
  if (can(session.claims, 'requests.approve')) {
    track(onSnapshot(
      query(col('requests'), where('status', '==', 'submitted'), limit(50)),
      (snap) => {
        const badge = $('[data-badge="documents"]');
        if (badge) {
          badge.textContent = String(snap.size);
          badge.hidden = snap.size === 0;
        }
      },
      () => {}
    ));
  }
}

/* --------------------------------------------------------------- search */

function wireSearch() {
  const input = $('#global-search');
  const results = $('#search-results');

  const run = debounce(async () => {
    const term = input.value.trim().toLowerCase();
    if (term.length < 2) { results.hidden = true; return; }

    results.hidden = false;
    results.innerHTML = `<div class="search-results__group">${esc(t('topbar.searching'))}</div>`;

    try {
      const groups = await globalSearch(term);
      if (!groups.length) {
        results.innerHTML = `<div class="search-results__group">${esc(t('topbar.noResults', { term }))}</div>`;
        return;
      }
      results.innerHTML = groups.map((group) => `
        <div class="search-results__group">${esc(group.label)}</div>
        ${group.items.map((item) => `
          <a class="search-result" href="${attr(item.href)}">
            <i data-lucide="${attr(item.icon)}"></i>
            <span class="flex-1 truncate">${esc(item.title)}</span>
            ${item.meta ? `<span class="fs-xs text-muted">${esc(item.meta)}</span>` : ''}
          </a>`).join('')}`).join('');
      refreshIcons(results);
    } catch (err) {
      results.innerHTML = `<div class="search-results__group">${esc(t('topbar.searchFailed', { error: err.message }))}</div>`;
    }
  }, 300);

  input.addEventListener('input', run);
  input.addEventListener('focus', () => { if (input.value.trim().length >= 2) results.hidden = false; });
  document.addEventListener('mousedown', (e) => {
    if (!results.contains(e.target) && e.target !== input) results.hidden = true;
  });
  results.addEventListener('click', () => { results.hidden = true; input.value = ''; });
}

/**
 * Firestore has no full-text search, so we do prefix matching on the fields we
 * index (`titleLower`, `nameLower`, `displayNameLower`) — enough for a directory
 * of this size and far cheaper than shipping every document to the client.
 */
async function globalSearch(term) {
  const end = `${term}`;
  const groups = [];
  const claims = session.claims;

  const tasks = getMany(query(
    col('tasks'), orderBy('titleLower'), where('titleLower', '>=', term),
    where('titleLower', '<=', end), limit(5)
  )).catch(() => []);

  const people = can(claims, 'employees.view')
    ? getMany(query(
        col('users'), orderBy('displayNameLower'), where('displayNameLower', '>=', term),
        where('displayNameLower', '<=', end), limit(5)
      )).catch(() => [])
    : Promise.resolve([]);

  const clients = can(claims, 'clients.view')
    ? getMany(query(
        col('clients'), orderBy('nameLower'), where('nameLower', '>=', term),
        where('nameLower', '<=', end), limit(5)
      )).catch(() => [])
    : Promise.resolve([]);

  const [taskRows, peopleRows, clientRows] = await Promise.all([tasks, people, clients]);

  if (taskRows.length) {
    groups.push({
      label: t('topbar.results.tasks'),
      items: taskRows.map((row) => ({
        title: row.title, href: `#/tasks/${row.id}`, icon: 'check-square', meta: row.clientName || ''
      }))
    });
  }
  if (peopleRows.length) {
    groups.push({
      label: t('topbar.results.employees'),
      items: peopleRows.map((u) => ({
        title: u.displayName, href: `#/employees/${u.id}`, icon: 'user', meta: rolesLabel(u.roles)
      }))
    });
  }
  if (clientRows.length) {
    groups.push({
      label: t('topbar.results.clients'),
      items: clientRows.map((c) => ({
        title: c.name, href: `#/clients/${c.id}`, icon: 'briefcase',
        meta: c.status === 'active' ? t('topbar.client.active') : t('topbar.client.inactive')
      }))
    });
  }

  // Always offer matching pages.
  const pages = ROUTES
    .filter((r) => !r.path.includes(':') && r.title.includes(term))
    .slice(0, 3)
    .map((r) => ({ title: r.titleKey ? t(r.titleKey) : r.title, href: `#${r.path}`, icon: 'arrow-left-circle' }));
  if (pages.length) groups.push({ label: t('topbar.results.pages'), items: pages });

  return groups;
}

/* ------------------------------------------------------------ misc setup */

function warmDirectory() {
  // Pre-fetch the employee directory once — pickers across the app reuse it.
  getDirectory().catch((err) => console.warn('[luma] directory prefetch', err.code || err.message));

  // The letterhead, so a paper printed straight away already carries the
  // company's own name, address and bank details rather than the defaults.
  // Loaded on demand: the sheet builders are not needed to draw the shell.
  import('./utils/pdf.js')
    .then((pdf) => pdf.primeCompanyProfile())
    .catch((err) => console.warn('[luma] letterhead prefetch', err.message));

  // Browser notification permission is deliberately NOT requested here.
  //
  // It used to be asked for from a timer a few seconds after load. A prompt
  // that arrives without the user having asked for anything gets dismissed,
  // and browsers treat repeated dismissals as a denial — after which the
  // permission is stuck at "denied" and the app can never prompt again, so
  // desktop notifications silently stop working for good.
  //
  // It is now requested only from a real click: the banner on the
  // notifications page and the button in Settings → الإشعارات.
}

function openHelp() {
  openModal({
    title: t('help.title'),
    size: 'sm',
    bodyHTML: `
      <div class="kv"><span class="kv__k">${esc(t('help.globalSearch'))}</span><span class="kv__v">Ctrl + K</span></div>
      <div class="kv"><span class="kv__k">${esc(t('help.closeWindows'))}</span><span class="kv__v">Esc</span></div>
      <div class="list-divider"></div>
      <p class="fs-sm text-muted">${esc(t('help.permissionsNote'))}</p>
      <p class="fs-sm text-muted">${esc(t('help.auditNote'))}</p>`,
    footerHTML: `<button class="btn btn--primary" data-modal-close>${esc(t('help.ok'))}</button>`
  });
}

/* Re-export helpers used by page modules. */
export { dropdown };
