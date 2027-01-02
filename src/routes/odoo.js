import {
  HttpError, badRequest, bool, int, isMissingTable, json, num, readJson, str,
} from '../lib/http.js';
import { assertDayNotAhead, assertDayWritable } from '../lib/locks.js';
import { isDay } from '../util/dates.js';
import { deliveryPlacer } from '../lib/store.js';
import { announceHolds, holdLine, priceGate } from '../lib/prices.js';
import {
  announceChanges, applyOdooChange, currentOf, referenceOf,
} from '../lib/odoo-changes.js';

/** Carry on after the response in the Worker; simply wait anywhere else. */
async function later(ctx, task) {
  const safe = Promise.resolve(task).catch(() => {});
  if (ctx.executionContext?.waitUntil) ctx.executionContext.waitUntil(safe);
  else await safe;
}
import {
  MAX_ORDERS, OdooError, configProblem, odooConfig, parsePoNumbers, readOrders, testConnection,
} from '../lib/odoo.js';

/**
 * Purchases pulled from Odoo by PO number.
 *
 * Three steps, and only the last one writes:
 *
 *   preview  — read the orders out of Odoo and say, line by line, what would
 *              come across, what is already here, and what nobody has matched
 *              to an ingredient yet.
 *   mappings — remember which ingredient an Odoo product is. Asked once per
 *              product; every later order uses the answer.
 *   import   — read the orders out of Odoo again and record them.
 *
 * Import reads Odoo itself rather than taking the lines the browser was shown.
 * The figures that land in the cost reports are Odoo's, not whatever a page
 * left open since yesterday happens to say — and nobody can type a price into
 * the request and have it recorded as though it came from the order.
 */

/** Unit costs keep four places: a crate at 100 over 30 eggs is 3.3333, not 3.33. */
export const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const money = (n) => Math.round(Number(n) * 100) / 100;

const MIGRATION_NEEDED = 'The Odoo import needs a database update that has not been run yet: '
  + 'migration 0022_odoo_purchases.sql. Run it in the D1 console, then try again.';

/** A missing table or column here means exactly one thing: 0022 has not run. */
async function guarded(work) {
  try {
    return await work();
  } catch (err) {
    if (isMissingTable(err)) throw new HttpError(409, MIGRATION_NEEDED);
    if (err instanceof OdooError) throw new HttpError(502, err.message);
    throw err;
  }
}

async function settingsOf(db) {
  const rows = await db.prepare("SELECT key, value FROM settings WHERE key LIKE 'odoo_%'").all();
  return Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));
}

async function configFor(ctx) {
  return odooConfig(await settingsOf(ctx.db), ctx.env);
}

export const mapKey = (productId, uomId) => `${productId}:${uomId ?? 0}`;

export async function loadMappings(db) {
  const rows = await db.prepare('SELECT * FROM odoo_product_map').all();
  return new Map((rows.results ?? []).map((r) => [mapKey(r.odoo_product_id, r.odoo_uom_id), r]));
}

export async function activeIngredients(db) {
  const rows = await db.prepare('SELECT id, name, unit FROM ingredients WHERE active = 1').all();
  return new Map((rows.results ?? []).map((r) => [r.id, r]));
}

/**
 * The Odoo lines already recorded here, and where — and the ones on their way
 * (offered by Insight, not yet received), which are not to be recorded a second
 * way either: they become stock when somebody taps Received.
 */
export async function alreadyImported(db, lineIds) {
  const out = new Map();
  // SQLite caps bound parameters; D1 at 100. Chunk well under it.
  for (let i = 0; i < lineIds.length; i += 90) {
    const chunk = lineIds.slice(i, i + 90);
    const marks = chunk.map(() => '?').join(',');
    // eslint-disable-next-line no-await-in-loop
    const rows = await db.prepare(
      `SELECT id, day, odoo_line_id FROM purchases
       WHERE odoo_line_id IN (${marks})`,
    ).bind(...chunk).all();
    for (const r of rows.results ?? []) out.set(r.odoo_line_id, { id: r.id, day: r.day });
    try {
      // eslint-disable-next-line no-await-in-loop
      const coming = await db.prepare(
        `SELECT odoo_line_id FROM odoo_expected
         WHERE state = 'expected' AND odoo_line_id IN (${marks})`,
      ).bind(...chunk).all();
      for (const r of coming.results ?? []) if (!out.has(r.odoo_line_id)) out.set(r.odoo_line_id, { expected: true });
    } catch (err) {
      // Before migration 0025 nothing can be on its way; the import works as it did.
      if (!isMissingTable(err)) throw err;
    }
    try {
      // Recorded, but waiting for an administrator to approve its new price.
      // eslint-disable-next-line no-await-in-loop
      const held = await db.prepare(
        `SELECT day, odoo_line_id FROM price_holds
         WHERE status = 'pending' AND odoo_line_id IN (${marks})`,
      ).bind(...chunk).all();
      for (const r of held.results ?? []) if (!out.has(r.odoo_line_id)) out.set(r.odoo_line_id, { id: null, day: r.day, held: true });
    } catch (err) {
      // Before update 0028 nothing is held.
      if (!isMissingTable(err)) throw err;
    }
  }
  // What each was recorded with, so a line Odoo has changed since can be told
  // from one that is simply here already.
  if (out.size) {
    const current = await currentOf(db, [...out.keys()]);
    for (const [id, done] of out) {
      const ref = referenceOf(current.get(id));
      if (ref) done.ref = ref;
    }
  }
  return out;
}

