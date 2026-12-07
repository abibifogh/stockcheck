import { api, flushQueue, readQueue, setUnauthorizedHandler } from './api.js';
import { h, mount, setCurrency, toast, todayISO } from './util.js';
import { renderLogin } from './views/login.js';
import { renderEntry } from './views/entry.js';
import { renderOverview } from './views/overview.js';
import { renderDaily } from './views/daily.js';
import { renderWeekly } from './views/weekly.js';
import { renderMonthly } from './views/monthly.js';
import { renderStock } from './views/stock.js';
import { renderPurchases } from './views/purchases.js';
import { renderSetup } from './views/setup.js';
import { renderAdmin } from './views/admin.js';
import { renderApprovals } from './views/approvals.js';
import { renderReview } from './views/review.js';
import { openAccountDialog } from './views/account.js';
import { renderGuide } from './views/guide.js';
import { renderCompare } from './views/compare.js';
import { renderBakeryLink, renderProduction } from './views/bakery.js';
import { renderHkCheck } from './views/hk-check.js';
import { renderHkOverview, renderHkReport } from './views/hk-reports.js';
import { renderHkRoom } from './views/hk-room.js';
import { renderHkSetup } from './views/hk-setup.js';
import { renderHkRoster } from './views/hk-roster.js';
import { renderAsk } from './views/store-ask.js';
import { renderStore } from './views/store.js';
import { renderStoreReport } from './views/store-report.js';
import { BRAND } from './brand.js';
import { noticeBell } from './views/notices.js';
import { install, installBanner, installState, registerWorker } from './install.js';
import { alertsBanner, keepAlertsOn } from './push.js';

export const state = {
  role: null,
  name: null,
  email: null,
  isRecovery: false,
  permissions: [],
  settings: {},
  catalog: null, // { categories, ingredients, suppliers, units }
};

const ROUTES = [
  { path: 'entry', label: 'Daily entry', permission: 'entry', render: renderEntry, group: 'Breakfast', site: 'full' },
  { path: 'production', label: 'Bakery', permission: 'bakery', render: renderProduction, group: 'Breakfast', site: 'full' },
  { path: 'overview', label: 'Overview', permission: 'reports', render: renderOverview, group: 'Breakfast', site: 'full' },
  { path: 'daily', label: 'Day', permission: 'reports', render: renderDaily, group: 'Breakfast', site: 'full' },
  { path: 'weekly', label: 'Week', permission: 'reports', render: renderWeekly, group: 'Breakfast', site: 'full' },
  { path: 'monthly', label: 'Month', permission: 'reports', render: renderMonthly, group: 'Breakfast', site: 'full' },
  { path: 'compare', label: 'Compare', permission: 'reports', render: renderCompare, group: 'Breakfast', site: 'full' },
  { path: 'review', label: 'Review', permission: ['review', 'users'], render: renderReview, group: 'Breakfast', site: 'full' },
  { path: 'approvals', label: 'Approvals', permission: ['approvals', 'store_approve', 'users'], render: renderApprovals, group: 'Breakfast', site: 'full' },
  { path: 'stock', label: 'Stock', permission: 'stock', render: renderStock, group: 'Breakfast', site: 'full' },
  { path: 'purchases', label: 'Purchases', permission: 'purchases', render: renderPurchases, group: 'Breakfast', site: 'full' },
  { path: 'setup', label: 'Setup', permission: 'setup', render: renderSetup, group: 'Breakfast', site: 'full' },

  // ---------------------------------------------------------------- storeroom --
  // Asking first: it is the screen opened most, by the most people.
  { path: 'ask', label: 'Ask the storeroom', permission: 'store_request', render: renderAsk, group: 'Storeroom', site: 'full' },
  { path: 'store', label: 'Storeroom', permission: 'store_issue', render: renderStore, group: 'Storeroom', site: 'full' },
  { path: 'store-report', label: 'Storeroom report', permission: ['store_issue', 'reports'], render: renderStoreReport, group: 'Storeroom', site: 'full' },

  { path: 'admin', label: 'Users & data', permission: 'users', render: renderAdmin },

  // ----------------------------------------------------------- housekeeping --
  // The bed check comes first in its section because it is the only screen a
  // housekeeper opens, and it is opened every single morning.
  { path: 'hk-check', label: 'Bed check', permission: 'hk_check', render: renderHkCheck, group: 'Housekeeping', site: 'housekeeping' },
  // The roster on its own page, for the desk that sets who is expected where
  // without being handed the screen that renames and deletes dorms.
  { path: 'hk-roster', label: 'Roster', permission: 'hk_roster', render: renderHkRoster, group: 'Housekeeping', site: 'housekeeping' },
  { path: 'hk-overview', label: 'Dorms', permission: 'hk_reports', render: renderHkOverview, group: 'Housekeeping', site: 'housekeeping' },
  { path: 'hk-report', label: 'Report', permission: 'hk_reports', render: renderHkReport, group: 'Housekeeping', site: 'housekeeping' },
  { path: 'hk-setup', label: 'Setup', permission: 'hk_setup', render: renderHkSetup, group: 'Housekeeping', site: 'housekeeping' },
  { path: 'hk-room', label: 'Dorm room', permission: 'hk_reports', render: renderHkRoom, hidden: true, site: 'housekeeping' },

  // Open to everyone: the person most likely to need it is the one with the
  // fewest permissions.
  { path: 'guide', label: 'Help', permission: null, render: renderGuide },
];

