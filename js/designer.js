/**
 * مصمم الأوراق — a paper designer in the spirit of Canva and Photoshop.
 *
 *   /designer        every saved design, starter templates, and (for whoever
 *                    approves) the designs waiting to become official
 *   /designer/:id    the editor: the A4 page in the middle, the tools on the
 *                    left, the quick adds on the right; layers, alignment,
 *                    colours, a contextual bar over whatever is selected,
 *                    undo/redo, zoom, several pages, PDF/PNG/print
 *
 * A design is a list of pages, each a list of elements positioned in page
 * pixels (A4 is 794 × 1123 at 96 dpi): text, shapes, images, icons and
 * tables. Elements that were added together (a banner, a client card) share a
 * group and move together. Uploaded pictures live beside the design in
 * designs/{id}/assets, so the design itself stays a small document.
 *
 * A design becomes an official paper (مستند رسمي) once someone who manages
 * the system approves it — either as a new paper or in place of one of the
 * built-in ones. Official papers are made from the papers page: any
 * {{placeholder}} in their text is asked for (or filled from a client or an
 * employee) and the paper is printed or saved as a PDF.
 */

import { session } from './auth.js';
import { can, rolesLabel } from './permissions.js';
import { esc, attr, refreshIcons, emptyState, setBusy } from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, orderBy, limit, getOne, getMany, getDirectory, newRef,
  setDoc, updateDoc, deleteDoc, deleteField, ts
} from './utils/api.js';
import { pickFiles } from './utils/upload.js';
import { companyProfile, primeCompanyProfile } from './utils/pdf.js';
import { formatDate, dayKey, timeAgo } from './utils/format.js';
import { dinarsInWords } from './utils/arabic-words.js';

/* ================================================================ basics */

export const SIZES = {
  a4: { w: 794, h: 1123, label: 'A4 عمودي' },
  a4l: { w: 1123, h: 794, label: 'A4 أفقي' }
};

const BRAND = [
  '#1C1C1C', '#FFFFFF', '#4070C8', '#2B4F94', '#FFC928', '#071A2F', '#F4F4F3',
  '#E3E3E0', '#8E8E8A', '#E5484D', '#2EAD6B', '#F59E0B', '#7C5CFF', '#14B8A6'
];
const FONTS = ['Cairo', 'Tahoma', 'Arial', 'Segoe UI', 'Times New Roman', 'Georgia', 'Courier New'];
const WEIGHTS = [[300, 'خفيف'], [400, 'عادي'], [600, 'متوسط'], [700, 'عريض'], [900, 'أسود']];
const MARGIN = 40;
const LOGO = 'assets/logo/luma-mark.png';
const LOGO_LIGHT = 'assets/logo/luma-mark-light.png';
const LOGOS = ['luma-mark', 'luma-mark-light', 'luma-mark-dark', 'luma-mark-yellow'].map((n) => `assets/logo/${n}.png`);

function isLight(c) {
  const m = /^#?([0-9a-f]{6})/i.exec(c || '');
  if (!m) return true;
  const n = parseInt(m[1], 16);
  return (((n >> 16) & 255) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 > 160;
}

/** Built-in papers an official design can stand in for. */
export const REPLACEABLE = [
  ['employment', 'عقد عمل لموظف', 'user-check'],
  ['termination', 'كتاب إنهاء خدمات', 'user-x'],
  ['salary-receipt', 'سند استلام راتب', 'wallet'],
  ['certificate', 'شهادة إتمام تدريب', 'award'],
  ['job-application', 'نموذج طلب توظيف', 'clipboard-list'],
  ['report', 'تقرير شهري لعميل', 'bar-chart-3'],
  ['ready-quote', 'عرض سعر جاهز', 'sparkles'],
  ['quote', 'عرض سعر جديد', 'file-text'],
  ['contract', 'عقد عميل', 'file-signature'],
  ['invoice', 'فاتورة', 'receipt']
];

/** What a built-in paper does that a designed copy of it does not. */
const ORIGINAL_DOES = {
  'ready-quote': 'النموذج الأصلي يحفظ العرض برقمه في الأرشيف. النسخة المعدّلة تُطبع فقط ولا تُحفظ فيه.',
  quote: 'النموذج الأصلي يحفظ العرض برقمه في الأرشيف. النسخة المعدّلة تُطبع فقط ولا تُحفظ فيه.',
  contract: 'النموذج الأصلي يسجّل العقد في النظام. النسخة المعدّلة تُطبع فقط ولا تُسجَّل.',
  invoice: 'النموذج الأصلي يسجّل الفاتورة في المالية. النسخة المعدّلة تُطبع فقط ولا تدخل الحسابات.',
  'salary-receipt': 'النموذج الأصلي يعبّئ المبالغ من كشف الرواتب. في النسخة المعدّلة تُكتب المبالغ يدوياً.',
  report: 'النموذج الأصلي يسحب مهام الشهر تلقائياً. في النسخة المعدّلة تُكتب الأعمال يدوياً.'
};

/** Figures worked out from the other fields of a paper, until typed over. */
const num = (v) => Number(String(v ?? '').replace(/[^\d.]/g, '')) || 0;
const fixed = (n) => (n ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '');
const EARNED = ['الراتب الأساسي', 'بدل المواصلات', 'المكافأة', 'العمل الإضافي', 'بدلات أخرى'];
const TAKEN = ['السلف', 'الغياب', 'الضمان الاجتماعي', 'خصومات أخرى'];
const sumOf = (v, keys) => keys.reduce((s, k) => s + num(v[k]), 0);
const SUMS = [
  ['مبلغ البند', (v) => fixed((num(v['الكمية'] ?? v['المدة'])) * num(v['سعر الوحدة']))],
  ['المجموع الفرعي', (v) => fixed(num(v['مبلغ البند']))],
  ['الإجمالي', (v) => fixed(num(v['المجموع الفرعي'] ?? v['مبلغ البند']))],
  ['إجمالي العقد', (v) => fixed(num(v['القيمة الشهرية']) * 3)],
  ['إجمالي الاستحقاقات', (v) => fixed(sumOf(v, EARNED))],
  ['إجمالي الاقتطاعات', (v) => fixed(sumOf(v, TAKEN))],
  ['صافي الراتب', (v) => fixed(Math.max(0, sumOf(v, EARNED) - sumOf(v, TAKEN)))],
  ['المبلغ كتابةً', (v) => {
    const total = num(v['صافي الراتب'] ?? v['الإجمالي']);
    return total ? dinarsInWords(total) : '';
  }]
];
/** A field that holds a date is picked from a calendar. */
const isDateToken = (t) => t.startsWith('تاريخ') || t === 'من تاريخ';

/** Placeholders the papers page knows how to fill, by where they come from. */
const TOKENS = {
  'عام': ['التاريخ', 'الشهر', 'السنة', 'رقم المستند'],
  'الشركة': ['اسم الشركة', 'اسم الوكالة', 'عنوان الشركة', 'هاتف الشركة', 'بريد الشركة', 'موقع الشركة'],
  'العميل': ['العميل', 'جهة الاتصال', 'هاتف العميل', 'بريد العميل', 'عنوان العميل'],
  'الموظف': ['الموظف', 'المسمى الوظيفي', 'هاتف الموظف', 'بريد الموظف'],
  'حر': ['الاسم', 'المبلغ', 'الموضوع', 'ملاحظات']
};
const TOKEN_RE = /\{\{\s*([^{}]{1,40}?)\s*\}\}/g;

const ICONS = [
  'phone', 'mail', 'map-pin', 'globe', 'instagram', 'facebook', 'twitter', 'linkedin', 'youtube',
  'star', 'heart', 'check-circle-2', 'award', 'calendar', 'clock', 'camera', 'video', 'image',
  'megaphone', 'rocket', 'sparkles', 'shield-check', 'thumbs-up', 'gift', 'shopping-bag',
  'trending-up', 'users', 'briefcase', 'zap', 'target'
];

const uid8 = () => Math.random().toString(36).slice(2, 10);
const clone = (v) => JSON.parse(JSON.stringify(v));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pascal = (name) => String(name).split('-').map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('');

/** Who may open the designer: the same people the database lets read designs. */
export function canDesign() {
  const c = session.claims;
  return can(c, 'documents.view') || can(c, 'papers.view') || can(c, 'finance.manage') || can(c, 'employees.edit');
}
/** Who approves a design as an official paper. */
export const canAdopt = () => can(session.claims, 'settings.manage');

/* ============================================================== elements */

function base(type, x, y, w, h, extra = {}) {
  return {
    id: uid8(), type, x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h),
    r: 0, o: 1, lock: false, hide: false, name: '', g: null, ...extra
  };
}
const T = (text, x, y, w, p = {}) => base('text', x, y, w, 40, {
  text, fs: 16, fw: 400, color: '#1C1C1C', align: 'right', lh: 1.6, ff: 'Cairo', bg: '', pad: 0, radius: 0, ...p
});
const S = (shape, x, y, w, h, p = {}) => base('shape', x, y, w, h, {
  shape, fill: '#4070C8', stroke: '', sw: 0, radius: 0, ...p
});
const I = (src, x, y, w, h, p = {}) => base('image', x, y, w, h, { src, fit: 'cover', radius: 0, flip: false, ...p });
const TB = (rows, x, y, w, p = {}) => base('table', x, y, w, 40, {
  rows, head: true, foot: false, fs: 13, color: '#1C1C1C', headBg: '#1C1C1C', headColor: '#FFFFFF',
  border: '#E3E3E0', zebra: true, align: 'right', ...p
});
const IC = (icon, x, y, s, p = {}) => base('icon', x, y, s, s, { icon, color: '#4070C8', sw: 2, ...p });
function group(els) {
  const g = uid8();
  els.forEach((e) => { e.g = g; });
  return els;
}
const blankPage = (bg = '#FFFFFF') => ({ id: uid8(), bg, els: [] });

const TYPE_LABEL = { text: 'نص', shape: 'شكل', image: 'صورة', table: 'جدول', icon: 'أيقونة' };
const TYPE_ICON = { text: 'type', shape: 'square', image: 'image', table: 'table', icon: 'smile' };

function elLabel(e) {
  if (e.name) return e.name;
  if (e.type === 'text') return (e.text || '').replace(/\*\*/g, '').split('\n')[0].slice(0, 28) || 'نص';
  return TYPE_LABEL[e.type] || 'عنصر';
}

/* ============================================================= rendering */

const srcOf = (src, assets) => (String(src || '').startsWith('asset:') ? (assets?.get(src.slice(6)) || '') : (src || ''));

function shapeSVG(e) {
  const w = Math.max(1, e.w);
  const h = Math.max(1, e.h);
  const sw = Math.max(0, Number(e.sw) || 0);
  const paint = `fill="${attr(e.fill || 'none')}" stroke="${attr(e.stroke || 'none')}" stroke-width="${sw}"`;
  const lineColor = attr(e.stroke || e.fill || '#1C1C1C');
  let body;
  switch (e.shape) {
    case 'ellipse':
      body = `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${Math.max(0, w / 2 - sw / 2)}" ry="${Math.max(0, h / 2 - sw / 2)}" ${paint}/>`;
      break;
    case 'line': {
      const lw = Math.max(1, sw || 2);
      // Round caps would swallow a short dash, so a broken line has square ends.
      const dash = e.dash === 'dot' ? ` stroke-dasharray="${lw * 2} ${lw * 2}"` : e.dash === 'dash' ? ` stroke-dasharray="${lw * 4} ${lw * 3}"` : '';
      body = `<line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="${lineColor}" stroke-width="${lw}" stroke-linecap="${dash ? 'butt' : 'round'}"${dash}/>`;
      break;
    }
    case 'arrow': {
      const lw = Math.max(1, sw || 3);
      const head = Math.min(w * 0.4, lw * 4 + 10);
      body = `<line x1="${head * 0.7}" y1="${h / 2}" x2="${w - lw / 2}" y2="${h / 2}" stroke="${lineColor}" stroke-width="${lw}" stroke-linecap="round"/>
        <path d="M0 ${h / 2} L${head} ${h / 2 - head * 0.55} L${head} ${h / 2 + head * 0.55} Z" fill="${lineColor}"/>`;
      break;
    }
    case 'triangle':
      body = `<polygon points="${w / 2},${sw} ${w - sw},${h - sw} ${sw},${h - sw}" ${paint} stroke-linejoin="round"/>`;
      break;
    case 'diamond':
      body = `<polygon points="${w / 2},${sw} ${w - sw},${h / 2} ${w / 2},${h - sw} ${sw},${h / 2}" ${paint} stroke-linejoin="round"/>`;
      break;
    case 'star': {
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const k = i % 2 ? 0.42 : 1;
        pts.push(`${(w / 2 + Math.cos(a) * (w / 2 - sw) * k).toFixed(1)},${(h / 2 + Math.sin(a) * (h / 2 - sw) * k + (h * 0.05)).toFixed(1)}`);
      }
      body = `<polygon points="${pts.join(' ')}" ${paint} stroke-linejoin="round"/>`;
      break;
    }
    default:
      body = `<rect x="${sw / 2}" y="${sw / 2}" width="${Math.max(0, w - sw)}" height="${Math.max(0, h - sw)}"
        rx="${Math.min(Number(e.radius) || 0, w / 2, h / 2)}" ${paint}/>`;
  }
  return `<svg width="100%" height="100%" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" overflow="visible">${body}</svg>`;
}

