// ---------------------------------------------------------------------------
// The data behind GET /api/db, kept in memory one TABLE at a time.
//
// Every phone with the app open asks for the whole data set every 15 seconds. Querying
// Neon for all of it on every request is what used up Neon's monthly network-transfer
// allowance, so each table is read from the database once and shared by everyone:
//   - a table is re-read only after something has written to it (see keysForWrite),
//     so tables that rarely change (students, materials, locations, staff) are read
//     once and then served from memory, while a busy table (attendance) only ever
//     re-reads itself;
//   - and, as a safety net, at the latest every DB_CACHE_SECONDS (default 300 = 5 minutes
//     during working hours, 9:00-18:00 India time) or DB_CACHE_NIGHT_SECONDS (default 3600
//     = 1 hour outside them). This also picks up changes made to the database outside
//     this server (a restore, a migration, SQL run by hand). The longer night-time limit
//     matters because a phone left open overnight keeps asking, and each re-read would
//     otherwise keep Neon's compute awake (and billed). If this server is ever run as more
//     than one instance, set both to something small such as 15, because a write only
//     clears the copy held by the instance that handled it.
// What each person is allowed to see is applied afterwards, per request, by
// payloadScope.js: the cache holds the full tables and is never handed out as it is.
// ---------------------------------------------------------------------------
const pool = require('./db');
const { rowToRecord } = require('./caseConvert');
const { TABLES, fetchTable } = require('./routes/tables');
const { scopeForUser } = require('./payloadScope');

const TTL_DAY_MS = (Number(process.env.DB_CACHE_SECONDS) || 300) * 1000;
const TTL_NIGHT_MS = (Number(process.env.DB_CACHE_NIGHT_SECONDS) || 3600) * 1000;
const WORK_START_HOUR = 9; // India time
const WORK_END_HOUR = 18;

// How long a cached table may be used before it is read again.
function ttlMs(now = Date.now()) {
  const istHour = new Date(now + 5.5 * 60 * 60 * 1000).getUTCHours(); // India is UTC+5:30 all year
  return istHour >= WORK_START_HOUR && istHour < WORK_END_HOUR ? TTL_DAY_MS : TTL_NIGHT_MS;
}

// Everything in the payload: the generic tables plus three that are read specially.
const LOADERS = {
  ...Object.fromEntries(Object.keys(TABLES).map((key) => [key, () => fetchTable(key)])),
  // Which students worked on each DSR line (written by the DSR screens).
  dsrDetailStudents: async () => (await pool.query('SELECT * FROM dsr_detail_students')).rows.map(rowToRecord),
  overrides: async () => (await pool.query('SELECT * FROM overrides ORDER BY timestamp DESC')).rows.map(rowToRecord),
  systemParameters: async () => {
    const { rows } = await pool.query('SELECT * FROM system_parameters LIMIT 1');
    return rows[0] ? rowToRecord(rows[0]) : null;
  },
};
const KEYS = Object.keys(LOADERS);

const versions = Object.fromEntries(KEYS.map((k) => [k, 0])); // goes up whenever a table is written
const entries = {}; // key -> { version, at, data }
const loading = {}; // key -> { version, promise }: one read shared by requests that arrive together

function getTable(key) {
  const hit = entries[key];
  if (hit && hit.version === versions[key] && Date.now() - hit.at < ttlMs()) return Promise.resolve(hit.data);
  if (loading[key] && loading[key].version === versions[key]) return loading[key].promise;
  const version = versions[key];
  const promise = LOADERS[key]()
    .then((data) => {
      // Only keep it if nothing wrote to the table while it was being read.
      if (version === versions[key]) entries[key] = { version, at: Date.now(), data };
      return data;
    })
    .finally(() => {
      if (loading[key] && loading[key].promise === promise) delete loading[key];
    });
  loading[key] = { version, promise };
  return promise;
}

// The full, unfiltered data. Never send this to a facilitator as it is.
async function getFullPayload() {
  const values = await Promise.all(KEYS.map(getTable));
  return Object.fromEntries(KEYS.map((key, i) => [key, values[i]]));
}

// What this person's app is allowed to receive (see payloadScope.js).
async function getPayloadFor(user) {
  return scopeForUser(await getFullPayload(), user);
}

// keys: a list of payload keys, or 'all'.
function invalidate(keys) {
  (keys === 'all' ? KEYS : keys).forEach((key) => {
    if (key in versions) {
      versions[key] += 1;
      delete entries[key];
    }
  });
}

// Which cached tables does this write request touch? When in doubt, all of them.
//   - a plain create / edit on a table (/api/<table>, /api/<table>/<id>) touches only that table;
//   - a delete can cascade into other tables (deleting a DSR removes its lines), so it clears everything;
//   - the DSR, audit, import and other special routes write several tables, so they clear everything;
//   - signing in / changing a password touches staff, and a file upload touches no table.
const SPECIAL = { auth: ['resources'], files: [], 'system-parameters': ['systemParameters'] };
const MULTI_TABLE_ROUTES = new Set(['dsr']); // /api/dsr/save etc. share a name with the dsr table
function keysForWrite(req) {
  const first = String(req.path || '').split('/')[1] || '';
  if (Object.prototype.hasOwnProperty.call(SPECIAL, first)) return SPECIAL[first];
  if (Object.prototype.hasOwnProperty.call(TABLES, first) && !MULTI_TABLE_ROUTES.has(first)) {
    return req.method === 'DELETE' ? 'all' : [first];
  }
  return 'all';
}

// Express middleware: when a write has finished, clear the cached copy of the tables it
// touched. (A read that was already in progress is not kept either, because the table's
// version has moved on by the time it completes.) Requests turned away for lack of a valid
// login or permission (401 / 403) changed nothing, so they clear nothing.
function invalidateOnWrite(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode === 401 || res.statusCode === 403) return;
      invalidate(keysForWrite(req));
    });
  }
  next();
}

module.exports = { getPayloadFor, getFullPayload, invalidate, invalidateOnWrite, keysForWrite, ttlMs, KEYS };
