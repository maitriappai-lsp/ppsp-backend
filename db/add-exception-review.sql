-- Adds the table behind the Exceptions tab's "Done" tick on the Admin dashboard.
-- Safe to run more than once. Run it on the database BEFORE deploying the backend
-- that uses it (Neon console -> SQL Editor, or: psql "<connection string>" -f db/add-exception-review.sql).
--
-- One row per exception an Admin / Programme Admin has marked as dealt with.
-- exception_key identifies the exception, for example
--   rag|DSR-0012|Red-Green-Amber    (a DSR with Stock Red, Book Green, Overall Amber)
--   noDsr|RES-0003|2026-12-01|BEN-0002
--   late|ATT-0045      nonAssigned|ATT-0046      audit|BEN-0002|AUD-0009|AUD-0004
-- Because a DSR's ratings and an audit's two visits are part of the key, an exception
-- comes back by itself if the DSR's ratings change or a newer audit is submitted.
-- Un-ticking deletes the row.

CREATE TABLE IF NOT EXISTS exception_review (
  id              TEXT PRIMARY KEY,
  exception_key   TEXT NOT NULL,
  exception_type  TEXT NOT NULL CHECK (exception_type IN ('rag', 'noDsr', 'late', 'nonAssigned', 'audit')),
  reviewed_by     TEXT REFERENCES resources(id) ON DELETE SET NULL,
  reviewed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  remarks         TEXT,
  CONSTRAINT exception_review_key_unique UNIQUE (exception_key)
);