function iconSVG(e) {
  const node = window.lucide?.icons?.[pascal(e.icon)];
  if (!node) return '';
  const parts = node[0] === 'svg' ? node[2] : node;
  const inner = (parts || []).map(([tag, a]) =>
    `<${tag} ${Object.entries(a || {}).map(([k, v]) => `${k}="${attr(v)}"`).join(' ')}/>`).join('');
  return `<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="${attr(e.color || '#1C1C1C')}"
    stroke-width="${Number(e.sw) || 2}" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
}

/** Escaped text with **bold** runs made bold. */
const rich = (text) => esc(text || '').replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '<strong>$1</strong>');

function textHTML(text, editor) {
  const safe = rich(text);
  return editor ? safe.replace(/\{\{([^{}]{1,40}?)\}\}/g, '<span class="dz-token">{{$1}}</span>') : safe;
}

function tableHTML(e) {
  const rows = Array.isArray(e.rows) ? e.rows : [];
  const last = rows.length - 1;
  // "lines" is the look of the printed papers: rules under rows, no grid.
  const lines = e.look === 'lines';
  const widths = Array.isArray(e.cols) && e.cols.length === rows[0]?.length ? e.cols : null;
  const vars = lines ? `;--py:${Number(e.py) || 0}px;line-height:${e.lh || 1.8}` : '';
  return `<table class="dz-tbl${lines ? ' is-lines' : ''}" style="font-size:${e.fs}px;color:${attr(e.color)};text-align:${attr(e.align)};--b:${attr(e.border)}${vars}">
    ${widths ? `<colgroup>${widths.map((w) => `<col style="width:${(Number(w) * 100).toFixed(2)}%">`).join('')}</colgroup>` : ''}
    ${rows.map((row, ri) => {
      const head = e.head && ri === 0;
      const foot = e.foot && ri === last && last > 0;
      const tag = head ? 'th' : 'td';
      const style = head ? `background:${attr(e.headBg)};color:${attr(e.headColor)}`
        : (e.zebra && !foot && ri % 2 === 0 ? 'background:rgba(0,0,0,.035)' : '');
      return `<tr${foot ? ' class="is-foot"' : ''}>${row.map((cell, ci) => {
        let extra = '';
        if (e.aligns?.[ci]) extra += `;text-align:${attr(e.aligns[ci])}`;
        if (head && e.headFs) extra += `;font-size:${Number(e.headFs)}px`;
        if (!head && e.rh) extra += `;height:${Number(e.rh)}px`;
        // A figure reads left to right; a placeholder waiting for one does not.
        const ltr = !head && e.dirs?.[ci] === 'ltr' && !String(cell).includes('{{') ? ' dir="ltr"' : '';
        return `<${tag} data-cell="${ri}:${ci}"${ltr} style="${style}${extra}">${rich(cell)}</${tag}>`;
      }).join('')}</tr>`;
    }).join('')}
  </table>`;
}

function boxStyle(e) {
  const auto = e.type === 'text' || e.type === 'table';
  return `left:${e.x}px;top:${e.y}px;width:${e.w}px;${auto ? '' : `height:${e.h}px;`}`
    + (e.r ? `transform:rotate(${e.r}deg);` : '')
    + (e.o < 1 ? `opacity:${e.o};` : '');
}

/** One element as markup. `editor` adds what only the editor shows. */
export function elHTML(e, assets, { editor = false } = {}) {
  const cls = `dz-el dz-el--${e.type}${e.lock ? ' is-locked' : ''}${e.hide ? ' is-hidden' : ''}`;
  const data = editor ? ` data-el="${attr(e.id)}"` : '';
  const box = boxStyle(e);
  if (e.type === 'text') {
    const style = `${box}font-size:${e.fs}px;font-weight:${e.fw};color:${attr(e.color)};text-align:${attr(e.align)};`
      + `line-height:${e.lh};font-family:'${attr(e.ff || 'Cairo')}',Cairo,sans-serif;`
      + (e.bg ? `background:${attr(e.bg)};` : '') + (e.pad ? `padding:${e.pad}px;` : '')
      + (e.radius ? `border-radius:${e.radius}px;` : '') + (e.ls ? `letter-spacing:${e.ls}px;` : '')
      + (e.underline ? 'text-decoration:underline;' : '')
      + (e.nowrap ? 'white-space:pre;' : '')
      + (e.dir === 'auto' ? 'unicode-bidi:plaintext;' : e.dir === 'ltr' ? 'direction:ltr;' : '');
    return `<div class="${cls}"${data} style="${style}"><div class="dz-text">${textHTML(e.text, editor)}</div></div>`;
  }
  if (e.type === 'shape') return `<div class="${cls}"${data} style="${box}">${shapeSVG(e)}</div>`;
  if (e.type === 'icon') return `<div class="${cls}"${data} style="${box}">${iconSVG(e)}</div>`;
  if (e.type === 'image') {
    const src = srcOf(e.src, assets);
    return `<div class="${cls}"${data} style="${box}${e.radius ? `border-radius:${e.radius}px;` : ''}">
      ${src ? `<img src="${attr(src)}" alt="" draggable="false"
        style="object-fit:${e.fit === 'contain' ? 'contain' : 'cover'};${e.flip ? 'transform:scaleX(-1);' : ''}">`
        : '<span class="dz-img-missing"></span>'}
    </div>`;
  }
  if (e.type === 'table') return `<div class="${cls}"${data} style="${box}">${tableHTML(e)}</div>`;
  return '';
}

/** Replace {{placeholders}} in a copy of the pages. */
function fillPages(pages, values) {
  // Left empty inside a sentence it prints as a gap to write on; alone in its
  // box (a line under a name, a table cell) it prints as nothing.
  const sub = (s) => String(s ?? '').replace(TOKEN_RE, (m, key) => (key in values
    ? values[key] || (String(s).trim() === m ? '' : '……………') : m));
  return clone(pages).map((p) => ({
    ...p,
    els: p.els.map((e) => {
      if (e.type === 'text') return { ...e, text: sub(e.text) };
      if (e.type === 'table') return { ...e, rows: (e.rows || []).map((row) => row.map(sub)) };
      return e;
    })
  }));
}

/** Every {{placeholder}} the pages use, in order of first appearance. */
export function tokensOf(pages) {
  const found = [];
  const scan = (s) => { for (const m of String(s || '').matchAll(TOKEN_RE)) if (!found.includes(m[1])) found.push(m[1]); };
  for (const p of pages) for (const e of p.els) {
    if (e.type === 'text') scan(e.text);
    if (e.type === 'table') (e.rows || []).forEach((row) => row.forEach(scan));
  }
  return found;
}

/* ================================================================ export */

function outStage(pages, sz, assets) {
  const host = document.createElement('div');
  host.className = 'pdf-stage print-root dz-print';
  host.innerHTML = pages.map((p) => `
    <div class="dz-out${sz.w > sz.h ? ' is-wide' : ''}" style="width:${sz.w}px;height:${sz.h}px;background:${attr(p.bg || '#FFFFFF')}">
      ${p.els.filter((e) => !e.hide).map((e) => elHTML(e, assets)).join('')}
    </div>`).join('');
  document.body.append(host);
  return host;
}

async function settle(host) {
  await document.fonts?.ready;
  await Promise.all([...host.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
}

function download(blobOrUrl, name) {
  const a = document.createElement('a');
  const url = typeof blobOrUrl === 'string' ? blobOrUrl : URL.createObjectURL(blobOrUrl);
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  if (typeof blobOrUrl !== 'string') setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * Pages out as a PDF, PNG pictures, or to the printer.
 * @param {'pdf'|'png'|'print'} mode
 */
export async function exportPages(pages, sizeKey, assets, { mode = 'pdf', fileName = 'luma-design' } = {}) {
  const sz = SIZES[sizeKey] || SIZES.a4;
  const landscape = sz.w > sz.h;
  if (mode === 'print') return printPages(pages, sz, assets, landscape);
  if (!window.html2canvas || (mode === 'pdf' && !window.jspdf?.jsPDF)) {
    throw new Error('مكتبات التصدير لم تُحمَّل بعد. أعد المحاولة بعد لحظات.');
  }
  const host = outStage(pages, sz, assets);
  try {
    await settle(host);
    const nodes = [...host.children];
    const shot = (node, bg) => window.html2canvas(node, {
      scale: 2, backgroundColor: bg || '#FFFFFF', useCORS: true, logging: false,
      width: sz.w, height: sz.h, windowWidth: sz.w
    });
    if (mode === 'png') {
      for (let i = 0; i < nodes.length; i++) {
        const canvas = await shot(nodes[i], pages[i].bg);
        const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
        download(blob, `${fileName}${nodes.length > 1 ? `-${i + 1}` : ''}.png`);
      }
      return;
    }
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF({ orientation: landscape ? 'landscape' : 'portrait', unit: 'pt', format: 'a4' });
    const pw = pdf.internal.pageSize.getWidth();
    const ph = pdf.internal.pageSize.getHeight();
    for (let i = 0; i < nodes.length; i++) {
      const canvas = await shot(nodes[i], pages[i].bg);
      if (i) pdf.addPage('a4', landscape ? 'landscape' : 'portrait');
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, pw, ph, undefined, 'FAST');
    }
    pdf.setProperties({ title: fileName, creator: 'Luma Agency Management System' });
    pdf.save(`${fileName}.pdf`);
  } finally {
    host.remove();
  }
}

function printPages(pages, sz, assets, landscape) {
  const host = outStage(pages, sz, assets);
  host.classList.remove('pdf-stage');
  const style = document.createElement('style');
  style.textContent = `@page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 0; }`;
  document.head.append(style);
  document.body.classList.add('is-printing');
  const cleanup = () => {
    document.body.classList.remove('is-printing');
    host.remove();
    style.remove();
    window.removeEventListener('afterprint', cleanup);
  };
  window.addEventListener('afterprint', cleanup);
  settle(host).then(() => setTimeout(() => { window.print(); setTimeout(cleanup, 1500); }, 120));
}

async function thumbnail(page, sz, assets) {
  if (!window.html2canvas) return null;
  const host = outStage([page], sz, assets);
  try {
    await settle(host);
    const canvas = await window.html2canvas(host.firstElementChild, {
      scale: 0.26, backgroundColor: page.bg || '#FFFFFF', useCORS: true, logging: false,
      width: sz.w, height: sz.h, windowWidth: sz.w
    });
    return canvas.toDataURL('image/jpeg', 0.72);
  } finally {
    host.remove();
  }
}

/* ================================================================ images */

/** Read a picture small enough to keep in the database, keeping transparency. */
function shrinkImage(blob, max = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * k));
      canvas.height = Math.max(1, Math.round(img.height * k));
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const alpha = /png|webp|gif|svg/.test(blob.type || '');
      let data = canvas.toDataURL(alpha ? 'image/webp' : 'image/jpeg', 0.86);
      if (data.length > 700000) data = canvas.toDataURL(alpha ? 'image/webp' : 'image/jpeg', 0.7);
      if (data.length > 700000) return reject(new Error('الصورة كبيرة جداً. اختر صورة أصغر.'));
      resolve({ data, w: canvas.width, h: canvas.height });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('تعذّرت قراءة الصورة.')); };
    img.src = url;
  });
}

/* ============================================================ quick adds */

function today() { return formatDate(new Date()); }
function docNumber() { return `LUMA-${dayKey().slice(0, 4)}-${String(Math.floor(Math.random() * 9000) + 1000)}`; }

function headerBlock(W, company) {
  const els = [
    I(LOGO, W - MARGIN - 26, 38, 26, 72, { fit: 'contain', name: 'شعار لوما' }),
    T(company.legalName || 'شركة لوما للدعاية والإعلان', W - MARGIN - 26 - 14 - 360, 42, 360, { fs: 19, fw: 700, name: 'اسم الشركة', lh: 1.4 }),
    T(company.agencyName || 'Luma Agency', W - MARGIN - 26 - 14 - 360, 76, 360, { fs: 12, color: '#8E8E8A', name: 'الوكالة', lh: 1.4 }),
    T(`التاريخ: ${today()}\nالرقم: {{رقم المستند}}`, MARGIN, 44, 240, { fs: 12, color: '#5A5A57', align: 'left', lh: 1.8, name: 'التاريخ والرقم' }),
    S('rect', MARGIN, 128, W - MARGIN * 2, 3, { fill: '#4070C8', radius: 2, name: 'خط الترويسة' })
  ];
  return group(els);
}

function footerBlock(W, H, company) {
  const bits = [company.address, company.phone, company.email, company.website].filter(Boolean);
  return group([
    S('rect', MARGIN, H - 86, W - MARGIN * 2, 1, { fill: '#E3E3E0', name: 'خط التذييل' }),
    T(bits.join('   ·   ') || 'الأردن – عمان', MARGIN, H - 72, W - MARGIN * 2, { fs: 11, color: '#8E8E8A', align: 'center', name: 'بيانات التواصل' }),
    T(company.tagline || 'نلتزم قبل أن نبدأ', MARGIN, H - 50, W - MARGIN * 2, { fs: 10, color: '#B0B0AC', align: 'center', name: 'الشعار النصي' })
  ]);
}

function signatureBlock(x, y, label = 'التوقيع') {
  return group([
    T(label, x, y, 220, { fs: 12, color: '#8E8E8A', name: 'عنوان التوقيع' }),
    S('line', x, y + 58, 220, 12, { stroke: '#1C1C1C', sw: 1.5, fill: '', name: 'خط التوقيع' }),
    T('الاسم: ', x, y + 76, 220, { fs: 13, name: 'اسم الموقّع' })
  ]);
}

function stampBlock(cx, cy, company) {
  const c = '#2B4F94';
  return group([
    S('ellipse', cx - 78, cy - 78, 156, 156, { fill: '', stroke: c, sw: 3, o: 0.9, name: 'إطار الختم' }),
    S('ellipse', cx - 64, cy - 64, 128, 128, { fill: '', stroke: c, sw: 1.5, o: 0.9, name: 'إطار داخلي' }),
    T(company.legalName || 'شركة لوما', cx - 52, cy - 50, 104, { fs: 9, fw: 700, color: c, align: 'center', lh: 1.35, name: 'اسم الشركة' }),
    T('معتمد', cx - 58, cy - 13, 116, { fs: 24, fw: 900, color: c, align: 'center', lh: 1.2, name: 'معتمد' }),
    T(today(), cx - 58, cy + 22, 116, { fs: 9.5, color: c, align: 'center', lh: 1.4, name: 'تاريخ الختم' })
  ]);
}

/**
 * The quick adds, by group. `make(at)` returns the elements, placed around
 * `at` (the middle of the visible part of the page); `special` ones ask first.
 */
function quickAdds(company) {
  return [
    { group: 'نصوص', items: [
      { key: 'h1', label: 'عنوان رئيسي', icon: 'heading-1', make: (a) => [T('عنوان رئيسي', a.cx - 260, a.cy - 30, 520, { fs: 40, fw: 700, align: 'center', lh: 1.3, name: 'عنوان رئيسي' })] },
      { key: 'h2', label: 'عنوان فرعي', icon: 'heading-2', make: (a) => [T('عنوان فرعي', a.cx - 210, a.cy - 20, 420, { fs: 24, fw: 600, color: '#4070C8', align: 'center', lh: 1.4, name: 'عنوان فرعي' })] },
      { key: 'p', label: 'فقرة', icon: 'pilcrow', make: (a) => [T('اكتب هنا نص الفقرة. انقر مرتين على النص لتعديله، ومن الشريط الذي يظهر فوقه غيّر الخط والحجم واللون والمحاذاة.', a.cx - 280, a.cy - 40, 560, { fs: 15, lh: 1.9, color: '#3A3A38', name: 'فقرة' })] },
      { key: 'list', label: 'قائمة نقطية', icon: 'list', make: (a) => [T('•  البند الأول\n•  البند الثاني\n•  البند الثالث', a.cx - 220, a.cy - 50, 440, { fs: 15, lh: 2, name: 'قائمة' })] },
      { key: 'quote', label: 'اقتباس', icon: 'quote', make: (a) => [T('«نلتزم قبل أن نبدأ»', a.cx - 240, a.cy - 34, 480, { fs: 18, fw: 600, color: '#2B4F94', bg: '#EEF3FB', pad: 20, radius: 18, align: 'center', lh: 1.7, name: 'اقتباس' })] },
      { key: 'token', label: 'حقل متغير', icon: 'braces', special: 'token' }
    ] },
    { group: 'عناصر', items: [
      { key: 'banner', label: 'بنر', icon: 'rectangle-horizontal', make: (a) => group([
        S('rect', 0, a.cy - 95, a.W, 190, { fill: '#1C1C1C', name: 'خلفية البنر' }),
        S('rect', a.cx - 30, a.cy - 70, 60, 6, { fill: '#FFC928', radius: 3, name: 'لمسة' }),
        T('عنوان البنر', a.cx - 300, a.cy - 52, 600, { fs: 36, fw: 700, color: '#FFFFFF', align: 'center', lh: 1.3, name: 'عنوان البنر' }),
        T('سطر تعريفي قصير تحت العنوان', a.cx - 300, a.cy + 10, 600, { fs: 15, color: '#C9C9C6', align: 'center', name: 'نص البنر' })
      ]) },
      { key: 'header', label: 'ترويسة رسمية', icon: 'panel-top', make: (a) => headerBlock(a.W, company) },
      { key: 'footer', label: 'تذييل', icon: 'panel-bottom', make: (a) => footerBlock(a.W, a.H, company) },
      { key: 'price', label: 'سعر', icon: 'badge-dollar-sign', make: (a) => group([
        S('rect', a.cx - 115, a.cy - 70, 230, 140, { fill: '#4070C8', radius: 24, name: 'خلفية السعر' }),
        T('السعر', a.cx - 115, a.cy - 58, 230, { fs: 13, color: '#DCE6F8', align: 'center', name: 'عنوان السعر' }),
        T('250', a.cx - 115, a.cy - 36, 230, { fs: 50, fw: 900, color: '#FFFFFF', align: 'center', lh: 1.1, name: 'المبلغ' }),
        T('دينار أردني / شهرياً', a.cx - 115, a.cy + 26, 230, { fs: 13, color: '#FFFFFF', align: 'center', name: 'العملة' })
      ]) },
      { key: 'badge', label: 'شارة', icon: 'tag', make: (a) => [T('جديد', a.cx - 50, a.cy - 18, 100, { fs: 14, fw: 700, bg: '#FFC928', pad: 8, radius: 999, align: 'center', lh: 1.4, name: 'شارة' })] },
      { key: 'cta', label: 'زر دعوة', icon: 'mouse-pointer-click', make: (a) => [T('تواصل معنا الآن', a.cx - 120, a.cy - 26, 240, { fs: 17, fw: 700, color: '#FFFFFF', bg: '#1C1C1C', pad: 15, radius: 999, align: 'center', lh: 1.4, name: 'زر' })] },
      { key: 'note', label: 'ملاحظة', icon: 'sticky-note', make: (a) => [T('ملاحظة: اكتب هنا ما يجب التنبّه له.', a.cx - 260, a.cy - 32, 520, { fs: 14, color: '#6B5300', bg: '#FFF4CC', pad: 18, radius: 16, lh: 1.8, name: 'ملاحظة' })] },
      { key: 'stats', label: 'أرقام', icon: 'bar-chart-2', make: (a) => group([0, 1, 2].flatMap((i) => {
        const x = a.cx - 270 + i * 185;
        return [
          S('rect', x, a.cy - 60, 170, 120, { fill: '#F4F4F3', radius: 20, name: `بطاقة ${i + 1}` }),
          T(['+120', '98%', '24'][i], x, a.cy - 44, 170, { fs: 34, fw: 900, color: '#4070C8', align: 'center', lh: 1.2, name: `رقم ${i + 1}` }),
          T(['منشور', 'رضا العملاء', 'عميلاً'][i], x, a.cy + 8, 170, { fs: 13, color: '#5A5A57', align: 'center', name: `وصف ${i + 1}` })
        ];
      })) },
      { key: 'divider', label: 'فاصل', icon: 'minus', make: (a) => [S('line', a.cx - 300, a.cy - 6, 600, 12, { stroke: '#E3E3E0', sw: 2, fill: '', name: 'فاصل' })] }
    ] },
    { group: 'مستندات', items: [
      { key: 'table', label: 'جدول', icon: 'table', make: (a) => [TB([['العمود الأول', 'العمود الثاني', 'العمود الثالث'], ['—', '—', '—'], ['—', '—', '—'], ['—', '—', '—']], a.cx - 300, a.cy - 80, 600, { name: 'جدول' })] },
      { key: 'ptable', label: 'جدول أسعار', icon: 'receipt', make: (a) => [TB([
        ['البند', 'الكمية', 'السعر', 'المجموع'],
        ['تصميم منشورات', '12', '15', '180'],
        ['مونتاج فيديو', '4', '40', '160'],
        ['جلسة تصوير', '1', '120', '120'],
        ['', '', 'المجموع', '460 د.أ']
      ], a.cx - 320, a.cy - 100, 640, { foot: true, name: 'جدول أسعار' })] },
      { key: 'sign', label: 'توقيع', icon: 'pen-line', make: (a) => signatureBlock(a.cx - 110, a.cy - 40) },
      { key: 'stamp', label: 'ختم', icon: 'stamp', make: (a) => stampBlock(a.cx, a.cy, company) },
      { key: 'date', label: 'تاريخ', icon: 'calendar', make: (a) => [T(`التاريخ: ${today()}`, a.cx - 140, a.cy - 14, 280, { fs: 14, name: 'التاريخ' })] },
      { key: 'docno', label: 'رقم مستند', icon: 'hash', make: (a) => [T(`رقم المستند: ${docNumber()}`, a.cx - 160, a.cy - 14, 320, { fs: 14, name: 'رقم المستند' })] }
    ] },
    { group: 'أشكال', items: [
      { key: 'rect', label: 'مستطيل', icon: 'square', make: (a) => [S('rect', a.cx - 110, a.cy - 70, 220, 140, { name: 'مستطيل' })] },
      { key: 'round', label: 'مستدير', icon: 'square-dashed', make: (a) => [S('rect', a.cx - 110, a.cy - 70, 220, 140, { radius: 28, fill: '#F4F4F3', name: 'مستطيل مستدير' })] },
      { key: 'circle', label: 'دائرة', icon: 'circle', make: (a) => [S('ellipse', a.cx - 80, a.cy - 80, 160, 160, { fill: '#FFC928', name: 'دائرة' })] },
      { key: 'line', label: 'خط', icon: 'slash', make: (a) => [S('line', a.cx - 150, a.cy - 6, 300, 12, { stroke: '#1C1C1C', sw: 3, fill: '', name: 'خط' })] },
      { key: 'arrow', label: 'سهم', icon: 'move-left', make: (a) => [S('arrow', a.cx - 120, a.cy - 15, 240, 30, { stroke: '#1C1C1C', sw: 3, fill: '', name: 'سهم' })] },
      { key: 'triangle', label: 'مثلث', icon: 'triangle', make: (a) => [S('triangle', a.cx - 80, a.cy - 70, 160, 140, { fill: '#4070C8', name: 'مثلث' })] },
      { key: 'star', label: 'نجمة', icon: 'star', make: (a) => [S('star', a.cx - 75, a.cy - 75, 150, 150, { fill: '#FFC928', name: 'نجمة' })] },
      { key: 'diamond', label: 'معيّن', icon: 'diamond', make: (a) => [S('diamond', a.cx - 75, a.cy - 75, 150, 150, { fill: '#2B4F94', name: 'معيّن' })] }
    ] },
    { group: 'صور وأيقونات', items: [
      { key: 'upload', label: 'رفع صورة', icon: 'image-plus', special: 'upload' },
      { key: 'logo', label: 'شعار لوما', icon: 'gem', make: (a) => [I(isLight(a.bg) ? LOGO : LOGO_LIGHT, a.cx - 30, a.cy - 84, 60, 168, { fit: 'contain', name: 'شعار لوما' })] },
      { key: 'icons', label: 'أيقونة', icon: 'smile', special: 'icons' }
    ] },
    { group: 'من النظام', items: [
      { key: 'client', label: 'عميل', icon: 'briefcase', special: 'client' },
      { key: 'employee', label: 'موظف', icon: 'user-round', special: 'employee' },
      { key: 'report', label: 'تقرير جاهز', icon: 'file-bar-chart', special: 'report' }
    ] }
  ];
}

/* ============================================================= templates */

const TEMPLATES = {
  blank: { label: 'صفحة فارغة', icon: 'file', size: 'a4', build: () => [blankPage()] },
  letter: {
    label: 'ورقة رسمية مروّسة', icon: 'file-text', size: 'a4',
    build: ({ W, H, company }) => [{ ...blankPage(), els: [
      ...headerBlock(W, company),
      T('الموضوع: {{الموضوع}}', MARGIN, 170, W - MARGIN * 2, { fs: 18, fw: 700, name: 'الموضوع' }),
      T('السادة {{العميل}} المحترمين،\nتحية طيبة وبعد،\n\nاكتب هنا نص الكتاب. يمكنك إضافة جداول وصور وأرقام من الإضافات السريعة على اليمين.', MARGIN, 220, W - MARGIN * 2, { fs: 15, lh: 2, name: 'نص الكتاب' }),
      ...signatureBlock(MARGIN, H - 260, 'المفوّض بالتوقيع'),
      ...footerBlock(W, H, company)
    ] }]
  },
  poster: {
    label: 'إعلان / بوستر', icon: 'megaphone', size: 'a4',
    build: ({ W, H }) => [{ ...blankPage('#1C1C1C'), els: [
      S('ellipse', W - 320, -160, 520, 520, { fill: '#4070C8', o: 0.9, name: 'دائرة زخرفية' }),
      S('ellipse', -140, H - 300, 380, 380, { fill: '#FFC928', o: 0.95, name: 'دائرة زخرفية' }),
      T('عرض خاص', W / 2 - 80, 300, 160, { fs: 15, fw: 700, bg: '#FFC928', pad: 8, radius: 999, align: 'center', lh: 1.4, name: 'شارة' }),
      T('باقة التسويق الشهرية', 80, 370, W - 160, { fs: 54, fw: 900, color: '#FFFFFF', align: 'center', lh: 1.25, name: 'العنوان' }),
      T('تصميم · تصوير · مونتاج · إدارة صفحات', 80, 520, W - 160, { fs: 18, color: '#C9C9C6', align: 'center', name: 'الوصف' }),
      ...group([
        S('rect', W / 2 - 120, 610, 240, 150, { fill: '#4070C8', radius: 26, name: 'خلفية السعر' }),
        T('250', W / 2 - 120, 632, 240, { fs: 58, fw: 900, color: '#FFFFFF', align: 'center', lh: 1.1, name: 'المبلغ' }),
        T('دينار / شهرياً', W / 2 - 120, 706, 240, { fs: 14, color: '#FFFFFF', align: 'center', name: 'العملة' })
      ]),
      T('تواصل معنا الآن', W / 2 - 130, 830, 260, { fs: 18, fw: 700, color: '#1C1C1C', bg: '#FFFFFF', pad: 15, radius: 999, align: 'center', lh: 1.4, name: 'زر' }),
      I(LOGO_LIGHT, W / 2 - 18, H - 150, 36, 100, { fit: 'contain', name: 'شعار لوما' })
    ] }]
  },
  certificate: {
    label: 'شهادة', icon: 'award', size: 'a4l',
    build: ({ W, H, company }) => [{ ...blankPage('#FFFDF7'), els: [
      S('rect', 24, 24, W - 48, H - 48, { fill: '', stroke: '#2B4F94', sw: 4, radius: 18, name: 'إطار' }),
      S('rect', 40, 40, W - 80, H - 80, { fill: '', stroke: '#FFC928', sw: 2, radius: 12, name: 'إطار داخلي' }),
      I(LOGO, W / 2 - 18, 70, 36, 100, { fit: 'contain', name: 'شعار لوما' }),
      T('شهادة تقدير', 100, 190, W - 200, { fs: 48, fw: 900, color: '#2B4F94', align: 'center', lh: 1.3, name: 'العنوان' }),
      T('تُمنح هذه الشهادة إلى', 100, 275, W - 200, { fs: 18, color: '#5A5A57', align: 'center', name: 'تمهيد' }),
      T('{{الاسم}}', 100, 315, W - 200, { fs: 38, fw: 700, align: 'center', lh: 1.4, name: 'الاسم' }),
      T('تقديراً لجهوده المميزة والتزامه، مع تمنياتنا له بدوام التوفيق والنجاح.', 160, 395, W - 320, { fs: 16, color: '#3A3A38', align: 'center', lh: 1.9, name: 'النص' }),
      ...signatureBlock(W - 120 - 220, H - 210, 'المدير العام'),
      ...stampBlock(190, H - 170, company),
      T(`التاريخ: ${today()}`, W / 2 - 140, H - 110, 280, { fs: 13, color: '#5A5A57', align: 'center', name: 'التاريخ' })
    ] }]
  },
  quote: {
    label: 'عرض سعر مختصر', icon: 'receipt', size: 'a4',
    build: ({ W, H, company }) => [{ ...blankPage(), els: [
      ...headerBlock(W, company),
      T('عرض سعر', MARGIN, 168, W - MARGIN * 2, { fs: 30, fw: 900, name: 'العنوان' }),
      T('مقدّم إلى: {{العميل}}\nجهة الاتصال: {{جهة الاتصال}}', MARGIN, 220, W - MARGIN * 2, { fs: 14, lh: 1.9, color: '#3A3A38', name: 'العميل' }),
      TB([['البند', 'الكمية', 'السعر', 'المجموع'], ['تصميم منشورات', '12', '15', '180'], ['مونتاج فيديو', '4', '40', '160'], ['جلسة تصوير', '1', '120', '120'], ['', '', 'المجموع', '460 د.أ']], MARGIN, 300, W - MARGIN * 2, { foot: true, name: 'جدول الأسعار' }),
      T('العرض صالح لمدة 15 يوماً من تاريخه. الأسعار بالدينار الأردني.', MARGIN, 560, W - MARGIN * 2, { fs: 13, color: '#6B5300', bg: '#FFF4CC', pad: 16, radius: 14, lh: 1.8, name: 'ملاحظة' }),
      ...signatureBlock(MARGIN, H - 260, 'عن الشركة'),
      ...footerBlock(W, H, company)
    ] }]
  }
};

/* ============================================================== entry */

export async function render(container, ctx) {
  if (!canDesign()) {
    container.innerHTML = '<div class="page__inner"></div>';
    container.firstElementChild.innerHTML = emptyState({ icon: 'lock', title: 'لا تملك صلاحية مصمم الأوراق' });
    return null;
  }
  const id = ctx?.params?.id;
  if (id) return editor(container, id, ctx);
  return gallery(container);
}

/* ============================================================== gallery */

async function gallery(container) {
  const adopt = canAdopt();
  container.innerHTML = `
    <div class="page__inner dz-gallery">
      <div class="page-head">
        <div>
          <div class="page-head__title">مصمم الأوراق</div>
          <div class="page-head__sub">صمّم أوراقك بحرية — ثم احفظها أو صدّرها أو اعتمدها مستنداً رسمياً</div>
        </div>
        <div class="page-head__actions">
          <a class="btn btn--secondary" href="#/documents?tab=papers"><i data-lucide="files"></i> الأوراق الرسمية</a>
          <a class="btn btn--primary" href="#/designer/new"><i data-lucide="plus"></i> تصميم جديد</a>
        </div>
      </div>

      <div class="fw-700">الأوراق الرسمية</div>
      <div class="fs-xs text-muted mb-3">افتح أي ورقة وعدّل نصها وشكلها، ثم احفظها أو اعتمدها بدل الأصلية.</div>
      <div class="dz-templates mb-5" id="dz-official">${officialTiles([])}</div>

      <div class="fw-700 mb-3">ابدأ من قالب</div>
      <div class="dz-templates mb-5">
        ${Object.entries(TEMPLATES).map(([key, t]) => `
          <a class="dz-tpl" href="#/designer/new?t=${key}">
            <span class="dz-tpl__art${SIZES[t.size].w > SIZES[t.size].h ? ' is-wide' : ''}"><i data-lucide="${t.icon}"></i></span>
            <span class="dz-tpl__name">${esc(t.label)}</span>
            <span class="dz-tpl__size">${esc(SIZES[t.size].label)}</span>
          </a>`).join('')}
      </div>

      <div id="dz-pending"></div>
      <div class="flex items-center justify-between gap-3 mb-3" style="flex-wrap:wrap">
        <div class="fw-700">التصاميم المحفوظة</div>
        <div class="dz-gfilter" id="dz-gfilter">
          <button class="hc-chip is-active" data-f="all">الكل</button>
          <button class="hc-chip" data-f="mine">تصاميمي</button>
          <button class="hc-chip" data-f="official">المعتمدة</button>
        </div>
      </div>
      <div class="dz-cards" id="dz-cards">${'<div class="skeleton dz-card-skel"></div>'.repeat(4)}</div>
    </div>`;
  refreshIcons(container);

  let designs = [];
  let filter = 'all';
  const host = container.querySelector('#dz-cards');

  const badge = (d) => d.official ? '<span class="badge badge--success">معتمد</span>'
    : d.review?.status === 'pending' ? '<span class="badge badge--warning">بانتظار الاعتماد</span>'
      : d.review?.status === 'rejected' ? '<span class="badge badge--danger">مرفوض</span>' : '';

  function card(d) {
    const wide = d.size === 'a4l';
    const replaces = REPLACEABLE.find(([k]) => k === d.officialFor)?.[1];
    return `
      <div class="dz-card" data-id="${attr(d.id)}">
        <a class="dz-card__thumb${wide ? ' is-wide' : ''}" href="#/designer/${attr(d.id)}">
          ${d.thumb ? `<img src="${attr(d.thumb)}" alt="" loading="lazy">` : '<i data-lucide="file"></i>'}
        </a>
        <div class="dz-card__body">
          <div class="dz-card__title">${esc(d.title || 'تصميم بدون عنوان')}</div>
          <div class="dz-card__meta">${badge(d)} ${esc(d.updatedByName || d.createdByName || '')}
            · ${esc(timeAgo(d.updatedAt) || '')}${d.pageCount > 1 ? ` · ${d.pageCount} صفحات` : ''}</div>
          ${replaces ? `<div class="dz-card__meta">بدل: ${esc(replaces)}</div>` : ''}
        </div>
        <div class="dz-card__actions">
          <button class="icon-btn" data-act="copy" title="نسخة" aria-label="نسخة"><i data-lucide="copy"></i></button>
          ${(adopt || (d.createdBy === session.uid && !d.official))
            ? '<button class="icon-btn" data-act="delete" title="حذف" aria-label="حذف"><i data-lucide="trash-2"></i></button>' : ''}
        </div>
      </div>`;
  }

  function paint() {
    container.querySelector('#dz-official').innerHTML = officialTiles(designs);
    const list = designs.filter((d) => filter === 'all' || (filter === 'mine' ? d.createdBy === session.uid : d.official));
    host.innerHTML = list.length ? list.map(card).join('')
      : emptyState({ icon: 'pen-tool', title: 'لا تصاميم بعد', text: 'ابدأ من قالب أعلاه أو من «تصميم جديد».' });
    const pending = adopt ? designs.filter((d) => d.review?.status === 'pending' && !d.official) : [];
    container.querySelector('#dz-pending').innerHTML = pending.length ? `
      <div class="card dz-pending mb-5">
        <div class="card__head"><div class="card__title"><i data-lucide="stamp"></i> بانتظار اعتمادك (${pending.length})</div></div>
        ${pending.map((d) => `
          <div class="dz-pending__row">
            <div><div class="fw-700">${esc(d.title)}</div>
              <div class="fs-xs text-muted">من ${esc(d.review?.byName || d.createdByName || '')}
                ${d.review?.replaces ? ` · بدل «${esc(REPLACEABLE.find(([k]) => k === d.review.replaces)?.[1] || '')}»` : ' · مستند رسمي جديد'}</div></div>
            <a class="btn btn--primary btn--sm" href="#/designer/${attr(d.id)}">مراجعة واعتماد</a>
          </div>`).join('')}
      </div>` : '';
    refreshIcons(container);
  }

  container.querySelector('#dz-gfilter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-f]');
    if (!b) return;
    filter = b.dataset.f;
    container.querySelectorAll('#dz-gfilter [data-f]').forEach((x) => x.classList.toggle('is-active', x === b));
    paint();
  });

  host.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('[data-id]').dataset.id;
    const d = designs.find((x) => x.id === id);
    if (btn.dataset.act === 'copy') {
      setBusy(btn, true);
      try {
        const nid = await copyDesign(d);
        location.hash = `#/designer/${nid}`;
      } catch (err) { reportError(err, 'designer copy'); } finally { setBusy(btn, false); }
    }
    if (btn.dataset.act === 'delete') {
      const ok = await confirmDialog({
        title: 'حذف التصميم', danger: true, confirmText: 'حذف',
        message: `سيُحذف «${esc(d.title)}» نهائياً.${d.official ? ' وهو مستند رسمي معتمد: سيُلغى اعتماده.' : ''}`
      });
      if (!ok) return;
      try {
        if (d.official) await unadopt(d.id);
        await deleteDesign(d.id);
        designs = designs.filter((x) => x.id !== id);
        paint();
        toastSuccess('حُذف التصميم.');
      } catch (err) { reportError(err, 'designer delete'); }
    }
  });

  try {
    designs = await getMany(query(col('designs'), orderBy('updatedAt', 'desc'), limit(120)));
  } catch (err) {
    host.innerHTML = emptyState({ icon: 'shield-alert', title: 'تعذّر تحميل التصاميم', text: err.message || '' });
    return null;
  }
  paint();
  return null;
}

