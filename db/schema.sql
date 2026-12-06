-- ---------------------------------------------------------------------------
-- Maitri PPSP -- PostgreSQL schema (copied from LSP, then adapted)
--
-- Mirrors the tables in src/data/mockData.js exactly (same field names,
-- camelCase mapped to snake_case) so the API layer can pass records through
-- with minimal translation.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS resources (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  phone                 TEXT NOT NULL UNIQUE,
  email                 TEXT,
  address               TEXT,
  type                  TEXT,                 -- Volunteer / Honorary Staff / Staff
  role                  TEXT NOT NULL,         -- Facilitator / Admin
  blood_group           TEXT,
  emergency_contact     TEXT,
  contract_start        DATE,
  contract_end          DATE,
  facial_data_captured  BOOLEAN DEFAULT FALSE,
  password_hash         TEXT NOT NULL,
  must_change_password  BOOLEAN DEFAULT TRUE,
  created_at            TIMESTAMPTZ DEFAULT now(),
  updated_at            TIMESTAMPTZ DEFAULT now()
);

-- Active/inactive toggle -- an inactive resource can't log in (checked in
-- routes/auth.js) but its historical attendance/session records stay put.
ALTER TABLE resources ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS beneficiaries (
  id       TEXT PRIMARY KEY,
  school   TEXT NOT NULL,
  class    TEXT,
  section  TEXT
);

-- One beneficiary per (school, class, section) combination -- a functional
-- index (not a plain UNIQUE constraint) so a blank section normalizes to ''
-- for comparison instead of two NULLs being treated as distinct, which
-- would otherwise let accidental duplicates slip through with the section
-- field left empty. Case-insensitive to match the app's own duplicate
-- checks elsewhere.
CREATE UNIQUE INDEX IF NOT EXISTS beneficiaries_school_class_section_unique
  ON beneficiaries (LOWER(school), LOWER(COALESCE(class, '')), LOWER(COALESCE(section, '')));

CREATE TABLE IF NOT EXISTS categories (
  id        TEXT PRIMARY KEY,
  pillar    TEXT NOT NULL,   -- Values / Health and Hygiene / Soft Skills / Environment / Creativity
  topic     TEXT,
  subtopic  TEXT
);

-- Renames the original seed pillar names to the fixed 5-value set the
-- Categories/Life Skills dropdown now uses, so existing rows (and every
-- upload/content record that joins to them) show the new names too --
-- not just newly-created categories. Safe to re-run: a row already renamed
-- won't match the old name a second time.
UPDATE categories SET pillar = 'Values' WHERE pillar = 'Value Education';
UPDATE categories SET pillar = 'Environment' WHERE pillar = 'Environment Education';
UPDATE categories SET pillar = 'Health and Hygiene' WHERE pillar = 'Health & Hygiene';

-- One category per (pillar, topic, subtopic) combination, same
-- blank-normalizing approach as beneficiaries above.
CREATE UNIQUE INDEX IF NOT EXISTS categories_pillar_topic_subtopic_unique
  ON categories (LOWER(pillar), LOWER(COALESCE(topic, '')), LOWER(COALESCE(subtopic, '')));

CREATE TABLE IF NOT EXISTS geo (
  id             TEXT PRIMARY KEY,
  school         TEXT NOT NULL,
  lat            DOUBLE PRECISION NOT NULL,
  lng            DOUBLE PRECISION NOT NULL,
  radius_meters  INTEGER NOT NULL DEFAULT 150
);

-- Added via ALTER, not as part of the CREATE TABLE above: CREATE TABLE IF
-- NOT EXISTS is skipped entirely on a database that already has this table
-- from an earlier version, so a column only added inline there would never
-- actually reach an existing installation. ALTER ... IF NOT EXISTS is the
-- part of this file that's genuinely safe to re-run against any state.
ALTER TABLE geo ADD COLUMN IF NOT EXISTS label TEXT; -- optional, e.g. "Block A" -- lets two geofences share a school name

