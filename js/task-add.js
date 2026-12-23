/**
 * Adding a task, and finishing a publish.
 *
 * A task is handed to a department, not to a person. The form asks for what
 * the agency actually decides when it books work — what kind of job it is,
 * for which client, on which day — and leaves the rest optional: a named
 * person to own it, and a note. Who did it is recorded when it is finished,
 * whoever in the department that turns out to be.
 *
 *   بوست   -> قسم التصميم   (red)
 *   مونتاج -> قسم المونتاج  (purple)
 *   تصوير  -> قسم التصوير   (yellow)
 *   نشر    -> إدارة الحسابات (green)
 *   تقني   -> قسم IT        (blue)
 *
 * Under the hood the department's current members are written into
 * `assignees`. That is what the security rules, the "my tasks" query and the
 * notifications already key on, so a department task reaches its people with
 * no new query and no new rule to read it.
 */

import { session } from './auth.js';
import { can, DEPARTMENT_META, membersOf, departmentsOf } from './permissions.js';
import { $, esc, attr, refreshIcons, avatarHTML } from './utils/dom.js';
import { toastSuccess, toastError, reportError } from './utils/toast.js';
import { openModal } from './utils/modal.js';
import { col, query, orderBy, limit, getMany, getDirectory } from './utils/api.js';
import { WORK_TYPES, TASK_TYPE_ORDER, PLATFORMS } from './utils/task-model.js';
import { dayKey, pluralAr } from './utils/format.js';
import { sanitizeText, sanitizeMultiline } from './utils/sanitize.js';
import { mountCalendar, dayLabel, shiftKey } from './utils/datepicker.js';
import { dropdown } from './app.js';
import { createTask } from './tasks.js';

/**
 * What the last task was, so the next one starts there. A morning is spent
 * booking one client's month or one kind of work, and re-picking the same
 * two things before every line is the friction this form exists to remove.
 */
const memory = { type: 'design', clientId: '' };

/** The day a key falls on, at the end of it: due by the close of that day. */
const endOfDayKey = (key) => (key ? new Date(`${key}T23:59:00`) : null);

/**
 * Who a kind of work goes to. Most types go to their whole department.
 * Website work goes to the people who hold its title (the WordPress
 * developers), and to the whole department only while nobody holds it.
 */
export function teamFor(typeKey, directory = []) {
  const t = WORK_TYPES[typeKey] || WORK_TYPES.design;
  if (t.role) {
    const holders = directory.filter((u) => u.status !== 'disabled' && (u.roles || []).includes(t.role));
    if (holders.length) return holders;
  }
  return membersOf(t.dept, directory);
}

/** The name of whoever `teamFor` found: "مطوّر ورد بريس", or the department. */
function teamName(typeKey, members) {
  const t = WORK_TYPES[typeKey] || WORK_TYPES.design;
  const byTitle = t.role && members.some((u) => (u.roles || []).includes(t.role));
  return byTitle ? t.team : (DEPARTMENT_META[t.dept]?.ar || '');
}

/**
 * The title a task gets when nobody writes one: its kind and its client, the
 * two things anyone scanning a week needs to read off the row.
 */
function autoTitle(type, client, notes) {
  if (client) return `${type.long} — ${client.name}`;
  const firstLine = String(notes || '').split('\n')[0].trim();
  return firstLine ? firstLine.slice(0, 120) : type.long;
}

/**
 * Open the add-task dialog.
 *
 * @param {object}  [options]
 * @param {string}  [options.day]       "YYYY-MM-DD" to start on, or 'undated'
 * @param {string}  [options.type]      work type key to start on
 * @param {string}  [options.clientId]  client to start on
 * @param {boolean} [options.personal]  a personal task for the signed-in user
 * @param {object}  [options.defaults]  a draft (from the assistant) to start from
 */
