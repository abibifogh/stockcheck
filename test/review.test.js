import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { defaultPermissions } from '../src/lib/permissions.js';
import { reviewStockCounts } from '../src/routes/catalog.js';
import { decideHolds } from '../src/routes/prices.js';
import {
  feed, flag, mark, reply, resolve,
} from '../src/routes/review.js';
import { reviewRevision } from '../src/routes/revisions.js';
import { approveRequest } from '../src/routes/store.js';
import { addDays, todayIn } from '../src/util/dates.js';

/**
 * The reviewer: one place for everything waiting and every daily report.
 *
 * What would go wrong quietly: a reviewer able to turn things down, a report
 * that never leaves the list once looked at, a flag the administrator never
 * hears of, or a flag left open after the item was decided.
 * Made-up people throughout.
 */

const TODAY = todayIn('Africa/Accra');
const YESTERDAY = addDays(TODAY, -1);

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  }
  sqlite.exec(`
    UPDATE settings SET value = 'Africa/Accra' WHERE key = 'timezone';
    INSERT INTO categories (id, name) VALUES (90, 'Larder');
    INSERT INTO ingredients (id, category_id, name, unit, default_unit_cost, is_core) VALUES
      (900, 90, 'Eggs', 'pcs', 1.5, 1), (901, 90, 'Sliced bread', 'loaf', 12, 1);
    INSERT INTO purchases (day, ingredient_id, qty, unit_cost, location) VALUES ('${YESTERDAY}', 900, 300, 1.6, 'kitchen');
    -- A new price waiting, a count waiting, a request waiting for a manager.
    INSERT INTO price_holds (id, day, ingredient_id, qty, unit_cost, previous_cost, location, recorded_by)
      VALUES (1, '${TODAY}', 900, 120, 1.8, 1.6, 'kitchen', 'Godfred');
    INSERT INTO stock_counts (id, day, ingredient_id, counted_qty, status, counted_by)
      VALUES (5, '${TODAY}', 900, 250, 'pending', 'Ama');
    INSERT INTO store_requests (id, department, requested_by, status) VALUES (42, 'Kitchen', 'Ama', 'waiting');
    INSERT INTO store_request_lines (request_id, ingredient_id, asked) VALUES (42, 900, 30);
    -- Yesterday's morning sheet, sent, and the bakery's day.
    INSERT INTO service_days (day, inhouse_guests, outside_guests, outsider_fee, submitted_at, submitted_by)
      VALUES ('${YESTERDAY}', 38, 3, 0, '${YESTERDAY} 07:42:00', 'Henry');
    INSERT INTO usage (day, ingredient_id, qty) VALUES ('${YESTERDAY}', 900, 84);
    INSERT INTO production (day, ingredient_id, qty, cycle, produced_by) VALUES ('${YESTERDAY}', 901, 40, 'Morning', 'Kofi');
  `);
  const statement = (sql) => {
    const st = { binds: [] };
    st.bind = (...a) => { st.binds = a; return st; };
    st.all = async () => ({ results: sqlite.prepare(sql).all(...st.binds) });
    st.first = async () => sqlite.prepare(sql).get(...st.binds) ?? null;
    st.run = async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...st.binds).changes) } });
    return st;
  };
  const db = {
    prepare: statement,
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run()); // eslint-disable-line no-await-in-loop
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
  return { sqlite, db };
}

const REVIEWER = { id: 7, name: 'Ama Mensah', role: 'reviewer', permissions: defaultPermissions('reviewer') };
const ADMIN = { id: 1, name: 'Abena', role: 'admin', permissions: ['users', 'approvals', 'store_approve', 'review', 'reports', 'stock'] };

function ctx(db, who, { body, url = 'https://example.com/api/review' } = {}) {
  return {
    db,
    env: {},
    url: new URL(url),
    session: { user: who, permissions: who.permissions },
    request: new Request(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }),
  };
}
const call = async (handler, db, who, opts = {}, ...args) => (await handler(ctx(db, who, opts), ...args)).json();

test('the Reviewer role looks over and approves, and sees the reports', () => {
  assert.deepEqual(defaultPermissions('reviewer'), ['review', 'reports']);
});

test('one place: everything waiting, and the daily reports not yet looked over', async () => {
  const { db } = database();
  const out = await call(feed, db, REVIEWER);
  assert.equal(out.ready, true);
  assert.equal(out.canReject, false, 'a reviewer approves or flags');
  assert.deepEqual(out.approvals.map((a) => `${a.kind}:${a.ref}`).sort(), ['count:5', 'price:1', 'store:42']);
  const price = out.approvals.find((a) => a.kind === 'price');
  assert.equal(price.item.previousCost, 1.6);
  assert.equal(price.item.unitCost, 1.8);

  const sheet = out.reports.find((r) => r.kind === 'sheet');
  assert.equal(sheet.day, YESTERDAY);
  assert.equal(sheet.guests, 41);
  assert.equal(sheet.by, 'Henry');
  assert.deepEqual(sheet.lines.map((l) => l.name), ['Eggs']);
  const bakery = out.reports.find((r) => r.kind === 'bakery');
  assert.deepEqual(bakery.lines.map((l) => [l.name, l.qty, l.cycle]), [['Sliced bread', 40, 'Morning']]);
  assert.equal(bakery.by, 'Kofi');
});

