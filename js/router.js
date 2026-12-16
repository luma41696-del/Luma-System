/**
 * Hash router with lazy-loaded page modules and permission guards.
 *
 * Routes are declared with `perm` (any-of). A blocked route renders a 403 page
 * instead of navigating — the real enforcement is in Security Rules; this keeps
 * the UI honest about what the user can reach.
 *
 * Page modules export:  render(container, ctx) -> optional cleanup function
 */

import { session } from './auth.js';
import { canAny } from './permissions.js';
import { render, refreshIcons, esc } from './utils/dom.js';
import { t } from './utils/i18n.js';

/**
 * `title`/`crumbs` stay Arabic — a page's own content isn't translated yet,
 * and `title` also feeds the topbar search's page-name matching. `titleKey`/
 * `crumbKeys` translate the chrome (topbar title, breadcrumbs, document.title)
 * independently of that.
 */
const ROUTES = [
  { path: '/',              title: 'الرئيسية',           titleKey: 'route.home',            module: () => import('./dashboard.js'),        crumbs: [] },
  { path: '/my-tasks',      title: 'مهامي الشخصية',              titleKey: 'route.myTasks',         module: () => import('./tasks.js'),            crumbs: [['المهام', '#/my-tasks']], crumbKeys: [['nav.tasksSection', '#/my-tasks']] },
  { path: '/tasks',         title: 'مهام الفريق',          titleKey: 'route.allTasks',        module: () => import('./tasks.js'),            crumbs: [['المهام', '#/tasks']], crumbKeys: [['nav.tasksSection', '#/tasks']] },
  { path: '/tasks/:id',     title: 'تفاصيل المهمة',      titleKey: 'route.taskDetail',      module: () => import('./tasks.js'),            crumbs: [['المهام', '#/tasks']], crumbKeys: [['nav.tasksSection', '#/tasks']] },
  { path: '/calendar',      title: 'التقويم',            titleKey: 'route.calendar',        module: () => import('./calendar.js'),         crumbs: [] },
  { path: '/publishing',    title: 'جدول النشر',         titleKey: 'route.publishing',      module: () => import('./publishing.js'),       crumbs: [] },
  { path: '/team',          title: 'الفريق',             titleKey: 'route.team',            module: () => import('./team.js'),             crumbs: [] },
  { path: '/employees',     title: 'الموظفون',           titleKey: 'route.employees',       module: () => import('./employees.js'),        perm: ['employees.view'], crumbs: [] },
  { path: '/employees/:id', title: 'ملف الموظف',         titleKey: 'route.employeeProfile', module: () => import('./employee-profile.js'), crumbs: [['الموظفون', '#/employees']], crumbKeys: [['nav.employees', '#/employees']] },
  { path: '/clients',       title: 'العملاء',            titleKey: 'route.clients',         module: () => import('./clients.js'),          perm: ['clients.view'], crumbs: [] },
  { path: '/clients/:id',   title: 'ملف العميل',         titleKey: 'route.clientProfile',   module: () => import('./client-profile.js'),   perm: ['clients.view'], crumbs: [['العملاء', '#/clients']], crumbKeys: [['nav.clients', '#/clients']] },
  { path: '/sales',         title: 'المبيعات',           titleKey: 'route.sales',           module: () => import('./sales.js'),            perm: ['sales.view', 'sales.manage'], crumbs: [] },
  { path: '/sales/:id',     title: 'العميل المحتمل',     titleKey: 'route.leadDetail',      module: () => import('./sales.js'),            perm: ['sales.view', 'sales.manage'], crumbs: [['المبيعات', '#/sales']], crumbKeys: [['nav.sales', '#/sales']] },
  { path: '/finance',       title: 'المالية',            titleKey: 'route.finance',         module: () => import('./finance.js'),          perm: ['finance.view'], crumbs: [] },
  { path: '/finance/:id',   title: 'تفاصيل الفاتورة',    titleKey: 'route.invoiceDetail',   module: () => import('./finance.js'),          perm: ['finance.view'], crumbs: [['المالية', '#/finance']], crumbKeys: [['nav.finance', '#/finance']] },
  { path: '/documents',     title: 'المستندات والطلبات', titleKey: 'route.documents',       module: () => import('./documents.js'),        perm: ['documents.view', 'papers.view'], crumbs: [] },
  { path: '/designer',      title: 'مصمم الأوراق',       titleKey: 'route.designer',        module: () => import('./designer.js'),         perm: ['documents.view', 'papers.view', 'finance.manage', 'employees.edit'], crumbs: [['المستندات والطلبات', '#/documents?tab=papers']], crumbKeys: [['nav.documents', '#/documents?tab=papers']] },
  { path: '/designer/:id',  title: 'تصميم ورقة',         titleKey: 'route.designerEdit',    module: () => import('./designer.js'),         perm: ['documents.view', 'papers.view', 'finance.manage', 'employees.edit'], crumbs: [['مصمم الأوراق', '#/designer']], crumbKeys: [['route.designer', '#/designer']] },
  { path: '/documents/:id', title: 'تفاصيل الطلب',       titleKey: 'route.documentDetail',  module: () => import('./documents.js'),        perm: ['documents.view'], crumbs: [['المستندات والطلبات', '#/documents']], crumbKeys: [['nav.documents', '#/documents']] },
  { path: '/ai',            title: 'Luma AI',            titleKey: 'route.ai',              module: () => import('./ai-page.js'),          perm: ['tasks.ai'], crumbs: [] },
  { path: '/chat',          title: 'الدردشة',            titleKey: 'route.chat',            module: () => import('./chat.js'),             crumbs: [] },
  { path: '/chat/:id',      title: 'الدردشة',            titleKey: 'route.chat',            module: () => import('./chat.js'),             crumbs: [] },
  { path: '/knowledge',     title: 'قاعدة المعرفة',      titleKey: 'route.knowledge',       module: () => import('./knowledge.js'),        perm: ['knowledge.view'], crumbs: [] },
  { path: '/reports',       title: 'التقارير',           titleKey: 'route.reports',         module: () => import('./reports.js'),          perm: ['reports.view'], crumbs: [] },
  { path: '/notifications', title: 'الإشعارات',          titleKey: 'route.notifications',   module: () => import('./notifications.js'),    crumbs: [] },
  { path: '/settings',      title: 'الإعدادات',          titleKey: 'route.settings',        module: () => import('./settings.js'),         crumbs: [] },
  { path: '/settings/:tab', title: 'الإعدادات',          titleKey: 'route.settings',        module: () => import('./settings.js'),         crumbs: [['الإعدادات', '#/settings']], crumbKeys: [['nav.settings', '#/settings']] },
  { path: '/profile',       title: 'ملفي الشخصي',        titleKey: 'route.profile',         module: () => import('./employee-profile.js'), crumbs: [] }
];

