import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { assertDayNotAhead, propertyToday } from '../src/lib/locks.js';
import { createDelivery, createPurchase, createStockCount } from '../src/routes/catalog.js';
import { saveDay } from '../src/routes/day.js';
import { importDays } from '../src/routes/importing.js';
import { addDays, todayIn } from '../src/util/dates.js';

/**
 * A morning sheet, a delivery and a stock count say what has happened, so none
 * of them can be dated after today.
 *
 * What would go wrong quietly: a date typed a year ahead becomes the latest
 * recorded day, which every report opens on, and its stock sits in the book
 * before it has arrived. An earlier day must still go through, however old:
 * that is how a late sheet or a late delivery is caught up.
 *
 * Made-up people and figures. Days are worked out from today, never fixed.
 */

const TZ = 'Africa/Accra';
const TODAY = todayIn(TZ);
const TOMORROW = addDays(TODAY, 1);
const YESTERDAY = addDays(TODAY, -1);
const LONG_AGO = addDays(TODAY, -400);

function database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  }
  sqlite.exec(`
    UPDATE settings SET value = '${TZ}' WHERE key = 'timezone';
    UPDATE settings SET value = '0' WHERE key = 'price_approval';
    INSERT INTO categories (id, name) VALUES (90, 'Larder');
    INSERT INTO ingredients (id, category_id, name, unit, default_unit_cost, is_core, active) VALUES
      (900, 90, 'Test eggs', 'pcs', 2, 1, 1);
  `);

  const statement = (sql) => {
    const st = { sql, binds: [] };
    st.bind = (...a) => { st.binds = a; return st; };
    st.all = async () => ({ results: sqlite.prepare(sql).all(...st.binds) });
    st.first = async () => sqlite.prepare(sql).get(...st.binds) ?? null;
    st.run = async () => {
      const r = sqlite.prepare(sql).run(...st.binds);
      return { success: true, meta: { changes: Number(r.changes) } };
    };
    return st;
  };
  const db = {
    prepare: statement,
    async batch(stmts) {
      const out = [];
      for (const s of stmts) out.push(await s.run()); // eslint-disable-line no-await-in-loop
      return out;
    },
  };
  return { sqlite, db };
}

const MANAGER = { id: 3, name: 'Kofi Test', role: 'manager', permissions: ['entry', 'reports', 'stock', 'purchases', 'approvals'] };
const ADMIN = { id: 5, name: 'Test Owner', role: 'admin', permissions: ['users', 'entry'] };

function ctx(db, who, body) {
  const url = new URL('https://example.test/api/test');
  return {
    db,
    env: {},
    url,
    session: { user: who, permissions: who.permissions },
    request: new Request(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }),
  };
}

const count = (sqlite, table) => Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
const refusedAsFuture = (day) => (err) => err.status === 400
  && err.message === `${day} is in the future. Choose today or an earlier day.`;

// ---------------------------------------------------------------- the rule --

test('a day after today is refused; today and any earlier day are not', async () => {
  const { db } = database();
  // The turn of the year, with "today" given: the first of January is still
  // tomorrow on the 31st, and the 31st is an ordinary earlier day on the 1st.
  await assert.rejects(assertDayNotAhead(db, '2027-01-01', { today: '2026-12-31' }), refusedAsFuture('2027-01-01'));
  await assert.rejects(assertDayNotAhead(db, '2027-12-31', { today: '2027-01-01' }), refusedAsFuture('2027-12-31'));
  await assertDayNotAhead(db, '2027-01-01', { today: '2027-01-01' });
  await assertDayNotAhead(db, '2026-12-31', { today: '2027-01-01' });
  await assertDayNotAhead(db, '2025-01-01', { today: '2027-01-01' }); // no limit on past days
});

test('today is today where the property is, from its own timezone setting', async () => {
  const { sqlite, db } = database();
  assert.equal(await propertyToday(db), TODAY);
  sqlite.exec("DELETE FROM settings WHERE key = 'timezone'");
  assert.equal(await propertyToday(db), todayIn('UTC'), 'no setting: UTC, as everywhere else');
});

