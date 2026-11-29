-- Scrapping storeroom stock.
--
-- An administrator can write stock off the storeroom's shelf: all of an item
-- or part of it, with the reason. Spoiled, broken, or recorded as delivered
-- into the storeroom when it actually went straight to the kitchen and has
-- been used there since.
--
-- A scrap takes stock off the storeroom and puts it nowhere else: it never
-- reaches the kitchen or the cost of breakfast. Each one is kept, with what it
-- was worth at the last price paid, so the storeroom report can say what was
-- written off and why.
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
