/**
 * Sales — the lead pipeline (CRM).
 *
 * A lead is added as a customer card, qualified into the pipeline, and walked
 * through development, proposal and closing until the deal is won or lost.
 *
 *   جديد ─(التأهيل)→ قيد الانتظار → التطوير → تقديم العرض → تسكير البيعة → تم البيع / خسارة
 *
 * The Firestore document id is the lead's one key for its whole life. Every
 * history entry hangs off it (leads/{id}/activity), and a won lead converted
 * into a client is linked by it both ways: `leadId` on the client, `clientId`
 * on the lead. Security Rules refuse a link that only points one way.
 *
 * Routes: /sales (pipeline board + closed deals) and /sales/:id (one lead).
 * Access: `sales.view` works one's own leads; `sales.manage` sees and steers
 * every lead. The rules in firestore.rules (/leads) enforce the same split —
 * the checks here only decide what to draw.
 */

import { session } from './auth.js';
import { can, canAny } from './permissions.js';
import {
  $, $$, esc, attr, refreshIcons, render as mount, emptyState, debounce, setBusy, avatarHTML, on
} from './utils/dom.js';
import { toastSuccess, toastError, toastInfo, reportError } from './utils/toast.js';
import { openModal, confirmDialog } from './utils/modal.js';
import {
  col, ref, query, where, orderBy, limit, onSnapshot, getMany, getOne, getDirectory, ts, batch, newRef
} from './utils/api.js';
import {
  formatDate, formatDateTime, timeAgo, toMillis, formatMinor, toMinor, dayKey, startOfMonth
} from './utils/format.js';
import { sanitizeText, sanitizeMultiline, isValidEmail, isValidPhone } from './utils/sanitize.js';
import { SERVICES } from './clients.js';

/* ========================================================================== */
/* Model                                                                      */
/* ========================================================================== */

/**
 * The pipeline, in order. The English names are the ones on the paper the
 * flow was drawn on, kept under the Arabic so the two can be matched up.
 */
export const STAGES = {
  new:         { ar: 'جديد',          en: 'Add leads',   color: 'var(--gray)',    hint: 'أُضيف ولم يُؤهَّل بعد' },
  pending:     { ar: 'قيد الانتظار',  en: 'Pending',     color: 'var(--warning)', hint: 'مؤهَّل وينتظر الخطوة التالية' },
  development: { ar: 'التطوير',       en: 'Development', color: 'var(--info)',    hint: 'فهم الاحتياج وبناء الحل' },
  proposal:    { ar: 'تقديم العرض',   en: 'Proposal',    color: 'var(--purple)',  hint: 'أُرسل عرض السعر وننتظر الرد' },
  closing:     { ar: 'تسكير البيعة',  en: 'Closing',     color: 'var(--yellow)',  hint: 'التفاوض الأخير والتوقيع' }
};
export const STAGE_ORDER = Object.keys(STAGES);

export const SOURCES = {
  referral: 'توصية من عميل',
  social:   'سوشال ميديا',
  ads:      'حملة إعلانية',
  website:  'الموقع الإلكتروني',
  whatsapp: 'واتساب',
  call:     'اتصال وارد',
  visit:    'زيارة أو لقاء مباشر',
  event:    'معرض أو فعالية',
  outreach: 'تواصل من طرفنا',
  other:    'أخرى'
};

/** Lost always says why — the reasons are what the pipeline learns from. */
export const LOST_REASONS = {
  price:       'السعر مرتفع',
  competitor:  'اختار جهة منافسة',
  budget:      'لا توجد ميزانية',
  no_response: 'توقف عن الرد',
  timing:      'التوقيت غير مناسب',
  fit:         'الخدمة لا تناسب احتياجه',
  other:       'سبب آخر'
};

const CHANNELS = {
  call:     { ar: 'مكالمة', icon: 'phone' },
  whatsapp: { ar: 'واتساب', icon: 'message-circle' },
  meeting:  { ar: 'اجتماع', icon: 'users' },
  email:    { ar: 'بريد',   icon: 'mail' },
  note:     { ar: 'ملاحظة', icon: 'sticky-note' }
};

/** Field labels, for the "edited: phone, value" line in the history. */
const FIELD_LABELS = {
  name: 'الاسم', company: 'الشركة', phone: 'الهاتف', email: 'البريد',
  commercialReg: 'السجل التجاري', source: 'المصدر', valueMinor: 'القيمة',
  nextFollowUp: 'موعد المتابعة', services: 'الخدمات', notes: 'الملاحظات'
};

const VIEW_KEY = 'luma.salesView';

const canManage = () => can(session.claims, 'sales.manage');
const canConvert = () => can(session.claims, 'clients.create');

/** What the board is called after: the company if there is one, else the person. */
export const leadTitle = (lead) => lead.company || lead.name || '—';

const nextStage = (stage) => STAGE_ORDER[STAGE_ORDER.indexOf(stage) + 1] || null;

/** Server timestamps still in flight read as "now" instead of null. */
const docData = (snap) => ({ id: snap.id, ...snap.data({ serverTimestamps: 'estimate' }) });

/** Whole days the lead has sat in its current stage. */
function daysInStage(lead) {
  const ms = toMillis(lead.stageChangedAt || lead.createdAt);
  return ms ? Math.max(0, Math.floor((Date.now() - ms) / 86_400_000)) : 0;
}

/** 'overdue' | 'today' | 'later' | 'none' — or null once the deal is closed. */
function followUpState(lead) {
  if (lead.status !== 'open') return null;
  if (!lead.nextFollowUp) return 'none';
  const today = dayKey();
  if (lead.nextFollowUp < today) return 'overdue';
  if (lead.nextFollowUp === today) return 'today';
  return 'later';
}

/**
 * Who could own a lead: anyone holding a sales permission (admins hold all).
 * A lead handed to someone without one would vanish from everyone but the
 * managers, so the picker leaves them out. Falls back to everyone if the
 * directory carries no permission data at all.
 */
function salesPeople(directory) {
  const active = directory.filter((u) => u.status !== 'disabled');
  const sellers = active.filter((u) => u.accountRole === 'admin' ||
    (u.perms || []).includes('slv') || (u.perms || []).includes('slm'));
  return sellers.length ? sellers : active;
}

function openLeadsQuery() {
  const scope = canManage() ? [] : [where('ownerId', '==', session.uid)];
  return query(col('leads'), ...scope, where('status', '==', 'open'), limit(500));
}

function closedLeadsQuery() {
  const scope = canManage() ? [] : [where('ownerId', '==', session.uid)];
  return query(col('leads'), ...scope, where('status', 'in', ['won', 'lost']),
    orderBy('closedAt', 'desc'), limit(300));
}

/** Overdue first, then by follow-up date, then the longest-waiting. */
function sortLeads(rows) {
  return [...rows].sort((a, b) => {
    const fa = a.nextFollowUp || '9999-99-99';
    const fb = b.nextFollowUp || '9999-99-99';
    if (fa !== fb) return fa < fb ? -1 : 1;
    return (toMillis(a.stageChangedAt) || 0) - (toMillis(b.stageChangedAt) || 0);
  });
}

function sumValue(rows) {
  return rows.reduce((total, lead) => total + (Number(lead.valueMinor) || 0), 0);
}

function statusBadge(lead) {
  if (lead.status === 'won') return '<span class="badge badge--success">تم البيع</span>';
  if (lead.status === 'lost') return '<span class="badge badge--danger">خسارة</span>';
  const stage = STAGES[lead.stage] || STAGES.new;
  return `<span class="badge"><span class="stage-dot" style="background:${stage.color}"></span>
    ${esc(stage.ar)}</span>`;
}

function followUpChip(lead) {
  const state = followUpState(lead);
  if (!state) return '';
  if (state === 'none') {
    return `<span class="task-chip task-chip--warn" title="لا يوجد موعد متابعة قادم">
      <i data-lucide="calendar-x" class="icon-sm"></i> بلا متابعة</span>`;
  }
  const label = state === 'today' ? 'اليوم' : formatDate(lead.nextFollowUp, { short: true });
  return `<span class="task-chip${state === 'overdue' ? ' task-chip--danger' : state === 'today' ? ' task-chip--warn' : ''}"
    title="${state === 'overdue' ? 'موعد المتابعة فات' : 'موعد المتابعة القادم'}">
    <i data-lucide="calendar-clock" class="icon-sm"></i> ${esc(label)}</span>`;
}