/**
 * What one Odoo line becomes here.
 *
 *   imported  — already recorded; importing again leaves it alone.
 *   expected  — on its way from Odoo (through Insight); it becomes stock when
 *               somebody taps Received under Purchases, not by importing.
 *   changed   — recorded (or on its way), but Odoo's quantity or price is not
 *               what was recorded. Importing follows Odoo (lib/odoo-changes.js).
 *               `was` holds the figures recorded here.
 *   ignored   — somebody said this product is not breakfast.
 *   unmatched — nobody has said which ingredient it is yet. Skipped by an
 *               import until they do, then picked up by the next one.
 *   ready     — will be recorded, converted into the ingredient's unit.
 */
export function classifyLine(line, { mappings, ingredients, imported }) {
  const done = imported.get(line.lineId);
  const map = mappings.get(mapKey(line.productId, line.uomId));
  const base = { ...line, mapping: null, ingredient: null, convertedQty: null, unitCost: null };

  if (map) {
    base.mapping = {
      ingredientId: map.ingredient_id ?? null,
      factor: Number(map.factor) || 1,
      ignored: Boolean(map.ignored),
    };
  }
  if (done) {
    // Changed in Odoo since: worked out with the same match it was recorded
    // with. A line since matched to a different item is left alone.
    const item = map && !map.ignored && map.ingredient_id ? ingredients.get(map.ingredient_id) : null;
    if (done.ref && item && done.ref.ingredientId === item.id) {
      const factor = Number(map.factor) || 1;
      const convertedQty = round4(line.qty * factor);
      const unitCost = round4(line.unitPrice / factor);
      if (Math.abs(convertedQty - done.ref.qty) > 0.00005 || Math.abs(unitCost - done.ref.unitCost) > 0.00005) {
        return {
          ...base,
          status: 'changed',
          ingredient: item,
          convertedQty,
          unitCost,
          was: { qty: done.ref.qty, unitCost: done.ref.unitCost, where: done.ref.where },
          purchaseId: done.id ?? null,
          importedDay: done.day ?? null,
        };
      }
    }
    if (done.expected) return { ...base, status: 'expected' };
    return { ...base, status: 'imported', purchaseId: done.id, importedDay: done.day };
  }
  if (map?.ignored) return { ...base, status: 'ignored' };

  const ingredient = map?.ingredient_id ? ingredients.get(map.ingredient_id) : null;
  if (!ingredient) {
    return {
      ...base,
      status: 'unmatched',
      // Matched once to something since retired is not matched now, and saying
      // so is kinder than showing a blank as though it were never asked.
      reason: map?.ingredient_id ? 'The ingredient it was matched to is no longer active.' : null,
    };
  }

  const factor = Number(map.factor) || 1;
  return {
    ...base,
    status: 'ready',
    ingredient: { id: ingredient.id, name: ingredient.name, unit: ingredient.unit },
    convertedQty: round4(line.qty * factor),
    unitCost: round4(line.unitPrice / factor),
  };
}

/**
 * The purchase row one Odoo line becomes. Shared by the import here and by
 * stock Insight sends (routes/odoo-stock.js), so a line is recorded the same
 * way whichever road it came by. `INSERT OR IGNORE`: the unique index on
 * odoo_line_id turns away a line already recorded, and the caller reads
 * `meta.changes` to tell.
 */
