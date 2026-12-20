import { badRequest, bool, json, notFound, readJson, str } from '../lib/http.js';
import {
  ADMIN_PIN_MARK, adminPinHash, getPepper, hashPin, isReservedPin, normaliseEmail, storedPassword,
} from '../lib/auth.js';
import {
  PERMISSION_KEYS, effectivePermissions, isRole, permissionsFor, rolesFor,
} from '../lib/permissions.js';
import { siteOf } from '../lib/site.js';
import { listNotices, markSeen } from '../lib/notices.js';
import { isEmail, notifyDaySubmitted, notifyRoundSubmitted, parseRecipients } from '../lib/email.js';
import { isDay } from '../util/dates.js';
import { closedThrough, firstRecordedDay, uncoveredRanges } from '../lib/locks.js';

const PIN_RE = /^\d{4,10}$/;
// An administrator's PIN reaches everything, so it is longer.
const ADMIN_PIN_RE = /^\d{6,10}$/;
const MIN_PASSWORD = 10;

// Deliberately identical for "a colleague has it" and "the server reserves it".
export const PIN_TAKEN = 'That PIN is not available. Please choose a different one.';

/**
 * Administrators sign in with an email address and password; everyone else
 * uses a PIN. Validated here rather than only in the form, so the rule holds
 * however the request arrives.
 */
function readCredentials(body, role, { existing = null } = {}) {
  const isAdmin = role === 'admin';

  if (isAdmin) {
    const email = normaliseEmail(str(body.email, 'Email address', { max: 200, fallback: '' }));
    if (!email && !existing?.email) throw badRequest('An administrator needs an email address to sign in with');
    if (email && !isEmail(email)) throw badRequest('That does not look like an email address');

    // The browser stretches the password and sends the derived key with the
    // salt it used; the raw password never reaches here. Length and shape are
    // checked in the browser, where the password still exists.
    const password = body.passwordKey
      ? {
          passwordKey: String(body.passwordKey),
          salt: str(body.passwordSalt, 'Password salt', { required: true, max: 64 }),
          iterations: body.passwordIterations,
        }
      : null;

    if (!password && !existing?.password_hash) {
      throw badRequest(`An administrator needs a password of at least ${MIN_PASSWORD} characters`);
    }

    // A PIN as well, if wanted: optional, and longer than a cook's.
    const pin = str(body.pin, 'PIN', { max: 10, fallback: '' });
    if (pin && !ADMIN_PIN_RE.test(pin)) throw badRequest('An administrator’s PIN must be 6 to 10 digits');
    return {
      isAdmin, email: email || existing?.email, password, pin: pin || null, clearPin: body.clearPin === true,
    };
  }

  // Everyone else: a PIN, required on creation.
  const pin = str(body.pin, 'PIN', { max: 10, fallback: '' });
  if (!pin && !existing?.pin_hash) throw badRequest('Give this person a PIN of 4 to 10 digits');
  if (pin && !PIN_RE.test(pin)) throw badRequest('The PIN must be 4 to 10 digits');

  // A demoted administrator keeps their address on file but stops using it.
  const email = normaliseEmail(str(body.email, 'Email address', { max: 200, fallback: '' }));
  if (email && !isEmail(email)) throw badRequest('That does not look like an email address');

  return { isAdmin, email: email || null, password: body.password ? String(body.password) : null, pin };
}

/**
 * A PIN must belong to one person. An administrator's is stored marked, so the
 * database's own uniqueness cannot see it clash with a cook's: checked here.
 */
