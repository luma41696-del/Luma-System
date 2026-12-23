/**
 * Which departments a person belongs to, on the server.
 *
 * The same reading as departmentsOf() in js/permissions.js, so a task handed
 * to a department from here reaches the people it would have reached from the
 * add-task dialog. Change one, change the other.
 */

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

/** The six coarse departments older profiles still carry. */
const LEGACY_DEPARTMENTS = { creative: 'design', tech: 'it', media: 'photography' };

function departmentsOf(user = {}) {
  if (Array.isArray(user.departments) && user.departments.length) return user.departments;
  const found = [...new Set((user.roles || []).map((role) => ROLE_DEPARTMENT[role]).filter(Boolean))];
  if (found.length) return found;
  const legacy = LEGACY_DEPARTMENTS[user.department] || user.department;
  return legacy ? [legacy] : [];
}

module.exports = { departmentsOf };