test('a reviewer approves each kind, and is turned away from rejecting', async () => {
  const { db, sqlite } = database();
  const price = await call(decideHolds, db, REVIEWER, { body: { ids: [1], decision: 'approve' } });
  assert.equal(price.done.length, 1);
  const count = await call(reviewStockCounts, db, REVIEWER, { body: { ids: [5], approve: true } });
  assert.equal(count.approved, 1);
  sqlite.exec("UPDATE settings SET value = '1' WHERE key = 'store_approval'");
  const store = await call(approveRequest, db, REVIEWER, {}, 42);
  assert.equal(store.request.status, 'approved');

  sqlite.exec(`INSERT INTO price_holds (id, day, ingredient_id, qty, unit_cost, previous_cost) VALUES (2, '${TODAY}', 900, 1, 2, 1.6);
               INSERT INTO stock_counts (id, day, ingredient_id, counted_qty, status) VALUES (6, '${YESTERDAY}', 901, 3, 'pending');`);
  await assert.rejects(call(decideHolds, db, REVIEWER, { body: { ids: [2], decision: 'reject' } }), (e) => e.status === 403);
  await assert.rejects(call(reviewStockCounts, db, REVIEWER, { body: { ids: [6], approve: false } }), (e) => e.status === 403);
  await assert.rejects(call(reviewRevision, db, REVIEWER, { body: { approve: false } }, 1), (e) => e.status === 403);
  assert.equal(sqlite.prepare('SELECT status FROM price_holds WHERE id = 2').get().status, 'pending', 'nothing was turned down');
});

test('a report marked as reviewed leaves the list; nothing on the sheet changes', async () => {
  const { db, sqlite } = database();
  await call(mark, db, REVIEWER, { body: { kind: 'sheet', ref: YESTERDAY } });
  const out = await call(feed, db, REVIEWER);
  assert.equal(out.reports.some((r) => r.kind === 'sheet'), false);
  assert.equal(out.reports.some((r) => r.kind === 'bakery'), true, 'the bakery is its own report');
  assert.equal(sqlite.prepare('SELECT qty FROM usage WHERE day = ?').get(YESTERDAY).qty, 84);
  await assert.rejects(call(mark, db, REVIEWER, { body: { kind: 'price', ref: '1' } }), /Approve it instead/);
});

test('flagged: the administrators are told, a reply goes back, and deciding settles it', async () => {
  const { db, sqlite } = database();
  await assert.rejects(call(flag, db, REVIEWER, { body: { kind: 'price', ref: '1' } }), /Say why/);
  await call(flag, db, REVIEWER, { body: { kind: 'price', ref: '1', reason: 'Price looks wrong', note: 'A Farm quoted 1.65.' } });

  const notice = sqlite.prepare("SELECT * FROM app_notices WHERE kind = 'review_flag'").get();
  assert.equal(notice.audience, 'users');
  assert.match(notice.body, /Price looks wrong: A Farm quoted 1\.65\./);
  assert.equal(sqlite.prepare('SELECT status FROM price_holds WHERE id = 1').get().status, 'pending', 'it stays waiting');

  await call(reply, db, ADMIN, { body: { kind: 'price', ref: '1', note: 'Checking the invoice.' } });
  let item = (await call(feed, db, ADMIN)).approvals.find((a) => a.kind === 'price');
  assert.equal(item.review.status, 'flagged');
  assert.deepEqual(item.review.notes.map((n) => [n.author, n.admin]), [['Ama Mensah', false], ['Abena', true]]);
  assert.equal(sqlite.prepare("SELECT audience FROM app_notices WHERE kind = 'review_reply'").get().audience, 'review');

  await call(decideHolds, db, ADMIN, { body: { ids: [1], decision: 'approve' } });
  const settled = sqlite.prepare("SELECT status, outcome, resolved_by FROM reviews WHERE kind = 'price' AND ref = '1'").get();
  assert.deepEqual({ ...settled }, { status: 'resolved', outcome: 'approved', resolved_by: 'Abena' });
  assert.ok(sqlite.prepare("SELECT 1 FROM app_notices WHERE kind = 'review_settled'").get(), 'the reviewer hears the decision');
  item = (await call(feed, db, ADMIN)).approvals.find((a) => a.kind === 'price');
  assert.equal(item, undefined);
});

test('a flagged report stays listed until an administrator deals with it', async () => {
  const { db, sqlite } = database();
  await call(flag, db, REVIEWER, { body: { kind: 'sheet', ref: YESTERDAY, reason: 'Ask the person who recorded it' } });
  let out = await call(feed, db, REVIEWER);
  assert.equal(out.reports.find((r) => r.kind === 'sheet').review.status, 'flagged');
  await assert.rejects(call(reply, db, REVIEWER, { body: { kind: 'count', ref: '5', note: 'x' } }), /not flagged/);

  await call(resolve, db, ADMIN, { body: { kind: 'sheet', ref: YESTERDAY, note: 'Twenty went to the staff breakfast.' } });
  out = await call(feed, db, REVIEWER);
  assert.equal(out.reports.some((r) => r.kind === 'sheet'), false);
  const notes = sqlite.prepare("SELECT author, admin, body FROM review_notes WHERE kind = 'sheet' ORDER BY id").all();
  assert.equal(notes.length, 2);
  assert.equal(notes[1].body, 'Twenty went to the staff breakfast.');
});