export async function openNewTaskDialog(options = {}) {
  const defaults = options.defaults || {};
  const canAssign = can(session.claims, 'tasks.assign') || can(session.claims, 'tasks.create');
  const personal = options.personal ?? !canAssign;

  const [directory, clients] = await Promise.all([
    getDirectory().catch(() => []),
    can(session.claims, 'clients.view')
      ? getMany(query(col('clients'), orderBy('name'), limit(300))).catch(() => [])
      : Promise.resolve([])
  ]);
  const people = Object.fromEntries(directory.map((u) => [u.id, u]));

  // A draft that names a person but no type is that person's kind of work.
  let type = options.type || defaults.workType || null;
  let responsibleId = defaults.responsibleId || (defaults.assignees?.length === 1 ? defaults.assignees[0] : '');
  if (!type && responsibleId) {
    const person = people[responsibleId] || {};
    const dept = departmentsOf(person)[0];
    // A WordPress developer's work is website work; anyone else in their
    // department gets the department's own type.
    type = TASK_TYPE_ORDER.find((key) => WORK_TYPES[key].role && (person.roles || []).includes(WORK_TYPES[key].role))
      || TASK_TYPE_ORDER.find((key) => WORK_TYPES[key].dept === dept && !WORK_TYPES[key].role)
      || null;
  }
  if (!WORK_TYPES[type] || type === 'other') type = memory.type;

  let clientId = options.clientId ?? defaults.clientId ?? memory.clientId;
  if (clientId && !clients.some((c) => c.id === clientId)) clientId = '';

  let day = options.day === 'undated' ? null
    : (options.day || (defaults.dueAt ? String(defaults.dueAt).slice(0, 10) : dayKey()));
  let platforms = new Set(defaults.platforms || []);
  let added = 0;

  return openModal({
    title: personal ? 'مهمة شخصية جديدة' : 'مهمة جديدة',
    subtitle: personal ? 'تظهر لك وحدك ضمن مهامك' : 'تُسند إلى القسم، ويُسجَّل من أنجزها عند الإنهاء',
    bodyHTML: `
      <div class="nt">
        <div class="nt__block">
          <div class="nt__label">نوع المهمة</div>
          <div class="nt-types" role="radiogroup" aria-label="نوع المهمة">
            ${TASK_TYPE_ORDER.map((key) => {
              const t = WORK_TYPES[key];
              return `
                <button type="button" class="nt-type" role="radio" data-type="${attr(key)}"
                        style="--type:${t.color}">
                  <span class="nt-type__icon"><i data-lucide="${attr(t.icon)}"></i></span>
                  <span class="nt-type__name">${esc(t.ar)}</span>
                  <span class="nt-type__dept">${esc(t.teamShort || DEPARTMENT_META[t.dept]?.short || '')}</span>
                </button>`;
            }).join('')}
          </div>
        </div>

        ${clients.length ? `
        <div class="nt__block">
          <div class="nt__label">العميل</div>
          <button type="button" class="client-picker" id="nt-client"></button>
        </div>` : ''}

        <div class="nt__block">
          <div class="nt__label">التاريخ</div>
          <div class="nt-dates" id="nt-dates"></div>
          <div class="nt-cal" id="nt-cal" hidden></div>
        </div>

        <div class="nt__block" id="nt-platforms-block" hidden>
          <div class="nt__label">المنصات <span class="nt__opt">اختياري</span></div>
          <div class="chip-select" id="nt-platforms">
            ${Object.entries(PLATFORMS).map(([key, p]) => `
              <button type="button" class="chip-toggle" data-platform="${attr(key)}">${esc(p.ar)}</button>`).join('')}
          </div>
        </div>

        ${!personal ? `
        <div class="nt__block">
          <div class="nt__label">المسؤول <span class="nt__opt">اختياري</span></div>
          <button type="button" class="client-picker" id="nt-person"></button>
        </div>` : ''}

        ${defaults.title ? `
        <div class="nt__block">
          <label class="nt__label" for="nt-title">العنوان</label>
          <input class="input" id="nt-title" maxlength="200" value="${attr(defaults.title)}">
        </div>` : ''}

        <div class="nt__block">
          <label class="nt__label" for="nt-notes">الملاحظات <span class="nt__opt">اختياري</span></label>
          <textarea class="textarea" id="nt-notes" rows="3" maxlength="4000"
                    placeholder="تفاصيل، نص المنشور، أفكار…">${esc(defaults.description || '')}</textarea>
        </div>

        <div class="nt-summary" id="nt-summary" aria-live="polite"></div>
      </div>`,
    footerHTML: `
      <button class="btn btn--ghost" data-modal-close>إلغاء</button>
      <button class="btn btn--secondary" id="nt-add-more"><i data-lucide="copy-plus"></i> إضافة وأخرى</button>
      <button class="btn btn--primary" id="nt-add"><i data-lucide="plus"></i> إضافة المهمة</button>`,
    onMount: (api) => {
      const root = api.root;
      const typeButtons = [...root.querySelectorAll('[data-type]')];
      const clientBtn = api.$('#nt-client');
      const personBtn = api.$('#nt-person');
      const calHost = api.$('#nt-cal');
      let calendar = null;

      /* ------------------------------------------------------------ type */
      const paintType = () => {
        typeButtons.forEach((b) => {
          const on = b.dataset.type === type;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-checked', String(on));
        });
        api.$('#nt-platforms-block').hidden = type !== 'publish';
        root.querySelector('.nt').style.setProperty('--type', WORK_TYPES[type].color);
        paintPerson();
        paintSummary();
      };
      typeButtons.forEach((b) => b.addEventListener('click', () => { type = b.dataset.type; paintType(); }));

      /* ---------------------------------------------------------- client */
      const paintClient = () => {
        if (!clientBtn) return;
        const client = clients.find((c) => c.id === clientId);
        clientBtn.innerHTML = client
          ? `${avatarHTML({ name: client.name, photoURL: client.logoURL }, 'xs')}
             <span class="client-picker__name">${esc(client.name)}</span>
             <i data-lucide="chevron-down" class="client-picker__chevron"></i>`
          : `<span class="client-picker__placeholder"><i data-lucide="briefcase" class="icon-sm"></i> بدون عميل</span>
             <i data-lucide="chevron-down" class="client-picker__chevron"></i>`;
        refreshIcons(clientBtn);
      };
      clientBtn?.addEventListener('click', () => {
        const rows = [
          `<button type="button" class="dropdown__item" data-act="__none__">
             <i data-lucide="ban" class="icon-sm"></i> بدون عميل</button>`,
          // Ended and paused clients aren't offered for new work, unless
          // this task already belongs to one.
          ...clients.filter((c) => (c.status || 'active') === 'active' || c.id === clientId).map((c) => `
            <button type="button" class="dropdown__item" data-act="${attr(c.id)}">
              ${avatarHTML({ name: c.name, photoURL: c.logoURL }, 'xs')}
              <span class="truncate">${esc(c.name)}</span>
            </button>`)
        ].join('');
        dropdown(clientBtn, rows, (act, close) => {
          clientId = act === '__none__' ? '' : act;
          paintClient();
          paintSummary();
          close();
        });
      });

      /* ------------------------------------------------------------ date */
      const paintDates = () => {
        const today = dayKey();
        const quick = [
          { key: today, label: 'اليوم' },
          { key: shiftKey(today, 1), label: 'غداً' },
          { key: shiftKey(today, 2), label: 'بعد غد' }
        ];
        const custom = day && !quick.some((q) => q.key === day);
        api.$('#nt-dates').innerHTML = `
          ${quick.map((q) => `
            <button type="button" class="nt-date${q.key === day ? ' is-on' : ''}" data-day="${attr(q.key)}">
              ${esc(q.label)}</button>`).join('')}
          <button type="button" class="nt-date nt-date--cal${custom || !calHost.hidden ? ' is-on' : ''}"
                  id="nt-cal-toggle" aria-expanded="${!calHost.hidden}">
            <i data-lucide="calendar-days" class="icon-sm"></i>
            ${esc(custom ? dayLabel(day) : 'يوم آخر')}
          </button>
          <button type="button" class="nt-date nt-date--none${day ? '' : ' is-on'}" data-day="">بدون موعد</button>`;
        refreshIcons(api.$('#nt-dates'));
      };
      api.$('#nt-dates').addEventListener('click', (e) => {
        if (e.target.closest('#nt-cal-toggle')) {
          calHost.hidden = !calHost.hidden;
          if (!calHost.hidden && !calendar) {
            calendar = mountCalendar(calHost, {
              value: day || dayKey(),
              onPick: (key) => { day = key; paintDates(); paintSummary(); }
            });
          }
          paintDates();
          return;
        }
        const button = e.target.closest('[data-day]');
        if (!button) return;
        day = button.dataset.day || null;
        calHost.hidden = true;
        if (day) calendar?.set(day);
        paintDates();
        paintSummary();
      });

      /* ------------------------------------------------------- platforms */
      root.querySelectorAll('[data-platform]').forEach((chip) => {
        chip.classList.toggle('is-on', platforms.has(chip.dataset.platform));
        chip.addEventListener('click', () => {
          const key = chip.dataset.platform;
          if (platforms.has(key)) platforms.delete(key); else platforms.add(key);
          chip.classList.toggle('is-on', platforms.has(key));
        });
      });

      /* ---------------------------------------------------------- person */
      function paintPerson() {
        if (!personBtn) return;
        const person = people[responsibleId];
        personBtn.innerHTML = person
          ? `${avatarHTML(person, 'xs')}
             <span class="client-picker__name">${esc(person.displayName)}</span>
             <i data-lucide="chevron-down" class="client-picker__chevron"></i>`
          : `<span class="client-picker__placeholder"><i data-lucide="users" class="icon-sm"></i>
               القسم كاملاً — بدون مسؤول محدد</span>
             <i data-lucide="chevron-down" class="client-picker__chevron"></i>`;
        refreshIcons(personBtn);
      }
      personBtn?.addEventListener('click', () => {
        const members = teamFor(type, directory);
        const others = directory.filter((u) => u.status !== 'disabled' && !members.includes(u));
        const row = (u) => `
          <button type="button" class="dropdown__item" data-act="${attr(u.id)}">
            ${avatarHTML(u, 'xs')}<span class="truncate">${esc(u.displayName)}</span>
          </button>`;
        dropdown(personBtn, `
          <button type="button" class="dropdown__item" data-act="__none__">
            <i data-lucide="users" class="icon-sm"></i> القسم كاملاً</button>
          ${members.length ? `<div class="dropdown__header">${esc(teamName(type, members))}</div>
            ${members.map(row).join('')}` : ''}
          ${others.length ? `<div class="dropdown__header">باقي الفريق</div>${others.map(row).join('')}` : ''}`,
        (act, close) => {
          responsibleId = act === '__none__' ? '' : act;
          paintPerson();
          paintSummary();
          close();
        });
      });

      /* --------------------------------------------------------- summary */
      function paintSummary() {
        const host = api.$('#nt-summary');
        if (!host) return;
        const t = WORK_TYPES[type];
        const members = teamFor(type, directory);
        const team = teamName(type, members);
        const when = day ? dayLabel(day) : 'بدون موعد';
        if (personal) {
          host.innerHTML = `<i data-lucide="user" class="icon-sm"></i>
            <span>${esc(t.long)} · ${esc(when)} — لك وحدك</span>`;
        } else if (!members.length && !responsibleId) {
          host.innerHTML = `<i data-lucide="alert-triangle" class="icon-sm"></i>
            <span>لا يوجد موظفون في ${esc(team || 'هذا القسم')} بعد. حدّد أقسام الموظفين من ملفاتهم، أو اختر مسؤولاً.</span>`;
          host.classList.add('is-warn');
          refreshIcons(host);
          return;
        } else {
          host.innerHTML = `<i data-lucide="send" class="icon-sm"></i>
            <span>تُسند إلى <strong>${esc(team)}</strong>
            ${members.length ? `(${esc(pluralAr(members.length, 'موظف'))})` : ''} · ${esc(when)}</span>`;
        }
        host.classList.remove('is-warn');
        refreshIcons(host);
      }

      paintType();
      paintClient();
      paintDates();
      paintPerson();
      paintSummary();

      /* ------------------------------------------------------------- add */
      const add = async (again) => {
        const t = WORK_TYPES[type];
        const client = clients.find((c) => c.id === clientId) || null;
        const notes = sanitizeMultiline(api.$('#nt-notes').value, 4000);
        const title = sanitizeText(api.$('#nt-title')?.value || '', 200) || autoTitle(t, client, notes);

        const members = personal ? [] : teamFor(type, directory).map((u) => u.id);
        const assignees = personal
          ? [session.uid]
          : [...new Set([...members, ...(responsibleId ? [responsibleId] : [])])];

        const button = api.$(again ? '#nt-add-more' : '#nt-add');
        button.classList.add('is-loading');
        try {
          await createTask({
            title,
            description: notes,
            workType: type,
            department: t.dept,
            responsibleId: personal ? session.uid : (responsibleId || null),
            roleTags: t.role ? [t.role] : [],
            platforms: type === 'publish' ? [...platforms] : [],
            clientId: client?.id || null,
            clientName: client ? sanitizeText(client.name, 140) : null,
            status: personal ? 'new' : (assignees.length ? 'assigned' : 'new'),
            priority: defaults.priority || 'medium',
            assignees,
            dueAt: endOfDayKey(day),
            isPersonal: personal
          });
          memory.type = type;
          memory.clientId = clientId;
          added += 1;

          if (!again) {
            toastSuccess(added > 1 ? `أُضيفت ${pluralAr(added, 'مهمة')}.` : 'تمت إضافة المهمة.');
            api.close();
            return;
          }
          // Same type, client and day; a fresh note for the next one.
          api.$('#nt-notes').value = '';
          if (api.$('#nt-title')) api.$('#nt-title').value = '';
          toastSuccess(`أُضيفت ${pluralAr(added, 'مهمة')} — أضف التالية.`);
          api.$('#nt-notes').focus();
        } catch (err) {
          reportError(err, 'task-add');
        } finally {
          button.classList.remove('is-loading');
        }
      };
      api.$('#nt-add').addEventListener('click', () => add(false));
      api.$('#nt-add-more').addEventListener('click', () => add(true));
    }
  });
}