async function assertPinFree(db, pin, pepper, exceptId) {
  const plain = await hashPin(pin, pepper);
  const taken = await db.prepare('SELECT id FROM users WHERE pin_hash IN (?, ?) AND id IS NOT ?')
    .bind(plain, ADMIN_PIN_MARK + plain, exceptId).first();
  if (taken) throw badRequest(PIN_TAKEN);
}

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? null,
    signsInWith: row.role === 'admin' ? 'password' : 'pin',
    // Whether an administrator can also sign in with a PIN. Only one set for
    // them as an administrator counts; an older one is not a way in.
    hasPin: row.role === 'admin' ? String(row.pin_hash ?? '').startsWith(ADMIN_PIN_MARK) : Boolean(row.pin_hash),
    // Only the current format counts. A password stored under the old
    // server-side scheme can no longer be verified, so the account needs a new
    // one — showing it as "no password" makes the form ask for exactly that.
    hasPassword: typeof row.password_hash === 'string' && row.password_hash.startsWith('pbkdf2c$'),
    needsPasswordReset: typeof row.password_hash === 'string'
      && row.password_hash.length > 0
      && !row.password_hash.startsWith('pbkdf2c$'),
    role: row.role,
    permissions: effectivePermissions(row),
    customPermissions: row.permissions ? JSON.parse(row.permissions) : null,
    active: Boolean(row.active),
    note: row.note ?? null,
    created_at: row.created_at,
    last_login_at: row.last_login_at,
  };
}

/**
 * The state of the emergency recovery PIN.
 *
 * A user PIN can never be set to the recovery PIN — that is refused. The
 * reverse is not something this app can refuse, because the recovery PIN is
 * set on the server, outside it. If somebody changes it to a value a cook
 * already uses, the users table is consulted first and the cook silently
 * shadows it: the way back in stops working, and nobody finds out until the
 * day it is needed. So it is checked and reported here instead.
 */
async function recoveryStatus(ctx) {
  const configured = Boolean(ctx.env.MANAGER_PIN);

  const setting = await ctx.db.prepare(
    "SELECT value FROM settings WHERE key = 'allow_recovery_pin'",
  ).first();
  const enabled = setting?.value !== '0';

  let conflictsWith = null;
  if (configured) {
    const hash = await hashPin(ctx.env.MANAGER_PIN, await getPepper(ctx.db));
    const clash = await ctx.db.prepare(
      'SELECT name FROM users WHERE pin_hash IN (?, ?) AND active = 1',
    ).bind(hash, ADMIN_PIN_MARK + hash).first();
    if (clash) conflictsWith = clash.name;
  }

  return { configured, enabled, conflictsWith };
}

export async function listUsers(ctx) {
  const rows = await ctx.db.prepare(
    'SELECT * FROM users ORDER BY active DESC, role, name',
  ).all();

  // Only what this site can actually offer — see permissionsFor().
  const site = siteOf(ctx.env);

  return json({
    users: (rows.results ?? []).map(publicUser),
    roles: rolesFor(site),
    permissions: permissionsFor(site),
    site,
    recovery: await recoveryStatus(ctx),
  });
}

function readPermissions(body) {
  if (body.permissions == null) return null; // use role defaults
  if (!Array.isArray(body.permissions)) throw badRequest('Permissions must be a list');
  const clean = body.permissions.filter((p) => PERMISSION_KEYS.includes(p));
  if (!clean.length) throw badRequest('Give the person at least one section they can open');
  return JSON.stringify(clean);
}

export async function createUser(ctx) {
  const body = await readJson(ctx.request);
  const name = str(body.name, 'Name', { required: true, max: 80 });
  const role = str(body.role, 'Role', { required: true, max: 20 });
  if (!isRole(role)) throw badRequest('Unknown role');

  const creds = readCredentials(body, role);
  const permissions = readPermissions(body);
  const note = str(body.note, 'Note', { max: 300 });

  if (creds.pin && await isReservedPin(creds.pin, ctx.env)) throw badRequest(PIN_TAKEN);

  const pepper = await getPepper(ctx.db);
  if (creds.pin) await assertPinFree(ctx.db, creds.pin, pepper, null);
  const pinHash = creds.pin ? await (creds.isAdmin ? adminPinHash : hashPin)(creds.pin, pepper) : null;
  const passwordHash = creds.password ? await storedPassword(creds.password, pepper) : null;

  try {
    const row = await ctx.db.prepare(
      `INSERT INTO users (name, pin_hash, email, password_hash, role, permissions, active, note)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?) RETURNING *`,
    ).bind(name, pinHash, creds.email, passwordHash, role, permissions, note).first();

    await audit(ctx, 'user.create', String(row.id), { name, role, signIn: creds.isAdmin ? 'password' : 'pin' });
    return json({ user: publicUser(row) }, { status: 201 });
  } catch (err) {
    if (String(err).includes('UNIQUE')) {
      throw badRequest(creds.isAdmin
        ? 'That email address is already in use by another account.'
        : PIN_TAKEN);
    }
    throw err;
  }
}

