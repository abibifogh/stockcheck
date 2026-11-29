import { Batches } from './fifo.js';

/**
 * The storeroom.
 *
 * Deliveries land here; departments ask for things; the storekeeper issues
 * them. Its stock is simple arithmetic rather than a ledger: what was on the
 * shelf when tracking began, plus what was delivered into it, less what was
 * issued. The cost of each issue is fixed when it is issued, so the
 * storeroom's own figure is a quantity and the money lives on the issue.
 */

/** Statuses in which an issue has left the shelf. */
export const ISSUED_STATUSES = ['issued', 'received'];

/** After this long an issue nobody confirmed is taken as received. */
export const AUTO_RECEIVE_HOURS = 24;

/** When something is needed, in the words the screens use. */
export const NEEDED = {
  now: 'Now',
  today: 'Today',
  tomorrow: 'Tomorrow morning',
};

/**
 * The departments that may ask, in the order an administrator gave them.
 *
 * One per line or comma separated. Never empty: a storeroom with nobody to
 * issue to is a configuration mistake, and "Kitchen" is what it was before.
 */
export function departmentsOf(settings) {
  const list = String(settings?.store_departments ?? '')
    .split(/[\n,]+/)
    .map((d) => d.trim())
    .filter(Boolean);
  const unique = [...new Set(list)];
  return unique.length ? unique : ['Kitchen'];
}

/**
 * The breakfast kitchen: the first department.
 *
 * What it receives is breakfast stock and appears in the cost per guest. What
 * the others receive left the storeroom and is theirs.
 */
export function kitchenDepartment(settings) {
  return departmentsOf(settings)[0];
}

/** Where a new delivery lands. 'kitchen' until the storeroom migration has run. */
export function deliveriesTo(settings) {
  return settings?.deliveries_to === 'store' ? 'store' : 'kitchen';
}

const round = (n, places = 4) => {
  const f = 10 ** places;
  return Math.round(Number(n) * f) / f;
};

/**
 * The storeroom's shelf, item by item, as batches (lib/fifo.js).
 *
 * Replays everything in date order: the stock on the shelf when tracking
 * began, then deliveries into the storeroom, issues and scraps. Within a day,
 * what arrived goes on the shelf before anything leaves it. Each delivery is a
 * batch at the price paid for it; issues and scraps take the oldest first.
 *
 * Returns the items (food, supplies and services alike, as the catalogue has
 * them), a Map of item id → Batches, and the totals each was built from.
 */
export async function storeLedger(db) {
  const [items, delivered, issued, scrapped, firstPaid] = await Promise.all([
    db.prepare(
      `SELECT i.id, i.name, i.unit, i.kind, i.active, i.requestable, i.store_opening, i.store_par,
              i.default_unit_cost, c.name AS category_name
         FROM ingredients i JOIN categories c ON c.id = i.category_id
        ORDER BY c.sort_order, c.name, i.sort_order, i.name`,
    ).all(),
    db.prepare(
      `SELECT ingredient_id, day, qty, unit_cost FROM purchases
        WHERE location = 'store' ORDER BY day, id`,
    ).all(),
    db.prepare(
      `SELECT l.ingredient_id, r.day, l.issued AS qty
         FROM store_request_lines l JOIN store_requests r ON r.id = l.request_id
        WHERE r.status IN ('issued', 'received') AND l.issued > 0
        ORDER BY r.day, r.issued_at, l.id`,
    ).all(),
    // Written off by an administrator. None before update 0027.
    db.prepare('SELECT ingredient_id, day, qty FROM store_scraps ORDER BY day, id').all()
      .catch(() => ({ results: [] })),
    db.prepare(
      `SELECT p.ingredient_id, p.unit_cost FROM purchases p
         JOIN (SELECT ingredient_id, MIN(day || '-' || printf('%08d', id)) AS oldest
                 FROM purchases GROUP BY ingredient_id) f
           ON f.ingredient_id = p.ingredient_id AND f.oldest = p.day || '-' || printf('%08d', p.id)`,
    ).all(),
  ]);

  const first = new Map((firstPaid.results ?? []).map((r) => [r.ingredient_id, Number(r.unit_cost) || 0]));
  const batches = new Map();
  const totals = new Map();
  for (const i of items.results ?? []) {
    // What was on the shelf before anything was recorded has no invoice. It
    // is taken at the item's standard cost, or failing that at the first
    // price ever paid for it, so the first issue out of it is not free.
    const openingCost = Number(i.default_unit_cost) > 0 ? Number(i.default_unit_cost) : (first.get(i.id) ?? 0);
    const b = new Batches(openingCost);
    const opening = Number(i.store_opening) || 0;
    if (opening > 0) b.add(opening, openingCost, null);
    else if (opening < 0) b.take(-opening);
    batches.set(i.id, b);
    totals.set(i.id, { opening, delivered: 0, issued: 0, scrapped: 0 });
  }

  // One timeline, so a delivery between two issues is taken in its turn.
  const events = [
    ...(delivered.results ?? []).map((r) => ({ ...r, kind: 'in' })),
    ...(issued.results ?? []).map((r) => ({ ...r, kind: 'issued' })),
    ...(scrapped.results ?? []).map((r) => ({ ...r, kind: 'scrapped' })),
  ].map((e, order) => ({ ...e, order }));
  events.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1
    : (a.kind === 'in') !== (b.kind === 'in') ? (a.kind === 'in' ? -1 : 1)
      : a.order - b.order));

  for (const e of events) {
    const b = batches.get(e.ingredient_id);
    if (!b) continue;
    const t = totals.get(e.ingredient_id);
    const q = Number(e.qty) || 0;
    if (e.kind === 'in') {
      b.add(q, e.unit_cost, e.day);
      t.delivered += q;
    } else if (q < 0) {
      // A reset that brought a negative shelf back up to zero.
      b.add(-q, b.lastCost, e.day);
      t[e.kind] += q;
    } else {
      b.take(q);
      t[e.kind] += q;
    }
  }
  return { items: items.results ?? [], batches, totals };
}