-- A school can genuinely have more than one geofence (different classes in
-- different blocks of the same school), so geo is NOT unique per school --
-- each Beneficiary instead links directly to the one specific geofence that
-- applies to it. If an earlier version of this schema added a uniqueness
-- constraint here, this drops it so schools can have multiple geofences.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'geo_school_unique'
  ) THEN
    ALTER TABLE geo DROP CONSTRAINT geo_school_unique;
  END IF;
END $$;

-- Direct Beneficiary -> Geo link (one geofence per beneficiary, not per
-- school name). Added as a nullable FK via ALTER so this file stays
-- re-runnable (npm run migrate) even on a database that already has the
-- beneficiaries/geo tables from before this column existed.
ALTER TABLE beneficiaries ADD COLUMN IF NOT EXISTS geo_id TEXT REFERENCES geo(id) ON DELETE SET NULL;

-- PPSP: the Sessions (psr) and Schedule tables are removed from this app.
-- These DROPs only matter once, on a database copied from LSP; on a fresh
-- database they do nothing. psr goes first because it references attendance.
-- (The CREATE TABLE statements for them were deleted from this file, so
-- re-running the migration will not bring them back.)
DROP TABLE IF EXISTS psr;
DROP TABLE IF EXISTS schedule;

CREATE TABLE IF NOT EXISTS attendance (
  id             TEXT PRIMARY KEY,
  beneficiary_id TEXT REFERENCES beneficiaries(id) ON DELETE SET NULL,
  facilitator_id TEXT REFERENCES resources(id) ON DELETE SET NULL,
  date           DATE NOT NULL,
  time_in        TEXT,
  time_out       TEXT,
  geo_verified   BOOLEAN DEFAULT FALSE,   -- passed the live geofence + face check
  ad_hoc         BOOLEAN DEFAULT FALSE    -- carried over from LSP (there is no schedule in PPSP, so nothing sets this)
);

-- Headcount, captured directly on the Attendance screen once a session's
-- underway.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS students_present INTEGER;

CREATE TABLE IF NOT EXISTS uploads (
  id             TEXT PRIMARY KEY,
  file_name      TEXT NOT NULL,
  beneficiary_id TEXT REFERENCES beneficiaries(id) ON DELETE SET NULL,
  facilitator_id TEXT REFERENCES resources(id) ON DELETE SET NULL,
  date           DATE NOT NULL,
  description    TEXT,
  storage_path   TEXT   -- set by /api/files upload endpoint; null if metadata-only
);

-- The publicly-openable URL for this file (R2's public URL, or a
-- request-relative one for local-disk mode). storage_path alone isn't
-- enough to open a file -- for R2 it's just the object key, not a URL.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS file_url TEXT;

CREATE TABLE IF NOT EXISTS content (
  id            TEXT PRIMARY KEY,
  title         TEXT,   -- legacy; PPSP shows file_name instead
  file_type     TEXT,   -- Video / Document / PDF / PPT / Excel / Audio / Image / Other
  uploaded_by   TEXT REFERENCES resources(id) ON DELETE SET NULL,
  date          DATE NOT NULL,
  storage_path  TEXT
);

ALTER TABLE content ADD COLUMN IF NOT EXISTS file_url TEXT;

CREATE TABLE IF NOT EXISTS overrides (
  id              TEXT PRIMARY KEY,
  resource_id     TEXT REFERENCES resources(id) ON DELETE SET NULL,
  bypass_geofence BOOLEAN DEFAULT FALSE,
  bypass_face     BOOLEAN DEFAULT FALSE,
  reason          TEXT NOT NULL,
  logged_by       TEXT REFERENCES resources(id) ON DELETE SET NULL,
  timestamp       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Single-row table holding the app-wide system parameters.
CREATE TABLE IF NOT EXISTS system_parameters (
  id                     BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),  -- enforces exactly one row
  product_type           TEXT,
  org_name               TEXT,
  max_named_users        INTEGER,
  product_validity_end   DATE,
  login_by_email         BOOLEAN DEFAULT FALSE,
  gps_on_beneficiary     BOOLEAN DEFAULT TRUE,
  face_recognition_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  allowed_upload_types   JSONB DEFAULT '["photo","pdf","ppt"]'
);