export async function updateUser(ctx, id) {
  const body = await readJson(ctx.request);
  const userId = Number(id);

  const existing = await ctx.db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  if (!existing) throw notFound('User not found');

  const name = str(body.name, 'Name', { required: true, max: 80 });
  const role = str(body.role, 'Role', { required: true, max: 20 });
  if (!isRole(role)) throw badRequest('Unknown role');

  const permissions = readPermissions(body);
  const active = bool(body.active, true);
  const note = str(body.note, 'Note', { max: 300 });

  // Never let the last way in disappear. Demoting or deactivating yourself is
  // fine as long as somebody else can still reach the Users screen.
  if (existing.role === 'admin' && (role !== 'admin' || !active)) {
    const others = await ctx.db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id != ?",
    ).bind(userId).first();
    if (!others?.n) {
      throw badRequest('This is the only active administrator. Add another one before changing this account.');
    }
  }

  const creds = readCredentials(body, role, { existing });

  // Promoting somebody to administrator retires their PIN, so the short code
  // they have been typing all along stops being a way into the cost reports.
  if (creds.pin && await isReservedPin(creds.pin, ctx.env)) throw badRequest(PIN_TAKEN);

  // An administrator keeps a PIN set for them as one, unless it is removed;
  // anybody promoted loses theirs, which was never meant for this account.
  let pinHash = creds.isAdmin
    ? (existing.role === 'admin' && String(existing.pin_hash ?? '').startsWith(ADMIN_PIN_MARK) && !creds.clearPin ? existing.pin_hash : null)
    : existing.pin_hash;
  if (creds.pin) {
    const pepper = await getPepper(ctx.db);
    await assertPinFree(ctx.db, creds.pin, pepper, userId);
    pinHash = await (creds.isAdmin ? adminPinHash : hashPin)(creds.pin, pepper);
  }

  let passwordHash = existing.password_hash;
  if (creds.password) passwordHash = await storedPassword(creds.password, await getPepper(ctx.db));

  try {
    const row = await ctx.db.prepare(
      `UPDATE users SET name = ?, role = ?, permissions = ?, active = ?, note = ?,
                        pin_hash = ?, email = ?, password_hash = ?
       WHERE id = ? RETURNING *`,
    ).bind(
      name, role, permissions, active ? 1 : 0, note,
      pinHash, creds.email ?? null, passwordHash, userId,
    ).first();

    await audit(ctx, 'user.update', String(userId), {
      name, role, active,
      pinChanged: Boolean(creds.pin),
      pinRemoved: Boolean(creds.isAdmin && creds.clearPin && !creds.pin),
      passwordChanged: Boolean(creds.password),
    });
    return json({ user: publicUser(row) });
  } catch (err) {
    if (String(err).includes('UNIQUE')) {
      throw badRequest(creds.isAdmin
        ? 'That email address is already in use by another account.'
        : PIN_TAKEN);
    }
    throw err;
  }
}