/* ========================================================================== */
/* One-line add                                                               */
/* ========================================================================== */

/**
 * Add a task from a single line — the quick bar on the home page.
 *
 * The same rules as the dialog: a team task goes to the department its type
 * belongs to (every member in `assignees`), a personal one to its author.
 * Whatever the line does not say falls back to the dialog's defaults.
 *
 * @param {object} fields
 * @param {string} fields.title
 * @param {string} fields.type      WORK_TYPES key
 * @param {string|null} fields.day  "YYYY-MM-DD", or null for no date
 * @param {string} [fields.priority]
 * @param {string} [fields.clientId]
 * @param {string} [fields.clientName]
 * @param {boolean} [fields.personal]
 */
export async function quickCreateTask({
  title, type = 'design', day = dayKey(), priority = 'medium',
  clientId = null, clientName = null, personal = false
}) {
  const t = WORK_TYPES[type] || WORK_TYPES.design;
  const directory = personal ? [] : await getDirectory().catch(() => []);
  const assignees = personal ? [session.uid] : teamFor(type, directory).map((u) => u.id);

  const created = await createTask({
    title: sanitizeText(title, 200) || t.long,
    workType: WORK_TYPES[type] ? type : 'design',
    department: t.dept,
    responsibleId: personal ? session.uid : null,
    roleTags: t.role ? [t.role] : [],
    platforms: [],
    clientId: clientId || null,
    clientName: clientName ? sanitizeText(clientName, 140) : null,
    status: personal ? 'new' : (assignees.length ? 'assigned' : 'new'),
    priority,
    assignees,
    dueAt: endOfDayKey(day),
    isPersonal: personal
  });
  memory.type = type;
  return { id: created.id, department: t.dept, members: assignees.length };
}

