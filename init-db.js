// Run once with: npm run db:init
// Creates the tables, adds sample wards if there are none, and creates the first staff account.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

const { DATABASE_URL, ADMIN_USERNAME = 'admin', ADMIN_PASSWORD = '' } = process.env;
if (!DATABASE_URL || ADMIN_PASSWORD.length < 8) {
  console.error('Set DATABASE_URL and an ADMIN_PASSWORD of at least 8 characters in .env first.');
  process.exit(1);
}

(async () => {
  const pool = new Pool({ connectionString: DATABASE_URL });
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

  const { rows } = await pool.query('SELECT count(*)::int AS n FROM wards');
  if (rows[0].n === 0) {
    await pool.query(`INSERT INTO wards (name, scheduled_time) VALUES
      ('Lakeview', '06:30'), ('Market Road', '07:00'), ('Green Park', '07:30'),
      ('Temple Street', '08:00'), ('Station Area', '08:30'), ('Riverside', '09:00')`);
    console.log('Added 6 sample wards.');
  }

  const username = ADMIN_USERNAME.trim().toLowerCase();
  const created = await pool.query(
    'INSERT INTO staff (username, password_hash) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING',
    [username, await bcrypt.hash(ADMIN_PASSWORD, 10)]
  );
  console.log(created.rowCount ? `Created staff login "${username}".` : `Staff login "${username}" already exists (password unchanged).`);

  await pool.end();
  console.log('Database ready.');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