export async function deleteUser(ctx, id) {
  const userId = Number(id);
  const existing = await ctx.db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  if (!existing) throw notFound('User not found');

  if (existing.role === 'admin') {
    const others = await ctx.db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id != ?",
    ).bind(userId).first();
    if (!others?.n) throw badRequest('You cannot remove the only administrator.');
  }

  await ctx.db.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  await audit(ctx, 'user.delete', String(userId), { name: existing.name });
  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export async function getNotifications(ctx) {
  const rows = await ctx.db.prepare('SELECT key, value FROM settings').all();
  const settings = Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));

  const recent = await ctx.db.prepare(
    'SELECT * FROM email_log ORDER BY at DESC LIMIT 20',
  ).all();

  // Phone alerts share this screen: both answer "who hears about a submission".
  // Tolerated missing so the screen still loads before the migration is run.
  const devices = await ctx.db.prepare(
    `SELECT p.id, p.label, p.created_at, u.name
       FROM push_subscriptions p
       LEFT JOIN users u ON u.id = p.user_id
      ORDER BY p.created_at DESC`,
  ).all().catch(() => ({ results: [] }));

  const pushLog = await ctx.db.prepare('SELECT * FROM push_log ORDER BY at DESC LIMIT 10')
    .all().catch(() => ({ results: [] }));

  return json({
    enabled: settings.notify_on_submit === '1',
    pushEnabled: settings.push_on_submit !== '0',
    // The bell, and the two events that are not the breakfast sheet.
    inAppEnabled: settings.notify_in_app !== '0',
    countPendingEnabled: settings.notify_count_pending !== '0',
    stocktakeDueEnabled: settings.notify_stocktake_due !== '0',
    devices: devices.results ?? [],
    pushLog: pushLog.results ?? [],
    recipients: parseRecipients(settings.notify_recipients),
    // Whether an alert addressed to a permission — a count waiting, a change
    // waiting — also goes to the daily email list. Off unless somebody says so.
    alertsToWatchers: settings.notify_alerts_to_watchers === '1',
    // The bed check has its own audience — the people who care that a dorm bed
    // is unlabelled are rarely the people who care what the eggs cost — but it
    // shares the sender and the site address, which are properties of the
    // installation rather than of either report.
    housekeeping: {
      enabled: settings.hk_notify_on_submit !== '0',
      recipients: parseRecipients(settings.hk_notify_recipients),
    },
    from: settings.email_from || '',
    siteUrl: settings.site_url || '',
    // The key itself is never returned — only whether one is present.
    providerConfigured: Boolean(ctx.env.RESEND_API_KEY),
    log: recent.results ?? [],
  });
}

export async function updateNotifications(ctx) {
  const body = await readJson(ctx.request);

  const readList = (value, label) => {
    const list = Array.isArray(value)
      ? value.map((r) => String(r).trim()).filter(Boolean)
      : parseRecipients(value);
    const bad = list.filter((r) => !isEmail(r));
    if (bad.length) throw badRequest(`${label}: not a valid email address: ${bad[0]}`);
    if (list.length > 25) throw badRequest(`${label}: that is a lot of recipients — 25 is the limit`);
    return list;
  };

  const recipients = readList(body.recipients, 'Daily email');
  const hkRecipients = readList(body.hkRecipients ?? [], 'Bed check email');

  const from = str(body.from, 'From address', { max: 200, fallback: '' }) || '';
  if (from && !isEmail(from.replace(/^.*<([^>]+)>.*$/, '$1'))) {
    throw badRequest('The "from" address does not look like an email address');
  }

  const siteUrl = str(body.siteUrl, 'Site address', { max: 300, fallback: '' }) || '';
  if (siteUrl && !/^https?:\/\//i.test(siteUrl)) {
    throw badRequest('The site address should start with https://');
  }

  // This screen is several cards writing to one endpoint. A switch the sender
  // did not mention keeps whatever it already had — otherwise saving the email
  // card would quietly turn phone alerts back on for somebody who had switched
  // them off, and now the bed-check switch alongside them.
  const current = await ctx.db.prepare('SELECT key, value FROM settings').all();
  const stored = Object.fromEntries((current.results ?? []).map((r) => [r.key, r.value]));
  const keep = (key, offValue = '0') => stored[key] !== offValue;

  const enabled = bool(body.enabled, stored.notify_on_submit === '1') ? '1' : '0';
  const pushEnabled = bool(body.pushEnabled, keep('push_on_submit')) ? '1' : '0';
  const hkEnabled = bool(body.hkEnabled, keep('hk_notify_on_submit')) ? '1' : '0';
  const inApp = bool(body.inAppEnabled, keep('notify_in_app')) ? '1' : '0';
  const countPending = bool(body.countPendingEnabled, keep('notify_count_pending')) ? '1' : '0';
  const stocktakeDue = bool(body.stocktakeDueEnabled, keep('notify_stocktake_due')) ? '1' : '0';
  const alertsToWatchers = bool(body.alertsToWatchers, stored.notify_alerts_to_watchers === '1') ? '1' : '0';

  await ctx.db.batch([
    setting(ctx.db, 'notify_on_submit', enabled),
    setting(ctx.db, 'notify_recipients', JSON.stringify(recipients)),
    setting(ctx.db, 'email_from', from),
    setting(ctx.db, 'site_url', siteUrl.replace(/\/+$/, '')),
    setting(ctx.db, 'push_on_submit', pushEnabled),
    setting(ctx.db, 'notify_in_app', inApp),
    setting(ctx.db, 'notify_count_pending', countPending),
    setting(ctx.db, 'notify_stocktake_due', stocktakeDue),
    setting(ctx.db, 'hk_notify_on_submit', hkEnabled),
    setting(ctx.db, 'hk_notify_recipients', JSON.stringify(hkRecipients)),
    setting(ctx.db, 'notify_alerts_to_watchers', alertsToWatchers),
  ]);

  await audit(ctx, 'notifications.update', null, {
    enabled, pushEnabled, hkEnabled,
    recipients: recipients.length,
    hkRecipients: hkRecipients.length,
  });
  return getNotifications(ctx);
}

