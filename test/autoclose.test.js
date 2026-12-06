import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { autoCloseMonths, dueThrough } from '../src/lib/autoclose.js';
import { assertDayWritable } from '../src/lib/locks.js';

/**
 * Each month closes by itself on the 7th of the month after.
 *
 * What would go wrong quietly: closing a month early, closing a year of
 * history on the first run, closing again a month an administrator reopened,
 * or skipping a month when a run was missed.
 */

function database(settings = {}) {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  }
  for (const [key, value] of Object.entries(settings)) {
    sqlite.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }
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
      const out = [];
      for (const s of stmts) out.push(await s.run()); // eslint-disable-line no-await-in-loop
      return out;
    },
  };
  return { sqlite, db };
}

const locks = (sqlite) => sqlite.prepare('SELECT from_day, to_day, created_by FROM period_locks ORDER BY from_day').all()
  .map((l) => [l.from_day, l.to_day, l.created_by]);

test('the month closes on the 7th of the month after, not before', () => {
  assert.equal(dueThrough('2026-12-06', 7), '2026-10', 'November is not due until the 7th');
  assert.equal(dueThrough('2026-12-07', 7), '2026-11');
  assert.equal(dueThrough('2027-01-07', 7), '2026-12', 'across the year');
  assert.equal(dueThrough('2027-01-03', 7), '2026-11');
  assert.equal(dueThrough('2026-12-01', 1), '2026-11');
  assert.equal(dueThrough('2026-12-07', 0), null, 'off');
});

test('the first run closes only the month now due, and a second run does nothing', async () => {
  const { sqlite, db } = database();
  assert.deepEqual(await autoCloseMonths(db, { today: '2026-11-07' }), ['2026-10']);
  assert.deepEqual(locks(sqlite), [['2026-10-01', '2026-10-31', 'Automatic']], 'not September or anything before');
  assert.deepEqual(await autoCloseMonths(db, { today: '2026-11-08' }), []);
  assert.equal(locks(sqlite).length, 1);

  await assert.rejects(assertDayWritable(db, '2026-10-20'), /closed period/);
  await assertDayWritable(db, '2026-11-20');

  const notice = sqlite.prepare("SELECT * FROM app_notices WHERE kind = 'month_closed'").get();
  assert.equal(notice.title, 'October 2026 is closed');
  assert.equal(notice.audience, 'users');
  assert.ok(sqlite.prepare("SELECT 1 FROM audit_log WHERE action = 'period.lock' AND actor = 'Automatic'").get());
});

test('the next month follows on its own day', async () => {
  const { sqlite, db } = database();
  await autoCloseMonths(db, { today: '2026-11-07' });
  assert.deepEqual(await autoCloseMonths(db, { today: '2026-12-06' }), [], 'not yet');
  assert.deepEqual(await autoCloseMonths(db, { today: '2026-12-07' }), ['2026-11']);
  assert.equal(locks(sqlite).at(-1)[1], '2026-11-30');
});

test('a month an administrator reopened is not closed again by itself', async () => {
  const { sqlite, db } = database();
  await autoCloseMonths(db, { today: '2026-11-07' });
  sqlite.exec('DELETE FROM period_locks');
  assert.deepEqual(await autoCloseMonths(db, { today: '2026-11-20' }), []);
  assert.equal(locks(sqlite).length, 0);
});

test('missed runs catch up, month by month', async () => {
  const { sqlite, db } = database({ auto_closed_through: '2026-08' });
  assert.deepEqual(await autoCloseMonths(db, { today: '2026-12-07' }), ['2026-09', '2026-10', '2026-11']);
  assert.deepEqual(locks(sqlite).map((l) => l[0]), ['2026-09-01', '2026-10-01', '2026-11-01']);
});

test('only the days no lock covers yet are closed', async () => {
  const { sqlite, db } = database();
  sqlite.exec("INSERT INTO period_locks (from_day, to_day, reason, created_by) VALUES ('2026-10-01', '2026-10-15', 'Half closed', 'Abena')");
  await autoCloseMonths(db, { today: '2026-11-07' });
  assert.deepEqual(locks(sqlite), [['2026-10-01', '2026-10-15', 'Abena'], ['2026-10-16', '2026-10-31', 'Automatic']]);
});

test('another day, or off', async () => {
  const fifth = database({ auto_close_day: '5' });
  assert.deepEqual(await autoCloseMonths(fifth.db, { today: '2026-11-05' }), ['2026-10']);
  const off = database({ auto_close_day: '0' });
  assert.deepEqual(await autoCloseMonths(off.db, { today: '2026-11-30' }), []);
  assert.equal(locks(off.sqlite).length, 0);
});

test('the notice says what was still waiting in the month', async () => {
  const { sqlite, db } = database();
  sqlite.exec(`
    INSERT INTO categories (id, name) VALUES (90, 'Larder');
    INSERT INTO ingredients (id, category_id, name, unit) VALUES (900, 90, 'Eggs', 'pcs');
    INSERT INTO price_holds (day, ingredient_id, qty, unit_cost, previous_cost) VALUES ('2026-10-30', 900, 30, 2, 1.8);
  `);
  await autoCloseMonths(db, { today: '2026-11-07' });
  const notice = sqlite.prepare("SELECT * FROM app_notices WHERE kind = 'month_closed'").get();
  assert.equal(notice.level, 'warn');
  assert.match(notice.body, /Still waiting from that month: 1 price change\./);
});
