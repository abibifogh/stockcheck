import {
  HttpError, badRequest, isMissingTable, json, readJson, str,
} from '../lib/http.js';
import { dailyInsights, loadDataset } from '../lib/analytics.js';
import { emailAudience, notify, readSettings } from '../lib/notify.js';
import { pushToPeople } from '../lib/push.js';
import { KINDS } from '../lib/reviews.js';
import { addDays, isDay, todayIn } from '../util/dates.js';
import { listHolds } from './prices.js';
import { listRevisions } from './revisions.js';
import { pendingStockCounts } from './catalog.js';
import { listRequests } from './store.js';

/**
 * The reviewer's one place (permission `review`; administrators too).
 *
 * Everything waiting for a decision (new prices, day corrections, stock
 * counts, storeroom requests), every daily report from the kitchen and the
 * bakery not yet looked over, and what has been flagged to an administrator,
 * with what was said about it.
 *
 * A reviewer approves or flags; an administrator also rejects, replies and
 * marks a flag as dealt with. Reviewing a report changes no figure: it
 * records that somebody looked.
 */

const MIGRATION_NEEDED = 'The review page needs a database update that has not been run yet: '
  + '0029_reviews.sql. Run it from the Breakfast database button, then try again.';

/** How far back daily reports wait to be looked over. */
export const REPORT_DAYS = 14;

const REPORT_KINDS = new Set(['sheet', 'bakery']);

/** Another handler's answer, as data. Missing tables read as nothing. */
async function through(handler, ctx, query = '', ...args) {
  const url = new URL(`https://review.local/api${query}`);
  try {
    const res = await handler({ ...ctx, url }, ...args);
    return await res.json();
  } catch (err) {
    if (isMissingTable(err) || (err instanceof HttpError && err.status === 409)) return null;
    throw err;
  }
}

async function reviewState(db) {
  try {
    const [rows, notes] = await Promise.all([
      db.prepare('SELECT * FROM reviews').all(),
      db.prepare('SELECT * FROM review_notes ORDER BY id').all(),
    ]);
    const byItem = new Map();
    for (const r of rows.results ?? []) byItem.set(`${r.kind}:${r.ref}`, { ...r, notes: [] });
    for (const n of notes.results ?? []) {
      const item = byItem.get(`${n.kind}:${n.ref}`);
      if (item) item.notes.push({ author: n.author, admin: Boolean(n.admin), body: n.body, at: n.created_at });
    }
    return { byItem, ready: true };
  } catch (err) {
    if (isMissingTable(err)) return { byItem: new Map(), ready: false };
    throw err;
  }
}

const shapeReview = (r) => (r ? {
  status: r.status,
  reason: r.reason ?? null,
  by: r.by_name ?? null,
  at: r.at,
  outcome: r.outcome ?? null,
  resolvedBy: r.resolved_by ?? null,
  notes: r.notes ?? [],
} : null);

