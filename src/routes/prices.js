import {
  HttpError, badRequest, isMissingTable, json, readJson, str,
} from '../lib/http.js';
import { assertDayWritable } from '../lib/locks.js';
import { describeChange } from '../lib/prices.js';

/**
 * Price changes waiting for an administrator (see lib/prices.js).
 *
 * Approving puts the line into stock as a new batch at the new price;
 * rejecting puts it in at the price last paid. Either way it becomes an
 * ordinary purchase dated the day it was delivered, and the hold records which
 * purchase it became, who decided, and when.
 */

const MIGRATION_NEEDED = 'Price approval needs a database update that has not been run yet: '
  + '0028_price_approval.sql. Run it from the Breakfast database button, then try again.';

async function guarded(work) {
  try {
    return await work();
  } catch (err) {
    if (isMissingTable(err)) throw new HttpError(409, MIGRATION_NEEDED);
    throw err;
  }
}

const shape = (r) => {
  const unitCost = Number(r.unit_cost) || 0;
  const previous = Number(r.previous_cost) || 0;
  return {
    id: r.id,
    day: r.day,
    ingredientId: r.ingredient_id,
    name: r.item_name,
    unit: r.item_unit,
    qty: Number(r.qty) || 0,
    unitCost,
    previousCost: previous,
    change: previous > 0 ? Math.round(((unitCost - previous) / previous) * 1000) / 10 : null,
    value: Math.round((Number(r.qty) || 0) * unitCost * 100) / 100,
    supplier: r.supplier ?? null,
    location: r.location ?? null,
    po: r.po_ref ?? null,
    source: r.source,
    status: r.status,
    recordedBy: r.recorded_by ?? null,
    createdAt: r.created_at,
    decidedBy: r.decided_by ?? null,
    decidedAt: r.decided_at ?? null,
    decisionNote: r.decision_note ?? null,
    purchaseId: r.purchase_id ?? null,
  };
};

const SELECT = `SELECT h.*, i.name AS item_name, i.unit AS item_unit
                  FROM price_holds h JOIN ingredients i ON i.id = h.ingredient_id`;

/** What is waiting, and the last few decided. Waiting lines are what someone recorded, so anyone recording deliveries may see them. */
export async function listHolds(ctx) {
  return guarded(async () => {
    const [pending, decided] = await Promise.all([
      ctx.db.prepare(`${SELECT} WHERE h.status = 'pending' ORDER BY h.created_at, h.id`).all(),
      ctx.db.prepare(`${SELECT} WHERE h.status <> 'pending' ORDER BY h.decided_at DESC, h.id DESC LIMIT 30`).all(),
    ]);
    return json({
      pending: (pending.results ?? []).map(shape),
      decided: (decided.results ?? []).map(shape),
    });
  }).catch((err) => {
    // Before the update there is simply nothing waiting.
    if (err instanceof HttpError && err.status === 409) return json({ pending: [], decided: [], needsUpdate: true });
    throw err;
  });
}

/**
 * Approve or reject held lines.
 *
 * Body: { ids: [..], decision: 'approve' | 'reject', note }. Each is claimed
 * before it is written, so two administrators deciding at once cannot put the
 * same line into stock twice.
 */
export async function decideHolds(ctx) {
  const body = await readJson(ctx.request);
  return guarded(async () => {
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.id]).map(Number))]
      .filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) throw badRequest('Choose at least one price to decide.');
    if (ids.length > 200) throw badRequest('Decide at most 200 at a time.');
    const decision = body.decision === 'approve' ? 'approved' : body.decision === 'reject' ? 'rejected' : null;
    if (!decision) throw badRequest('Say whether the new price is approved or rejected.');
    const note = str(body.note, 'Note', { max: 300 });
    const who = ctx.session.user.name;

    const done = [];
    const skipped = [];
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      const row = await ctx.db.prepare(`${SELECT} WHERE h.id = ?`).bind(id).first();
      if (!row) { skipped.push({ id, why: 'not found' }); continue; }
      if (row.status !== 'pending') { skipped.push({ id, name: row.item_name, why: `already ${row.status}` }); continue; }
      try {
        // eslint-disable-next-line no-await-in-loop
        await assertDayWritable(ctx.db, row.day);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        skipped.push({ id, name: row.item_name, why: err.message });
        continue;
      }

      // eslint-disable-next-line no-await-in-loop
      const claimed = await ctx.db.prepare(
        `UPDATE price_holds SET status = ?, decided_by = ?, decided_at = datetime('now'), decision_note = ?
          WHERE id = ? AND status = 'pending'`,
      ).bind(decision, who, note, id).run();
      if (!claimed.meta?.changes) { skipped.push({ id, name: row.item_name, why: 'decided by somebody else a moment ago' }); continue; }

      const unitCost = decision === 'approved' ? Number(row.unit_cost) : Number(row.previous_cost);
      const location = row.location ?? null;
      let purchase;
      try {
        // eslint-disable-next-line no-await-in-loop
        purchase = await ctx.db.prepare(
          `INSERT INTO purchases (day, ingredient_id, qty, unit_cost, supplier, note, po_ref, odoo_line_id${location ? ', location' : ''})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?${location ? ', ?' : ''}) RETURNING id`,
        ).bind(
          row.day, row.ingredient_id, row.qty, unitCost, row.supplier ?? null, row.note ?? null,
          row.po_ref ?? null, row.odoo_line_id ?? null, ...(location ? [location] : []),
        ).first();
      } catch (err) {
        // Put it back as it was, so it can be decided again.
        // eslint-disable-next-line no-await-in-loop
        await ctx.db.prepare(
          "UPDATE price_holds SET status = 'pending', decided_by = NULL, decided_at = NULL, decision_note = NULL WHERE id = ?",
        ).bind(id).run().catch(() => {});
        throw err;
      }

      // eslint-disable-next-line no-await-in-loop
      await ctx.db.batch([
        ctx.db.prepare('UPDATE price_holds SET purchase_id = ? WHERE id = ?').bind(purchase.id, id),
        ctx.db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)').bind(
          `${who} (${ctx.session.user.role})`,
          decision === 'approved' ? 'price.approve' : 'price.reject',
          row.item_name,
          JSON.stringify({
            day: row.day, qty: row.qty, price: describeChange(row.previous_cost, row.unit_cost), recordedAt: unitCost, note,
          }),
        ),
      ]);
      if (row.odoo_line_id) {
        // What Odoo said was coming now points at the purchase it became.
        // eslint-disable-next-line no-await-in-loop
        await ctx.db.prepare('UPDATE odoo_expected SET purchase_id = ? WHERE odoo_line_id = ? AND purchase_id IS NULL')
          .bind(purchase.id, row.odoo_line_id).run().catch(() => {});
      }
      done.push({ id, name: row.item_name, unitCost, purchaseId: purchase.id });
    }

    if (!done.length && ids.length === 1) throw new HttpError(409, `${skipped[0].name ?? 'That price'}: ${skipped[0].why}.`);
    return json({ decision, done, skipped });
  });
}
