/**
 * العملاء هذا الشهر — the panel at the top of the home page.
 *
 * One card per current client: what the package promised this cycle, what
 * was done and what was not, and a flag when the client needs attention —
 * above all a client nobody has done anything for (منسي). Beside it, the
 * package cycle: packages renew on the 1st of every month (1/10 → 1/11), so
 * the panel shows where in the cycle we are and how long until it renews.
 *
 * Ended and paused clients are left out: they are not owed anything.
 *
 * The numbers are the clients report's own (loadClientMonthTasks and
 * packageSummary), so the home page, the client page and the report agree.
 */

import { esc, attr, refreshIcons } from './utils/dom.js';
import { reportError } from './utils/toast.js';
import { col, query, orderBy, limit, getMany, getDirectory } from './utils/api.js';
import { isOverdue } from './utils/task-model.js';
import { dayKey } from './utils/format.js';
import { packageSummary, thisMonth, monthLabel } from './client-work.js';
import { loadClientMonthTasks } from './reports-clients.js';

/** Short names for the package lines, for the cards. */
const SHORT = { posts: 'بوست', videos: 'فيديو', shoots: 'تصوير', products: 'منتج', webDev: 'تطوير' };

/** How each state reads, and the order cards are listed in (worst first). */
const STATES = {
  forgotten: { label: 'منسي', tone: 'danger', icon: 'alert-octagon', rank: 0 },
  late: { label: 'متأخر', tone: 'warning', icon: 'alarm-clock', rank: 1 },
  idle: { label: 'لم يبدأ', tone: 'warning', icon: 'hourglass', rank: 2 },
  behind: { label: 'أبطأ من الخطة', tone: 'warning', icon: 'trending-down', rank: 3 },
  ok: { label: 'على المسار', tone: 'success', icon: 'check', rank: 4 },
  done: { label: 'الباقة مكتملة', tone: 'brand', icon: 'badge-check', rank: 5 }
};
const ATTENTION = new Set(['forgotten', 'late', 'idle', 'behind']);

const FILTERS = [
  ['attention', 'تحتاج انتباه'],
  ['forgotten', 'منسي'],
  ['all', 'الكل'],
  ['done', 'مكتملة']
];

const COLLAPSED_KEY = 'luma.home.clients.collapsed';
const FILTER_KEY = 'luma.home.clients.filter';
const SHOWN = 8;
const FRESH_MS = 3 * 60 * 1000;

/** The last load, so going back and forth to the home page doesn't re-query. */
let cache = null;

/** Is this client one we still work for? (Ended and paused ones are not.) */
export const isCurrentClient = (client = {}) => (client.status || 'active') === 'active';

/* ------------------------------------------------------------- the cycle */

/** "يوم واحد", "يومان", "3 أيام", "16 يوماً". */
function daysPhrase(n) {
  if (n === 1) return 'يوم واحد';
  if (n === 2) return 'يومين';
  if (n >= 3 && n <= 10) return `<b class="num">${n}</b> أيام`;
  return `<b class="num">${n}</b> يوماً`;
}

/** This package cycle: from the 1st of this month to the 1st of the next. */
export function packageCycle() {
  const [y, m, d] = dayKey().split('-').map(Number);
  const days = new Date(y, m, 0).getDate();
  const next = m === 12 ? 1 : m + 1;
  return {
    from: `1/${m}`,
    to: `1/${next}`,
    day: d,
    days,
    left: days - d + 1,
    elapsed: Math.round((d / days) * 100)
  };
}

/* ----------------------------------------------------------------- judge */

function judge(client, tasks, month, elapsed) {
  const s = packageSummary(client, tasks, month);
  const lines = s.lines.filter((l) => l.quota > 0);
  const quota = lines.reduce((n, l) => n + l.quota, 0);
  const done = lines.reduce((n, l) => n + Math.min(l.done, l.quota), 0);
  const pct = quota ? Math.round((done / quota) * 100) : null;
  const finished = s.finished.length;
  const open = s.pending.length;
  const late = s.pending.filter(isOverdue).length;

  let state = 'ok';
  if (!finished && !open) state = 'forgotten';
  else if (quota && done >= quota) state = 'done';
  else if (late) state = 'late';
  else if (!finished && elapsed > 35) state = 'idle';
  else if (pct !== null && pct + 25 < elapsed) state = 'behind';

  return { client, s, lines, quota, done, pct, finished, open, late, state };
}

