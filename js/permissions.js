/**
 * Luma Agency — Roles & permissions (client side).
 *
 * IMPORTANT: everything here is for *rendering* decisions only. The browser
 * never decides what it is allowed to do — Security Rules and Cloud Functions
 * re-check the same claims server-side. Hiding a button is UX, not security.
 *
 * The short codes are what actually travels inside the Firebase Auth custom
 * claim (`token.perms`), because custom claims are capped at 1000 bytes.
 * functions/lib/permissions.js and firestore.rules use the identical codes.
 */

/* ----------------------------------------------------------------- roles */

export const JOB_ROLES = {
  graphic_designer: { ar: 'مصمم جرافيك',     en: 'Graphic Designer', color: '#EF4444', icon: 'palette' },
  account_manager:  { ar: 'أكاونت مانيجر',   en: 'Account Manager',  color: '#22C55E', icon: 'users-round', lead: true },
  wordpress:        { ar: 'مطوّر ورد بريس',  en: 'WordPress',        color: '#2563EB', icon: 'globe' },
  video_editor:     { ar: 'مونتير',          en: 'Video Editor',     color: '#8B5CF6', icon: 'clapperboard' },
  accountant:       { ar: 'محاسب',           en: 'Accountant',       color: '#0EA5E9', icon: 'calculator' },
  management:       { ar: 'إدارة',           en: 'Management',       color: '#111827', icon: 'building-2' },
  photographer:     { ar: 'مصور فوتوغرافي',  en: 'Photographer',     color: '#EAB308', icon: 'camera' },
  programmer:       { ar: 'مبرمج',           en: 'Programmer',       color: '#3B82F6', icon: 'code-2' },

  // No longer offered for new staff, but kept so the people who already carry
  // them still read correctly everywhere until their title is changed.
  it:               { ar: 'دعم تقني',        en: 'IT',               color: '#64748B', icon: 'cpu',       legacy: true },
  sales:            { ar: 'مبيعات',          en: 'Sales',            color: '#06B6D4', icon: 'handshake', legacy: true }
};

/** The titles offered when hiring, in the agency's own order. */
export const CURRENT_JOB_ROLES = Object.keys(JOB_ROLES).filter((key) => !JOB_ROLES[key].legacy);

/**
 * The titles a picker should show: the current ones, plus any retired title
 * the person still holds (so saving their profile never drops it silently).
 */
export function jobRoleChoices(held = []) {
  return [...CURRENT_JOB_ROLES, ...held.filter((key) => JOB_ROLES[key]?.legacy)];
}

/**
 * The account manager leads the team: they hand out the work, set its order
 * and keep an eye on everyone's load. Picking the title proposes the matching
 * permission set (it can still be changed before saving).
 */
export const ROLE_PRESET = {
  account_manager: 'account_manager',
  accountant: 'accountant'
};

/** Does this person lead the team (account manager)? Display only. */
export function isTeamLead(user = {}) {
  return (user.roles || []).some((role) => JOB_ROLES[role]?.lead);
}

/**
 * The agency's departments. Work is handed to a department, not to a person:
 * a post goes to design, a cut to editing, a shoot to photography and a
 * publish to account management, and whoever in that department does it is
 * recorded when it is finished.
 *
 * Someone can sit in more than one (a designer who also does IT), so a user
 * carries a `departments` array. The colour is the department's own and
 * matches the task type it receives (see WORK_TYPES in task-model.js).
 */
export const DEPARTMENT_META = {
  design:      { ar: 'قسم التصميم',    short: 'التصميم',        color: '#EF4444', icon: 'palette' },
  editing:     { ar: 'قسم المونتاج',   short: 'المونتاج',       color: '#8B5CF6', icon: 'clapperboard' },
  photography: { ar: 'قسم التصوير',    short: 'التصوير',        color: '#EAB308', icon: 'camera' },
  accounts:    { ar: 'إدارة الحسابات', short: 'إدارة الحسابات', color: '#22C55E', icon: 'at-sign' },
  it:          { ar: 'قسم البرمجة',    short: 'البرمجة',        color: '#3B82F6', icon: 'code-2' },
  sales:       { ar: 'المبيعات',       short: 'المبيعات',       color: '#06B6D4', icon: 'handshake' },
  admin:       { ar: 'الإدارة',        short: 'الإدارة',        color: '#94A3B8', icon: 'building-2' }
};