// ------------------------------------------------------------ morning sheet --

test('a morning sheet cannot be saved for tomorrow, and nothing is written', async () => {
  const { sqlite, db } = database();
  const sheet = { inhouse_guests: 20, outside_guests: 2, usage: { 900: 40 } };

  await assert.rejects(saveDay(ctx(db, MANAGER, sheet), TOMORROW), refusedAsFuture(TOMORROW));
  assert.equal(count(sqlite, 'service_days'), 0);
  assert.equal(count(sqlite, 'usage'), 0);

  await saveDay(ctx(db, MANAGER, sheet), TODAY);
  await saveDay(ctx(db, MANAGER, sheet), LONG_AGO);
  assert.deepEqual(
    sqlite.prepare('SELECT day FROM service_days ORDER BY day').all().map((r) => r.day),
    [LONG_AGO, TODAY],
    'today and an old day are both recorded',
  );
});

// ----------------------------------------------------------------- deliveries --

test('a delivery cannot be dated tomorrow, whichever form it came from', async () => {
  const { sqlite, db } = database();
  const items = [{ ingredient_id: 900, qty: 30, unit_cost: 2 }];

  await assert.rejects(createDelivery(ctx(db, MANAGER, { day: TOMORROW, items })), refusedAsFuture(TOMORROW));
  await assert.rejects(
    createPurchase(ctx(db, MANAGER, { day: TOMORROW, ingredient_id: 900, qty: 30, unit_cost: 2 })),
    refusedAsFuture(TOMORROW),
  );
  assert.equal(count(sqlite, 'purchases'), 0);

  await createDelivery(ctx(db, MANAGER, { day: TODAY, items }));
  await createPurchase(ctx(db, MANAGER, { day: YESTERDAY, ingredient_id: 900, qty: 30, unit_cost: 2 }));
  assert.deepEqual(
    sqlite.prepare('SELECT day FROM purchases ORDER BY day').all().map((r) => r.day),
    [YESTERDAY, TODAY],
  );
});

// --------------------------------------------------------------- stock counts --

test('a stock count cannot be dated tomorrow', async () => {
  const { sqlite, db } = database();
  const counts = [{ ingredient_id: 900, counted_qty: 12 }];

  await assert.rejects(createStockCount(ctx(db, MANAGER, { day: TOMORROW, counts })), refusedAsFuture(TOMORROW));
  assert.equal(count(sqlite, 'stock_counts'), 0);

  await createStockCount(ctx(db, MANAGER, { day: TODAY, counts }));
  assert.deepEqual(sqlite.prepare('SELECT day FROM stock_counts').all().map((r) => r.day), [TODAY]);
});

// ---------------------------------------------------------------- bulk entry --

test('a spreadsheet row dated after today is a problem to fix, not a sheet to import', async () => {
  const { sqlite, db } = database();
  const csv = `Date,In-house guests,Outside guests,Note,Test eggs (pcs)\n${YESTERDAY},20,2,,40\n${TOMORROW},22,1,,44\n`;

  const preview = await (await importDays(ctx(db, ADMIN, { csv }))).json();
  assert.equal(preview.canApply, false);
  assert.deepEqual(preview.summary.errors, [
    { line: 3, message: `${TOMORROW} is in the future. Use today or an earlier day` },
  ]);
  await assert.rejects(importDays(ctx(db, ADMIN, { csv, apply: true })), (err) => err.status === 400);
  assert.equal(count(sqlite, 'service_days'), 0);

  const good = `Date,In-house guests,Outside guests,Note,Test eggs (pcs)\n${YESTERDAY},20,2,,40\n${TODAY},22,1,,44\n`;
  await importDays(ctx(db, ADMIN, { csv: good, apply: true }));
  assert.equal(count(sqlite, 'service_days'), 2);
});