/* ----------------------------------------------------------------- paint */

function logoHTML(c) {
  if (c.logoURL) return `<img class="hc-card__logo" src="${attr(c.logoURL)}" alt="" loading="lazy">`;
  const letter = String(c.name || '؟').trim().charAt(0);
  return `<span class="hc-card__logo hc-card__logo--letter">${esc(letter)}</span>`;
}

/** "مهمة واحدة مفتوحة", "مهمتان مفتوحتان", "3 مهام مفتوحة", "12 مهمة مفتوحة". */
function openPhrase(n) {
  if (n === 1) return 'مهمة واحدة مفتوحة';
  if (n === 2) return 'مهمتان مفتوحتان';
  return `<span class="num">${n}</span> ${n <= 10 ? 'مهام مفتوحة' : 'مهمة مفتوحة'}`;
}

function noteHTML(r, elapsed) {
  if (r.state === 'forgotten') {
    return `<div class="hc-card__alert"><i data-lucide="alert-triangle"></i>
      لم يُعمل له شيء هذا الشهر — لا مهام منجزة ولا مجدولة</div>`;
  }
  if (r.state === 'idle') {
    return `<div class="hc-card__alert hc-card__alert--warn"><i data-lucide="hourglass"></i>
      لا شيء منجز بعد — ${openPhrase(r.open)}</div>`;
  }
  if (r.state === 'behind') {
    return `<div class="hc-card__alert hc-card__alert--warn"><i data-lucide="trending-down"></i>
      أُنجز <span class="num">${r.pct}%</span> ومضى من الشهر <span class="num">${elapsed}%</span></div>`;
  }
  return '';
}

function cardHTML(r, elapsed, people) {
  const st = STATES[r.state];
  const manager = people[r.client.accountManagerId]?.displayName || '';
  const doneList = r.s.lines.filter((l) => l.done > 0)
    .map((l) => `<span class="num">${l.done}</span> ${SHORT[l.key]}`);
  const leftList = r.lines.filter((l) => l.done < l.quota)
    .map((l) => `<span class="num">${l.quota - l.done}</span> ${SHORT[l.key]}`);

  return `
    <a class="hc-card hc-card--${r.state}" href="#/clients/${attr(r.client.id)}?tab=package">
      <div class="hc-card__top">
        ${logoHTML(r.client)}
        <div class="hc-card__id">
          <div class="hc-card__name">${esc(r.client.name || '—')}</div>
          <div class="hc-card__sub">${manager ? esc(manager) : '&nbsp;'}</div>
        </div>
        <span class="hc-flag hc-flag--${st.tone}"><i data-lucide="${st.icon}"></i>${st.label}</span>
      </div>

      ${r.quota ? `
      <div class="hc-meter" title="أُنجز ${r.pct}% من الباقة · مضى من الشهر ${elapsed}%">
        <div class="hc-meter__bar">
          <i style="width:${Math.min(100, r.pct)}%"></i>
          <b style="inset-inline-start:${elapsed}%"></b>
        </div>
        <span class="hc-meter__pct num">${r.pct}%</span>
      </div>
      <div class="hc-lines">
        ${r.lines.map((l) => `
          <span class="hc-line${l.done >= l.quota ? ' is-full' : ''}">
            <i style="background:${attr(l.color)}"></i>${SHORT[l.key]}
            <b class="num">${l.done}/${l.quota}</b>
          </span>`).join('')}
      </div>` : `
      <div class="hc-nopkg"><i data-lucide="package-x"></i> لا باقة محددة لهذا العميل</div>`}

      <div class="hc-did">
        <div class="hc-did__row hc-did__row--yes">
          <i data-lucide="check-circle-2"></i>
          <span><b>تم:</b> ${doneList.length ? doneList.join(' · ') : (r.finished ? `<span class="num">${r.finished}</span> مهمة` : 'لا شيء بعد')}</span>
        </div>
        ${r.quota ? `
        <div class="hc-did__row hc-did__row--no">
          <i data-lucide="circle-dashed"></i>
          <span><b>لم يتم:</b> ${leftList.length ? leftList.join(' · ') : 'لا شيء — الباقة مكتملة'}</span>
        </div>` : ''}
      </div>

      ${noteHTML(r, elapsed)}

      <div class="hc-card__foot">
        <span><i data-lucide="check"></i><span class="num">${r.finished}</span> منجزة</span>
        <span><i data-lucide="loader"></i><span class="num">${r.open}</span> مفتوحة</span>
        ${r.late ? `<span class="is-late"><i data-lucide="alert-circle"></i><span class="num">${r.late}</span> متأخرة</span>` : ''}
      </div>
    </a>`;
}

