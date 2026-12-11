import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { closedThrough, uncoveredRanges } from '../src/lib/locks.js';
import { createLock, listLocks } from '../src/routes/admin.js';

/**
 * Closing everything up to a date, rather than a from and a to.
 * What would go wrong quietly: a gap left open between closed months, a day
 * already closed locked twice, or "closed up to" claiming more than it is.
 */

function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  }
  sqlite.exec(`
    INSERT INTO service_days (day, inhouse_guests, outside_guests, outsider_fee) VALUES ('2026-08-03', 30, 0, 0);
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
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }, // eslint-disable-line no-await-in-loop
  };
  return { sqlite, db };
}

const ADMIN = { id: 1, name: 'Abena', role: 'admin' };
const ctx = (db, body) => ({
  db,
  env: {},
  url: new URL('https://example.com/api/locks'),
  session: { user: ADMIN, permissions: ['users'] },
  request: new Request('https://example.com/api/locks', {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  }),
});
const locks = (sqlite) => sqlite.prepare('SELECT from_day, to_day FROM period_locks ORDER BY from_day').all()
  .map((l) => [l.from_day, l.to_day]);

test('the open days up to a date, around what is already closed', () => {
  const closed = [{ from_day: '2026-10-01', to_day: '2026-10-31' }];
  assert.deepEqual(uncoveredRanges(closed, '2026-08-03', '2026-11-30'),
    [['2026-08-03', '2026-09-30'], ['2026-11-01', '2026-11-30']]);
  assert.deepEqual(uncoveredRanges(closed, '2026-10-05', '2026-10-20'), []);
});

test('closed up to: the end of the unbroken run from the first day', () => {
  const run = [{ from_day: '2026-08-03', to_day: '2026-09-30' }, { from_day: '2026-10-01', to_day: '2026-10-31' }];
  assert.equal(closedThrough(run, '2026-08-03'), '2026-10-31');
  assert.equal(closedThrough([...run, { from_day: '2026-12-01', to_day: '2026-12-31' }], '2026-08-03'), '2026-10-31',
    'a later month closed on its own does not count while November is open');
  assert.equal(closedThrough(run, '2026-07-01'), null, 'the first day is still open');
});

test('closing up to a date locks everything still open before it, from the first recorded day', async () => {
  const { sqlite, db } = database();
  sqlite.exec("INSERT INTO period_locks (from_day, to_day, reason, created_by) VALUES ('2026-10-01', '2026-10-31', 'Closed automatically', 'Automatic')");
  const res = await createLock(ctx(db, { through: '2026-11-30', reason: 'November reported' }));
  assert.equal(res.status, 201);
  const out = await res.json();
  assert.deepEqual(out.closed, [{ from: '2026-08-03', to: '2026-09-30' }, { from: '2026-11-01', to: '2026-11-30' }]);
  assert.deepEqual(locks(sqlite), [['2026-08-03', '2026-09-30'], ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30']]);

  const list = await (await listLocks(ctx(db))).json();
  assert.equal(list.closedThrough, '2026-11-30');
  assert.equal(list.firstDay, '2026-08-03');

  await assert.rejects(createLock(ctx(db, { through: '2026-11-15' })), /already closed/);
  await assert.rejects(createLock(ctx(db, { through: 'soon' })), /last day/);
});

test('the older from-and-to form still closes exactly that range', async () => {
  const { sqlite, db } = database();
  await createLock(ctx(db, { from: '2026-09-01', to: '2026-09-30' }));
  assert.deepEqual(locks(sqlite), [['2026-09-01', '2026-09-30']]);
});
