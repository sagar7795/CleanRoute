// CleanRoute backend: REST API (Express + PostgreSQL) that also serves the web page in /public.
require('dotenv').config();
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const { DATABASE_URL, JWT_SECRET, CORS_ORIGIN = '', APP_TIMEZONE = 'UTC', PORT = 3000 } = process.env;
if (!DATABASE_URL || !JWT_SECRET) {
  console.error('Missing DATABASE_URL or JWT_SECRET. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
try {
  new Intl.DateTimeFormat('en', { timeZone: APP_TIMEZONE });
} catch {
  console.error(`APP_TIMEZONE "${APP_TIMEZONE}" is not a valid IANA time zone name.`);
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
const STATUSES = ['Pending', 'On the way', 'Collected', 'Missed'];
const TYPES = ['Missed pickup', 'Overflowing bin', 'Illegal dumping', 'Bad smell or hazard'];

const app = express();
app.set('trust proxy', 1); // hosts such as Render sit behind a proxy; keeps rate limiting per real client IP
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'"], // the web page keeps its script inline
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  })
);
app.use(cors({ origin: CORS_ORIGIN ? CORS_ORIGIN.split(',').map((s) => s.trim()) : false }));
app.use(express.json({ limit: '10kb' }));

const limiter = (minutes, limit, message) =>
  rateLimit({ windowMs: minutes * 60_000, limit, standardHeaders: true, legacyHeaders: false, message: { error: message } });
app.use('/api', limiter(1, 120, 'Too many requests. Slow down.'));

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const fail = (res, message, code = 400) => res.status(code).json({ error: message });
const toId = (v) => (/^\d{1,9}$/.test(String(v)) ? Number(v) : null);

function requireStaff(req, res, next) {
  const header = req.headers.authorization || '';
  try {
    req.staff = jwt.verify(header.startsWith('Bearer ') ? header.slice(7) : '', JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch {
    fail(res, 'Staff login required', 401);
  }
}

// A ward's status only counts for the day it was set, so every ward shows "Pending" again each new day.
const WARDS_SQL = `
  SELECT w.id, w.name,
         to_char(w.scheduled_time, 'HH24:MI') AS "scheduledTime",
         CASE WHEN w.status_date = (now() AT TIME ZONE $1::text)::date THEN w.status ELSE 'Pending' END AS status,
         w.updated_at AS "updatedAt",
         (SELECT count(*)::int FROM issues i WHERE i.ward_id = w.id AND i.status = 'Open') AS "openIssues"
  FROM wards w
  ORDER BY w.id`;

// ---------- public routes ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/wards', wrap(async (req, res) => {
  const { rows } = await pool.query(WARDS_SQL, [APP_TIMEZONE]);
  res.json(rows);
}));

app.get('/api/issues', wrap(async (req, res) => {
  const { status, wardId } = req.query;
  const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
  const where = [];
  const vals = [];
  if (status !== undefined) {
    if (!['Open', 'Resolved'].includes(status)) return fail(res, 'status must be Open or Resolved');
    vals.push(status);
    where.push(`status = $${vals.length}`);
  }
  if (wardId !== undefined) {
    const id = toId(wardId);
    if (!id) return fail(res, 'Invalid wardId');
    vals.push(id);
    where.push(`ward_id = $${vals.length}`);
  }
  vals.push(limit);
  const { rows } = await pool.query(
    `SELECT id, ward_id AS "wardId", type, details, status, created_at AS "createdAt", resolved_at AS "resolvedAt"
     FROM issues ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY created_at DESC LIMIT $${vals.length}`,
    vals
  );
  res.json(rows);
}));

app.post('/api/issues', limiter(15, 20, 'Too many reports from this network. Try again later.'), wrap(async (req, res) => {
  const { wardId, type, details } = req.body || {};
  const ward = toId(wardId);
  const text = typeof details === 'string' ? details.trim() : '';
  if (!ward) return fail(res, 'wardId is required');
  if (!TYPES.includes(type)) return fail(res, `type must be one of: ${TYPES.join(', ')}`);
  if (text.length < 3 || text.length > 300) return fail(res, 'details must be 3 to 300 characters');
  const { rows } = await pool.query(
    `INSERT INTO issues (ward_id, type, details)
     SELECT id, $2::text, $3::text FROM wards WHERE id = $1
     RETURNING id, ward_id AS "wardId", type, details, status, created_at AS "createdAt"`,
    [ward, type, text]
  );
  if (!rows.length) return fail(res, 'Ward not found', 404);
  res.status(201).json(rows[0]);
}));

