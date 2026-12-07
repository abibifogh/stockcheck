import { HttpError, isMissingTable } from './http.js';
import { notify } from './notify.js';
import { pushToPeople } from './push.js';

/**
 * The reviewer's side of a decision (see routes/review.js).
 *
 * A reviewer may approve anything waiting, but never turn it down: what they
 * doubt goes to an administrator with a note. The decision routes are shared,
 * so each one asks `mayReject` before a rejection.
 */
export function mayReject(ctx, fullPermission) {
  const held = ctx.session?.permissions ?? [];
  if (held.includes(fullPermission)) return;
  throw new HttpError(403, 'A reviewer approves or flags; turning something down is for an administrator. '
    + 'Flag it with a note instead.');
}

export const KINDS = {
  price: 'New price',
  correction: 'Day correction',
  count: 'Stock count',
  store: 'Storeroom request',
  sheet: 'Morning sheet',
  bakery: 'Bakery report',
};

/**
 * An item was decided (approved, rejected, declined). If it was flagged, the
 * flag is settled with the outcome and whoever flagged it is told. Never
 * throws: the decision already stands.
 */
export async function settleReview(db, { kind, refs, outcome, who }) {
  try {
    for (const ref of refs.map(String)) {
      // eslint-disable-next-line no-await-in-loop
      const row = await db.prepare("SELECT * FROM reviews WHERE kind = ? AND ref = ? AND status = 'flagged'")
        .bind(kind, ref).first();
      if (!row) continue;
      // eslint-disable-next-line no-await-in-loop
      await db.prepare(
        `UPDATE reviews SET status = 'resolved', outcome = ?, resolved_by = ?, resolved_at = datetime('now')
          WHERE id = ? AND status = 'flagged'`,
      ).bind(outcome, who, row.id).run();
      const title = `${KINDS[kind] ?? 'Flagged item'} you flagged: ${outcome} by ${who}`;
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([
        notify(db, { kind: 'review_settled', audience: 'review', title, body: null, link: '#/review', actor: who }),
        row.by_id ? pushToPeople(db, { userIds: [row.by_id], title, body: '', url: '#/review', tag: `review-${kind}-${ref}` }) : null,
      ]);
    }
  } catch (err) {
    if (!isMissingTable(err)) console.error('settleReview', err);
  }
}
