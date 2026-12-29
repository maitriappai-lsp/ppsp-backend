// ---------------------------------------------------------------------------
// Real Excel export -- replaces the "Export to Excel" alert that used to
// just say what it would do without doing it. Builds an actual .xlsx
// workbook server-side with exceljs and returns it as base64 in a JSON
// response (simpler and more reliable from Expo/React Native than handling
// a raw binary response body), which the client writes to a temp file and
// hands to the OS share sheet.
// ---------------------------------------------------------------------------
const express = require('express');
const ExcelJS = require('exceljs');
const pool = require('../db');
const { rowToRecord } = require('../caseConvert');
const { TABLES: GENERIC_TABLES } = require('./tables');
const { isAdminLike } = require('../roles');

const router = express.Router();

const EXPORTS = {
  attendance: {
    sheetName: 'Attendance',
    columns: [
      { header: 'Date', key: 'date', width: 12 },
      { header: 'Facilitator', key: 'facilitator', width: 22 },
      { header: 'School', key: 'school', width: 20 },
      { header: 'Class', key: 'klass', width: 10 },
      { header: 'Section', key: 'section', width: 10 },
      { header: 'Time In', key: 'time_in', width: 12 },
      { header: 'Time Out', key: 'time_out', width: 12 },
      { header: 'Students Present', key: 'students_present', width: 16 },
      { header: 'Geofence Verified', key: 'geo_verified', width: 16 },
    ],
    query: `
      SELECT a.date, r.name AS facilitator, b.school, b.class AS klass, b.section,
             a.time_in, a.time_out, a.students_present, a.geo_verified
      FROM attendance a
      LEFT JOIN resources r ON r.id = a.facilitator_id
      LEFT JOIN beneficiaries b ON b.id = a.beneficiary_id
      WHERE a.date >= $1 AND a.date <= $2 AND ($3::text IS NULL OR a.facilitator_id = $3)
        AND ($4::text[] IS NULL OR a.id = ANY($4::text[]))
      ORDER BY a.date DESC
    `,
  },
  uploads: {
    sheetName: 'Uploads',
    columns: [
      { header: 'Date', key: 'date', width: 12 },
      { header: 'Facilitator', key: 'facilitator', width: 22 },
      { header: 'School', key: 'school', width: 20 },
      { header: 'Material Category', key: 'material_category', width: 20 },
      { header: 'Material', key: 'material', width: 24 },
      { header: 'Material Type', key: 'material_type', width: 16 },
      { header: 'File Name', key: 'file_name', width: 30 },
      { header: 'Description', key: 'description', width: 30 },
    ],
    query: `
      SELECT u.date, r.name AS facilitator, b.school, m.category AS material_category, m.name AS material,
             m.type AS material_type, u.file_name, u.description
      FROM uploads u
      LEFT JOIN resources r ON r.id = u.facilitator_id
      LEFT JOIN beneficiaries b ON b.id = u.beneficiary_id
      LEFT JOIN material_master m ON m.id = u.material_id
      WHERE u.date >= $1 AND u.date <= $2 AND ($3::text IS NULL OR u.facilitator_id = $3)
        AND ($4::text[] IS NULL OR u.id = ANY($4::text[]))
      ORDER BY u.date DESC
    `,
  },
};