export function recordOdooLine(db, {
  day, ingredient, qty, unitCost, supplier, product, uom, po, lineId, location,
}) {
  return db.prepare(
    `INSERT OR IGNORE INTO purchases
       (day, ingredient_id, qty, unit_cost, supplier, note, po_ref, odoo_line_id${location ? ', location' : ''})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?${location ? ', ?' : ''})`,
  ).bind(
    day, ingredient.id, qty, unitCost,
    // The vendor exactly as Odoo has it. The supplier list governs what a
    // person may type; this was not typed, and refusing an agreed order
    // because a supplier was spelt differently here would help nobody.
    supplier || null,
    !product || product === ingredient.name ? null : `Odoo: ${product}${uom ? ` (${uom})` : ''}`,
    po,
    lineId,
    ...(location ? [location] : []),
  );
}

function summarise(lines) {
  const count = (status) => lines.filter((l) => l.status === status).length;
  const ready = lines.filter((l) => l.status === 'ready');
  return {
    ready: ready.length,
    imported: count('imported'),
    expected: count('expected'),
    changed: count('changed'),
    ignored: count('ignored'),
    unmatched: count('unmatched'),
    value: money(ready.reduce((sum, l) => sum + l.convertedQty * l.unitCost, 0)),
  };
}

/** Read orders and classify every line. Shared by preview and import. */
async function examine(ctx, names) {
  const config = await configFor(ctx);
  const problem = configProblem(config);
  if (problem) throw new HttpError(409, problem);

  const { orders, unknown } = await readOrders(config, names, { fetchImpl: ctx.fetchImpl ?? fetch });
  const lineIds = orders.flatMap((o) => o.lines.map((l) => l.lineId));
  const [mappings, ingredients, imported] = await Promise.all([
    loadMappings(ctx.db),
    activeIngredients(ctx.db),
    alreadyImported(ctx.db, lineIds),
  ]);

  const examined = orders.map((order) => {
    const lines = order.lines.map((l) => classifyLine(l, { mappings, ingredients, imported }));
    return { ...order, lines, summary: summarise(lines) };
  });
  return { orders: examined, unknown };
}

function namesFrom(body) {
  const names = Array.isArray(body.pos)
    ? parsePoNumbers(body.pos.join(' '))
    : parsePoNumbers(body.pos);
  if (!names.length) throw badRequest('Enter at least one PO number.');
  if (names.length > MAX_ORDERS) {
    throw badRequest(`That is ${names.length} purchase orders. Import up to ${MAX_ORDERS} at a time.`);
  }
  return names;
}

// --------------------------------------------------------------- routes --

/** Whether the import can be used here, without asking Odoo anything. */
export async function status(ctx) {
  return guarded(async () => {
    const settings = await settingsOf(ctx.db);
    const config = odooConfig(settings, ctx.env);
    const mapped = await ctx.db.prepare(
      'SELECT COUNT(*) AS n FROM odoo_product_map',
    ).first();
    return json({
      ready: !configProblem(config),
      problem: configProblem(config),
      base: config.base || null,
      db: config.db || null,
      hasKey: Boolean(config.key),
      remembered: mapped?.n ?? 0,
      maxOrders: MAX_ORDERS,
    });
  });
}

/**
 * Check the address, the key and the user's rights, one at a time.
 *
 * For whoever is setting this up. "Odoo refused" has several causes, each
 * fixed by a different person, and this says which one it is.
 */
export async function test(ctx) {
  return guarded(async () => json(await testConnection(await configFor(ctx), { fetchImpl: ctx.fetchImpl ?? fetch })));
}

/** Read the orders and say what importing them would do. Writes nothing. */
export async function preview(ctx) {
  const body = await readJson(ctx.request);
  const names = namesFrom(body);
  return guarded(async () => json(await examine(ctx, names)));
}

function mappingFields(m, index) {
  const label = `Product ${index + 1}`;
  const ignored = bool(m.ignored, false);
  const ingredientId = ignored
    ? null
    : int(m.ingredientId, `${label} ingredient`, { min: 1, required: true });
  return {
    productId: int(m.productId, `${label} Odoo product`, { min: 1, required: true }),
    uomId: int(m.uomId, `${label} unit`, { min: 0, fallback: 0 }),
    product: str(m.product, `${label} name`, { max: 200 }),
    uom: str(m.uom, `${label} unit name`, { max: 60 }),
    ingredientId,
    factor: num(m.factor, `${label} conversion`, { min: 0.000001, max: 1e6, fallback: 1 }),
    ignored: ignored ? 1 : 0,
  };
}

