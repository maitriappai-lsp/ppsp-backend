require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const pool = require('./db');
const requireAuth = require('./middleware/requireAuth');
const { router: authRouter } = require('./routes/auth');
const { router: tablesRouter } = require('./routes/tables');
const overridesRouter = require('./routes/overrides');
const filesRouter = require('./routes/files');
const exportRouter = require('./routes/export');
const importRouter = require('./routes/import');
const attendanceOpenRouter = require('./routes/attendanceOpen');
const dsrRouter = require('./routes/dsr');
const auditRouter = require('./routes/audit');
const systemParametersRouter = require('./routes/systemParameters');
const { rowToRecord } = require('./caseConvert');
const { getPayloadFor, invalidateOnWrite } = require('./dataCache');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

app.get('/health', (req, res) => res.json({ ok: true }));

// A write clears the cached copy of the tables it touched (see dataCache.js).
app.use('/api', invalidateOnWrite);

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
// GET /api/db: everything the app shows, in one request. The data is cached per table
// (dataCache.js) and trimmed to what this person may see (payloadScope.js).
app.get('/api/db', async (req, res, next) => {
  try {
    res.json(await getPayloadFor(req.user));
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
