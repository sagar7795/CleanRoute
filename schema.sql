-- CleanRoute database schema (PostgreSQL). Safe to run more than once.

CREATE TABLE IF NOT EXISTS wards (
  id             SERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  scheduled_time TIME NOT NULL,
  status         TEXT NOT NULL DEFAULT 'Pending'
                 CHECK (status IN ('Pending', 'On the way', 'Collected', 'Missed')),
  status_date    DATE NOT NULL DEFAULT CURRENT_DATE,   -- the day the status was set
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS issues (
  id          SERIAL PRIMARY KEY,
  ward_id     INT NOT NULL REFERENCES wards(id) ON DELETE CASCADE,
  type        TEXT NOT NULL
              CHECK (type IN ('Missed pickup', 'Overflowing bin', 'Illegal dumping', 'Bad smell or hazard')),
  details     TEXT NOT NULL CHECK (char_length(details) BETWEEN 3 AND 300),
  status      TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Resolved')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS staff (
  id            SERIAL PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL
);

-- Every status change is kept here so reports can count collected and missed days.
CREATE TABLE IF NOT EXISTS collection_log (
  id        SERIAL PRIMARY KEY,
  ward_id   INT NOT NULL REFERENCES wards(id) ON DELETE CASCADE,
  status    TEXT NOT NULL,
  staff_id  INT REFERENCES staff(id) ON DELETE SET NULL,
  logged_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS issues_ward_status_idx ON issues (ward_id, status);
CREATE INDEX IF NOT EXISTS issues_created_idx ON issues (created_at);
CREATE INDEX IF NOT EXISTS log_ward_time_idx ON collection_log (ward_id, logged_at);