-- Keep this schema re-runnable and add the setting to databases that already
-- have system_parameters from an earlier version.
ALTER TABLE system_parameters
  ADD COLUMN IF NOT EXISTS face_recognition_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- Admin time-in/time-out corrections (Override screen). Kept on the
-- attendance row itself -- not just the separate `overrides` bypass log --
-- so every attendance record's audit trail (who corrected it, when, and
-- why) travels with the record itself, including in the Excel export.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS overridden BOOLEAN DEFAULT FALSE;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS override_reason TEXT;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS overridden_by TEXT REFERENCES resources(id) ON DELETE SET NULL;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS overridden_at TIMESTAMPTZ;

-- ===========================================================================
-- PPSP additions
-- Everything below is new for PPSP. Same conventions as the LSP tables:
-- TEXT primary keys generated by the API, snake_case names, and statements
-- that are safe to re-run (npm run migrate).
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Master tables
-- ---------------------------------------------------------------------------

-- Material master. The ID is generated by the API (or supplied by the
-- upload). Category + name + type must be unique together; a blank type is
-- compared as '' (same trick as beneficiaries) so two rows with the same
-- category and name and no type can't both exist.
CREATE TABLE IF NOT EXISTS material_master (
  id          TEXT PRIMARY KEY,
  category    TEXT NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT,
  activities  TEXT[] NOT NULL DEFAULT '{}',   -- activity codes, e.g. {P,M1,M2}
  created_at  TIMESTAMPTZ DEFAULT now(),
  updated_at  TIMESTAMPTZ DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS material_master_category_name_type_unique
  ON material_master (LOWER(category), LOWER(name), LOWER(COALESCE(type, '')));

-- Students of a beneficiary. A beneficiary that still has students can't be
-- deleted (RESTRICT) -- remove or move the students first.
CREATE TABLE IF NOT EXISTS student_master (
  id              TEXT PRIMARY KEY,           -- Student ID
  beneficiary_id  TEXT NOT NULL REFERENCES beneficiaries(id) ON DELETE RESTRICT,
  name            TEXT NOT NULL,
  joined_date     DATE,                       -- optional
  parent_name     TEXT,                       -- optional
  parent_contact  TEXT,                       -- optional
  updated_by      TEXT REFERENCES resources(id) ON DELETE SET NULL,
  updated_at      TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS student_master_beneficiary_idx ON student_master (beneficiary_id);

CREATE TABLE IF NOT EXISTS book_master (
  id              TEXT PRIMARY KEY,           -- Book ID (unique)
  title           TEXT NOT NULL,
  language        TEXT,
  classification  TEXT,                       -- e.g. Comedy / Story / Cartoon
  author          TEXT,                       -- optional
  created_at      TIMESTAMPTZ DEFAULT now(),
  updated_at      TIMESTAMPTZ DEFAULT now()
);

-- Which resource(s) run which beneficiary. This is also what defines a
-- facilitator's "own assigned beneficiary" for stock / books / students.
-- Rows are kept (active = FALSE) rather than deleted, so history stays.
CREATE TABLE IF NOT EXISTS beneficiary_resource_allocation (
  id              TEXT PRIMARY KEY,
  beneficiary_id  TEXT NOT NULL REFERENCES beneficiaries(id) ON DELETE RESTRICT,
  resource1_id    TEXT NOT NULL REFERENCES resources(id) ON DELETE RESTRICT,
  resource2_id    TEXT REFERENCES resources(id) ON DELETE RESTRICT,   -- optional
  from_date       DATE NOT NULL,
  opens_at        TEXT,    -- "HH:MM", stored as text like attendance times
  closes_at       TEXT,
  active          BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at      TIMESTAMPTZ DEFAULT now(),
  updated_by      TEXT REFERENCES resources(id) ON DELETE SET NULL,
  update_remarks  TEXT,
  CONSTRAINT allocation_distinct_resources
    CHECK (resource2_id IS NULL OR resource2_id <> resource1_id)
);

CREATE INDEX IF NOT EXISTS allocation_beneficiary_idx ON beneficiary_resource_allocation (beneficiary_id);

-- Rule: one resource can be in only ONE active allocation, whether it sits
-- in the resource 1 or the resource 2 slot. Two partial unique indexes catch
-- a clash within the same slot (and are safe against simultaneous saves);
-- the trigger below catches a resource that is resource 1 in one active row
-- and resource 2 in another, which a plain index can't express.
CREATE UNIQUE INDEX IF NOT EXISTS allocation_active_resource1_unique
  ON beneficiary_resource_allocation (resource1_id) WHERE active;
CREATE UNIQUE INDEX IF NOT EXISTS allocation_active_resource2_unique
  ON beneficiary_resource_allocation (resource2_id) WHERE active AND resource2_id IS NOT NULL;

CREATE OR REPLACE FUNCTION check_allocation_resource_free() RETURNS trigger AS $$
BEGIN
  IF NEW.active THEN
    IF EXISTS (
      SELECT 1 FROM beneficiary_resource_allocation a
      WHERE a.active
        AND a.id <> NEW.id
        AND (a.resource1_id IN (NEW.resource1_id, NEW.resource2_id)
             OR a.resource2_id IN (NEW.resource1_id, NEW.resource2_id))
    ) THEN
      RAISE EXCEPTION 'A resource can be in only one active beneficiary allocation'
        USING ERRCODE = '23505';   -- unique_violation, so the API can treat it like any duplicate
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS allocation_resource_free ON beneficiary_resource_allocation;
CREATE TRIGGER allocation_resource_free
  BEFORE INSERT OR UPDATE ON beneficiary_resource_allocation
  FOR EACH ROW EXECUTE FUNCTION check_allocation_resource_free();

-- ---------------------------------------------------------------------------
-- Stock and book updates (one current row per beneficiary + item, so an
-- Excel import can upsert on the unique constraint)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS stock_update (
  id               TEXT PRIMARY KEY,
  beneficiary_id   TEXT NOT NULL REFERENCES beneficiaries(id) ON DELETE RESTRICT,
  material_id      TEXT NOT NULL REFERENCES material_master(id) ON DELETE RESTRICT,
  qty              INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
  status           TEXT,
  remarks          TEXT,
  last_updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_updated_by  TEXT REFERENCES resources(id) ON DELETE SET NULL,
  CONSTRAINT stock_update_beneficiary_material_unique UNIQUE (beneficiary_id, material_id)
);

CREATE TABLE IF NOT EXISTS book_update (
  id               TEXT PRIMARY KEY,
  beneficiary_id   TEXT NOT NULL REFERENCES beneficiaries(id) ON DELETE RESTRICT,
  book_id          TEXT NOT NULL REFERENCES book_master(id) ON DELETE RESTRICT,
  qty              INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
  status           TEXT,
  remarks          TEXT,
  last_updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_updated_by  TEXT REFERENCES resources(id) ON DELETE SET NULL,
  CONSTRAINT book_update_beneficiary_book_unique UNIQUE (beneficiary_id, book_id)
);

-- ---------------------------------------------------------------------------
-- DSR (daily status report)
-- One row per facilitator per day: "Save" as many times as needed while it
-- is a Draft, then one "Submit" flips it to Submitted. The database enforces
-- the one-per-day rule and that a submitted DSR is complete; "a facilitator
-- cannot edit after submit" (while the Admin can) is a role rule, so the
-- API enforces that part.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dsr_header (
  id                         TEXT PRIMARY KEY,           -- DSR ID
  resource_id                TEXT NOT NULL REFERENCES resources(id) ON DELETE RESTRICT,
  beneficiary_id             TEXT REFERENCES beneficiaries(id) ON DELETE SET NULL,
  dsr_date                   DATE NOT NULL,
  time_in                    TEXT,                       -- facilitator time in
  children_morning           INTEGER CHECK (children_morning >= 0),      -- number of children at 9.30 am
  children_afternoon         INTEGER CHECK (children_afternoon >= 0),    -- active children 12.30 to 2 pm
  stock_rag                  TEXT CHECK (stock_rag IN ('Green', 'Amber', 'Red')),
  stock_remarks              TEXT,                       -- optional
  book_rag                   TEXT CHECK (book_rag IN ('Green', 'Amber', 'Red')),
  overall_rag                TEXT CHECK (overall_rag IN ('Green', 'Amber', 'Red')),
  -- multi-select: Story book / Good habits / Zero activity & other
  -- presentation / Correction details / Material name game / Others
  circle_time_activities     TEXT[] NOT NULL DEFAULT '{}',
  epl_materials_used         TEXT[] NOT NULL DEFAULT '{}',   -- ids of the EPL-category materials used
  remarks                    TEXT,                       -- optional
  status                     TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Submitted')),
  submitted_at               TIMESTAMPTZ,
  created_at                 TIMESTAMPTZ DEFAULT now(),
  updated_at                 TIMESTAMPTZ DEFAULT now(),
  CONSTRAINT dsr_one_per_resource_beneficiary_day UNIQUE (resource_id, dsr_date, beneficiary_id),
  CONSTRAINT dsr_submitted_is_complete CHECK (
    status <> 'Submitted' OR (
      submitted_at IS NOT NULL
      AND time_in IS NOT NULL
      AND children_morning IS NOT NULL
      AND children_afternoon IS NOT NULL
      AND stock_rag IS NOT NULL
      AND book_rag IS NOT NULL
      AND overall_rag IS NOT NULL
    )
  )
);

CREATE INDEX IF NOT EXISTS dsr_header_beneficiary_date_idx ON dsr_header (beneficiary_id, dsr_date);

-- Databases that already ran the first version of this file have the old
-- column names (children_at_930 / active_children_1230_2pm), which the app's
-- camelCase <-> snake_case conversion can't map (a digit after an underscore
-- doesn't survive the round trip). Rename them once; a no-op on a fresh
-- database. The CHECK constraints follow the rename automatically.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'dsr_header' AND column_name = 'children_at_930') THEN
    ALTER TABLE dsr_header RENAME COLUMN children_at_930 TO children_morning;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'dsr_header' AND column_name = 'active_children_1230_2pm') THEN
    ALTER TABLE dsr_header RENAME COLUMN active_children_1230_2pm TO children_afternoon;
  END IF;