/** key -> Arabic name, the shape every select and badge already reads. */
export const DEPARTMENTS = Object.fromEntries(
  Object.entries(DEPARTMENT_META).map(([key, meta]) => [key, meta.ar])
);

/** The departments a task can be handed to — the ones that produce work. */
export const WORK_DEPARTMENTS = ['design', 'editing', 'photography', 'accounts', 'it'];

/**
 * Before departments were a list, everyone had one of six coarse ones. Those
 * still sit on older profiles, so they are read through this map rather than
 * migrated: nothing in the database has to change for the new names to show.
 */
const LEGACY_DEPARTMENTS = { creative: 'design', tech: 'it', media: 'photography' };

/** A job title implies its department when the profile names none. */
const ROLE_DEPARTMENT = {
  graphic_designer: 'design',
  video_editor: 'editing',
  photographer: 'photography',
  account_manager: 'accounts',
  wordpress: 'it',
  programmer: 'it',
  it: 'it',
  sales: 'sales',
  accountant: 'admin',
  management: 'admin'
};

/**
 * The departments a person belongs to.
 *
 * An explicit `departments` list wins. Without one, the job titles decide —
 * they are the more specific record — and the old single `department` is
 * the fallback for someone with no title that maps.
 */
export function departmentsOf(user = {}) {
  if (Array.isArray(user.departments) && user.departments.length) {
    return user.departments.filter((key) => DEPARTMENT_META[key]);
  }
  const found = new Set();
  for (const role of user.roles || []) {
    if (ROLE_DEPARTMENT[role]) found.add(ROLE_DEPARTMENT[role]);
  }
  if (!found.size) {
    const legacy = LEGACY_DEPARTMENTS[user.department] || user.department;
    if (DEPARTMENT_META[legacy]) found.add(legacy);
  }
  return [...found];
}

/** "قسم التصميم + قسم IT", or the fallback when there is none. */
export function departmentsLabel(user = {}, fallback = '—') {
  const keys = departmentsOf(user);
  return keys.length ? keys.map((key) => DEPARTMENT_META[key].ar).join(' + ') : fallback;
}

/** Everyone active in a department, for handing a task to it. */
export function membersOf(department, directory = []) {
  return directory.filter((user) =>
    user.status !== 'disabled' && departmentsOf(user).includes(department));
}

/** A small coloured badge naming a department. Labels are fixed strings. */
export function departmentBadge(key, { short = false } = {}) {
  const meta = DEPARTMENT_META[key];
  if (!meta) return '';
  return `<span class="dept-badge" style="--dept:${meta.color}">`
    + `<span class="dept-badge__dot"></span>${short ? meta.short : meta.ar}</span>`;
}

/* ----------------------------------------------------------- permissions */