/**
 * One tile per built-in paper. It opens the approved copy if there is one,
 * else the copy being worked on, else a fresh one made from the original.
 */
function officialTiles(designs) {
  return REPLACEABLE.map(([key, label, icon]) => {
    const adopted = designs.find((d) => d.official && d.officialFor === key);
    const draft = adopted ? null : designs.find((d) => !d.official && d.basedOn === key && d.createdBy === session.uid);
    const open = adopted || draft;
    const fresh = `#/designer/new?paper=${key}`;
    return `
      <div class="dz-tpl dz-tpl--paper">
        <a class="dz-tpl__main" href="${open ? `#/designer/${attr(open.id)}` : fresh}">
          <span class="dz-tpl__art">${open?.thumb ? `<img src="${attr(open.thumb)}" alt="">` : `<i data-lucide="${icon}"></i>`}</span>
          <span class="dz-tpl__name">${esc(label)}</span>
          <span class="dz-tpl__size">${adopted ? 'معدّلة ومعتمدة' : draft ? 'تعديلك المحفوظ' : 'النسخة الأصلية'}</span>
        </a>
        ${open ? `<a class="dz-tpl__fresh" href="${fresh}">نسخة جديدة من الأصل</a>` : ''}
      </div>`;
  }).join('');
}

async function loadAssets(id) {
  const list = await getMany(query(col('designs', id, 'assets'), limit(80))).catch(() => []);
  return new Map(list.map((a) => [a.id, a.data]));
}

async function copyDesign(d) {
  const full = d.content ? d : await getOne('designs', d.id);
  const assets = await loadAssets(d.id);
  const target = newRef('designs');
  for (const [aid, data] of assets) {
    await setDoc(ref('designs', target.id, 'assets', aid), { data, createdBy: session.uid, createdAt: ts() });
  }
  await setDoc(target, {
    title: `${full.title || 'تصميم'} (نسخة)`, size: full.size || 'a4', content: full.content,
    pageCount: full.pageCount || 1, thumb: full.thumb || null, basedOn: full.basedOn || null,
    createdBy: session.uid, createdByName: session.displayName, createdAt: ts(),
    updatedAt: ts(), updatedBy: session.uid, updatedByName: session.displayName,
    official: false, officialFor: null, review: null
  });
  return target.id;
}

async function deleteDesign(id) {
  const assets = await getMany(query(col('designs', id, 'assets'), limit(80))).catch(() => []);
  await Promise.all(assets.map((a) => deleteDoc(ref('designs', id, 'assets', a.id)).catch(() => {})));
  await deleteDoc(ref('designs', id));
}

/* ======================================================== official papers */

/** The official papers map: designId → { title, replaces, icon, … }. */
export async function loadOfficialPapers() {
  const doc = await getOne('settings', 'officialPapers').catch(() => null);
  return doc?.items || {};
}

async function adopt(designId, { title, replaces, icon }) {
  const items = await loadOfficialPapers();
  // One design per built-in paper: whatever stood in for it before steps down.
  for (const [otherId, item] of Object.entries(items)) {
    if (otherId !== designId && replaces && item.replaces === replaces) {
      await updateDoc(ref('settings', 'officialPapers'), { [`items.${otherId}`]: deleteField() });
      await updateDoc(ref('designs', otherId), { official: false, officialFor: null }).catch(() => {});
    }
  }
  await setDoc(ref('settings', 'officialPapers'), {
    items: { [designId]: { title, replaces: replaces || null, icon: icon || 'file-badge', adoptedBy: session.uid, adoptedByName: session.displayName, adoptedAt: ts() } }
  }, { merge: true });
  await updateDoc(ref('designs', designId), {
    official: true, officialFor: replaces || null,
    review: { status: 'approved', by: session.uid, byName: session.displayName, at: ts(), replaces: replaces || null }
  });
}

async function unadopt(designId) {
  await updateDoc(ref('settings', 'officialPapers'), { [`items.${designId}`]: deleteField() }).catch(() => {});
  await updateDoc(ref('designs', designId), { official: false, officialFor: null });
}

/** Values for the placeholders that come from the system. */
function knownValues({ client = null, employee = null } = {}) {
  const co = companyProfile();
  const now = new Date();
  const [y, m] = dayKey().split('-').map(Number);
  const v = {
    'التاريخ': formatDate(now),
    'الشهر': `${m} / ${y}`,
    'السنة': String(dayKey().slice(0, 4)),
    'رقم المستند': docNumber(),
    'اسم الشركة': co.legalName || '',
    'اسم الوكالة': co.agencyName || '',
    'عنوان الشركة': co.address || '',
    'هاتف الشركة': co.phone || '',
    'بريد الشركة': co.email || '',
    'موقع الشركة': co.website || ''
  };
  if (client) Object.assign(v, {
    'العميل': client.name || '', 'جهة الاتصال': client.contactPerson || '', 'هاتف العميل': client.phone || '',
    'بريد العميل': client.email || '', 'عنوان العميل': client.address || ''
  });
  if (employee) Object.assign(v, {
    'الموظف': employee.displayName || '', 'المسمى الوظيفي': rolesLabel(employee.roles || []),
    'هاتف الموظف': employee.phone || '', 'بريد الموظف': employee.personalEmail || ''
  });
  return v;
}

/**
 * Make an official paper from its design: ask for its placeholders, then
 * print it or save it as a PDF.
 * @param {string} designId
 * @param {{original?:Function}} o  opens the built-in paper it stands in for
 */
export async function openOfficialPaper(designId, { original = null } = {}) {
  const d = await getOne('designs', designId);
  if (!d) { toastError('التصميم غير موجود.'); return; }
  await primeCompanyProfile().catch(() => {});
  const pages = parseContent(d.content);
  const assets = await loadAssets(designId);
  const tokens = tokensOf(pages);
  const clientTokens = TOKENS['العميل'].some((t) => tokens.includes(t));
  const employeeTokens = TOKENS['الموظف'].some((t) => tokens.includes(t));
  const [clients, people] = await Promise.all([
    clientTokens && can(session.claims, 'clients.view')
      ? getMany(query(col('clients'), orderBy('name'), limit(300))).catch(() => []) : [],
    employeeTokens ? getDirectory().catch(() => []) : []
  ]);
  const known = knownValues();

  openModal({
    title: esc(d.title || 'مستند رسمي'),
    subtitle: 'مستند رسمي معتمد',
    size: 'md',
    bodyHTML: `
      <div class="dz-fill">
        <img class="dz-fill__thumb${d.size === 'a4l' ? ' is-wide' : ''}" src="${attr(d.thumb || '')}" alt="">
        <div class="dz-fill__form">
          ${clientTokens && clients.length ? `
            <label class="field"><span class="field__label">العميل</span>
              <select class="select" id="of-client"><option value="">— اختر لتعبئة بيانات العميل —</option>
                ${clients.filter((c) => (c.status || 'active') === 'active').map((c) => `<option value="${attr(c.id)}">${esc(c.name)}</option>`).join('')}
              </select></label>` : ''}
          ${employeeTokens && people.length ? `
            <label class="field"><span class="field__label">الموظف</span>
              <select class="select" id="of-employee"><option value="">— اختر لتعبئة بيانات الموظف —</option>
                ${people.filter((u) => u.status !== 'disabled').map((u) => `<option value="${attr(u.id)}">${esc(u.displayName || '')}</option>`).join('')}
              </select></label>` : ''}
          ${tokens.length ? tokens.map((t, i) => `
            <label class="field"><span class="field__label">${esc(t)}</span>
              <input class="input" data-token="${attr(t)}" id="of-t${i}"
                ${isDateToken(t) ? 'type="date"' : `value="${attr(known[t] ?? '')}"`}></label>`).join('')
            : '<p class="text-muted fs-sm">لا حقول متغيرة في هذا المستند — جاهز للطباعة.</p>'}
        </div>
      </div>`,
    footerHTML: `
      ${original ? '<button class="btn btn--ghost" id="of-original" type="button">النموذج الأصلي</button>' : ''}
      <span style="flex:1"></span>
      <button class="btn btn--secondary" id="of-print" type="button"><i data-lucide="printer"></i> طباعة</button>
      <button class="btn btn--primary" id="of-pdf" type="button"><i data-lucide="download"></i> PDF</button>`,
    onMount(api) {
      const fillFrom = (values) => {
        api.root.querySelectorAll('[data-token]').forEach((input) => {
          if (input.dataset.token in values && values[input.dataset.token] !== '') input.value = values[input.dataset.token];
        });
      };
      api.$('#of-client')?.addEventListener('change', (e) =>
        fillFrom(knownValues({ client: clients.find((c) => c.id === e.target.value) })));
      api.$('#of-employee')?.addEventListener('change', (e) =>
        fillFrom(knownValues({ employee: people.find((u) => u.id === e.target.value) })));
      // A pay line left empty is signed as zero, as on the printed receipt.
      const values = () => Object.fromEntries([...api.root.querySelectorAll('[data-token]')]
        .map((input) => {
          const t = input.dataset.token;
          if (input.type === 'date') return [t, input.value ? formatDate(input.value) : ''];
          if (EARNED.includes(t) || TAKEN.includes(t)) return [t, fixed(num(input.value)) || '0.00'];
          return [t, input.value.trim()];
        }));
      // Totals, the net and its words follow the figures; a field typed into
      // keeps what was typed.
      api.$('.dz-fill__form')?.addEventListener('input', (e) => {
        if (!e.target.dataset.token) return;
        e.target.dataset.typed = e.target.value ? '1' : '';
        for (const [token, work] of SUMS) {
          const input = api.root.querySelector(`[data-token="${token}"]`);
          if (input && !input.dataset.typed) input.value = work(values());
        }
      });
      const run = async (mode, btn) => {
        setBusy(btn, true);
        try {
          await exportPages(fillPages(pages, values()), d.size, assets, { mode, fileName: `luma-${(d.title || 'paper').replace(/\s+/g, '-')}` });
        } catch (err) { reportError(err, 'official paper export'); } finally { setBusy(btn, false); }
      };
      api.$('#of-print').addEventListener('click', (e) => run('print', e.currentTarget));
      api.$('#of-pdf').addEventListener('click', (e) => run('pdf', e.currentTarget));
      api.$('#of-original')?.addEventListener('click', () => { api.close(); original(); });
    }
  });
}

function parseContent(content) {
  try {
    const data = typeof content === 'string' ? JSON.parse(content) : content;
    const pages = Array.isArray(data?.pages) ? data.pages : [];
    return pages.length ? pages.map((p) => ({ id: p.id || uid8(), bg: p.bg || '#FFFFFF', els: Array.isArray(p.els) ? p.els : [] }))
      : [blankPage()];
  } catch { return [blankPage()]; }
}

/* =============================================================== editor */

async function editor(container, routeId, ctx) {
  const shell = document.getElementById('app-shell');
  shell?.classList.add('is-designer');
  await primeCompanyProfile().catch(() => {});
  const company = companyProfile();

  /* ------------------------------------------------------------ load */
  const isNew = routeId === 'new';
  const docId = isNew ? newRef('designs').id : routeId;
  const meta = {
    title: 'تصميم بدون عنوان', size: 'a4', official: false, officialFor: null, review: null,
    createdBy: session.uid, thumb: null
  };
  let pages;
  let assets = new Map();

  if (!isNew) {
    container.innerHTML = '<div class="page__inner"><div class="skeleton" style="height:60vh;border-radius:24px"></div></div>';
    let d = null;
    try { d = await getOne('designs', docId); } catch (err) { reportError(err, 'designer load'); }
    if (!container.isConnected) return () => shell?.classList.remove('is-designer');
    if (!d) {
      container.innerHTML = `<div class="page__inner">${emptyState({ icon: 'file-x', title: 'التصميم غير موجود', action: '<a class="btn btn--primary" href="#/designer">كل التصاميم</a>' })}</div>`;
      shell?.classList.remove('is-designer');
      return null;
    }
    Object.assign(meta, {
      title: d.title || meta.title, size: d.size || 'a4', official: !!d.official, officialFor: d.officialFor || null,
      review: d.review || null, createdBy: d.createdBy, thumb: d.thumb || null, basedOn: d.basedOn || null
    });
    pages = parseContent(d.content);
    assets = await loadAssets(docId);
  } else if (REPLACEABLE.some(([k]) => k === ctx?.query?.paper)) {
    const [key, label] = REPLACEABLE.find(([k]) => k === ctx.query.paper);
    container.innerHTML = '<div class="page__inner"><div class="skeleton" style="height:60vh;border-radius:24px"></div></div>';
    try {
      const { buildPaperPages } = await import('./designer-papers.js');
      pages = await buildPaperPages(key, { T, S, I, TB, group, blankPage });
      meta.title = label;
      meta.basedOn = key;
    } catch (err) {
      reportError(err, 'designer paper');
      pages = [blankPage()];
    }
    if (!container.isConnected) return () => shell?.classList.remove('is-designer');
  } else {
    const tpl = TEMPLATES[ctx?.query?.t] || TEMPLATES.blank;
    meta.size = ctx?.query?.size === 'a4l' ? 'a4l' : tpl.size;
    meta.title = tpl === TEMPLATES.blank ? 'تصميم بدون عنوان' : tpl.label;
    const sz = SIZES[meta.size];
    pages = tpl.build({ W: sz.w, H: sz.h, company });
  }

  const mine = meta.createdBy === session.uid;
  // What the database will let this person save over.
  const writable = canAdopt() || (mine && !meta.official);

  /* ----------------------------------------------------------- state */
  const st = {
    page: pages[0].id, sel: [], z: 1, tool: 'select', grid: false, snap: true,
    editing: null, panel: 'add', exists: !isNew, version: 0, savedVersion: 0,
    saving: false, again: false, lastThumb: 0, error: false, clip: null, fitted: false
  };
  const hist = { stack: [JSON.stringify(pages)], i: 0 };

  const size = () => SIZES[meta.size] || SIZES.a4;
  const activePage = () => pages.find((p) => p.id === st.page) || pages[0];
  const findEl = (id) => { for (const p of pages) { const e = p.els.find((x) => x.id === id); if (e) return e; } return null; };
  const pageOfEl = (id) => pages.find((p) => p.els.some((e) => e.id === id));
  const selected = () => st.sel.map(findEl).filter(Boolean);
  const groupIds = (e) => (e.g ? activePage().els.filter((x) => x.g === e.g).map((x) => x.id) : [e.id]);

  /* ---------------------------------------------------------- markup */
  const quick = quickAdds(company);
  container.innerHTML = `
    <div class="dz${writable ? '' : ' is-readonly'}" id="dz">
      <header class="dz-top">
        <a class="dz-ib" href="#/designer" title="كل التصاميم" aria-label="كل التصاميم"><i data-lucide="arrow-right"></i></a>
        <input class="dz-title" id="dz-title" value="${attr(meta.title)}" maxlength="120" aria-label="اسم التصميم">
        <span class="dz-status" id="dz-status"></span>
        <span id="dz-badge"></span>
        <span class="dz-top__space"></span>
        <div class="dz-top__group">
          <button class="dz-ib" id="dz-undo" title="تراجع (Ctrl+Z)" aria-label="تراجع"><i data-lucide="undo-2"></i></button>
          <button class="dz-ib" id="dz-redo" title="إعادة (Ctrl+Y)" aria-label="إعادة"><i data-lucide="redo-2"></i></button>
        </div>
        <div class="dz-top__group dz-zoom">
          <button class="dz-ib" id="dz-zout" title="تصغير" aria-label="تصغير"><i data-lucide="minus"></i></button>
          <button class="dz-zoom__val" id="dz-zval" title="ملاءمة الشاشة">100%</button>
          <button class="dz-ib" id="dz-zin" title="تكبير" aria-label="تكبير"><i data-lucide="plus"></i></button>
        </div>
        <select class="select dz-size" id="dz-size" aria-label="حجم الورقة">
          ${Object.entries(SIZES).map(([k, s]) => `<option value="${k}"${k === meta.size ? ' selected' : ''}>${s.label}</option>`).join('')}
        </select>
        <button class="btn btn--secondary" id="dz-adopt"${canAdopt() || writable ? '' : ' hidden'}><i data-lucide="stamp"></i> <span>${canAdopt() ? 'اعتماد' : 'إرسال للاعتماد'}</span></button>
        <button class="btn btn--secondary" id="dz-export"><i data-lucide="download"></i> <span>تصدير</span></button>
        <button class="btn btn--primary" id="dz-save"><i data-lucide="${writable ? 'save' : 'copy'}"></i> <span>${writable ? 'حفظ' : 'حفظ نسخة'}</span></button>
      </header>

      <div class="dz-body">
        <aside class="dz-side" id="dz-side">
          <div class="dz-tabs" role="tablist">
            <button class="dz-tab is-active" data-panel="add"><i data-lucide="layout-grid"></i> إضافات سريعة</button>
            <button class="dz-tab" data-panel="layers"><i data-lucide="layers"></i> الطبقات</button>
            <button class="dz-tab" data-panel="props"><i data-lucide="sliders-horizontal"></i> الخصائص</button>
          </div>
          <div class="dz-panel" data-pane="add">
            ${quick.map((g) => `
              <div class="dz-qgroup">
                <div class="dz-qgroup__title">${esc(g.group)}</div>
                <div class="dz-qgrid">
                  ${g.items.map((it) => `
                    <button class="dz-q" data-q="${it.key}" title="${attr(it.label)}">
                      <i data-lucide="${it.icon}"></i><span>${esc(it.label)}</span>
                    </button>`).join('')}
                </div>
              </div>`).join('')}
          </div>
          <div class="dz-panel" data-pane="layers" hidden></div>
          <div class="dz-panel" data-pane="props" hidden></div>
        </aside>

        <section class="dz-stage" id="dz-stage">
          <div class="dz-pages" id="dz-pages"></div>
          <div class="dz-ctx" id="dz-ctx" hidden></div>
        </section>

        <nav class="dz-tools" id="dz-tools" aria-label="الأدوات">
          ${[
            ['select', 'mouse-pointer-2', 'تحديد (V)'],
            ['text', 'type', 'نص (T)'],
            ['shapes', 'shapes', 'أشكال'],
            ['image', 'image-plus', 'صورة'],
            ['table', 'table', 'جدول'],
            ['align', 'align-center-horizontal', 'محاذاة وتوسيط'],
            ['layers', 'layers', 'الطبقات'],
            ['colors', 'palette', 'الألوان والخلفية'],
            ['grid', 'grid-3x3', 'الشبكة والإرشاد'],
            ['hand', 'hand', 'تحريك العرض (H)'],
            ['panel', 'panel-right', 'الإضافات']
          ].map(([k, icon, label]) => `
            <button class="dz-tool${k === 'select' ? ' is-on' : ''}${k === 'panel' ? ' dz-tool--panel' : ''}" data-tool="${k}" title="${attr(label)}" aria-label="${attr(label)}">
              <i data-lucide="${icon}"></i></button>`).join('')}
        </nav>
      </div>
    </div>`;
  refreshIcons(container);

  const root = container.querySelector('#dz');
  const q = (sel) => root.querySelector(sel);
  const $pages = q('#dz-pages');
  const $stage = q('#dz-stage');
  const $ctx = q('#dz-ctx');

  /* --------------------------------------------------------- history */
  function markDirty() {
    st.version++;
    paintStatus();
    scheduleSave();
  }
  function commit() {
    const s = JSON.stringify(pages);
    if (s === hist.stack[hist.i]) return;
    hist.stack = hist.stack.slice(0, hist.i + 1);
    hist.stack.push(s);
    if (hist.stack.length > 120) hist.stack.shift();
    hist.i = hist.stack.length - 1;
    markDirty();
    paintHistory();
  }
  let commitTimer = null;
  const commitSoon = () => { clearTimeout(commitTimer); commitTimer = setTimeout(commit, 350); };
  function restore() {
    pages = JSON.parse(hist.stack[hist.i]);
    if (!pages.some((p) => p.id === st.page)) st.page = pages[0].id;
    st.sel = st.sel.filter((id) => findEl(id));
    renderPages();
    refreshPanels();
    renderCtx();
    markDirty();
    paintHistory();
  }
  const undo = () => { if (hist.i > 0) { hist.i--; restore(); } };
  const redo = () => { if (hist.i < hist.stack.length - 1) { hist.i++; restore(); } };
  function paintHistory() {
    q('#dz-undo').disabled = hist.i <= 0;
    q('#dz-redo').disabled = hist.i >= hist.stack.length - 1;
  }

  /* ------------------------------------------------------------ save */
  let saveTimer = null;
  function scheduleSave() {
    if (!writable) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => save(), 2200);
  }
  function paintStatus() {
    const s = q('#dz-status');
    if (!s) return;
    const dirty = st.version !== st.savedVersion;
    const put = (icon, text, state) => {
      s.innerHTML = `<i data-lucide="${icon}"></i><span>${text}</span>`;
      s.dataset.state = state;
      s.title = text;
    };
    if (!writable) put('eye', 'للعرض — احفظ نسخة لتعديله', 'ro');
    else if (st.saving) put('loader', 'جارٍ الحفظ…', 'saving');
    else if (st.error && dirty) put('alert-triangle', 'لم يُحفظ', 'error');
    else if (dirty || !st.exists) put('circle-dot', 'تغييرات غير محفوظة', 'dirty');
    else put('check', 'محفوظ', 'saved');
    const b = q('#dz-badge');
    b.innerHTML = meta.official ? '<span class="badge badge--success">مستند رسمي معتمد</span>'
      : meta.review?.status === 'pending' ? '<span class="badge badge--warning">بانتظار الاعتماد</span>'
        : meta.review?.status === 'rejected' ? '<span class="badge badge--danger">رُفض الاعتماد</span>' : '';
    refreshIcons(s);
  }

  async function save({ manual = false } = {}) {
    if (!writable) return saveCopy();
    if (st.editing) finishEditing();
    if (st.saving) { st.again = true; return; }
    clearTimeout(saveTimer);
    st.saving = true;
    paintStatus();
    const version = st.version;
    try {
      meta.title = q('#dz-title').value.trim() || 'تصميم بدون عنوان';
      const content = JSON.stringify({ v: 1, pages });
      if (content.length > 950000) throw new Error('التصميم أكبر من أن يُحفظ. قلّل الصفحات أو العناصر.');
      const data = {
        title: meta.title, size: meta.size, content, pageCount: pages.length,
        updatedAt: ts(), updatedBy: session.uid, updatedByName: session.displayName
      };
      if (manual || !st.exists || Date.now() - st.lastThumb > 30000) {
        const thumb = await thumbnail(pages[0], size(), assets).catch(() => null);
        if (thumb) { data.thumb = thumb; meta.thumb = thumb; st.lastThumb = Date.now(); }
      }
      if (!st.exists) {
        await setDoc(ref('designs', docId), {
          ...data, createdBy: session.uid, createdByName: session.displayName, createdAt: ts(),
          official: false, officialFor: null, review: null, basedOn: meta.basedOn || null
        });
        st.exists = true;
        if (location.hash.startsWith('#/designer/new')) history.replaceState(null, '', `#/designer/${docId}`);
      } else {
        await updateDoc(ref('designs', docId), data);
      }
      st.savedVersion = version;
      st.error = false;
      if (manual) toastSuccess('حُفظ التصميم.');
    } catch (err) {
      st.error = true;
      reportError(err, 'designer save');
    } finally {
      st.saving = false;
      paintStatus();
      if (st.again) { st.again = false; if (st.version !== st.savedVersion) save(); }
    }
  }

  async function saveCopy() {
    try {
      const target = newRef('designs');
      for (const [aid, data] of assets) {
        await setDoc(ref('designs', target.id, 'assets', aid), { data, createdBy: session.uid, createdAt: ts() });
      }
      const thumb = await thumbnail(pages[0], size(), assets).catch(() => null);
      await setDoc(target, {
        title: `${q('#dz-title').value.trim() || meta.title} (نسخة)`, size: meta.size,
        content: JSON.stringify({ v: 1, pages }), pageCount: pages.length, thumb, basedOn: meta.basedOn || null,
        createdBy: session.uid, createdByName: session.displayName, createdAt: ts(),
        updatedAt: ts(), updatedBy: session.uid, updatedByName: session.displayName,
        official: false, officialFor: null, review: null
      });
      toastSuccess('حُفظت نسخة باسمك.');
      location.hash = `#/designer/${target.id}`;
    } catch (err) { reportError(err, 'designer copy'); }
  }

  /* --------------------------------------------------------- render */
  function renderPages() {
    const { w, h } = size();
    $pages.innerHTML = pages.map((p, i) => `
      <div class="dz-pagewrap${p.id === st.page ? ' is-active' : ''}" data-wrap="${p.id}" style="width:${w * st.z}px">
        <div class="dz-pagebar">
          <span class="dz-pagebar__name">صفحة ${i + 1}${pages.length > 1 ? ` من ${pages.length}` : ''}</span>
          <span class="dz-pagebar__tools">
            <button class="dz-ib dz-ib--sm" data-pg="up" data-id="${p.id}" title="إلى الأعلى" ${i === 0 ? 'disabled' : ''}><i data-lucide="chevron-up"></i></button>
            <button class="dz-ib dz-ib--sm" data-pg="down" data-id="${p.id}" title="إلى الأسفل" ${i === pages.length - 1 ? 'disabled' : ''}><i data-lucide="chevron-down"></i></button>
            <button class="dz-ib dz-ib--sm" data-pg="dup" data-id="${p.id}" title="تكرار الصفحة"><i data-lucide="copy-plus"></i></button>
            <button class="dz-ib dz-ib--sm" data-pg="add" data-id="${p.id}" title="صفحة جديدة بعدها"><i data-lucide="file-plus-2"></i></button>
            <button class="dz-ib dz-ib--sm" data-pg="del" data-id="${p.id}" title="حذف الصفحة" ${pages.length === 1 ? 'disabled' : ''}><i data-lucide="trash-2"></i></button>
          </span>
        </div>
        <div class="dz-pagebox" style="width:${w * st.z}px;height:${h * st.z}px">
          <div class="dz-page${st.grid ? ' has-grid' : ''}" data-page="${p.id}"
               style="width:${w}px;height:${h}px;background:${attr(p.bg || '#FFFFFF')};--z:${st.z};transform:scale(${st.z})">
            ${p.els.map((e) => elHTML(e, assets, { editor: true })).join('')}
            <div class="dz-ui"><div data-sel></div><div data-guides></div></div>
          </div>
        </div>
      </div>`).join('') + `
      <button class="dz-addpage" data-pg="add-end"><i data-lucide="plus"></i> إضافة صفحة</button>`;
    refreshIcons($pages);
    measureAll();
    paintSelection();
    q('#dz-zval').textContent = `${Math.round(st.z * 100)}%`;
  }

  const pageNode = (pid) => $pages.querySelector(`.dz-page[data-page="${pid}"]`);
  const nodeOf = (id) => $pages.querySelector(`[data-el="${id}"]`);

  /** Text and tables size themselves: read back how tall they came out. */
  function measure(e, node = nodeOf(e.id)) {
    if (!node || (e.type !== 'text' && e.type !== 'table')) return;
    const h = node.offsetHeight;
    if (h && Math.abs(h - e.h) > 0.5) e.h = h;
  }
  function measureAll() {
    for (const p of pages) for (const e of p.els) if (e.type === 'text' || e.type === 'table') measure(e);
  }
  function rerenderEl(e) {
    const node = nodeOf(e.id);
    if (!node) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = elHTML(e, assets, { editor: true });
    node.replaceWith(tmp.firstElementChild);
    measure(e);
  }
  function positionNode(e) {
    const node = nodeOf(e.id);
    if (!node) return;
    node.style.left = `${e.x}px`;
    node.style.top = `${e.y}px`;
    node.style.transform = e.r ? `rotate(${e.r}deg)` : '';
  }

  function bbox(els) {
    const xs = els.flatMap((e) => [e.x, e.x + e.w]);
    const ys = els.flatMap((e) => [e.y, e.y + e.h]);
    const x = Math.min(...xs); const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }

  function paintSelection(guides = []) {
    for (const p of pages) {
      const node = pageNode(p.id);
      if (!node) continue;
      const selHost = node.querySelector('[data-sel]');
      const guideHost = node.querySelector('[data-guides]');
      const els = p.id === st.page ? selected().filter((e) => pageOfEl(e.id)?.id === p.id) : [];
      guideHost.innerHTML = p.id === st.page ? guides.map((g) => g.v
        ? `<div class="dz-guide dz-guide--v" style="left:${g.at}px"></div>`
        : `<div class="dz-guide dz-guide--h" style="top:${g.at}px"></div>`).join('') : '';
      if (!els.length) { selHost.innerHTML = ''; continue; }
      if (els.length === 1) {
        const e = els[0];
        const auto = e.type === 'text' || e.type === 'table';
        const handles = e.lock ? [] : (auto ? ['e', 'w', 'ne', 'nw', 'se', 'sw'] : ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);
        selHost.innerHTML = `
          <div class="dz-frame${e.lock ? ' is-locked' : ''}" style="left:${e.x}px;top:${e.y}px;width:${e.w}px;height:${e.h}px;${e.r ? `transform:rotate(${e.r}deg);` : ''}">
            ${handles.map((hd) => `<span class="dz-h dz-h--${hd}" data-handle="${hd}"></span>`).join('')}
            ${e.lock ? '<span class="dz-lockmark"><i data-lucide="lock"></i></span>' : '<span class="dz-rot" data-handle="rot" title="تدوير"></span>'}
          </div>`;
        if (e.lock) refreshIcons(selHost);
      } else {
        const b = bbox(els);
        selHost.innerHTML = els.map((e) => `<div class="dz-outline" style="left:${e.x}px;top:${e.y}px;width:${e.w}px;height:${e.h}px;${e.r ? `transform:rotate(${e.r}deg);` : ''}"></div>`).join('')
          + `<div class="dz-frame dz-frame--multi" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px"></div>`;
      }
    }
  }

  /* -------------------------------------------------- selection ops */
  function select(ids) {
    st.sel = [...new Set(ids)];
    paintSelection();
    renderCtx();
    refreshPanels();
  }
  function clearSel() { if (st.sel.length) select([]); }

  function addElements(els, { edit = false } = {}) {
    const page = activePage();
    const { w, h } = size();
    for (const e of els) {
      e.x = clamp(e.x, -e.w + 20, w - 20);
      e.y = clamp(e.y, -e.h + 20, h - 20);
      page.els.push(e);
    }
    renderPages();
    select(els.map((e) => e.id));
    commit();
    if (edit && els[0]?.type === 'text') startEditing(els[0]);
  }

  /** The middle of whatever part of the active page is on screen. */
  function anchor() {
    const { w, h } = size();
    const node = pageNode(st.page);
    let cy = h / 2;
    if (node) {
      const pr = node.getBoundingClientRect();
      const sr = $stage.getBoundingClientRect();
      const top = Math.max(pr.top, sr.top);
      const bottom = Math.min(pr.bottom, sr.bottom);
      if (bottom > top) cy = clamp(((top + bottom) / 2 - pr.top) / st.z, 120, h - 120);
    }
    return { W: w, H: h, cx: w / 2, cy, bg: activePage().bg };
  }

  function removeSelected() {
    const ids = new Set(selected().filter((e) => !e.lock).map((e) => e.id));
    if (!ids.size) return;
    for (const p of pages) p.els = p.els.filter((e) => !ids.has(e.id));
    st.sel = [];
    renderPages();
    renderCtx();
    refreshPanels();
    commit();
  }

  function duplicateSelected(offset = 16) {
    const els = selected();
    if (!els.length) return;
    const page = activePage();
    const groups = new Map();
    const copies = els.map((e) => {
      const c = clone(e);
      c.id = uid8();
      if (e.g) { if (!groups.has(e.g)) groups.set(e.g, uid8()); c.g = groups.get(e.g); }
      c.x += offset; c.y += offset; c.lock = false;
      return c;
    });
    page.els.push(...copies);
    renderPages();
    select(copies.map((c) => c.id));
    commit();
  }

  function reorder(dir) {
    const page = activePage();
    const ids = new Set(st.sel);
    const picked = page.els.filter((e) => ids.has(e.id));
    if (!picked.length) return;
    let rest = page.els.filter((e) => !ids.has(e.id));
    if (dir === 'front') page.els = [...rest, ...picked];
    else if (dir === 'back') page.els = [...picked, ...rest];
    else {
      const idx = page.els.findIndex((e) => ids.has(e.id));
      const lastIdx = page.els.map((e) => ids.has(e.id)).lastIndexOf(true);
      if (dir === 'up') {
        const after = page.els.slice(lastIdx + 1).find((e) => !ids.has(e.id));
        if (!after) return;
        const at = rest.indexOf(after) + 1;
        rest.splice(at, 0, ...picked);
      } else {
        const before = page.els.slice(0, idx).reverse().find((e) => !ids.has(e.id));
        if (!before) return;
        const at = rest.indexOf(before);
        rest.splice(at, 0, ...picked);
      }
      page.els = rest;
    }
    renderPages();
    refreshPanels();
    commit();
  }

  function alignSelected(how) {
    const els = selected().filter((e) => !e.lock);
    if (!els.length) return;
    const { w, h } = size();
    // One element (or one group) lines up with the page; several, with each other.
    const single = els.length === 1 || els.every((e) => e.g && e.g === els[0].g);
    const box = single ? { x: 0, y: 0, w, h } : bbox(els);
    const unit = single ? [bbox(els)] : null;
    const move = (e, dx, dy) => { e.x = Math.round(e.x + dx); e.y = Math.round(e.y + dy); };
    if (single) {
      const b = unit[0];
      let dx = 0; let dy = 0;
      if (how === 'left') dx = box.x + MARGIN - b.x;
      if (how === 'right') dx = box.w - MARGIN - (b.x + b.w);
      if (how === 'hcenter' || how === 'center') dx = (box.w - b.w) / 2 - b.x;
      if (how === 'top') dy = MARGIN - b.y;
      if (how === 'bottom') dy = box.h - MARGIN - (b.y + b.h);
      if (how === 'vcenter' || how === 'center') dy = (box.h - b.h) / 2 - b.y;
      els.forEach((e) => move(e, dx, dy));
    } else {
      for (const e of els) {
        if (how === 'left') e.x = box.x;
        if (how === 'right') e.x = box.x + box.w - e.w;
        if (how === 'hcenter' || how === 'center') e.x = Math.round(box.x + (box.w - e.w) / 2);
        if (how === 'top') e.y = box.y;
        if (how === 'bottom') e.y = box.y + box.h - e.h;
        if (how === 'vcenter' || how === 'center') e.y = Math.round(box.y + (box.h - e.h) / 2);
      }
      if (how === 'dist-h' && els.length > 2) {
        const sorted = [...els].sort((a, b) => a.x - b.x);
        const total = sorted.reduce((n, e) => n + e.w, 0);
        const gap = (box.w - total) / (sorted.length - 1);
        let x = box.x;
        for (const e of sorted) { e.x = Math.round(x); x += e.w + gap; }
      }
      if (how === 'dist-v' && els.length > 2) {
        const sorted = [...els].sort((a, b) => a.y - b.y);
        const total = sorted.reduce((n, e) => n + e.h, 0);
        const gap = (box.h - total) / (sorted.length - 1);
        let y = box.y;
        for (const e of sorted) { e.y = Math.round(y); y += e.h + gap; }
      }
    }
    renderPages();
    renderCtx();
    commit();
  }

  function groupSelected() {
    const els = selected();
    if (els.length < 2) return;
    const g = uid8();
    els.forEach((e) => { e.g = g; });
    commit();
    renderCtx();
    refreshPanels();
    toastSuccess('جُمعت العناصر في مجموعة.');
  }
  function ungroupSelected() {
    selected().forEach((e) => { e.g = null; });
    commit();
    renderCtx();
    refreshPanels();
  }

  /* ------------------------------------------------------- pointer */
  const toPage = (ev, pageEl) => {
    const r = pageEl.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / st.z, y: (ev.clientY - r.top) / st.z };
  };

  function drag(ev, onMove, onUp) {
    const move = (m) => { m.preventDefault(); onMove(m); };
    const up = (u) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      onUp?.(u);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function snapBox(b, moving) {
    const { w, h } = size();
    const ids = new Set(moving.map((e) => e.id));
    const xs = [0, MARGIN, w / 2, w - MARGIN, w];
    const ys = [0, MARGIN, h / 2, h - MARGIN, h];
    for (const e of activePage().els) {
      if (ids.has(e.id) || e.hide) continue;
      xs.push(e.x, e.x + e.w / 2, e.x + e.w);
      ys.push(e.y, e.y + e.h / 2, e.y + e.h);
    }
    const tol = 6 / st.z;
    const best = (vals, targets) => {
      let r = null;
      for (const v of vals) for (const t of targets) {
        const d = t - v;
        if (Math.abs(d) <= tol && (!r || Math.abs(d) < Math.abs(r.d))) r = { d, t };
      }
      return r;
    };
    const bx = best([b.x, b.x + b.w / 2, b.x + b.w], xs);
    const by = best([b.y, b.y + b.h / 2, b.y + b.h], ys);
    const guides = [];
    if (bx) guides.push({ v: true, at: bx.t });
    if (by) guides.push({ v: false, at: by.t });
    return { dx: bx ? bx.d : 0, dy: by ? by.d : 0, guides };
  }

  function startMove(ev, items) {
    const movable = items.filter((e) => !e.lock);
    if (!movable.length) return;
    const orig = movable.map((e) => ({ e, x: e.x, y: e.y }));
    const b0 = bbox(movable);
    let moved = false;
    drag(ev, (m) => {
      let dx = (m.clientX - ev.clientX) / st.z;
      let dy = (m.clientY - ev.clientY) / st.z;
      if (!moved && Math.hypot(dx, dy) * st.z < 3) return;
      if (!moved) { moved = true; $ctx.hidden = true; }
      if (m.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      let guides = [];
      if (st.snap && !m.altKey) {
        const s = snapBox({ x: b0.x + dx, y: b0.y + dy, w: b0.w, h: b0.h }, movable);
        dx += s.dx; dy += s.dy; guides = s.guides;
      }
      for (const o of orig) { o.e.x = Math.round(o.x + dx); o.e.y = Math.round(o.y + dy); positionNode(o.e); }
      paintSelection(guides);
    }, () => {
      paintSelection();
      renderCtx();
      if (moved) { commit(); refreshPanels(); }
    });
  }

  function startTransform(ev, hd, pageEl) {
    const e = selected()[0];
    if (!e || e.lock) return;
    const o = { x: e.x, y: e.y, w: e.w, h: e.h, r: e.r || 0, fs: e.fs };
    const cx = o.x + o.w / 2;
    const cy = o.y + o.h / 2;
    let changed = false;
    $ctx.hidden = true;

    if (hd === 'rot') {
      drag(ev, (m) => {
        const p = toPage(m, pageEl);
        let a = (Math.atan2(p.y - cy, p.x - cx) * 180) / Math.PI + 90;
        a = ((a % 360) + 360) % 360;
        if (m.shiftKey) a = Math.round(a / 15) * 15;
        else for (const s of [0, 90, 180, 270, 360]) if (Math.abs(a - s) < 4) a = s;
        e.r = Math.round(a) % 360;
        changed = true;
        positionNode(e);
        paintSelection();
      }, () => { paintSelection(); renderCtx(); if (changed) { commit(); refreshPanels(); } });
      return;
    }

    const sx = hd.includes('e') ? 1 : hd.includes('w') ? -1 : 0;
    const sy = hd.includes('s') ? 1 : hd.includes('n') ? -1 : 0;
    const rad = (o.r * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const ratio = o.w / Math.max(1, o.h);
    const auto = e.type === 'text' || e.type === 'table';
    const corner = !!(sx && sy);

    drag(ev, (m) => {
      const dxw = (m.clientX - ev.clientX) / st.z;
      const dyw = (m.clientY - ev.clientY) / st.z;
      // The pointer's travel in the element's own (rotated) axes.
      const lx = dxw * cos + dyw * sin;
      const ly = -dxw * sin + dyw * cos;
      let nw = sx ? Math.max(12, o.w + sx * lx) : o.w;
      let nh = !auto && sy ? Math.max(8, o.h + sy * ly) : o.h;
      if (auto && corner) {
        // Corners of text scale it, as in Canva: the words grow with the box.
        const k = nw / o.w;
        e.fs = Math.max(6, Math.round(o.fs * k * 10) / 10);
      } else if (!auto && corner) {
        const keep = (e.type === 'image' || e.type === 'icon') ? !m.shiftKey : m.shiftKey;
        if (keep) {
          if (Math.abs(lx) / o.w > Math.abs(ly) / o.h) nh = nw / ratio; else nw = nh * ratio;
        }
      }
      // Keep the opposite edge where it was, in the element's own frame.
      const ddx = (sx * (nw - o.w)) / 2;
      const ddy = auto ? 0 : (sy * (nh - o.h)) / 2;
      const ncx = cx + ddx * cos - ddy * sin;
      const ncy = cy + ddx * sin + ddy * cos;
      e.w = Math.round(nw);
      if (!auto) e.h = Math.round(nh);
      e.x = Math.round(ncx - nw / 2);
      e.y = auto ? Math.round(o.y + (ncy - cy)) : Math.round(ncy - nh / 2);
      changed = true;
      if (auto || e.type === 'shape' || e.type === 'icon') rerenderEl(e);
      else { const node = nodeOf(e.id); Object.assign(node.style, { left: `${e.x}px`, top: `${e.y}px`, width: `${e.w}px`, height: `${e.h}px` }); }
      paintSelection();
    }, () => { paintSelection(); renderCtx(); if (changed) { commit(); refreshPanels(); } });
  }

  function startMarquee(ev, pageEl, start) {
    const ui = pageEl.querySelector('.dz-ui');
    const box = document.createElement('div');
    box.className = 'dz-marquee';
    ui.append(box);
    const base = [...st.sel];
    drag(ev, (m) => {
      const p = toPage(m, pageEl);
      const r = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
      Object.assign(box.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
      const hit = activePage().els.filter((e) => !e.hide && !e.lock
        && e.x < r.x + r.w && e.x + e.w > r.x && e.y < r.y + r.h && e.y + e.h > r.y).flatMap(groupIds);
      st.sel = [...new Set([...base, ...hit])];
      paintSelection();
    }, () => { box.remove(); paintSelection(); renderCtx(); refreshPanels(); });
  }

  function startPan(ev) {
    const sx = $stage.scrollLeft;
    const sy = $stage.scrollTop;
    root.classList.add('is-panning');
    drag(ev, (m) => {
      $stage.scrollLeft = sx - (m.clientX - ev.clientX);
      $stage.scrollTop = sy - (m.clientY - ev.clientY);
    }, () => root.classList.remove('is-panning'));
  }

  $stage.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 && ev.pointerType === 'mouse') return;
    if (ev.target.closest('[data-pg], .dz-ctx, .dz-addpage')) return;
    // On a phone the panel is a sheet over the page: touching the page closes it.
    root.classList.remove('is-side-open');
    if (st.tool === 'hand') { ev.preventDefault(); startPan(ev); return; }
    const pageEl = ev.target.closest('.dz-page');
    if (!pageEl) { if (!ev.target.closest('.dz-pagebar')) clearSel(); return; }
    if (st.editing) {
      if (ev.target.closest('[contenteditable]')) return;
      finishEditing();
    }
    closePop();
    const pid = pageEl.dataset.page;
    if (pid !== st.page) {
      st.page = pid;
      st.sel = [];
      $pages.querySelectorAll('.dz-pagewrap').forEach((w) => w.classList.toggle('is-active', w.dataset.wrap === pid));
    }
    const pt = toPage(ev, pageEl);
    if (st.tool === 'text') {
      ev.preventDefault();
      addElements([T('نص جديد', pt.x, pt.y - 14, 260, { fs: 20 })], { edit: true });
      setTool('select');
      return;
    }
    const handle = ev.target.closest('[data-handle]');
    if (handle) { ev.preventDefault(); startTransform(ev, handle.dataset.handle, pageEl); return; }
    const node = ev.target.closest('[data-el]');
    if (node) {
      ev.preventDefault();
      const e = findEl(node.dataset.el);
      if (!e) return;
      const ids = groupIds(e);
      if (ev.shiftKey) {
        const on = ids.every((id) => st.sel.includes(id));
        select(on ? st.sel.filter((id) => !ids.includes(id)) : [...st.sel, ...ids]);
        return;
      }
      if (!ids.every((id) => st.sel.includes(id))) select(ids);
      startMove(ev, selected());
      return;
    }
    ev.preventDefault();
    if (!ev.shiftKey && st.sel.length) select([]);
    startMarquee(ev, pageEl, pt);
  });

  $pages.addEventListener('dblclick', (ev) => {
    const node = ev.target.closest('[data-el]');
    if (!node) return;
    let e = findEl(node.dataset.el);
    if (!e || e.lock) return;
    // Inside a group, a double click reaches the one element under the pointer.
    if (e.g && st.sel.length > 1) select([e.id]);
    if (e.type === 'text') startEditing(e);
    else if (e.type === 'table') { const cell = ev.target.closest('[data-cell]'); if (cell) editCell(e, cell); }
    else if (e.type === 'image') replaceImage(e);
  });

  $pages.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-pg]');
    if (!b || b.disabled) return;
    const i = pages.findIndex((p) => p.id === b.dataset.id);
    const act = b.dataset.pg;
    if (act === 'add-end') { const p = blankPage(); pages.push(p); st.page = p.id; }
    if (act === 'add') { const p = blankPage(); pages.splice(i + 1, 0, p); st.page = p.id; }
    if (act === 'dup') {
      const p = clone(pages[i]);
      p.id = uid8();
      const groups = new Map();
      p.els.forEach((e) => { e.id = uid8(); if (e.g) { if (!groups.has(e.g)) groups.set(e.g, uid8()); e.g = groups.get(e.g); } });
      pages.splice(i + 1, 0, p);
      st.page = p.id;
    }
    if (act === 'up' && i > 0) [pages[i - 1], pages[i]] = [pages[i], pages[i - 1]];
    if (act === 'down' && i < pages.length - 1) [pages[i + 1], pages[i]] = [pages[i], pages[i + 1]];
    if (act === 'del' && pages.length > 1) {
      pages.splice(i, 1);
      if (!pages.some((p) => p.id === st.page)) st.page = pages[Math.max(0, i - 1)].id;
    }
    st.sel = [];
    renderPages();
    renderCtx();
    refreshPanels();
    commit();
    if (act === 'add-end') pageNode(st.page)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  $stage.addEventListener('wheel', (w) => {
    if (!w.ctrlKey && !w.metaKey) return;
    w.preventDefault();
    zoomTo(st.z * (w.deltaY < 0 ? 1.1 : 1 / 1.1));
  }, { passive: false });
  $stage.addEventListener('scroll', () => { if (!$ctx.hidden) placeCtx(); closePop(); }, { passive: true });

  /* -------------------------------------------------------- editing */
  function startEditing(e) {
    const node = nodeOf(e.id);
    if (!node) return;
    st.editing = e.id;
    select([e.id]);
    $ctx.hidden = true;
    const inner = node.querySelector('.dz-text');
    inner.textContent = e.text || '';
    try { inner.contentEditable = 'plaintext-only'; } catch { inner.contentEditable = 'true'; }
    if (inner.contentEditable !== 'plaintext-only') inner.contentEditable = 'true';
    node.classList.add('is-editing');
    inner.focus();
    const range = document.createRange();
    range.selectNodeContents(inner);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    inner.addEventListener('input', () => { measure(e, node); paintSelection(); });
    inner.addEventListener('keydown', (k) => {
      k.stopPropagation();
      if (k.key === 'Escape') { k.preventDefault(); inner.blur(); }
    });
    inner.addEventListener('blur', () => finishEditing(), { once: true });
  }
  function finishEditing() {
    const id = st.editing;
    if (!id) return;
    if (findEl(id)?.type === 'table') { document.activeElement?.blur?.(); st.editing = null; return; }
    st.editing = null;
    const e = findEl(id);
    const node = nodeOf(id);
    if (!e) return;
    const inner = node?.querySelector('.dz-text');
    if (inner) e.text = inner.innerText.replace(/\n$/, '');
    if (!e.text.trim()) {
      for (const p of pages) p.els = p.els.filter((x) => x.id !== id);
      st.sel = st.sel.filter((x) => x !== id);
      node?.remove();
    } else rerenderEl(e);
    paintSelection();
    renderCtx();
    refreshPanels();
    commit();
  }
  function editCell(e, cell) {
    const [ri, ci] = cell.dataset.cell.split(':').map(Number);
    st.editing = e.id;
    $ctx.hidden = true;
    cell.textContent = e.rows[ri][ci];
    try { cell.contentEditable = 'plaintext-only'; } catch { cell.contentEditable = 'true'; }
    if (cell.contentEditable !== 'plaintext-only') cell.contentEditable = 'true';
    cell.focus();
    const range = document.createRange();
    range.selectNodeContents(cell);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    const done = (next) => {
      cell.removeEventListener('blur', onBlur);
      e.rows[ri][ci] = cell.innerText.trim();
      st.editing = null;
      rerenderEl(e);
      paintSelection();
      commit();
      if (next) {
        const cols = e.rows[0].length;
        let r = ri; let c = ci + 1;
        if (c >= cols) { c = 0; r++; }
        if (r < e.rows.length) {
          const nextCell = nodeOf(e.id)?.querySelector(`[data-cell="${r}:${c}"]`);
          if (nextCell) editCell(e, nextCell);
          return;
        }
      }
      renderCtx();
    };
    const onBlur = () => done(false);
    cell.addEventListener('blur', onBlur);
    cell.addEventListener('input', () => { measure(e); paintSelection(); });
    cell.addEventListener('keydown', (k) => {
      k.stopPropagation();
      if (k.key === 'Tab') { k.preventDefault(); done(true); }
      if (k.key === 'Escape' || (k.key === 'Enter' && !k.shiftKey)) { k.preventDefault(); cell.blur(); }
    });
  }

  /* ---------------------------------------------------------- zoom */
  function zoomTo(z) {
    const prev = st.z;
    st.z = clamp(Math.round(z * 100) / 100, 0.2, 3);
    if (st.z === prev) return;
    const cxr = ($stage.scrollLeft + $stage.clientWidth / 2) / Math.max(1, $stage.scrollWidth);
    const cyr = ($stage.scrollTop + $stage.clientHeight / 2) / Math.max(1, $stage.scrollHeight);
    renderPages();
    $stage.scrollLeft = cxr * $stage.scrollWidth - $stage.clientWidth / 2;
    $stage.scrollTop = cyr * $stage.scrollHeight - $stage.clientHeight / 2;
    renderCtx();
  }
  function fit() {
    const { w, h } = size();
    const zw = ($stage.clientWidth - 64) / w;
    const zh = ($stage.clientHeight - 90) / h;
    zoomTo(clamp(Math.min(zw, zh, 1.5), 0.2, 3));
  }

  /* ----------------------------------------------------------- tools */
  function setTool(t) {
    st.tool = t;
    root.dataset.tool = t;
    q('#dz-tools').querySelectorAll('[data-tool]').forEach((b) =>
      b.classList.toggle('is-on', b.dataset.tool === t));
  }

  q('#dz-tools').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-tool]');
    if (!b) return;
    const t = b.dataset.tool;
    if (t === 'select' || t === 'text' || t === 'hand') { closePop(); return setTool(t); }
    if (t === 'image') return uploadImage();
    if (t === 'table') return runQuick('table');
    if (t === 'layers') { showPanel('layers'); root.classList.add('is-side-open'); return; }
    if (t === 'panel') { root.classList.toggle('is-side-open'); return; }
    if (t === 'grid') {
      return menu(b, `
        <button data-m="grid" class="${st.grid ? 'is-on' : ''}"><i data-lucide="grid-3x3"></i> الشبكة</button>
        <button data-m="snap" class="${st.snap ? 'is-on' : ''}"><i data-lucide="magnet"></i> الالتقاط والإرشاد</button>`, (m) => {
        if (m === 'grid') { st.grid = !st.grid; renderPages(); }
        if (m === 'snap') st.snap = !st.snap;
      });
    }
    if (t === 'shapes') {
      const shapes = quick.find((g) => g.group === 'أشكال').items;
      return menu(b, `<div class="dz-menu__grid">${shapes.map((s) =>
        `<button data-m="${s.key}" title="${attr(s.label)}"><i data-lucide="${s.icon}"></i><span>${esc(s.label)}</span></button>`).join('')}</div>`,
      (m) => runQuick(m));
    }
    if (t === 'align') {
      return menu(b, `
        <div class="dz-menu__label">${selected().length > 1 ? 'محاذاة العناصر المحددة' : 'محاذاة إلى الصفحة'}</div>
        <div class="dz-menu__grid dz-menu__grid--3">
          <button data-m="right" title="يمين"><i data-lucide="align-horizontal-justify-end"></i><span>يمين</span></button>
          <button data-m="hcenter" title="وسط أفقي"><i data-lucide="align-horizontal-justify-center"></i><span>وسط</span></button>
          <button data-m="left" title="يسار"><i data-lucide="align-horizontal-justify-start"></i><span>يسار</span></button>
          <button data-m="top" title="أعلى"><i data-lucide="align-vertical-justify-start"></i><span>أعلى</span></button>
          <button data-m="vcenter" title="وسط عمودي"><i data-lucide="align-vertical-justify-center"></i><span>منتصف</span></button>
          <button data-m="bottom" title="أسفل"><i data-lucide="align-vertical-justify-end"></i><span>أسفل</span></button>
        </div>
        <button data-m="center"><i data-lucide="locate-fixed"></i> توسيط في منتصف الصفحة</button>
        <button data-m="dist-h"><i data-lucide="align-horizontal-distribute-center"></i> توزيع أفقي متساوٍ</button>
        <button data-m="dist-v"><i data-lucide="align-vertical-distribute-center"></i> توزيع عمودي متساوٍ</button>`,
      (m) => { if (!selected().length) return toastError('حدّد عنصراً أولاً.'); alignSelected(m); });
    }
    if (t === 'colors') {
      const page = activePage();
      return colorPop(b, page.bg, (c, final) => {
        page.bg = c || '#FFFFFF';
        const node = pageNode(page.id);
        if (node) node.style.background = page.bg;
        if (final) commit();
      }, { none: false, title: 'خلفية الصفحة' });
    }
  });

  /* ---------------------------------------------------- quick adds */
  q('[data-pane="add"]').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-q]');
    if (b) runQuick(b.dataset.q, b);
  });

  function runQuick(key, btn = null) {
    const item = quick.flatMap((g) => g.items).find((i) => i.key === key);
    if (!item) return;
    if (window.matchMedia('(max-width: 900px)').matches) root.classList.remove('is-side-open');
    if (item.special === 'upload') return uploadImage();
    if (item.special === 'icons') return pickIcon(btn || q('[data-tool="shapes"]'));
    if (item.special === 'token') return pickToken(btn || q('[data-tool="text"]'));
    if (item.special === 'client') return pickClient();
    if (item.special === 'employee') return pickEmployee();
    if (item.special === 'report') return pickReport();
    addElements(item.make(anchor()));
  }

  async function storeAsset(blob) {
    const { data, w, h } = await shrinkImage(blob);
    const aid = uid8();
    // A design this person can't save over keeps the picture in memory: it is
    // written with the copy they save.
    if (writable) await setDoc(ref('designs', docId, 'assets', aid), { data, createdBy: session.uid, createdAt: ts() });
    assets.set(aid, data);
    return { src: `asset:${aid}`, w, h };
  }

  /** A picture from a link, kept with the design when it can be read. */
  async function importUrl(url) {
    if (!url) return null;
    if (url.startsWith('data:')) {
      const blob = await (await fetch(url)).blob();
      return storeAsset(blob);
    }
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(String(res.status));
      return await storeAsset(await res.blob());
    } catch {
      return { src: url, w: 200, h: 200 };
    }
  }

  async function uploadImage() {
    const [file] = await pickFiles({ accept: 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml' });
    if (!file) return;
    try {
      toastSuccess('جارٍ تجهيز الصورة…');
      const a = await storeAsset(file);
      const { w, h } = size();
      const k = Math.min(1, (w * 0.6) / a.w, (h * 0.45) / a.h);
      const at = anchor();
      addElements([I(a.src, at.cx - (a.w * k) / 2, at.cy - (a.h * k) / 2, a.w * k, a.h * k, { name: file.name.slice(0, 40) })]);
    } catch (err) { reportError(err, 'designer image'); }
  }

  async function replaceImage(e) {
    const [file] = await pickFiles({ accept: 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml' });
    if (!file) return;
    try {
      const a = await storeAsset(file);
      e.src = a.src;
      rerenderEl(e);
      commit();
    } catch (err) { reportError(err, 'designer image'); }
  }

  function pickIcon(anchorEl) {
    menu(anchorEl, `<div class="dz-menu__label">أيقونات</div><div class="dz-menu__grid dz-menu__grid--icons">
      ${ICONS.map((n) => `<button data-m="${n}" title="${n}"><i data-lucide="${n}"></i></button>`).join('')}</div>`, (name) => {
      const at = anchor();
      addElements([IC(name, at.cx - 40, at.cy - 40, 80, { name: 'أيقونة' })]);
    });
  }

  function pickToken(anchorEl) {
    menu(anchorEl, `
      <div class="dz-menu__label">حقل يُعبّأ عند استخدام المستند الرسمي</div>
      ${Object.entries(TOKENS).map(([g, list]) => `
        <div class="dz-menu__sub">${esc(g)}</div>
        <div class="dz-menu__chips">${list.map((t) => `<button data-m="${attr(t)}">${esc(t)}</button>`).join('')}</div>`).join('')}
      <div class="dz-menu__sub">حقل باسمك</div>
      <div class="dz-menu__row"><input class="input" id="dz-tok" placeholder="مثال: رقم العقد" maxlength="30"><button data-m="__custom" class="btn btn--sm btn--primary">إضافة</button></div>`,
    (t, pop) => {
      const name = t === '__custom' ? pop.querySelector('#dz-tok').value.trim().replace(/[{}]/g, '') : t;
      if (!name) return;
      const sel = selected();
      // With a text selected, the field goes into it; otherwise it is a text of its own.
      if (sel.length === 1 && sel[0].type === 'text') {
        sel[0].text = `${sel[0].text}${sel[0].text.endsWith(' ') || !sel[0].text ? '' : ' '}{{${name}}}`;
        rerenderEl(sel[0]);
        paintSelection();
        commit();
      } else {
        const at = anchor();
        addElements([T(`{{${name}}}`, at.cx - 150, at.cy - 16, 300, { fs: 18, align: 'center', name: `حقل: ${name}` })]);
      }
    });
  }

  async function pickClient() {
    if (!can(session.claims, 'clients.view')) return toastError('لا تملك صلاحية عرض العملاء.');
    const list = (await getMany(query(col('clients'), orderBy('name'), limit(400))).catch(() => []))
      .filter((c) => (c.status || 'active') === 'active');
    pickFromList({
      title: 'إدراج عميل', items: list.map((c) => ({ id: c.id, name: c.name, sub: c.contactPerson || '', img: c.logoURL || '' })),
      modes: [['card', 'بطاقة كاملة'], ['name', 'الاسم فقط'], ['logo', 'الشعار فقط']],
      async onPick(id, mode) {
        const c = list.find((x) => x.id === id);
        const at = anchor();
        if (mode === 'name') return addElements([T(c.name, at.cx - 220, at.cy - 20, 440, { fs: 26, fw: 700, align: 'center', name: 'اسم العميل' })]);
        const logo = c.logoURL ? await importUrl(c.logoURL) : null;
        if (mode === 'logo') {
          if (!logo) return toastError('لا شعار لهذا العميل.');
          return addElements([I(logo.src, at.cx - 70, at.cy - 70, 140, 140, { fit: 'contain', name: `شعار ${c.name}` })]);
        }
        const x0 = at.cx - 270;
        const y0 = at.cy - 90;
        const lines = [
          c.contactPerson && `جهة الاتصال: ${c.contactPerson}`, c.phone && `الهاتف: ${c.phone}`,
          c.email && `البريد: ${c.email}`, c.address && `العنوان: ${c.address}`
        ].filter(Boolean);
        addElements(group([
          S('rect', x0, y0, 540, 180, { fill: '#F4F4F3', radius: 24, name: 'خلفية بطاقة العميل' }),
          ...(logo ? [I(logo.src, x0 + 540 - 24 - 92, y0 + 24, 92, 92, { radius: 999, fit: 'contain', name: 'شعار العميل' })] : []),
          T(c.name, x0 + 24, y0 + 24, logo ? 384 : 492, { fs: 22, fw: 700, lh: 1.4, name: 'اسم العميل' }),
          T(lines.join('\n') || '—', x0 + 24, y0 + 66, logo ? 384 : 492, { fs: 13, lh: 1.8, color: '#5A5A57', name: 'بيانات العميل' })
        ]));
      }
    });
  }

  async function pickEmployee() {
    const people = (await getDirectory().catch(() => [])).filter((u) => u.status !== 'disabled');
    pickFromList({
      title: 'إدراج موظف', items: people.map((u) => ({ id: u.id, name: u.displayName || '', sub: rolesLabel(u.roles || []), img: u.photoURL || '' })),
      modes: [['card', 'بطاقة كاملة'], ['name', 'الاسم والمسمى']],
      async onPick(id, mode) {
        const u = people.find((x) => x.id === id);
        const at = anchor();
        const role = rolesLabel(u.roles || []);
        if (mode === 'name') {
          return addElements(group([
            T(u.displayName || '', at.cx - 200, at.cy - 24, 400, { fs: 22, fw: 700, align: 'center', name: 'اسم الموظف' }),
            T(role, at.cx - 200, at.cy + 12, 400, { fs: 14, color: '#4070C8', align: 'center', name: 'المسمى' })
          ]));
        }
        const photo = u.photoURL ? await importUrl(u.photoURL) : null;
        const x0 = at.cx - 250;
        const y0 = at.cy - 80;
        const initial = String(u.displayName || '؟').trim().charAt(0);
        addElements(group([
          S('rect', x0, y0, 500, 160, { fill: '#F4F4F3', radius: 24, name: 'خلفية بطاقة الموظف' }),
          ...(photo ? [I(photo.src, x0 + 500 - 24 - 100, y0 + 30, 100, 100, { radius: 999, name: 'صورة الموظف' })]
            : [S('ellipse', x0 + 500 - 24 - 100, y0 + 30, 100, 100, { fill: '#4070C8', name: 'دائرة' }),
              T(initial, x0 + 500 - 24 - 100, y0 + 52, 100, { fs: 38, fw: 700, color: '#FFFFFF', align: 'center', lh: 1.4, name: 'الحرف الأول' })]),
          T(u.displayName || '', x0 + 24, y0 + 30, 340, { fs: 22, fw: 700, lh: 1.4, name: 'اسم الموظف' }),
          T(role, x0 + 24, y0 + 68, 340, { fs: 14, color: '#4070C8', name: 'المسمى' }),
          T([u.phone, u.personalEmail].filter(Boolean).join('  ·  ') || ' ', x0 + 24, y0 + 100, 340, { fs: 12, color: '#5A5A57', name: 'التواصل' })
        ]));
      }
    });
  }

  function pickFromList({ title, items, modes, onPick }) {
    openModal({
      title,
      size: 'md',
      bodyHTML: `
        <input class="input mb-3" id="pk-search" type="search" placeholder="ابحث بالاسم…">
        ${modes?.length ? `<div class="dz-modes mb-3">${modes.map(([k, l], i) => `
          <label class="dz-mode"><input type="radio" name="pk-mode" value="${k}"${i === 0 ? ' checked' : ''}><span>${esc(l)}</span></label>`).join('')}</div>` : ''}
        <div class="dz-picklist" id="pk-list"></div>`,
      onMount(api) {
        const paint = (term = '') => {
          const t = term.trim().toLowerCase();
          const rows = items.filter((i) => !t || `${i.name} ${i.sub}`.toLowerCase().includes(t));
          api.$('#pk-list').innerHTML = rows.length ? rows.map((i) => `
            <button class="dz-pick" data-id="${attr(i.id)}">
              ${i.img ? `<img src="${attr(i.img)}" alt="">` : `<span class="dz-pick__ph">${esc(String(i.name || '؟').charAt(0))}</span>`}
              <span><b>${esc(i.name)}</b><small>${esc(i.sub || '')}</small></span>
            </button>`).join('') : '<p class="text-muted fs-sm">لا نتائج.</p>';
        };
        paint();
        api.$('#pk-search').addEventListener('input', (e) => paint(e.target.value));
        api.$('#pk-list').addEventListener('click', async (e) => {
          const b = e.target.closest('[data-id]');
          if (!b) return;
          const mode = api.root.querySelector('[name="pk-mode"]:checked')?.value || 'card';
          setBusy(b, true);
          try { await onPick(b.dataset.id, mode); api.close(); } catch (err) { reportError(err, 'designer insert'); setBusy(b, false); }
        });
      }
    });
  }

  async function pickReport() {
    const canClients = can(session.claims, 'clients.view');
    const canTeam = can(session.claims, 'reports.view') || can(session.claims, 'dashboard.viewTeam') || can(session.claims, 'dashboard.viewCompany');
    if (!canClients && !canTeam) return toastError('لا تملك صلاحية التقارير.');
    const { thisMonth, packageSummary, monthLabel } = await import('./client-work.js');
    const { loadClientMonthTasks } = await import('./reports-clients.js');
    const { isOverdue, workersOf } = await import('./utils/task-model.js');
    const clients = canClients ? (await getMany(query(col('clients'), orderBy('name'), limit(400))).catch(() => []))
      .filter((c) => (c.status || 'active') === 'active') : [];
    openModal({
      title: 'إدراج تقرير جاهز',
      size: 'md',
      bodyHTML: `
        <div class="dz-modes mb-3">
          ${canClients ? `<label class="dz-mode"><input type="radio" name="rp-kind" value="package" checked><span>باقة عميل</span></label>
          <label class="dz-mode"><input type="radio" name="rp-kind" value="clients"><span>تقرير العملاء</span></label>` : ''}
          ${canTeam ? `<label class="dz-mode"><input type="radio" name="rp-kind" value="team"${canClients ? '' : ' checked'}><span>إنجاز الفريق</span></label>` : ''}
        </div>
        <div class="grid grid-2 gap-3">
          <label class="field"><span class="field__label">الشهر</span><input class="input" type="month" id="rp-month" value="${thisMonth()}"></label>
          <label class="field" id="rp-client-wrap"><span class="field__label">العميل</span>
            <select class="select" id="rp-client">${clients.map((c) => `<option value="${attr(c.id)}">${esc(c.name)}</option>`).join('')}</select></label>
        </div>
        <p class="fs-xs text-muted mt-2">يُدرج التقرير جدولاً بأرقام الشهر كما هي في النظام الآن، ويمكنك تعديل أي خلية بعدها.</p>`,
      footerHTML: '<button class="btn btn--primary" id="rp-go" type="button"><i data-lucide="plus"></i> إدراج</button>',
      onMount(api) {
        const kind = () => api.root.querySelector('[name="rp-kind"]:checked')?.value;
        const sync = () => { api.$('#rp-client-wrap').hidden = kind() !== 'package'; };
        api.root.querySelectorAll('[name="rp-kind"]').forEach((r) => r.addEventListener('change', sync));
        sync();
        api.$('#rp-go').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          const month = api.$('#rp-month').value || thisMonth();
          setBusy(btn, true);
          try {
            const tasks = await loadClientMonthTasks(month);
            const at = anchor();
            const { w } = size();
            const tw = Math.min(w - MARGIN * 2, 680);
            let title = '';
            let rows = [];
            if (kind() === 'package') {
              const c = clients.find((x) => x.id === api.$('#rp-client').value);
              if (!c) throw new Error('اختر العميل.');
              const s = packageSummary(c, tasks.filter((t) => t.clientId === c.id), month);
              title = `باقة ${c.name} — ${monthLabel(month)}`;
              rows = [['البند', 'المطلوب', 'المنجز', 'المتبقي'],
                ...s.lines.map((l) => [l.label, String(l.quota || '—'), String(l.done), l.quota ? String(Math.max(0, l.quota - l.done)) : '—']),
                ['المهام', '', `${s.finished.length} منجزة`, `${s.pending.length} مفتوحة`]];
            } else if (kind() === 'clients') {
              title = `تقرير العملاء — ${monthLabel(month)}`;
              rows = [['العميل', 'بوستات', 'فيديو', 'تصوير', 'منجزة', 'مفتوحة'],
                ...clients.map((c) => {
                  const s = packageSummary(c, tasks.filter((t) => t.clientId === c.id), month);
                  const f = (k) => { const l = s.lines.find((x) => x.key === k); return l ? (l.quota ? `${l.done}/${l.quota}` : String(l.done)) : '—'; };
                  return [c.name, f('posts'), f('videos'), f('shoots'), String(s.finished.length), String(s.pending.length)];
                })];
            } else {
              const people = await getDirectory().catch(() => []);
              const by = new Map();
              for (const t of tasks) for (const uid of (workersOf(t).length ? workersOf(t) : (t.assignees || []))) {
                if (!by.has(uid)) by.set(uid, { done: 0, open: 0, late: 0 });
                const r = by.get(uid);
                if (t.status === 'completed') r.done++; else if (t.status !== 'cancelled') { r.open++; if (isOverdue(t)) r.late++; }
              }
              title = `إنجاز الفريق — ${monthLabel(month)}`;
              rows = [['الموظف', 'المنجزة', 'المفتوحة', 'المتأخرة'],
                ...[...by.entries()].map(([uid, r]) => [people.find((u) => u.id === uid)?.displayName || '—', String(r.done), String(r.open), String(r.late)])
                  .sort((a, b) => Number(b[1]) - Number(a[1]))];
            }
            const top = clamp(at.cy - 160, MARGIN, size().h - 200);
            addElements(group([
              T(title, at.cx - tw / 2, top, tw, { fs: 20, fw: 700, lh: 1.4, name: 'عنوان التقرير' }),
              TB(rows, at.cx - tw / 2, top + 44, tw, { fs: rows.length > 14 ? 11 : 13, foot: kind() === 'package', name: 'جدول التقرير' })
            ]));
            api.close();
          } catch (err) { reportError(err, 'designer report'); setBusy(btn, false); }
        });
      }
    });
  }

  /* --------------------------------------------------------- popovers */
  let pop = null;
  function closePop() { pop?.remove(); pop = null; }
  function placePop(p, anchorEl) {
    const r = anchorEl.getBoundingClientRect();
    const pw = p.offsetWidth;
    const ph = p.offsetHeight;
    let left = r.left;
    let top = r.bottom + 8;
    // Beside the tools rail, the menu opens towards the page.
    if (anchorEl.closest('.dz-tools')) { left = r.right + 10; top = r.top; }
    left = clamp(left, 8, window.innerWidth - pw - 8);
    top = clamp(top, 8, window.innerHeight - ph - 8);
    Object.assign(p.style, { left: `${left}px`, top: `${top}px` });
  }
  function openPop(anchorEl, html, cls = '') {
    closePop();
    pop = document.createElement('div');
    pop.className = `dz-pop ${cls}`;
    pop.innerHTML = html;
    document.body.append(pop);
    refreshIcons(pop);
    placePop(pop, anchorEl);
    return pop;
  }
  function menu(anchorEl, html, onPick) {
    const p = openPop(anchorEl, html, 'dz-menu');
    p.addEventListener('click', (e) => {
      const b = e.target.closest('[data-m]');
      if (!b) return;
      onPick(b.dataset.m, p);
      closePop();
    });
    return p;
  }
  function docColors() {
    const set = new Set();
    for (const p of pages) {
      set.add(p.bg);
      for (const e of p.els) [e.color, e.fill, e.stroke, e.bg, e.headBg].forEach((c) => c && set.add(c.toUpperCase()));
    }
    return [...set].filter((c) => c && !BRAND.includes(c)).slice(0, 14);
  }
  const hex6 = (c) => (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '#000000');
  function colorPop(anchorEl, current, onPick, { none = true, title = 'اللون' } = {}) {
    const swatch = (c) => `<button class="dz-sw${String(current).toUpperCase() === c ? ' is-on' : ''}" data-color="${c}" style="--c:${c}" title="${c}"></button>`;
    const mine = docColors();
    const p = openPop(anchorEl, `
      <div class="dz-pop__label">${esc(title)}</div>
      <div class="dz-pop__sub">ألوان لوما</div>
      <div class="dz-swatches">${BRAND.map(swatch).join('')}</div>
      ${mine.length ? `<div class="dz-pop__sub">ألوان المستند</div><div class="dz-swatches">${mine.map(swatch).join('')}</div>` : ''}
      <div class="dz-pop__row">
        <label class="dz-custom" title="لون مخصص"><input type="color" value="${hex6(current)}"><i data-lucide="pipette"></i></label>
        <input class="input dz-hex" value="${attr(current || '')}" dir="ltr" maxlength="9" placeholder="#4070C8">
        ${none ? '<button class="dz-sw dz-sw--none" data-color="" title="بلا لون"></button>' : ''}
      </div>`, 'dz-colors');
    p.addEventListener('click', (e) => {
      const b = e.target.closest('[data-color]');
      if (!b) return;
      onPick(b.dataset.color, true);
      closePop();
    });
    const picker = p.querySelector('input[type=color]');
    picker.addEventListener('input', () => onPick(picker.value.toUpperCase(), false));
    picker.addEventListener('change', () => onPick(picker.value.toUpperCase(), true));
    p.querySelector('.dz-hex').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const v = e.target.value.trim();
      if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) { onPick(v.toUpperCase(), true); closePop(); }
    });
  }
  const onDocDown = (e) => {
    if (pop && !pop.contains(e.target) && !e.target.closest('[data-tool], [data-c], [data-q], #dz-export, [data-color-for]')) closePop();
  };
  document.addEventListener('pointerdown', onDocDown, true);

  /* ------------------------------------------------- contextual bar */
  function renderCtx() {
    const els = selected();
    if (!els.length || st.editing) { $ctx.hidden = true; return; }
    $ctx.innerHTML = ctxHTML(els);
    $ctx.hidden = false;
    refreshIcons($ctx);
    placeCtx();
  }
  function placeCtx() {
    const frame = pageNode(st.page)?.querySelector('[data-sel] .dz-frame');
    if (!frame) { $ctx.hidden = true; return; }
    const r = frame.getBoundingClientRect();
    const s = $stage.getBoundingClientRect();
    const cw = $ctx.offsetWidth;
    const ch = $ctx.offsetHeight;
    let top = r.top - s.top + $stage.scrollTop - ch - 46;
    if (r.top - s.top < ch + 56) top = r.bottom - s.top + $stage.scrollTop + 16;
    let left = r.left - s.left + $stage.scrollLeft + r.width / 2 - cw / 2;
    left = clamp(left, $stage.scrollLeft + 8, $stage.scrollLeft + $stage.clientWidth - cw - 8);
    $ctx.style.top = `${Math.max(top, $stage.scrollTop + 6)}px`;
    $ctx.style.left = `${left}px`;
  }

  const ib = (c, icon, title, on = false, extra = '') =>
    `<button class="dz-cb${on ? ' is-on' : ''}" data-c="${c}" title="${attr(title)}" aria-label="${attr(title)}" ${extra}><i data-lucide="${icon}"></i></button>`;
  const dot = (c, color, title) =>
    `<button class="dz-cb dz-cb--dot" data-c="${c}" title="${attr(title)}" aria-label="${attr(title)}" style="--c:${attr(color || 'transparent')}"><span></span></button>`;
  const sep = '<span class="dz-cb-sep"></span>';

  function ctxHTML(els) {
    const one = els.length === 1 ? els[0] : null;
    const isGroup = els.length > 1 && els.every((e) => e.g && e.g === els[0].g);
    const out = [];
    if (one?.type === 'text') {
      out.push(`<select class="dz-cb-select" data-c="ff" title="الخط">${FONTS.map((f) => `<option${f === one.ff ? ' selected' : ''}>${f}</option>`).join('')}</select>`);
      out.push(`<span class="dz-cb-num">${ib('fs-', 'minus', 'تصغير الخط')}<input data-c="fs" value="${one.fs}" inputmode="decimal" aria-label="حجم الخط">${ib('fs+', 'plus', 'تكبير الخط')}</span>`);
      out.push(ib('bold', 'bold', 'عريض', one.fw >= 700));
      out.push(ib('underline', 'underline', 'تسطير', !!one.underline));
      out.push(dot('color', one.color, 'لون النص'));
      out.push(dot('bg', one.bg, 'خلفية النص'));
      out.push(ib('align', { right: 'align-right', center: 'align-center', left: 'align-left', justify: 'align-justify' }[one.align] || 'align-right', 'المحاذاة'));
      out.push(ib('token', 'braces', 'حقل متغير'));
    }
    if (one?.type === 'shape') {
      if (!['line', 'arrow'].includes(one.shape)) out.push(dot('fill', one.fill, 'التعبئة'));
      out.push(dot('stroke', one.stroke || (['line', 'arrow'].includes(one.shape) ? one.fill : ''), ['line', 'arrow'].includes(one.shape) ? 'اللون' : 'الحد'));
      out.push(`<span class="dz-cb-num">${ib('sw-', 'minus', 'أنحف')}<input data-c="sw" value="${one.sw || 0}" inputmode="decimal" aria-label="سمك الحد">${ib('sw+', 'plus', 'أسمك')}</span>`);
      if (one.shape === 'rect') out.push(ib('radius', 'square-dashed', 'استدارة الزوايا', one.radius > 0));
    }
    if (one?.type === 'image') {
      if (LOGOS.includes(one.src)) out.push(ib('logo', 'paint-bucket', 'لون الشعار'));
      out.push(ib('replace', 'image-up', 'استبدال الصورة'));
      out.push(ib('fit', one.fit === 'contain' ? 'maximize' : 'crop', one.fit === 'contain' ? 'ملء الإطار' : 'إظهار كاملة'));
      out.push(ib('round', 'circle', 'دائرية', one.radius >= 999));
      out.push(ib('flip', 'flip-horizontal', 'قلب أفقي', one.flip));
    }
    if (one?.type === 'icon') {
      out.push(dot('icolor', one.color, 'لون الأيقونة'));
      out.push(ib('swap', 'replace', 'تغيير الأيقونة'));
    }
    if (one?.type === 'table') {
      out.push(ib('row+', 'between-horizontal-end', 'إضافة صف'));
      out.push(ib('row-', 'between-horizontal-start', 'حذف آخر صف'));
      out.push(ib('col+', 'between-vertical-end', 'إضافة عمود'));
      out.push(ib('col-', 'between-vertical-start', 'حذف آخر عمود'));
      out.push(dot('headBg', one.headBg, 'لون رأس الجدول'));
      out.push(ib('foot', 'sigma', 'صف المجموع', !!one.foot));
    }
    if (els.length > 1) {
      out.push(ib('a:right', 'align-horizontal-justify-end', 'محاذاة لليمين'));
      out.push(ib('a:hcenter', 'align-horizontal-justify-center', 'توسيط أفقي'));
      out.push(ib('a:left', 'align-horizontal-justify-start', 'محاذاة لليسار'));
      out.push(ib('a:top', 'align-vertical-justify-start', 'محاذاة للأعلى'));
      out.push(ib('a:vcenter', 'align-vertical-justify-center', 'توسيط عمودي'));
      out.push(ib('a:bottom', 'align-vertical-justify-end', 'محاذاة للأسفل'));
      out.push(isGroup ? ib('ungroup', 'ungroup', 'فك المجموعة') : ib('group', 'group', 'تجميع'));
    }
    if (out.length) out.push(sep);
    if (els.length === 1) out.push(ib('a:center', 'locate-fixed', 'توسيط في الصفحة'));
    out.push(ib('front', 'bring-to-front', 'إلى الأمام'));
    out.push(ib('back', 'send-to-back', 'إلى الخلف'));
    out.push(ib('dup', 'copy-plus', 'تكرار (Ctrl+D)'));
    const locked = els.every((e) => e.lock);
    out.push(ib('lock', locked ? 'lock' : 'lock-open', locked ? 'فك القفل' : 'قفل', locked));
    out.push(ib('del', 'trash-2', 'حذف'));
    out.push(ib('more', 'sliders-horizontal', 'الخصائص'));
    return out.join('');
  }

  $ctx.addEventListener('pointerdown', (e) => e.stopPropagation());
  $ctx.addEventListener('change', (e) => {
    const c = e.target.dataset.c;
    const one = selected()[0];
    if (!one) return;
    if (c === 'ff') { one.ff = e.target.value; rerenderEl(one); paintSelection(); commit(); }
    if (c === 'fs') { const v = Number(e.target.value); if (v > 0) { one.fs = clamp(v, 4, 400); rerenderEl(one); paintSelection(); commit(); } }
    if (c === 'sw') { const v = Number(e.target.value); if (v >= 0) { one.sw = clamp(v, 0, 60); rerenderEl(one); commit(); } }
  });
  $ctx.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-c]');
    if (!b) return;
    const c = b.dataset.c;
    const els = selected();
    const one = els.length === 1 ? els[0] : null;
    const redraw = (x = one) => { rerenderEl(x); paintSelection(); renderCtx(); };
    const color = (prop, title, none = true) => colorPop(b, one[prop], (v, final) => {
      one[prop] = v;
      rerenderEl(one);
      if (final) { commit(); renderCtx(); }
    }, { none, title });

    if (c.startsWith('a:')) return alignSelected(c.slice(2));
    switch (c) {
      case 'fs-': case 'fs+': one.fs = clamp(Math.round(one.fs + (c === 'fs+' ? 1 : -1) * (one.fs >= 30 ? 2 : 1)), 4, 400); redraw(); commit(); break;
      case 'sw-': case 'sw+': one.sw = clamp((Number(one.sw) || 0) + (c === 'sw+' ? 1 : -1), 0, 60); redraw(); commit(); break;
      case 'bold': one.fw = one.fw >= 700 ? 400 : 700; redraw(); commit(); break;
      case 'underline': one.underline = !one.underline; redraw(); commit(); break;
      case 'align': {
        const order = ['right', 'center', 'left', 'justify'];
        one.align = order[(order.indexOf(one.align) + 1) % order.length];
        redraw(); commit(); break;
      }
      case 'color': color('color', 'لون النص', false); break;
      case 'bg': colorPop(b, one.bg, (v, final) => {
        one.bg = v;
        if (v && !one.pad) one.pad = 10;
        if (!v) one.pad = 0;
        rerenderEl(one); paintSelection();
        if (final) { commit(); renderCtx(); }
      }, { title: 'خلفية النص' }); break;
      case 'token': pickToken(b); break;
      case 'fill': color('fill', 'التعبئة'); break;
      case 'stroke':
        if (['line', 'arrow'].includes(one.shape)) colorPop(b, one.stroke || one.fill, (v, final) => { one.stroke = v; rerenderEl(one); if (final) { commit(); renderCtx(); } }, { none: false, title: 'اللون' });
        else colorPop(b, one.stroke, (v, final) => { one.stroke = v; if (v && !one.sw) one.sw = 2; rerenderEl(one); if (final) { commit(); renderCtx(); } }, { title: 'الحد' });
        break;
      case 'radius': one.radius = one.radius > 0 ? 0 : 24; redraw(); commit(); break;
      case 'replace': replaceImage(one); break;
      case 'logo': one.src = LOGOS[(LOGOS.indexOf(one.src) + 1) % LOGOS.length]; redraw(); commit(); break;
      case 'fit': one.fit = one.fit === 'contain' ? 'cover' : 'contain'; redraw(); commit(); break;
      case 'round': one.radius = one.radius >= 999 ? 0 : 999; redraw(); commit(); break;
      case 'flip': one.flip = !one.flip; redraw(); commit(); break;
      case 'icolor': color('color', 'لون الأيقونة', false); break;
      case 'swap': menu(b, `<div class="dz-menu__grid dz-menu__grid--icons">${ICONS.map((n) => `<button data-m="${n}"><i data-lucide="${n}"></i></button>`).join('')}</div>`,
        (n) => { one.icon = n; redraw(); commit(); }); break;
      case 'row+': {
        const blank = one.rows[0].map(() => '');
        // A new row goes above the totals row, when there is one.
        if (one.foot && one.rows.length > 1) one.rows.splice(one.rows.length - 1, 0, blank); else one.rows.push(blank);
        redraw(); commit(); break;
      }
      case 'row-': {
        const keep = (one.head ? 1 : 0) + (one.foot ? 1 : 0);
        if (one.rows.length > Math.max(1, keep)) { one.rows.splice(one.foot ? one.rows.length - 2 : one.rows.length - 1, 1); redraw(); commit(); }
        break;
      }
      case 'col+': one.rows.forEach((r, i) => r.push(i === 0 && one.head ? 'عمود' : '')); redraw(); commit(); break;
      case 'col-': if (one.rows[0].length > 1) { one.rows.forEach((r) => r.pop()); redraw(); commit(); } break;
      case 'headBg': colorPop(b, one.headBg, (v, final) => {
        one.headBg = v || '#1C1C1C';
        one.headColor = isLight(one.headBg) ? '#1C1C1C' : '#FFFFFF';
        rerenderEl(one); if (final) { commit(); renderCtx(); }
      }, { none: false, title: 'رأس الجدول' }); break;
      case 'foot': one.foot = !one.foot; redraw(); commit(); break;
      case 'group': groupSelected(); break;
      case 'ungroup': ungroupSelected(); break;
      case 'front': reorder('front'); renderCtx(); break;
      case 'back': reorder('back'); renderCtx(); break;
      case 'dup': duplicateSelected(); break;
      case 'lock': {
        const to = !els.every((x) => x.lock);
        els.forEach((x) => { x.lock = to; });
        renderPages(); renderCtx(); refreshPanels(); commit(); break;
      }
      case 'del': removeSelected(); break;
      case 'more': showPanel('props'); root.classList.add('is-side-open'); break;
      default: break;
    }
  });

  /* --------------------------------------------------------- panels */
  function showPanel(name) {
    st.panel = name;
    root.querySelectorAll('.dz-tab').forEach((t) => t.classList.toggle('is-active', t.dataset.panel === name));
    root.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    refreshPanels();
  }
  root.querySelector('.dz-tabs').addEventListener('click', (e) => {
    const t = e.target.closest('[data-panel]');
    if (t) showPanel(t.dataset.panel);
  });
  function refreshPanels() {
    if (st.panel === 'layers') renderLayers();
    if (st.panel === 'props') renderProps();
  }

  function renderLayers() {
    const host = q('[data-pane="layers"]');
    const page = activePage();
    const idx = pages.indexOf(page) + 1;
    const els = [...page.els].reverse();
    host.innerHTML = `
      <div class="dz-panel__head">طبقات الصفحة ${idx} <span class="text-muted">(${els.length})</span></div>
      ${els.length ? `<div class="dz-layers">${els.map((e) => `
        <div class="dz-layer${st.sel.includes(e.id) ? ' is-on' : ''}${e.hide ? ' is-hidden' : ''}" data-layer="${e.id}" draggable="true">
          <i data-lucide="${TYPE_ICON[e.type] || 'square'}" class="dz-layer__type"></i>
          <span class="dz-layer__name">${esc(elLabel(e))}</span>
          ${e.g ? '<i data-lucide="group" class="dz-layer__g" title="ضمن مجموعة"></i>' : ''}
          <button class="dz-ib dz-ib--sm" data-lact="hide" title="${e.hide ? 'إظهار' : 'إخفاء'}"><i data-lucide="${e.hide ? 'eye-off' : 'eye'}"></i></button>
          <button class="dz-ib dz-ib--sm" data-lact="lock" title="${e.lock ? 'فك القفل' : 'قفل'}"><i data-lucide="${e.lock ? 'lock' : 'lock-open'}"></i></button>
        </div>`).join('')}</div>
        <p class="dz-hint">اسحب الطبقة لأعلى أو لأسفل لتغيير ترتيبها. انقر مرتين لتسميتها.</p>`
        : '<p class="dz-hint">لا عناصر في هذه الصفحة بعد — أضف من «إضافات سريعة».</p>'}`;
    refreshIcons(host);
  }

  const layersHost = q('[data-pane="layers"]');
  layersHost.addEventListener('click', (e) => {
    const row = e.target.closest('[data-layer]');
    if (!row) return;
    const el = findEl(row.dataset.layer);
    if (!el) return;
    const act = e.target.closest('[data-lact]')?.dataset.lact;
    if (act === 'hide') { el.hide = !el.hide; if (el.hide) st.sel = st.sel.filter((x) => x !== el.id); renderPages(); renderLayers(); renderCtx(); commit(); return; }
    if (act === 'lock') { el.lock = !el.lock; renderPages(); renderLayers(); renderCtx(); commit(); return; }
    if (e.shiftKey) select(st.sel.includes(el.id) ? st.sel.filter((x) => x !== el.id) : [...st.sel, el.id]);
    else select([el.id]);
    nodeOf(el.id)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });
  layersHost.addEventListener('dblclick', (e) => {
    const row = e.target.closest('[data-layer]');
    if (!row || e.target.closest('[data-lact]')) return;
    const el = findEl(row.dataset.layer);
    const name = row.querySelector('.dz-layer__name');
    name.contentEditable = 'true';
    name.focus();
    document.getSelection().selectAllChildren(name);
    const done = () => { el.name = name.innerText.trim().slice(0, 40); renderLayers(); commit(); };
    name.addEventListener('blur', done, { once: true });
    name.addEventListener('keydown', (k) => { k.stopPropagation(); if (k.key === 'Enter') { k.preventDefault(); name.blur(); } });
  });
  let dragLayer = null;
  layersHost.addEventListener('dragstart', (e) => { dragLayer = e.target.closest('[data-layer]')?.dataset.layer; e.dataTransfer.effectAllowed = 'move'; });
  layersHost.addEventListener('dragover', (e) => {
    const row = e.target.closest('[data-layer]');
    if (!row || !dragLayer) return;
    e.preventDefault();
    layersHost.querySelectorAll('.is-drop').forEach((x) => x.classList.remove('is-drop'));
    row.classList.add('is-drop');
  });
  layersHost.addEventListener('drop', (e) => {
    e.preventDefault();
    const row = e.target.closest('[data-layer]');
    if (!row || !dragLayer || row.dataset.layer === dragLayer) return;
    const page = activePage();
    const moving = page.els.find((x) => x.id === dragLayer);
    page.els = page.els.filter((x) => x.id !== dragLayer);
    // The list runs top layer first, the page's order bottom first.
    const target = page.els.findIndex((x) => x.id === row.dataset.layer);
    page.els.splice(target + 1, 0, moving);
    dragLayer = null;
    renderPages();
    renderLayers();
    commit();
  });

  function field(label, input) {
    return `<label class="dz-field"><span>${esc(label)}</span>${input}</label>`;
  }
  const num = (k, v, { step = 1, min = '', max = '' } = {}) =>
    `<input class="input" data-p="${k}" type="number" value="${Math.round((Number(v) || 0) * 100) / 100}" step="${step}" min="${min}" max="${max}">`;
  const swatchBtn = (k, v) => `<button class="dz-swbtn" data-color-for="${k}" style="--c:${attr(v || 'transparent')}"><span></span>${esc(v || 'بلا')}</button>`;

  function renderProps() {
    const host = q('[data-pane="props"]');
    const els = selected();
    if (!els.length) {
      const page = activePage();
      host.innerHTML = `
        <div class="dz-panel__head">الصفحة والمستند</div>
        ${field('اسم التصميم', `<input class="input" data-meta="title" value="${attr(q('#dz-title').value)}" maxlength="120">`)}
        ${field('حجم الورقة', `<select class="select" data-meta="size">${Object.entries(SIZES).map(([k, s]) => `<option value="${k}"${k === meta.size ? ' selected' : ''}>${s.label}</option>`).join('')}</select>`)}
        ${field('خلفية الصفحة', swatchBtn('page-bg', page.bg))}
        <div class="dz-check"><label><input type="checkbox" data-meta="grid"${st.grid ? ' checked' : ''}> إظهار الشبكة</label></div>
        <div class="dz-check"><label><input type="checkbox" data-meta="snap"${st.snap ? ' checked' : ''}> الالتقاط بخطوط الإرشاد</label></div>
        <p class="dz-hint">اختصارات: Ctrl+Z تراجع · Ctrl+D تكرار · Ctrl+G تجميع · الأسهم للتحريك (Shift ×10) · Delete حذف · Ctrl+عجلة الماوس للتكبير.</p>
        ${tokensOf(pages).length ? `<div class="dz-panel__head mt-3">الحقول المتغيرة</div>
          <div class="dz-menu__chips">${tokensOf(pages).map((t) => `<span class="dz-chip">{{${esc(t)}}}</span>`).join('')}</div>
          <p class="dz-hint">تُطلب هذه الحقول عند استخدام المستند الرسمي من صفحة الأوراق.</p>` : ''}`;
      return;
    }
    if (els.length > 1) {
      host.innerHTML = `<div class="dz-panel__head">${els.length} عناصر محددة</div>
        <p class="dz-hint">استخدم الشريط فوق التحديد للمحاذاة والتجميع، أو حدّد عنصراً واحداً لتعديل خصائصه.</p>`;
      return;
    }
    const e = els[0];
    const parts = [
      `<div class="dz-panel__head"><i data-lucide="${TYPE_ICON[e.type]}"></i> ${esc(TYPE_LABEL[e.type])}</div>`,
      field('الاسم', `<input class="input" data-p="name" value="${attr(e.name || '')}" placeholder="${attr(elLabel(e))}" maxlength="40">`),
      `<div class="dz-grid2">${field('س (X)', num('x', e.x))}${field('ص (Y)', num('y', e.y))}${field('العرض', num('w', e.w, { min: 4 }))}${e.type === 'text' || e.type === 'table' ? '' : field('الارتفاع', num('h', e.h, { min: 4 }))}${field('الدوران°', num('r', e.r, { min: -360, max: 360 }))}${field('الشفافية %', num('o', Math.round((e.o ?? 1) * 100), { min: 0, max: 100, step: 5 }))}</div>`
    ];
    if (e.type === 'text') {
      parts.push(`<textarea class="input dz-textarea" data-p="text" rows="4">${esc(e.text)}</textarea>
        <p class="dz-hint">ضع الكلمة بين نجمتين **هكذا** لتظهر غامقة.</p>`);
      parts.push(`<div class="dz-grid2">
        ${field('الخط', `<select class="select" data-p="ff">${FONTS.map((f) => `<option${f === e.ff ? ' selected' : ''}>${f}</option>`).join('')}</select>`)}
        ${field('الوزن', `<select class="select" data-p="fw">${WEIGHTS.map(([v, l]) => `<option value="${v}"${Number(e.fw) === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`)}
        ${field('الحجم', num('fs', e.fs, { min: 4, step: 0.5 }))}
        ${field('تباعد الأسطر', num('lh', e.lh, { min: 0.8, max: 4, step: 0.1 }))}
        ${field('تباعد الأحرف', num('ls', e.ls || 0, { min: -5, max: 40, step: 0.5 }))}
        ${field('الحشوة', num('pad', e.pad || 0, { min: 0, max: 120 }))}
        ${field('استدارة', num('radius', e.radius || 0, { min: 0, max: 999 }))}
        ${field('المحاذاة', `<select class="select" data-p="align">${[['right', 'يمين'], ['center', 'وسط'], ['left', 'يسار'], ['justify', 'ضبط']].map(([v, l]) => `<option value="${v}"${e.align === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`)}
      </div>`);
      parts.push(`<div class="dz-grid2">${field('لون النص', swatchBtn('color', e.color))}${field('الخلفية', swatchBtn('bg', e.bg))}</div>`);
    }
    if (e.type === 'shape') {
      parts.push(`<div class="dz-grid2">
        ${field('الشكل', `<select class="select" data-p="shape">${[['rect', 'مستطيل'], ['ellipse', 'دائرة'], ['triangle', 'مثلث'], ['diamond', 'معيّن'], ['star', 'نجمة'], ['line', 'خط'], ['arrow', 'سهم']].map(([v, l]) => `<option value="${v}"${e.shape === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`)}
        ${field('سمك الحد', num('sw', e.sw || 0, { min: 0, max: 60, step: 0.5 }))}
        ${e.shape === 'rect' ? field('استدارة', num('radius', e.radius || 0, { min: 0, max: 999 })) : ''}
      </div>`);
      parts.push(`<div class="dz-grid2">${field('التعبئة', swatchBtn('fill', e.fill))}${field('الحد', swatchBtn('stroke', e.stroke))}</div>`);
    }
    if (e.type === 'image') {
      parts.push(`<div class="dz-grid2">
        ${field('الملاءمة', `<select class="select" data-p="fit"><option value="cover"${e.fit !== 'contain' ? ' selected' : ''}>ملء الإطار</option><option value="contain"${e.fit === 'contain' ? ' selected' : ''}>إظهار كاملة</option></select>`)}
        ${field('استدارة', num('radius', e.radius || 0, { min: 0, max: 999 }))}
      </div>
      <button class="btn btn--secondary btn--sm" data-pact="replace"><i data-lucide="image-up"></i> استبدال الصورة</button>`);
    }
    if (e.type === 'icon') {
      parts.push(`<div class="dz-grid2">${field('اللون', swatchBtn('color', e.color))}${field('سمك الخط', num('sw', e.sw || 2, { min: 0.5, max: 4, step: 0.25 }))}</div>`);
    }
    if (e.type === 'table') {
      parts.push(`<div class="dz-grid2">
        ${field('حجم الخط', num('fs', e.fs, { min: 6, max: 40, step: 0.5 }))}
        ${field('المحاذاة', `<select class="select" data-p="align">${[['right', 'يمين'], ['center', 'وسط'], ['left', 'يسار']].map(([v, l]) => `<option value="${v}"${e.align === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`)}
        ${field('رأس الجدول', swatchBtn('headBg', e.headBg))}
        ${field('لون الحدود', swatchBtn('border', e.border))}
      </div>
      <div class="dz-check"><label><input type="checkbox" data-p="head"${e.head ? ' checked' : ''}> الصف الأول رأس</label></div>
      <div class="dz-check"><label><input type="checkbox" data-p="zebra"${e.zebra ? ' checked' : ''}> صفوف متناوبة</label></div>
      <div class="dz-check"><label><input type="checkbox" data-p="foot"${e.foot ? ' checked' : ''}> آخر صف للمجموع</label></div>
      <p class="dz-hint">انقر مرتين على أي خلية لتعديلها، وTab للخلية التالية.</p>`);
    }
    parts.push(`<div class="dz-propacts">
      <button class="btn btn--secondary btn--sm" data-pact="dup"><i data-lucide="copy-plus"></i> تكرار</button>
      <button class="btn btn--secondary btn--sm" data-pact="lock"><i data-lucide="${e.lock ? 'lock-open' : 'lock'}"></i> ${e.lock ? 'فك القفل' : 'قفل'}</button>
      <button class="btn btn--danger btn--sm" data-pact="del"><i data-lucide="trash-2"></i> حذف</button>
    </div>`);
    host.innerHTML = parts.join('');
    refreshIcons(host);
  }

  const propsHost = q('[data-pane="props"]');
  const applyProp = (input, final) => {
    const k = input.dataset.p;
    if (k) {
      const e = selected()[0];
      if (!e) return;
      let v = input.type === 'checkbox' ? input.checked : input.value;
      if (input.type === 'number' || ['fw'].includes(k)) v = Number(v);
      if (k === 'o') v = clamp(v / 100, 0, 1);
      if (['w', 'h'].includes(k)) v = Math.max(4, v);
      if (input.type === 'number' && Number.isNaN(v)) return;
      e[k] = v;
      rerenderEl(e);
      paintSelection();
      if (final) { commit(); renderCtx(); } else commitSoon();
      return;
    }
    const m = input.dataset.meta;
    if (m === 'title') { q('#dz-title').value = input.value; meta.title = input.value; if (final) markDirty(); }
    if (m === 'size' && final) setSize(input.value);
    if (m === 'grid') { st.grid = input.checked; renderPages(); }
    if (m === 'snap') st.snap = input.checked;
  };
  propsHost.addEventListener('input', (e) => { if (e.target.matches('input:not([type=checkbox]), textarea')) applyProp(e.target, false); });
  propsHost.addEventListener('change', (e) => { if (e.target.matches('input, select, textarea')) applyProp(e.target, true); });
  propsHost.addEventListener('keydown', (e) => e.stopPropagation());
  propsHost.addEventListener('click', (e) => {
    const c = e.target.closest('[data-color-for]');
    if (c) {
      const k = c.dataset.colorFor;
      if (k === 'page-bg') {
        const page = activePage();
        return colorPop(c, page.bg, (v, final) => { page.bg = v || '#FFFFFF'; pageNode(page.id).style.background = page.bg; if (final) { commit(); renderProps(); } }, { none: false, title: 'خلفية الصفحة' });
      }
      const el = selected()[0];
      return colorPop(c, el[k], (v, final) => {
        el[k] = v;
        if (k === 'headBg') el.headColor = isLight(v) ? '#1C1C1C' : '#FFFFFF';
        if (k === 'bg' && el.type === 'text') el.pad = v ? (el.pad || 10) : 0;
        if (k === 'stroke' && v && !el.sw) el.sw = 2;
        rerenderEl(el); paintSelection();
        if (final) { commit(); renderProps(); renderCtx(); }
      }, { none: !['color', 'headBg'].includes(k), title: 'اللون' });
    }
    const a = e.target.closest('[data-pact]')?.dataset.pact;
    if (a === 'dup') duplicateSelected();
    if (a === 'del') removeSelected();
    if (a === 'replace') replaceImage(selected()[0]);
    if (a === 'lock') { const el = selected()[0]; el.lock = !el.lock; renderPages(); renderCtx(); renderProps(); commit(); }
  });

  function setSize(key) {
    if (!SIZES[key] || key === meta.size) return;
    const from = size();
    meta.size = key;
    const to = size();
    // Keep everything in the same place relative to the page's middle.
    const dx = (to.w - from.w) / 2;
    const dy = (to.h - from.h) / 2;
    for (const p of pages) for (const e of p.els) { e.x = Math.round(e.x + dx); e.y = Math.round(e.y + dy); }
    q('#dz-size').value = key;
    renderPages();
    fit();
    commit();
  }

  /* -------------------------------------------------------- top bar */
  q('#dz-undo').addEventListener('click', undo);
  q('#dz-redo').addEventListener('click', redo);
  q('#dz-zin').addEventListener('click', () => zoomTo(st.z * 1.15));
  q('#dz-zout').addEventListener('click', () => zoomTo(st.z / 1.15));
  q('#dz-zval').addEventListener('click', fit);
  q('#dz-size').addEventListener('change', (e) => setSize(e.target.value));
  q('#dz-title').addEventListener('input', () => { meta.title = q('#dz-title').value; });
  q('#dz-title').addEventListener('change', () => markDirty());
  q('#dz-title').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') e.target.blur(); });
  q('#dz-save').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    setBusy(b, true);
    try { await save({ manual: true }); } finally { setBusy(b, false); }
  });
  q('#dz-export').addEventListener('click', (e) => {
    const b = e.currentTarget;
    menu(b, `
      <button data-m="pdf"><i data-lucide="file-down"></i> PDF — كل الصفحات</button>
      <button data-m="png"><i data-lucide="image-down"></i> صورة PNG${pages.length > 1 ? ' — لكل صفحة' : ''}</button>
      <button data-m="print"><i data-lucide="printer"></i> طباعة</button>
      <div class="dz-menu__sep"></div>
      ${canAdopt() || writable ? `<button data-m="adopt"><i data-lucide="stamp"></i> ${canAdopt() ? 'اعتماد كمستند رسمي' : 'إرسال للاعتماد'}</button>` : ''}
      <button data-m="copy"><i data-lucide="copy"></i> حفظ نسخة باسمي</button>`, async (m) => {
      if (m === 'copy') return saveCopy();
      if (m === 'adopt') return openAdopt();
      if (st.editing) finishEditing();
      setBusy(b, true);
      try {
        await exportPages(pages, meta.size, assets, { mode: m, fileName: `luma-${(q('#dz-title').value.trim() || 'design').replace(/\s+/g, '-')}` });
      } catch (err) { reportError(err, 'designer export'); } finally { setBusy(b, false); }
    });
  });
  q('#dz-adopt').addEventListener('click', () => openAdopt());

  async function openAdopt() {
    if (st.editing) finishEditing();
    const tokens = tokensOf(pages);
    const approver = canAdopt();
    const current = meta.officialFor || meta.review?.replaces || (meta.official ? '' : meta.basedOn) || '';
    openModal({
      title: approver ? 'اعتماد كمستند رسمي' : 'إرسال التصميم للاعتماد',
      subtitle: approver ? 'يظهر المستند المعتمد في صفحة الأوراق الرسمية لكل من يصدر الأوراق.'
        : 'يراجعه مدير النظام، وعند اعتماده يصبح ورقة رسمية في صفحة الأوراق.',
      size: 'md',
      bodyHTML: `
        <label class="field"><span class="field__label">اسم المستند الرسمي</span>
          <input class="input" id="ad-title" value="${attr(q('#dz-title').value.trim() || meta.title)}" maxlength="80"></label>
        <div class="field mt-3"><span class="field__label">نوع الاعتماد</span>
          <div class="dz-modes">
            <label class="dz-mode"><input type="radio" name="ad-mode" value="new"${current ? '' : ' checked'}><span>مستند رسمي جديد</span></label>
            <label class="dz-mode"><input type="radio" name="ad-mode" value="replace"${current ? ' checked' : ''}><span>بدل مستند موجود</span></label>
          </div></div>
        <label class="field mt-3" id="ad-replace-wrap"><span class="field__label">المستند الذي يحلّ محله</span>
          <select class="select" id="ad-replace">${REPLACEABLE.map(([k, l]) => `<option value="${k}"${k === current ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
          <span class="fs-xs text-muted">يبقى النموذج الأصلي متاحاً من نافذة المستند باسم «النموذج الأصلي».</span></label>
        <div class="security-note mt-3" id="ad-warn" hidden><i data-lucide="info"></i><div></div></div>
        <div class="dz-adopt-tokens mt-3">
          ${tokens.length ? `<div class="fs-sm fw-700 mb-2">حقول تُطلب عند الإصدار:</div>
            <div class="dz-menu__chips">${tokens.map((t) => `<span class="dz-chip">{{${esc(t)}}}</span>`).join('')}</div>`
            : '<div class="fs-sm text-muted">لا حقول متغيرة — يُطبع المستند كما هو. أضف حقولاً من «حقل متغير» إن أردت تعبئتها عند الإصدار.</div>'}
        </div>`,
      footerHTML: `
        ${approver && meta.official ? '<button class="btn btn--danger" id="ad-revoke" type="button">إلغاء الاعتماد</button>' : ''}
        ${approver && meta.review?.status === 'pending' && !meta.official ? '<button class="btn btn--ghost" id="ad-reject" type="button">رفض</button>' : ''}
        <span style="flex:1"></span>
        <button class="btn btn--primary" id="ad-go" type="button"><i data-lucide="stamp"></i> ${approver ? 'اعتماد' : 'إرسال للاعتماد'}</button>`,
      onMount(api) {
        const sync = () => {
          const replacing = api.root.querySelector('[name="ad-mode"]:checked').value === 'replace';
          api.$('#ad-replace-wrap').hidden = !replacing;
          const note = replacing ? ORIGINAL_DOES[api.$('#ad-replace').value] : '';
          api.$('#ad-warn').hidden = !note;
          api.$('#ad-warn div').textContent = note || '';
        };
        api.root.querySelectorAll('[name="ad-mode"]').forEach((r) => r.addEventListener('change', sync));
        api.$('#ad-replace').addEventListener('change', sync);
        refreshIcons(api.root);
        sync();
        api.$('#ad-go').addEventListener('click', async (ev) => {
          const btn = ev.currentTarget;
          const title = api.$('#ad-title').value.trim() || meta.title;
          const replaces = api.root.querySelector('[name="ad-mode"]:checked').value === 'replace' ? api.$('#ad-replace').value : null;
          setBusy(btn, true);
          try {
            await save({ manual: false });
            if (!st.exists) throw new Error('احفظ التصميم أولاً.');
            if (approver) {
              await adopt(docId, { title, replaces, icon: REPLACEABLE.find(([k]) => k === replaces)?.[2] || 'file-badge' });
              meta.official = true;
              meta.officialFor = replaces;
              meta.review = { status: 'approved', replaces };
              toastSuccess(replaces ? `اعتُمد بدل «${REPLACEABLE.find(([k]) => k === replaces)[1]}».` : 'اعتُمد مستنداً رسمياً.');
            } else {
              const review = { status: 'pending', replaces, title, by: session.uid, byName: session.displayName, at: ts() };
              await updateDoc(ref('designs', docId), { review });
              meta.review = review;
              toastSuccess('أُرسل التصميم للاعتماد.');
            }
            paintStatus();
            api.close();
          } catch (err) { reportError(err, 'designer adopt'); setBusy(btn, false); }
        });
        api.$('#ad-revoke')?.addEventListener('click', async () => {
          try {
            await unadopt(docId);
            meta.official = false;
            meta.officialFor = null;
            paintStatus();
            toastSuccess('أُلغي الاعتماد.');
            api.close();
          } catch (err) { reportError(err, 'designer revoke'); }
        });
        api.$('#ad-reject')?.addEventListener('click', async () => {
          try {
            const review = { ...meta.review, status: 'rejected', decidedBy: session.uid, decidedAt: ts() };
            await updateDoc(ref('designs', docId), { review });
            meta.review = review;
            paintStatus();
            api.close();
          } catch (err) { reportError(err, 'designer reject'); }
        });
      }
    });
  }

  /* -------------------------------------------------------- keyboard */
  function onKey(k) {
    if (!root.isConnected) return;
    if (document.querySelector('.modal-backdrop')) return;
    const t = k.target;
    const mod = k.ctrlKey || k.metaKey;
    const key = k.key.toLowerCase();
    if (mod && key === 's') { k.preventDefault(); save({ manual: true }); return; }
    if (t.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable="plaintext-only"]')) return;
    if (mod && key === 'z') { k.preventDefault(); if (k.shiftKey) redo(); else undo(); return; }
    if (mod && key === 'y') { k.preventDefault(); redo(); return; }
    if (mod && key === 'd') { k.preventDefault(); duplicateSelected(); return; }
    if (mod && key === 'c') { if (st.sel.length) { st.clip = clone(selected()); } return; }
    if (mod && key === 'x') { if (st.sel.length) { st.clip = clone(selected()); removeSelected(); } return; }
    if (mod && key === 'v') {
      if (!st.clip?.length) return;
      k.preventDefault();
      const groups = new Map();
      const copies = st.clip.map((e) => {
        const c = clone(e);
        c.id = uid8();
        if (c.g) { if (!groups.has(c.g)) groups.set(c.g, uid8()); c.g = groups.get(c.g); }
        c.x += 20; c.y += 20;
        return c;
      });
      st.clip = clone(copies);
      addElements(copies);
      return;
    }
    if (mod && key === 'a') { k.preventDefault(); select(activePage().els.filter((e) => !e.hide && !e.lock).map((e) => e.id)); return; }
    if (mod && key === 'g') { k.preventDefault(); if (k.shiftKey) ungroupSelected(); else groupSelected(); return; }
    if (mod && (key === '=' || key === '+')) { k.preventDefault(); zoomTo(st.z * 1.15); return; }
    if (mod && key === '-') { k.preventDefault(); zoomTo(st.z / 1.15); return; }
    if (mod && key === '0') { k.preventDefault(); fit(); return; }
    if (key === 'delete' || key === 'backspace') { if (st.sel.length) { k.preventDefault(); removeSelected(); } return; }
    if (key === 'escape') { closePop(); clearSel(); setTool('select'); return; }
    if (key.startsWith('arrow') && st.sel.length) {
      k.preventDefault();
      const step = k.shiftKey ? 10 : 1;
      const d = { arrowleft: [-step, 0], arrowright: [step, 0], arrowup: [0, -step], arrowdown: [0, step] }[key];
      selected().filter((e) => !e.lock).forEach((e) => { e.x += d[0]; e.y += d[1]; positionNode(e); });
      paintSelection();
      placeCtx();
      commitSoon();
      return;
    }
    if (key === 'enter' && st.sel.length === 1) {
      const e = selected()[0];
      if (e.type === 'text' && !e.lock) { k.preventDefault(); startEditing(e); }
      return;
    }
    if (!mod && key === 'v') setTool('select');
    if (!mod && key === 't') setTool('text');
    if (!mod && key === 'h') setTool('hand');
    if (key === ']') reorder(mod ? 'front' : 'up');
    if (key === '[') reorder(mod ? 'back' : 'down');
  }
  document.addEventListener('keydown', onKey);

  const onResize = () => { if (!$ctx.hidden) placeCtx(); };
  window.addEventListener('resize', onResize);
  const onUnload = (e) => {
    if (writable && st.version !== st.savedVersion) { e.preventDefault(); e.returnValue = ''; }
  };
  window.addEventListener('beforeunload', onUnload);

  /* ------------------------------------------------------------ go */
  setTool('select');
  paintHistory();
  paintStatus();
  renderPages();
  requestAnimationFrame(() => {
    fit();
    // Fonts arrive after the first paint; text measured before then is short.
    document.fonts?.ready.then(() => { if (root.isConnected) { measureAll(); paintSelection(); } });
  });

  return () => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('pointerdown', onDocDown, true);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('beforeunload', onUnload);
    closePop();
    clearTimeout(saveTimer);
    clearTimeout(commitTimer);
    shell?.classList.remove('is-designer');
    if (st.editing) finishEditing();
    if (writable && st.version !== st.savedVersion && (st.exists || st.version > 0)) save();
  };
}
