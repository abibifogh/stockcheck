import { deltaBadge, fmtMoney, fmtNum, h, mount } from '../util.js';
import { sparkline } from '../charts.js';

export function statTile({ label, value, sub, delta, higherIsBetter = false, spark, accent }) {
  return h('div.stat',
    h('div.stat-label', label),
    h('div.stat-value', { style: accent ? { color: accent } : null }, value),
    (sub || delta != null) && h('div.stat-sub',
      delta != null ? deltaBadge(delta, { higherIsBetter }) : null,
      sub ? h('span', sub) : null,
    ),
    spark?.length ? sparkline(spark, { color: accent || 'var(--accent)' }) : null,
  );
}

const ALERT_ICON = { high: '⛔', warn: '⚠️', info: 'ℹ️' };

export function alertList(alerts, { empty = 'Nothing needs attention.' } = {}) {
  if (!alerts?.length) {
    return h('div.alert.info',
      h('span.alert-icon', '✓'),
      h('div', h('div.alert-title', 'All clear'), h('div.alert-detail', empty)),
    );
  }
  return h('div', alerts.map((a) => h(`div.alert.${a.level || 'info'}`,
    h('span.alert-icon', ALERT_ICON[a.level] || 'ℹ️'),
    h('div',
      h('div.alert-title', a.title),
      a.detail ? h('div.alert-detail', a.detail) : null,
    ),
  )));
}

export function card(title, { note, actions, wide } = {}, ...children) {
  return h('section.card', { style: wide ? { gridColumn: '1 / -1' } : null },
    (title || note || actions) && h('div.card-head',
      h('h2', title || ''),
      note ? h('span.card-note', note) : null,
      actions || null,
    ),
    ...children,
  );
}

/**
 * columns: [{ key, label, align, format, cls }]
 * Rows are plain objects; `format` receives (value, row).
 *
 * `groupBy` turns the flat list into banded sections — one heading row per
 * group, the rows under it in the order they arrived. It stays one table
 * rather than a table per group so the columns still line up down the page,
 * which is the whole point of reading a stock list. `groupSummary` gets the
 * rows of a group and returns whatever is worth putting on its heading, such
 * as what that group is worth.
 */
/**
 * A column heading that sorts the list under it.
 *
 * Passed as a column's `label`, so `table` needs to know nothing about
 * sorting — a heading is whatever you hand it, and this is a heading that
 * happens to be a button.
 *
 * `state` is read, not owned: the caller keeps { key, dir } and repaints, which
 * is what lets a screen sort one table without disturbing a half-typed form
 * beside it.
 */
export function sortHeader(label, key, state, onSort) {
  const active = state.key === key;
  return h('button.sort-head', {
    class: active ? 'sort-head on' : 'sort-head',
    title: `Sort by ${label}`,
    onclick: () => onSort(key),
  }, label, h('span.sort-arrow', active ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ''));
}

/**
 * Flip to a column, or reverse it if it is already the one being sorted.
 *
 * Text starts A→Z and numbers start with the largest, because "sort by price"
 * almost always means "what are the expensive ones".
 */
export function nextSort(state, key, { numeric = [] } = {}) {
  if (state.key === key) return { key, dir: state.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: numeric.includes(key) ? 'desc' : 'asc' };
}

/** Sort a copy, leaving whatever the caller was given alone. */
export function sorted(rows, { key, dir }, { value = (r, k) => r[k] } = {}) {
  const sign = dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => {
    const x = value(a, key);
    const y = value(b, key);
    const bothNumbers = typeof x === 'number' && typeof y === 'number';
    if (bothNumbers) return (x - y) * sign;
    return String(x ?? '').localeCompare(String(y ?? ''), undefined, { numeric: true }) * sign;
  });
}