/** name -> { code, ar, group } */
export const PERMISSIONS = {
  'dashboard.viewCompany':  { code: 'dvc', ar: 'عرض لوحة الشركة الكاملة',           group: 'dashboard' },
  'dashboard.viewTeam':     { code: 'dvt', ar: 'عرض لوحة الفريق',                   group: 'dashboard' },

  'employees.view':         { code: 'ev',  ar: 'عرض الموظفين',                      group: 'employees' },
  'employees.create':       { code: 'ec',  ar: 'إنشاء حسابات الموظفين',             group: 'employees' },
  'employees.edit':         { code: 'ee',  ar: 'تعديل بيانات الموظفين',             group: 'employees' },
  'employees.delete':       { code: 'ex',  ar: 'تعطيل / حذف الموظفين',              group: 'employees' },
  'employees.viewSalary':   { code: 'evs', ar: 'عرض الرواتب',                       group: 'employees' },
  'employees.editSalary':   { code: 'ees', ar: 'تعديل الرواتب',                     group: 'employees' },
  'employees.viewBanking':  { code: 'evb', ar: 'عرض البيانات البنكية (IBAN/CliQ)',  group: 'employees' },

  'clients.view':           { code: 'cv',  ar: 'عرض العملاء',                       group: 'clients' },
  'clients.create':         { code: 'cc',  ar: 'إضافة عملاء',                       group: 'clients' },
  'clients.edit':           { code: 'ce',  ar: 'تعديل بيانات العملاء',              group: 'clients' },
  'clients.delete':         { code: 'cx',  ar: 'حذف العملاء نهائياً',               group: 'clients' },
  'clients.viewCredentials':{ code: 'cvc', ar: 'الوصول إلى خزنة بيانات الدخول',     group: 'clients' },

  // A salesperson works their own leads; a sales manager sees and steers all of
  // them. Turning a won lead into a client additionally needs `clients.create`.
  'sales.view':             { code: 'slv', ar: 'المبيعات: متابعة عملائه المحتملين',   group: 'sales' },
  'sales.manage':           { code: 'slm', ar: 'المبيعات: إدارة كل العملاء المحتملين', group: 'sales' },

  'tasks.create':           { code: 'tc',  ar: 'إنشاء المهام',                      group: 'tasks' },
  'tasks.assign':           { code: 'ta',  ar: 'إسناد المهام للموظفين',             group: 'tasks' },
  'tasks.editAll':          { code: 'te',  ar: 'تعديل جميع المهام',                 group: 'tasks' },
  'tasks.delete':           { code: 'tx',  ar: 'حذف المهام',                        group: 'tasks' },
  'tasks.ai':               { code: 'tai', ar: 'استخدام المساعد الذكي في المهام',    group: 'tasks' },
  'knowledge.view':         { code: 'kv',  ar: 'عرض قاعدة المعرفة',                group: 'tasks' },
  'knowledge.manage':       { code: 'km',  ar: 'إضافة وحذف ملاحظات المعرفة',    group: 'tasks' },

  'requests.approve':       { code: 'ra',  ar: 'اعتماد أو رفض الطلبات',             group: 'requests' },
  'chat.manage':            { code: 'cm',  ar: 'إدارة الدردشة والمجموعات',          group: 'chat' },

  'reports.view':           { code: 'rv',  ar: 'عرض التقارير',                      group: 'reports' },
  'reports.export':         { code: 'rx',  ar: 'تصدير التقارير',                    group: 'reports' },

  'finance.view':           { code: 'fv',  ar: 'عرض القسم المالي',                  group: 'finance' },
  'finance.manage':         { code: 'fm',  ar: 'إدارة العقود والفواتير والسندات',   group: 'finance' },
  'finance.void':           { code: 'fx',  ar: 'إلغاء الفواتير والسندات',           group: 'finance' },
  'finance.approve':        { code: 'fa',  ar: 'اعتماد المصاريف',                    group: 'finance' },
  'finance.ai':             { code: 'fai', ar: 'استخدام المساعد المالي الذكي',       group: 'finance' },
  'finance.treasury':       { code: 'ft',  ar: 'إدارة الصندوق والبنوك',              group: 'finance' },
  'finance.payroll':        { code: 'fp',  ar: 'إعداد وصرف كشوف الرواتب',            group: 'finance' },

  'documents.view':         { code: 'dv',  ar: 'عرض المستندات والطلبات',            group: 'documents' },
  'papers.view':            { code: 'pv',  ar: 'عرض الأوراق الرسمية وإنشاؤها',       group: 'documents' },
  'papers.delete':          { code: 'pd',  ar: 'حذف الأوراق الرسمية',                group: 'documents' },

  'announcements.manage':   { code: 'am',  ar: 'نشر الإعلانات للموظفين',              group: 'announcements' },
  'settings.manage':        { code: 'sm',  ar: 'إدارة إعدادات النظام',              group: 'settings' }
};

