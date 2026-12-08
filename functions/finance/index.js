/**
 * Finance: contracts, invoices and receipts.
 *
 * Three things here cannot be done safely from the browser, which is why they
 * are callables rather than direct Firestore writes:
 *
 *   1. Invoice and receipt numbers must be unique and gap-free. Two people
 *      billing at once would otherwise read the same counter and issue the
 *      same number, so allocation runs inside a transaction.
 *   2. Recording a payment touches two documents — the receipt and the
 *      invoice's paid total. Written separately, a failure between them leaves
 *      an invoice whose balance disagrees with its receipts.
 *   3. An invoice's paid amount and status are derived from its receipts. If
 *      the client could write them directly they could mark an unpaid invoice
 *      as settled, so those fields are server-owned.
 *
 * Money is stored in minor units (piastres) as integers. Floating point cannot
 * represent 0.1 exactly, and totals built from it drift.
 */

const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { db, FieldValue, REGION } = require('../lib/admin');
const { requireAuth, requirePermission, has } = require('../lib/permissions');
const { assert, str } = require('../lib/validate');
const { writeAudit } = require('../lib/audit');

const {
  money, nextNumber, statusFor, PAYMENT_METHODS, BILLING_CYCLES
} = require('./helpers');

const opts = { region: REGION, cors: true };

/* ========================================================================== */
/* Papers issued from a sales lead                                            */
/* ========================================================================== */

/**
 * The salesperson who works a deal issues its quotation and, once the deal is
 * won, its contract. A paper tied to a lead is therefore open to whoever may
 * work that lead (its owner, or a sales manager) as well as to finance. The
 * same split as the /leads Security Rules.
 */
function canWorkLead(caller, lead) {
  return has(caller, 'sales.manage') ||
    (has(caller, 'sales.view') && lead.ownerId === caller.uid);
}

function deny() {
  throw new HttpsError('permission-denied', 'لا تملك صلاحية تنفيذ هذا الإجراء.');
}

async function readLead(leadId) {
  const snap = await db.collection('leads').doc(leadId).get();
  assert(snap.exists, 'العميل المحتمل غير موجود.');
  return snap.data();
}

/** An entry in the lead's own history, as the browser writes them. */
function leadActivity(tx, leadId, caller, entry) {
  tx.set(db.collection('leads').doc(leadId).collection('activity').doc(), {
    ...entry,
    actorId: caller.uid,
    at: FieldValue.serverTimestamp()
  });
}

/* ========================================================================== */
/* Invoices                                                                   */
/* ========================================================================== */

exports.createInvoice = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'finance.manage');

  const data = request.data || {};
  const clientId = str(data.clientId, { max: 128, required: true, field: 'العميل' });
  const issueDate = str(data.issueDate, { max: 10, required: true, field: 'تاريخ الإصدار' });
  const dueDate = str(data.dueDate, { max: 10, required: false, field: 'تاريخ الاستحقاق' });
  const contractId = str(data.contractId, { max: 128, required: false, field: 'العقد' });
  const notes = str(data.notes, { max: 2000, required: false, field: 'الملاحظات' });

  const items = Array.isArray(data.items) ? data.items : [];
  assert(items.length > 0, 'أضف بنداً واحداً على الأقل للفاتورة.');
  assert(items.length <= 50, 'عدد البنود كبير جداً.');

  const lines = items.map((item, index) => {
    const description = str(item.description, {
      max: 300, required: true, field: `وصف البند ${index + 1}`
    });
    const quantity = Number(item.quantity);
    assert(Number.isFinite(quantity) && quantity > 0, `كمية البند ${index + 1} غير صالحة.`);
    const unitPrice = money(item.unitPrice, { field: `سعر البند ${index + 1}` });
    return { description, quantity, unitPrice, total: Math.round(quantity * unitPrice) };
  });

  const subtotal = lines.reduce((sum, l) => sum + l.total, 0);
  const taxRate = Number(data.taxRate) || 0;
  assert(taxRate >= 0 && taxRate <= 100, 'نسبة الضريبة غير صالحة.');
  const tax = Math.round(subtotal * (taxRate / 100));
  const discount = money(data.discount, { field: 'الخصم', required: false });
  assert(discount <= subtotal, 'الخصم أكبر من قيمة الفاتورة.');
  const total = subtotal + tax - discount;
  assert(total > 0, 'إجمالي الفاتورة يجب أن يكون أكبر من صفر.');

  const clientSnap = await db.collection('clients').doc(clientId).get();
  assert(clientSnap.exists, 'العميل غير موجود.');

  const invoiceRef = db.collection('invoices').doc();
  const number = await db.runTransaction(async (tx) => {
    const allocated = await nextNumber(tx, 'invoices', 'INV');
    tx.set(invoiceRef, {
      invoiceNo: allocated.formatted,
      invoiceSeq: allocated.value,
      clientId,
      clientName: clientSnap.data().name || '',
      contractId: contractId || null,
      issueDate,
      dueDate: dueDate || null,
      items: lines,
      subtotal,
      taxRate,
      tax,
      discount,
      total,
      paid: 0,
      balance: total,
      status: statusFor({ total, paid: 0, dueDate, cancelled: false }),
      currency: 'JOD',
      notes,
      createdBy: caller.uid,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return allocated.formatted;
  });

  await writeAudit({
    action: 'invoice.create',
    caller,
    targetId: invoiceRef.id,
    meta: { invoiceNo: number, clientId, total }
  });

  return { id: invoiceRef.id, invoiceNo: number, total };
});