/* ========================================================================== */
/* Finishing a publish                                                        */
/* ========================================================================== */

/**
 * What went out, by the kind of task being finished:
 *
 *   نشر   posts (and the images in them) and videos, on social media
 *   موقع  products put up on the client's site or store, and development
 *         work done on the site itself
 *
 * Asked when the task is finished, because "done" with no number is not
 * something a client's package can be counted against: a post with five
 * images and a reel are different deliveries, and so are forty products
 * and one new page.
 */
const RECORD_FORMS = {
  publish: {
    title: 'تسجيل النشر',
    question: 'ما الذي نُشر؟',
    color: '#22C55E',
    kinds: [
      { key: 'post', icon: 'image', label: 'بوست', fields: [
        { key: 'posts', label: 'عدد المنشورات' },
        { key: 'images', label: 'عدد الصور في المنشورات',
          hint: 'مجموع الصور في كل ما نُشر (الكاروسيل يُحسب بعدد صوره).' }
      ] },
      { key: 'video', icon: 'video', label: 'فيديو', fields: [
        { key: 'videos', label: 'عدد الفيديوهات' }
      ] }
    ],
    check(r) {
      if (!r.posts && !r.videos) return 'اذكر عدد المنشورات أو الفيديوهات التي نُشرت.';
      if (r.posts && !r.images) return 'اذكر عدد الصور في المنشورات.';
      return '';
    }
  },
  web: {
    title: 'تسجيل العمل على الموقع',
    question: 'ما الذي تم على الموقع؟',
    color: WORK_TYPES.web.color,
    kinds: [
      { key: 'products', icon: 'package-plus', label: 'نشر منتجات', fields: [
        { key: 'products', label: 'عدد المنتجات المنشورة على الموقع' }
      ] },
      { key: 'dev', icon: 'code-2', label: 'تطوير الموقع', fields: [
        { key: 'webDev', label: 'عدد أعمال التطوير والتعديل',
          hint: 'كل إضافة أو تعديل على الموقع (صفحة، قسم، إصلاح…) يُحسب عملاً واحداً.' }
      ] }
    ],
    check(r) {
      return !r.products && !r.webDev ? 'اذكر عدد المنتجات المنشورة أو أعمال التطوير.' : '';
    }
  }
};