/* ========================================================================== */
/* Writes                                                                     */
/* ========================================================================== */

/** One history entry, written in the same batch as the change it records. */
function logEntry(writes, leadId, entry) {
  writes.set(newRef('leads', leadId, 'activity'), { ...entry, actorId: session.uid, at: ts() });
}

/**
 * Move a lead to another stage. Who moved it and when are stamped on the lead
 * itself (the rules insist they are the caller and the server's clock) and
 * appended to its history in the same batch.
 */
export async function moveStage(lead, to) {
  if (!STAGES[to] || lead.stage === to || lead.status !== 'open') return false;
  const writes = batch();
  writes.update(ref('leads', lead.id), {
    stage: to, stageChangedAt: ts(), stageChangedBy: session.uid, updatedAt: ts()
  });
  logEntry(writes, lead.id, { type: 'stage', from: lead.stage, to });
  await writes.commit();

  toastSuccess(lead.stage === 'new' && to === 'pending'
    ? `تم تأهيل «${leadTitle(lead)}» ونقله إلى «${STAGES.pending.ar}».`
    : `تم نقل «${leadTitle(lead)}» إلى «${STAGES[to].ar}».`);
  return true;
}

async function closeWon(lead) {
  if (lead.stage !== 'closing') {
    toastError(`تُغلق البيعة من مرحلة «${STAGES.closing.ar}». انقل العميل المحتمل إليها أولاً.`);
    return;
  }
  const ok = await confirmDialog({
    title: 'تسكير البيعة',
    message: `تأكيد إغلاق صفقة <strong>${esc(leadTitle(lead))}</strong> كصفقة رابحة؟`,
    confirmText: 'تم البيع',
    icon: 'trophy'
  });
  if (!ok) return;

  try {
    const writes = batch();
    writes.update(ref('leads', lead.id), {
      status: 'won', closedAt: ts(), closedBy: session.uid, updatedAt: ts()
    });
    logEntry(writes, lead.id, { type: 'won' });
    await writes.commit();
    toastSuccess(`مبروك! تم تسكير بيعة «${leadTitle(lead)}».`);
  } catch (err) {
    reportError(err, 'lead-won');
    return;
  }

  if (canConvert()) {
    const convert = await confirmDialog({
      title: 'تحويل إلى عميل',
      message: 'هل تريد إنشاء ملف عميل له الآن؟ سيبقى مربوطاً بهذا العميل المحتمل بنفس المعرّف.',
      confirmText: 'تحويل إلى عميل',
      cancelText: 'لاحقاً',
      icon: 'user-check'
    });
    if (convert) openConvertModal({ ...lead, status: 'won' });
  }
}