export function table(columns, rows, {
  rowClass = null, empty = 'No data yet.', groupBy = null, groupSummary = null,
  sortable = false, sort: initialSort = null, onRowClick = null,
} = {}) {
  if (!rows?.length) return h('div.empty', h('p', empty));

  // Sorting lives inside the table rather than in each screen that draws one.
  // Wiring it by hand meant every table either had it or did not, depending on
  // whether anybody had got round to that one — and a column you can sort in
  // one list and not in the next reads as a bug wherever it is missing.
  let state = initialSort ?? { key: null, dir: 'asc' };
  const host = h('div.table-wrap');

  const numericKeys = columns
    .filter((c) => c.align === 'right' || c.numeric)
    .map((c) => c.key);

  const paint = () => {
    const ordered = state.key
      ? sorted(rows, state, { value: (r, k) => {
        const col = columns.find((c) => c.key === k);
        return col?.sortValue ? col.sortValue(r[k], r) : r[k];
      } })
      : rows;

    const rowEl = (row) => {
      const el = h('tr', { class: rowClass ? rowClass(row) : '' },
        columns.map((c) => {
          const value = row[c.key];
          const content = c.format ? c.format(value, row) : (value ?? '—');
          return h(`td${c.align === 'right' ? '.num' : ''}${c.cls ? `.${c.cls}` : ''}`, content);
        }));
      if (onRowClick) {
        const hint = onRowClick(row, el);
        if (hint !== false) {
          el.style.cursor = 'pointer';
          if (typeof hint === 'string') el.title = hint;
        }
      }
      return el;
    };

    // A column is sortable when it has a key and its label is plain text. A
    // label that is already an element is somebody's own heading — usually a
    // sort button of its own — and wrapping it would nest two.
    const heading = (c) => {
      if (!sortable || !c.key || (c.label && typeof c.label !== 'string')) return c.label;
      if (c.sortable === false) return c.label;
      return sortHeader(c.label, c.key, state, (key) => {
        state = nextSort(state, key, { numeric: numericKeys });
        paint();
      });
    };

    mount(host,
      h('table',
        h('thead', h('tr', columns.map((c) =>
          h(`th${c.align === 'right' ? '.num' : ''}${c.cls ? `.${c.cls}` : ''}`, heading(c))))),
        // Grouping bands the rows; sorting orders them inside each band, which
        // is the only combination that makes sense. Sorting across the bands
        // would take the rows out of the groups they were put in.
        h('tbody', groupBy ? groupedBody(ordered, groupBy, groupSummary, columns.length, rowEl)
          : ordered.map(rowEl)),
      ),
    );
  };

  paint();
  return host;
}

function groupedBody(rows, groupBy, groupSummary, span, rowEl) {
  const groups = new Map();
  for (const row of rows) {
    const label = groupBy(row) || UNGROUPED;
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }

  const out = [];
  for (const label of sortGroups([...groups.keys()])) {
    const group = groups.get(label);
    out.push(h('tr.row-group', h('td', { colspan: span },
      h('span.row-group-name', label),
      h('span.row-group-meta', `${group.length} ${group.length === 1 ? 'item' : 'items'}`),
      groupSummary ? h('span.row-group-meta', groupSummary(group)) : null,
    )));
    out.push(...group.map(rowEl));
  }
  return out;
}

const UNGROUPED = 'Uncategorised';

/** Alphabetical, but whatever has no category sits at the bottom where it belongs. */
function sortGroups(labels) {
  return labels.sort((a, b) => {
    if (a === UNGROUPED) return 1;
    if (b === UNGROUPED) return -1;
    return a.localeCompare(b);
  });
}

/**
 * The category chips above a stock list, and the switch that bands it.
 *
 * Returns null when there is nothing to choose between — a store with one
 * category does not need a filter, and an empty control is worse than none.
 *
 * The counts are on the chips deliberately: "Cleaning (14)" tells you whether
 * it is worth pressing before you press it.
 */
export function categoryBar({
  rows, key = 'categoryName', selected = null, grouped = false, onSelect, onGroup,
}) {
  const counts = new Map();
  for (const row of rows ?? []) {
    const name = row[key] || UNGROUPED;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size < 2) return null;

  const chip = (label, value, n) => h('button', {
    class: selected === value ? 'active' : '',
    onclick: () => onSelect(value),
  }, label, h('span.seg-count', n));

  return h('div.toolbar.filter-bar',
    h('div.seg.seg-wrap',
      chip('All', null, rows.length),
      ...sortGroups([...counts.keys()]).map((name) => chip(name, name, counts.get(name))),
    ),
    h('label.inline-check',
      h('input', { type: 'checkbox', checked: grouped, onchange: (e) => onGroup(e.target.checked) }),
      h('span', 'Group by category'),
    ),
  );
}