// Report data for the last N days (default 7, max 90).
app.get('/api/reports/summary', wrap(async (req, res) => {
  const days = Math.max(1, Math.min(Number(req.query.days) || 7, 90));
  const [byType, byWard, totals] = await Promise.all([
    pool.query(
      `SELECT type, count(*)::int AS count FROM issues
       WHERE created_at >= now() - make_interval(days => $1)
       GROUP BY type ORDER BY count DESC`,
      [days]
    ),
    pool.query(
      `SELECT w.id, w.name,
              count(DISTINCT (l.logged_at AT TIME ZONE $2::text)::date) FILTER (WHERE l.status = 'Collected')::int AS "collectedDays",
              count(DISTINCT (l.logged_at AT TIME ZONE $2::text)::date) FILTER (WHERE l.status = 'Missed')::int AS "missedDays",
              (SELECT count(*)::int FROM issues i
                WHERE i.ward_id = w.id AND i.created_at >= now() - make_interval(days => $1)) AS reports
       FROM wards w
       LEFT JOIN collection_log l ON l.ward_id = w.id AND l.logged_at >= now() - make_interval(days => $1)
       GROUP BY w.id
       ORDER BY w.id`,
      [days, APP_TIMEZONE]
    ),
    pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'Open')::int AS open,
              round(avg(extract(epoch FROM resolved_at - created_at) / 3600)::numeric, 1)::float AS "avgResolutionHours"
       FROM issues WHERE created_at >= now() - make_interval(days => $1)`,
      [days]
    ),
  ]);
  res.json({ days, ...totals.rows[0], byType: byType.rows, byWard: byWard.rows });
}));

// ---------- staff routes ----------
app.post('/api/auth/login', limiter(15, 10, 'Too many login attempts. Try again later.'), wrap(async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > 100) {
    return fail(res, 'Username and password are required');
  }
  const { rows } = await pool.query('SELECT id, username, password_hash FROM staff WHERE username = $1', [
    username.trim().toLowerCase(),
  ]);
  const ok = rows.length > 0 && (await bcrypt.compare(password, rows[0].password_hash));
  if (!ok) return fail(res, 'Wrong username or password', 401);
  const token = jwt.sign({ sub: rows[0].id, username: rows[0].username }, JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, expiresIn: 8 * 3600 });
}));

app.patch('/api/wards/:id/status', requireStaff, wrap(async (req, res) => {
  const id = toId(req.params.id);
  const status = (req.body || {}).status;
  if (!id) return fail(res, 'Invalid ward id');
  if (!STATUSES.includes(status)) return fail(res, `status must be one of: ${STATUSES.join(', ')}`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const upd = await client.query(
      `UPDATE wards SET status = $2, status_date = (now() AT TIME ZONE $3::text)::date, updated_at = now()
       WHERE id = $1`,
      [id, status, APP_TIMEZONE]
    );
    if (!upd.rowCount) {
      await client.query('ROLLBACK');
      return fail(res, 'Ward not found', 404);
    }
    await client.query('INSERT INTO collection_log (ward_id, status, staff_id) VALUES ($1, $2, $3)', [
      id,
      status,
      req.staff.sub,
    ]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  res.json({ id, status });
}));

app.patch('/api/issues/:id/resolve', requireStaff, wrap(async (req, res) => {
  const id = toId(req.params.id);
  if (!id) return fail(res, 'Invalid issue id');
  const { rowCount } = await pool.query(
    "UPDATE issues SET status = 'Resolved', resolved_at = now() WHERE id = $1 AND status = 'Open'",
    [id]
  );
  if (!rowCount) return fail(res, 'Open issue not found', 404);
  res.json({ id, status: 'Resolved' });
}));

// ---------- web page, 404 and errors ----------
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (req, res) => fail(res, 'Not found', 404));
app.use((err, req, res, next) => {
  const code = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (code === 500) console.error(err);
  res.status(code).json({ error: code === 500 ? 'Server error' : 'Bad request' });
});

pool
  .query('SELECT 1')
  .then(() => app.listen(PORT, () => console.log(`CleanRoute running on port ${PORT}`)))
  .catch((err) => {
    console.error('Could not connect to the database:', err.message);
    process.exit(1);
  });