function openLostModal(lead) {
  openModal({
    title: 'تسجيل خسارة الصفقة',
    subtitle: esc(leadTitle(lead)),
    size: 'sm',
    bodyHTML: `
      <div class="field">
        <label class="field__label" for="lost-reason">سبب الخسارة <span class="req">*</span></label>
        <select class="select" id="lost-reason">
          <option value="">— اختر السبب —</option>
          ${Object.entries(LOST_REASONS).map(([k, v]) =>
            `<option value="${attr(k)}">${esc(v)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label" for="lost-note">تفاصيل</label>
        <textarea class="textarea" id="lost-note" maxlength="1000"
          placeholder="ما الذي حصل؟ تفيد هذه الملاحظة في الصفقات القادمة."></textarea>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--danger" id="lost-save"><i data-lucide="circle-x"></i> تسجيل الخسارة</button>`,
    onMount: (api) => {
      api.$('#lost-save').addEventListener('click', async () => {
        const reason = api.$('#lost-reason').value;
        if (!reason) return toastError('اختر سبب الخسارة.');
        const note = sanitizeMultiline(api.$('#lost-note').value, 1000);
        const button = api.$('#lost-save');
        setBusy(button, true);
        try {
          const writes = batch();
          writes.update(ref('leads', lead.id), {
            status: 'lost', lostReason: reason, lostNote: note, lostStage: lead.stage,
            closedAt: ts(), closedBy: session.uid, updatedAt: ts()
          });
          logEntry(writes, lead.id, { type: 'lost', reason, text: note });
          await writes.commit();
          toastSuccess('تم تسجيل الصفقة كخاسرة.');
          api.close();
        } catch (err) {
          reportError(err, 'lead-lost');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}

async function reopenLead(lead) {
  const ok = await confirmDialog({
    title: 'إعادة فتح الصفقة',
    message: `ستعود <strong>${esc(leadTitle(lead))}</strong> إلى مرحلة «${esc(STAGES[lead.stage]?.ar || '')}» في مسار البيع.`,
    confirmText: 'إعادة فتح',
    icon: 'rotate-ccw'
  });
  if (!ok) return;
  try {
    const writes = batch();
    writes.update(ref('leads', lead.id), {
      status: 'open', closedAt: null, closedBy: null, lostReason: null, lostNote: '', updatedAt: ts()
    });
    logEntry(writes, lead.id, { type: 'reopened', from: lead.status });
    await writes.commit();
    toastSuccess('أُعيد فتح الصفقة.');
  } catch (err) {
    reportError(err, 'lead-reopen');
  }
}

async function deleteLead(lead) {
  const ok = await confirmDialog({
    title: 'حذف العميل المحتمل',
    message: `سيُحذف <strong>${esc(leadTitle(lead))}</strong> وسجلّه بالكامل نهائياً. للصفقات التي لم تنجح
      استخدم «خسارة الصفقة» بدلاً من الحذف حتى يبقى سببها محفوظاً.`,
    confirmText: 'حذف نهائياً',
    danger: true
  });
  if (!ok) return false;
  try {
    // The history goes with the lead rather than being left orphaned.
    const history = await getMany(query(col('leads', lead.id, 'activity'), limit(450)));
    const writes = batch();
    history.forEach((entry) => writes.delete(ref('leads', lead.id, 'activity', entry.id)));
    writes.delete(ref('leads', lead.id));
    await writes.commit();
    toastSuccess('تم حذف العميل المحتمل.');
    return true;
  } catch (err) {
    reportError(err, 'lead-delete');
    return false;
  }
}

/* ========================================================================== */
/* Create / edit                                                              */
/* ========================================================================== */

export async function openLeadModal(lead = null, { stage = 'new' } = {}) {
  if (!canAny(session.claims, ['sales.view', 'sales.manage'])) {
    toastError('لا تملك صلاحية تنفيذ هذا الإجراء.');
    return;
  }

  const isEdit = !!lead;
  const manager = canManage();
  const directory = await getDirectory().catch(() => []);
  const owners = salesPeople(directory);
  const ownerId = lead?.ownerId || session.uid;
  if (!owners.some((u) => u.id === ownerId)) {
    const current = directory.find((u) => u.id === ownerId);
    if (current) owners.unshift(current);
  }
  const selectedServices = new Set(lead?.services || []);
  const value = lead?.valueMinor ? (lead.valueMinor / 100).toString() : '';

  openModal({
    title: isEdit ? `تعديل ${esc(leadTitle(lead))}` : 'عميل محتمل جديد',
    subtitle: isEdit ? '' : 'بطاقة العميل: من هو، كيف وصلنا، وما الخطوة القادمة.',
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field">
          <label class="field__label" for="l-name">اسم الشخص <span class="req">*</span></label>
          <input class="input" id="l-name" maxlength="120" required value="${attr(lead?.name || '')}"
                 placeholder="مسؤول التواصل">
        </div>
        <div class="field">
          <label class="field__label" for="l-company">الشركة / النشاط التجاري</label>
          <input class="input" id="l-company" maxlength="140" value="${attr(lead?.company || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="l-phone">الهاتف</label>
          <input class="input ltr" id="l-phone" type="tel" maxlength="32" value="${attr(lead?.phone || '')}"
                 placeholder="+9627…">
        </div>
        <div class="field">
          <label class="field__label" for="l-email">البريد الإلكتروني</label>
          <input class="input ltr" id="l-email" type="email" maxlength="160" value="${attr(lead?.email || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="l-reg">رقم السجل التجاري</label>
          <input class="input ltr" id="l-reg" maxlength="40" value="${attr(lead?.commercialReg || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="l-source">المصدر</label>
          <select class="select" id="l-source">
            ${Object.entries(SOURCES).map(([k, v]) => `<option value="${attr(k)}" ${
              (lead?.source || 'referral') === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="l-value">القيمة التقديرية (د.أ)</label>
          <input class="input ltr" id="l-value" type="number" min="0" step="0.01" inputmode="decimal"
                 value="${attr(value)}" placeholder="0.00">
        </div>
        <div class="field">
          <label class="field__label" for="l-owner">المسؤول عن المتابعة</label>
          <select class="select" id="l-owner" ${manager ? '' : 'disabled'}>
            ${owners.map((u) => `<option value="${attr(u.id)}" ${u.id === ownerId ? 'selected' : ''}>${
              esc(u.displayName)}</option>`).join('')}
          </select>
          ${manager ? '' : '<div class="field__hint">إسناد العملاء المحتملين لزملاء آخرين متاح لمدير المبيعات.</div>'}
        </div>
        ${isEdit ? '' : `
        <div class="field">
          <label class="field__label" for="l-stage">المرحلة</label>
          <select class="select" id="l-stage">
            ${STAGE_ORDER.map((s) => `<option value="${attr(s)}" ${s === stage ? 'selected' : ''}>${
              esc(STAGES[s].ar)}</option>`).join('')}
          </select>
        </div>`}
        <div class="field">
          <label class="field__label" for="l-follow">موعد المتابعة القادمة</label>
          <input class="input" id="l-follow" type="date" value="${attr(lead?.nextFollowUp || '')}">
        </div>

        <div class="field field--full">
          <label class="field__label">الخدمات التي يهتم بها</label>
          <div class="chip-select" id="l-services">
            ${Object.entries(SERVICES).map(([k, v]) => `
              <button type="button" class="chip-toggle${selectedServices.has(k) ? ' is-on' : ''}"
                      data-service="${attr(k)}">${esc(v)}</button>`).join('')}
          </div>
        </div>

        <div class="field field--full">
          <label class="field__label" for="l-notes">ملاحظات</label>
          <textarea class="textarea" id="l-notes" maxlength="3000">${esc(lead?.notes || '')}</textarea>
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="l-save">
        <i data-lucide="check"></i> ${isEdit ? 'حفظ التعديلات' : 'إضافة العميل المحتمل'}
      </button>`,
    onMount: (api) => {
      $$('[data-service]', api.root).forEach((chip) => chip.addEventListener('click', () => {
        const key = chip.dataset.service;
        if (selectedServices.has(key)) { selectedServices.delete(key); chip.classList.remove('is-on'); }
        else { selectedServices.add(key); chip.classList.add('is-on'); }
      }));

      api.$('#l-save').addEventListener('click', async () => {
        const name = sanitizeText(api.$('#l-name').value, 120);
        if (!name) return toastError('اسم الشخص مطلوب.');

        const phone = api.$('#l-phone').value.trim();
        const email = api.$('#l-email').value.trim();
        if (!phone && !email) return toastError('أدخل رقم هاتف أو بريداً إلكترونياً للتواصل.');
        if (phone && !isValidPhone(phone)) return toastError('رقم الهاتف غير صالح.');
        if (email && !isValidEmail(email)) return toastError('البريد الإلكتروني غير صالح.');

        const rawValue = api.$('#l-value').value.trim();
        const amount = rawValue === '' ? 0 : Number(rawValue);
        if (!Number.isFinite(amount) || amount < 0) return toastError('القيمة التقديرية غير صالحة.');

        const company = sanitizeText(api.$('#l-company').value, 140);
        const payload = {
          name,
          nameLower: name.toLowerCase(),
          company,
          companyLower: company.toLowerCase(),
          phone,
          email,
          commercialReg: sanitizeText(api.$('#l-reg').value, 40),
          source: api.$('#l-source').value,
          valueMinor: toMinor(amount),
          ownerId: manager ? api.$('#l-owner').value : (lead?.ownerId || session.uid),
          nextFollowUp: api.$('#l-follow').value || null,
          services: [...selectedServices],
          notes: sanitizeMultiline(api.$('#l-notes').value, 3000),
          updatedAt: ts()
        };

        const button = api.$('#l-save');
        setBusy(button, true);
        try {
          const writes = batch();
          let leadId = lead?.id;

          if (isEdit) {
            writes.update(ref('leads', leadId), payload);
            if (payload.ownerId !== lead.ownerId) {
              logEntry(writes, leadId, { type: 'owner', from: lead.ownerId, to: payload.ownerId });
            }
            // An empty value and a field the doc never had are the same thing.
            const norm = (v) => (v == null || v === '' || (Array.isArray(v) && !v.length) ? null : v);
            const changed = Object.keys(FIELD_LABELS).filter((key) =>
              JSON.stringify(norm(payload[key])) !== JSON.stringify(norm(lead[key])));
            if (changed.length) logEntry(writes, leadId, { type: 'edited', fields: changed });
          } else {
            const created = newRef('leads');
            leadId = created.id;
            const initial = api.$('#l-stage').value;
            writes.set(created, {
              ...payload,
              stage: initial,
              status: 'open',
              clientId: null,
              createdBy: session.uid,
              createdAt: ts(),
              stageChangedAt: ts(),
              stageChangedBy: session.uid
            });
            logEntry(writes, leadId, { type: 'created', to: initial });
          }

          await writes.commit();
          toastSuccess(isEdit ? 'تم حفظ بيانات العميل المحتمل.' : 'تمت إضافة العميل المحتمل.');
          api.close();
          if (!isEdit && !location.hash.startsWith('#/sales')) location.hash = `#/sales/${leadId}`;
        } catch (err) {
          reportError(err, 'save-lead');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}

/* ========================================================================== */
/* Won lead → client                                                          */
/* ========================================================================== */

/**
 * Create the client a won deal turns into. The client and the lead are written
 * in one batch, each pointing at the other, and the rules accept either write
 * only when the other one agrees — so the link can never be half-made.
 */
/**
 * @param {object} [options]
 * @param {Function} [options.onDone]  called with the new client's id instead
 *   of opening the client's file, for a flow that carries on from here
 */
export async function openConvertModal(lead, { onDone = null } = {}) {
  if (!canConvert()) return toastError('تحويل العميل المحتمل إلى عميل يحتاج صلاحية «إضافة عملاء».');
  if (lead.status !== 'won') return toastError('يُحوَّل العميل المحتمل إلى عميل بعد تسكير البيعة.');
  if (lead.clientId) return toastError('هذا العميل المحتمل مُحوَّل إلى عميل مسبقاً.');

  const directory = (await getDirectory().catch(() => [])).filter((u) => u.status !== 'disabled');
  const selectedServices = new Set(lead.services || []);

  openModal({
    title: 'تحويل إلى عميل',
    subtitle: `ينشئ ملف عميل مربوطاً بالمعرّف <span class="ltr">${esc(lead.id)}</span>`,
    size: 'lg',
    bodyHTML: `
      <div class="form-grid">
        <div class="field field--full">
          <label class="field__label" for="cv-name">اسم العميل / الشركة <span class="req">*</span></label>
          <input class="input" id="cv-name" maxlength="140" value="${attr(lead.company || lead.name)}">
        </div>
        <div class="field">
          <label class="field__label" for="cv-contact">مسؤول التواصل</label>
          <input class="input" id="cv-contact" maxlength="120" value="${attr(lead.name || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="cv-manager">مدير الحساب</label>
          <select class="select" id="cv-manager">
            <option value="">— غير محدد —</option>
            ${directory.map((u) => `<option value="${attr(u.id)}">${esc(u.displayName)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label class="field__label" for="cv-phone">الهاتف</label>
          <input class="input ltr" id="cv-phone" type="tel" value="${attr(lead.phone || '')}">
        </div>
        <div class="field">
          <label class="field__label" for="cv-email">البريد الإلكتروني</label>
          <input class="input ltr" id="cv-email" type="email" value="${attr(lead.email || '')}">
        </div>
        <div class="field field--full">
          <label class="field__label">الخدمات المتفق عليها</label>
          <div class="chip-select" id="cv-services">
            ${Object.entries(SERVICES).map(([k, v]) => `
              <button type="button" class="chip-toggle${selectedServices.has(k) ? ' is-on' : ''}"
                      data-service="${attr(k)}">${esc(v)}</button>`).join('')}
          </div>
        </div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--primary" id="cv-save"><i data-lucide="user-check"></i> إنشاء ملف العميل</button>`,
    onMount: (api) => {
      $$('[data-service]', api.root).forEach((chip) => chip.addEventListener('click', () => {
        const key = chip.dataset.service;
        if (selectedServices.has(key)) { selectedServices.delete(key); chip.classList.remove('is-on'); }
        else { selectedServices.add(key); chip.classList.add('is-on'); }
      }));

      api.$('#cv-save').addEventListener('click', async () => {
        const name = sanitizeText(api.$('#cv-name').value, 140);
        if (!name) return toastError('اسم العميل مطلوب.');
        const phone = api.$('#cv-phone').value.trim();
        const email = api.$('#cv-email').value.trim();
        if (phone && !isValidPhone(phone)) return toastError('رقم الهاتف غير صالح.');
        if (email && !isValidEmail(email)) return toastError('البريد الإلكتروني غير صالح.');

        const button = api.$('#cv-save');
        setBusy(button, true);
        try {
          const clientRef = newRef('clients');
          const writes = batch();
          writes.set(clientRef, {
            name,
            nameLower: name.toLowerCase(),
            contactPerson: sanitizeText(api.$('#cv-contact').value, 120),
            phone,
            email,
            website: '',
            address: '',
            accountManagerId: api.$('#cv-manager').value || null,
            status: 'active',
            contractStart: null,
            contractEnd: null,
            services: [...selectedServices],
            notes: lead.notes || '',
            logoURL: null,
            leadId: lead.id,
            createdBy: session.uid,
            createdAt: ts(),
            updatedAt: ts()
          });
          writes.update(ref('leads', lead.id), {
            clientId: clientRef.id, convertedAt: ts(), convertedBy: session.uid, updatedAt: ts()
          });
          logEntry(writes, lead.id, { type: 'converted', clientId: clientRef.id });
          await writes.commit();

          toastSuccess(`تم إنشاء ملف العميل «${name}».`);
          api.close();
          if (onDone) await onDone(clientRef.id, name);
          else if (can(session.claims, 'clients.view')) location.hash = `#/clients/${clientRef.id}`;
        } catch (err) {
          reportError(err, 'convert-lead');
        } finally {
          setBusy(button, false);
        }
      });
    }
  });
}

/* ========================================================================== */
/* The deal's papers: its quotation and its contract                          */
/* ========================================================================== */

/*
 * A deal that reaches «تقديم العرض» exports its quotation from here: the
 * first time, the ready-made offer addressed to the lead, which saveQuote
 * numbers and links to it. Once the deal is won, its contract is drafted from
 * that same quotation. The lead keeps both links (`quoteId`, `contractId`),
 * set only by the server, and its history records each paper.
 */

/** From «تقديم العرض» on, and after the deal is won, it has a quotation. */
const QUOTE_FROM = STAGE_ORDER.indexOf('proposal');
const hasQuoteStage = (lead) => lead.status === 'won' ||
  (lead.status === 'open' && STAGE_ORDER.indexOf(lead.stage) >= QUOTE_FROM);

/** The deal's client file, or a stand-in with its name when it cannot be read. */
async function clientOfLead(lead) {
  if (!lead.clientId) return null;
  const client = await getOne('clients', lead.clientId).catch(() => null);
  return client || { id: lead.clientId, name: leadTitle(lead) };
}

async function exportQuote(quoteId) {
  const [pdf, quote] = await Promise.all([import('./utils/pdf.js'), getOne('quotes', quoteId)]);
  if (!quote) return toastError('عرض السعر غير موجود. ربما حُذف.');
  const client = quote.clientId ? await getOne('clients', quote.clientId).catch(() => null) : null;
  await pdf.primeCompanyProfile();
  await pdf.downloadPdf(pdf.buildQuoteSheet(quote, { client }),
    `luma-quote-${quote.quoteNo || quote.id.slice(0, 6)}`);
}

async function exportContract(contractId) {
  const [pdf, finance, contract] = await Promise.all([
    import('./utils/pdf.js'), import('./finance.js'), getOne('contracts', contractId)
  ]);
  if (!contract) return toastError('العقد غير موجود. ربما حُذف.');
  await pdf.primeCompanyProfile();
  await pdf.downloadPdf(pdf.buildContractSheet(contract, {
    billingCycleLabel: finance.BILLING_CYCLES[contract.billingCycle] || contract.billingCycle
  }), `luma-contract-${contract.contractNo || contract.id.slice(0, 6)}`);
}

/**
 * The offer a lead starts from: the standard package, priced at the value the
 * lead was given and scoped to the services picked on it, so the offer matches
 * the deal. A lead with no value or no services keeps the standard price and
 * scope. The billing note is cleared: it would still quote the standard price.
 */
export function quoteTemplateForLead(lead, ready, client = null) {
  const item = ready.items[0];
  const services = (lead.services || []).map((key) => SERVICES[key]).filter(Boolean);
  return {
    ...ready,
    services: services.length ? services : [...ready.services],
    items: [{ ...item, unitPrice: lead.valueMinor > 0 ? lead.valueMinor : item.unitPrice }],
    billingNote: '',
    clientId: client?.id || '',
    clientName: client?.name || leadTitle(lead)
  };
}

/** Export the deal's quotation, issuing it from the lead's offer the first time. */
async function quoteForLead(lead) {
  if (lead.quoteId) return exportQuote(lead.quoteId);
  const [{ openQuoteModal, READY_QUOTE }, client] = await Promise.all([
    import('./finance.js'), clientOfLead(lead)
  ]);
  openQuoteModal(client ? [client] : [], null, quoteTemplateForLead(lead, READY_QUOTE, client),
    { leadId: lead.id, onSaved: (result) => exportQuote(result.id) });
}

async function editLeadQuote(lead) {
  const [{ openQuoteModal }, quote] = await Promise.all([
    import('./finance.js'), getOne('quotes', lead.quoteId)
  ]);
  if (!quote) return toastError('عرض السعر غير موجود. ربما حُذف.');
  const client = await clientOfLead({ ...lead, clientId: quote.clientId || lead.clientId });
  openQuoteModal(client ? [client] : [], quote, null, { leadId: lead.id });
}

/**
 * Export the won deal's contract, drafting it from its quotation the first
 * time. A contract belongs to a client file, so a deal not yet converted is
 * converted first and the contract opens straight after.
 */
async function contractForLead(lead) {
  if (lead.contractId) return exportContract(lead.contractId);
  if (!lead.quoteId) return toastError('أصدر عرض السعر أولاً، فالعقد يُبنى عليه.');
  if (!lead.clientId) {
    if (!canConvert()) {
      return toastError('يُصدَر العقد لملف عميل. حوّل الصفقة إلى عميل أولاً، ويحتاج ذلك صلاحية «إضافة عملاء».');
    }
    toastInfo('يُصدَر العقد لملف عميل: أنشئ ملف العميل أولاً، ثم يُفتح العقد مباشرة.');
    return openConvertModal(lead, { onDone: (clientId) => contractForLead({ ...lead, clientId }) });
  }
  const [{ openContractModal, contractSeedFromQuote }, quote, client] = await Promise.all([
    import('./finance.js'), getOne('quotes', lead.quoteId), clientOfLead(lead)
  ]);
  if (!quote) return toastError('عرض السعر غير موجود. ربما حُذف.');
  openContractModal([client], null, {
    seed: contractSeedFromQuote(quote, { clientId: client.id }),
    quoteId: quote.id,
    leadId: lead.id,
    onSaved: (result) => exportContract(result.id)
  });
}

/* ========================================================================== */
/* Route entry                                                                */
/* ========================================================================== */

export async function render(container, ctx) {
  if (ctx.params.id) return renderLead(container, ctx.params.id);
  return renderPipeline(container, ctx);
}

/* ========================================================================== */
/* Pipeline                                                                   */
/* ========================================================================== */

async function renderPipeline(container, ctx) {
  const unsubs = [];
  const manager = canManage();
  let openRows = [];
  let closedRows = [];
  let openReady = false;
  let view = ctx.query.view || localStorage.getItem(VIEW_KEY) || 'board';
  if (!['board', 'closed'].includes(view)) view = 'board';
  let filters = { search: '', owner: 'all', source: 'all', follow: 'all', result: 'all' };

  const directory = await getDirectory().catch(() => []);
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  const owners = salesPeople(directory);

  container.innerHTML = `
    <div class="page__inner">
      <div class="page-head">
        <div>
          <div class="page-head__title">المبيعات</div>
          <div class="page-head__sub" id="sales-sub">…</div>
        </div>
        <div class="page-head__actions">
          <div class="btn-group" id="sales-view">
            <button data-view="board"><i data-lucide="columns-3"></i> مسار البيع</button>
            <button data-view="closed"><i data-lucide="archive"></i> الصفقات المغلقة</button>
          </div>
          <button class="btn btn--primary" id="new-lead"><i data-lucide="plus"></i> عميل محتمل جديد</button>
        </div>
      </div>

      <div class="grid grid-4" id="sales-stats">${'<div class="skeleton skeleton--card"></div>'.repeat(4)}</div>

      <div class="filter-bar mt-4">
        <span class="filter-bar__label"><i data-lucide="filter"></i> تصفية</span>
        <input class="input" id="sf-search" type="search" placeholder="ابحث بالاسم أو الشركة أو الهاتف…">
        ${manager ? `
          <select class="select" id="sf-owner">
            <option value="all">كل المسؤولين</option>
            <option value="${attr(session.uid)}">عملائي المحتملون</option>
            ${owners.filter((u) => u.id !== session.uid).map((u) =>
              `<option value="${attr(u.id)}">${esc(u.displayName)}</option>`).join('')}
          </select>` : ''}
        <select class="select" id="sf-source">
          <option value="all">كل المصادر</option>
          ${Object.entries(SOURCES).map(([k, v]) => `<option value="${attr(k)}">${esc(v)}</option>`).join('')}
        </select>
        <select class="select" id="sf-follow">
          <option value="all">كل مواعيد المتابعة</option>
          <option value="overdue">متابعة متأخرة</option>
          <option value="today">متابعة اليوم</option>
          <option value="none">بلا موعد متابعة</option>
        </select>
        <select class="select" id="sf-result">
          <option value="all">الرابحة والخاسرة</option>
          <option value="won">تم البيع</option>
          <option value="lost">خسارة</option>
        </select>
      </div>

      <div id="sales-body" class="mt-4">${'<div class="skeleton skeleton--row"></div>'.repeat(4)}</div>
    </div>`;
  refreshIcons(container);

  const body = $('#sales-body', container);

  /* controls ------------------------------------------------------------ */
  $('#new-lead', container).addEventListener('click', () => openLeadModal());

  const syncView = () => {
    $$('#sales-view [data-view]', container).forEach((b) =>
      b.classList.toggle('is-active', b.dataset.view === view));
    $('#sf-follow', container).hidden = view !== 'board';
    $('#sf-result', container).hidden = view !== 'closed';
  };
  $('#sales-view', container).addEventListener('click', (e) => {
    const button = e.target.closest('[data-view]');
    if (!button) return;
    view = button.dataset.view;
    try { localStorage.setItem(VIEW_KEY, view); } catch {}
    syncView();
    paint();
  });
  syncView();

  const readFilters = () => {
    filters = {
      search: $('#sf-search', container).value.trim().toLowerCase(),
      owner: $('#sf-owner', container)?.value || 'all',
      source: $('#sf-source', container).value,
      follow: $('#sf-follow', container).value,
      result: $('#sf-result', container).value
    };
    paint();
  };
  $('#sf-search', container).addEventListener('input', debounce(readFilters, 220));
  ['#sf-owner', '#sf-source', '#sf-follow', '#sf-result'].forEach((sel) =>
    $(sel, container)?.addEventListener('change', readFilters));

  /* card and row actions — bound once on a node that lives as long as the page */
  unsubs.push(on(body, 'click', '[data-act]', async (e, node) => {
    const act = node.dataset.act;
    if (act === 'add') return openLeadModal(null, { stage: node.dataset.stage });
    const lead = [...openRows, ...closedRows].find((l) => l.id === node.dataset.id);
    if (!lead) return;
    try {
      if (act === 'next') await moveStage(lead, nextStage(lead.stage));
      if (act === 'won') await closeWon(lead);
      if (act === 'lost') openLostModal(lead);
      if (act === 'convert') openConvertModal(lead);
    } catch (err) {
      reportError(err, 'sales-action');
    }
  }));
  unsubs.push(on(body, 'click', '[data-lead]', (e, node) => {
    if (e.target.closest('button, a')) return;
    location.hash = `#/sales/${node.dataset.lead}`;
  }));
  unsubs.push(on(body, 'keydown', '[data-lead]', (e, node) => {
    if (e.key === 'Enter' && e.target === node) location.hash = `#/sales/${node.dataset.lead}`;
  }));

  /* data ---------------------------------------------------------------- */
  const denied = (err) => mount(body, emptyState({
    icon: 'shield-alert', title: 'تعذّر تحميل المبيعات', text: err.message
  }));

  unsubs.push(onSnapshot(openLeadsQuery(), (snap) => {
    openRows = snap.docs.map(docData);
    openReady = true;
    paint();
  }, denied));

  unsubs.push(onSnapshot(closedLeadsQuery(), (snap) => {
    closedRows = snap.docs.map(docData);
    paint();
  }, (err) => {
    console.warn('[luma] closed leads', err);
    if (view === 'closed') denied(err);
  }));

  function matches(lead) {
    if (filters.search) {
      const haystack = `${lead.name} ${lead.company || ''} ${lead.phone || ''} ${lead.email || ''}`.toLowerCase();
      if (!haystack.includes(filters.search)) return false;
    }
    if (filters.owner !== 'all' && lead.ownerId !== filters.owner) return false;
    if (filters.source !== 'all' && lead.source !== filters.source) return false;
    return true;
  }

  function paint() {
    if (!openReady) return;
    paintStats();

    if (view === 'closed') {
      const rows = closedRows.filter((l) => matches(l) &&
        (filters.result === 'all' || l.status === filters.result));
      $('#sales-sub', container).textContent = `${rows.length} صفقة مغلقة`;
      paintClosed(rows);
    } else {
      const rows = openRows.filter((l) => matches(l) &&
        (filters.follow === 'all' || followUpState(l) === filters.follow));
      $('#sales-sub', container).textContent =
        `${rows.length} عميل محتمل مفتوح · ${formatMinor(sumValue(rows))}`;
      paintBoard(rows);
    }
  }

  function paintStats() {
    const overdue = openRows.filter((l) => followUpState(l) === 'overdue').length;
    const monthStart = startOfMonth().getTime();
    const wonMonth = closedRows.filter((l) => l.status === 'won' && toMillis(l.closedAt) >= monthStart);
    const won = closedRows.filter((l) => l.status === 'won').length;
    const lost = closedRows.filter((l) => l.status === 'lost').length;
    const rate = won + lost ? Math.round((won / (won + lost)) * 100) : null;

    const stat = (icon, tone, value, label, sub = '') => `
      <div class="stat">
        <span class="stat__icon stat__icon--${tone}"><i data-lucide="${icon}"></i></span>
        <div class="stat__body">
          <div class="stat__value num">${value}</div>
          <div class="stat__label">${label}</div>
          ${sub}
        </div>
      </div>`;

    mount($('#sales-stats', container), [
      stat('target', 'brand', openRows.length, 'فرص مفتوحة',
        overdue ? `<div class="stat__delta down"><i data-lucide="alarm-clock" class="icon-sm"></i> ${overdue} متابعة متأخرة</div>` : ''),
      stat('coins', 'info', esc(formatMinor(sumValue(openRows))), 'قيمة الفرص المفتوحة'),
      stat('trophy', 'success', wonMonth.length, 'صفقات رابحة هذا الشهر',
        wonMonth.length ? `<div class="stat__delta up">${esc(formatMinor(sumValue(wonMonth)))}</div>` : ''),
      stat('percent', 'purple', rate === null ? '—' : `${rate}%`, 'نسبة الفوز',
        `<div class="fs-xs text-muted">${won} ربح · ${lost} خسارة</div>`)
    ].join(''));
  }

  function paintBoard(rows) {
    // "Forward" is drawn as arrow-right; rtl.css mirrors it to point left in Arabic.
    const arrow = 'arrow-right';
    body.innerHTML = `<div class="kanban sales-board">${STAGE_ORDER.map((stage) => {
      const meta = STAGES[stage];
      const items = sortLeads(rows.filter((l) => l.stage === stage));
      return `
        <section class="kanban__col" data-col="${attr(stage)}">
          <header class="kanban__head">
            <span class="kanban__title" title="${attr(meta.hint)}">
              <span class="stage-dot" style="background:${meta.color}"></span>
              <span>${esc(meta.ar)}<span class="kanban__en">${esc(meta.en)}</span></span>
            </span>
            <span class="kanban__count">${items.length}</span>
          </header>
          <div class="kanban__sum num">${esc(formatMinor(sumValue(items)))}</div>
          <div class="kanban__list">
            ${items.map((l) => leadCard(l, people, arrow)).join('') ||
              `<div class="kanban__empty">${stage === 'new' ? 'أضف أول عميل محتمل' : 'لا يوجد هنا أحد'}</div>`}
          </div>
          ${stage === 'new' ? `
            <button class="kanban__add" data-act="add" data-stage="new">
              <i data-lucide="plus" class="icon-sm"></i> إضافة عميل محتمل
            </button>` : ''}
        </section>`;
    }).join('')}</div>`;
    refreshIcons(body);
    enableDragAndDrop();
  }

  /** Dragging a card onto another column moves the lead there. */
  function enableDragAndDrop() {
    let draggedId = null;
    $$('.lead-card', body).forEach((card) => {
      card.draggable = true;
      card.addEventListener('dragstart', (e) => {
        draggedId = card.dataset.lead;
        card.classList.add('is-dragging');
        e.dataTransfer.effectAllowed = 'move';
      });
      card.addEventListener('dragend', () => { card.classList.remove('is-dragging'); draggedId = null; });
    });
    $$('.kanban__col', body).forEach((column) => {
      column.addEventListener('dragover', (e) => { e.preventDefault(); column.classList.add('is-drop-target'); });
      column.addEventListener('dragleave', (e) => {
        if (!column.contains(e.relatedTarget)) column.classList.remove('is-drop-target');
      });
      column.addEventListener('drop', async (e) => {
        e.preventDefault();
        column.classList.remove('is-drop-target');
        const lead = openRows.find((l) => l.id === draggedId);
        if (!lead) return;
        try { await moveStage(lead, column.dataset.col); }
        catch (err) { reportError(err, 'lead-drop'); }
      });
    });
  }

  function paintClosed(rows) {
    if (!rows.length) {
      mount(body, emptyState({
        icon: 'archive', title: 'لا توجد صفقات مغلقة',
        text: 'تظهر هنا الصفقات بعد تسكير البيعة أو تسجيل خسارتها.'
      }));
      return;
    }
    body.innerHTML = `
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>العميل المحتمل</th><th>القيمة</th><th>المسؤول</th><th>النتيجة</th>
              <th>السبب / المرحلة</th><th>تاريخ الإغلاق</th><th>العميل</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map((l) => {
              const owner = people[l.ownerId];
              const reason = l.status === 'lost'
                ? `${esc(LOST_REASONS[l.lostReason] || l.lostReason || '—')}
                   <div class="fs-xs text-muted">في «${esc(STAGES[l.lostStage || l.stage]?.ar || '')}»</div>`
                : '—';
              let client = '—';
              if (l.clientId) {
                client = can(session.claims, 'clients.view')
                  ? `<a class="card__link" href="#/clients/${attr(l.clientId)}">ملف العميل</a>`
                  : '<span class="badge badge--success">مُحوَّل</span>';
              } else if (l.status === 'won' && canConvert()) {
                client = `<button class="btn btn--sm btn--secondary" data-act="convert" data-id="${attr(l.id)}">
                  <i data-lucide="user-check"></i> تحويل إلى عميل</button>`;
              }
              return `
                <tr data-lead="${attr(l.id)}" tabindex="0" style="cursor:pointer">
                  <td class="is-strong">${esc(leadTitle(l))}
                    ${l.company ? `<div class="fs-xs text-muted">${esc(l.name)}</div>` : ''}</td>
                  <td class="num">${l.valueMinor ? esc(formatMinor(l.valueMinor)) : '—'}</td>
                  <td>${owner ? `<span class="flex items-center gap-2">${avatarHTML(owner, 'xs')}
                    ${esc(owner.displayName)}</span>` : '—'}</td>
                  <td>${statusBadge(l)}</td>
                  <td>${reason}</td>
                  <td class="num">${l.closedAt ? esc(formatDate(l.closedAt, { short: true })) : '—'}</td>
                  <td>${client}</td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;
    refreshIcons(body);
  }

  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}

function leadCard(lead, people, arrow) {
  const owner = people[lead.ownerId];
  const days = daysInStage(lead);
  const next = nextStage(lead.stage);
  const overdue = followUpState(lead) === 'overdue';

  const actions = lead.stage === 'closing'
    ? `<button class="lead-card__btn lead-card__btn--won" data-act="won" data-id="${attr(lead.id)}"
               title="تم البيع" aria-label="تم البيع"><i data-lucide="circle-check"></i></button>
       <button class="lead-card__btn lead-card__btn--lost" data-act="lost" data-id="${attr(lead.id)}"
               title="خسارة الصفقة" aria-label="خسارة الصفقة"><i data-lucide="circle-x"></i></button>`
    : `<button class="lead-card__btn" data-act="next" data-id="${attr(lead.id)}"
               title="${attr(lead.stage === 'new' ? `تأهيل ونقل إلى «${STAGES[next].ar}»` : `نقل إلى «${STAGES[next].ar}»`)}"
               aria-label="${attr(`نقل إلى ${STAGES[next].ar}`)}"><i data-lucide="${arrow}"></i></button>`;

  return `
    <article class="task-card lead-card${overdue ? ' is-overdue' : ''}" data-lead="${attr(lead.id)}"
             data-stage="${attr(lead.stage)}" tabindex="0">
      <div class="task-card__top">
        <div class="flex-1">
          <div class="task-card__title clamp-2">${esc(leadTitle(lead))}</div>
          ${lead.company ? `<div class="task-card__client">
            <i data-lucide="user-round" class="icon-sm"></i><span class="truncate">${esc(lead.name)}</span>
          </div>` : ''}
        </div>
        ${lead.valueMinor ? `<span class="lead-card__value num">${esc(formatMinor(lead.valueMinor))}</span>` : ''}
      </div>

      <div class="task-card__meta">
        ${followUpChip(lead)}
        <span class="task-chip" title="في هذه المرحلة منذ ${days} يوم">
          <i data-lucide="hourglass" class="icon-sm"></i> ${days ? `${days} يوم` : 'اليوم'}
        </span>
        ${lead.source ? `<span class="task-chip">${esc(SOURCES[lead.source] || lead.source)}</span>` : ''}
      </div>

      <div class="task-card__foot">
        <span class="flex items-center gap-2 fs-xs text-muted" style="min-width:0">
          ${owner ? avatarHTML(owner, 'xs') : ''}
          <span class="truncate">${esc(owner?.displayName?.split(' ')[0] || '—')}</span>
        </span>
        <span class="lead-card__actions">${actions}</span>
      </div>
    </article>`;
}

/* ========================================================================== */
/* One lead                                                                   */
/* ========================================================================== */

async function renderLead(container, leadId) {
  const unsubs = [];
  let lead = null;
  let events = [];
  let channel = 'call';

  container.innerHTML = `<div class="page__inner" id="lead-root">
    <div class="skeleton" style="height:220px;border-radius:var(--radius-lg)"></div></div>`;
  const root = $('#lead-root', container);

  const directory = await getDirectory().catch(() => []);
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));
  const nameOf = (uid) => people[uid]?.displayName || 'مستخدم';

  unsubs.push(onSnapshot(ref('leads', leadId), (snap) => {
    if (!snap.exists()) {
      mount(root, emptyState({
        icon: 'handshake', title: 'العميل المحتمل غير موجود',
        text: 'ربما حُذف، أو أن المعرّف غير صحيح.',
        action: '<a class="btn btn--secondary" href="#/sales">العودة إلى المبيعات</a>'
      }));
      lead = null;
      return;
    }
    lead = docData(snap);
    paint();
  }, (err) => mount(root, emptyState({
    icon: 'shield-alert', title: 'لا يمكنك فتح هذا العميل المحتمل',
    text: err.code === 'permission-denied'
      ? 'العميل المحتمل مسند لزميل آخر. اطلب من مدير المبيعات إسناده إليك.'
      : err.message
  }))));

  unsubs.push(onSnapshot(
    query(col('leads', leadId, 'activity'), orderBy('at', 'desc'), limit(100)),
    (snap) => { events = snap.docs.map(docData); paintTimeline(); },
    () => {}
  ));

  // Actions are delegated from the page root, which this page owns outright.
  unsubs.push(on(root, 'click', '[data-do]', async (e, node) => {
    if (!lead) return;
    const act = node.dataset.do;
    try {
      if (act === 'edit') openLeadModal(lead);
      if (act === 'next') await moveStage(lead, nextStage(lead.stage));
      if (act === 'stage') await moveStage(lead, node.dataset.stage);
      if (act === 'won') await closeWon(lead);
      if (act === 'lost') openLostModal(lead);
      if (act === 'reopen') await reopenLead(lead);
      if (act === 'convert') openConvertModal(lead);
      if (act === 'quote' || act === 'contract') {
        // Exporting renders the paper to a PDF, which takes a moment.
        setBusy(node, true);
        try { await (act === 'quote' ? quoteForLead(lead) : contractForLead(lead)); }
        finally { setBusy(node, false); }
      }
      if (act === 'quote-edit') await editLeadQuote(lead);
      if (act === 'delete' && await deleteLead(lead)) location.hash = '#/sales';
      if (act === 'copy-id') {
        await navigator.clipboard.writeText(lead.id);
        toastSuccess('تم نسخ معرّف العميل المحتمل.');
      }
      if (act === 'channel') {
        channel = node.dataset.channel;
        $$('[data-do="channel"]', root).forEach((chip) =>
          chip.classList.toggle('is-on', chip.dataset.channel === channel));
      }
      if (act === 'log') await logTouch(node);
    } catch (err) {
      reportError(err, `lead-${act}`);
    }
  }));

  async function logTouch(button) {
    const text = sanitizeMultiline($('#touch-text', root).value, 2000);
    if (!text) return toastError('اكتب ما حدث في هذا التواصل.');
    const next = $('#touch-next', root).value || null;

    setBusy(button, true);
    try {
      const writes = batch();
      logEntry(writes, lead.id, { type: 'touch', channel, text });
      const update = { lastContactAt: ts(), updatedAt: ts() };
      if (next !== (lead.nextFollowUp || null)) update.nextFollowUp = next;
      writes.update(ref('leads', lead.id), update);
      await writes.commit();
      $('#touch-text', root).value = '';
      toastSuccess('تم تسجيل التواصل.');
    } finally {
      setBusy(button, false);
    }
  }

  function paint() {
    const isOpen = lead.status === 'open';
    const owner = people[lead.ownerId];
    const next = nextStage(lead.stage);
    const follow = followUpState(lead);
    const currentIndex = STAGE_ORDER.indexOf(lead.stage);

    // From «تقديم العرض» on the deal exports its quotation; once it is won,
    // the contract drafted from that quotation.
    const quoteRow = hasQuoteStage(lead) || lead.quoteId ? `
      <div class="flex gap-2">
        <button class="btn btn--secondary flex-1" data-do="quote">
          <i data-lucide="file-down"></i> تصدير عرض السعر</button>
        ${lead.quoteId ? `<button class="icon-btn" data-do="quote-edit" title="تعديل عرض السعر"
          aria-label="تعديل عرض السعر"><i data-lucide="pencil"></i></button>` : ''}
      </div>` : '';

    const actions = [];
    if (isOpen) {
      actions.push('<button class="btn btn--secondary" data-do="edit"><i data-lucide="pencil"></i> تعديل</button>');
      if (next) {
        actions.push(`<button class="btn btn--primary" data-do="next">
          <i data-lucide="arrow-right"></i>
          ${lead.stage === 'new' ? 'تأهيل ونقل إلى' : 'نقل إلى'} «${esc(STAGES[next].ar)}»</button>`);
      } else {
        actions.push('<button class="btn btn--success" data-do="won"><i data-lucide="trophy"></i> تم البيع</button>');
      }
      if (quoteRow) actions.push(quoteRow);
      actions.push('<button class="btn btn--outline-danger" data-do="lost"><i data-lucide="circle-x"></i> خسارة الصفقة</button>');
    } else {
      if (lead.status === 'won') {
        actions.push(`<button class="btn btn--primary" data-do="contract"><i data-lucide="file-signature"></i>
          ${lead.contractId ? 'تصدير العقد' : 'تصدير عقد من عرض السعر'}</button>`);
      }
      if (quoteRow) actions.push(quoteRow);
      if (lead.status === 'won' && !lead.clientId && canConvert()) {
        actions.push('<button class="btn btn--primary" data-do="convert"><i data-lucide="user-check"></i> تحويل إلى عميل</button>');
      }
      if (lead.clientId && can(session.claims, 'clients.view')) {
        actions.push(`<a class="btn btn--secondary" href="#/clients/${attr(lead.clientId)}">
          <i data-lucide="briefcase"></i> ملف العميل</a>`);
      }
      if (!lead.clientId) {
        actions.push('<button class="btn btn--ghost" data-do="reopen"><i data-lucide="rotate-ccw"></i> إعادة فتح</button>');
      }
    }
    if (canManage() && !lead.clientId) {
      actions.push('<button class="btn btn--ghost text-danger" data-do="delete"><i data-lucide="trash-2"></i> حذف</button>');
    }

    const steps = STAGE_ORDER.map((stage, i) => {
      const meta = STAGES[stage];
      let state = i < currentIndex ? 'is-done' : i === currentIndex ? 'is-current' : '';
      if (i === currentIndex && lead.status === 'lost') state += ' is-lost';
      return `
        <li class="stage-step ${state}">
          <button type="button" data-do="stage" data-stage="${attr(stage)}"
                  ${isOpen && i !== currentIndex ? '' : 'disabled'}
                  title="${attr(isOpen && i !== currentIndex ? `نقل إلى «${meta.ar}»` : meta.hint)}">
            <span class="stage-step__num num">${i + 1}</span>
            <span class="stage-step__label">${esc(meta.ar)}</span>
            <span class="stage-step__en">${esc(meta.en)}</span>
          </button>
        </li>`;
    }).join('');
    const outcome = lead.status === 'won'
      ? '<li class="stage-step stage-step--won"><div class="stage-step__box"><i data-lucide="trophy"></i><span class="stage-step__label">تم البيع</span></div></li>'
      : lead.status === 'lost'
        ? '<li class="stage-step stage-step--lost"><div class="stage-step__box"><i data-lucide="circle-x"></i><span class="stage-step__label">خسارة</span></div></li>'
        : '<li class="stage-step stage-step--end"><div class="stage-step__box"><i data-lucide="flag"></i><span class="stage-step__label">النتيجة</span></div></li>';

    const kv = (label, value) => `<div class="kv"><span class="kv__k">${label}</span><span class="kv__v">${value}</span></div>`;
    const followText = !lead.nextFollowUp ? '<span class="text-warning">لا يوجد</span>'
      : `<span class="${follow === 'overdue' ? 'text-danger' : ''}">${esc(formatDate(lead.nextFollowUp, { short: true }))}${
          follow === 'overdue' ? ' · متأخرة' : follow === 'today' ? ' · اليوم' : ''}</span>`;

    // A colleague's edit repaints the page; a half-written note must survive it.
    const draft = $('#touch-text', root)?.value || '';
    const draftNext = $('#touch-next', root)?.value;

    root.innerHTML = `
      <div class="card">
        <div class="flex gap-4 items-start" style="flex-wrap:wrap">
          <span class="stat__icon stat__icon--brand" style="width:72px;height:72px;border-radius:var(--radius-lg)">
            <i data-lucide="handshake" class="icon-lg"></i></span>
          <div class="flex-1" style="min-width:220px">
            <div class="flex items-center gap-3" style="flex-wrap:wrap">
              <h1 style="font-size:var(--fs-2xl);font-weight:800">${esc(leadTitle(lead))}</h1>
              ${statusBadge(lead)}
              ${lead.valueMinor ? `<span class="lead-card__value num">${esc(formatMinor(lead.valueMinor))}</span>` : ''}
            </div>
            ${lead.company ? `<div class="fs-sm text-muted">${esc(lead.name)}</div>` : ''}
            <div class="lead-id mt-2">
              <span class="fs-xs text-muted">المعرّف</span>
              <code class="ltr">${esc(lead.id)}</code>
              <button class="icon-btn" data-do="copy-id" title="نسخ المعرّف" aria-label="نسخ المعرّف">
                <i data-lucide="copy"></i></button>
            </div>
          </div>
          <div class="flex-col gap-2" style="min-width:190px">${actions.join('')}</div>
        </div>
        <div class="list-divider"></div>
        <ol class="stage-steps" aria-label="مراحل البيع">${steps}${outcome}</ol>
      </div>

      <div class="grid grid-main mt-4">
        <div class="flex-col gap-4">
          ${isOpen ? `
          <div class="card">
            <div class="card__head">
              <div class="card__title"><i data-lucide="message-square-plus"></i> تسجيل تواصل</div>
            </div>
            <div class="chip-select mb-3">
              ${Object.entries(CHANNELS).map(([k, v]) => `
                <button type="button" class="chip-toggle${k === channel ? ' is-on' : ''}" data-do="channel"
                        data-channel="${attr(k)}"><i data-lucide="${v.icon}" class="icon-sm"></i> ${esc(v.ar)}</button>`).join('')}
            </div>
            <textarea class="textarea" id="touch-text" maxlength="2000"
              placeholder="ماذا حصل؟ مثال: اتصلت به وطلب عرض سعر لإدارة حساباته على إنستغرام."></textarea>
            <div class="lead-touch__foot mt-3">
              <div class="field" style="margin:0">
                <label class="field__label" for="touch-next">موعد المتابعة القادمة</label>
                <input class="input" id="touch-next" type="date" value="${attr(lead.nextFollowUp || '')}">
              </div>
              <button class="btn btn--primary" data-do="log"><i data-lucide="check"></i> تسجيل</button>
            </div>
          </div>` : ''}

          <div class="card">
            <div class="card__head"><div class="card__title"><i data-lucide="history"></i> السجل</div></div>
            <div id="lead-timeline">${'<div class="skeleton skeleton--text"></div>'.repeat(3)}</div>
          </div>
        </div>

        <div class="flex-col gap-4">
          <div class="card">
            <div class="card__head"><div class="card__title"><i data-lucide="contact"></i> بطاقة العميل</div></div>
            ${kv('المسؤول', owner ? `<span class="flex items-center gap-2" style="justify-content:flex-end">
              ${avatarHTML(owner, 'xs')} ${esc(owner.displayName)}</span>` : '—')}
            ${kv('الهاتف', lead.phone ? `<a class="ltr" href="tel:${attr(lead.phone)}">${esc(lead.phone)}</a>` : '—')}
            ${kv('البريد', lead.email ? `<a class="ltr" href="mailto:${attr(lead.email)}">${esc(lead.email)}</a>` : '—')}
            ${kv('السجل التجاري', lead.commercialReg ? `<span class="ltr">${esc(lead.commercialReg)}</span>` : '—')}
            ${kv('المصدر', esc(SOURCES[lead.source] || lead.source || '—'))}
            ${kv('القيمة التقديرية', lead.valueMinor ? esc(formatMinor(lead.valueMinor)) : '—')}
            ${lead.quoteNo ? kv('عرض السعر', `<span class="ltr">${esc(lead.quoteNo)}</span>`) : ''}
            ${lead.contractNo ? kv('العقد', `<span class="ltr">${esc(lead.contractNo)}</span>`) : ''}
            ${isOpen ? kv('المتابعة القادمة', followText) : ''}
            ${kv('في المرحلة منذ', `${esc(formatDate(lead.stageChangedAt, { short: true }))}
              <div class="fs-xs text-muted">نقله ${esc(nameOf(lead.stageChangedBy))}</div>`)}
            ${lead.lastContactAt ? kv('آخر تواصل', esc(timeAgo(lead.lastContactAt))) : ''}
            ${kv('أُضيف', `${esc(formatDate(lead.createdAt, { short: true }))}
              <div class="fs-xs text-muted">${esc(nameOf(lead.createdBy))}</div>`)}
            ${!isOpen && lead.closedAt ? kv('أُغلق', `${esc(formatDate(lead.closedAt, { short: true }))}
              <div class="fs-xs text-muted">${esc(nameOf(lead.closedBy))}</div>`) : ''}
            ${lead.status === 'lost' ? kv('سبب الخسارة', esc(LOST_REASONS[lead.lostReason] || lead.lostReason || '—')) : ''}
            ${lead.clientId ? kv('العميل', can(session.claims, 'clients.view')
              ? `<a class="card__link" href="#/clients/${attr(lead.clientId)}">فتح ملف العميل</a>`
              : '<span class="badge badge--success">مُحوَّل إلى عميل</span>') : ''}
            ${(lead.services || []).length ? `
              <div class="list-divider"></div>
              <div class="fs-xs text-muted mb-3">الخدمات التي يهتم بها</div>
              <div class="tag-list">${lead.services.map((s) =>
                `<span class="badge">${esc(SERVICES[s] || s)}</span>`).join('')}</div>` : ''}
          </div>

          ${lead.notes || lead.lostNote ? `
          <div class="card">
            <div class="card__head"><div class="card__title"><i data-lucide="notebook-pen"></i> ملاحظات</div></div>
            ${lead.notes ? `<div class="lead-notes">${esc(lead.notes)}</div>` : ''}
            ${lead.lostNote ? `<div class="lead-quote mt-3"><strong>عن الخسارة:</strong> ${esc(lead.lostNote)}</div>` : ''}
          </div>` : ''}
        </div>
      </div>`;

    if ($('#touch-text', root)) {
      $('#touch-text', root).value = draft;
      if (draftNext !== undefined) $('#touch-next', root).value = draftNext;
    }
    refreshIcons(root);
    paintTimeline();
  }

  function eventLine(e) {
    const who = `<strong>${esc(nameOf(e.actorId))}</strong>`;
    const stage = (key) => `«${esc(STAGES[key]?.ar || key || '')}»`;
    switch (e.type) {
      case 'created': return { tone: 'brand', html: `${who} أضاف العميل المحتمل في مرحلة ${stage(e.to)}` };
      case 'stage':
        return {
          tone: 'brand',
          html: e.from === 'new' && e.to === 'pending'
            ? `${who} أهّله ونقله من ${stage(e.from)} إلى ${stage(e.to)}`
            : `${who} نقله من ${stage(e.from)} إلى ${stage(e.to)}`
        };
      case 'won': return { tone: 'success', html: `${who} سكّر البيعة — تم البيع` };
      case 'lost':
        return {
          tone: 'danger',
          html: `${who} سجّل خسارة الصفقة: ${esc(LOST_REASONS[e.reason] || e.reason || '')}
            ${e.text ? `<div class="lead-quote">${esc(e.text)}</div>` : ''}`
        };
      case 'reopened': return { tone: 'brand', html: `${who} أعاد فتح الصفقة` };
      case 'converted':
        return {
          tone: 'success',
          html: `${who} حوّله إلى عميل${can(session.claims, 'clients.view') && e.clientId
            ? ` — <a class="card__link" href="#/clients/${attr(e.clientId)}">ملف العميل</a>` : ''}`
        };
      case 'quote':
        return { tone: 'brand', html: `${who} أصدر عرض السعر <span class="ltr">${esc(e.quoteNo || '')}</span>` };
      case 'contract':
        return {
          tone: 'success',
          html: `${who} أصدر العقد <span class="ltr">${esc(e.contractNo || '')}</span>${e.quoteNo
            ? ` بناءً على عرض السعر <span class="ltr">${esc(e.quoteNo)}</span>` : ''}`
        };
      case 'owner': return { tone: 'info', html: `${who} أسنده إلى <strong>${esc(nameOf(e.to))}</strong>` };
      case 'edited':
        return { tone: 'muted', html: `${who} عدّل: ${esc((e.fields || []).map((f) => FIELD_LABELS[f] || f).join('، '))}` };
      case 'touch': {
        const ch = CHANNELS[e.channel] || CHANNELS.note;
        return {
          tone: 'info',
          html: `${who} سجّل ${esc(ch.ar)}<div class="lead-quote">${esc(e.text || '')}</div>`
        };
      }
      default: return { tone: 'muted', html: `${who} ${esc(e.type || '')}` };
    }
  }

  function paintTimeline() {
    const host = $('#lead-timeline', root);
    if (!host) return;
    if (!events.length) {
      mount(host, emptyState({ icon: 'history', title: 'لا يوجد سجل بعد' }));
      return;
    }
    host.innerHTML = `<div class="timeline">${events.map((e) => {
      const { tone, html } = eventLine(e);
      return `
        <div class="timeline__item">
          <span class="timeline__dot timeline__dot--${tone}"></span>
          <div class="timeline__text">${html}</div>
          <div class="timeline__time" title="${attr(formatDateTime(e.at))}">${esc(timeAgo(e.at))}</div>
        </div>`;
    }).join('')}</div>`;
  }

  return () => unsubs.forEach((fn) => { try { fn(); } catch {} });
}