/** The rows a chip selection leaves behind. `null` means all of them. */
export function inCategory(rows, selected, key = 'categoryName') {
  if (!selected) return rows ?? [];
  return (rows ?? []).filter((row) => (row[key] || UNGROUPED) === selected);
}

/** A signed money figure that reads red when it costs you more. */
export function moneyDelta(value, { invert = false } = {}) {
  if (value == null) return h('span.muted', '—');
  const n = Number(value);
  const bad = invert ? n < 0 : n > 0;
  const cls = Math.abs(n) < 0.005 ? 'flat' : bad ? 'up' : 'down';
  return h(`span.delta.${cls}`, `${n > 0 ? '+' : ''}${fmtMoney(n, { withSymbol: false })}`);
}

export function pctCell(value) {
  if (value == null) return h('span.muted', '—');
  return deltaBadge(value);
}

export function unitCell(value, unit, places = 2) {
  if (value == null) return h('span.muted', '—');
  return h('span', fmtNum(value, places), h('span.muted', ` ${unit}`));
}

/** Date navigator shared by the day / week / month views. */
export function periodNav({ label, onPrev, onNext, onToday, nextDisabled, input }) {
  return h('div.toolbar',
    h('button.btn-sm', { onclick: onPrev }, '‹'),
    input || null,
    h('button.btn-sm', { onclick: onNext, disabled: nextDisabled }, '›'),
    onToday ? h('button.btn-sm', { onclick: onToday }, 'Latest') : null,
    label ? h('strong', { style: { marginLeft: '.4rem' } }, label) : null,
  );
}

export function exportButton(href, label = 'Export CSV') {
  return h('a.btn.btn-sm', { href, download: '' }, '⬇ ', label);
}

export function emptyState(title, detail) {
  return h('div.card.empty', h('h3', title), h('p', detail));
}

/**
 * A modal form: same frame, same buttons, same closing, everywhere.
 *
 * `dialog` is referenced by the buttons it contains, which reads circular and
 * is not — the closures run on a click, long after the assignment. `save` is
 * handed the click event and the dialog, so a form can close itself on success
 * and leave itself open with an error on failure.
 */
export function modal(title, fields, save, { saveLabel = 'Save', width = '460px' } = {}) {
  const dialog = h('dialog', {
    style: {
      border: '1px solid var(--border)', borderRadius: 'var(--radius)',
      background: 'var(--surface)', color: 'var(--text)',
      maxWidth: width, width: '92vw', padding: '1.2rem',
    },
  },
    h('div.card-head', h('h2', title),
      h('button.btn-sm.btn-ghost', { onclick: () => dialog.close() }, '✕')),
    ...fields,
    h('div.btn-row', { style: { justifyContent: 'flex-end', marginTop: '.8rem' } },
      h('button', { onclick: () => dialog.close() }, 'Cancel'),
      h('button.btn-primary', { onclick: (event) => save(event, dialog) }, saveLabel),
    ),
  );

  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
  return dialog;
}

/**
 * A page in sections, one shown at a time.
 *
 * A long settings page is a list of separate jobs; stacking them all makes
 * every one of them harder to find. The tabs name the jobs, and the page
 * shows the one you picked. The choice is kept for the visit, so saving
 * something (which redraws the page) leaves you where you were.
 *
 * tabs: [{ id, label, count?, render: () => Node | Promise<Node> }]
 */
export function pageTabs(key, tabs) {
  const storeKey = `bf.tab.${key}`;
  let stored = null;
  try { stored = sessionStorage.getItem(storeKey); } catch { /* private mode */ }
  let current = tabs.some((t) => t.id === stored) ? stored : tabs[0].id;

  const body = h('div.page-tab-body');
  const buttons = new Map();
  const bar = h('nav.page-tabs', { role: 'tablist', 'aria-label': 'Sections' },
    tabs.map((tab) => {
      const button = h('button', { type: 'button', role: 'tab', onclick: () => show(tab.id) },
        tab.label,
        tab.count != null ? h('span.seg-count', String(tab.count)) : null);
      buttons.set(tab.id, button);
      return button;
    }));

  async function show(id) {
    current = id;
    try { sessionStorage.setItem(storeKey, id); } catch { /* private mode */ }
    for (const [tabId, button] of buttons) {
      button.classList.toggle('active', tabId === id);
      button.setAttribute('aria-selected', tabId === id ? 'true' : 'false');
    }
    buttons.get(id)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    mount(body, h('div.card', h('div.skeleton', { style: { height: '120px' } })));
    try {
      const node = await tabs.find((t) => t.id === id).render();
      if (current === id) mount(body, node);
    } catch (err) {
      if (current === id) mount(body, h('div.card.empty', h('p.muted', err.message || String(err))));
    }
  }

  show(current);
  return h('div.paged', bar, body);
}