/**
 * Record a receipt against an invoice.
 * The receipt and the invoice's running total are written together, so the
 * balance can never disagree with the receipts behind it.
 */
exports.recordPayment = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'finance.manage');

  const data = request.data || {};
  const invoiceId = str(data.invoiceId, { max: 128, required: true, field: 'الفاتورة' });
  const amount = money(data.amount, { field: 'المبلغ', min: 1 });
  const method = str(data.method, { max: 20, required: true, field: 'طريقة الدفع' });
  assert(PAYMENT_METHODS.includes(method), 'طريقة الدفع غير صالحة.');
  const paidAt = str(data.paidAt, { max: 10, required: true, field: 'تاريخ الدفع' });
  const reference = str(data.reference, { max: 120, required: false, field: 'المرجع' });
  const notes = str(data.notes, { max: 1000, required: false, field: 'الملاحظات' });

  const invoiceRef = db.collection('invoices').doc(invoiceId);
  const receiptRef = db.collection('payments').doc();

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(invoiceRef);
    if (!snap.exists) throw new HttpsError('not-found', 'الفاتورة غير موجودة.');
    const invoice = snap.data();

    if (invoice.status === 'cancelled') {
      throw new HttpsError('failed-precondition', 'لا يمكن تحصيل فاتورة ملغاة.');
    }
    const paid = (invoice.paid || 0) + amount;
    if (paid > invoice.total) {
      throw new HttpsError(
        'failed-precondition',
        `المبلغ يتجاوز المتبقي على الفاتورة (${((invoice.total - (invoice.paid || 0)) / 100).toFixed(2)} د.أ).`
      );
    }

    const allocated = await nextNumber(tx, 'payments', 'REC');
    tx.set(receiptRef, {
      receiptNo: allocated.formatted,
      receiptSeq: allocated.value,
      invoiceId,
      invoiceNo: invoice.invoiceNo,
      clientId: invoice.clientId,
      clientName: invoice.clientName,
      amount,
      method,
      reference,
      notes,
      paidAt,
      currency: invoice.currency || 'JOD',
      createdBy: caller.uid,
      createdAt: FieldValue.serverTimestamp()
    });

    tx.update(invoiceRef, {
      paid,
      balance: invoice.total - paid,
      status: statusFor({
        total: invoice.total, paid, dueDate: invoice.dueDate, cancelled: false
      }),
      updatedAt: FieldValue.serverTimestamp()
    });

    return { receiptNo: allocated.formatted, paid, balance: invoice.total - paid };
  });

  await writeAudit({
    action: 'payment.record',
    caller,
    targetId: receiptRef.id,
    meta: { invoiceId, amount, method, receiptNo: result.receiptNo }
  });

  return { id: receiptRef.id, ...result };
});

/**
 * Reverse a receipt. Receipts are never edited or deleted — a correction is
 * itself a recorded event, so the money trail stays auditable.
 */
