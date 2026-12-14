/**
 * المتدربون — the people training at the agency.
 *
 * Each trainee is a record, not an account: who they are, what they train
 * in, which employee supervises them, the period and hours, and what the
 * programme covered. When the training ends the certificate is printed from
 * here, already filled in and signed by the supervisor and the manager.
 *
 * Managers (employees.edit / employees.create) keep the list; a supervisor
 * sees the trainees in their charge.
 */

import { session } from './auth.js';
import { can, JOB_ROLES } from './permissions.js';
import { esc, attr, refreshIcons, emptyState, setBusy, avatarHTML } from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, onSnapshot, snapToArray, addDoc, updateDoc, deleteDoc, ts
} from './utils/api.js';
import { formatDate, toDateInput, toMillis } from './utils/format.js';
import { sanitizeText, sanitizeMultiline } from './utils/sanitize.js';

/** Fields a trainee can be training in; anything else can be typed. */
const FIELDS = [
  'التصميم الجرافيكي', 'المونتاج وصناعة الفيديو', 'التصوير', 'إدارة السوشال ميديا',
  'كتابة المحتوى', 'التسويق الرقمي والإعلانات', 'تطوير المواقع (ورد بريس)', 'البرمجة', 'المبيعات وخدمة العملاء'
];

const DEFAULT_TOPICS = [
  'التخطيط للحملات الإعلانية',
  'التصميم الجرافيكي وإنتاج المحتوى البصري',
  'التواصل مع العملاء وإدارة علاقاتهم',
  'تطوير المهارات المهنية والعمل ضمن فريق'
];

const STATUS = {
  active:    { ar: 'يتدرّب الآن', tone: 'info' },
  completed: { ar: 'أنهى التدريب', tone: 'success' },
  stopped:   { ar: 'توقّف', tone: 'neutral' }
};

export const canManageTrainees = (claims = session.claims) =>
  can(claims, 'employees.edit') || can(claims, 'employees.create');

/** The query a person may run: every trainee for a manager, else their own. */
export function traineesQuery(uid = session.uid) {
  return canManageTrainees()
    ? query(col('trainees'), orderBy('createdAt', 'desc'), limit(300))
    : query(col('trainees'), where('supervisorId', '==', uid), limit(100));
}

/**
 * Paint the trainees view into `host`.
 * @param {HTMLElement} host
 * @param {{directory:object[]}} o
 * @returns {() => void} unsubscribe
 */