/**
 * Remember Odoo products. Shared with Insight's "map" (link/stock), so a match
 * made in either place is the one the other uses.
 */
export async function writeMappings(db, raw, who) {
  if (!Array.isArray(raw) || !raw.length) return 0;
  if (raw.length > 500) throw badRequest('That is too many products at once.');
  const fields = raw.map(mappingFields);

  const ingredients = await activeIngredients(db);
  fields.forEach((f, i) => {
    if (f.ingredientId && !ingredients.has(f.ingredientId)) {
      throw badRequest(`Product ${i + 1} is matched to an ingredient that is not active.`);
    }
  });

  await db.batch(fields.map((f) => db.prepare(
    `INSERT INTO odoo_product_map
       (odoo_product_id, odoo_uom_id, odoo_name, odoo_uom, ingredient_id, factor, ignored, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT (odoo_product_id, odoo_uom_id) DO UPDATE SET
       odoo_name = excluded.odoo_name, odoo_uom = excluded.odoo_uom,
       ingredient_id = excluded.ingredient_id, factor = excluded.factor,
       ignored = excluded.ignored, updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  ).bind(f.productId, f.uomId, f.product, f.uom, f.ingredientId, f.factor, f.ignored, who)));
  return fields.length;
}

/** The remembered matches, for reviewing and correcting under Setup. */
export async function listMappings(ctx) {
  return guarded(async () => {
    const rows = await ctx.db.prepare(
      `SELECT m.*, i.name AS ingredient_name, i.unit AS ingredient_unit, i.active AS ingredient_active
       FROM odoo_product_map m LEFT JOIN ingredients i ON i.id = m.ingredient_id
       ORDER BY m.ignored, m.odoo_name COLLATE NOCASE`,
    ).all();
    return json({ mappings: rows.results ?? [] });
  });
}

export async function saveMappings(ctx) {
  const body = await readJson(ctx.request);
  return guarded(async () => json({ ok: true, saved: await writeMappings(ctx.db, body.mappings, ctx.session.user.name) }));
}

/** Forget a match, so the product is asked about again next time it is seen. */
export async function deleteMapping(ctx, productId, uomId) {
  return guarded(async () => {
    await ctx.db.prepare(
      'DELETE FROM odoo_product_map WHERE odoo_product_id = ? AND odoo_uom_id = ?',
    ).bind(Number(productId), Number(uomId)).run();
    return json({ ok: true });
  });
}

/**
 * Record the orders.
 *
 * Body: { pos, days: { P02433: '2026-10-14' }, mappings: [...] }
 *
 * Matches made on the preview screen come in the same request and are saved
 * first, so "match these and import" is one press rather than two.
 *
 * Safe to repeat. A line already recorded is skipped — by the check here and,
 * should two people press at once, by the unique index on odoo_line_id. So a
 * PO imported with two products still unmatched can be imported again once
 * they are matched, and only those two come across.
 */
export async function importOrders(ctx) {
  const body = await readJson(ctx.request);
  const names = namesFrom(body);
  const days = body.days && typeof body.days === 'object' ? body.days : {};

  return guarded(async () => {
    await writeMappings(ctx.db, body.mappings, ctx.session.user.name);
    // Odoo orders are deliveries like any other: into the storeroom, unless
    // the screen said straight to the kitchen.
    const placeOf = await deliveryPlacer(ctx.db, body.location);
    const gate = await priceGate(ctx.db);
    const who = ctx.session.user.name;
    const heldLines = [];
    const changes = [];
    const { orders, unknown } = await examine(ctx, names);

    const statements = [];
    // Which order, and how much, each insert stands for — so a line the index
    // turns away is taken off the right order's count.
    const owners = [];
    const results = [];
    let total = 0;

    for (const order of orders) {
      const result = {
        name: order.name,
        vendor: order.vendor,
        day: null,
        recorded: 0,
        held: 0,
        changed: [],
        value: 0,
        skipped: order.summary.imported + order.summary.expected,
        ignored: order.summary.ignored,
        unmatched: order.lines.filter((l) => l.status === 'unmatched').map((l) => l.product),
        refused: null,
      };
      results.push(result);

      if (!order.importable) {
        result.refused = `${order.name} is ${order.stateText}, so there is nothing agreed to import yet.`;
        continue;
      }
      // Lines Odoo changed after they were recorded: followed now, each on
      // the day it was recorded (lib/odoo-changes.js).
      const changedLines = order.lines.filter((l) => l.status === 'changed');
      if (changedLines.length) {
        // eslint-disable-next-line no-await-in-loop
        const current = await currentOf(ctx.db, changedLines.map((l) => l.lineId));
        for (const line of changedLines) {
          // eslint-disable-next-line no-await-in-loop
          const change = await applyOdooChange(ctx.db, {
            lineId: line.lineId,
            cur: current.get(line.lineId),
            next: { qty: line.convertedQty, unitCost: line.unitCost },
            who: `${who} (${ctx.session.user.role})`,
            name: line.ingredient.name,
            gate,
          });
          if (change.outcome === 'same') continue;
          const entry = {
            item: line.ingredient.name, unit: line.ingredient.unit, po: order.name, ...change,
          };
          result.changed.push(entry);
          changes.push({ ...entry, name: entry.item });
        }
      }

      const ready = order.lines.filter((l) => l.status === 'ready');
      if (!ready.length) continue;

      const day = String(days[order.name] ?? order.orderedOn ?? '').trim();
      if (!isDay(day)) {
        result.refused = `${order.name} has no date to record it on. Choose one and try again.`;
        continue;
      }
      try {
        // An order dated ahead in Odoo is still a delivery: not after today.
        // eslint-disable-next-line no-await-in-loop
        await assertDayNotAhead(ctx.db, day);
        // eslint-disable-next-line no-await-in-loop
        await assertDayWritable(ctx.db, day);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        result.refused = err.message;
        continue;
      }

      result.day = day;
      for (const line of ready) {
        // A price that is not the last one paid waits for an administrator.
        const previous = gate.previous(line.ingredient.id, line.unitCost);
        if (previous != null) {
          statements.push(holdLine(ctx.db, {
            day,
            ingredientId: line.ingredient.id,
            qty: line.convertedQty,
            unitCost: line.unitCost,
            previous,
            supplier: order.vendor,
            note: !line.product || line.product === line.ingredient.name ? null : `Odoo: ${line.product}${line.uom ? ` (${line.uom})` : ''}`,
            location: placeOf(line.ingredient.id),
            po: order.name,
            lineId: line.lineId,
            source: 'odoo',
            who,
          }));
          owners.push({ result, value: 0, held: true });
          heldLines.push({ ingredientId: line.ingredient.id, qty: line.convertedQty, unitCost: line.unitCost, previous });
          result.held += 1;
          continue;
        }
        statements.push(recordOdooLine(ctx.db, {
          day,
          ingredient: line.ingredient,
          qty: line.convertedQty,
          unitCost: line.unitCost,
          supplier: order.vendor,
          product: line.product,
          uom: line.uom,
          po: order.name,
          lineId: line.lineId,
          location: placeOf(line.ingredient.id),
        }));
        const value = line.convertedQty * line.unitCost;
        owners.push({ result, value });
        result.recorded += 1;
        result.value = money(result.value + value);
      }
      total = money(total + result.value);
    }

    if (statements.length) {
      const recorded = results.filter((r) => r.recorded || r.held);
      statements.push(
        ctx.db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)')
          .bind(
            `${ctx.session.user.name} (${ctx.session.user.role})`,
            'odoo.import',
            recorded.map((r) => r.name).join(', '),
            JSON.stringify({
              orders: recorded.map((r) => ({ po: r.name, day: r.day, lines: r.recorded, held: r.held, value: r.value })),
              total,
            }),
          ),
      );
      const outcome = await ctx.db.batch(statements);
      // A line somebody else recorded in the moment between reading and
      // writing is turned away by the index. Count it as skipped, not as new.
      owners.forEach(({ result, value, held }, i) => {
        if (outcome?.[i]?.meta?.changes !== 0) return;
        if (held) result.held -= 1;
        else result.recorded -= 1;
        result.skipped += 1;
        result.value = money(result.value - value);
      });
      total = money(results.reduce((sum, r) => sum + r.value, 0));
      if (heldLines.length) {
        await later(ctx, announceHolds(ctx.db, ctx.env, { who, lines: heldLines, where: 'an Odoo import' }));
      }
    }

    if (changes.length) await later(ctx, announceChanges(ctx.db, ctx.env, { changes, who }));

    return json({
      ok: true,
      orders: results,
      unknown,
      changed: changes.length,
      recorded: results.reduce((n, r) => n + r.recorded, 0),
      held: results.reduce((n, r) => n + r.held, 0),
      total,
    });
  });
}
