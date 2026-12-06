import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { loadDataset } from '../src/lib/analytics.js';
import { storeStock } from '../src/lib/store.js';
import { createDelivery, createPurchase } from '../src/routes/catalog.js';
import { decideHolds, listHolds } from '../src/routes/prices.js';
import { createRequest, issueRequest } from '../src/routes/store.js';

/**
 * A change of price waits for an administrator, and stock is first in, first out.
 *
 * What would go wrong quietly: a held line counted as stock before anyone
 * decided, the rest of its delivery held up with it, the same line put into
 * stock twice, or an approved price that then costs the oldest stock at it.
 * Made-up people and suppliers throughout.
 */

function database({ priceApproval = true } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  }
  sqlite.exec(`
    UPDATE settings SET value = 'Africa/Accra' WHERE key = 'timezone';
    UPDATE settings SET value = '0' WHERE key = 'store_approval';
    UPDATE settings SET value = '${priceApproval ? '1' : '0'}' WHERE key = 'price_approval';
    INSERT INTO categories (id, name) VALUES (90, 'Larder');
    INSERT INTO ingredients (id, category_id, name, unit, default_unit_cost, store_opening) VALUES
      (900, 90, 'Fresh milk', 'L', 10, 0),
      (901, 90, 'Sugar', 'kg', 15, 0),
      (902, 90, 'Butter', 'kg', 60, 0);
    -- Milk and sugar have been bought before; butter never has.
    INSERT INTO purchases (day, ingredient_id, qty, unit_cost, location) VALUES
      ('2026-10-01', 900, 12, 14, 'store'),
      ('2026-10-01', 901, 10, 20, 'store');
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

const CLERK = { id: 3, name: 'Godfred', role: 'manager', permissions: ['purchases'] };
const ADMIN = { id: 5, name: 'Abena', role: 'admin', permissions: ['users', 'purchases'] };
const COOK = { id: 1, name: 'Ama', role: 'cook', permissions: ['entry', 'store_request'] };
const KEEPER = { id: 2, name: 'Kwesi', role: 'storekeeper', permissions: ['store_issue'] };

function ctx(db, who, { body } = {}) {
  const url = new URL('https://example.com/api/test');
  return {
    db,
    env: {},
    url,
    session: { user: who, permissions: who.permissions },
    request: new Request(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }),
  };
}

const call = async (handler, db, who, opts = {}, ...args) => (await handler(ctx(db, who, opts), ...args)).json();

const deliver = (db, items, extra = {}) => call(createDelivery, db, CLERK, {
  body: { day: '2026-10-05', supplier: null, items, ...extra },
});
const decide = (db, ids, decision, note) => call(decideHolds, db, ADMIN, { body: { ids, decision, note } });
const bought = (sqlite, id) => sqlite.prepare('SELECT day, qty, unit_cost, location FROM purchases WHERE ingredient_id = ? ORDER BY id').all(id)
  .map((r) => ({ ...r }));

// ------------------------------------------------------------- holding --

test('a new price is held out of stock; the rest of the delivery goes in', async () => {
  const { db, sqlite } = database();
  const out = await deliver(db, [
    { ingredient_id: 900, qty: 12, unit_cost: 16 }, // milk was 14: held
    { ingredient_id: 901, qty: 5, unit_cost: 20 }, // sugar at the same 20: in
    { ingredient_id: 902, qty: 2, unit_cost: 65 }, // butter, first time: in
  ]);
  assert.equal(out.lines, 3);
  assert.equal(out.held, 1);
  assert.deepEqual(out.heldLines, [{ ingredient_id: 900, qty: 12, unit_cost: 16, previous_cost: 14 }]);

  assert.equal(bought(sqlite, 900).length, 1, 'the new milk is not a purchase yet');
  assert.equal(bought(sqlite, 901).length, 2);
  assert.equal(bought(sqlite, 902).length, 1, 'nothing to compare the first delivery with');

  const milk = (await storeStock(db)).find((i) => i.id === 900);
  assert.equal(milk.stock, 12, 'only the 12 bought before; the held 12 are not on the shelf');

  const { pending } = await call(listHolds, db, CLERK);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].name, 'Fresh milk');
  assert.equal(pending[0].previousCost, 14);
  assert.equal(pending[0].unitCost, 16);
  assert.equal(pending[0].change, 14.3);
  assert.equal(pending[0].recordedBy, 'Godfred');
  assert.equal(pending[0].location, 'store');

  const notice = sqlite.prepare("SELECT * FROM app_notices WHERE kind = 'price_change'").all();
  assert.equal(notice.length, 1);
  assert.equal(notice[0].audience, 'users', 'administrators decide');
  assert.match(notice[0].body, /Fresh milk: 14\.00 → 16\.00 \(\+14\.3%\)/);
});

test('a cheaper price is a change too', async () => {
  const { db } = database();
  const out = await deliver(db, [{ ingredient_id: 900, qty: 6, unit_cost: 12 }]);
  assert.equal(out.held, 1);
  const { pending } = await call(listHolds, db, CLERK);
  assert.equal(pending[0].change, -14.3);
});

test('one purchase at a new price is held the same way', async () => {
  const { db, sqlite } = database();
  const res = await createPurchase(ctx(db, CLERK, { body: { day: '2026-10-05', ingredient_id: 901, qty: 4, unit_cost: 22 } }));
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.purchase, null);
  assert.equal(body.held, 1);
  assert.equal(bought(sqlite, 901).length, 1);
});

test('with approval switched off, a new price goes straight in', async () => {
  const { db, sqlite } = database({ priceApproval: false });
  const out = await deliver(db, [{ ingredient_id: 900, qty: 12, unit_cost: 16 }]);
  assert.equal(out.held, 0);
  assert.equal(bought(sqlite, 900).length, 2);
});

// ------------------------------------------------------------ deciding --

test('approved: into stock as a new batch at the new price, on the day delivered', async () => {
  const { db, sqlite } = database();
  await deliver(db, [{ ingredient_id: 900, qty: 12, unit_cost: 16 }]);
  const [hold] = (await call(listHolds, db, ADMIN)).pending;

  const out = await decide(db, [hold.id], 'approve');
  assert.equal(out.decision, 'approved');
  assert.equal(out.done.length, 1);
  assert.deepEqual(bought(sqlite, 900).at(-1), { day: '2026-10-05', qty: 12, unit_cost: 16, location: 'store' });

  const milk = (await storeStock(db)).find((i) => i.id === 900);
  assert.equal(milk.stock, 24);
  assert.deepEqual(milk.batches.map((b) => [b.qty, b.unitCost]), [[12, 14], [12, 16]], 'each batch at its own price');
  assert.equal(milk.value, 12 * 14 + 12 * 16);
  assert.equal(milk.nextCost, 14, 'the older milk goes out first');

  const after = await call(listHolds, db, ADMIN);
  assert.equal(after.pending.length, 0);
  assert.equal(after.decided[0].status, 'approved');
  assert.equal(after.decided[0].decidedBy, 'Abena');
  assert.ok(after.decided[0].purchaseId);
  assert.ok(sqlite.prepare("SELECT 1 FROM audit_log WHERE action = 'price.approve'").get());
});

test('rejected: into stock at the price last paid', async () => {
  const { db, sqlite } = database();
  await deliver(db, [{ ingredient_id: 900, qty: 12, unit_cost: 16 }]);
  const [hold] = (await call(listHolds, db, ADMIN)).pending;
  await decide(db, [hold.id], 'reject', 'Invoice was wrong');

  assert.deepEqual(bought(sqlite, 900).at(-1), { day: '2026-10-05', qty: 12, unit_cost: 14, location: 'store' });
  const { decided } = await call(listHolds, db, ADMIN);
  assert.equal(decided[0].status, 'rejected');
  assert.equal(decided[0].decisionNote, 'Invoice was wrong');
});

test('a line is decided once: the second decision is turned away', async () => {
  const { db, sqlite } = database();
  await deliver(db, [{ ingredient_id: 900, qty: 12, unit_cost: 16 }, { ingredient_id: 901, qty: 5, unit_cost: 25 }]);
  const ids = (await call(listHolds, db, ADMIN)).pending.map((p) => p.id);

  const both = await decide(db, ids, 'approve');
  assert.equal(both.done.length, 2);
  const again = await decide(db, ids, 'reject');
  assert.equal(again.done.length, 0);
  assert.deepEqual(again.skipped.map((s) => s.why), ['already approved', 'already approved']);
  assert.equal(bought(sqlite, 900).length, 2, 'not put into stock a second time');

  const single = await decideHolds(ctx(db, ADMIN, { body: { ids: [ids[0]], decision: 'reject' } })).catch((e) => e);
  assert.equal(single.status, 409);
  await assert.rejects(decide(db, ids, 'maybe'), /approved or rejected/);
});

test('a held kitchen line goes to the kitchen once approved, and breakfast uses the old batch first', async () => {
  const { db, sqlite } = database();
  sqlite.exec(`INSERT INTO purchases (day, ingredient_id, qty, unit_cost, location) VALUES ('2026-10-02', 902, 10, 50, 'kitchen')`);
  await deliver(db, [{ ingredient_id: 902, qty: 10, unit_cost: 70 }], { location: 'kitchen' });
  sqlite.exec(`INSERT INTO usage (day, ingredient_id, qty) VALUES ('2026-10-06', 902, 4)`);

  let ds = await loadDataset(db);
  assert.equal(ds.ledger.stockOn(902, '2026-10-06'), 6, 'the held 10 are not on the kitchen shelf');

  const [hold] = (await call(listHolds, db, ADMIN)).pending;
  await decide(db, [hold.id], 'approve');
  ds = await loadDataset(db);
  assert.equal(ds.ledger.stockOn(902, '2026-10-06'), 16);
  assert.equal(ds.ledger.cost(902, '2026-10-06'), 4 * 50, 'the four used came from the batch at 50');
  assert.equal(ds.ledger.valueOn(902, '2026-10-06'), 6 * 50 + 10 * 70);
});

// --------------------------------------------- the storeroom and kitchen --

test('an issue after an approved price takes the old batch first, then the new', async () => {
  const { db, sqlite } = database();
  await deliver(db, [{ ingredient_id: 900, qty: 12, unit_cost: 16 }]);
  const [hold] = (await call(listHolds, db, ADMIN)).pending;
  await decide(db, [hold.id], 'approve');

  const { request } = await call(createRequest, db, COOK, { body: { needed: 'now', lines: [{ ingredient_id: 900, qty: 15 }] } });
  const out = await call(issueRequest, db, KEEPER, { body: { lines: [{ id: request.lines[0].id, issued: 15 }] } }, request.id);
  assert.equal(out.request.value, 12 * 14 + 3 * 16);

  const ds = await loadDataset(db);
  assert.deepEqual(ds.ledger.closing(900).batches.map((b) => [b.qty, b.unitCost]), [[12, 14], [3, 16]],
    'the kitchen received the storeroom’s batches at their prices');
  const shelf = (await storeStock(db)).find((i) => i.id === 900);
  assert.deepEqual(shelf.batches.map((b) => [b.qty, b.unitCost]), [[9, 16]]);
  assert.ok(sqlite.prepare('SELECT batches FROM store_request_lines WHERE id = ?').get(request.lines[0].id).batches);
});

test('a re-price: approved, the delivery already in stock takes the new price; rejected, it keeps its own', async () => {
  const { db, sqlite } = database();
  const milk = sqlite.prepare("SELECT id FROM purchases WHERE ingredient_id = 900").get().id;
  const sugar = sqlite.prepare("SELECT id FROM purchases WHERE ingredient_id = 901").get().id;
  sqlite.exec(`INSERT INTO price_holds (day, ingredient_id, qty, unit_cost, previous_cost, kind, source, purchase_id, odoo_line_id)
               VALUES ('2026-10-01', 900, 12, 15, 14, 'reprice', 'odoo', ${milk}, 7001),
                      ('2026-10-01', 901, 10, 22, 20, 'reprice', 'odoo', ${sugar}, 7002)`);
  const [a, b] = (await call(listHolds, db, ADMIN)).pending;
  assert.equal(a.kind, 'reprice');

  await decide(db, [a.id], 'approve');
  await decide(db, [b.id], 'reject');
  assert.deepEqual(bought(sqlite, 900), [{ day: '2026-10-01', qty: 12, unit_cost: 15, location: 'store' }], 're-priced, not added again');
  assert.deepEqual(bought(sqlite, 901), [{ day: '2026-10-01', qty: 10, unit_cost: 20, location: 'store' }]);
  assert.equal((await storeStock(db)).find((i) => i.id === 900).value, 12 * 15);
});