export function renderTrainees(host, { directory = [] } = {}) {
  const manage = canManageTrainees();
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  const state = { status: 'all', search: '' };
  let rows = [];

  host.innerHTML = `
    <div class="filter-bar">
      <span class="filter-bar__label"><i data-lucide="graduation-cap"></i> المتدربون</span>
      <input class="input" id="tr-search" type="search" placeholder="ابحث عن متدرّب…">
      <select class="select" id="tr-status">
        <option value="all">كل الحالات</option>
        ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}">${esc(v.ar)}</option>`).join('')}
      </select>
      ${manage ? '<button class="btn btn--primary btn--sm" id="tr-add"><i data-lucide="user-plus"></i> متدرّب جديد</button>' : ''}
    </div>
    <div id="tr-list">${'<div class="skeleton skeleton--card"></div>'.repeat(3)}</div>`;
  refreshIcons(host);

  const $ = (sel) => host.querySelector(sel);

  function paint() {
    const q = state.search.trim().toLowerCase();
    const list = rows.filter((t) =>
      (state.status === 'all' || (t.status || 'active') === state.status)
      && (!q || `${t.name} ${t.field} ${t.supervisorName}`.toLowerCase().includes(q)));

    if (!list.length) {
      $('#tr-list').innerHTML = emptyState({
        icon: 'graduation-cap',
        title: rows.length ? 'لا نتائج مطابقة' : (manage ? 'لا متدربين بعد' : 'لا متدربين تحت إشرافك'),
        text: !rows.length && manage ? 'أضف متدرّباً وحدّد المسؤول عنه ومجال تدريبه.' : ''
      });
      refreshIcons($('#tr-list'));
      return;
    }

    $('#tr-list').innerHTML = `<div class="grid grid-auto">${list.map((t) => {
      const status = STATUS[t.status] || STATUS.active;
      const sup = people[t.supervisorId];
      const total = t.from && t.to ? Math.max(1, Math.round((toMillis(t.to) - toMillis(t.from)) / 86_400_000) + 1) : 0;
      const gone = t.from ? Math.round((Date.now() - toMillis(t.from)) / 86_400_000) + 1 : 0;
      const pct = total ? Math.max(0, Math.min(100, Math.round((gone / total) * 100))) : 0;
      return `
        <article class="card trainee" data-id="${attr(t.id)}">
          <div class="flex gap-3 items-start">
            ${avatarHTML({ id: t.id, displayName: t.name }, 'lg')}
            <div class="flex-1" style="min-width:0">
              <div class="fw-700 truncate">${esc(t.name)}</div>
              <div class="fs-xs text-muted" style="display:flex;align-items:center;gap:4px;min-width:0">
                <i data-lucide="book-open" class="icon-sm"></i><span class="truncate">${esc(t.field || '—')}</span></div>
              <div class="tag-list mt-2">
                <span class="badge badge--${attr(status.tone)}">${esc(status.ar)}</span>
                ${t.hours ? `<span class="badge"><span class="num">${esc(String(t.hours))}</span> ساعة</span>` : ''}
              </div>
            </div>
          </div>

          <div class="list-divider"></div>

          <div class="trainee__kv">
            <span class="text-muted">المسؤول عنه</span>
            <span class="trainee__sup">${sup ? avatarHTML(sup, 'xs') : ''}<b class="truncate">${esc(t.supervisorName || sup?.displayName || '—')}</b>
              ${sup?.roles?.[0] ? `<span class="fs-2xs text-muted">· ${esc(JOB_ROLES[sup.roles[0]]?.ar || '')}</span>` : ''}</span>
            <span class="text-muted">الفترة</span>
            <span class="num">${t.from ? esc(formatDate(t.from, { short: true })) : '—'} ← ${t.to ? esc(formatDate(t.to, { short: true })) : '—'}</span>
          </div>
          ${total && (t.status || 'active') === 'active' ? `
            <div class="progress mt-2"><div class="progress__bar" style="width:${pct}%"></div></div>
            <div class="fs-2xs text-muted mt-1"><span class="num">${pct}%</span> من فترة التدريب</div>` : ''}

          <div class="flex gap-2 mt-3" style="flex-wrap:wrap">
            <button class="btn btn--secondary btn--sm flex-1" data-cert="${attr(t.id)}">
              <i data-lucide="award"></i> شهادة التدريب</button>
            ${manage ? `
              <button class="btn btn--ghost btn--sm" data-edit="${attr(t.id)}" aria-label="تعديل"><i data-lucide="pencil"></i></button>
              <button class="btn btn--ghost btn--sm" data-del="${attr(t.id)}" aria-label="حذف"><i data-lucide="trash-2"></i></button>` : ''}
          </div>
        </article>`;
    }).join('')}</div>`;
    refreshIcons($('#tr-list'));
  }

  $('#tr-search').addEventListener('input', (e) => { state.search = e.target.value; paint(); });
  $('#tr-status').addEventListener('change', (e) => { state.status = e.target.value; paint(); });
  $('#tr-add')?.addEventListener('click', () => openTraineeModal(null, directory));
  $('#tr-list').addEventListener('click', (e) => {
    const find = (id) => rows.find((t) => t.id === id);
    const cert = e.target.closest('[data-cert]');
    if (cert) { const t = find(cert.dataset.cert); if (t) printCertificate(t, cert); return; }
    const edit = e.target.closest('[data-edit]');
    if (edit) { const t = find(edit.dataset.edit); if (t) openTraineeModal(t, directory); return; }
    const del = e.target.closest('[data-del]');
    if (del) { const t = find(del.dataset.del); if (t) removeTrainee(t); }
  });

  const unsub = onSnapshot(traineesQuery(), (snap) => {
    rows = snapToArray(snap).sort((a, b) =>
      (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)
      || (toMillis(b.createdAt) || 0) - (toMillis(a.createdAt) || 0));
    paint();
  }, (err) => {
    $('#tr-list').innerHTML = emptyState({ icon: 'alert-triangle', title: 'تعذّر تحميل المتدربين', text: err.message });
    refreshIcons($('#tr-list'));
  });

  return unsub;
}

/** Add or edit a trainee. */
function openTraineeModal(trainee, directory) {
  const staff = directory.filter((u) => u.status !== 'disabled');
  const t = trainee || {};
  const topics = Array.isArray(t.topics) && t.topics.length ? t.topics : DEFAULT_TOPICS;

  openModal({
    title: trainee ? 'تعديل بيانات المتدرّب' : 'متدرّب جديد',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="tr-name">اسم المتدرّب <span class="req">*</span></label>
          <input class="input" id="tr-name" maxlength="120" value="${attr(t.name || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="tr-phone">رقم الهاتف</label>
          <input class="input ltr" id="tr-phone" maxlength="30" inputmode="tel" value="${attr(t.phone || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="tr-field">يتدرّب على <span class="req">*</span></label>
          <input class="input" id="tr-field" maxlength="120" list="tr-fields" value="${attr(t.field || '')}"
                 placeholder="مثال: التصميم الجرافيكي">
          <datalist id="tr-fields">${FIELDS.map((f) => `<option value="${attr(f)}">`).join('')}</datalist>
        </div>
        <div class="field">
          <label class="field__label" for="tr-sup">المسؤول عنه <span class="req">*</span></label>
          <select class="select" id="tr-sup">
            <option value="">— اختر الموظف المشرف —</option>
            ${staff.map((u) => `<option value="${attr(u.id)}" ${t.supervisorId === u.id ? 'selected' : ''}>
              ${esc(u.displayName)}${u.roles?.[0] ? ` — ${esc(JOB_ROLES[u.roles[0]]?.ar || '')}` : ''}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="tr-from">من تاريخ</label>
          <input class="input" id="tr-from" type="date" value="${attr(t.from ? toDateInput(t.from) : toDateInput(new Date()))}">
        </div>
        <div class="field">
          <label class="field__label" for="tr-to">إلى تاريخ</label>
          <input class="input" id="tr-to" type="date" value="${attr(t.to ? toDateInput(t.to) : '')}">
        </div>
        <div class="field">
          <label class="field__label" for="tr-hours">عدد الساعات التدريبية</label>
          <input class="input ltr" id="tr-hours" type="number" min="0" max="5000" step="1" value="${attr(t.hours ?? '')}">
        </div>
        <div class="field">
          <label class="field__label" for="tr-status-f">الحالة</label>
          <select class="select" id="tr-status-f">
            ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${(t.status || 'active') === k ? 'selected' : ''}>${esc(v.ar)}</option>`).join('')}
          </select>
        </div>
        <div class="field field--full">
          <label class="field__label" for="tr-topics">محاور التدريب <span class="text-muted fs-xs">(سطر لكل محور — تُطبع في الشهادة)</span></label>
          <textarea class="textarea" id="tr-topics" rows="4">${esc(topics.join('\n'))}</textarea>
        </div>
        <div class="field field--full">
          <label class="field__label" for="tr-notes">ملاحظات</label>
          <textarea class="textarea" id="tr-notes" rows="2" maxlength="2000">${esc(t.notes || '')}</textarea>
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="tr-save"><i data-lucide="check"></i> حفظ</button>`,
    onMount: (api) => {
      api.$('#tr-save').addEventListener('click', async () => {
        const name = sanitizeText(api.$('#tr-name').value, 120);
        const field = sanitizeText(api.$('#tr-field').value, 120);
        const supervisorId = api.$('#tr-sup').value;
        const from = api.$('#tr-from').value;
        const to = api.$('#tr-to').value;
        if (!name) return toastError('اكتب اسم المتدرّب.');
        if (!field) return toastError('حدّد ما يتدرّب عليه.');
        if (!supervisorId) return toastError('اختر الموظف المسؤول عنه.');
        if (from && to && new Date(to) < new Date(from)) return toastError('تاريخ النهاية قبل البداية.');

        const supervisor = staff.find((u) => u.id === supervisorId);
        const data = {
          name,
          field,
          phone: sanitizeText(api.$('#tr-phone').value, 30),
          supervisorId,
          supervisorName: sanitizeText(supervisor?.displayName || '', 120),
          from: from ? new Date(`${from}T12:00:00`) : null,
          to: to ? new Date(`${to}T12:00:00`) : null,
          hours: Math.max(0, Math.min(5000, Math.floor(Number(api.$('#tr-hours').value) || 0))),
          status: api.$('#tr-status-f').value in STATUS ? api.$('#tr-status-f').value : 'active',
          topics: sanitizeMultiline(api.$('#tr-topics').value, 3000)
            .split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 20),
          notes: sanitizeMultiline(api.$('#tr-notes').value, 2000),
          updatedAt: ts(),
          updatedBy: session.uid
        };

        const button = api.$('#tr-save');
        setBusy(button, true);
        try {
          if (trainee) await updateDoc(ref('trainees', trainee.id), data);
          else await addDoc(col('trainees'), { ...data, createdAt: ts(), createdBy: session.uid });
          toastSuccess(trainee ? 'تم حفظ التعديلات.' : 'تمت إضافة المتدرّب.');
          api.close();
        } catch (err) {
          reportError(err, 'trainee-save');
          setBusy(button, false);
        }
      });
    }
  });
}

