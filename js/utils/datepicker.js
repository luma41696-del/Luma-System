/**
 * A month calendar drawn in the app's own style, for picking a day.
 *
 * The browser's date input opens a native picker that looks different on
 * every device and ignores the theme — on Windows it is a grey box from
 * another decade, on a phone it covers the dialog it belongs to. This one is
 * a grid of the month, in the app's colours, that sits inside the dialog.
 *
 * Days are "YYYY-MM-DD" keys throughout (the same keys dayKey() makes), so a
 * picked day never shifts across a timezone boundary on the way in or out.
 */

import { esc, attr, refreshIcons } from './dom.js';
import { AR_MONTHS, AR_DAYS_SHORT, dayKey } from './format.js';

const pad = (n) => String(n).padStart(2, '0');

/** "2026-12-08" -> Date at local midday, so no zone can roll it a day. */
export function keyToDate(key) {
  return new Date(`${key}T12:00:00`);
}

/** Date -> "2026-12-08" in the browser's own calendar (grid arithmetic). */
function localKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The key `days` after `key`. */
export function shiftKey(key, days) {
  const date = keyToDate(key);
  date.setDate(date.getDate() + days);
  return localKey(date);
}

/** "الثلاثاء 8 كانون الأول" style label for a day key, with today/tomorrow named. */
export function dayLabel(key, { withWeekday = true } = {}) {
  if (!key) return 'بدون موعد';
  const today = dayKey();
  if (key === today) return 'اليوم';
  if (key === shiftKey(today, 1)) return 'غداً';
  if (key === shiftKey(today, -1)) return 'أمس';
  const date = keyToDate(key);
  const day = `${date.getDate()} ${AR_MONTHS[date.getMonth()]}`;
  const year = date.getFullYear() !== keyToDate(today).getFullYear() ? ` ${date.getFullYear()}` : '';
  return withWeekday ? `${AR_DAYS_SHORT[date.getDay()]} ${day}${year}` : `${day}${year}`;
}

/**
 * Draw a month calendar into `host`.
 *
 * @param {HTMLElement} host
 * @param {{value?:string, onPick?:(key:string)=>void, marks?:Object<string,string>}} options
 *   `marks` colours a dot under a day (key -> CSS colour), e.g. days that
 *   already have something scheduled.
 * @returns {{set:(key:string)=>void, value:()=>string}}
 */
export function mountCalendar(host, { value = dayKey(), onPick, marks = {} } = {}) {
  let selected = value || dayKey();
  let view = keyToDate(selected);
  view.setDate(1);

  const paint = () => {
    const today = dayKey();
    const year = view.getFullYear();
    const month = view.getMonth();

    // Sunday-first, the same as the week planner and the calendar page.
    const first = new Date(year, month, 1, 12);
    const lead = first.getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < lead; i += 1) cells.push('<span class="dp__cell is-blank"></span>');
    for (let d = 1; d <= daysInMonth; d += 1) {
      const key = `${year}-${pad(month + 1)}-${pad(d)}`;
      const cls = [
        'dp__cell',
        key === today ? 'is-today' : '',
        key === selected ? 'is-selected' : '',
        key < today ? 'is-past' : ''
      ].filter(Boolean).join(' ');
      cells.push(`
        <button type="button" class="${cls}" data-dp-day="${attr(key)}"
                aria-label="${attr(dayLabel(key))}" aria-pressed="${key === selected}">
          <span class="num">${d}</span>
          ${marks[key] ? `<span class="dp__mark" style="background:${attr(marks[key])}"></span>` : ''}
        </button>`);
    }

    host.innerHTML = `
      <div class="dp" role="group" aria-label="اختيار اليوم">
        <div class="dp__head">
          <button type="button" class="dp__nav" data-dp-nav="-1" aria-label="الشهر السابق">
            <i data-lucide="chevron-right"></i></button>
          <div class="dp__title">${esc(AR_MONTHS[month])} <span class="num">${year}</span></div>
          <button type="button" class="dp__nav" data-dp-nav="1" aria-label="الشهر التالي">
            <i data-lucide="chevron-left"></i></button>
        </div>
        <div class="dp__dow">${AR_DAYS_SHORT.map((d) => `<span>${esc(d)}</span>`).join('')}</div>
        <div class="dp__grid">${cells.join('')}</div>
      </div>`;
    refreshIcons(host);
  };

  host.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-dp-nav]');
    if (nav) {
      view.setMonth(view.getMonth() + Number(nav.dataset.dpNav));
      paint();
      return;
    }
    const day = e.target.closest('[data-dp-day]');
    if (day) {
      selected = day.dataset.dpDay;
      paint();
      onPick?.(selected);
    }
  });

  paint();

  return {
    set(key) {
      selected = key;
      view = keyToDate(key);
      view.setDate(1);
      paint();
    },
    value: () => selected
  };
}
