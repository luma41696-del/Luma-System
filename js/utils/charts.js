/**
 * Chart.js wrapper: brand theming, RTL-aware defaults and lifecycle handling.
 * Charts re-render themselves when the theme changes.
 */

const registry = new Map();

function cssVar(name, fallback = '') {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

export function palette() {
  return {
    brand: cssVar('--yellow', '#4070C8'),
    success: cssVar('--success', '#34D399'),
    danger: cssVar('--danger', '#F87171'),
    info: cssVar('--info', '#60A5FA'),
    purple: cssVar('--purple', '#A78BFA'),
    warning: cssVar('--warning', '#FBBF24'),
    gray: cssVar('--gray', '#7F8998'),
    grid: cssVar('--border-soft', 'rgba(255,255,255,0.08)'),
    text: cssVar('--text-muted', '#7F8998'),
    surface: cssVar('--bg-surface', '#102943')
  };
}

export function series() {
  const p = palette();
  return [p.brand, p.info, p.purple, p.success, p.warning, p.danger, p.gray];
}

/**
 * The app's own face, for text drawn on a canvas.
 *
 * A chart is painted, not laid out, so it inherits nothing from CSS — it has
 * to be told. Named once here rather than at each of the five places that need
 * it, which is how the family name was left behind when the app changed fonts
 * and every label quietly fell back to Arial.
 */
const CHART_FONT = '"Cairo", "Segoe UI", Arial, sans-serif';

function baseOptions() {
  const p = palette();
  return {
    responsive: true,
    maintainAspectRatio: false,
    interaction: { intersect: false, mode: 'index' },
    plugins: {
      legend: {
        display: false,
        labels: {
          color: p.text,
          font: { family: CHART_FONT, size: 12 },
          usePointStyle: true,
          boxWidth: 8
        }
      },
      tooltip: {
        backgroundColor: cssVar('--bg-elevated', '#14314e'),
        titleColor: cssVar('--text-primary', '#F8FAFC'),
        bodyColor: p.text,
        borderColor: cssVar('--border', '#263B52'),
        borderWidth: 1,
        padding: 10,
        cornerRadius: 8,
        displayColors: true,
        rtl: true,
        textDirection: 'rtl',
        titleFont: { family: CHART_FONT, weight: '700' },
        bodyFont: { family: CHART_FONT }
      }
    },
    scales: {
      x: {
        grid: { display: false, drawBorder: false },
        ticks: { color: p.text, font: { family: CHART_FONT, size: 11 } }
      },
      y: {
        beginAtZero: true,
        grid: { color: p.grid, drawBorder: false },
        ticks: { color: p.text, precision: 0, font: { family: CHART_FONT, size: 11 } }
      }
    }
  };
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const [key, value] of Object.entries(source || {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value)
      ? deepMerge(target[key] || {}, value)
      : value;
  }
  return out;
}

/**
 * Create (or replace) a chart bound to a canvas id.
 * Returns the Chart instance, or null when Chart.js is unavailable.
 */
export function makeChart(canvasId, config) {
  const canvas = document.getElementById(canvasId);
  if (!canvas) return null;
  if (!window.Chart) { console.warn('[luma] Chart.js not loaded'); return null; }

  registry.get(canvasId)?.destroy();

  const merged = {
    ...config,
    options: deepMerge(baseOptions(), config.options || {})
  };
  if (config.type === 'doughnut' || config.type === 'pie') {
    delete merged.options.scales;

    // The shared defaults are built for cartesian charts: `mode: 'index'` with
    // `intersect: false` makes a circular chart show a tooltip for whatever is
    // "nearest" even when the pointer is in the empty middle, so it hangs over
    // the ring with nothing under the cursor. Circular charts should only
    // respond to the pointer actually being on a segment.
    merged.options.interaction = { mode: 'nearest', intersect: true };
    merged.options.plugins.tooltip = {
      ...merged.options.plugins.tooltip,
      mode: 'nearest',
      intersect: true
    };
  }

  const chart = new window.Chart(canvas.getContext('2d'), merged);
  registry.set(canvasId, chart);
  return chart;
}

export function destroyChart(canvasId) {
  registry.get(canvasId)?.destroy();
  registry.delete(canvasId);
}

export function destroyAllCharts() {
  registry.forEach((chart) => chart.destroy());
  registry.clear();
}

/**
 * Destroy the charts one page created, and only those. A page whose render
 * finished after the user left is torn down late, when the next page may
 * already have drawn its own charts (even on the same canvas ids, if it is
 * the same page again). destroyAllCharts() would take those with it; a chart
 * that makeChart() has since replaced is already destroyed and is skipped.
 */
export function releaseCharts(charts) {
  for (const chart of charts) {
    for (const [canvasId, live] of registry) {
      if (live === chart) {
        live.destroy();
        registry.delete(canvasId);
      }
    }
  }
}

/* Re-theme every live chart when the user flips dark/light. */
window.addEventListener('luma:theme', () => {
  registry.forEach((chart) => {
    const merged = deepMerge(baseOptions(), {});
    chart.options = deepMerge(chart.options, merged);
    chart.update('none');
  });
});

/**
 * A dataset colour that follows the theme. Given a token name (`colorVar`),
 * the colour is read off the page each time the chart draws, so the re-theme
 * above repaints it. A function rather than a value on purpose: Chart.js
 * evaluates a function on every draw, so the colour follows the theme without
 * the chart being rebuilt.
 */
function themed(token, fallback) {
  return token ? () => cssVar(token, fallback) : fallback;
}

/* ---------------------------------------------------------- presets --- */

export function lineChart(canvasId, labels, datasets) {
  const p = palette();
  return makeChart(canvasId, {
    type: 'line',
    data: {
      labels,
      datasets: datasets.map((d, i) => ({
        // Monotone, not a plain tensioned spline. A tensioned curve overshoots
        // between points — between a 25 and a 0 it swings below the axis and
        // draws counts that never existed. Monotone keeps the line smooth but
        // pins every local extreme to an actual data point, so what is drawn
        // is what was measured.
        cubicInterpolationMode: 'monotone',
        borderWidth: 2.5,
        pointRadius: 3,
        pointHoverRadius: 5,
        pointBackgroundColor: d.color || series()[i],
        borderColor: d.color || series()[i],
        backgroundColor: (ctx) => {
          const { ctx: c, chartArea } = ctx.chart;
          if (!chartArea) return 'transparent';
          const gradient = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
          const color = d.color || series()[i];
          gradient.addColorStop(0, `${color}44`);
          gradient.addColorStop(1, `${color}00`);
          return gradient;
        },
        fill: d.fill !== false,
        ...d
      }))
    },
    options: { plugins: { legend: { display: datasets.length > 1 } } }
  });
}

export function barChart(canvasId, labels, datasets, { horizontal = false, stacked = false } = {}) {
  return makeChart(canvasId, {
    type: 'bar',
    data: {
      labels,
      datasets: datasets.map((d, i) => ({
        backgroundColor: themed(d.colorVar, d.color || series()[i]),
        borderRadius: 6,
        borderSkipped: false,
        barPercentage: 0.66,
        categoryPercentage: 0.7,
        ...d
      }))
    },
    options: {
      indexAxis: horizontal ? 'y' : 'x',
      plugins: { legend: { display: datasets.length > 1 } },
      scales: { x: { stacked }, y: { stacked } }
    }
  });
}

export function doughnutChart(canvasId, labels, values, colors) {
  return makeChart(canvasId, {
    type: 'doughnut',
    data: {
      labels,
      datasets: [{
        data: values,
        backgroundColor: colors || series(),
        borderWidth: 0,
        hoverOffset: 6
      }]
    },
    options: {
      cutout: '68%',
      plugins: { legend: { display: true, position: 'bottom' } }
    }
  });
}