END $$;

-- One DSR per facilitator, per beneficiary, per day (two resources can share a
-- beneficiary, and one resource can cover several beneficiaries in a day).
-- The first version of this file allowed one per facilitator per day; swap
-- the old rule for the new one. A no-op on a fresh database.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dsr_one_per_resource_per_day') THEN
    ALTER TABLE dsr_header DROP CONSTRAINT dsr_one_per_resource_per_day;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dsr_one_per_resource_beneficiary_day') THEN
    ALTER TABLE dsr_header ADD CONSTRAINT dsr_one_per_resource_beneficiary_day UNIQUE (resource_id, dsr_date, beneficiary_id);
  END IF;
END $$;

-- EPL materials used was free text in the first version of this file; it is
-- now a list of material ids (material_master rows whose category is EPL).
-- Converting an existing column discards any old free-text value (it can't be
-- matched to a material). A no-op on a fresh database.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'dsr_header' AND column_name = 'epl_materials_used' AND data_type = 'text') THEN
    ALTER TABLE dsr_header ALTER COLUMN epl_materials_used TYPE TEXT[] USING '{}'::text[];
  END IF;
END $$;
ALTER TABLE dsr_header ALTER COLUMN epl_materials_used SET DEFAULT '{}';
UPDATE dsr_header SET epl_materials_used = '{}' WHERE epl_materials_used IS NULL;
ALTER TABLE dsr_header ALTER COLUMN epl_materials_used SET NOT NULL;