export async function feed(ctx) {
  const { db } = ctx;
  const settings = await readSettings(db);
  const today = todayIn(settings.timezone || 'UTC');
  const since = addDays(today, -(REPORT_DAYS - 1));
  const held = ctx.session.permissions ?? [];

  const [prices, corrections, counts, store, state, ds, bakeryRows] = await Promise.all([
    through(listHolds, ctx),
    through(listRevisions, ctx, '/revisions?status=pending'),
    through(pendingStockCounts, ctx),
    through(listRequests, ctx, '/store/requests?view=approve'),
    reviewState(db),
    loadDataset(db),
    db.prepare(
      `SELECT p.*, i.name AS item_name, i.unit AS item_unit FROM production p
         JOIN ingredients i ON i.id = p.ingredient_id
        WHERE p.day >= ? ORDER BY p.day DESC, p.id`,
    ).bind(since).all().catch(() => ({ results: [] })),
  ]);
  const review = (kind, ref) => shapeReview(state.byItem.get(`${kind}:${ref}`));

  const approvals = [
    ...(prices?.pending ?? []).map((p) => ({
      kind: 'price', ref: String(p.id), at: p.createdAt, title: `${p.name} · ${p.qty} ${p.unit}`, item: p,
    })),
    ...(corrections?.revisions ?? []).map((r) => ({
      kind: 'correction', ref: String(r.id), at: r.submittedAt, title: `${r.day}, morning sheet`, item: r,
    })),
    ...(counts?.counts ?? []).map((c) => ({
      kind: 'count', ref: String(c.id), at: c.countedAt ?? c.day, title: `${c.name} counted ${c.countedQty} ${c.unit}`, item: c,
    })),
    ...((store?.approval ? store.waiting : []) ?? []).map((r) => ({
      kind: 'store', ref: String(r.id), at: r.createdAt, title: `${r.ref} · ${r.department}`, item: r,
    })),
  ].map((a) => ({ ...a, label: KINDS[a.kind], review: review(a.kind, a.ref) }));

  // Daily reports: submitted morning sheets, and the bakery's days.
  const reports = [];
  for (const day of [...ds.serviceByDay.keys()].filter((d) => d >= since && d <= today).sort().reverse()) {
    const svc = ds.serviceByDay.get(day);
    if (!svc?.submitted_at) continue;
    const r = review('sheet', day);
    if (r && r.status !== 'flagged') continue;
    const insight = dailyInsights(ds, day);
    reports.push({
      kind: 'sheet',
      ref: day,
      label: KINDS.sheet,
      day,
      at: svc.submitted_at,
      by: svc.submitted_by ?? null,
      guests: insight.today.guests,
      outside: insight.today.outside,
      cost: insight.today.cost,
      costPerGuest: insight.today.costPerGuest,
      note: insight.today.note ?? null,
      alerts: insight.alerts.filter((a) => a.level !== 'info').slice(0, 8)
        .map((a) => ({ level: a.level, title: a.title, detail: a.detail ?? null })),
      lines: insight.topCosts.map((l) => ({ name: l.name, qty: l.qty, unit: l.unit, cost: l.cost })),
      lineCount: insight.completeness.recorded,
      review: r,
    });
  }
  const bakeDays = new Map();
  for (const p of bakeryRows.results ?? []) {
    if (!bakeDays.has(p.day)) bakeDays.set(p.day, []);
    bakeDays.get(p.day).push(p);
  }
  for (const [day, rows] of bakeDays) {
    const r = review('bakery', day);
    if (r && r.status !== 'flagged') continue;
    reports.push({
      kind: 'bakery',
      ref: day,
      label: KINDS.bakery,
      day,
      at: rows.map((p) => p.at).sort().at(-1) ?? null,
      by: [...new Set(rows.map((p) => p.produced_by).filter(Boolean))].join(', ') || null,
      lines: rows.map((p) => ({
        name: p.item_name, qty: Number(p.qty), unit: p.item_unit, cycle: p.cycle ?? null,
        destination: p.destination ?? 'breakfast', note: p.note ?? null,
      })),
      review: r,
    });
  }
  reports.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : a.kind.localeCompare(b.kind)));

  // Flagged and no longer waiting anywhere above: the item went away (deleted,
  // or decided before this page could settle it). Shown once more, settled.
  const listed = new Set([...approvals, ...reports].map((i) => `${i.kind}:${i.ref}`));
  const orphans = [...state.byItem.values()]
    .filter((r) => r.status === 'flagged' && !listed.has(`${r.kind}:${r.ref}`))
    .map((r) => ({ kind: r.kind, ref: r.ref, label: KINDS[r.kind] ?? r.kind, title: KINDS[r.kind] ?? r.kind, gone: true, review: shapeReview(r) }));

  return json({
    ready: state.ready,
    canReject: held.includes('users'),
    isAdmin: held.includes('users'),
    reportDays: REPORT_DAYS,
    approvals,
    reports,
    orphans,
  });
}