/**
 * Ask what a finished publish or website job put out.
 *
 * Resolves with the numbers ({ posts, images, videos } for a publish,
 * { products, webDev } for website work), or null if the person backs out —
 * in which case the task stays open.
 */
export function askPublishCounts(task) {
  const form = RECORD_FORMS[task?.workType] || RECORD_FORMS.publish;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const prev = task?.published || task?.expected || {};

    // Start on what was recorded before (a reopened task) or what the finished
    // design or edit said it holds, else the first kind.
    const kinds = new Set(form.kinds
      .filter((k) => k.fields.some((f) => Number(prev[f.key]) > 0))
      .map((k) => k.key));
    if (!kinds.size) kinds.add(form.kinds[0].key);

    openModal({
      title: form.title,
      // The modal puts its subtitle in as markup, and these are typed names.
      subtitle: esc(task?.clientName ? `للعميل ${task.clientName}` : (task?.title || '')),
      size: 'sm',
      bodyHTML: `
        <div class="pub" style="--pub:${form.color}">
          <div class="nt__label">${esc(form.question)}</div>
          <div class="pub-kinds">
            ${form.kinds.map((k) => `
              <button type="button" class="pub-kind" data-kind="${attr(k.key)}">
                <i data-lucide="${attr(k.icon)}"></i><span>${esc(k.label)}</span></button>`).join('')}
          </div>
          ${form.kinds.map((k) => `
            <div class="pub-fields" data-for="${attr(k.key)}">
              ${k.fields.map((f) => `
                <div class="field">
                  <label class="field__label" for="pub-${attr(f.key)}">${esc(f.label)}</label>
                  <input class="input ltr" id="pub-${attr(f.key)}" type="number" min="0" step="1"
                         inputmode="numeric" value="${attr(prev[f.key] ?? 1)}">
                  ${f.hint ? `<div class="field__hint">${esc(f.hint)}</div>` : ''}
                </div>`).join('')}
            </div>`).join('')}
        </div>`,
      footerHTML: `
        <button class="btn btn--ghost" data-modal-close>إلغاء</button>
        <button class="btn btn--success" id="pub-ok"><i data-lucide="check"></i> تأكيد الإنجاز</button>`,
      onClose: () => finish(null),
      onMount: (api) => {
        const paint = () => {
          api.root.querySelectorAll('[data-kind]').forEach((b) => b.classList.toggle('is-on', kinds.has(b.dataset.kind)));
          api.root.querySelectorAll('[data-for]').forEach((f) => { f.hidden = !kinds.has(f.dataset.for); });
        };
        api.root.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => {
          const k = b.dataset.kind;
          if (kinds.has(k) && kinds.size > 1) kinds.delete(k); else kinds.add(k);
          paint();
        }));
        paint();

        api.$('#pub-ok').addEventListener('click', () => {
          const result = {};
          for (const k of form.kinds) {
            for (const f of k.fields) {
              result[f.key] = kinds.has(k.key)
                ? Math.max(0, Math.floor(Number(api.$(`#pub-${f.key}`).value) || 0))
                : 0;
            }
          }
          const problem = form.check(result);
          if (problem) { toastError(problem); return; }
          finish(result);
          api.close();
        });
      }
    });
  });
}
