-- The reviewer: one person who looks over everything waiting for a decision
-- and every daily report, and either approves, marks a report as reviewed, or
-- flags it for an administrator with a note.
--
-- `reviews` is the current state of one item: what kind it is (price,
-- correction, count, store, sheet, bakery) and which (`ref`: an id, or the day
-- for a report). reviewed: somebody looked and it is fine; flagged: it waits
-- for an administrator; resolved: the administrator dealt with it, or the
-- item was decided. One row per item, so flagging again replaces the state.
--
-- `review_notes` is what was said about it, in order: the reviewer's note when
-- flagging, the administrator's reply, anything after.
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
