// What a person is allowed to reach.
//
// Permissions are checked on the server for every request. The menu hides what
// you cannot use, but hiding is a courtesy — the gate is the API.

export const PERMISSIONS = [
  { key: 'entry', label: 'Daily entry', detail: 'Record guest counts and ingredient usage' },
  { key: 'reports', label: 'Reports', detail: 'Day, week and month analysis, including costs' },
  { key: 'stock', label: 'Stock', detail: 'Stock levels, reorder list, physical counts' },
  { key: 'purchases', label: 'Purchases', detail: 'Record deliveries and see what was paid' },
  { key: 'approvals', label: 'Approvals', detail: 'Accept or reject changes to days already submitted' },
  { key: 'bakery', label: 'Bakery', detail: 'Report bread produced, which puts it into stock' },
  // The storeroom, split the way the work is: asking for things and confirming
  // they arrived is the kitchen's; handing them over is the storekeeper's. A
  // cook who could issue to themselves would make the record meaningless.
  { key: 'store_request', label: 'Ask the storeroom', detail: 'Ask the storeroom for items and confirm what arrived' },
  { key: 'store_issue', label: 'Storeroom', detail: 'Issue what departments ask for, and see the storeroom’s stock and costs' },
  // Approving sits between asking and issuing: a manager says yes before the
  // storeroom hands anything over (when Setup has approvals switched on).
  { key: 'store_approve', label: 'Approve storeroom requests', detail: 'Approve or decline what departments ask the storeroom for, before it is issued' },
  // Looks over what is waiting and what was reported, in one place. Approves,
  // or flags it to an administrator with a note; never rejects or edits.
  { key: 'review', label: 'Review and approve', detail: 'See everything waiting for a decision and every daily report in one place; approve, mark as reviewed, or flag to an administrator with a note' },
  { key: 'setup', label: 'Setup', detail: 'Ingredients, categories and property settings' },
  { key: 'users', label: 'Users & data', detail: 'Manage people, notifications, locks and erase data' },

  // Housekeeping. Separate again, and for the same reason: the housekeeper who
  // walks the dorms every morning should be handed the bed check and nothing
  // else — not the roster she is checking against, and certainly not the costs.
  { key: 'hk_check', label: 'Bed check', detail: 'Walk the dorms and record each bed' },
  { key: 'hk_reports', label: 'Housekeeping reports', detail: 'Name tags, surprise occupancy, room by room' },
  // Deliberately narrower than setup. The front desk knows who is booked into
  // which bed tonight; that is no reason to let them rename a dorm or delete
  // one, and a permission that bundles the two would force the choice.
  { key: 'hk_roster', label: 'The roster', detail: 'Set who is expected in each bed tonight' },
  { key: 'hk_setup', label: 'Housekeeping setup', detail: 'Dorm rooms and beds — and the roster with them' },
];

export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);

export const ROLES = [
  {
    key: 'cook',
    label: 'Cook',
    detail: 'Records the morning sheet and asks the storeroom for things. Sees no costs at all.',
    defaults: ['entry', 'store_request'],
  },
  {
    key: 'manager',
    label: 'Manager',
    detail: 'Records and reviews. Sees costs, stock and purchases, and approves changes and storeroom requests.',
    // Including the bakery form: a manager covering for the baker on a quiet
    // Sunday should not need their own access changed to record a bake.
    defaults: ['entry', 'reports', 'stock', 'purchases', 'approvals', 'bakery', 'store_request', 'store_approve'],
  },
  {
    key: 'reviewer',
    label: 'Reviewer',
    detail: 'Looks over everything waiting for approval and every daily report from the kitchen and bakery. Approves, or flags to an administrator with a note. Sees the reports, changes no figures.',
    defaults: ['review', 'reports'],
  },
  {
    key: 'storekeeper',
    label: 'Storekeeper',
    detail: 'Issues what the kitchen and other departments ask for. Sees the storeroom and nothing else.',
    defaults: ['store_issue'],
  },
  {
    key: 'baker',
    label: 'Baker',
    detail: 'Reports what came out of the oven. Sees no costs and no other screen.',
    defaults: ['bakery'],
  },
  {
    key: 'receptionist',
    label: 'Receptionist',
    detail: 'Records the morning and evening bed checks from the desk. Sees nothing else.',
    defaults: ['hk_check'],
  },
  {
    key: 'housekeeper',
    label: 'Housekeeper',
    detail: 'Walks the dorms and records the beds. Sees nothing else.',
    defaults: ['hk_check'],
  },
  {
    key: 'housekeeping_manager',
    label: 'Housekeeping manager',
    detail: 'Runs the bed check: the round, the reports, and the roster of who is expected where.',
    defaults: ['hk_check', 'hk_reports', 'hk_roster', 'hk_setup'],
  },
  {
    key: 'admin',
    label: 'Administrator',
    detail: 'Everything, including managing people and settings.',
    defaults: PERMISSION_KEYS,
  },
];

