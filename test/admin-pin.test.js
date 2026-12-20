import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { getPepper, hashPin, userForPin } from '../src/lib/auth.js';
import { createUser, listUsers, updateUser } from '../src/routes/admin.js';

/**
 * Administrators can sign in with a PIN as well as a password.
 *
 * What would go wrong quietly: a short PIN on an account that reaches
 * everything, a PIN from before somebody was promoted coming back to life, or
 * a cook and an administrator sharing one PIN so that one of them can never
 * get in. Made-up people throughout.
 */

function database() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((n) => n.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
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
    async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; }, // eslint-disable-line no-await-in-loop
  };
  return { sqlite, db };
}

const ENV = { MANAGER_PIN: '99887766' };
const ADMIN = { id: 99, name: 'Abena', role: 'admin' };
const ctx = (db, body) => ({
  db,
  env: ENV,
  url: new URL('https://example.com/api/users'),
  session: { user: ADMIN, permissions: ['users'] },
  request: new Request('https://example.com/api/users', {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  }),
});
const PASSWORD = { passwordKey: 'A'.repeat(43), passwordSalt: 'AAAAAAAAAAAAAAAAAAAAAA', passwordIterations: 600000 };
const newAdmin = (db, extra = {}) => createUser(ctx(db, {
  name: 'Kwame Asante', role: 'admin', email: 'kwame@example.com', ...PASSWORD, ...extra,
}));

test('an administrator can be given a PIN of 6 to 10 digits, and signs in with it', async () => {
  const { db } = database();
  await assert.rejects(newAdmin(db, { pin: '1234' }), /6 to 10 digits/);
  const res = await newAdmin(db, { pin: '246813' });
  const { user } = await res.json();
  assert.equal(user.hasPin, true);
  assert.equal(user.signsInWith, 'password', 'the password still works too');

  const who = await userForPin(db, '246813', ENV);
  assert.equal(who.name, 'Kwame Asante');
  assert.equal(who.role, 'admin');
  assert.equal(await userForPin(db, '246814', ENV), null);
});

test('the PIN is optional: an administrator without one signs in with the password only', async () => {
  const { db } = database();
  const { user } = await (await newAdmin(db)).json();
  assert.equal(user.hasPin, false);
});

test('a PIN from before somebody was an administrator stays refused', async () => {
  const { db, sqlite } = database();
  const pepper = await getPepper(db);
  sqlite.prepare("INSERT INTO users (name, pin_hash, email, role) VALUES ('Old Admin', ?, 'old@example.com', 'admin')")
    .run(await hashPin('135790', pepper));
  assert.equal(await userForPin(db, '135790', ENV), null);
  const listed = await (await listUsers(ctx(db))).json();
  assert.equal(listed.users.find((u) => u.name === 'Old Admin').hasPin, false);
});

test('promoting a cook retires their PIN; an administrator keeps theirs until it is removed', async () => {
  const { db } = database();
  const cook = (await (await createUser(ctx(db, { name: 'Efua', role: 'cook', pin: '5555' }))).json()).user;
  const promoted = (await (await updateUser(ctx(db, {
    name: 'Efua', role: 'admin', email: 'efua@example.com', ...PASSWORD,
  }), cook.id)).json()).user;
  assert.equal(promoted.hasPin, false);
  assert.equal(await userForPin(db, '5555', ENV), null, 'the cook PIN no longer opens anything');

  await updateUser(ctx(db, { name: 'Efua', role: 'admin', email: 'efua@example.com', pin: '777777' }), cook.id);
  const kept = (await (await updateUser(ctx(db, { name: 'Efua', role: 'admin', email: 'efua@example.com', note: 'Head chef' }), cook.id)).json()).user;
  assert.equal(kept.hasPin, true, 'saving without a new PIN keeps it');
  assert.equal((await userForPin(db, '777777', ENV)).name, 'Efua');

  const cleared = (await (await updateUser(ctx(db, { name: 'Efua', role: 'admin', email: 'efua@example.com', clearPin: true }), cook.id)).json()).user;
  assert.equal(cleared.hasPin, false);
  assert.equal(await userForPin(db, '777777', ENV), null);
});

test('one PIN, one person: a cook and an administrator cannot share it', async () => {
  const { db } = database();
  await newAdmin(db, { pin: '246813' });
  await assert.rejects(createUser(ctx(db, { name: 'Ama', role: 'cook', pin: '246813' })), /not available/);
  await createUser(ctx(db, { name: 'Ama', role: 'cook', pin: '112233' }));
  await assert.rejects(newAdmin(db, { email: 'second@example.com', pin: '112233' }), /not available/);
  await assert.rejects(newAdmin(db, { email: 'third@example.com', pin: '99887766' }), /not available/, 'nor the recovery PIN');
});
