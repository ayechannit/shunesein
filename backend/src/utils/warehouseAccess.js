// Which warehouses the logged-in user may see / use (migration 040).
//
//   - role has access_all_warehouses -> every warehouse (scope = null)
//   - otherwise                      -> only rows in user_warehouses for them
//                                       (none assigned = no warehouses at all)
//
// Use it in two ways:
//   1. Writes: `await assertWarehouseAccess(req, warehouse_id, ...)` before
//      using any warehouse id that came from the request body. Throws
//      HttpError(403) so it works inside db.withTransaction() too.
//   2. Reads:  `const scope = await getWarehouseScope(req);` then
//      `warehouseCondition(scope, 'si.warehouse_id', params)` to get an SQL
//      condition (or '' when unrestricted) that limits a list to the user's
//      warehouses.
//
// Only checks warehouses the USER picks. Stock moves the system does on its
// own (e.g. vehicle stock during trip settlement, reversing an invoice's
// stock when it's deleted) are not re-checked here - the record itself
// was already checked when it was created/opened.
const db = require('../config/db');
const HttpError = require('./HttpError');
const { roleHasPermission } = require('../middleware/auth');
const { ACCESS_ALL_WAREHOUSES } = require('./permissions');

const NOT_ASSIGNED_MESSAGE = 'You are not assigned to this warehouse. Ask an admin to assign it to you under Users > Warehouses.';

// null = unrestricted, otherwise an array of warehouse ids (may be empty).
// Cached per request - several checks in one handler cost one lookup.
const getWarehouseScope = async (req) => {
  if (req.warehouseScope !== undefined) return req.warehouseScope;
  let scope = null;
  if (!req.user || !(await roleHasPermission(req.user.role_id, ACCESS_ALL_WAREHOUSES))) {
    const result = await db.query('SELECT warehouse_id FROM user_warehouses WHERE user_id = $1', [req.user?.id || null]);
    scope = result.rows.map((row) => Number(row.warehouse_id));
  }
  req.warehouseScope = scope;
  return scope;
};

const canUseWarehouse = (scope, warehouseId) =>
  scope === null || warehouseId === null || warehouseId === undefined || warehouseId === ''
    || scope.includes(Number(warehouseId));

// Every non-empty id given must be in the user's scope. Empty values are
// skipped - "is a warehouse required here" is the caller's own validation.
const assertWarehouseAccess = async (req, ...warehouseIds) => {
  const scope = await getWarehouseScope(req);
  if (scope === null) return;
  for (const id of warehouseIds.flat()) {
    if (!canUseWarehouse(scope, id)) throw new HttpError(403, NOT_ASSIGNED_MESSAGE);
  }
};

// SQL condition limiting `column` to the user's warehouses, pushing the id
// list onto `params`. Returns '' when unrestricted. With no warehouses
// assigned it matches nothing (ANY of an empty array is false).
const warehouseCondition = (scope, column, params) => {
  if (scope === null) return '';
  params.push(scope);
  return `${column} = ANY($${params.length}::int[])`;
};

// A restricted user who creates a warehouse (or a vehicle, which creates one)
// gets it assigned, so it doesn't vanish from their own lists right away.
// Users with access_all_warehouses already see it - no row needed.
const assignNewWarehouseToCreator = async (req, warehouseId, client = db) => {
  const scope = await getWarehouseScope(req);
  if (scope === null || !req.user?.id) return;
  await client.query(
    'INSERT INTO user_warehouses (user_id, warehouse_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [req.user.id, warehouseId]
  );
  scope.push(Number(warehouseId));
};

module.exports = {
  assignNewWarehouseToCreator,
  getWarehouseScope,
  canUseWarehouse,
  assertWarehouseAccess,
  warehouseCondition,
  NOT_ASSIGNED_MESSAGE,
};
