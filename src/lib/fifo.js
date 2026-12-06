/**
 * First in, first out: stock held as batches, each at the price it was bought at.
 *
 * A delivery is a new batch at the bottom of the pile. Whatever leaves (used,
 * issued, scrapped, or found missing at a count) comes off the top: the oldest
 * batch first, at that batch's own price, until it runs out. Then the next.
 * What is left on the shelf is worth the sum of the batches still there.
 *
 * Book stock can go below zero when something was used that was never keyed
 * in as delivered. There is no batch to take that from, so it is costed at
 * the last price paid and remembered as a shortfall. The next delivery fills
 * the shortfall first (those units were used already) and only the rest of it
 * becomes a batch.
 */
export class Batches {
  /**
   * @param {number} lastCost the price to use before anything has been bought
   */
  constructor(lastCost = 0) {
    this.layers = []; // { qty, unitCost, day }
    this.short = 0;
    this.lastCost = Number(lastCost) || 0;
  }

  /** A delivery, or anything else arriving: a new batch at its own price. */
  add(qty, unitCost, day = null) {
    let left = Number(qty) || 0;
    if (left <= 1e-12) return;
    const cost = Number(unitCost) || 0;
    this.lastCost = cost;
    if (this.short > 1e-12) {
      const fill = Math.min(this.short, left);
      this.short -= fill;
      left -= fill;
    }
    if (left <= 1e-12) return;
    const newest = this.layers[this.layers.length - 1];
    // Two deliveries at the same price on the same day are one batch.
    if (newest && newest.day === day && Math.abs(newest.unitCost - cost) < 1e-9) newest.qty += left;
    else this.layers.push({ qty: left, unitCost: cost, day });
  }

  /**
   * Something leaving: taken from the oldest batches first.
   *
   * Returns the money it was worth and the batches it came from, oldest first,
   * as `{ qty, unitCost }`. What was not on the book comes last, at the last
   * price paid.
   */
  take(qty) {
    let left = Number(qty) || 0;
    const parts = [];
    let cost = 0;
    while (left > 1e-12 && this.layers.length) {
      const oldest = this.layers[0];
      const used = Math.min(oldest.qty, left);
      parts.push({ qty: used, unitCost: oldest.unitCost });
      cost += used * oldest.unitCost;
      oldest.qty -= used;
      left -= used;
      if (oldest.qty <= 1e-9) this.layers.shift();
    }
    if (left > 1e-12) {
      parts.push({ qty: left, unitCost: this.lastCost });
      cost += left * this.lastCost;
      this.short += left;
    }
    return { cost, parts };
  }

  /** Make the book say `qty`: a count's true-up. Returns what it moved, and the money. */
  setTo(qty, day = null) {
    const target = Number(qty) || 0;
    const diff = target - this.stock;
    if (diff > 1e-12) {
      // Found more than the book had: it is taken as bought at the last price.
      const value = diff * this.lastCost;
      this.add(diff, this.lastCost, day);
      return { qty: diff, value };
    }
    if (diff < -1e-12) {
      // Fewer than the book had: the oldest went missing first.
      const { cost } = this.take(-diff);
      return { qty: diff, value: -cost };
    }
    return { qty: 0, value: 0 };
  }

  /** Units on the book. Negative after a shortfall. */
  get stock() {
    return this.layers.reduce((n, l) => n + l.qty, 0) - this.short;
  }

  /**
   * The money on the book: every batch at its own price. A shortfall counts
   * against it at the last price, so a negative stock is a negative value, as
   * it always was.
   */
  get value() {
    return this.layers.reduce((n, l) => n + l.qty * l.unitCost, 0) - this.short * this.lastCost;
  }

  /** The price the next unit out will be taken at. */
  get nextCost() {
    return this.layers.length ? this.layers[0].unitCost : this.lastCost;
  }

  /** What one unit on the shelf is worth on average; the next price out when there is none. */
  get averageCost() {
    const held = this.layers.reduce((n, l) => n + l.qty, 0);
    if (held <= 1e-9) return this.nextCost;
    return this.layers.reduce((n, l) => n + l.qty * l.unitCost, 0) / held;
  }

  /** The batches on the shelf, oldest first, for showing. */
  snapshot(places = 4) {
    const f = 10 ** places;
    const r = (n) => Math.round(n * f) / f;
    return this.layers.map((l) => ({ qty: r(l.qty), unitCost: r(l.unitCost), day: l.day }));
  }
}
