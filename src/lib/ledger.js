import { round } from '../util/stats.js';
import { Batches } from './fifo.js';

/**
 * The kitchen's inventory ledger, costed first in, first out.
 *
 * Walking every ingredient's history once gives us three things that would
 * otherwise need separate passes:
 *
 *   1. the money value of each day's usage,
 *   2. the theoretical ("book") stock on hand at the close of each day,
 *   3. what that stock is worth.
 *
 * Every delivery is a batch at its own price, and stays at that price until
 * it is used up (lib/fifo.js). A morning's eggs are taken from the oldest
 * crate on the book first; when the price goes up, breakfast costs more only
 * once the cheaper eggs have actually gone.
 *
 * Negative book stock is possible when a delivery was never keyed in. We keep
 * the negative number instead of clamping it — it is a signal worth surfacing,
 * and the stock report flags it.
 */
export function buildLedger({ ingredients, purchases = [], usage = [], counts = [] }) {
  const byIngredient = new Map();

  for (const ing of ingredients) {
    byIngredient.set(ing.id, {
      ingredient: ing,
      events: new Map(), // day -> { purchases: [], used: number }
      days: new Map(), // day -> entry
      closing: null,
    });
  }

  const eventFor = (ingredientId, day) => {
    const rec = byIngredient.get(ingredientId);
    if (!rec) return null;
    let ev = rec.events.get(day);
    if (!ev) {
      ev = { purchases: [], used: 0, hasUsage: false, countedQty: null };
      rec.events.set(day, ev);
    }
    return ev;
  };

  for (const p of purchases) {
    const ev = eventFor(p.ingredient_id, p.day);
    if (ev) ev.purchases.push({ qty: Number(p.qty) || 0, unitCost: Number(p.unit_cost) || 0 });
  }

  for (const u of usage) {
    const ev = eventFor(u.ingredient_id, u.day);
    if (ev) {
      ev.used += Number(u.qty) || 0;
      ev.hasUsage = true;
    }
  }

  // An accepted physical count is the last word on its day: whatever the book
  // had worked out, the shelf is what somebody actually counted.
  //
  // Applied as a true-up rather than as a stored difference. A difference
  // calculated once goes stale the moment anybody back-dates a delivery before
  // the count, and stock quietly stops matching the figure that was counted.
  // Setting the balance means the count keeps winning no matter what arrives
  // later with an earlier date.
  for (const c of counts) {
    const ev = eventFor(c.ingredient_id, c.day);
    if (ev) ev.countedQty = Number(c.qty) || 0;
  }

  for (const rec of byIngredient.values()) {
    const ing = rec.ingredient;
    const batches = new Batches(ing.default_unit_cost);
    const opening = Number(ing.opening_stock) || 0;
    if (opening > 0) batches.add(opening, ing.default_unit_cost, null);
    else if (opening < 0) batches.take(-opening);

    const days = [...rec.events.keys()].sort();
    for (const day of days) {
      const ev = rec.events.get(day);

      let purchasedQty = 0;
      let purchasedCost = 0;
      for (const p of ev.purchases) {
        purchasedQty += p.qty;
        purchasedCost += p.qty * p.unitCost;
        batches.add(p.qty, p.unitCost, day);
      }

      const usedQty = ev.used;
      const usedCost = usedQty > 0 ? batches.take(usedQty).cost : 0;

      // The count lands after the day's movements, because that is when
      // somebody walks to the shelf and looks.
      let adjustment = { qty: 0, value: 0 };
      if (ev.countedQty != null) adjustment = batches.setTo(ev.countedQty, day);

      rec.days.set(day, {
        day,
        purchasedQty: round(purchasedQty, 4),
        purchasedCost: round(purchasedCost, 4),
        usedQty: round(usedQty, 4),
        usedCost: round(usedCost, 4),
        // What a unit used that day cost: the batches it came from, averaged.
        // With nothing used, the price the next one will be taken at.
        unitCost: round(usedQty > 1e-9 ? usedCost / usedQty : batches.nextCost, 4),
        nextCost: round(batches.nextCost, 4),
        closingStock: round(batches.stock, 4),
        closingValue: round(batches.value, 2),
        // What the count moved the balance by, and what that was worth. Zero
        // when nothing was counted, so the shape of an entry never changes.
        adjustment: round(adjustment.qty, 4),
        adjustmentValue: round(adjustment.value, 2),
        countedQty: ev.countedQty,
        hasUsage: ev.hasUsage,
      });
    }

    const stock = batches.stock;
    rec.closing = {
      stock: round(stock, 4),
      // What a unit on the shelf is worth, across the batches still there.
      unitCost: round(stock > 1e-9 ? batches.value / stock : batches.nextCost, 4),
      nextCost: round(batches.nextCost, 4),
      value: round(batches.value, 2),
      batches: batches.snapshot(),
      lastDay: days.length ? days[days.length - 1] : null,
    };
  }

  return {
    /** Ledger entry for one ingredient on one day, or null. */
    entry(ingredientId, day) {
      return byIngredient.get(ingredientId)?.days.get(day) ?? null;
    },
    /** Money value of an ingredient's usage on a day. */
    cost(ingredientId, day) {
      return byIngredient.get(ingredientId)?.days.get(day)?.usedCost ?? 0;
    },
    /** Unit cost in force on a day (walks back to the last known price). */
    unitCostOn(ingredientId, day) {
      const rec = byIngredient.get(ingredientId);
      if (!rec) return 0;
      const hit = rec.days.get(day);
      if (hit) return hit.unitCost;
      let best = Number(rec.ingredient.default_unit_cost) || 0;
      for (const [d, entry] of rec.days) {
        if (d <= day) best = entry.nextCost;
        else break;
      }
      return best;
    },
    /** What the book stock was worth at the close of `day`, batch by batch. */
    valueOn(ingredientId, day) {
      const rec = byIngredient.get(ingredientId);
      if (!rec) return 0;
      const opening = Number(rec.ingredient.opening_stock) || 0;
      let value = opening * (Number(rec.ingredient.default_unit_cost) || 0);
      for (const [d, entry] of rec.days) {
        if (d <= day) value = entry.closingValue;
        else break;
      }
      return value;
    },
    /** Book stock at the close of `day` (walks back to the last movement). */
    stockOn(ingredientId, day) {
      const rec = byIngredient.get(ingredientId);
      if (!rec) return 0;
      let stock = Number(rec.ingredient.opening_stock) || 0;
      for (const [d, entry] of rec.days) {
        if (d <= day) stock = entry.closingStock;
        else break;
      }
      return stock;
    },
    closing(ingredientId) {
      return byIngredient.get(ingredientId)?.closing ?? {
        stock: 0, unitCost: 0, nextCost: 0, value: 0, batches: [], lastDay: null,
      };
    },
    ingredientIds() {
      return [...byIngredient.keys()];
    },
  };
}
