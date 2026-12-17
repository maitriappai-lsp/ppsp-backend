require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const pool = require('./db');
const requireAuth = require('./middleware/requireAuth');
const { router: authRouter } = require('./routes/auth');
const { router: tablesRouter, TABLES, fetchTable } = require('./routes/tables');
const overridesRouter = require('./routes/overrides');
const filesRouter = require('./routes/files');
const exportRouter = require('./routes/export');
const importRouter = require('./routes/import');
const attendanceOpenRouter = require('./routes/attendanceOpen');
const dsrRouter = require('./routes/dsr');
const auditRouter = require('./routes/audit');
const systemParametersRouter = require('./routes/systemParameters');
const { rowToRecord } = require('./caseConvert');
const { isAdminLike } = require('./roles');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

app.get('/health', (req, res) => res.json({ ok: true }));

// Any write invalidates the GET /api/db cache (see below). Marked when the request
// starts (so a load already in progress is not kept) and again when it finishes.
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    dbVersion += 1;
    res.on('finish', () => {
      dbVersion += 1;
      dbCache = null;
    });
  }
  next();
});

// Public: login + forced password change happen before a token exists.
app.use('/api/auth', authRouter);

// Everything else requires a valid session token.
app.use('/api', requireAuth);

// GET /api/db -- the client's single "give me everything" call on startup,
// matching the shape of store.js's initial `db` state object: one key per
// table in routes/tables.js's TABLES (resources, beneficiaries, ...,
// materialMaster, studentMaster, bookMaster, allocations, stockUpdate,
// bookUpdate, dsr, dsrDetail, audits, auditDetail, auditCategories) plus
// overrides and systemParameters.
// ---- A short-lived cache for GET /api/db ------------------------------------------
// Every phone with the app open asks for this whole payload every 15 seconds. Running
// ~30 queries against Neon for each of those requests is what used up Neon's monthly
// network-transfer allowance, so the payload is built once and shared:
//   - it is rebuilt when any write (POST / PATCH / PUT / DELETE anywhere under /api,
//     including logins and password changes) has happened since it was built,
//   - and at the latest every DB_CACHE_MS (5 minutes), which also covers changes made to
//     the database outside this server (a restore, a migration, SQL run by hand).
// The cache holds the data exactly as the database returned it; what each person may
// see (their own leave requests, no exception ticks for facilitators) is applied per
// request, below, so nothing is shared between people that shouldn't be.
// Set DB_CACHE_SECONDS in the environment to change it (use a small number such as 15 if this
// server is ever run as more than one instance, because writes only reset the copy held by
// the instance that handled them).
const DB_CACHE_MS = (Number(process.env.DB_CACHE_SECONDS) || 300) * 1000;
let dbVersion = 0; // goes up after every write
let dbCache = null; // { version, at, payload }
let dbLoading = null; // { version, promise }: one load shared by requests that arrive together

async function loadAllData() {
  const keys = Object.keys(TABLES);
  const tables = await Promise.all(keys.map(fetchTable));
  const data = {};
  keys.forEach((k, i) => {
    data[k] = tables[i];
  });
  const { rows: overrideRows } = await pool.query('SELECT * FROM overrides ORDER BY timestamp DESC');
  const { rows: spRows } = await pool.query('SELECT * FROM system_parameters LIMIT 1');
  // Which students worked on each DSR line (read-only here; written by the DSR screens).
  const { rows: dsrStudentRows } = await pool.query('SELECT * FROM dsr_detail_students');
  return {
    ...data,
    dsrDetailStudents: dsrStudentRows.map(rowToRecord),
    overrides: overrideRows.map(rowToRecord),
    systemParameters: spRows[0] ? rowToRecord(spRows[0]) : null,
  };
}

function getAllData() {
  if (dbCache && dbCache.version === dbVersion && Date.now() - dbCache.at < DB_CACHE_MS) return Promise.resolve(dbCache.payload);
  if (dbLoading && dbLoading.version === dbVersion) return dbLoading.promise;
  const version = dbVersion;
  const promise = loadAllData()
    .then((payload) => {
      // Only keep it if nothing was written while it was being built.
      if (version === dbVersion) dbCache = { version, at: Date.now(), payload };
      return payload;
    })
    .finally(() => {
      if (dbLoading && dbLoading.promise === promise) dbLoading = null;
    });
  dbLoading = { version, promise };
  return promise;
}

app.get('/api/db', async (req, res, next) => {
  try {
    const payload = await getAllData();
    // A facilitator only receives their own leave and permission requests.
    if (!isAdminLike(req.user?.role)) {
      return res.json({
        ...payload,
        leaveRequests: (payload.leaveRequests || []).filter((r) => r.resourceId === req.user.sub),
        exceptionReviews: [], // admin-only
      });
    }
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

app.use('/api/overrides', overridesRouter);
app.use('/api/files', filesRouter);
app.use('/api/export', exportRouter);
app.use('/api/import', importRouter);
app.use('/api/attendance-open', attendanceOpenRouter);
app.use('/api/system-parameters', systemParametersRouter);
app.use('/api/audit', auditRouter); // audit visit save/submit (Audit Facilitator)
app.use('/api/dsr', dsrRouter); // facilitator DSR save/submit (must come before the generic table routes)
app.use('/api', tablesRouter);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal server error', detail: process.env.NODE_ENV === 'production' ? undefined : err.message });
});

app.listen(PORT, () => {
  console.log(`Maitri PPSP backend listening on http://localhost:${PORT}`);
});