let container = null;
let cleanup = null;
let currentPath = '';
/**
 * Bumped on every navigation. A render is stale once this has moved on — even
 * if the user came back to the same path meanwhile (#/ → #/team → #/), which
 * starts a second render of that page while the first is still running.
 */
let navSeq = 0;
const changeListeners = new Set();

export function onRouteChange(cb) {
  changeListeners.add(cb);
  return () => changeListeners.delete(cb);
}

/** Match "/clients/abc123" against "/clients/:id". */
function match(hashPath) {
  const parts = hashPath.split('/').filter(Boolean);
  for (const route of ROUTES) {
    const routeParts = route.path.split('/').filter(Boolean);
    if (routeParts.length !== parts.length) continue;
    const params = {};
    const ok = routeParts.every((segment, i) => {
      if (segment.startsWith(':')) { params[segment.slice(1)] = decodeURIComponent(parts[i]); return true; }
      return segment === parts[i];
    });
    if (ok) return { route, params };
  }
  return null;
}

export function parseHash(hash = location.hash) {
  const raw = (hash || '#/').replace(/^#/, '') || '/';
  const [pathPart, queryPart] = raw.split('?');
  return {
    path: pathPart.startsWith('/') ? pathPart : `/${pathPart}`,
    query: Object.fromEntries(new URLSearchParams(queryPart || ''))
  };
}

export function navigate(to, { replace = false } = {}) {
  const target = to.startsWith('#') ? to : `#${to}`;
  if (replace) location.replace(target);
  else location.hash = target;
}

function notFound(path) {
  render(container, `
    <div class="page__inner">
      <div class="empty-state">
        <div class="empty-state__icon"><i data-lucide="map-pin-off"></i></div>
        <div class="empty-state__title">${esc(t('router.notFoundTitle'))}</div>
        <p class="empty-state__text">${esc(t('router.notFoundText', { path: `“${path}”` }))}</p>
        <a class="btn btn--primary" href="#/"><i data-lucide="home"></i> ${esc(t('router.backHome'))}</a>
      </div>
    </div>`);
}

function forbidden() {
  render(container, `
    <div class="page__inner">
      <div class="empty-state">
        <div class="empty-state__icon"><i data-lucide="shield-alert"></i></div>
        <div class="empty-state__title">${esc(t('router.forbiddenTitle'))}</div>
        <p class="empty-state__text">${esc(t('router.forbiddenText'))}</p>
        <a class="btn btn--secondary" href="#/"><i data-lucide="home"></i> ${esc(t('router.backHome'))}</a>
      </div>
    </div>`);
}

function loading() {
  render(container, `
    <div class="page__inner">
      <div class="skeleton skeleton--title"></div>
      <div class="grid grid-4 mt-4">
        ${'<div class="skeleton skeleton--card"></div>'.repeat(4)}
      </div>
      <div class="grid grid-main mt-4">
        <div class="skeleton" style="height:320px;border-radius:var(--radius-lg)"></div>
        <div class="skeleton" style="height:320px;border-radius:var(--radius-lg)"></div>
      </div>
    </div>`);
}

async function resolve() {
  const nav = ++navSeq;
  const { path, query } = parseHash();
  const found = match(path);

  // Tear down the previous page (listeners, intervals, Firestore snapshots).
  try { cleanup?.(); } catch (err) { console.error('[luma] cleanup', err); }
  cleanup = null;
  container.scrollTop = 0;

  if (!found) { currentPath = path; notFound(path); emitChange(null, path); return; }

  const { route, params } = found;
  if (route.perm && !canAny(session.claims, route.perm)) {
    currentPath = path;
    forbidden();
    emitChange(route, path, params);
    return;
  }

  currentPath = path;
  emitChange(route, path, params);
  loading();

  try {
    const mod = await route.module();
    if (nav !== navSeq) return;                    // user navigated away meanwhile
    const result = await mod.render(container, { params, query, route, path });
    const teardown = typeof result === 'function' ? result : null;

    // A page module renders asynchronously and registers its listeners as it
    // goes, so the user can navigate away before it finishes. By then this
    // page's cleanup has already been called (with nothing registered yet), so
    // holding on to it would strand every listener it went on to create — they
    // keep firing against a DOM that no longer exists. Tear down immediately.
    // Compared by navigation, not by path: after a quick round trip back to
    // the same path, keeping the older render's teardown would let the newer
    // render overwrite it, and the older listeners would never be stopped.
    if (nav !== navSeq) {
      try { teardown?.(); } catch (err) { console.error('[luma] cleanup', err); }
      return;
    }

    cleanup = teardown;
    refreshIcons(container);
  } catch (err) {
    console.error('[luma] route render failed', path, err);
    // A render that failed after the user left must not paint its error page
    // over the page they went to.
    if (nav !== navSeq) return;
    render(container, `
      <div class="page__inner">
        <div class="empty-state error-state">
          <div class="empty-state__icon"><i data-lucide="alert-triangle"></i></div>
          <div class="empty-state__title">${esc(t('router.loadFailedTitle'))}</div>
          <p class="empty-state__text">${esc(err?.message || t('router.unknownError'))}</p>
          <button class="btn btn--secondary" onclick="location.reload()">
            <i data-lucide="rotate-cw"></i> ${esc(t('boot.reload'))}
          </button>
        </div>
      </div>`);
  }
}

function emitChange(route, path, params = {}) {
  changeListeners.forEach((cb) => {
    try { cb({ route, path, params }); } catch (err) { console.error('[luma] route listener', err); }
  });
}

export function startRouter(mountPoint) {
  container = mountPoint;
  window.addEventListener('hashchange', resolve);
  // replaceState, not location.replace: changing the hash that way fires
  // hashchange, which rendered the first page twice, the two renders racing
  // over the same container.
  if (!location.hash) history.replaceState(history.state, '', '#/');
  return resolve();
}

/**
 * Stop routing and tear down the current page — for leaving the app (the
 * session ended). A page still rendering sees the path change under it and
 * tears itself down when it finishes.
 */
export function stopRouter() {
  window.removeEventListener('hashchange', resolve);
  currentPath = null;
  try { cleanup?.(); } catch (err) { console.error('[luma] cleanup', err); }
  cleanup = null;
}

export function currentRoute() {
  return match(parseHash().path)?.route || null;
}

export { ROUTES };