export const PERMISSION_GROUPS = {
  dashboard: 'لوحة التحكم',
  employees: 'الموظفون',
  clients:   'العملاء',
  sales:     'المبيعات',
  tasks:     'المهام',
  requests:  'الطلبات',
  chat:      'الدردشة',
  reports:   'التقارير',
  finance:   'المالية',
  documents: 'المستندات',
  announcements: 'الإعلانات',
  settings:  'الإعدادات'
};

/** code -> permission name (reverse index). */
export const CODE_TO_PERM = Object.fromEntries(
  Object.entries(PERMISSIONS).map(([name, meta]) => [meta.code, name])
);

export const ALL_PERMISSION_NAMES = Object.keys(PERMISSIONS);
export const ALL_PERMISSION_CODES = Object.values(PERMISSIONS).map((p) => p.code);

/* -------------------------------------------------------- preset bundles */

/** Ready-made permission sets offered when creating an employee. */
export const PERMISSION_PRESETS = {
  admin: {
    ar: 'مدير النظام',
    role: 'admin',
    perms: ALL_PERMISSION_NAMES
  },
  account_manager: {
    ar: 'أكاونت مانيجر — مسؤول الفريق',
    role: 'manager',
    perms: [
      'dashboard.viewCompany', 'dashboard.viewTeam',
      'employees.view', 'employees.create', 'employees.edit',
      'clients.view', 'clients.create', 'clients.edit', 'clients.viewCredentials',
      'sales.view', 'sales.manage',
      'tasks.create', 'tasks.assign', 'tasks.editAll', 'tasks.delete', 'tasks.ai', 'knowledge.view', 'knowledge.manage',
      'announcements.manage',
      'requests.approve', 'chat.manage', 'reports.view', 'reports.export',
      'documents.view', 'papers.view'
    ]
  },
  accountant: {
    ar: 'محاسب',
    role: 'manager',
    perms: [
      // The finance section, plus the client and contract data it bills against.
      // No employee-salary access: that is a separate permission the manager
      // grants deliberately, not something the role carries by default.
      'finance.view', 'finance.manage', 'finance.void', 'finance.ai',
      'finance.treasury', 'finance.payroll',
      'clients.view', 'clients.edit',
      'employees.view',
      'reports.view', 'reports.export',
      'requests.approve',
      'documents.view', 'papers.view', 'papers.delete'
    ]
  },
  team_lead: {
    ar: 'مسؤول فريق',
    role: 'manager',
    perms: [
      'dashboard.viewTeam', 'employees.view', 'clients.view',
      'tasks.create', 'tasks.assign', 'tasks.editAll', 'tasks.ai', 'knowledge.view', 'knowledge.manage', 'reports.view',
      'announcements.manage', 'documents.view'
    ]
  },
  sales: {
    ar: 'مبيعات',
    role: 'employee',
    // Their own leads, start to finish — including turning a won deal into a
    // client, which is why `clients.create` rides along.
    perms: ['sales.view', 'clients.view', 'clients.create', 'tasks.ai', 'knowledge.view', 'documents.view']
  },
  employee: {
    ar: 'موظف',
    role: 'employee',
    // The task assistant is granted by default — it helps an employee do the
    // work in front of them — but stays a permission so it can be revoked
    // per person if the spend needs reining in.
    perms: ['clients.view', 'tasks.ai', 'knowledge.view', 'documents.view']
  }
};

export const ROLE_LABELS = {
  admin: 'مدير النظام',
  manager: 'مدير',
  employee: 'موظف'
};

/* ---------------------------------------------------------- conversions */

export function permsToCodes(names = []) {
  return names.map((n) => PERMISSIONS[n]?.code).filter(Boolean);
}