exports.voidPayment = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'finance.void');

  const paymentId = str(request.data?.paymentId, { max: 128, required: true, field: 'السند' });
  const reason = str(request.data?.reason, { max: 500, required: true, field: 'سبب الإلغاء' });

  const paymentRef = db.collection('payments').doc(paymentId);

  const result = await db.runTransaction(async (tx) => {
    const snap = await tx.get(paymentRef);
    if (!snap.exists) throw new HttpsError('not-found', 'السند غير موجود.');
    const payment = snap.data();
    if (payment.voided) throw new HttpsError('failed-precondition', 'السند ملغى مسبقاً.');

    const invoiceRef = db.collection('invoices').doc(payment.invoiceId);
    const invoiceSnap = await tx.get(invoiceRef);
    if (!invoiceSnap.exists) throw new HttpsError('not-found', 'الفاتورة غير موجودة.');
    const invoice = invoiceSnap.data();

    const paid = Math.max(0, (invoice.paid || 0) - payment.amount);
    tx.update(paymentRef, {
      voided: true,
      voidedBy: caller.uid,
      voidReason: reason,
      voidedAt: FieldValue.serverTimestamp()
    });
    tx.update(invoiceRef, {
      paid,
      balance: invoice.total - paid,
      status: statusFor({
        total: invoice.total, paid, dueDate: invoice.dueDate,
        cancelled: invoice.status === 'cancelled'
      }),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { paid, balance: invoice.total - paid };
  });

  await writeAudit({
    action: 'payment.void', caller, targetId: paymentId, meta: { reason }
  });
  return result;
});

/** Cancel an invoice. Refused once money has been taken against it. */
exports.cancelInvoice = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'finance.void');

  const invoiceId = str(request.data?.invoiceId, { max: 128, required: true, field: 'الفاتورة' });
  const reason = str(request.data?.reason, { max: 500, required: true, field: 'سبب الإلغاء' });
  const invoiceRef = db.collection('invoices').doc(invoiceId);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(invoiceRef);
    if (!snap.exists) throw new HttpsError('not-found', 'الفاتورة غير موجودة.');
    const invoice = snap.data();
    if ((invoice.paid || 0) > 0) {
      throw new HttpsError(
        'failed-precondition',
        'الفاتورة عليها سندات قبض — ألغِ السندات أولاً حتى يبقى سجل التحصيل متطابقاً.'
      );
    }
    tx.update(invoiceRef, {
      status: 'cancelled',
      cancelReason: reason,
      cancelledBy: caller.uid,
      cancelledAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
  });

  await writeAudit({
    action: 'invoice.cancel', caller, targetId: invoiceId, meta: { reason }
  });
  return { ok: true };
});

/* ========================================================================== */
/* Contracts                                                                  */
/* ========================================================================== */

/**
 * Contracts are plain documents the rules could accept directly, but the
 * number is allocated here for the same reason invoices' are, and the client
 * name is denormalised server-side so a listing never needs a second read.
 */