function itemFrom(body) {
  const kind = String(body.kind ?? '');
  if (!KINDS[kind]) throw badRequest('Unknown kind of item.');
  const ref = str(body.ref, 'Item', { required: true, max: 40 });
  if (REPORT_KINDS.has(kind) && !isDay(ref)) throw badRequest('A report is named by its day.');
  return { kind, ref };
}

async function guarded(work) {
  try {
    return await work();
  } catch (err) {
    if (isMissingTable(err)) throw new HttpError(409, MIGRATION_NEEDED);
    throw err;
  }
}

async function later(ctx, task) {
  const safe = Promise.resolve(task).catch(() => {});
  if (ctx.executionContext?.waitUntil) ctx.executionContext.waitUntil(safe);
  else await safe;
}

const audit = (ctx, action, entity, detail) => ctx.db.prepare(
  'INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)',
).bind(`${ctx.session.user.name} (${ctx.session.user.role})`, action, entity, JSON.stringify(detail));

/** A daily report looks right. Records that somebody looked; changes no figure. */
export async function mark(ctx) {
  const body = await readJson(ctx.request);
  return guarded(async () => {
    const { kind, ref } = itemFrom(body);
    if (!REPORT_KINDS.has(kind)) throw badRequest('Approve it instead: marking as reviewed is for daily reports.');
    await ctx.db.batch([
      ctx.db.prepare(
        `INSERT INTO reviews (kind, ref, status, by_name, by_id, at) VALUES (?, ?, 'reviewed', ?, ?, datetime('now'))
           ON CONFLICT(kind, ref) DO UPDATE SET status = 'reviewed', by_name = excluded.by_name, by_id = excluded.by_id,
             at = datetime('now'), resolved_by = NULL, resolved_at = NULL, outcome = NULL`,
      ).bind(kind, ref, ctx.session.user.name, ctx.session.user.id ?? null),
      audit(ctx, 'review.mark', `${kind} ${ref}`, {}),
    ]);
    return json({ ok: true, kind, ref, status: 'reviewed' });
  });
}

/** Flag an item to the administrators, with a note. It stays as it is. */
export async function flag(ctx) {
  const body = await readJson(ctx.request);
  return guarded(async () => {
    const { kind, ref } = itemFrom(body);
    const reason = str(body.reason, 'Reason', { max: 80 });
    const note = str(body.note, 'Note', { max: 1000 });
    if (!reason && !note) throw badRequest('Say why: pick a reason or write a note.');
    const who = ctx.session.user.name;
    await ctx.db.batch([
      ctx.db.prepare(
        `INSERT INTO reviews (kind, ref, status, reason, by_name, by_id, at) VALUES (?, ?, 'flagged', ?, ?, ?, datetime('now'))
           ON CONFLICT(kind, ref) DO UPDATE SET status = 'flagged', reason = excluded.reason, by_name = excluded.by_name,
             by_id = excluded.by_id, at = datetime('now'), resolved_by = NULL, resolved_at = NULL, outcome = NULL`,
      ).bind(kind, ref, reason, who, ctx.session.user.id ?? null),
      ctx.db.prepare('INSERT INTO review_notes (kind, ref, author, author_id, admin, body) VALUES (?, ?, ?, ?, 0, ?)')
        .bind(kind, ref, who, ctx.session.user.id ?? null, [reason, note].filter(Boolean).join(': ')),
      audit(ctx, 'review.flag', `${kind} ${ref}`, { reason, note }),
    ]);
    const what = `${KINDS[kind]}${REPORT_KINDS.has(kind) ? ` for ${ref}` : ''}`;
    const title = `${who} flagged a ${what.toLowerCase()} for you`;
    const text = [reason, note].filter(Boolean).join(': ');
    await later(ctx, Promise.all([
      notify(ctx.db, { kind: 'review_flag', audience: 'users', level: 'warn', title, body: text, link: '#/review', actor: who }),
      pushToPeople(ctx.db, { permission: 'users', title, body: text, url: '#/review', tag: `review-${kind}-${ref}` }),
      emailAudience(ctx.db, ctx.env, {
        kind: 'review_flag', audience: 'users', subject: title, title,
        body: `${text}\n\nIt stays as it is until you look at it.`, link: '#/review', linkLabel: 'Open Review',
      }),
    ]));
    return json({ ok: true, kind, ref, status: 'flagged' }, { status: 201 });
  });
}

