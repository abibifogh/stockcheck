import { HttpError, isMissingTable } from './http.js';
import { assertDayWritable } from './locks.js';
import { emailAudience, notify } from './notify.js';
import { describeChange, priceGate, settleHold } from './prices.js';
import { pushToPeople } from './push.js';

/**
 * When an Odoo order line changes after it was recorded here.
 *
 * Each Odoo line is recorded once, by its line id. When it comes again (an
 * import by PO number, or Insight sending it) with a different quantity or
 * unit price, this follows Odoo:
 *
 *   on its way      — the quantity and price waiting to be received change.
 *   waiting a price — the held line takes the new figures; if the price is now
 *                     the one last paid, nothing is left to approve and it
 *                     goes into stock.
 *   in stock        — a new quantity corrects the stock. A new price waits for
 *                     an administrator like any other (a "re-price": approve
 *                     and that delivery takes the new price; reject and it
 *                     keeps its own). Once received, the quantity received is
 *                     what came and stands; only what was ordered is noted.
 *   closed month    — nothing moves. Administrators are told what Odoo says now.
 *
 * Every change is in the audit log, old and new.
 */

/** Below this, two figures are the same (Odoo's unit conversions leave dust). */
const SAME = 0.00005;
const differs = (a, b) => Math.abs((Number(a) || 0) - (Number(b) || 0)) > SAME;
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;

/**
 * Everything recorded here about each line: what was on its way, the purchase
 * it became, and anything waiting for a price. Tolerates the updates that add
 * those tables not having run.
 */
export async function currentOf(db, lineIds) {
  const out = new Map();
  const at = (id) => {
    if (!out.has(id)) out.set(id, { expected: null, purchase: null, hold: null, reprice: null });
    return out.get(id);
  };
  const ids = [...new Set(lineIds.map(Number).filter(Number.isFinite))];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const marks = chunk.map(() => '?').join(',');
    /* eslint-disable no-await-in-loop */
    const purchases = await db.prepare(`SELECT * FROM purchases WHERE odoo_line_id IN (${marks})`).bind(...chunk).all();
    for (const p of purchases.results ?? []) at(p.odoo_line_id).purchase = p;
    const expected = await db.prepare(`SELECT * FROM odoo_expected WHERE odoo_line_id IN (${marks})`).bind(...chunk).all()
      .catch((err) => { if (isMissingTable(err)) return { results: [] }; throw err; });
    for (const e of expected.results ?? []) at(e.odoo_line_id).expected = e;
    const holds = await db.prepare(
      `SELECT * FROM price_holds WHERE status = 'pending' AND odoo_line_id IN (${marks})`,
    ).bind(...chunk).all()
      .catch((err) => { if (isMissingTable(err)) return { results: [] }; throw err; });
    for (const h of holds.results ?? []) {
      if ((h.kind ?? 'new') === 'reprice') at(h.odoo_line_id).reprice = h;
      else at(h.odoo_line_id).hold = h;
    }
    /* eslint-enable no-await-in-loop */
  }
  return out;
}

/**
 * The figures a fresh reading of the line is compared with: what was ordered
 * (not what was received), at the latest price asked. Null when there is
 * nothing to compare (never here, or cancelled).
 */
export function referenceOf(cur) {
  if (!cur) return null;
  const { expected: e, purchase: p, hold: h, reprice: r } = cur;
  if (e?.state === 'cancelled' && !p && !h) return null;
  if (e?.state === 'expected') {
    return { qty: Number(e.qty), unitCost: Number(e.unit_cost), where: 'expected', ingredientId: e.ingredient_id };
  }
  const ordered = e?.state === 'received' ? Number(e.qty) : null;
  if (p) {
    return {
      qty: ordered ?? Number(p.qty), unitCost: Number(r ? r.unit_cost : p.unit_cost), where: 'stock', day: p.day, ingredientId: p.ingredient_id,
    };
  }
  if (h) {
    return {
      qty: ordered ?? Number(h.qty), unitCost: Number(h.unit_cost), where: 'held', day: h.day, ingredientId: h.ingredient_id,
    };
  }
  return null;
}

