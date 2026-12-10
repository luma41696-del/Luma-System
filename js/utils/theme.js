/**
 * App theme: light — the "لوما" design, the default — plus a family of light
 * and dark palettes —
 * light, classic, space, ship, forest, mocha, dawn, a monochrome one and a
 * terminal-green pair.
 *
 * The value is persisted to localStorage and restored before first paint by
 * the inline script in dashboard.html, so this module only needs to update
 * the live document and notify listeners once the app is running — Chart.js
 * re-themes itself on the `luma:theme` event (see utils/charts.js).
 */

export const THEMES = [
  'light', 'dark', 'mono', 'mono-dark', 'classic', 'space', 'ship',
  'forest', 'mocha', 'dawn', 'hacker', 'hacker-light'
];

export const THEME_META = {
  dark:    { icon: 'moon',       labelKey: 'settings.appearance.theme.dark',    hintKey: 'settings.appearance.theme.dark.hint' },
  light:   { icon: 'sun',        labelKey: 'settings.appearance.theme.light',   hintKey: 'settings.appearance.theme.light.hint' },
  mono:    { icon: 'contrast',   labelKey: 'settings.appearance.theme.mono',    hintKey: 'settings.appearance.theme.mono.hint' },
  'mono-dark': {
    icon: 'eclipse',
    labelKey: 'settings.appearance.theme.monoDark',
    hintKey: 'settings.appearance.theme.monoDark.hint'
  },
  classic: { icon: 'book',       labelKey: 'settings.appearance.theme.classic', hintKey: 'settings.appearance.theme.classic.hint' },
  space:   { icon: 'sparkles',   labelKey: 'settings.appearance.theme.space',   hintKey: 'settings.appearance.theme.space.hint' },
  ship:    { icon: 'rocket',     labelKey: 'settings.appearance.theme.ship',    hintKey: 'settings.appearance.theme.ship.hint' },
  forest:  { icon: 'trees',      labelKey: 'settings.appearance.theme.forest',  hintKey: 'settings.appearance.theme.forest.hint' },
  mocha:   { icon: 'coffee',     labelKey: 'settings.appearance.theme.mocha',   hintKey: 'settings.appearance.theme.mocha.hint' },
  dawn:    { icon: 'sunrise',    labelKey: 'settings.appearance.theme.dawn',    hintKey: 'settings.appearance.theme.dawn.hint' },
  hacker:  { icon: 'terminal',   labelKey: 'settings.appearance.theme.hacker',  hintKey: 'settings.appearance.theme.hacker.hint' },
  'hacker-light': {
    icon: 'terminal-square',
    labelKey: 'settings.appearance.theme.hackerLight',
    hintKey: 'settings.appearance.theme.hackerLight.hint'
  }
};

export function getTheme() {
  const current = document.documentElement.dataset.theme;
  if (THEMES.includes(current)) return current;

  // A theme that has been removed leaves its name in localStorage, and the
  // inline script in dashboard.html applies it before this module exists. The
  // stylesheet no longer has a rule for it, so the page renders as the default
  // while the attribute still claims otherwise — which would make the picker
  // disagree with the screen. Put both back on the default.
  document.documentElement.dataset.theme = 'light';
  try { localStorage.removeItem('luma.theme'); } catch { /* private browsing */ }
  return 'light';
}

/**
 * Switch the theme, cross-fading the whole page.
 *
 * The View Transitions API snapshots the old frame and dissolves it into the
 * new one, so every surface changes together. Without it each element would
 * animate its own colour on its own clock and the swap would ripple. Where
 * the API is missing, a class turns colour transitions on for the length of
 * the swap and then takes them back off — leaving them on would tax every
 * hover and repaint in the app.
 */
export function setTheme(next) {
  if (!THEMES.includes(next) || next === getTheme()) return;

  const commit = () => {
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('luma.theme', next); } catch { /* private browsing */ }
    syncThemeColor();
    window.dispatchEvent(new CustomEvent('luma:theme', { detail: next }));
  };

  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (still) return commit();

  if (typeof document.startViewTransition === 'function') {
    document.startViewTransition(commit);
    return;
  }

  const root = document.documentElement;
  root.classList.add('theme-swapping');
  commit();
  setTimeout(() => root.classList.remove('theme-swapping'), 340);
}

/**
 * On a phone the browser paints its own bar above the page; give it the
 * page's colour so the app reads as running to the top edge in every theme.
 */
export function syncThemeColor() {
  const meta = document.querySelector('meta[name="theme-color"]');
  const colour = getComputedStyle(document.documentElement).getPropertyValue('--bg-app').trim();
  if (meta && colour) meta.setAttribute('content', colour);
}

/** Step through THEMES in order and wrap, for the single sidebar toggle button. */
export function cycleTheme() {
  const next = THEMES[(THEMES.indexOf(getTheme()) + 1) % THEMES.length];
  setTheme(next);
  return next;
}

/* ------------------------------------------------------------ glass effect */

/**
 * Frosted surfaces are a setting rather than part of a theme, because the
 * cost is the user's to accept: `backdrop-filter` re-blurs on every scroll
 * and repaint, which a low-powered machine feels. Off by default — the "لوما"
 * design is solid white cards — and switched on in one place for the themes
 * that were drawn with it.
 */
export function glassEnabled() {
  return document.documentElement.dataset.glass === 'on';
}

export function setGlass(on) {
  document.documentElement.dataset.glass = on ? 'on' : 'off';
  try { localStorage.setItem('luma.glass', on ? 'on' : 'off'); } catch { /* private browsing */ }
  window.dispatchEvent(new CustomEvent('luma:glass', { detail: on }));
}

/**
 * Strength of the effect, as two dials each 0 → 100:
 *   panel     how frosted the panels themselves are
 *   backdrop  how strongly the page behind a dialog is veiled
 *
 * Stored as percentages because that is what the sliders speak; the
 * stylesheet works in 0 → 1, so they are divided on the way out.
 */
export const GLASS_DEFAULTS = { panel: 60, backdrop: 50 };

const clampPercent = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback;
};

export function getGlassStrength() {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem('luma.glassStrength') || '{}'); } catch { /* corrupt */ }
  return {
    panel: clampPercent(stored.panel, GLASS_DEFAULTS.panel),
    backdrop: clampPercent(stored.backdrop, GLASS_DEFAULTS.backdrop)
  };
}

export function setGlassStrength({ panel, backdrop } = {}) {
  const next = getGlassStrength();
  if (panel !== undefined) next.panel = clampPercent(panel, next.panel);
  if (backdrop !== undefined) next.backdrop = clampPercent(backdrop, next.backdrop);

  applyGlassStrength(next);
  try { localStorage.setItem('luma.glassStrength', JSON.stringify(next)); } catch { /* private browsing */ }
  window.dispatchEvent(new CustomEvent('luma:glass', { detail: next }));
  return next;
}

/** Write the dials onto the document. Shared with the pre-paint restore. */
export function applyGlassStrength({ panel, backdrop }) {
  const style = document.documentElement.style;
  style.setProperty('--glass-panel', String(panel / 100));
  style.setProperty('--glass-backdrop', String(backdrop / 100));
}