exports.saveContract = onCall(opts, async (request) => {
  const caller = requireAuth(request);

  const data = request.data || {};
  const contractId = str(data.contractId, { max: 128, required: false, field: 'العقد' });
  const clientId = str(data.clientId, { max: 128, required: true, field: 'العميل' });

  // A contract issued from a won deal is built on that deal's quotation. It is
  // created once, for the client the lead became, and only from a quotation
  // that belongs to the lead.
  const quoteId = str(data.quoteId, { max: 128, required: false, field: 'عرض السعر' });
  const leadId = str(data.leadId, { max: 128, required: false, field: 'العميل المحتمل' });
  let lead = null;
  let quote = null;
  if (quoteId || leadId) {
    assert(quoteId && leadId && !contractId, 'العقد المبني على عرض السعر يُنشأ مرة واحدة من صفحة الصفقة.');
    lead = await readLead(leadId);
    const quoteSnap = await db.collection('quotes').doc(quoteId).get();
    assert(quoteSnap.exists, 'عرض السعر غير موجود.');
    quote = quoteSnap.data();
    assert(quote.leadId === leadId, 'عرض السعر لا يخص هذه الصفقة.');
    assert(lead.status === 'won', 'يُصدَر العقد بعد تسكير البيعة.');
    assert(lead.clientId && lead.clientId === clientId,
      'العقد يُصدَر لملف العميل المرتبط بهذه الصفقة. حوّلها إلى عميل أولاً.');
  }
  if (!has(caller, 'finance.manage') && !(lead && canWorkLead(caller, lead))) deny();

  const title = str(data.title, { max: 200, required: true, field: 'اسم الباقة' });
  const startDate = str(data.startDate, { max: 10, required: true, field: 'تاريخ البداية' });
  const endDate = str(data.endDate, { max: 10, required: true, field: 'تاريخ النهاية' });
  const billingCycle = str(data.billingCycle, { max: 20, required: true, field: 'دورة الدفع' });
  assert(BILLING_CYCLES.includes(billingCycle), 'دورة الدفع غير صالحة.');
  assert(new Date(endDate) > new Date(startDate), 'تاريخ النهاية يجب أن يكون بعد البداية.');

  const value = money(data.value, { field: 'قيمة الباقة', min: 1 });
  const services = (Array.isArray(data.services) ? data.services : [])
    .slice(0, 30)
    .map((s) => str(s, { max: 120, required: true, field: 'الخدمة' }));

  // What the package delivers each month — counted on the client's page
  // against the work done. Optional: without it the client's package stays
  // as it was set there.
  const quotaIn = data.quota && typeof data.quota === 'object' ? data.quota : null;
  const quota = quotaIn
    ? Object.fromEntries(['posts', 'videos', 'shoots'].map((k) =>
      [k, Math.min(999, Math.max(0, Math.floor(Number(quotaIn[k]) || 0)))]))
    : null;
  const hasQuota = !!quota && (quota.posts + quota.videos + quota.shoots) > 0;

  const clientSnap = await db.collection('clients').doc(clientId).get();
  assert(clientSnap.exists, 'العميل غير موجود.');

  const payload = {
    clientId,
    clientName: clientSnap.data().name || '',
    title,
    value,
    currency: 'JOD',
    services,
    startDate,
    endDate,
    billingCycle,
    notes: str(data.notes, { max: 2000, required: false, field: 'الملاحظات' }),
    ...(quota ? { quota } : {}),
    updatedAt: FieldValue.serverTimestamp()
  };

  // The client's page reads the package from the client, so the contract's
  // numbers are copied there each time it is saved.
  const mirrorPackage = (id) => (hasQuota
    ? db.collection('clients').doc(clientId).update({
      package: { title, ...quota, contractId: id, updatedBy: caller.uid },
      updatedAt: FieldValue.serverTimestamp()
    }).catch((err) => console.warn('[contracts] package not mirrored', err.message))
    : null);

  if (contractId) {
    const ref = db.collection('contracts').doc(contractId);
    const snap = await ref.get();
    assert(snap.exists, 'العقد غير موجود.');
    await ref.update(payload);
    await mirrorPackage(contractId);
    await writeAudit({
      action: 'contract.update', caller, targetId: contractId, meta: { clientId }
    });
    return { id: contractId, contractNo: snap.data().contractNo };
  }

  const ref = db.collection('contracts').doc();
  const leadRef = lead ? db.collection('leads').doc(leadId) : null;
  const number = await db.runTransaction(async (tx) => {
    // Read before any write: a second click must not issue a second contract.
    if (leadRef) {
      const fresh = await tx.get(leadRef);
      assert(!fresh.data()?.contractId, 'صدر عقد لهذه الصفقة مسبقاً.');
    }
    const allocated = await nextNumber(tx, 'contracts', 'CON');
    tx.set(ref, {
      ...payload,
      contractNo: allocated.formatted,
      contractSeq: allocated.value,
      status: 'active',
      quoteId: quoteId || null,
      leadId: leadId || null,
      createdBy: caller.uid,
      createdAt: FieldValue.serverTimestamp()
    });
    if (leadRef) {
      tx.update(leadRef, {
        contractId: ref.id, contractNo: allocated.formatted, updatedAt: FieldValue.serverTimestamp()
      });
      // A contract built on the quotation means the client took it.
      if (quote.status !== 'accepted') {
        tx.update(db.collection('quotes').doc(quoteId), {
          status: 'accepted', updatedAt: FieldValue.serverTimestamp()
        });
      }
      leadActivity(tx, leadId, caller, {
        type: 'contract', contractId: ref.id, contractNo: allocated.formatted, quoteNo: quote.quoteNo || ''
      });
    }
    return allocated.formatted;
  });
  await mirrorPackage(ref.id);

  await writeAudit({
    action: 'contract.create', caller, targetId: ref.id,
    meta: { contractNo: number, clientId, value, quoteId: quoteId || null, leadId: leadId || null }
  });
  return { id: ref.id, contractNo: number };
});

/* ========================================================================== */
/* Quotations                                                                 */
/* ========================================================================== */

const QUOTE_STATUSES = ['draft', 'sent', 'accepted', 'rejected'];

/**
 * A price quotation: what the agency offers to do and for how much, before
 * there is a contract. It may go to someone who is not a client yet, so the
 * client is either picked from the list or simply named.
 *
 * Numbered here, like invoices, so two people quoting at once never print
 * the same number.
 */