function cycleHTML(cy, month) {
  return `
    <div class="hc-cycle" title="الباقات تتجدد في أول كل شهر">
      <div class="hc-cycle__ring" style="--pct:${cy.elapsed}">
        <span class="num">${cy.left}</span>
        <small>${cy.left === 1 ? 'يوم' : cy.left === 2 ? 'يومان' : cy.left <= 10 ? 'أيام' : 'يوماً'}</small>
      </div>
      <div class="hc-cycle__text">
        <div class="hc-cycle__label">دورة الباقة · ${esc(monthLabel(month))}</div>
        <div class="hc-cycle__range">
          <span class="num">${cy.from}</span>
          <i data-lucide="arrow-right"></i>
          <span class="num">${cy.to}</span>
        </div>
        <div class="hc-cycle__left">${cy.left === 1 ? 'تتجدد غداً' : `تتجدد بعد ${daysPhrase(cy.left)}`}</div>
      </div>
    </div>`;
}

/* ----------------------------------------------------------------- mount */

/**
 * @param {HTMLElement} host
 * @param {{live:boolean}} scope  the home page's scope; painting stops once it is gone
 */
export async function mountClientsPanel(host, scope) {
  const month = thisMonth();
  const state = {
    filter: localStorage.getItem(FILTER_KEY) || 'attention',
    all: false,
    collapsed: localStorage.getItem(COLLAPSED_KEY) === '1'
  };
  let rows = [];
  let people = {};
  let cy = packageCycle();

  host.innerHTML = `
    <section class="card hc${state.collapsed ? ' is-collapsed' : ''}" aria-label="العملاء هذا الشهر">
      <div class="hc__head">
        <div class="hc__title">
          <div class="card__title"><i data-lucide="briefcase"></i> العملاء هذا الشهر</div>
          <div class="card__sub" id="hc-sub">ما تم إنجازه وما لم يتم من باقة كل عميل</div>
        </div>
        <div id="hc-cycle">${cycleHTML(cy, month)}</div>
        <div class="hc__tools">
          <button type="button" class="icon-btn" id="hc-refresh" title="تحديث" aria-label="تحديث"><i data-lucide="refresh-cw"></i></button>
          <a class="icon-btn" href="#/reports?tab=clients" title="تقرير العملاء الكامل" aria-label="تقرير العملاء الكامل"><i data-lucide="file-bar-chart"></i></a>
          <button type="button" class="icon-btn" id="hc-collapse" aria-expanded="${!state.collapsed}"
                  title="${state.collapsed ? 'إظهار' : 'طي'}" aria-label="${state.collapsed ? 'إظهار' : 'طي'}">
            <i data-lucide="chevron-down"></i></button>
        </div>
      </div>
      <div class="hc__body">
        <div class="hc__filters" id="hc-filters"></div>
        <div class="hc-grid" id="hc-grid">${'<div class="skeleton hc-skel"></div>'.repeat(4)}</div>
        <div class="hc__more" id="hc-more"></div>
      </div>
    </section>`;
  refreshIcons(host);

  const $ = (sel) => host.querySelector(sel);

  $('#hc-collapse').addEventListener('click', () => {
    state.collapsed = !state.collapsed;
    localStorage.setItem(COLLAPSED_KEY, state.collapsed ? '1' : '0');
    const box = $('.hc');
    box.classList.toggle('is-collapsed', state.collapsed);
    const btn = $('#hc-collapse');
    btn.setAttribute('aria-expanded', String(!state.collapsed));
    btn.title = state.collapsed ? 'إظهار' : 'طي';
    btn.setAttribute('aria-label', btn.title);
  });
  $('#hc-refresh').addEventListener('click', () => load(true));

  $('#hc-filters').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    state.filter = chip.dataset.filter;
    state.all = false;
    localStorage.setItem(FILTER_KEY, state.filter);
    paint();
  });
  $('#hc-more').addEventListener('click', (e) => {
    if (!e.target.closest('button')) return;
    state.all = !state.all;
    paint();
  });

  function visible() {
    if (state.filter === 'attention') return rows.filter((r) => ATTENTION.has(r.state));
    if (state.filter === 'forgotten') return rows.filter((r) => r.state === 'forgotten');
    if (state.filter === 'done') return rows.filter((r) => r.state === 'done');
    return rows;
  }

  function paint() {
    if (!scope.live) return;
    const count = (fn) => rows.filter(fn).length;
    const counts = {
      attention: count((r) => ATTENTION.has(r.state)),
      forgotten: count((r) => r.state === 'forgotten'),
      all: rows.length,
      done: count((r) => r.state === 'done')
    };
    // Nothing needs attention: open on everyone rather than an empty list.
    if (state.filter === 'attention' && !counts.attention) state.filter = 'all';

    const late = count((r) => r.state === 'late');
    $('#hc-sub').innerHTML = rows.length
      ? `<span class="num">${rows.length}</span> عميل نشط`
        + (counts.forgotten ? ` · <span class="hc-sub--danger"><span class="num">${counts.forgotten}</span> منسي</span>` : '')
        + (late ? ` · <span class="num">${late}</span> متأخر` : '')
        + (counts.done ? ` · <span class="num">${counts.done}</span> أكمل باقته` : '')
      : 'لا عملاء نشطون';

    $('#hc-filters').innerHTML = FILTERS.map(([key, label]) => `
      <button type="button" class="hc-chip${state.filter === key ? ' is-active' : ''}${key === 'forgotten' && counts.forgotten ? ' hc-chip--danger' : ''}"
              data-filter="${key}" ${counts[key] || key === 'all' ? '' : 'disabled'}>
        ${label} <span class="num">${counts[key]}</span>
      </button>`).join('');

    const list = visible();
    const shown = state.all ? list : list.slice(0, SHOWN);
    $('#hc-grid').innerHTML = shown.length
      ? shown.map((r) => cardHTML(r, cy.elapsed, people)).join('')
      : `<div class="hc-empty"><i data-lucide="party-popper"></i> لا عملاء هنا — كل شيء على ما يرام.</div>`;
    $('#hc-more').innerHTML = list.length > SHOWN
      ? `<button type="button" class="btn btn--ghost btn--sm">${state.all ? 'عرض أقل' : `عرض الكل (<span class="num">${list.length}</span>)`}
           <i data-lucide="${state.all ? 'chevron-up' : 'chevron-down'}"></i></button>`
      : '';
    refreshIcons(host);
  }

  async function load(force = false) {
    const btn = $('#hc-refresh');
    btn?.classList.add('is-spinning');
    try {
      if (force || !cache || cache.month !== month || Date.now() - cache.at > FRESH_MS) {
        const [directory, clients, tasks] = await Promise.all([
          getDirectory().catch(() => []),
          getMany(query(col('clients'), orderBy('name'), limit(500))),
          loadClientMonthTasks(month)
        ]);
        cache = { month, at: Date.now(), directory, clients, tasks };
      }
      if (!scope.live) return;
      people = Object.fromEntries(cache.directory.map((u) => [u.id, u]));
      cy = packageCycle();
      $('#hc-cycle').innerHTML = cycleHTML(cy, month);

      const byClient = new Map();
      for (const t of cache.tasks) {
        if (!byClient.has(t.clientId)) byClient.set(t.clientId, []);
        byClient.get(t.clientId).push(t);
      }
      rows = cache.clients
        .filter(isCurrentClient)
        .map((c) => judge(c, byClient.get(c.id) || [], month, cy.elapsed))
        .sort((a, b) => STATES[a.state].rank - STATES[b.state].rank
          || (a.pct ?? 101) - (b.pct ?? 101)
          || String(a.client.name).localeCompare(String(b.client.name), 'ar'));
      paint();
    } catch (err) {
      if (!scope.live) return;
      reportError(err, 'home clients panel');
      $('#hc-grid').innerHTML = `<div class="hc-empty"><i data-lucide="cloud-off"></i> تعذّر تحميل العملاء.</div>`;
      refreshIcons(host);
    } finally {
      btn?.classList.remove('is-spinning');
    }
  }

  await load();
}
