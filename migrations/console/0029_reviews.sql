CREATE TABLE IF NOT EXISTS reviews (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT    NOT NULL,
  ref          TEXT    NOT NULL,
  status       TEXT    NOT NULL,
  reason       TEXT,
  by_name      TEXT,
  by_id        INTEGER,
  at           TEXT    NOT NULL DEFAULT (datetime('now')),
  resolved_by  TEXT,
  resolved_at  TEXT,
  outcome      TEXT,
  UNIQUE (kind, ref)
);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews (status, at);
CREATE TABLE IF NOT EXISTS review_notes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL,
  ref         TEXT    NOT NULL,
  author      TEXT    NOT NULL,
  author_id   INTEGER,
  admin       INTEGER NOT NULL DEFAULT 0,
  body        TEXT    NOT NULL,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_review_notes_item ON review_notes (kind, ref, id);