/** Send the most recent email now, so the admin can prove it works. */
export async function testNotification(ctx) {
  // On a housekeeping site there is no day sheet to send. The proof somebody
  // wants there is that a bed check reaches an inbox.
  if (siteOf(ctx.env) === 'housekeeping') {
    const round = await ctx.db.prepare('SELECT day FROM hk_rounds ORDER BY day DESC LIMIT 1').first();
    if (!round) throw badRequest('There are no bed checks recorded yet to send a summary for.');

    await notifyRoundSubmitted(ctx.db, ctx.env, {
      day: round.day,
      submittedBy: `${ctx.session.user.name} (test)`,
      resubmission: false,
    });

    const sent = await ctx.db.prepare(
      "SELECT * FROM email_log WHERE kind = 'hk_round' ORDER BY at DESC LIMIT 1",
    ).first();
    return json({ ok: sent?.status === 'sent', result: sent });
  }

  const latest = await ctx.db.prepare(
    'SELECT day FROM service_days ORDER BY day DESC LIMIT 1',
  ).first();

  if (!latest) throw badRequest('There are no recorded days yet to send a summary for.');

  await notifyDaySubmitted(ctx.db, ctx.env, {
    day: latest.day,
    submittedBy: `${ctx.session.user.name} (test)`,
    resubmission: false,
  });

  const result = await ctx.db.prepare(
    'SELECT * FROM email_log ORDER BY at DESC LIMIT 1',
  ).first();

  return json({ ok: result?.status === 'sent', result });
}

function setting(db, key, value) {
  return db.prepare(
    'INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2',
  ).bind(key, value);
}

// ---------------------------------------------------------------------------
// Erasing data
// ---------------------------------------------------------------------------

const CONFIRM_PHRASE = 'ERASE';

