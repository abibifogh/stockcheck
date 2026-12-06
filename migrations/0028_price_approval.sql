-- A change of price waits for an administrator, and stock is costed first in,
-- first out.
--
-- When a delivery line's unit price is not what was last paid for the item
-- (up or down), the line is held here instead of going into stock. The rest of
-- the delivery goes in as usual. An administrator approves the new price, and
-- the line goes into stock as a new batch at it, or rejects it, and the line
-- goes in at the price last paid. Either way it becomes an ordinary purchase,
-- dated the day it was delivered, and the hold keeps which one it became.
--
-- The first delivery of an item has nothing to compare with and is never held.
--
-- `kind` 'reprice' is a line already in stock whose price Odoo changed
-- afterwards: approving changes that purchase's price; rejecting leaves it.
-- `status` is pending, approved, rejected, or withdrawn (Odoo changed it back,
-- or the order line was cancelled, before anybody decided).
--
-- `odoo_line_id` is unique among the lines waiting, so a line from Odoo that
-- is waiting here is not taken a second time while it waits.
CREATE TABLE IF NOT EXISTS price_holds (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  day            TEXT    NOT NULL,
  ingredient_id  INTEGER NOT NULL REFERENCES ingredients (id),
  qty            REAL    NOT NULL,
  unit_cost      REAL    NOT NULL,
  previous_cost  REAL    NOT NULL,
  supplier       TEXT,
  note           TEXT,
  location       TEXT,
  po_ref         TEXT,
  odoo_line_id   INTEGER,
  source         TEXT    NOT NULL DEFAULT 'delivery',
  kind           TEXT    NOT NULL DEFAULT 'new',
  status         TEXT    NOT NULL DEFAULT 'pending',
  recorded_by    TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  decided_by     TEXT,
  decided_at     TEXT,
  decision_note  TEXT,
  purchase_id    INTEGER REFERENCES purchases (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_price_holds_status ON price_holds (status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_price_holds_odoo ON price_holds (odoo_line_id)
  WHERE odoo_line_id IS NOT NULL AND status = 'pending';

-- The storeroom batches each issued line was taken from, oldest first, as
-- JSON: [{"qty": 10, "unitCost": 14}, ...]. The kitchen receives them as those
-- same batches at those same prices. Lines issued before this have none, and
-- reach the kitchen at the single price fixed on the line, as they did.
ALTER TABLE store_request_lines ADD COLUMN batches TEXT;

-- On unless an administrator turns it off.
INSERT OR IGNORE INTO settings (key, value) VALUES ('price_approval', '1');