-- Materials used during the day: one row per material / activity / period.
CREATE TABLE IF NOT EXISTS dsr_detail (
  id                 TEXT PRIMARY KEY,
  dsr_id             TEXT NOT NULL REFERENCES dsr_header(id) ON DELETE CASCADE,
  material_id        TEXT NOT NULL REFERENCES material_master(id) ON DELETE RESTRICT,
  material_activity  TEXT,                               -- one of material_master.activities
  session_period     TEXT NOT NULL CHECK (session_period IN ('M', 'A'))   -- Morning / Afternoon
);

CREATE INDEX IF NOT EXISTS dsr_detail_dsr_idx ON dsr_detail (dsr_id);

-- The students who worked with that material (several allowed). If a
-- student is deleted from the master they drop out of past DSR lines too.
CREATE TABLE IF NOT EXISTS dsr_detail_students (
  dsr_detail_id  TEXT NOT NULL REFERENCES dsr_detail(id) ON DELETE CASCADE,
  student_id     TEXT NOT NULL REFERENCES student_master(id) ON DELETE CASCADE,
  PRIMARY KEY (dsr_detail_id, student_id)
);

-- ---------------------------------------------------------------------------
-- Audit visits
-- ---------------------------------------------------------------------------

-- The checklist. Rows like '1', '2' ... are section headings; rows like
-- '1.01' are the questions. The id IS the category number, and is TEXT on
-- purpose: as a number, 2.10 would collapse to 2.1 and sort wrongly.
-- sort_order is derived from the number (2.13 -> 2013, heading 3 -> 3000) so
-- a new question slots into place without renumbering anything.
CREATE TABLE IF NOT EXISTS audit_category_master (
  id           TEXT PRIMARY KEY,
  description  TEXT NOT NULL,
  is_heading   BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order   INTEGER NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT TRUE
);