/** Whether Odoo's figures differ from what is here. */
export function hasChanged(cur, next) {
  const ref = referenceOf(cur);
  if (!ref) return false;
  return differs(ref.qty, next.qty) || differs(ref.unitCost, next.unitCost);
}

async function lockedBecause(db, day) {
  try {
    await assertDayWritable(db, day);
    return null;
  } catch (err) {
    if (err instanceof HttpError) return err.message;
    throw err;
  }
}

/**
 * Follow Odoo for one line. `next` is { qty, unitCost } in the item's own
 * unit (as the import converts them). Returns
 *
 *   { outcome: 'same' | 'updated' | 'held' | 'kept', from, to, reason }
 *
 * 'held' — a new price waits for an administrator; 'kept' — the month is
 * closed and nothing moved.
 */
export async function applyOdooChange(db, {
  lineId, cur, next, who, name = null, gate = null,
}) {
  const ref = referenceOf(cur);
  const to = { qty: round4(next.qty), unitCost: round4(next.unitCost) };
  if (!ref || !hasChanged(cur, to)) return { outcome: 'same', from: ref, to };
  const from = { qty: ref.qty, unitCost: ref.unitCost };
  const qtyChanged = differs(ref.qty, to.qty);
  const priceChanged = differs(ref.unitCost, to.unitCost);
  const { expected: e, purchase: p, hold: h, reprice: r } = cur;
  const received = e?.state === 'received';
  const prices = gate ?? await priceGate(db);
  const notes = [];
  let outcome = 'updated';

  const log = (extra = {}) => db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)').bind(
    who, 'odoo.change', name ?? String(lineId),
    JSON.stringify({ line: lineId, from, to, ...extra }),
  ).run();

  if (ref.where === 'expected') {
    // On its way: what will be received changes, nothing else.
    await db.prepare(
      "UPDATE odoo_expected SET qty = ?, unit_cost = ? WHERE odoo_line_id = ? AND state = 'expected'",
    ).bind(to.qty, to.unitCost, lineId).run();
    await log({ where: 'on its way' });
    return { outcome, from, to, reason: null };
  }

  if (ref.where === 'held') {
    // Not in stock yet: the waiting line takes Odoo's figures.
    if (qtyChanged) {
      if (received) {
        await db.prepare('UPDATE odoo_expected SET qty = ? WHERE odoo_line_id = ?').bind(to.qty, lineId).run();
        notes.push('received quantity stands');
      } else {
        await db.prepare('UPDATE price_holds SET qty = ? WHERE id = ?').bind(to.qty, h.id).run();
        h.qty = to.qty;
      }
    }
    if (priceChanged) {
      const nothingToApprove = !differs(to.unitCost, h.previous_cost) || !prices.on;
      const closed = nothingToApprove ? await lockedBecause(db, h.day) : null;
      if (nothingToApprove && !closed) {
        const settled = await settleHold(db, h, {
          status: 'approved',
          unitCost: to.unitCost,
          who: 'Odoo',
          note: !differs(to.unitCost, h.previous_cost) ? 'Odoo changed the price back to the one last paid' : 'Price approval is off',
        });
        notes.push(settled.claimed ? 'into stock' : 'already decided');
      } else {
        await db.prepare('UPDATE price_holds SET unit_cost = ? WHERE id = ?').bind(to.unitCost, h.id).run();
        outcome = 'held';
      }
    }
    await log({ where: 'waiting for a price', notes });
    return { outcome, from, to, reason: notes.join('; ') || null };
  }

  // In stock.
  const closed = await lockedBecause(db, p.day);
  if (closed) {
    await log({ where: 'in stock', kept: closed });
    return {
      outcome: 'kept', from, to, day: p.day,
      reason: `In stock on ${p.day}, which is closed, so nothing moved: ${closed}`,
    };
  }

  if (qtyChanged) {
    if (received) {
      // What came was counted at the door, and stands. Only what was ordered changes.
      await db.prepare('UPDATE odoo_expected SET qty = ? WHERE odoo_line_id = ?').bind(to.qty, lineId).run();
      notes.push('received quantity stands');
    } else {
      await db.prepare('UPDATE purchases SET qty = ? WHERE id = ?').bind(to.qty, p.id).run();
      if (r) await db.prepare('UPDATE price_holds SET qty = ? WHERE id = ?').bind(to.qty, r.id).run();
    }
  }

  if (priceChanged) {
    if (!differs(to.unitCost, p.unit_cost)) {
      // Back to the price in stock: nothing is left to decide.
      if (r) {
        await settleHold(db, r, { status: 'withdrawn', who: 'Odoo', note: 'Odoo changed the price back' });
        notes.push('re-price withdrawn');
      }
    } else if (prices.on) {
      if (r) {
        await db.prepare('UPDATE price_holds SET unit_cost = ? WHERE id = ?').bind(to.unitCost, r.id).run();
      } else {
        await db.prepare(
          `INSERT OR IGNORE INTO price_holds
             (day, ingredient_id, qty, unit_cost, previous_cost, supplier, note, location, po_ref, odoo_line_id,
              source, kind, recorded_by, purchase_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'odoo', 'reprice', ?, ?)`,
        ).bind(
          p.day, p.ingredient_id, received || !qtyChanged ? p.qty : to.qty, to.unitCost, p.unit_cost,
          p.supplier ?? null, p.note ?? null, p.location ?? null, p.po_ref ?? null, lineId, who, p.id,
        ).run();
      }
      outcome = 'held';
    } else {
      await db.prepare('UPDATE purchases SET unit_cost = ? WHERE id = ?').bind(to.unitCost, p.id).run();
    }
  }

  await log({ where: 'in stock', notes });
  return { outcome, from, to, reason: notes.join('; ') || null };
}