export function codesToPerms(codes = []) {
  return codes.map((c) => CODE_TO_PERM[c]).filter(Boolean);
}

export function permLabel(name) {
  return PERMISSIONS[name]?.ar || name;
}

export function roleLabel(roleKey) {
  return JOB_ROLES[roleKey]?.ar || roleKey;
}

export function rolesLabel(roles = []) {
  return roles.map(roleLabel).join(' + ') || '—';
}

/* -------------------------------------------------------- runtime checks */

/**
 * Permission gate used across the UI.
 * @param {{role?:string, perms?:string[]}} claims decoded custom claims
 * @param {string} permission full permission name, e.g. 'tasks.create'
 */
export function can(claims, permission) {
  if (!claims) return false;
  if (claims.role === 'admin') return true;             // admin holds everything
  if (claims.status && claims.status !== 'active') return false;
  const code = PERMISSIONS[permission]?.code;
  if (!code) return false;
  return Array.isArray(claims.perms) && claims.perms.includes(code);
}

export function canAny(claims, permissions = []) {
  return permissions.some((p) => can(claims, p));
}

export function canAll(claims, permissions = []) {
  return permissions.every((p) => can(claims, p));
}

export function isAdmin(claims) {
  return claims?.role === 'admin';
}

export function isManager(claims) {
  return claims?.role === 'admin' || claims?.role === 'manager';
}

/* --------------------------------------------------------- navigation */

/**
 * Sidebar definition. `perm` (any-of) decides whether the item is rendered.
 * Items with no `perm` are visible to every active employee.
 */
export const NAV_ITEMS = [
  { id: 'home',        route: '#/',           labelKey: 'nav.home',        icon: 'layout-dashboard' },
  { id: 'ai',          route: '#/ai',         labelKey: 'nav.ai',          icon: 'sparkles',
    perm: ['tasks.ai'] },
  { id: 'my-tasks',    route: '#/my-tasks',   labelKey: 'nav.myTasks',     icon: 'check-square' },
  { id: 'calendar',    route: '#/calendar',   labelKey: 'nav.calendar',    icon: 'calendar-days' },
  { id: 'publishing',  route: '#/publishing', labelKey: 'nav.publishing',  icon: 'calendar-range' },
  { id: 'team',        route: '#/team',       labelKey: 'nav.team',        icon: 'users' },
  { id: 'employees',   route: '#/employees',  labelKey: 'nav.employees',   icon: 'id-card',
    perm: ['employees.view'] },
  { id: 'clients',     route: '#/clients',    labelKey: 'nav.clients',     icon: 'briefcase',
    perm: ['clients.view'] },
  { id: 'sales',       route: '#/sales',      labelKey: 'nav.sales',       icon: 'handshake',
    perm: ['sales.view', 'sales.manage'] },
  { id: 'finance',     route: '#/finance',    labelKey: 'nav.finance',     icon: 'receipt',
    perm: ['finance.view'] },
  { id: 'documents',   route: '#/documents',  labelKey: 'nav.documents',   icon: 'file-text',
    perm: ['documents.view', 'papers.view'] },
  { id: 'chat',        route: '#/chat',       labelKey: 'nav.chat',        icon: 'message-circle' },
  { id: 'knowledge',   route: '#/knowledge',  labelKey: 'nav.knowledge',   icon: 'book-open',
    perm: ['knowledge.view'] },
  { id: 'reports',     route: '#/reports',    labelKey: 'nav.reports',     icon: 'bar-chart-3',
    perm: ['reports.view'] },
  { id: 'notifications', route: '#/notifications', labelKey: 'nav.notifications', icon: 'bell' },
  { id: 'settings',    route: '#/settings',   labelKey: 'nav.settings',    icon: 'settings' }
];

export function visibleNavItems(claims) {
  return NAV_ITEMS.filter((item) => !item.perm || canAny(claims, item.perm));
}
