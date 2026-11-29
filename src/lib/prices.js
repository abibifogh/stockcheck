import { emailAudience, notify } from './notify.js';
import { pushToPeople } from './push.js';
import { lastCosts } from './store.js';

/**
 * A change of price waits for an administrator.
 *
 * Every road a delivery comes in by (the delivery form, a single purchase, an
 * Odoo import, Insight's stock link, receiving what Odoo said was coming)
 * asks the gate about each line before writing it. A line whose unit price is
 * not what was last paid for the item, up or down, is held in price_holds
 * instead of becoming stock; the rest of the delivery goes in as usual.
 *
 * The first delivery of an item has no price to compare with, and goes in.
 * Before update 0028, or with the setting off, nothing is held.
 */

/** Below this, two prices are the same price (Odoo's unit conversions leave dust). */
const SAME = 0.00005;

export async function priceGate(db) {
  const [setting, table] = await Promise.all([
    db.prepare("SELECT value FROM settings WHERE key = 'price_approval'").first().catch(() => null),
    db.prepare('SELECT id FROM price_holds LIMIT 0').all().then(() => true, () => false),
  ]);
  const on = table && String(setting?.value ?? '1') === '1';
  const last = on ? await lastCosts(db) : new Map();
  return {
    on,
    /** The price last paid, when `unitCost` differs from it; otherwise null. */
    previous(ingredientId, unitCost) {
      if (!on) return null;
      const before = last.get(Number(ingredientId));
      if (before == null) return null;
      return Math.abs(Number(before) - (Number(unitCost) || 0)) > SAME ? Number(before) : null;
    },
  };
}

/**
 * The statement that holds one line. `INSERT OR IGNORE`, so a line from Odoo
 * already waiting is turned away by its key the way a recorded one is, and
 * the caller reads `meta.changes` to tell.
 */
export function holdLine(db, {
  day, ingredientId, qty, unitCost, previous, supplier = null, note = null, location = null,
  po = null, lineId = null, source = 'delivery', who = null,
}) {
  return db.prepare(
    `INSERT OR IGNORE INTO price_holds
       (day, ingredient_id, qty, unit_cost, previous_cost, supplier, note, location, po_ref, odoo_line_id, source, recorded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(day, ingredientId, qty, unitCost, previous, supplier, note, location, po, lineId, source, who);
}

/** How a change reads: "14.00 → 16.50 (+17.9%)". */
export function describeChange(previous, unitCost) {
  const pct = previous > 0 ? ((unitCost - previous) / previous) * 100 : null;
  const sign = pct != null && pct > 0 ? '+' : '';
  return `${Number(previous).toFixed(2)} → ${Number(unitCost).toFixed(2)}${pct == null ? '' : ` (${sign}${pct.toFixed(1)}%)`}`;
}

/**
 * Tell the administrators that prices are waiting: a notice, a push to their
 * phones, and an email. Never throws: being unable to tell somebody never
 * undoes the delivery.
 *
 * `lines`: [{ ingredientId, qty, unitCost, previous }]
 */
export async function announceHolds(db, env, { who, lines, where = 'a delivery' }) {
  if (!lines.length) return;
  try {
    const ids = [...new Set(lines.map((l) => Number(l.ingredientId)))];
    const marks = ids.map(() => '?').join(',');
    const rows = await db.prepare(`SELECT id, name, unit FROM ingredients WHERE id IN (${marks})`).bind(...ids).all();
    const names = new Map((rows.results ?? []).map((r) => [r.id, r]));
    const said = lines.map((l) => {
      const item = names.get(Number(l.ingredientId));
      return `${item?.name ?? `Item ${l.ingredientId}`}: ${describeChange(l.previous, l.unitCost)}`;
    });
    const title = lines.length === 1
      ? `New price for ${names.get(Number(lines[0].ingredientId))?.name ?? 'an item'}, waiting for you`
      : `${lines.length} new prices waiting for you`;
    const body = `${who} recorded ${where} at a price that is not what was last paid. `
      + 'The line waits, out of stock, until you approve or reject the price.';
    const link = '#/approvals';
    await Promise.all([
      notify(db, { kind: 'price_change', audience: 'users', level: 'warn', title, body: `${body} ${said.slice(0, 3).join('; ')}`, link, actor: who }),
      pushToPeople(db, { permission: 'users', title, body: said.slice(0, 3).join('; '), url: link, tag: 'price-holds' }),
      emailAudience(db, env, {
        kind: 'price_change',
        audience: 'users',
        subject: title,
        title,
        body: `${body}\n\n${said.map((s) => `• ${s}`).join('\n')}`,
        link,
        linkLabel: 'Approve or reject',
      }),
    ]);
  } catch {
    // Telling people is best effort.
  }
}
