import { isMissingTable } from './http.js';
import { notify } from './notify.js';
import { addDays, todayIn } from '../util/dates.js';

/**
 * Close each month automatically on a set day of the month after.
 *
 * With the default of 7, October closes on 7 November: from then on nothing
 * dated in October can be added, changed or deleted, exactly as if an
 * administrator had closed it under Users & data → Closed periods. The first
 * six days of November are the time to finish October: late deliveries,
 * corrections, counts, prices waiting for approval.
 *
 * Run every day by the Worker's schedule, and again whenever the app is
 * opened, so a missed run catches up. Each month is closed once:
 * `auto_closed_through` remembers the last, so an administrator who reopens a
 * month (by removing its lock) is not overruled the next morning.
 *
 * Setting `auto_close_day`: the day of the following month, 1 to 28; 0 is off.
 */

export const DEFAULT_CLOSE_DAY = 7;

const monthOf = (day) => day.slice(0, 7);
function shiftMonth(month, n) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
function lastDayOf(month) {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}

export function closeDayOf(settings) {
  const raw = settings?.auto_close_day;
  if (raw == null || raw === '') return DEFAULT_CLOSE_DAY;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 28 ? n : DEFAULT_CLOSE_DAY;
}

/** The latest month that should be closed on `today`, or null when it is off. */
export function dueThrough(today, closeDay) {
  if (!closeDay) return null;
  const previous = shiftMonth(monthOf(today), -1);
  return Number(today.slice(8, 10)) >= closeDay ? previous : shiftMonth(previous, -1);
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];
export const monthName = (month) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

const ordinal = (n) => `${n}${[11, 12, 13].includes(n % 100) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] ?? 'th')}`;

/** The days of a month no lock covers yet, as [from, to] ranges. */
function uncovered(month, locks) {
  const out = [];
  let start = null;
  const last = lastDayOf(month);
  for (let day = `${month}-01`; day <= last; day = addDays(day, 1)) {
    const covered = locks.some((l) => day >= l.from_day && day <= l.to_day);
    if (!covered && !start) start = day;
    if (covered && start) { out.push([start, addDays(day, -1)]); start = null; }
  }
  if (start) out.push([start, last]);
  return out;
}

/** What is still waiting in a month, so the notice can say. Tolerates missing tables. */
async function stillWaiting(db, from, to) {
  const count = (sql) => db.prepare(sql).bind(from, to).first().then((r) => Number(r?.n) || 0, () => 0);
  const [prices, corrections, counts] = await Promise.all([
    count("SELECT COUNT(*) AS n FROM price_holds WHERE status = 'pending' AND day BETWEEN ? AND ?"),
    count("SELECT COUNT(*) AS n FROM day_revisions WHERE status = 'pending' AND day BETWEEN ? AND ?"),
    count("SELECT COUNT(*) AS n FROM stock_counts WHERE status = 'pending' AND day BETWEEN ? AND ?"),
  ]);
  const bits = [];
  if (prices) bits.push(`${prices} price change${prices === 1 ? '' : 's'}`);
  if (corrections) bits.push(`${corrections} day correction${corrections === 1 ? '' : 's'}`);
  if (counts) bits.push(`${counts} stock count${counts === 1 ? '' : 's'}`);
  return bits;
}

/**
 * Close whatever months are due. Returns the months closed (often none).
 * `today` is for tests; otherwise it is today where the property is.
 */
export async function autoCloseMonths(db, { today = null } = {}) {
  let settings;
  try {
    const rows = await db.prepare('SELECT key, value FROM settings').all();
    settings = Object.fromEntries((rows.results ?? []).map((r) => [r.key, r.value]));
  } catch (err) {
    if (isMissingTable(err)) return [];
    throw err;
  }
  const closeDay = closeDayOf(settings);
  const now = today ?? todayIn(settings.timezone || 'UTC');
  const through = dueThrough(now, closeDay);
  if (!through) return [];

  const done = settings.auto_closed_through;
  if (done && done >= through) return [];
  // The first time, only the month now due: earlier months were the
  // administrators' to close, and closing a year of history unasked would
  // surprise everybody.
  const months = [];
  for (let m = done ? shiftMonth(done, 1) : through; m <= through; m = shiftMonth(m, 1)) months.push(m);

  const locks = await db.prepare('SELECT from_day, to_day FROM period_locks').all()
    .then((r) => r.results ?? [], (err) => { if (isMissingTable(err)) return null; throw err; });
  if (!locks) return [];

  // Claim the run first, so two at once (the schedule and somebody opening
  // the app) cannot both write the same locks.
  const claimed = await db.prepare(
    `INSERT INTO settings (key, value) VALUES ('auto_closed_through', ?1)
       ON CONFLICT(key) DO UPDATE SET value = ?1 WHERE value IS NULL OR value < ?1`,
  ).bind(through).run();
  if (!claimed.meta?.changes) return [];

  const reason = `Closed automatically on the ${ordinal(closeDay)} of the following month`;
  const closed = [];
  for (const month of months) {
    const gaps = uncovered(month, locks);
    if (!gaps.length) continue;
    const statements = gaps.map(([from, to]) => db.prepare(
      "INSERT INTO period_locks (from_day, to_day, reason, created_by) VALUES (?, ?, ?, 'Automatic')",
    ).bind(from, to, reason));
    statements.push(db.prepare('INSERT INTO audit_log (actor, action, entity, detail) VALUES (?, ?, ?, ?)').bind(
      'Automatic', 'period.lock', `${month}-01..${lastDayOf(month)}`, JSON.stringify({ reason, ranges: gaps }),
    ));
    // eslint-disable-next-line no-await-in-loop
    await db.batch(statements);
    // eslint-disable-next-line no-await-in-loop
    const waiting = await stillWaiting(db, `${month}-01`, lastDayOf(month));
    closed.push(month);
    // eslint-disable-next-line no-await-in-loop
    await notify(db, {
      kind: 'month_closed',
      audience: 'users',
      level: waiting.length ? 'warn' : 'info',
      title: `${monthName(month)} is closed`,
      body: `Nothing dated in ${monthName(month)} can be changed now.`
        + (waiting.length
          ? ` Still waiting from that month: ${waiting.join(', ')}. To deal with them, reopen the month under Users & data → Closed periods, then close it again.`
          : '')
        + ' To reopen it, remove its lock under Users & data → Closed periods.',
      link: '#/admin',
      actor: 'Automatic',
    }).catch(() => {});
  }
  return closed;
}