const root = document.getElementById('app');

/** A list means any one of them, exactly as the server reads a route. */
export function can(permission) {
  if (!permission) return true;
  if (Array.isArray(permission)) return permission.some((p) => state.permissions.includes(p));
  return state.permissions.includes(permission);
}

/**
 * Reachable at all on this site.
 *
 * A route marked `site: 'full'` belongs to the breakfast unit, and the
 * housekeeping deployment does not have them — not hidden behind a permission,
 * absent. The Worker refuses their API on that site too, so this
 * is the menu agreeing with the server rather than a second opinion.
 */
function onThisSite(route) {
  return !route.site || route.site === BRAND.app || (route.site === 'full' && BRAND.app !== 'housekeeping');
}

function allowed(route) {
  return onThisSite(route) && can(route.permission);
}

function currentRoute() {
  const hash = location.hash.replace(/^#\/?/, '').split('?')[0];
  return ROUTES.find((r) => r.path === hash && allowed(r));
}

/**
 * Land people on the most useful screen they are actually allowed to open.
 *
 * The fallback matters as much as the list. Naming a specific route here once
 * sent anybody whose permissions were not on the list — a baker, say — to a
 * screen they could not open, which loops straight back to this function and
 * leaves them staring at the sign-in page they just cleared. So the last
 * resort is the first route they can actually open, and Help is open to
 * everyone, so there is always one.
 */
function defaultRoute() {
  // Reports before the entry screens, so somebody who runs a section lands on
  // its dashboard and somebody who only fills it in lands on the form. On the
  // housekeeping address the bed check comes first whoever you are — an
  // administrator who typed housekeeping.niceoperation.com did not mean to
  // arrive at the breakfast overview.
  const preferred = BRAND.app === 'housekeeping'
    ? ['hk-overview', 'hk-check', 'hk-roster', 'hk-setup', 'overview', 'entry',
      'stock', 'purchases', 'setup', 'admin', 'guide']
    : [...(can('review') && !can('users') ? ['review'] : []), 'overview', 'entry', 'production', 'store', 'ask',
      'stock', 'purchases', 'setup', 'admin', 'guide'];

  // The fallback matters as much as the list. Naming a specific route here
  // once sent anybody whose permissions were not on it — a baker, say — to a
  // screen they could not open, which loops straight back here and leaves them
  // staring at the sign-in page they just cleared. So the last resort is the
  // first route they can actually open, and Help is open to everyone.
  const wanted = preferred.find((path) => allowed(ROUTES.find((r) => r.path === path)));
  return wanted ?? ROUTES.find((r) => allowed(r) && !r.hidden)?.path ?? 'guide';
}

/** Query params live after the route: #/daily?day=2026-08-08 */
export function routeParams() {
  const query = location.hash.split('?')[1] || '';
  return Object.fromEntries(new URLSearchParams(query));
}

export function navigate(path, params = {}) {
  const query = new URLSearchParams(params).toString();
  location.hash = `#/${path}${query ? `?${query}` : ''}`;
}

/** Update the URL without re-rendering — used by in-view date pickers. */
export function replaceParams(path, params) {
  const query = new URLSearchParams(params).toString();
  history.replaceState(null, '', `#/${path}${query ? `?${query}` : ''}`);
}

export async function ensureCatalog(force = false) {
  if (!state.catalog || force) {
    const data = await api.bootstrap();
    setCurrency(data.settings.currency);
    state.catalog = data;
    state.settings = data.settings;
    state.permissions = data.permissions ?? state.permissions;
    state.role = data.user?.role ?? state.role;
    state.name = data.user?.name ?? state.name;
  }
  return state.catalog;
}

/**
 * The side navigation.
 *
 * A single row of tabs stopped working the moment there were two stores: an
 * administrator had nineteen of them, wrapping onto three lines and burying
 * "Users & data" at the end. Down the side there is room for the sections to be
 * named, so two sections that both have a "Setup" can never be
 * mistaken for each other.
 *
 * Sections collapse, and the one you are in is always open — closing the
 * section you are reading would hide the page you are on.
 */
const collapsed = new Set(JSON.parse(localStorage.getItem('bf.navClosed') || '[]'));

function saveCollapsed() {
  localStorage.setItem('bf.navClosed', JSON.stringify([...collapsed]));
}

function sidebar() {
  const visible = ROUTES.filter((r) => allowed(r) && !r.hidden);
  const here = currentRoute()?.path;

  const link = (route) => h('a.side-link', {
    href: `#/${route.path}`,
    class: here === route.path ? 'side-link active' : 'side-link',
    onclick: () => closeDrawer(),
  }, route.label);

  // Preserve the order routes are declared in rather than sorting: it runs
  // from "what you do every morning" to "what you set up once".
  const groups = [];
  for (const route of visible) {
    const name = route.group ?? null;
    let group = groups.find((g) => g.name === name);
    if (!group) { group = { name, routes: [] }; groups.push(group); }
    group.routes.push(route);
  }
  // Whatever order the routes happen to be declared in, the odds and ends —
  // Users & data, Help — sit at the foot rather than between two sections.
  groups.sort((a, b) => (a.name ? 0 : 1) - (b.name ? 0 : 1));

  return h('nav.sidebar', groups.map((group) => {
    if (!group.name) return h('div.side-group', group.routes.map(link));

    const holdsCurrent = group.routes.some((r) => r.path === here);
    // A section with only one thing in it is a link, not a section.
    if (group.routes.length === 1) return h('div.side-group', group.routes.map(link));

    const isOpen = holdsCurrent || !collapsed.has(group.name);
    const body = h('div.side-items', group.routes.map(link));

    const header = h('button.side-head', {
      class: isOpen ? 'side-head open' : 'side-head',
      onclick: (event) => {
        // Always toggles, even for the section holding the current page: a
        // header that visibly does nothing when clicked reads as broken. The
        // page itself is still on screen either way.
        const open = collapsed.has(group.name);
        if (open) collapsed.delete(group.name);
        else collapsed.add(group.name);
        saveCollapsed();
        body.style.display = open ? '' : 'none';
        event.currentTarget.classList.toggle('open', open);
      },
    }, h('span', group.name), h('span.side-caret', '▾'));

    if (!isOpen) body.style.display = 'none';
    return h('div.side-group', header, body);
  }),
  // Always findable here, under More on a phone, even after the banner was
  // put away.
  ['prompt', 'ios'].includes(installState())
    ? h('button.side-link.side-install', { type: 'button', onclick: () => { closeDrawer(); install(); } }, 'Install the app')
    : null);
}

function closeDrawer() {
  document.querySelector('.shell')?.classList.remove('nav-open');
}

/**
 * The few icons the frame uses. Stroke drawings in currentColor, so they take
 * the colour of whatever they sit in, in either theme. `h()` makes HTML
 * elements, not SVG ones, so they go in as markup.
 */
const svg = (paths, size = 20) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" `
  + 'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + `${paths}</svg>`;
const ICONS = {
  sunrise: svg('<path d="M4 16a8 8 0 0 1 16 0"/><path d="M2 19h20"/><path d="M12 4v2M5.6 6.6l1.4 1.4M18.4 6.6 17 8"/>', 21),
  bed: svg('<path d="M3 18V7M3 13h18v5M21 13a3 3 0 0 0-3-3h-7v3"/><circle cx="7" cy="11" r="1.6"/>', 21),
  today: svg('<path d="M4 16a8 8 0 0 1 16 0"/><path d="M2 19h20"/>'),
  overview: svg('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
  store: svg('<path d="M3 9h18v11H3z"/><path d="M3 9 6 4h12l3 5"/><path d="M10 13h4"/>'),
  stock: svg('<path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 13 9 5 9-5"/>'),
  cart: svg('<path d="M3 4h2l2.4 11h11.2L21 7H6.2"/><circle cx="9" cy="19.5" r="1.3"/><circle cx="17" cy="19.5" r="1.3"/>'),
  bakery: svg('<path d="M4 13a8 5 0 0 1 16 0v5H4z"/><path d="M9 10v3M12 9v4M15 10v3"/>'),
  bedcheck: svg('<path d="M3 18V7M3 13h18v5"/><path d="m14 7 2 2 4-4"/>'),
  review: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  more: svg('<path d="M5 12h.01M12 12h.01M19 12h.01"/>'),
  theme: svg('<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16z" fill="currentColor"/>', 18),
  signout: svg('<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3"/><path d="M10 16l-4-4 4-4M6 12h10"/>', 18),
};

/**
 * The phone's bottom bar: the three places this person actually goes, in the
 * order they go there, and More for everything else.
 *
 * Chosen from what they can open, so a cook gets Today and the storeroom and a
 * storekeeper gets the storeroom first — nobody is offered a tab that refuses
 * them.
 */
const TABS = [
  // The reviewer's home. Administrators reach it from the menu instead, so
  // their bar stays as it was.
  { path: 'review', label: 'Review', icon: 'review', only: () => can('review') && !can('users') },
  { path: 'entry', label: 'Today', icon: 'today' },
  { path: 'hk-check', label: 'Bed check', icon: 'bedcheck' },
  { path: 'store', label: 'Storeroom', icon: 'store' },
  { path: 'ask', label: 'Storeroom', icon: 'store' },
  { path: 'overview', label: 'Overview', icon: 'overview' },
  { path: 'hk-overview', label: 'Dorms', icon: 'overview' },
  { path: 'production', label: 'Bakery', icon: 'bakery' },
  { path: 'stock', label: 'Stock', icon: 'stock' },
  { path: 'hk-roster', label: 'Roster', icon: 'today' },
  { path: 'purchases', label: 'Purchases', icon: 'cart' },
];

function bottomTabs() {
  const here = currentRoute()?.path;
  const picked = [];
  for (const tab of TABS) {
    if (picked.length === 3) break;
    const route = ROUTES.find((r) => r.path === tab.path);
    if (!route || !allowed(route)) continue;
    if (tab.only && !tab.only()) continue;
    // One storeroom tab: the storekeeper's, if they have it.
    if (tab.icon === 'store' && picked.some((t) => t.icon === 'store')) continue;
    picked.push(tab);
  }
  if (!picked.length) return null;
  const items = picked.map((tab) => h('a', {
    href: `#/${tab.path}`,
    class: here === tab.path ? 'active' : '',
    'aria-current': here === tab.path ? 'page' : null,
  }, h('span', { html: ICONS[tab.icon] }), tab.label));
  const more = h('button', {
    type: 'button',
    'aria-label': 'Everything else',
    onclick: () => document.querySelector('.shell')?.classList.toggle('nav-open'),
  }, h('span', { html: ICONS.more }), 'More');
  const bar = h('nav.bottombar', { 'aria-label': 'Main' }, items, more);
  bar.style.setProperty('--tabs', String(items.length + 1));
  return bar;
}

/**
 * Who is offered alerts on their device: the people something is addressed
 * to. Managers hear about submitted days, the storeroom about new requests,
 * and whoever asked about their request being issued.
 */
const canReceiveAlerts = () => can(['reports', 'store_issue', 'store_request']);
let alertsKeptFor = null;

const initials = (name) => String(name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();

function shell(content) {
  const menuButton = h('button.btn-ghost.btn-sm.nav-toggle', {
    title: 'Menu',
    'aria-label': 'Menu',
    onclick: () => document.querySelector('.shell')?.classList.toggle('nav-open'),
  }, '☰');
  const tabs = bottomTabs();

  const shellEl = h(`div.shell${tabs ? '.has-bottombar' : ''}`,
    h('header.topbar',
      menuButton,
      h('div.brand',
        h('span.brand-mark', { html: BRAND.app === 'housekeeping' ? ICONS.bed : ICONS.sunrise, style: { color: 'var(--on-accent)' } }),
        h('div',
          state.settings.property_name || BRAND.name,
          h('span.brand-sub', state.name ? `${state.name} · ${roleLabel(state.role)}` : roleLabel(state.role)),
        ),
      ),
      h('div.topbar-spacer'),
      noticeBell(),
      h('button.btn-ghost.btn-sm.icon-btn', {
        title: 'Switch light / dark',
        'aria-label': 'Switch light or dark',
        onclick: toggleTheme,
        html: ICONS.theme,
      }),
      h('button.btn-ghost.btn-sm.avatar-btn', {
        title: state.role === 'admin' ? 'My account — change my password' : 'My account — change my PIN',
        'aria-label': 'My account',
        onclick: () => openAccountDialog({
          role: state.role,
          name: state.name || 'you',
          email: state.email,
          isRecovery: state.isRecovery,
          canAlert: canReceiveAlerts(),
        }),
      }, initials(state.name)),
      h('button.btn-ghost.btn-sm.icon-btn', {
        title: 'Sign out',
        'aria-label': 'Sign out',
        html: ICONS.signout,
        onclick: async () => {
          await api.logout().catch(() => {});
          resetSession();
          render();
        },
      }),
    ),
    h('div.body-row',
      sidebar(),
      // Tapping the page behind an open drawer closes it, which is what every
      // phone user already expects to happen.
      h('div.nav-scrim', { onclick: closeDrawer }),
      h('main.main', installBanner(), canReceiveAlerts() ? alertsBanner() : null, content),
    ),
    tabs,
  );

  return shellEl;
}

/**
 * Publish the header's real height as --topbar-h.
 *
 * Anything sticky below the header — the sidebar, the guest counts on the entry
 * sheet, the guide's contents list — measures from this rather than a guessed
 * constant, so a header that changes height cannot hide them.
 */
let topbarWatcher = null;
function trackTopbarHeight() {
  const bar = document.querySelector('.topbar');
  if (!bar || typeof ResizeObserver !== 'function') return;
  topbarWatcher?.disconnect();
  topbarWatcher = new ResizeObserver(() => {
    document.documentElement.style.setProperty('--topbar-h', `${Math.round(bar.getBoundingClientRect().height)}px`);
  });
  topbarWatcher.observe(bar);
}

function toggleTheme() {
  const explicit = document.documentElement.getAttribute('data-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const next = explicit ? (explicit === 'dark' ? 'light' : 'dark') : (prefersDark ? 'light' : 'dark');
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('bf.theme', next);
}

/**
 * The bakery link: a page that exists outside the rest of the app.
 *
 * It has to be answered before the sign-in gate, because the entire point is
 * that the bakery has no account. Its token comes from the URL and goes no
 * further than the two endpoints that accept it.
 */
function bakeryToken() {
  if (location.pathname.replace(/\/+$/, '') === '/bake') {
    return new URLSearchParams(location.search).get('t') ?? '';
  }
  // The hash form works too, so a link still opens on a host that cannot serve
  // a clean path.
  if (location.hash.startsWith('#/bake')) {
    return new URLSearchParams(location.hash.split('?')[1] || '').get('t') ?? '';
  }
  return null;
}

export async function render() {
  root.classList.remove('app-loading');

  const token = bakeryToken();
  if (token !== null) {
    mount(root, h('div.card', h('div.skeleton', { style: { height: '120px' } })));
    mount(root, await renderBakeryLink(token));
    return;
  }

  if (!state.role) {
    mount(root, renderLogin(async ({ role, name, email, permissions, isRecovery }) => {
      state.role = role;
      state.name = name;
      state.email = email ?? null;
      state.isRecovery = Boolean(isRecovery);
      state.permissions = permissions ?? [];
      state.catalog = null;
      if (!location.hash || !currentRoute()) navigate(defaultRoute());
      openOnToday();
      await render();
      syncPending();
    }));
    return;
  }

  const route = currentRoute();
  if (!route) {
    navigate(defaultRoute());
    return;
  }

  const container = h('div');
  mount(root, shell(container));
  trackTopbarHeight();
  // Once per sign-in: a device already allowed to alert is kept subscribed,
  // and pointed at whoever is using it now.
  if (canReceiveAlerts() && alertsKeptFor !== state.name) {
    alertsKeptFor = state.name;
    keepAlertsOn();
  }
  mount(container, h('div.card', h('div.skeleton', { style: { height: '120px' } })));

  try {
    await ensureCatalog();
    const view = await route.render(routeParams());
    mount(container, view);
  } catch (err) {
    if (err.status === 401) return; // the unauthorized handler already reset us
    mount(container, h('div.card.empty',
      h('h3', 'Could not load this view'),
      h('p.muted', err.message || String(err)),
      h('button.btn-primary', { onclick: () => render() }, 'Try again'),
    ));
  }
}

async function syncPending() {
  if (!Object.keys(readQueue()).length) return;
  try {
    const synced = await flushQueue();
    if (synced) toast(`Synced ${synced} saved ${synced === 1 ? 'day' : 'days'} from this device`, 'good');
  } catch { /* still offline; the queue keeps waiting */ }
}

function resetSession() {
  state.role = null;
  state.name = null;
  state.email = null;
  state.isRecovery = false;
  state.permissions = [];
  state.catalog = null;
}

const ROLE_LABELS = {
  cook: 'Kitchen',
  manager: 'Manager',
  baker: 'Bakery',
  receptionist: 'Reception',
  housekeeper: 'Housekeeping',
  housekeeping_manager: 'Housekeeping manager',
  admin: 'Administrator',
};
function roleLabel(role) {
  return ROLE_LABELS[role] || 'Signed in';
}

setUnauthorizedHandler(() => {
  resetSession();
  render();
});

window.addEventListener('hashchange', render);

/**
 * The morning sheet always opens on today.
 *
 * An earlier day is something somebody chooses, there and then. The address
 * remembers it, though, and a phone reopening the app (or a link kept from
 * last week) would otherwise land a cook on Tuesday's sheet on Saturday. So on
 * every load, and on coming back to the app after a while away, an address
 * pointing at another day is put back to today's summary. Today's own sheet
 * is left open: that is somebody part-way through this morning.
 */
function openOnToday() {
  if (currentRoute()?.path !== 'entry') return false;
  const { day } = routeParams();
  if (!day || day === todayISO()) return false;
  history.replaceState(null, '', '#/entry');
  return true;
}

let hiddenAt = null;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = null;
  if (!state.role || away < 20 * 60000 || currentRoute()?.path !== 'entry') return;
  // Back after twenty minutes or more: another day goes back to today, and
  // today's summary is redrawn, in case today has become tomorrow meanwhile.
  if (openOnToday() || !routeParams().sheet) render();
});
window.addEventListener('online', syncPending);

(async function boot() {
  registerWorker();
  const savedTheme = localStorage.getItem('bf.theme');
  if (savedTheme) document.documentElement.setAttribute('data-theme', savedTheme);

  // The bakery link answers itself. Asking the server who is signed in first
  // would be a wasted round trip on a page that deliberately has nobody.
  if (bakeryToken() !== null) {
    await render();
    return;
  }

  try {
    const me = await api.me();
    if (me.authenticated) {
      state.role = me.role;
      state.name = me.name;
      state.email = me.email ?? null;
      state.isRecovery = Boolean(me.isRecovery);
      state.permissions = me.permissions || [];
      state.settings = me.settings || {};
      setCurrency(me.settings?.currency);
    }
  } catch { /* fall through to the login screen */ }

  if (state.role && !currentRoute()) navigate(defaultRoute());
  openOnToday();
  await render();
  syncPending();
})();