router.get('/:type', async (req, res, next) => {
  try {
    const config = EXPORTS[req.params.type];
    if (!config) return res.status(404).json({ error: `Unknown export type "${req.params.type}"` });

    const { from, to } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from and to (YYYY-MM-DD) are required' });
    // A facilitator can only export their OWN rows, whatever the request asks for.
    const facilitatorId = isAdminLike(req.user?.role) ? req.query.facilitatorId : req.user.sub;

    // Optional ?ids=a,b,c: only those rows (what a screen has filtered down to).
    const ids = req.query.ids ? String(req.query.ids).split(',').filter(Boolean) : null;
    const { rows } = await pool.query(config.query, [from, to, facilitatorId === 'all' ? null : facilitatorId || null, ids]);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(config.sheetName);
    sheet.columns = config.columns;
    sheet.getRow(1).font = { bold: true };
    rows.forEach((row) => sheet.addRow(row));

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `${config.sheetName.toLowerCase()}-${from}-to-${to}.xlsx`;
    res.json({ filename, base64: Buffer.from(buffer).toString('base64') });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Generic export for the Admin "Search" screen -- one route that works for
// any of the whitelisted tables (same whitelist tables.js's CRUD route
// uses), rather than a bespoke query per table like the exports above.
// Optional ?ids=a,b,c limits to those specific rows (the screen's "export
// selected"); with no ids, every row in the table is exported (its "export
// all" default). Every column comes along as-is, in camelCase-derived
// headers -- this is a raw data dump for an admin, not a formatted report
// like the sheets above, so there's no per-table column curation here.
// resources' password_hash is always stripped, same as the CRUD route.
// ---------------------------------------------------------------------------
function titleCaseHeader(camelKey) {
  const spaced = camelKey.replace(/([A-Z])/g, ' $1').trim();
  const words = spaced.split(' ').map((w) => (w.toLowerCase() === 'id' ? 'ID' : w[0].toUpperCase() + w.slice(1)));
  return words.join(' ');
}

router.get('/table/:table', async (req, res, next) => {
  try {
    const table = GENERIC_TABLES[req.params.table];
    if (!table) return res.status(404).json({ error: `Unknown table "${req.params.table}"` });

    let idsParam = req.query.ids;
    if (!isAdminLike(req.user?.role)) {
      // Only the rows this person's app is sent (see payloadScope.js), narrowed by ?ids= if given.
      const { getPayloadFor } = require('../dataCache');
      const mine = ((await getPayloadFor(req.user))[req.params.table] || []).map((r) => r.id);
      const wanted = idsParam ? new Set(String(idsParam).split(',').map((s) => s.trim())) : null;
      let allowed = mine.filter((id) => !wanted || wanted.has(id));
      // Other staff appear in the app as id and name only, but this export reads every column,
      // so a facilitator can export only their own staff record.
      if (req.params.table === 'resources') allowed = allowed.filter((id) => id === req.user.sub);
      idsParam = allowed.length > 0 ? allowed.join(',') : '__none__';
    }
    let rows;
    if (idsParam) {
      const ids = String(idsParam).split(',').map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0) {
        rows = [];
      } else {
        const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
        ({ rows } = await pool.query(`SELECT * FROM ${table} WHERE id IN (${placeholders}) ORDER BY id`, ids));
      }
    } else {
      ({ rows } = await pool.query(`SELECT * FROM ${table} ORDER BY id`));
    }

    // A facilitator can only export their OWN leave and permission requests.
    if (req.params.table === 'leaveRequests' && !isAdminLike(req.user?.role)) {
      rows = rows.filter((r) => r.resource_id === req.user.sub);
    }

    const records = rows.map((r) => {
      const rec = rowToRecord(r);
      if (req.params.table === 'resources') delete rec.passwordHash;
      return rec;
    });

    // A DSR's EPL materials are stored as material ids; export their names.
    if (req.params.table === 'dsr' && records.length > 0) {
      const { rows: mats } = await pool.query('SELECT id, name, type FROM material_master');
      const byId = Object.fromEntries(mats.map((m) => [m.id, m.name + (m.type ? ` (${m.type})` : '')]));
      records.forEach((r) => {
        r.eplMaterialsUsed = (r.eplMaterialsUsed || []).map((id) => byId[id] || id);
      });
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(req.params.table.slice(0, 31));
    const keys = records.length > 0 ? Object.keys(records[0]) : [];
    sheet.columns = keys.map((k) => ({ header: titleCaseHeader(k), key: k, width: 20 }));
    sheet.getRow(1).font = { bold: true };
    // Array columns (e.g. a material's activities) become "P, M1, M2" so the
    // sheet gets plain text rather than a value ExcelJS can't write.
    records.forEach((rec) =>
      sheet.addRow(Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v])))
    );

    // A DSR / audit is exported together with its lines, as a second sheet,
    // so the spreadsheet carries the whole record. Same ids filter as above.
    const wanted = idsParam ? records.map((r) => r.id) : null;
    if (req.params.table === 'dsr') {
      const { rows: lines } = await pool.query(
        `SELECT d.dsr_id, h.dsr_date, r.name AS resource, m.category AS material_category, m.name AS material,
                m.type AS material_type, d.material_activity AS activity,
                CASE d.session_period WHEN 'M' THEN 'Morning' ELSE 'Afternoon' END AS session_period,
                COALESCE((SELECT string_agg(s.name, ', ' ORDER BY s.name)
                            FROM dsr_detail_students ds JOIN student_master s ON s.id = ds.student_id
                           WHERE ds.dsr_detail_id = d.id), '') AS students
           FROM dsr_detail d
           JOIN dsr_header h ON h.id = d.dsr_id
           JOIN material_master m ON m.id = d.material_id
           LEFT JOIN resources r ON r.id = h.resource_id
          WHERE ($1::text[] IS NULL OR d.dsr_id = ANY($1::text[]))
          ORDER BY d.dsr_id, d.id`,
        [wanted]
      );
      addRowsSheet(workbook, 'dsr lines', lines);
    } else if (req.params.table === 'audits') {
      const { rows: lines } = await pool.query(
        `SELECT d.audit_id, h.audit_date, h.visit_number, c.id AS category_no, c.description,
                d.status_flag, d.rating, d.remarks
           FROM audit_detail d
           JOIN audit_header h ON h.id = d.audit_id
           JOIN audit_category_master c ON c.id = d.category_no
          WHERE ($1::text[] IS NULL OR d.audit_id = ANY($1::text[]))
          ORDER BY d.audit_id, c.sort_order`,
        [wanted]
      );
      addRowsSheet(workbook, 'audit lines', lines);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const filename = `${req.params.table}-export.xlsx`;
    res.json({ filename, base64: Buffer.from(buffer).toString('base64') });
  } catch (err) {
    next(err);
  }
});

// Adds a worksheet from plain query rows (snake_case columns -> Title Case headers).
function addRowsSheet(workbook, name, rows) {
  const sheet = workbook.addWorksheet(name.slice(0, 31));
  const keys = rows.length > 0 ? Object.keys(rows[0]) : [];
  sheet.columns = keys.map((k) => ({ header: titleCaseHeader(rowKey(k)), key: k, width: 22 }));
  sheet.getRow(1).font = { bold: true };
  rows.forEach((r) => sheet.addRow(r));
}

// snake_case -> camelCase, so titleCaseHeader (which expects camelCase) can be reused.
function rowKey(k) {
  return k.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

module.exports = router;