exports.saveQuote = onCall(opts, async (request) => {
  const caller = requireAuth(request);

  const data = request.data || {};
  const quoteId = str(data.quoteId, { max: 128, required: false, field: 'عرض السعر' });

  // A quotation issued from a sales deal is tied to its lead, which lets the
  // salesperson working the deal issue and edit it without finance rights.
  const leadId = str(data.leadId, { max: 128, required: false, field: 'العميل المحتمل' });
  const lead = leadId ? await readLead(leadId) : null;
  const viaLead = !has(caller, 'finance.manage');
  if (viaLead && !(lead && canWorkLead(caller, lead))) deny();

  const clientId = str(data.clientId, { max: 128, required: false, field: 'العميل' });
  let clientName = str(data.clientName, { max: 200, required: false, field: 'اسم العميل' });
  const issueDate = str(data.issueDate, { max: 10, required: true, field: 'تاريخ العرض' });
  const validUntil = str(data.validUntil, { max: 10, required: false, field: 'صالح حتى' });
  assert(!validUntil || new Date(validUntil) >= new Date(issueDate),
    'تاريخ انتهاء العرض يجب أن يكون بعد تاريخه.');

  const status = str(data.status, { max: 20, required: false, field: 'الحالة' }) || 'draft';
  assert(QUOTE_STATUSES.includes(status), 'حالة العرض غير صالحة.');

  const lineList = (value, { max, each, field }) =>
    (Array.isArray(value) ? value : [])
      .slice(0, max)
      .map((s) => str(s, { max: each, required: false, field }))
      .filter(Boolean);

  const items = Array.isArray(data.items) ? data.items : [];
  assert(items.length > 0, 'أضف بنداً واحداً على الأقل للعرض المالي.');
  assert(items.length <= 50, 'عدد البنود كبير جداً.');
  const lines = items.map((item, index) => {
    const description = str(item.description, {
      max: 300, required: true, field: `وصف البند ${index + 1}`
    });
    const quantity = Number(item.quantity);
    assert(Number.isFinite(quantity) && quantity > 0, `كمية البند ${index + 1} غير صالحة.`);
    const unitPrice = money(item.unitPrice, { field: `سعر البند ${index + 1}` });
    return { description, quantity, unitPrice, total: Math.round(quantity * unitPrice) };
  });

  const subtotal = lines.reduce((sum, l) => sum + l.total, 0);
  const discount = money(data.discount, { field: 'الخصم', required: false });
  assert(discount <= subtotal, 'الخصم أكبر من قيمة العرض.');
  const total = subtotal - discount;
  assert(total > 0, 'إجمالي العرض يجب أن يكون أكبر من صفر.');

  if (clientId) {
    const clientSnap = await db.collection('clients').doc(clientId).get();
    assert(clientSnap.exists, 'العميل غير موجود.');
    clientName = clientSnap.data().name || clientName;
  }
  assert(clientName, 'اختر العميل أو اكتب اسمه.');

  const payload = {
    clientId: clientId || null,
    clientName,
    issueDate,
    validUntil: validUntil || null,
    subject: str(data.subject, { max: 300, required: false, field: 'الموضوع' }),
    intro: str(data.intro, { max: 2000, required: false, field: 'المقدمة' }),
    services: lineList(data.services, { max: 40, each: 300, field: 'الخدمة' }),
    billingNote: str(data.billingNote, { max: 300, required: false, field: 'ملخص العرض' }),
    items: lines,
    subtotal,
    discount,
    total,
    currency: 'JOD',
    terms: lineList(data.terms, { max: 30, each: 500, field: 'الشرط' }),
    status,
    updatedAt: FieldValue.serverTimestamp()
  };

  if (quoteId) {
    const ref = db.collection('quotes').doc(quoteId);
    const snap = await ref.get();
    assert(snap.exists, 'عرض السعر غير موجود.');
    // Through a deal, only that deal's own quotation. Its link is never moved.
    if (viaLead && snap.data().leadId !== leadId) deny();
    await ref.update(payload);
    await writeAudit({ action: 'quote.update', caller, targetId: quoteId, meta: { total } });
    return { id: quoteId, quoteNo: snap.data().quoteNo };
  }

  const ref = db.collection('quotes').doc();
  const number = await db.runTransaction(async (tx) => {
    const allocated = await nextNumber(tx, 'quotes', 'QT');
    tx.set(ref, {
      ...payload,
      quoteNo: allocated.formatted,
      quoteSeq: allocated.value,
      leadId: leadId || null,
      createdBy: caller.uid,
      createdAt: FieldValue.serverTimestamp()
    });
    if (leadId) {
      tx.update(db.collection('leads').doc(leadId), {
        quoteId: ref.id, quoteNo: allocated.formatted, updatedAt: FieldValue.serverTimestamp()
      });
      leadActivity(tx, leadId, caller, { type: 'quote', quoteId: ref.id, quoteNo: allocated.formatted });
    }
    return allocated.formatted;
  });

  await writeAudit({
    action: 'quote.create', caller, targetId: ref.id,
    meta: { quoteNo: number, clientId: clientId || null, leadId: leadId || null, total }
  });
  return { id: ref.id, quoteNo: number };
});