/** The longer explanation, folded away until somebody wants it. */
export function more(label, ...children) {
  return h('details.more', h('summary', label), h('div.more-body', ...children));
}

/** One short line under a field. */
export function hint(text) {
  return h('small.field-hint', text);
}

/** A dialog for anything that is not a single save: a frame and a close. */
export function sheet(title, ...children) {
  const dialog = h('dialog.sheet',
    h('div.card-head', h('h2', title),
      h('button.btn-sm.btn-ghost', { 'aria-label': 'Close', onclick: () => dialog.close() }, '✕')),
    ...children,
  );
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
  return dialog;
}

/**
 * Tick boxes on a table's rows, and a bar of actions for what is ticked.
 *
 *   const pick = bulkSelect({ key: (row) => row.id, actions: [{ label, danger, run }] });
 *   table([pick.column(rows), …], rows);  and put pick.bar on the page.
 *
 * The header box ticks every row the table is showing (after any filter), and
 * the bar floats at the bottom of the screen while anything is ticked. An
 * action's `run(rows)` gets the ticked rows; when it resolves, the ticks are
 * cleared. The ticks live here, not in the table, so sorting the table keeps
 * them.
 */
export function bulkSelect({ key, actions, noun = ['item', 'items'] }) {
  const picked = new Map();
  let shown = [];
  const boxes = new Map();
  const head = h('input', { type: 'checkbox', 'aria-label': 'Select every row shown' });
  const count = h('span.bulk-count');
  const bar = h('div.bulk-bar.hidden', { role: 'region', 'aria-label': 'Selected items' });

  const sync = () => {
    for (const [k, box] of boxes) box.checked = picked.has(k);
    const all = shown.length > 0 && shown.every((r) => picked.has(key(r)));
    head.checked = all;
    head.indeterminate = !all && shown.some((r) => picked.has(key(r)));
    count.textContent = `${picked.size} ${picked.size === 1 ? noun[0] : noun[1]} selected`;
    bar.classList.toggle('hidden', picked.size === 0);
  };

  head.addEventListener('change', () => {
    for (const r of shown) {
      if (head.checked) picked.set(key(r), r);
      else picked.delete(key(r));
    }
    sync();
  });

  mount(bar,
    count,
    h('div.bulk-actions',
      actions.map((a) => h(`button.btn-sm${a.danger ? '.btn-danger' : a.primary ? '.btn-primary' : ''}`, {
        onclick: async (event) => {
          const rows = [...picked.values()];
          if (!rows.length) return;
          event.target.disabled = true;
          try {
            const done = await a.run(rows);
            if (done !== false) { picked.clear(); sync(); }
          } finally {
            event.target.disabled = false;
          }
        },
      }, a.label)),
      h('button.btn-sm.btn-ghost', { onclick: () => { picked.clear(); sync(); } }, 'Clear')));

  return {
    bar,
    /** The tick column, for the rows the table is about to show. */
    column(rows) {
      shown = rows;
      boxes.clear();
      // Keep only ticks that are still on screen, so a filter cannot leave
      // something ticked that nobody can see.
      const visible = new Set(rows.map(key));
      for (const k of [...picked.keys()]) if (!visible.has(k)) picked.delete(k);
      sync();
      return {
        key: '__pick',
        label: head,
        cls: 'pick-cell',
        sortValue: (_, r) => (picked.has(key(r)) ? 0 : 1),
        format: (_, r) => {
          const box = h('input', {
            type: 'checkbox',
            checked: picked.has(key(r)),
            'aria-label': `Select ${r.name ?? 'row'}`,
            onchange: (e) => {
              if (e.target.checked) picked.set(key(r), r);
              else picked.delete(key(r));
              sync();
            },
          });
          boxes.set(key(r), box);
          return box;
        },
      };
    },
  };
}
