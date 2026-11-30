// Opening stock through the Products CSV: one "stock: <warehouse name>" column
// per warehouse. On import each filled cell SETS that product's stock in that
// warehouse to the number given (blank = leave as is). The change is recorded as
// one "Opening Stock" stock adjustment per warehouse, so it shows in Stock
// Adjustments and the Stock Ledger, and is posted to the GL against Owner's
// Equity (the opening-balance account) - not Other Income like a normal
// found-stock adjustment, which would show opening stock as profit.

const HttpError = require('./HttpError');
const recordStockTransaction = require('./stockLogger');
const logAction = require('./auditLogger');
const { postJournalEntry, ACCOUNT_CODES } = require('./journalPoster');

const STOCK_HEADER = /^stock\s*:\s*(.+)$/i;
const stockColumnName = (warehouse) => `stock: ${warehouse.name}`;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const loadWarehouses = async (queryable) => {
  const result = await queryable.query('SELECT id, name FROM warehouses ORDER BY id');
  return result.rows;
};

// headers -> [{ header, warehouse }]. A stock column naming a warehouse that
// doesn't exist is an error (a typo must not silently drop stock).
const resolveStockColumns = (headers, warehouses) => {
  const byName = new Map();
  const duplicates = new Set();
  warehouses.forEach((warehouse) => {
    const key = String(warehouse.name).trim();
    if (byName.has(key)) duplicates.add(key);
    byName.set(key, warehouse);
  });

  const columns = [];
  const unknown = [];
  headers.forEach((header) => {
    const match = STOCK_HEADER.exec(header);
    if (!match) return;
    const name = match[1].trim();
    if (duplicates.has(name)) {
      throw new HttpError(400, `Two warehouses are named "${name}". Rename one, then download the sample again.`);
    }
    const warehouse = byName.get(name);
    if (warehouse) columns.push({ header, warehouse });
    else unknown.push(header);
  });

  if (unknown.length > 0) {
    throw new HttpError(400, `Unknown warehouse column(s): ${unknown.join(', ')}. Column names must match the warehouse name exactly - download the Sample CSV for the current list.`);
  }
  return columns;
};

// Blank -> null (no change). Accepts "1,250" style thousands separators.
const parseQuantity = (cell, rowNumber, header) => {
  const raw = cell === undefined || cell === null ? '' : String(cell).trim();
  if (raw === '') return null;
  const value = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(value)) {
    throw new HttpError(400, `Row ${rowNumber}, "${header}": "${raw}" is not a number.`);
  }
  if (value < 0) {
    throw new HttpError(400, `Row ${rowNumber}, "${header}": stock cannot be negative.`);
  }
  return Math.round(value * 100) / 100;
};

const normalizeOpeningDate = (value) => {
  const date = value === undefined || value === null ? '' : String(value).trim();
  if (date === '') return null; // caller falls back to CURRENT_DATE in SQL
  if (!DATE_PATTERN.test(date)) {
    throw new HttpError(400, `Opening stock date "${date}" must be YYYY-MM-DD.`);
  }
  return date;
};

// entries: [{ productId, warehouseId, quantity }] - quantity is the target.
// Returns { adjustments, changedLines }.
const applyOpeningStock = async (client, { entries, date, userId }) => {
  const byWarehouse = new Map();
  entries.forEach((entry) => {
    if (!byWarehouse.has(entry.warehouseId)) byWarehouse.set(entry.warehouseId, new Map());
    // The same product twice in one file: the later row wins.
    byWarehouse.get(entry.warehouseId).set(entry.productId, entry.quantity);
  });

  let adjustments = 0;
  let changedLines = 0;
  const stamp = Date.now();

  for (const [warehouseId, targets] of byWarehouse) {
    const changes = [];
    for (const [productId, target] of targets) {
      const current = await client.query(
        'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
        [warehouseId, productId]
      );
      const diff = Math.round((target - Number(current.rows[0]?.quantity || 0)) * 100) / 100;
      if (diff !== 0) changes.push({ productId, target, diff });
    }
    if (changes.length === 0) continue;

    const adjustmentResult = await client.query(
      `INSERT INTO stock_adjustments (adjustment_number, warehouse_id, date, reason, created_by)
       VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5) RETURNING *`,
      [`OPEN-${stamp}-${warehouseId}`, warehouseId, date, 'Opening Stock (product import)', userId]
    );
    const adjustment = adjustmentResult.rows[0];

    let valueIn = 0;
    let valueOut = 0;
    for (const change of changes) {
      await client.query(
        'INSERT INTO stock_adjustment_items (adjustment_id, product_id, quantity, type) VALUES ($1, $2, $3, $4)',
        [adjustment.id, change.productId, change.diff, 'opening']
      );
      await client.query(
        `INSERT INTO stock_levels (warehouse_id, product_id, quantity) VALUES ($1, $2, $3::numeric)
         ON CONFLICT (warehouse_id, product_id) DO UPDATE SET quantity = $3::numeric`,
        [warehouseId, change.productId, change.target]
      );
      await recordStockTransaction(client, change.productId, warehouseId, change.diff, 'adjustment', adjustment.id);

      const cost = await client.query('SELECT cost_price FROM products WHERE id = $1', [change.productId]);
      const value = Math.abs(change.diff) * Number(cost.rows[0]?.cost_price || 0);
      if (change.diff > 0) valueIn += value; else valueOut += value;
    }

    const net = Math.round((valueIn - valueOut) * 100) / 100;
    if (net !== 0) {
      await postJournalEntry(client, {
        date: adjustment.date,
        referenceType: 'stock_adjustment',
        referenceId: adjustment.id,
        description: `Opening Stock ${adjustment.adjustment_number}`,
        createdBy: userId,
        lines: [
          { code: ACCOUNT_CODES.INVENTORY, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 },
          { code: ACCOUNT_CODES.OWNERS_EQUITY, debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0 },
        ],
      });
    }

    await logAction(userId, 'CREATE', 'stock_adjustments', adjustment.id, null, adjustment, client);
    adjustments += 1;
    changedLines += changes.length;
  }

  return { adjustments, changedLines };
};

// Current stock per product per warehouse: { [productId]: { [warehouseId]: qty } }
const loadStockMatrix = async (queryable) => {
  const result = await queryable.query('SELECT product_id, warehouse_id, quantity FROM stock_levels');
  const matrix = {};
  result.rows.forEach((row) => {
    if (!matrix[row.product_id]) matrix[row.product_id] = {};
    matrix[row.product_id][row.warehouse_id] = row.quantity;
  });
  return matrix;
};

module.exports = {
  STOCK_HEADER,
  stockColumnName,
  loadWarehouses,
  resolveStockColumns,
  parseQuantity,
  normalizeOpeningDate,
  applyOpeningStock,
  loadStockMatrix,
};