-- Databases created from the first version of this file call the key column
-- category_no. Rename it once so the generic routes can use it; the foreign
-- key from audit_detail follows the rename. A no-op on a fresh database.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'audit_category_master' AND column_name = 'category_no') THEN
    ALTER TABLE audit_category_master RENAME COLUMN category_no TO id;
  END IF;
END $$;

-- Keep sort_order in step with the number (safe to re-run).
UPDATE audit_category_master
   SET sort_order = split_part(id, '.', 1)::int * 1000 + COALESCE(NULLIF(split_part(id, '.', 2), '')::int, 0)
 WHERE id ~ '^[0-9]+(\.[0-9]+)?$'
   AND sort_order IS DISTINCT FROM
       (split_part(id, '.', 1)::int * 1000 + COALESCE(NULLIF(split_part(id, '.', 2), '')::int, 0));

CREATE TABLE IF NOT EXISTS audit_header (
  id               TEXT PRIMARY KEY,                     -- Audit ID
  audit_date       DATE NOT NULL,
  time_from        TEXT,
  time_to          TEXT,
  beneficiary_id   TEXT REFERENCES beneficiaries(id) ON DELETE SET NULL,
  facilitator1_id  TEXT REFERENCES resources(id) ON DELETE SET NULL,
  facilitator2_id  TEXT REFERENCES resources(id) ON DELETE SET NULL,   -- optional
  visit_remarks    TEXT,
  visit_number     INTEGER NOT NULL CHECK (visit_number >= 1),
  status           TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Submitted')),
  submitted_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ DEFAULT now(),
  updated_at       TIMESTAMPTZ DEFAULT now(),
  CONSTRAINT audit_visit_number_per_beneficiary UNIQUE (beneficiary_id, visit_number),
  CONSTRAINT audit_distinct_facilitators CHECK (facilitator2_id IS NULL OR facilitator2_id <> facilitator1_id),
  CONSTRAINT audit_submitted_has_timestamp CHECK (status <> 'Submitted' OR submitted_at IS NOT NULL)
);