/** Add to what was said about a flagged item. The other side is told. */
export async function reply(ctx) {
  const body = await readJson(ctx.request);
  return guarded(async () => {
    const { kind, ref } = itemFrom(body);
    const note = str(body.note, 'Reply', { required: true, max: 1000 });
    const row = await ctx.db.prepare('SELECT * FROM reviews WHERE kind = ? AND ref = ?').bind(kind, ref).first();
    if (!row || row.status !== 'flagged') throw new HttpError(409, 'That item is not flagged any more.');
    const admin = (ctx.session.permissions ?? []).includes('users');
    const who = ctx.session.user.name;
    await ctx.db.batch([
      ctx.db.prepare('INSERT INTO review_notes (kind, ref, author, author_id, admin, body) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(kind, ref, who, ctx.session.user.id ?? null, admin ? 1 : 0, note),
      audit(ctx, 'review.reply', `${kind} ${ref}`, { note }),
    ]);
    const title = `${who} replied about a ${KINDS[kind].toLowerCase()}`;
    await later(ctx, admin
      ? Promise.all([
        notify(ctx.db, { kind: 'review_reply', audience: 'review', title, body: note, link: '#/review', actor: who }),
        row.by_id ? pushToPeople(ctx.db, { userIds: [row.by_id], title, body: note, url: '#/review', tag: `review-${kind}-${ref}` }) : null,
      ])
      : Promise.all([
        notify(ctx.db, { kind: 'review_reply', audience: 'users', title, body: note, link: '#/review', actor: who }),
        pushToPeople(ctx.db, { permission: 'users', title, body: note, url: '#/review', tag: `review-${kind}-${ref}` }),
      ]));
    return json({ ok: true }, { status: 201 });
  });
}

/** An administrator has dealt with a flag. Whoever flagged it is told. */
export async function resolve(ctx) {
  const body = await readJson(ctx.request);
  return guarded(async () => {
    const { kind, ref } = itemFrom(body);
    const note = str(body.note, 'Note', { max: 1000 });
    const who = ctx.session.user.name;
    const row = await ctx.db.prepare('SELECT * FROM reviews WHERE kind = ? AND ref = ?').bind(kind, ref).first();
    if (!row || row.status !== 'flagged') throw new HttpError(409, 'That item is not flagged any more.');
    await ctx.db.batch([
      ctx.db.prepare(
        `UPDATE reviews SET status = 'resolved', outcome = 'dealt with', resolved_by = ?, resolved_at = datetime('now')
          WHERE id = ?`,
      ).bind(who, row.id),
      ...(note ? [ctx.db.prepare('INSERT INTO review_notes (kind, ref, author, author_id, admin, body) VALUES (?, ?, ?, ?, 1, ?)')
        .bind(kind, ref, who, ctx.session.user.id ?? null, note)] : []),
      audit(ctx, 'review.resolve', `${kind} ${ref}`, { note }),
    ]);
    const title = `${KINDS[kind]} you flagged: dealt with by ${who}`;
    await later(ctx, Promise.all([
      notify(ctx.db, { kind: 'review_settled', audience: 'review', title, body: note, link: '#/review', actor: who }),
      row.by_id ? pushToPeople(ctx.db, { userIds: [row.by_id], title, body: note ?? '', url: '#/review', tag: `review-${kind}-${ref}` }) : null,
    ]));
    return json({ ok: true, status: 'resolved' });
  });
}
