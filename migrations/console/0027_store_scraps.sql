CREATE TABLE IF NOT EXISTS store_scraps (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ingredient_id INTEGER NOT NULL REFERENCES ingredients (id),
  qty           REAL    NOT NULL,
  unit_cost     REAL,
  reason        TEXT    NOT NULL,
  day           TEXT    NOT NULL,
  scrapped_by   TEXT    NOT NULL,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_store_scraps_item ON store_scraps (ingredient_id);
