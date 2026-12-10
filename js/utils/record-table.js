/**
 * A records widget: a card holding a sortable table, with a record count
 * underneath — the way a CRM home page lists "My open tasks".
 *
 *   const table = recordTable(host, {
 *     title: 'مهامي المفتوحة', icon: 'list-todo',
 *     columns: [
 *       { key: 'title', label: 'المهمة', sort: (t) => t.title, render: (t) => esc(t.title) },
 *       ...
 *     ],
 *     sort: { key: 'due', dir: 'asc' },
 *     href: (t) => `#/tasks/${t.id}`,
 *     empty: { icon: 'coffee', title: 'لا توجد مهام' }
 *   });
 *   table.update(rows);   // repaint with fresh rows, keeping the sort
 *
 * Sorting happens here, on the rows already loaded: clicking a header sorts
 * by it, clicking again reverses it. The choice is remembered per widget in
 * localStorage so the table opens the way it was left.
 */

import { esc, attr, refreshIcons, emptyState } from './dom.js';

const STORE = 'luma.recordTable.';

export function recordTable(host, options) {
  const {
    id, title, icon = 'list', columns, href = null, empty = {}, limit = 0,
    actionsHTML = '', moreHref = '', moreLabel = 'عرض الكل'
  } = options;

  let sort = options.sort || { key: columns[0].key, dir: 'asc' };
  try {
    const saved = JSON.parse(localStorage.getItem(STORE + id) || 'null');
    if (saved && columns.some((c) => c.key === saved.key && c.sort)) sort = saved;
  } catch { /* corrupt or private browsing */ }

  let rows = [];

  host.innerHTML = `
    <section class="rt card" aria-label="${attr(title)}">
      <header class="rt__head">
        <div class="rt__title">
          <span class="rt__icon"><i data-lucide="${attr(icon)}"></i></span>
          <span>${esc(title)}</span>
          <span class="rt__count" data-rt="count"></span>
        </div>
        <div class="rt__actions">
          ${actionsHTML}
          ${moreHref ? `<a class="rt__more" href="${attr(moreHref)}">${esc(moreLabel)}
            <i data-lucide="arrow-left" class="icon-sm"></i></a>` : ''}
        </div>
      </header>
      <div class="rt__scroll">
        <table class="rt__table">
          <thead><tr>${columns.map((c) => `
            <th scope="col" ${c.width ? `style="width:${attr(c.width)}"` : ''}
                ${c.sort ? `data-sort="${attr(c.key)}" tabindex="0" role="button"` : ''}
                class="${c.align === 'end' ? 'is-end' : ''}">
              <span>${esc(c.label)}</span>${c.sort ? '<i class="rt__arrow" aria-hidden="true"></i>' : ''}
            </th>`).join('')}</tr></thead>
          <tbody data-rt="body"></tbody>
        </table>
      </div>
      <footer class="rt__foot">
        <span>إجمالي السجلات <strong class="num" data-rt="total">0</strong></span>
        <span data-rt="shown"></span>
      </footer>
    </section>`;

  const body = host.querySelector('[data-rt="body"]');
  const heads = [...host.querySelectorAll('th[data-sort]')];

  const paintHeads = () => {
    heads.forEach((th) => {
      const on = th.dataset.sort === sort.key;
      th.classList.toggle('is-sorted', on);
      th.dataset.dir = on ? sort.dir : '';
      th.setAttribute('aria-sort', on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    });
  };

  const compare = (a, b) => {
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sort) return 0;
    const va = col.sort(a);
    const vb = col.sort(b);
    // Blanks (no date, no client) always sink, whichever way it is sorted.
    const blankA = va === null || va === undefined || va === '';
    const blankB = vb === null || vb === undefined || vb === '';
    if (blankA || blankB) return blankA === blankB ? 0 : blankA ? 1 : -1;
    const order = typeof va === 'string'
      ? va.localeCompare(vb, 'ar')
      : (va > vb ? 1 : va < vb ? -1 : 0);
    return sort.dir === 'asc' ? order : -order;
  };

  const paint = () => {
    const sorted = [...rows].sort(compare);
    const shown = limit ? sorted.slice(0, limit) : sorted;

    host.querySelector('[data-rt="total"]').textContent = rows.length;
    host.querySelector('[data-rt="count"]').textContent = rows.length ? rows.length : '';
    host.querySelector('[data-rt="shown"]').textContent =
      limit && rows.length > limit ? `يُعرض ${limit} من ${rows.length}` : '';

    body.innerHTML = shown.length
      ? shown.map((row) => `
          <tr ${href ? `data-href="${attr(href(row))}" tabindex="0"` : ''}>
            ${columns.map((c) => `<td class="${c.strong ? 'is-strong' : ''}${c.align === 'end' ? ' is-end' : ''}">${c.render(row)}</td>`).join('')}
          </tr>`).join('')
      : `<tr class="rt__empty"><td colspan="${columns.length}">${emptyState({
          icon: empty.icon || 'inbox', title: empty.title || 'لا توجد سجلات', text: empty.text || ''
        })}</td></tr>`;
    paintHeads();
    refreshIcons(host);
  };

  const setSort = (key) => {
    sort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' };
    try { localStorage.setItem(STORE + id, JSON.stringify(sort)); } catch { /* private browsing */ }
    paint();
  };

  heads.forEach((th) => {
    th.addEventListener('click', () => setSort(th.dataset.sort));
    th.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSort(th.dataset.sort); }
    });
  });

  // A row opens its record; links and buttons inside it keep their own job.
  const open = (e) => {
    const tr = e.target.closest('tr[data-href]');
    if (!tr || e.target.closest('a, button, input, select')) return;
    location.hash = tr.dataset.href.replace(/^#/, '');
  };
  body.addEventListener('click', open);
  body.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(e); });

  paintHeads();
  refreshIcons(host);

  return {
    update(next) { rows = Array.isArray(next) ? next : []; paint(); },
    get rows() { return rows; }
  };
}
