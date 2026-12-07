import { api } from '../api.js';
import { can } from '../app.js';
import {
  fmtDay, fmtMoney, fmtNum, h, mount, toast,
} from '../util.js';
import { emptyState, modal, pageTabs, sheet } from './components.js';

/**
 * Review: one place for everything waiting for a decision and every daily
 * report from the kitchen and the bakery.
 *
 * A reviewer approves, marks a report as reviewed, or flags it to an
 * administrator with a note. An administrator sees the same page with what
 * was flagged on top, and can also reject, reply, and mark a flag as dealt
 * with. Nothing here edits a figure; the decisions are the same ones the
 * Approvals, Stock and Purchases screens make.
 */

const REASONS = {
  price: ['Price looks wrong', 'Needs the invoice', 'Ask who recorded it'],
  correction: ['Figures look wrong', 'Needs an explanation', 'Ask who recorded it'],
  count: ['Count looks wrong', 'Count again', 'Ask who counted'],
  store: ['Too much asked for', 'Not needed now', 'Ask who asked'],
  sheet: ['Figures look wrong', 'Something is missing', 'Ask who recorded it'],
  bakery: ['Figures look wrong', 'Something is missing', 'Ask the baker'],
};

const pct = (v) => (v == null ? '' : `${v > 0 ? '+' : ''}${fmtNum(v, 1)}%`);
const when = (iso) => {
  if (!iso) return '';
  const d = new Date(String(iso).includes('T') ? iso : `${String(iso).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

export async function renderReview() {
  const host = h('div');
  const reload = async () => mount(host, await renderReview());
  const data = await api.review();

  if (!data.ready) {
    mount(host, head(data), h('div.card', h('p.muted', { style: { margin: 0 } },
      'Review needs a database update: 0029_reviews.sql. An administrator runs it from the Breakfast database button.')));
    return host;
  }

  const all = [...data.approvals, ...data.reports, ...data.orphans];
  const flagged = all.filter((i) => i.review?.status === 'flagged');
  const approvals = data.approvals.filter((i) => i.review?.status !== 'flagged');
  const reports = data.reports.filter((i) => i.review?.status !== 'flagged');
  const ctx = { data, reload };

  const list = (items, empty) => (items.length
    ? h('div.review-list', items.map((i) => itemCard(i, ctx)))
    : emptyState(empty[0], empty[1]));

  // Administrators come here for what was flagged; reviewers for everything.
  const tabs = [
    { id: 'all', label: 'All', count: (approvals.length + reports.length + flagged.length) || null, render: () => list(data.isAdmin ? [...flagged, ...approvals, ...reports] : [...approvals, ...reports, ...flagged], ['Nothing to review', 'New prices, corrections, counts, requests and daily reports appear here.']) },
    { id: 'approve', label: 'Approve', count: approvals.length || null, render: () => list(approvals, ['Nothing waiting for a decision', 'New prices, day corrections, stock counts and storeroom requests appear here.']) },
    { id: 'reports', label: 'Reports', count: reports.length || null, render: () => list(reports, ['Every report looked over', `Morning sheets and bakery reports from the last ${data.reportDays} days appear here until somebody marks them.`]) },
    { id: 'flagged', label: 'Flagged', count: flagged.length || null, render: () => list(flagged, ['Nothing flagged', 'Anything flagged for an administrator waits here, with what was said.']) },
  ];

  mount(host,
    head(data),
    h('div.review-tiles',
      tile(approvals.length, 'to approve'),
      tile(reports.length, 'reports to look over'),
      tile(flagged.length, data.isAdmin ? 'flagged for you' : 'flagged, with admin', flagged.length ? 'warn' : '')),
    pageTabs('review', tabs));
  return host;
}

function head(data) {
  return h('div.page-head',
    h('div',
      h('h1', data.isAdmin ? 'Review' : 'To review'),
      h('div.sub', data.isAdmin
        ? 'What the reviewer flagged for you, and everything waiting'
        : 'Everything waiting for a yes, a look or a note')));
}

function tile(n, label, tone = '') {
  return h(`div.review-tile${tone ? `.${tone}` : ''}`, h('b', String(n)), h('span', label));
}

// --------------------------------------------------------------- one item --

function itemCard(item, ctx) {
  const flaggedNow = item.review?.status === 'flagged';
  const body = item.gone ? goneBody(item) : ({
    price: priceBody, correction: correctionBody, count: countBody, store: storeBody, sheet: sheetBody, bakery: bakeryBody,
  }[item.kind] ?? (() => null))(item);

  return h('section.card.review-card',
    h('div.review-top',
      h(`span.pill.${({ price: 'warn', correction: 'info', count: 'good', store: 'info', sheet: 'good', bakery: 'good' })[item.kind] ?? ''}`, item.label),
      flaggedNow ? h('span.pill.warn', `Flagged by ${item.review.by ?? 'the reviewer'}`) : null,
      h('span.muted.review-when', when(item.at))),
    body,
    flaggedNow ? thread(item) : null,
    actions(item, ctx));
}

function priceBody(item) {
  const p = item.item;
  return h('div.review-body',
    h('div.review-line', h('b', `${p.name} · ${fmtNum(p.qty, 2)} ${p.unit}`),
      h('span', h('span.muted', `${fmtMoney(p.previousCost, { withSymbol: false })} → `), h('b', fmtMoney(p.unitCost, { withSymbol: false })), ' ',
        h(`span.pill.${p.change > 0 ? 'warn' : 'info'}`, pct(p.change)))),
    h('div.muted', [p.kind === 'reprice' ? 'Changed in Odoo, already in stock' : null, p.supplier, p.po, p.recordedBy ? `recorded by ${p.recordedBy}` : null, `delivered ${fmtDay(p.day)}`]
      .filter(Boolean).join(' · ')));
}

function correctionBody(item) {
  const r = item.item;
  const shown = (r.changes ?? []).slice(0, 4);
  return h('div.review-body',
    h('b', `${fmtDay(r.day)}, morning sheet`),
    h('div.muted', `Sent by ${r.submittedBy ?? 'someone'}`),
    shown.map((c) => h('div.review-line', h('span', c.label ?? c.name ?? ''),
      h('span', h('span.muted', `${c.before ?? '—'} → `), h('b', `${c.after ?? '—'}${c.unit && c.unit !== 'guests' ? ` ${c.unit}` : ''}`)))),
    (r.changes?.length ?? 0) > shown.length ? h('div.muted', `and ${r.changes.length - shown.length} more`) : null);
}

function countBody(item) {
  const c = item.item;
  return h('div.review-body',
    h('div.review-line', h('b', c.name),
      h('span', `counted ${fmtNum(c.countedQty, 2)} · book ${fmtNum(c.bookQty, 2)} · `,
        h('b', { style: { color: c.difference < 0 ? 'var(--bad)' : 'var(--good)' } }, `${c.difference > 0 ? '+' : ''}${fmtNum(c.difference, 2)} ${c.unit}`))),
    h('div.muted', [`${fmtDay(c.day)}`, c.countedBy ? `counted by ${c.countedBy}` : null,
      c.differenceValue ? `worth ${fmtMoney(Math.abs(c.differenceValue))}` : null].filter(Boolean).join(' · ')));
}

function storeBody(item) {
  const r = item.item;
  const lines = (r.lines ?? []).map((l) => `${l.name} ${fmtNum(l.asked, 2)}${l.unit ? ` ${l.unit}` : ''}`);
  return h('div.review-body',
    h('b', `${r.ref} · ${r.department}${r.neededText ? ` · needed ${String(r.neededText).toLowerCase()}` : ''}`),
    h('div', lines.slice(0, 4).join(', ') + (lines.length > 4 ? ` and ${lines.length - 4} more` : '')),
    h('div.muted', `Asked by ${r.requestedBy ?? 'someone'}`));
}

function sheetBody(item) {
  return h('div.review-body',
    h('b', `Morning sheet · ${fmtDay(item.day)}`),
    h('div.muted', `${item.by ?? 'Someone'} · ${fmtNum(item.guests, 0)} guests · ${fmtMoney(item.costPerGuest)} a guest`),
    item.alerts.length ? h('span.pill.warn', { style: { alignSelf: 'flex-start' } }, `${item.alerts.length} thing${item.alerts.length === 1 ? '' : 's'} noticed`) : null);
}

function bakeryBody(item) {
  return h('div.review-body',
    h('b', `Bakery · ${fmtDay(item.day)}`),
    h('div.muted', `${item.by ?? 'The bakery'} · ${item.lines.map((l) => `${fmtNum(l.qty, 2)} ${l.name}${l.destination === 'bistro' ? ' (bistro)' : ''}`).join(', ')}`));
}

function goneBody(item) {
  return h('div.review-body', h('div.muted', 'This item is no longer waiting: it was decided or removed elsewhere.'));
}

function thread(item) {
  return h('div.review-thread', item.review.notes.map((n) => h(`div.review-note${n.admin ? '.admin' : ''}`,
    h('small', `${n.author}${n.admin ? ' · administrator' : ''} · ${when(n.at)}`),
    h('div', n.body))));
}

// --------------------------------------------------------------- actions --

async function act(event, work, done) {
  const row = event.target.closest('.btn-row');
  const buttons = row ? [...row.querySelectorAll('button')] : [event.target];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    await work();
    if (done) toast(done, 'good');
    return true;
  } catch (err) {
    toast(err.message, 'bad');
    buttons.forEach((b) => { b.disabled = false; });
    return false;
  }
}

const APPROVE = {
  price: (i) => api.decidePrices({ ids: [Number(i.ref)], decision: 'approve' }),
  correction: (i) => api.reviewRevision(Number(i.ref), { approve: true }),
  count: (i) => api.reviewStockCounts({ ids: [Number(i.ref)], approve: true }),
  store: (i) => api.approveStoreRequest(Number(i.ref)),
};
const REJECT = {
  price: (i, note) => api.decidePrices({ ids: [Number(i.ref)], decision: 'reject', note }),
  correction: (i, note) => api.reviewRevision(Number(i.ref), { approve: false, note }),
  count: (i, note) => api.reviewStockCounts({ ids: [Number(i.ref)], approve: false, note }),
  store: (i, note) => api.declineStoreRequest(Number(i.ref), { note }),
};

function actions(item, { data, reload }) {
  const flaggedNow = item.review?.status === 'flagged';
  const isReport = item.kind === 'sheet' || item.kind === 'bakery';
  const buttons = [];

  if (!item.gone && APPROVE[item.kind]) {
    buttons.push(h('button.btn-primary', {
      onclick: async (e) => { if (await act(e, () => APPROVE[item.kind](item), 'Approved')) reload(); },
    }, 'Approve'));
    if (data.canReject) {
      buttons.push(h('button', {
        onclick: async (e) => {
          const note = window.prompt(item.kind === 'store' ? 'Why is it declined? (needed)' : 'Reject it? Note (optional):', '');
          if (note === null) return;
          if (item.kind === 'store' && !note.trim()) { toast('Say why', 'bad'); return; }
          if (await act(e, () => REJECT[item.kind](item, note.trim() || undefined), item.kind === 'store' ? 'Declined' : 'Rejected')) reload();
        },
      }, item.kind === 'store' ? 'Decline' : item.kind === 'price' ? 'Reject, keep old price' : 'Reject'));
    }
  }
  if (isReport && !flaggedNow) {
    buttons.push(h('button', { onclick: () => openReport(item, { data, reload }) }, 'Open'));
    buttons.push(h('button.btn-primary', {
      onclick: async (e) => { if (await act(e, () => api.reviewMark({ kind: item.kind, ref: item.ref }), 'Marked as reviewed')) reload(); },
    }, 'Looks right'));
  }
  if (isReport && flaggedNow) buttons.push(h('button', { onclick: () => openReport(item, { data, reload }) }, 'Open'));
  if (!flaggedNow && !item.gone && !data.isAdmin) {
    buttons.push(h('button', { onclick: () => flagDialog(item, reload) }, 'Flag for admin'));
  }
  if (flaggedNow) {
    buttons.push(h('button', { onclick: () => replyDialog(item, reload) }, 'Reply'));
    if (data.isAdmin && (isReport || item.gone)) {
      buttons.push(h('button.btn-primary', {
        onclick: async (e) => {
          const note = window.prompt('Mark as dealt with? Note for the reviewer (optional):', '');
          if (note === null) return;
          if (await act(e, () => api.reviewResolve({ kind: item.kind, ref: item.ref, note: note.trim() || undefined }), 'Dealt with')) reload();
        },
      }, 'Mark as dealt with'));
    }
  }
  return buttons.length ? h('div.btn-row.review-actions', buttons) : null;
}

function flagDialog(item, reload) {
  let reason = null;
  const chips = h('div.review-chips', (REASONS[item.kind] ?? []).map((r) => h('button.chip', {
    type: 'button',
    onclick: (e) => {
      reason = reason === r ? null : r;
      chips.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.textContent === reason));
      e.preventDefault();
    },
  }, r)));
  const note = h('textarea', { rows: 4, maxlength: 1000, placeholder: 'What should the administrator look at?' });
  modal('Flag for admin', [
    h('p.muted', { style: { marginTop: 0 } }, `${item.label}: ${item.title ?? fmtDay(item.day)}`),
    h('label.field', h('span', 'Why? Pick one, or write your own'), chips),
    h('label.field', h('span', 'Note for the administrator'), note),
    h('p.muted', { style: { fontSize: '.85rem' } },
      'It stays as it is and moves to Flagged. Administrators get your note on the bell, their phone and by email; you are told when they decide.'),
  ], async (event, dialog) => {
    if (!reason && !note.value.trim()) { toast('Pick a reason or write a note', 'bad'); return; }
    event.target.disabled = true;
    try {
      await api.reviewFlag({ kind: item.kind, ref: item.ref, reason: reason ?? undefined, note: note.value.trim() || undefined });
      dialog.close();
      toast('Sent to the administrators', 'good');
      reload();
    } catch (err) {
      toast(err.message, 'bad');
      event.target.disabled = false;
    }
  }, { saveLabel: 'Send to admin' });
}

function replyDialog(item, reload) {
  const note = h('textarea', { rows: 3, maxlength: 1000 });
  modal('Reply', [thread(item), h('label.field', h('span', 'Your reply'), note)], async (event, dialog) => {
    if (!note.value.trim()) { toast('Write the reply first', 'bad'); return; }
    event.target.disabled = true;
    try {
      await api.reviewReply({ kind: item.kind, ref: item.ref, note: note.value.trim() });
      dialog.close();
      toast('Reply sent', 'good');
      reload();
    } catch (err) {
      toast(err.message, 'bad');
      event.target.disabled = false;
    }
  }, { saveLabel: 'Send' });
}

// ---------------------------------------------------------- a report open --

function openReport(item, { data, reload }) {
  const flaggedNow = item.review?.status === 'flagged';
  const lines = item.kind === 'sheet'
    ? item.lines.map((l) => h('div.review-line', h('span', l.name), h('span', h('b', `${fmtNum(l.qty, 2)} ${l.unit}`), can('reports') ? h('span.muted', ` · ${fmtMoney(l.cost)}`) : null)))
    : item.lines.map((l) => h('div.review-line', h('span', `${l.name}${l.cycle ? ` · ${l.cycle}` : ''}`),
      h('b', `${fmtNum(l.qty, 2)} ${l.unit}${l.destination === 'bistro' ? ' to the bistro' : ''}`)));

  const dialog = sheet(item.kind === 'sheet' ? `Morning sheet · ${fmtDay(item.day)}` : `Bakery · ${fmtDay(item.day)}`,
    h('p.muted', { style: { marginTop: 0 } }, `Sent by ${item.by ?? 'someone'}${item.at ? ` · ${when(item.at)}` : ''}`),
    item.kind === 'sheet' ? h('div.review-tiles',
      tile(fmtNum(item.guests, 0), `guests (${fmtNum(item.outside, 0)} outside)`),
      tile(fmtMoney(item.cost, { withSymbol: false }), 'food cost'),
      tile(fmtMoney(item.costPerGuest, { withSymbol: false }), 'a guest')) : null,
    item.alerts?.length ? h('div.review-noticed', h('b', 'What the app noticed'),
      item.alerts.map((a) => h('div', h('b', a.title), a.detail ? ` ${a.detail}` : ''))) : null,
    item.note ? h('p', h('b', 'Note on the day: '), item.note) : null,
    h('div.review-body', h('b', item.kind === 'sheet' ? `Biggest costs (${item.lineCount} items recorded)` : 'What came out of the oven'), lines),
    flaggedNow ? thread(item) : null,
    flaggedNow ? null : h('div.btn-row', { style: { marginTop: '1rem' } },
      h('button.btn-primary', {
        onclick: async (e) => {
          if (await act(e, () => api.reviewMark({ kind: item.kind, ref: item.ref }), 'Marked as reviewed')) { dialog.close(); reload(); }
        },
      }, 'Looks right, mark as reviewed'),
      data.isAdmin ? null : h('button', { onclick: () => { dialog.close(); flagDialog(item, reload); } }, 'Flag for admin, with a note')),
    h('p.muted', { style: { fontSize: '.82rem' } }, 'Reviewing changes nothing on the report. It records that you looked.'));
}