/** Mark a quotation sent, accepted or rejected without reopening it. */
exports.setQuoteStatus = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'finance.manage');

  const data = request.data || {};
  const quoteId = str(data.quoteId, { max: 128, required: true, field: 'عرض السعر' });
  const status = str(data.status, { max: 20, required: true, field: 'الحالة' });
  assert(QUOTE_STATUSES.includes(status), 'حالة العرض غير صالحة.');

  const ref = db.collection('quotes').doc(quoteId);
  const snap = await ref.get();
  assert(snap.exists, 'عرض السعر غير موجود.');
  await ref.update({ status, updatedAt: FieldValue.serverTimestamp() });
  await writeAudit({ action: 'quote.status', caller, targetId: quoteId, meta: { status } });
  return { id: quoteId, status };
});

/* ========================================================================== */
/* Saved papers: deleting a quotation or a contract                           */
/* ========================================================================== */

/**
 * A quotation can be removed while it is a draft or after it was rejected. One
 * that was sent or accepted is part of the client's record and stays.
 *
 * A contract can be removed only while no invoice refers to it, so no invoice
 * is left pointing at a contract that no longer exists. Invoices are not
 * removable at all: cancelInvoice keeps them on the books.
 */
exports.deleteQuote = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'papers.delete');

  const quoteId = str(request.data?.quoteId, { max: 128, required: true, field: 'عرض السعر' });
  const quoteRef = db.collection('quotes').doc(quoteId);

  let quoteNo = '';
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(quoteRef);
    if (!snap.exists) throw new HttpsError('not-found', 'عرض السعر غير موجود.');
    const quote = snap.data();
    if (!['draft', 'rejected'].includes(quote.status)) {
      throw new HttpsError(
        'failed-precondition',
        'لا يُحذف عرض سعر أُرسل للعميل أو قُبل. يمكن حذف المسودات والعروض المرفوضة فقط.'
      );
    }
    quoteNo = quote.quoteNo || '';
    // The deal it was issued from stops pointing at it, so it can issue another.
    const leadRef = quote.leadId ? db.collection('leads').doc(quote.leadId) : null;
    const lead = leadRef ? await tx.get(leadRef) : null;
    tx.delete(quoteRef);
    if (lead?.exists && lead.data().quoteId === quoteId) {
      tx.update(leadRef, {
        quoteId: FieldValue.delete(), quoteNo: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()
      });
    }
  });

  await writeAudit({ action: 'quote.delete', caller, targetId: quoteId, meta: { quoteNo } });
  return { ok: true };
});

exports.deleteContract = onCall(opts, async (request) => {
  const caller = requireAuth(request);
  requirePermission(caller, 'papers.delete');

  const contractId = str(request.data?.contractId, { max: 128, required: true, field: 'العقد' });
  const contractRef = db.collection('contracts').doc(contractId);

  const snap = await contractRef.get();
  if (!snap.exists) throw new HttpsError('not-found', 'العقد غير موجود.');

  const linked = await db.collection('invoices').where('contractId', '==', contractId).limit(1).get();
  if (!linked.empty) {
    throw new HttpsError(
      'failed-precondition',
      'العقد مرتبط بفواتير، ولا يُحذف حتى تبقى سجلات الفواتير متطابقة.'
    );
  }

  const contractNo = snap.data().contractNo || '';
  await db.recursiveDelete(contractRef);

  // The deal it was issued from stops pointing at it, so it can issue another.
  const leadId = snap.data().leadId;
  if (leadId) {
    const leadRef = db.collection('leads').doc(leadId);
    await db.runTransaction(async (tx) => {
      const lead = await tx.get(leadRef);
      if (lead.exists && lead.data().contractId === contractId) {
        tx.update(leadRef, {
          contractId: FieldValue.delete(), contractNo: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()
        });
      }
    });
  }

  await writeAudit({ action: 'contract.delete', caller, targetId: contractId, meta: { contractNo } });
  return { ok: true };
});
