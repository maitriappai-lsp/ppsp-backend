// Roles on the server. A Programme Admin gets the admin screens and routes with
// a few limits, enforced here so they hold even if someone calls the API
// directly instead of using the app:
//   - resources, geo, beneficiaries: view only (no add / edit / delete / import)
//   - allocations, attendance, DSRs, audits: can be added and edited but not deleted
//     (a DSR's lines and an audit's answers can't be deleted separately either)
//   - system parameters: not available (writes stay Admin-only, see systemParameters.js)
//   - resetting passwords: Admin only (see auth.js)
const PROGRAMME_ADMIN = 'Programme Admin';

const isProgrammeAdmin = (role) => role === PROGRAMME_ADMIN;

// Gets the admin routes: the Admin and the Programme Admin.
const isAdminLike = (role) => role === 'Admin' || role === PROGRAMME_ADMIN;

const PROGRAMME_ADMIN_VIEW_ONLY = new Set(['resources', 'geo', 'beneficiaries']);
const PROGRAMME_ADMIN_NO_DELETE = new Set(['allocations', 'attendance', 'dsr', 'dsrDetail', 'audits', 'auditDetail']);

// Returns a message if a Programme Admin may not do this to this table, else null.
// (`table` is the client-side table name, e.g. 'allocations'.)
function programmeAdminBlock(role, method, table) {
  if (!isProgrammeAdmin(role)) return null;
  if (method !== 'GET' && PROGRAMME_ADMIN_VIEW_ONLY.has(table)) {
    return 'A Programme Admin can view this but not change it.';
  }
  if (method === 'DELETE' && PROGRAMME_ADMIN_NO_DELETE.has(table)) {
    return "A Programme Admin can't delete these records.";
  }
  return null;
}

module.exports = { PROGRAMME_ADMIN, isProgrammeAdmin, isAdminLike, PROGRAMME_ADMIN_VIEW_ONLY, programmeAdminBlock };
