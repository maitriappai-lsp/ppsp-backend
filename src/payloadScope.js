// ---------------------------------------------------------------------------
// What each person's app is sent by GET /api/db (and by the other read routes).
//
//   Admin / Programme Admin  -> everything.
//   Facilitator / Audit Facilitator -> reference data that every screen needs
//     (beneficiaries, locations, materials, books, content, settings) plus only
//     their OWN working records. Concretely a facilitator does not receive:
//       - other staff members' contact details (phone, address, blood group,
//         emergency contact, contract dates): other people appear as id, name,
//         role and active only;
//       - other facilitators' attendance, DSRs, uploads, approvals, leave;
//       - students (names, parent contacts) and stock of beneficiaries they have
//         nothing to do with;
//       - the admin-only tables (exception ticks, the old overrides log).
//     An Audit Facilitator also receives all audits, the audit checklist and all
//     allocations, because the audit screens work across beneficiaries.
//
// A beneficiary is "relevant" to a facilitator when it is one they are allocated
// to, or they signed in there in the last 60 days, or they filed a DSR there, or
// they have an approval (override) for it. Students are sent for those, which is
// what the DSR and Update screens need.
//
// This is a pure function of the data and the person, so it can be tested without a
// database. The same rules decide what GET /api/<table> and the table exports return.
// ---------------------------------------------------------------------------
const { isAdminLike } = require('./roles');

const STAFF_PUBLIC_FIELDS = ['id', 'name', 'role', 'active'];
const RECENT_ATTENDANCE_DAYS = 60;

const pick = (obj, fields) => Object.fromEntries(fields.filter((f) => f in obj).map((f) => [f, obj[f]]));

function isoDaysAgo(todayIso, days) {
  const d = new Date(`${todayIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// payload: { tableKey: rows[] ... } as built by dataCache; user: { sub, role }.
function scopeForUser(payload, user, todayIso = new Date().toISOString().slice(0, 10)) {
  if (isAdminLike(user?.role)) return payload;

  const me = user.sub;
  const isAuditor = user.role === 'Audit Facilitator';
  const rows = (key) => payload[key] || [];

  const myAllocations = rows('allocations').filter((a) => a.resource1Id === me || a.resource2Id === me);
  const allocatedBeneficiaries = new Set(myAllocations.filter((a) => a.active !== false).map((a) => a.beneficiaryId));

  const myAttendance = rows('attendance').filter((a) => a.facilitatorId === me);
  const myDsr = rows('dsr').filter((d) => d.resourceId === me);
  const myOverrides = rows('dsrOverrides').filter((o) => o.resourceId === me);

  const since = isoDaysAgo(todayIso, RECENT_ATTENDANCE_DAYS);
  const relevant = new Set(allocatedBeneficiaries);
  myAttendance.forEach((a) => a.beneficiaryId && String(a.date || '') >= since && relevant.add(a.beneficiaryId));
  myDsr.forEach((d) => d.beneficiaryId && relevant.add(d.beneficiaryId));
  myOverrides.forEach((o) => o.beneficiaryId && relevant.add(o.beneficiaryId));

  const myDsrIds = new Set(myDsr.map((d) => d.id));
  const myDsrLines = rows('dsrDetail').filter((l) => myDsrIds.has(l.dsrId));
  const myLineIds = new Set(myDsrLines.map((l) => l.id));

  return {
    ...payload,
    resources: rows('resources').map((r) => (r.id === me ? r : pick(r, STAFF_PUBLIC_FIELDS))),
    allocations: isAuditor ? rows('allocations') : myAllocations,
    studentMaster: rows('studentMaster').filter((s) => relevant.has(s.beneficiaryId)),
    stockUpdate: rows('stockUpdate').filter((r) => allocatedBeneficiaries.has(r.beneficiaryId)),
    bookUpdate: rows('bookUpdate').filter((r) => allocatedBeneficiaries.has(r.beneficiaryId)),
    attendance: myAttendance,
    dsr: myDsr,
    dsrDetail: myDsrLines,
    dsrDetailStudents: rows('dsrDetailStudents').filter((x) => myLineIds.has(x.dsrDetailId)),
    dsrOverrides: myOverrides,
    uploads: rows('uploads').filter((u) => u.facilitatorId === me),
    leaveRequests: rows('leaveRequests').filter((r) => r.resourceId === me),
    audits: isAuditor ? rows('audits') : [],
    auditDetail: isAuditor ? rows('auditDetail') : [],
    auditCategories: isAuditor ? rows('auditCategories') : [],
    overrides: [],
    exceptionReviews: [],
  };
}

module.exports = { scopeForUser, STAFF_PUBLIC_FIELDS, RECENT_ATTENDANCE_DAYS };
