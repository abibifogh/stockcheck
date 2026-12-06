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
ALTER TABLE store_request_lines ADD COLUMN batches TEXT;
INSERT OR IGNORE INTO settings (key, value) VALUES ('price_approval', '1');