-- Visit number = 1, 2, 3 ... per beneficiary. Leave it NULL on insert and the
-- database assigns the next one (a BEFORE trigger runs before the NOT NULL
-- check). If two visits are saved at the very same instant, the unique
-- constraint above rejects one of them and the API can retry.
CREATE OR REPLACE FUNCTION set_audit_visit_number() RETURNS trigger AS $$
BEGIN
  IF NEW.visit_number IS NULL THEN
    SELECT COALESCE(MAX(visit_number), 0) + 1
      INTO NEW.visit_number
      FROM audit_header
     WHERE beneficiary_id IS NOT DISTINCT FROM NEW.beneficiary_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_header_visit_number ON audit_header;
CREATE TRIGGER audit_header_visit_number
  BEFORE INSERT ON audit_header
  FOR EACH ROW EXECUTE FUNCTION set_audit_visit_number();

CREATE INDEX IF NOT EXISTS audit_header_beneficiary_idx ON audit_header (beneficiary_id, audit_date);

-- One row per checklist question answered in a visit.
-- status_flag: Y = Yes, N = No, NA = Not applicable, UN = Unknown to me;
-- NULL (blank) until answered.  rating: 1 Very bad, 2 Bad, 3 OK, 4 Very good.
CREATE TABLE IF NOT EXISTS audit_detail (
  id           TEXT PRIMARY KEY,
  audit_id     TEXT NOT NULL REFERENCES audit_header(id) ON DELETE CASCADE,
  category_no  TEXT NOT NULL REFERENCES audit_category_master(id) ON DELETE RESTRICT,
  status_flag  TEXT CHECK (status_flag IN ('Y', 'N', 'NA', 'UN')),
  rating       SMALLINT CHECK (rating BETWEEN 1 AND 4),
  remarks      TEXT,
  CONSTRAINT audit_detail_audit_category_unique UNIQUE (audit_id, category_no)
);

-- ---------------------------------------------------------------------------
-- Content: tied to a material (several files per material), not to a
-- service category. Added as ALTERs so the existing LSP content table is
-- reused: file_type holds Video / Document / etc., and file_url / storage_path
-- point at the file in R2. The file's display name is file_name; title is no
-- longer required. Rows created in LSP days have no material_id -- the admin
-- Content screen flags them so they can be linked to a material or removed.
-- ---------------------------------------------------------------------------

ALTER TABLE content DROP COLUMN IF EXISTS category_id;
ALTER TABLE content ALTER COLUMN title DROP NOT NULL;
ALTER TABLE content ADD COLUMN IF NOT EXISTS material_id TEXT REFERENCES material_master(id) ON DELETE SET NULL;
ALTER TABLE content ADD COLUMN IF NOT EXISTS file_name TEXT;
-- One of the selected material's activities (material_master.activities); optional.
ALTER TABLE content ADD COLUMN IF NOT EXISTS activity TEXT;
ALTER TABLE content ADD COLUMN IF NOT EXISTS remarks TEXT;
CREATE INDEX IF NOT EXISTS content_material_idx ON content (material_id);

-- ---------------------------------------------------------------------------
-- Uploads: linked to a material ("Link to Materials/Work"), not to a service
-- category. Optional -- an upload can be general work with no material.
-- Existing rows lose their old category link (the column is dropped).
-- ---------------------------------------------------------------------------

ALTER TABLE uploads ADD COLUMN IF NOT EXISTS material_id TEXT REFERENCES material_master(id) ON DELETE SET NULL;
ALTER TABLE uploads DROP COLUMN IF EXISTS category_id;
CREATE INDEX IF NOT EXISTS uploads_material_idx ON uploads (material_id);