/** What is about to be deleted, so the confirmation is an informed one. */
export async function dataSummary(ctx) {
  const row = await ctx.db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM service_days) AS days,
       (SELECT COUNT(*) FROM usage)        AS usage_rows,
       (SELECT COUNT(*) FROM purchases)    AS purchases,
       (SELECT COUNT(*) FROM stock_counts) AS stock_counts,
       (SELECT COUNT(*) FROM ingredients)  AS ingredients,
       (SELECT COUNT(*) FROM categories)   AS categories,
       (SELECT COUNT(*) FROM users)        AS users,
       (SELECT MIN(day) FROM service_days) AS first_day,
       (SELECT MAX(day) FROM service_days) AS last_day`,
  ).first();

  // Tolerated missing, so the screen still loads on an installation that has
  // the new code but not yet the new tables.
  const housekeeping = await ctx.db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM hk_rounds) AS rounds,
       (SELECT COUNT(*) FROM hk_checks) AS bed_checks,
       (SELECT COUNT(*) FROM hk_rooms)  AS dorm_rooms,
       (SELECT COUNT(*) FROM hk_beds)   AS beds,
       (SELECT MIN(day) FROM hk_rounds)  AS first_round,
       (SELECT MAX(day) FROM hk_rounds)  AS last_round`,
  ).first().catch(() => null);

  /**
   * What a chosen period actually covers.
   *
   * Erasing is the one thing here with no undo, so the screen should be able to
   * say "this will delete 3 rounds and 72 bed checks" rather than asking
   * somebody to trust a pair of dates. Counted the same way the delete counts
   * it, from the same columns, so the number cannot promise one thing and the
   * delete do another.
   */
  const q = ctx.url.searchParams;
  const from = q.get('from');
  const to = q.get('to');
  let inRange = null;

  if (from || to) {
    if (from && !isDay(from)) throw badRequest('Invalid start date');
    if (to && !isDay(to)) throw badRequest('Invalid end date');

    const where = [];
    const binds = [];
    if (from) { where.push('day >= ?'); binds.push(from); }
    if (to) { where.push('day <= ?'); binds.push(to); }
    const clause = where.length ? ` WHERE ${where.join(' AND ')}` : '';

    const count = async (table) => {
      const row = await ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}${clause}`)
        .bind(...binds).first().catch(() => null);
      return row?.n ?? 0;
    };

    inRange = {
      from: from ?? null,
      to: to ?? null,
      days: await count('service_days'),
      purchases: await count('purchases'),
      rounds: await count('hk_rounds'),
      bed_checks: await count('hk_checks'),
    };
  }

  return json({
    counts: { ...(row ?? {}), ...(housekeeping ?? {}) },
    housekeeping: Boolean(housekeeping),
    site: siteOf(ctx.env),
    inRange,
    confirmPhrase: CONFIRM_PHRASE,
  });
}

/**
 * Erase recorded activity so the system can go live on clean numbers after a
 * trial run. Two scopes:
 *
 *   'records'  — days, usage, purchases and counts. Keeps the ingredient
 *                catalogue, users and settings. This is what "clear the test
 *                entries" almost always means.
 *   'everything' — the above plus categories and ingredients, back to an empty
 *                catalogue. Users and settings still survive, because being
 *                locked out of your own site is never the intent.
 *
 * A date range may be given instead, to remove a few bad days rather than all
 * of them.
 */
export async function eraseData(ctx) {
  const body = await readJson(ctx.request);

  if (str(body.confirm, 'Confirmation', { max: 40 }) !== CONFIRM_PHRASE) {
    throw badRequest(`Type ${CONFIRM_PHRASE} exactly to confirm.`);
  }

  const scope = str(body.scope, 'Scope', { max: 20, fallback: 'records' });
  if (!['records', 'everything'].includes(scope)) throw badRequest('Unknown scope');

  // Roomy on purpose, so it is the date check below that speaks rather than a
  // length limit: "From date must be 10 characters or fewer" is a true thing to
  // say about "last tuesday" and a useless one.
  const from = body.from ? str(body.from, 'From date', { max: 40 }) : null;
  const to = body.to ? str(body.to, 'To date', { max: 40 }) : null;
  if (from && !isDay(from)) throw badRequest('Invalid start date');
  if (to && !isDay(to)) throw badRequest('Invalid end date');
  if (from && to && from > to) throw badRequest('The start date is after the end date');

  if (scope === 'everything' && (from || to)) {
    throw badRequest(siteOf(ctx.env) === 'housekeeping'
      ? 'A date range only applies to the checks recorded, not to the dorm rooms and beds.'
      : 'A date range only applies to recorded days, not to the ingredient list.');
  }

  const tally = () => ctx.db.prepare(
    `SELECT (SELECT COUNT(*) FROM service_days) AS days,
            (SELECT COUNT(*) FROM purchases) AS purchases`,
  ).first();

  // Counted separately and tolerated missing: a database without the bed check
  // tables should still be able to erase the rest.
  const hkTally = () => ctx.db.prepare(
    `SELECT (SELECT COUNT(*) FROM hk_rounds) AS rounds,
            (SELECT COUNT(*) FROM hk_checks) AS bed_checks`,
  ).first().catch(() => ({ rounds: 0, bed_checks: 0 }));

  const before = await tally();
  const hkBefore = await hkTally();

  const statements = [];
  const range = (column) => {
    const clauses = [];
    const binds = [];
    if (from) { clauses.push(`${column} >= ?`); binds.push(from); }
    if (to) { clauses.push(`${column} <= ?`); binds.push(to); }
    return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', binds };
  };

  for (const table of ['usage', 'service_days', 'purchases', 'stock_counts']) {
    const { where, binds } = range('day');
    statements.push(ctx.db.prepare(`DELETE FROM ${table}${where}`).bind(...binds));
  }

  // The bed check goes with the rest of the recorded activity, but only where
  // its tables exist: a batch is all-or-nothing, and one missing table would
  // take the whole erase down with it.
  const hasHousekeeping = await ctx.db.prepare('SELECT 1 FROM hk_checks LIMIT 1')
    .first().then(() => true).catch(() => false);

  if (hasHousekeeping) {
    for (const table of ['hk_checks', 'hk_rounds']) {
      const { where, binds } = range('day');
      statements.push(ctx.db.prepare(`DELETE FROM ${table}${where}`).bind(...binds));
    }
  }

  if (scope === 'everything') {
    // Ingredients first — categories are referenced by them.
    statements.push(ctx.db.prepare('DELETE FROM ingredients'));
    statements.push(ctx.db.prepare('DELETE FROM categories'));
    // Same order downstairs: beds are referenced by the rooms they sit in.
    if (hasHousekeeping) {
      statements.push(ctx.db.prepare('DELETE FROM hk_beds'));
      statements.push(ctx.db.prepare('DELETE FROM hk_rooms'));
    }
  }

  statements.push(
    ctx.db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)')
      .bind(
        actorName(ctx),
        'data.erase',
        scope,
        JSON.stringify({ from, to, daysBefore: before?.days ?? 0, purchasesBefore: before?.purchases ?? 0 }),
      ),
  );

  await ctx.db.batch(statements);

  const after = await ctx.db.prepare(
    `SELECT (SELECT COUNT(*) FROM service_days) AS days,
            (SELECT COUNT(*) FROM purchases) AS purchases,
            (SELECT COUNT(*) FROM ingredients) AS ingredients`,
  ).first();
  const hkAfter = await hkTally();

  return json({
    ok: true,
    scope,
    range: from || to ? { from, to } : null,
    removed: {
      days: (before?.days ?? 0) - (after?.days ?? 0),
      purchases: (before?.purchases ?? 0) - (after?.purchases ?? 0),
      rounds: (hkBefore?.rounds ?? 0) - (hkAfter?.rounds ?? 0),
      bed_checks: (hkBefore?.bed_checks ?? 0) - (hkAfter?.bed_checks ?? 0),
    },
    remaining: { ...after, ...hkAfter },
  });
}

function actorName(ctx) {
  const user = ctx.session?.user;
  return user ? `${user.name} (${user.role})` : 'unknown';
}

function audit(ctx, action, entity, detail) {
  return ctx.db.prepare(
    'INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)',
  ).bind(actorName(ctx), action, entity, detail ? JSON.stringify(detail) : null)
    .run()
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Closed periods
// ---------------------------------------------------------------------------

export async function listLocks(ctx) {
  const rows = await ctx.db.prepare('SELECT * FROM period_locks ORDER BY from_day DESC').all();
  const locks = rows.results ?? [];
  const first = await firstRecordedDay(ctx.db);
  // From the first day anything was recorded, or the first day closed if that
  // is earlier: the stretch an administrator would call "everything".
  const start = [first, ...locks.map((l) => l.from_day)].filter(Boolean).sort()[0] ?? null;
  return json({ locks, firstDay: first, closedThrough: closedThrough(locks, start) });
}

/**
 * Close everything up to and including a day.
 *
 * Body: { through, reason }. Every day from the first one anything was
 * recorded on, up to `through`, that no lock covers yet is locked. Days
 * already closed are left as they are, so closing "up to 30 November" after
 * October was closed adds November and nothing else. (The older { from, to }
 * form still closes exactly that range.)
 */
async function closeThrough(ctx, body) {
  const through = str(body.through, 'Close up to', { required: true, max: 10 });
  if (!isDay(through)) throw badRequest('Choose the last day to close.');
  const reason = str(body.reason, 'Reason', { max: 200 });
  const locks = (await ctx.db.prepare('SELECT from_day, to_day FROM period_locks').all()).results ?? [];
  const start = [await firstRecordedDay(ctx.db), ...locks.map((l) => l.from_day)].filter(Boolean).sort()[0] ?? through;
  const gaps = start > through ? [] : uncoveredRanges(locks, start, through);
  if (!gaps.length) throw badRequest(`Everything up to ${through} is already closed.`);

  const who = actorName(ctx);
  await ctx.db.batch(gaps.map(([from, to]) => ctx.db.prepare(
    'INSERT INTO period_locks (from_day, to_day, reason, created_by) VALUES (?, ?, ?, ?)',
  ).bind(from, to, reason, who)));
  await audit(ctx, 'period.lock', `..${through}`, { reason, ranges: gaps });
  return json({ through, closed: gaps.map(([from, to]) => ({ from, to })) }, { status: 201 });
}

export async function createLock(ctx) {
  const body = await readJson(ctx.request);
  if (body.through != null) return closeThrough(ctx, body);
  const from = str(body.from, 'Start date', { required: true, max: 10 });
  const to = str(body.to, 'End date', { required: true, max: 10 });
  if (!isDay(from) || !isDay(to)) throw badRequest('Invalid dates');
  if (from > to) throw badRequest('The start date is after the end date');

  const reason = str(body.reason, 'Reason', { max: 200 });

  const clash = await ctx.db.prepare(
    'SELECT * FROM period_locks WHERE NOT (to_day < ? OR from_day > ?) LIMIT 1',
  ).bind(from, to).first();
  if (clash) {
    throw badRequest(`That overlaps an existing lock (${clash.from_day} to ${clash.to_day}).`);
  }

  const row = await ctx.db.prepare(
    'INSERT INTO period_locks (from_day, to_day, reason, created_by) VALUES (?, ?, ?, ?) RETURNING *',
  ).bind(from, to, reason, actorName(ctx)).first();

  await audit(ctx, 'period.lock', `${from}..${to}`, { reason });
  return json({ lock: row }, { status: 201 });
}

/** Unlocking is itself recorded — reopening a closed month is a real decision. */
export async function deleteLock(ctx, id) {
  const existing = await ctx.db.prepare('SELECT * FROM period_locks WHERE id = ?').bind(id).first();
  if (!existing) throw notFound('That lock no longer exists');

  await ctx.db.batch([
    ctx.db.prepare('DELETE FROM period_locks WHERE id = ?').bind(id),
    ctx.db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)').bind(
      actorName(ctx),
      'period.unlock',
      `${existing.from_day}..${existing.to_day}`,
      JSON.stringify({ reason: existing.reason }),
    ),
  ]);

  return json({ ok: true });
}

// ---------------------------------------------------------------------------
// In-app notices
// ---------------------------------------------------------------------------

/**
 * What has happened since you last looked.
 *
 * Open to anyone signed in, deliberately. A housekeeper seeing that reception
 * submitted the morning check is not a leak; it is the thing that stops two
 * people walking the same round.
 */
export async function listNoticesRoute(ctx) {
  const limit = Math.min(Number(ctx.url.searchParams.get('limit')) || 20, 100);
  return json(await listNotices(ctx.db, ctx.session.user.id, limit, ctx.session.permissions));
}

export async function markNoticesSeen(ctx) {
  const body = await readJson(ctx.request).catch(() => ({}));
  await markSeen(ctx.db, ctx.session.user.id, body.lastId);
  return json({ ok: true });
}

/** The audit trail, so an owner can see who changed what and when. */
export async function auditTrail(ctx) {
  const limit = Math.min(Number(ctx.url.searchParams.get('limit')) || 100, 500);
  const rows = await ctx.db.prepare(
    'SELECT * FROM audit_log ORDER BY at DESC, id DESC LIMIT ?',
  ).bind(limit).all();
  return json({ entries: rows.results ?? [] });
}