/**
 * Every item's storeroom stock, as of now.
 *
 * Items are the catalogue's, food and supplies both. Stock is valued first in,
 * first out: every batch on the shelf at the price paid for it. `unitCost` is
 * what a unit on the shelf is worth across those batches, and `nextCost` the
 * price the next one issued will go out at.
 */
export async function storeStock(db) {
  const { items, batches, totals } = await storeLedger(db);

  // A service or fee (a porter's fee) is paid for but never held anywhere.
  return items.filter((i) => (i.kind ?? 'food') !== 'service').map((i) => {
    const b = batches.get(i.id);
    const t = totals.get(i.id);
    const stock = round(b.stock);
    const par = Number(i.store_par) || 0;
    return {
      id: i.id,
      name: i.name,
      unit: i.unit,
      kind: i.kind ?? 'food',
      category: i.category_name,
      active: Boolean(i.active),
      requestable: Boolean(i.requestable),
      opening: t.opening,
      delivered: round(t.delivered),
      issued: round(t.issued),
      scrapped: round(t.scrapped),
      stock,
      par,
      low: par > 0 ? stock < par : stock <= 0,
      unitCost: round(b.averageCost),
      nextCost: round(b.nextCost),
      value: Math.round(Math.max(b.value, 0) * 100) / 100,
      batches: b.snapshot(),
    };
  });
}

/**
 * What was last paid for each item, wherever it was delivered.
 *
 * What a new delivery's price is compared with (lib/prices.js): a different
 * one waits for an administrator. Also the number the delivery form pre-fills.
 * Issues are costed from the storeroom's batches (storeLedger), not this.
 */
export async function lastCosts(db) {
  const rows = await db.prepare(
    `SELECT p.ingredient_id, p.unit_cost
       FROM purchases p
       JOIN (
         SELECT ingredient_id, MAX(day || '-' || printf('%08d', id)) AS newest
           FROM purchases GROUP BY ingredient_id
       ) latest
         ON latest.ingredient_id = p.ingredient_id
        AND latest.newest = p.day || '-' || printf('%08d', p.id)`,
  ).all();
  return new Map((rows.results ?? []).map((r) => [r.ingredient_id, Number(r.unit_cost) || 0]));
}

/**
 * Take as received whatever was issued long enough ago and never confirmed.
 *
 * Run whenever the requests are read, rather than on a timer: this Worker has
 * no schedule, and nothing depends on the exact minute. Marked as automatic,
 * so the manager can see which ones nobody actually checked.
 */
export async function autoReceive(db) {
  return db.prepare(
    `UPDATE store_requests
        SET status = 'received', received_auto = 1, received_at = datetime('now'),
            received_by = 'Nobody — taken as received after ${AUTO_RECEIVE_HOURS} hours'
      WHERE status = 'issued' AND issued_at <= datetime('now', '-${AUTO_RECEIVE_HOURS} hours')`,
  ).run();
}

/**
 * Where a delivery being recorded lands.
 *
 * What the person chose, if they chose; otherwise the setting. `null` before
 * the storeroom migration has run, which tells the caller to write the row as
 * it always did — with no location column to write to.
 */
/**
 * Where each line of a delivery goes.
 *
 * An item set to "Go straight to the kitchen" (requestable = 0) is never kept
 * in the storeroom, so its deliveries always land in the kitchen, whatever the
 * delivery as a whole says. Everything else goes where deliveryLocation says.
 *
 * Returns a function of the ingredient id. Before the storeroom update (0024)
 * there is no location column, and every line is null, as before.
 */
export async function deliveryPlacer(db, requested) {
  const location = await deliveryLocation(db, requested);
  if (!location) return () => null;
  const rows = await db.prepare('SELECT id FROM ingredients WHERE requestable = 0').all().catch(() => ({ results: [] }));
  const kitchenOnly = new Set((rows.results ?? []).map((r) => r.id));
  return (ingredientId) => (kitchenOnly.has(Number(ingredientId)) ? 'kitchen' : location);
}

export async function deliveryLocation(db, requested) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'deliveries_to'").first().catch(() => null);
  if (!row) return null;
  if (requested === 'store' || requested === 'kitchen') return requested;
  return row.value === 'kitchen' ? 'kitchen' : 'store';
}
