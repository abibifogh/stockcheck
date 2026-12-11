import { HttpError, isMissingTable } from './http.js';

/**
 * Closed periods.
 *
 * Once a month has been reported on, its numbers should stop moving. A lock
 * makes that a rule rather than a convention: every write that touches a day
 * inside a locked range is refused, whoever is asking. Only an administrator
 * can lift a lock, and lifting one is recorded.
 */

export async function locksFor(db) {
  try {
    const rows = await db.prepare('SELECT * FROM period_locks ORDER BY from_day').all();
    return rows.results ?? [];
  } catch (err) {
    // No locks table yet means no periods have ever been closed. Treating that
    // as "nothing is locked" keeps the kitchen working when new code lands
    // before the database changes do.
    if (isMissingTable(err)) return [];
    throw err;
  }
}

/** The lock covering a day, or null. */
export function lockCovering(locks, day) {
  return locks.find((l) => day >= l.from_day && day <= l.to_day) ?? null;
}

/** Every lock overlapping a range. */
export function locksOverlapping(locks, from, to) {
  return locks.filter((l) => !(l.to_day < from || l.from_day > to));
}

function describe(lock) {
  const range = lock.from_day === lock.to_day
    ? lock.from_day
    : `${lock.from_day} to ${lock.to_day}`;
  return lock.reason ? `${range} (${lock.reason})` : range;
}

/**
 * Refuse a write that falls inside a closed period. Throws 409 rather than 403:
 * the person may well have permission, it is the date that is closed.
 */
export async function assertDayWritable(db, day) {
  const lock = lockCovering(await locksFor(db), day);
  if (lock) {
    throw new HttpError(
      409,
      `${day} is inside a closed period — ${describe(lock)}. An administrator must unlock it first.`,
      { lock },
    );
  }
}

/** The same check for an operation spanning several days. */
export async function assertRangeWritable(db, from, to) {
  const overlapping = locksOverlapping(await locksFor(db), from, to);
  if (overlapping.length) {
    throw new HttpError(
      409,
      `That range overlaps a closed period — ${describe(overlapping[0])}. An administrator must unlock it first.`,
      { locks: overlapping },
    );
  }
}

/** Filter a list of days down to the ones that may still be written. */
export async function partitionByLock(db, days) {
  const locks = await locksFor(db);
  const writable = [];
  const blocked = [];
  for (const day of days) {
    const lock = lockCovering(locks, day);
    if (lock) blocked.push({ day, lock: describe(lock) });
    else writable.push(day);
  }
  return { writable, blocked };
}

const nextDay = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
const previousDay = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/**
 * The first day anything was recorded: where "everything up to" starts.
 * Null when nothing has been recorded yet. Tolerates tables not created yet.
 */
export async function firstRecordedDay(db) {
  const tables = ['service_days', 'usage', 'purchases', 'production', 'stock_counts', 'store_requests', 'store_scraps'];
  const days = await Promise.all(tables.map((t) => db.prepare(`SELECT MIN(day) AS day FROM ${t}`).first()
    .then((r) => r?.day ?? null, () => null)));
  return days.filter(Boolean).sort()[0] ?? null;
}

/** The days from `from` to `to` that no lock covers, as [from, to] ranges. */
export function uncoveredRanges(locks, from, to) {
  const gaps = [];
  let cursor = from;
  for (const l of [...locks].sort((a, b) => (a.from_day < b.from_day ? -1 : 1))) {
    if (cursor > to) break;
    if (l.to_day < cursor || l.from_day > to) continue;
    if (l.from_day > cursor) gaps.push([cursor, previousDay(l.from_day)]);
    if (l.to_day >= cursor) cursor = nextDay(l.to_day);
  }
  if (cursor <= to) gaps.push([cursor, to]);
  return gaps;
}

/**
 * The last day of the unbroken run of closed days that starts at the first
 * recorded day: "everything up to this date is closed". Null when the first
 * day is not closed.
 */
export function closedThrough(locks, first) {
  if (!first || !locks.length) return null;
  if (uncoveredRanges(locks, first, first).length) return null;
  let end = first;
  for (;;) {
    const covering = locks.filter((l) => l.from_day <= nextDay(end) && l.to_day > end);
    if (!covering.length) return end;
    end = covering.reduce((m, l) => (l.to_day > m ? l.to_day : m), end);
  }
}