-- ---------------------------------------------------------------------------
-- DSR approvals (the admin "override" for DSRs). The Admin gives a facilitator
-- permission to file a DSR for ONE date at ONE beneficiary -- e.g. when they
-- couldn't time in, or forgot to file on the day. With an active approval the
-- "today only" and "needs attendance" rules are waived for that combination
-- (never for a future date). It is used up once that DSR is submitted, and the
-- Admin can switch it off (active = false) or delete it.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dsr_override (
  id              TEXT PRIMARY KEY,
  resource_id     TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  beneficiary_id  TEXT NOT NULL REFERENCES beneficiaries(id) ON DELETE CASCADE,
  dsr_date        DATE NOT NULL,
  reason          TEXT NOT NULL,
  active          BOOLEAN NOT NULL DEFAULT TRUE,
  granted_by      TEXT REFERENCES resources(id) ON DELETE SET NULL,
  granted_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT dsr_override_unique UNIQUE (resource_id, dsr_date, beneficiary_id)
);

CREATE INDEX IF NOT EXISTS dsr_override_resource_date_idx ON dsr_override (resource_id, dsr_date);

-- ---------------------------------------------------------------------------
-- Leave and permission requests. One table for both kinds (request_type):
--   Leave      -- from leave_from to leave_to (whole days)
--   Permission -- on permission_date, from permission_from to permission_to
--                 (times are text like "10:30", the same as attendance times)
-- A facilitator raises a request (Pending); the Admin approves or rejects it,
-- and can also raise one on a resource's behalf. updated_by / updated_at record
-- who last changed it and when. reason and admin_remarks are optional notes.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS leave_permission (
  id               TEXT PRIMARY KEY,
  resource_id      TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  request_type     TEXT NOT NULL CHECK (request_type IN ('Leave', 'Permission')),
  leave_from       DATE,
  leave_to         DATE,
  permission_date  DATE,
  permission_from  TEXT,
  permission_to    TEXT,
  reason           TEXT,
  status           TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Approved', 'Rejected')),
  admin_remarks    TEXT,
  updated_by       TEXT REFERENCES resources(id) ON DELETE SET NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT leave_permission_leave_ok CHECK (
    request_type <> 'Leave' OR (leave_from IS NOT NULL AND leave_to IS NOT NULL AND leave_to >= leave_from)
  ),
  CONSTRAINT leave_permission_permission_ok CHECK (
    request_type <> 'Permission' OR (permission_date IS NOT NULL AND permission_from IS NOT NULL AND permission_to IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS leave_permission_resource_idx ON leave_permission (resource_id, status);

-- ---------------------------------------------------------------------------
-- Audit Facilitator is a ROLE on the resource (resources.role = 'Audit
-- Facilitator'), alongside Facilitator and Admin. It can do everything a
-- Facilitator can, plus record audit visits.
--
-- The first version of this file used a yes/no flag (is_audit_facilitator) on a
-- Facilitator instead. Anyone flagged becomes an Audit Facilitator, and the flag
-- goes. A no-op on a fresh database.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'resources' AND column_name = 'is_audit_facilitator') THEN
    UPDATE resources SET role = 'Audit Facilitator' WHERE is_audit_facilitator IS TRUE AND role = 'Facilitator';
    ALTER TABLE resources DROP COLUMN is_audit_facilitator;
  END IF;
END $$;

-- Who recorded each audit (the Audit Facilitator). Facilitator 1 / 2 on the
-- audit are the facilitators being visited at that beneficiary, not the auditor.
ALTER TABLE audit_header ADD COLUMN IF NOT EXISTS auditor_id TEXT REFERENCES resources(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS audit_header_auditor_idx ON audit_header (auditor_id);

-- ---------------------------------------------------------------------------
-- Exception reviews: the "Done" tick on the Admin dashboard's Exceptions tab.
-- (Also available on its own as db/add-exception-review.sql.)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS exception_review (
  id              TEXT PRIMARY KEY,
  exception_key   TEXT NOT NULL,
  exception_type  TEXT NOT NULL CHECK (exception_type IN ('rag', 'noDsr', 'late', 'nonAssigned', 'audit')),
  reviewed_by     TEXT REFERENCES resources(id) ON DELETE SET NULL,
  reviewed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  remarks         TEXT,
  CONSTRAINT exception_review_key_unique UNIQUE (exception_key)
);