async function removeTrainee(t) {
  const ok = await confirmDialog({
    title: 'حذف المتدرّب',
    message: `سيُحذف سجل «${esc(t.name)}» نهائياً. شهادة سبق طباعتها لا تتأثر.`,
    confirmText: 'حذف',
    danger: true
  });
  if (!ok) return;
  try {
    await deleteDoc(ref('trainees', t.id));
    toastSuccess('تم حذف المتدرّب.');
  } catch (err) { reportError(err, 'trainee-delete'); }
}

/** The training certificate, filled from the record and signed by the supervisor. */
async function printCertificate(t, button) {
  setBusy(button, true);
  try {
    const { buildTrainingCertificateSheet, downloadPdf, primeCompanyProfile } = await import('./utils/pdf.js');
    await primeCompanyProfile();
    const name = String(t.name || 'trainee').replace(/[\\/:*?"<>|]+/g, '-');
    await downloadPdf(buildTrainingCertificateSheet({
      traineeName: t.name,
      field: t.field,
      from: t.from || '',
      to: t.to || '',
      hours: t.hours ? String(t.hours) : '',
      topics: Array.isArray(t.topics) && t.topics.length ? t.topics : DEFAULT_TOPICS,
      supervisorName: t.supervisorName || '',
      date: new Date()
    }), `luma-certificate-${name}`);
  } catch (err) {
    reportError(err, 'trainee-certificate');
  } finally {
    setBusy(button, false);
  }
}