/**
 * Tell the administrators about what changed in Odoo: prices waiting for
 * them, and changes a closed month kept out. Never throws.
 *
 * `changes`: [{ name, unit, po, outcome, from, to, reason }]
 */
export async function announceChanges(db, env, { changes, who }) {
  const worth = changes.filter((c) => c.outcome === 'held' || c.outcome === 'kept');
  if (!worth.length) return;
  try {
    const said = worth.map((c) => {
      const bits = [];
      if (differs(c.from.qty, c.to.qty)) bits.push(`qty ${c.from.qty} → ${c.to.qty}${c.unit ? ` ${c.unit}` : ''}`);
      if (differs(c.from.unitCost, c.to.unitCost)) bits.push(`price ${describeChange(c.from.unitCost, c.to.unitCost)}`);
      const tail = c.outcome === 'kept' ? ' (closed month: nothing moved)' : ' (new price waiting for you)';
      return `${c.name}${c.po ? `, ${c.po}` : ''}: ${bits.join(', ')}${tail}`;
    });
    const kept = worth.filter((c) => c.outcome === 'kept').length;
    const title = worth.length === 1
      ? `Odoo changed ${worth[0].name}${worth[0].po ? ` on ${worth[0].po}` : ''}`
      : `Odoo changed ${worth.length} order lines`;
    const body = `${who === 'Insight' ? 'Insight sent' : `${who} imported`} order lines that changed in Odoo after they were recorded.`
      + (kept ? ' Lines in a closed month were left as they were.' : '');
    const link = '#/approvals';
    await Promise.all([
      notify(db, { kind: 'odoo_changed', audience: 'users', level: 'warn', title, body: `${body} ${said.slice(0, 3).join('; ')}`, link, actor: who }),
      pushToPeople(db, { permission: 'users', title, body: said.slice(0, 3).join('; '), url: link, tag: 'odoo-changed' }),
      emailAudience(db, env, {
        kind: 'odoo_changed', audience: 'users', subject: title, title,
        body: `${body}\n\n${said.map((s) => `• ${s}`).join('\n')}`, link, linkLabel: 'Open Approvals',
      }),
    ]);
  } catch {
    // Telling people is best effort.
  }
}
