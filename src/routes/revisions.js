import { badRequest, bool, json, notFound, readJson, str } from '../lib/http.js';
import { assertDayWritable } from '../lib/locks.js';
import { lastUnitCosts } from './catalog.js';
import { mayReject, settleReview } from '../lib/reviews.js';

/**
 * Approving changes to a day that was already submitted.
 *
 * The point is that agreed figures do not move quietly. A cook correcting
 * yesterday's sheet is usually right — but "usually" is not good enough once
 * the numbers have been reported on, so somebody signs it off.
 */

function parse(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Build a readable comparison so a reviewer is not diffing raw JSON.
 *
 * Three things an approver needs that a bare before/after table does not give
 * them. Which rows are an item appearing or disappearing rather than a figure
 * moving — an ingredient nobody recorded on the day is a different kind of
 * claim from one recorded slightly differently. What it does to the day's
 * cost, since that is the thing being approved and the only figure comparable
 * across kilograms and eggs. And a headline, so the answer to "what am I
 * looking at" does not require reading every row.
 */
function buildDiff(proposed, previous, ingredientsById, costOf) {
  const changes = [];

  const guestFields = [
    ['inhouse_guests', 'In-house guests'],
    ['outside_guests', 'Outside guests'],
  ];
  for (const [key, label] of guestFields) {
    const before = Number(previous[key]) || 0;
    const after = Number(proposed[key]) || 0;
    if (before !== after) {
      changes.push({
        kind: 'guests', change: 'changed', label, before, after,
        delta: after - before, unit: 'guests',
      });
    }
  }

  if ((previous.note ?? '') !== (proposed.note ?? '')) {
    changes.push({
      kind: 'note', change: 'changed', label: 'Note',
      before: previous.note ?? '—', after: proposed.note ?? '—',
    });
  }

  const ids = new Set([
    ...Object.keys(proposed.usage ?? {}),
    ...Object.keys(previous.usage ?? {}),
  ].map(Number));

  for (const id of ids) {
    const before = previous.usage?.[id];
    const after = proposed.usage?.[id];
    const beforeNum = before == null ? null : Number(before);
    const afterNum = after == null ? null : Number(after);
    if (beforeNum === afterNum) continue;

    const ing = ingredientsById.get(id);
    const rate = costOf(id);
    // Absent and zero are the same amount of stock and a different claim: one
    // says "we did not use this", the other says "nobody wrote it down". The
    // reviewer is deciding about the claim.
    const change = beforeNum == null ? 'added' : afterNum == null ? 'removed' : 'changed';

    changes.push({
      kind: 'usage',
      change,
      ingredientId: id,
      label: ing?.name ?? `Ingredient ${id}`,
      unit: ing?.unit ?? '',
      before: beforeNum,
      after: afterNum,
      delta: afterNum != null && beforeNum != null
        ? Math.round((afterNum - beforeNum) * 1000) / 1000
        : null,
      // What the day's cost does if this is accepted, at the last price paid.
      // Rounded to money rather than carried at full precision: it is a figure
      // somebody reads, not one anything is reconciled against.
      costDelta: rate == null
        ? null
        : Math.round((((afterNum ?? 0) - (beforeNum ?? 0)) * rate) * 100) / 100,
    });
  }

  // Sorted by what it does to the money, which is the one measure that means
  // the same thing across kilograms, litres and eggs. Sorting by raw quantity
  // put two hundred eggs above five kilograms of beef.
  changes.sort((a, b) => Math.abs(b.costDelta ?? 0) - Math.abs(a.costDelta ?? 0));
  return changes;
}

/** The one-line answer to "what am I looking at", built from the rows. */
function summarise(changes) {
  const usage = changes.filter((c) => c.kind === 'usage');
  const guests = changes.filter((c) => c.kind === 'guests');
  return {
    added: usage.filter((c) => c.change === 'added').length,
    removed: usage.filter((c) => c.change === 'removed').length,
    changed: usage.filter((c) => c.change === 'changed').length,
    noteChanged: changes.some((c) => c.kind === 'note'),
    guestDelta: guests.reduce((n, c) => n + (c.delta ?? 0), 0),
    // Null where nothing carries a price, so the screen can say nothing rather
    // than claim a confident zero.
    costDelta: usage.some((c) => c.costDelta != null)
      ? Math.round(usage.reduce((n, c) => n + (c.costDelta ?? 0), 0) * 100) / 100
      : null,
  };
}

export async function listRevisions(ctx) {
  const status = ctx.url.searchParams.get('status') || 'pending';
  if (!['pending', 'approved', 'rejected', 'superseded', 'all'].includes(status)) {
    throw badRequest('Unknown status filter');
  }

  const rows = status === 'all'
    ? await ctx.db.prepare('SELECT * FROM day_revisions ORDER BY submitted_at DESC LIMIT 100').all()
    : await ctx.db.prepare('SELECT * FROM day_revisions WHERE status = ? ORDER BY submitted_at DESC LIMIT 100')
      .bind(status).all();

  const [ingredients, lastCosts] = await Promise.all([
    ctx.db.prepare('SELECT id, name, unit, default_unit_cost FROM ingredients').all(),
    // The price the reports use where there is purchase history, and the
    // ingredient's own fallback where there is not.
    lastUnitCosts(ctx.db).catch(() => ({})),
  ]);
  const byId = new Map((ingredients.results ?? []).map((i) => [i.id, i]));
  const costOf = (id) => {
    const paid = lastCosts?.[id]?.unitCost;
    if (Number.isFinite(paid) && paid > 0) return paid;
    const fallback = Number(byId.get(id)?.default_unit_cost);
    return Number.isFinite(fallback) && fallback > 0 ? fallback : null;
  };

  // A rejected request can still be accepted, so the two things that would make
  // that a bad idea are worked out here rather than left for somebody to notice.
  const context = await reviveContext(ctx.db, rows.results ?? []);

  return json({
    revisions: (rows.results ?? []).map((r) => {
      const proposed = parse(r.payload);
      const previous = parse(r.previous);
      const flags = r.status === 'rejected' ? context(r) : {};
      const changes = buildDiff(proposed, previous, byId, costOf);
      return {
        id: r.id,
        day: r.day,
        status: r.status,
        submittedBy: r.submitted_by,
        submittedAt: r.submitted_at,
        reviewedBy: r.reviewed_by,
        reviewedAt: r.reviewed_at,
        reviewNote: r.review_note,
        changes,
        summary: summarise(changes),
        ...flags,
      };
    }),
  });
}

/**
 * What an administrator needs to know before reopening a rejected request.
 *
 * Two things, and both are invisible on the request itself. Somebody may have
 * proposed a newer change for the same day — that one is the live question, and
 * applying both would land two whole sheets in an order nobody chose. And the
 * day may simply have moved on since: the comparison stored with the request
 * says what it would have replaced back then, so accepting it now would
 * overwrite figures the reviewer was never shown.
 */
async function reviveContext(db, rows) {
  const days = [...new Set(rows.filter((r) => r.status === 'rejected').map((r) => r.day))];
  if (!days.length) return () => ({});

  const holes = days.map(() => '?').join(',');
  const [sheets, usage, open] = await Promise.all([
    db.prepare(`SELECT day, inhouse_guests, outside_guests, note FROM service_days WHERE day IN (${holes})`)
      .bind(...days).all().catch(() => ({ results: [] })),
    db.prepare(`SELECT day, ingredient_id, qty FROM usage WHERE day IN (${holes})`)
      .bind(...days).all().catch(() => ({ results: [] })),
    db.prepare(`SELECT DISTINCT day FROM day_revisions WHERE status = 'pending' AND day IN (${holes})`)
      .bind(...days).all().catch(() => ({ results: [] })),
  ]);

  const sheetByDay = new Map((sheets.results ?? []).map((r) => [r.day, r]));
  const usageByDay = new Map();
  for (const r of usage.results ?? []) {
    if (!usageByDay.has(r.day)) usageByDay.set(r.day, new Map());
    usageByDay.get(r.day).set(Number(r.ingredient_id), Number(r.qty));
  }
  const openDays = new Set((open.results ?? []).map((r) => r.day));

  const same = (a, b) => `${a ?? ''}` === `${b ?? ''}`;

  return (row) => {
    const snapshot = parse(row.previous);
    const sheet = sheetByDay.get(row.day) ?? {};
    const live = usageByDay.get(row.day) ?? new Map();
    const wasUsage = new Map(
      Object.entries(snapshot.usage ?? {}).map(([id, qty]) => [Number(id), Number(qty)]),
    );

    const ids = new Set([...wasUsage.keys(), ...live.keys()]);
    const moved = !same(sheet.inhouse_guests, snapshot.inhouse_guests)
      || !same(sheet.outside_guests, snapshot.outside_guests)
      || !same(sheet.note, snapshot.note)
      || [...ids].some((id) => !same(live.get(id), wasUsage.get(id)));

    return { supersededByOpen: openDays.has(row.day), stale: moved };
  };
}

export async function reviewRevision(ctx, id) {
  const body = await readJson(ctx.request);
  const approve = bool(body.approve, false);
  if (!approve) mayReject(ctx, 'approvals');
  const note = str(body.note, 'Note', { max: 500 });

  const revision = await ctx.db.prepare('SELECT * FROM day_revisions WHERE id = ?').bind(id).first();
  if (!revision) throw notFound('That change request no longer exists');

  // Rejected as well as pending. A rejection usually means "I do not believe
  // this yet", and the cook's explanation arrives the next morning — at which
  // point making them re-submit the identical sheet would lose who proposed it
  // and when. Approved stays out (applying a sheet twice is not a correction),
  // and so does superseded: a newer proposal already replaced that one.
  if (!['pending', 'rejected'].includes(revision.status)) {
    throw badRequest(`This request was already ${revision.status}.`);
  }

  if (revision.status === 'rejected' && approve) {
    const open = await ctx.db.prepare(
      "SELECT id FROM day_revisions WHERE day = ? AND status = 'pending' LIMIT 1",
    ).bind(revision.day).first();
    if (open) {
      throw badRequest('A newer change for that day is waiting on a decision. '
        + 'Answer that one instead — accepting both would apply two sheets to one day.');
    }
  }

  const reviewer = `${ctx.session.user.name} (${ctx.session.user.role})`;

  if (!approve) {
    await ctx.db.batch([
      ctx.db.prepare(
        "UPDATE day_revisions SET status = 'rejected', reviewed_by = ?, reviewed_at = datetime('now'), review_note = ? WHERE id = ?",
      ).bind(reviewer, note, id),
      ctx.db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)')
        .bind(reviewer, 'revision.reject', revision.day, JSON.stringify({ id, note })),
    ]);
    await settleReview(ctx.db, { kind: 'correction', refs: [id], outcome: 'rejected', who: ctx.session.user.name });
    return json({ ok: true, status: 'rejected', day: revision.day });
  }

  // A period locked between proposal and approval still wins.
  await assertDayWritable(ctx.db, revision.day);

  const payload = parse(revision.payload);
  const usage = payload.usage ?? {};
  const cleared = Array.isArray(payload.cleared) ? payload.cleared : [];

  const statements = [
    ctx.db.prepare(
      `INSERT INTO service_days (day, inhouse_guests, outside_guests, outsider_fee, note, submitted_at, submitted_by, updated_at)
       VALUES (?1, ?2, ?3, COALESCE((SELECT outsider_fee FROM service_days WHERE day = ?1), 0), ?4, datetime('now'), ?5, datetime('now'))
       ON CONFLICT(day) DO UPDATE SET
         inhouse_guests = ?2,
         outside_guests = ?3,
         note           = ?4,
         submitted_at   = datetime('now'),
         submitted_by   = ?5,
         updated_at     = datetime('now')`,
    ).bind(
      revision.day,
      Number(payload.inhouse_guests) || 0,
      Number(payload.outside_guests) || 0,
      payload.note ?? null,
      revision.submitted_by,
    ),
  ];

  for (const [rawId, qty] of Object.entries(usage)) {
    statements.push(
      ctx.db.prepare(
        `INSERT INTO usage (day, ingredient_id, qty, updated_at)
         VALUES (?1, ?2, ?3, datetime('now'))
         ON CONFLICT(day, ingredient_id) DO UPDATE SET qty = ?3, updated_at = datetime('now')`,
      ).bind(revision.day, Number(rawId), Number(qty) || 0),
    );
  }
  for (const rawId of cleared) {
    statements.push(
      ctx.db.prepare('DELETE FROM usage WHERE day = ? AND ingredient_id = ?')
        .bind(revision.day, Number(rawId)),
    );
  }

  statements.push(
    ctx.db.prepare(
      "UPDATE day_revisions SET status = 'approved', reviewed_by = ?, reviewed_at = datetime('now'), review_note = ? WHERE id = ?",
    ).bind(reviewer, note, id),
    ctx.db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)')
      .bind(reviewer, 'revision.approve', revision.day, JSON.stringify({ id, lines: Object.keys(usage).length })),
  );

  await ctx.db.batch(statements);
  await settleReview(ctx.db, { kind: 'correction', refs: [id], outcome: 'approved', who: ctx.session.user.name });

  return json({ ok: true, status: 'approved', day: revision.day });
}

/** Badge count for the navigation. */
export async function pendingCount(ctx) {
  const row = await ctx.db.prepare(
    "SELECT COUNT(*) AS n FROM day_revisions WHERE status = 'pending'",
  ).first();
  return json({ pending: row?.n ?? 0 });
}