const ROLE_MAP = new Map(ROLES.map((r) => [r.key, r]));

/**
 * What a given site is allowed to hand out.
 *
 * Offering a hostel's administrator "Daily entry" would be offering them a
 * screen that does not exist there — and offering a hotel's administrator "Bed
 * check" is the same mistake pointing the other way. Each site's People form
 * gets its own sections and the roles built from them, and nothing else.
 *
 * Administrator is kept everywhere: it is the role that can manage people, and
 * a site with no way to appoint one is a site nobody can look after.
 */
const HOUSEKEEPING_KEYS = ['hk_check', 'hk_reports', 'hk_roster', 'hk_setup'];

const isHousekeeping = (key) => HOUSEKEEPING_KEYS.includes(key);

/** A role whose whole job is the bed check, and which belongs to that site. */
const isHousekeepingRole = (role) => role.defaults.length > 0
  && role.defaults.every(isHousekeeping);

export function permissionsFor(site) {
  return site === 'housekeeping'
    ? PERMISSIONS.filter((p) => isHousekeeping(p.key))
    : PERMISSIONS.filter((p) => !isHousekeeping(p.key));
}

export function rolesFor(site) {
  if (site !== 'housekeeping') {
    return ROLES
      .filter((r) => !isHousekeepingRole(r))
      // The administrator's defaults are every key, so the bed check has to come
      // back out of them here as well — otherwise appointing one on the hotel
      // site pre-ticks four boxes for a section that site does not have.
      .map((role) => ({ ...role, defaults: role.defaults.filter((d) => !isHousekeeping(d)) }));
  }
  return ROLES
    .filter((r) => r.key === 'admin' || r.defaults.some(isHousekeeping))
    .map((role) => ({
      ...role,
      // An administrator here administers this site, so their defaults are this
      // site's sections rather than every section in the codebase.
      defaults: role.key === 'admin'
        ? [...HOUSEKEEPING_KEYS, 'users']
        : role.defaults.filter(isHousekeeping),
    }));
}

export function isRole(value) {
  return ROLE_MAP.has(value);
}

export function defaultPermissions(role) {
  return [...(ROLE_MAP.get(role)?.defaults ?? ['entry'])];
}

/**
 * Resolve a user's effective permissions. A stored list overrides the role
 * defaults, which is how "what they see" is customised per person.
 *
 * Admins always keep `users`; otherwise the last administrator could edit
 * themselves out of the only screen that can undo it.
 */
export function effectivePermissions(user) {
  if (!user) return [];
  let list = defaultPermissions(user.role);

  if (user.permissions) {
    try {
      const parsed = typeof user.permissions === 'string'
        ? JSON.parse(user.permissions)
        : user.permissions;
      if (Array.isArray(parsed)) {
        list = parsed.filter((p) => PERMISSION_KEYS.includes(p));
      }
    } catch {
      // A malformed override falls back to the role defaults rather than
      // locking the person out of everything.
    }
  }

  if (user.role === 'admin' && !list.includes('users')) list.push('users');
  // Anybody who can build the dorms can say who is expected in them: the roster
  // sits on the same screen, and a setup holder who could not touch it would be
  // looking at a control that refused them.
  if (list.includes('hk_setup') && !list.includes('hk_roster')) list.push('hk_roster');
  return list;
}

export function can(user, permission) {
  if (!permission) return true;
  return effectivePermissions(user).includes(permission);
}

/**
 * Does a signed-in person's list satisfy what a route asks for?
 *
 * A route may name a list instead of a single permission, and a list means
 * "any one of these". The roster is the case that needed it: it is reachable
 * both by the person who maintains the dorms and by the front desk who only
 * fills it in, and collapsing those into one permission would mean handing the
 * front desk the power to delete a dorm.
 *
 * `null` — a route with nothing to check — lets anybody signed in through.
 */
export function allows(required, held = []) {
  if (!required) return true;
  const needed = Array.isArray(required) ? required : [required];
  if (!needed.length) return true;
  return needed.some((p) => held.includes(p));
}
