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
const { postJournalEntry, reverseJournalEntries, ACCOUNT_CODES } = require('./journalPoster');
const { canUseWarehouse } = require('./warehouseAccess');

const STOCK_HEADER = /^stock\s*:\s*(.+)$/i;
const stockColumnName = (warehouse) => `stock: ${warehouse.name}`;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// scope (from getWarehouseScope, migration 040): null = every warehouse,
// otherwise only those ids - so a restricted user's export / sample only
// has stock columns for the warehouses assigned to them.
const loadWarehouses = async (queryable, scope = null) => {
  const result = await queryable.query('SELECT id, name FROM warehouses ORDER BY id');
  return scope === null ? result.rows : result.rows.filter((warehouse) => canUseWarehouse(scope, warehouse.id));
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

// Import by a user limited to some warehouses (migration 040): a filled stock
// cell for any other warehouse is rejected, naming it. Columns are still
// resolved against ALL warehouses so such a column isn't misreported as an
// unknown warehouse; blank cells in it are harmless (blank = no change).
const assertStockColumnsAllowed = (rows, stockColumns, scope) => {
  if (scope === null) return;
  stockColumns.forEach(({ header, warehouse }) => {
    if (canUseWarehouse(scope, warehouse.id)) return;
    const filled = rows.findIndex((row) => String(row[header] ?? '').trim() !== '');
    if (filled !== -1) {
      throw new HttpError(403, `Row ${filled + 2}, "${header}": you are not assigned to warehouse "${warehouse.name}", so you can't set its stock. Clear that column or ask an admin to assign the warehouse to you.`);
    }
  });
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

// Tables that reference products, with the name shown when one of them blocks
// a product delete. Price tables cascade on their own; the three stock tables
// are handled by removeUnusedOpeningStock() below.
const PRODUCT_USAGE_TABLES = [
  ['sales_items', 'Sales Invoices'],
  ['sale_order_items', 'Sale Orders'],
  ['sales_return_items', 'Sales Returns'],
  ['purchase_items', 'Purchases'],
  ['purchase_order_items', 'Purchase Orders'],
  ['purchase_return_items', 'Purchase Returns'],
  ['goods_receipt_items', 'Goods Receipts'],
  ['goods_return_items', 'Goods Returns'],
  ['stock_transfer_items', 'Stock Transfers'],
  ['production_raw_materials', 'Production (raw materials)'],
  ['production_finished_goods', 'Production (finished goods)'],
  ['route_trip_load_items', 'Route Trips (loading)'],
  ['route_trip_stock_counts', 'Route Trips (stock count)'],
];

// Before a product is deleted: if its only history is opening stock from the
// Products import that has never moved, remove that opening stock (adjustment
// lines, stock levels, stock-ledger rows) and take its value back out of the
// GL (Inventory / Owner's Equity). Anything else - the product is on an
// invoice, purchase, transfer, trip, production batch, a normal stock
// adjustment, or its stock has moved - throws a 409 naming what uses it.
// Returns the number of opening-stock lines removed.
const removeUnusedOpeningStock = async (client, { product, userId }) => {
  const productId = product.id;
  const label = product.product_code ? `${product.product_code} ${product.name}` : product.name;

  const usedIn = [];
  for (const [table, name] of PRODUCT_USAGE_TABLES) {
    // Skip a table not created on this install (a failed query would abort the transaction).
    const present = await client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [table]);
    if (!present.rows[0].ok) continue;
    const exists = await client.query(
      `SELECT EXISTS (SELECT 1 FROM ${table} WHERE product_id = $1) AS used`,
      [productId]
    );
    if (exists.rows[0].used) usedIn.push(name);
  }
  const otherAdjustments = await client.query(
    `SELECT EXISTS (SELECT 1 FROM stock_adjustment_items WHERE product_id = $1 AND type IS DISTINCT FROM 'opening') AS used`,
    [productId]
  );
  if (otherAdjustments.rows[0].used) usedIn.push('Stock Adjustments');
  if (usedIn.length > 0) {
    throw new HttpError(409, `Cannot delete product "${label}": it is used in ${usedIn.join(', ')}. Products with transactions can't be deleted.`);
  }

  const items = await client.query(
    `SELECT sai.id, sai.adjustment_id, sai.quantity, sa.warehouse_id, sa.adjustment_number, sa.date
     FROM stock_adjustment_items sai
     JOIN stock_adjustments sa ON sa.id = sai.adjustment_id
     WHERE sai.product_id = $1
     ORDER BY sai.adjustment_id
     FOR UPDATE OF sa`,
    [productId]
  );

  // Every stock-ledger row must be one of these opening lines - anything else
  // (sale, transfer, adjustment reversal...) means the stock has moved.
  const openingByAdjustment = new Map();
  items.rows.forEach((item) => {
    const key = `${item.adjustment_id}:${item.warehouse_id}`;
    openingByAdjustment.set(key, (openingByAdjustment.get(key) || 0) + Number(item.quantity));
  });
  const ledger = await client.query(
    `SELECT warehouse_id, reference_id, transaction_type, SUM(quantity_change) AS qty
     FROM stock_transactions WHERE product_id = $1
     GROUP BY warehouse_id, reference_id, transaction_type`,
    [productId]
  );
  const moved = ledger.rows.some((row) => {
    if (row.transaction_type !== 'adjustment') return true;
    const expected = openingByAdjustment.get(`${row.reference_id}:${row.warehouse_id}`);
    return expected === undefined || Math.abs(expected - Number(row.qty)) > 0.001;
  });
  const levels = await client.query(
    'SELECT warehouse_id, quantity FROM stock_levels WHERE product_id = $1 FOR UPDATE',
    [productId]
  );
  const openingByWarehouse = new Map();
  items.rows.forEach((item) => {
    openingByWarehouse.set(item.warehouse_id, (openingByWarehouse.get(item.warehouse_id) || 0) + Number(item.quantity));
  });
  const levelsMoved = levels.rows.some(
    (row) => Math.abs(Number(row.quantity) - (openingByWarehouse.get(row.warehouse_id) || 0)) > 0.001
  );
  if (moved || levelsMoved) {
    throw new HttpError(409, `Cannot delete product "${label}": its stock has moved since the opening stock was entered. Products with transactions can't be deleted.`);
  }

  if (items.rows.length === 0) {
    // No opening stock: only clear zero stock rows (e.g. left by an import).
    await client.query('DELETE FROM stock_transactions WHERE product_id = $1', [productId]);
    await client.query('DELETE FROM stock_levels WHERE product_id = $1', [productId]);
    return 0;
  }

  const costPrice = Number(product.cost_price || 0);
  const adjustmentIds = [...new Set(items.rows.map((item) => item.adjustment_id))];
  for (const adjustmentId of adjustmentIds) {
    const own = items.rows.filter((item) => item.adjustment_id === adjustmentId);
    const { adjustment_number: number, date } = own[0];
    const ownValue = own.reduce((sum, item) => sum + Number(item.quantity) * costPrice, 0);
    const allValue = await client.query(
      `SELECT COALESCE(SUM(sai.quantity * COALESCE(p.cost_price, 0)), 0) AS total
       FROM stock_adjustment_items sai JOIN products p ON p.id = sai.product_id
       WHERE sai.adjustment_id = $1`,
      [adjustmentId]
    );
    const adjustmentValue = Number(allValue.rows[0].total);

    // Net Inventory value of the adjustment's live journal entry, before removal.
    const live = await client.query(
      `SELECT COALESCE(SUM(jel.debit - jel.credit), 0) AS net
       FROM journal_entry_lines jel
       JOIN chart_of_accounts coa ON coa.id = jel.account_id AND coa.code = $3
       WHERE jel.journal_entry_id = (
         SELECT je.id FROM journal_entries je
         WHERE je.reference_type = $1 AND je.reference_id = $2
         ORDER BY je.id DESC LIMIT 1
       )`,
      ['stock_adjustment', adjustmentId, ACCOUNT_CODES.INVENTORY]
    );
    const liveNet = Number(live.rows[0]?.net || 0);
    // This product's share of what was actually posted. Its share is taken at
    // current cost prices, so it is exact while costs are unchanged and never
    // removes more than the entry holds (e.g. imported at cost 0 = nothing posted).
    const productValue = adjustmentValue === 0
      ? 0
      : Math.round(liveNet * (ownValue / adjustmentValue) * 100) / 100;

    await client.query('DELETE FROM stock_adjustment_items WHERE id = ANY($1::int[])', [own.map((item) => item.id)]);
    const remaining = await client.query('SELECT COUNT(*)::int AS n FROM stock_adjustment_items WHERE adjustment_id = $1', [adjustmentId]);

    if (liveNet !== 0 || productValue !== 0) {
      // Reverse the adjustment's entry, then (if other products are still on it)
      // post it again without this product's value. Keeping one live entry per
      // adjustment means deleting the adjustment later still reverses correctly.
      await reverseJournalEntries(client, {
        referenceType: 'stock_adjustment',
        referenceId: adjustmentId,
        description: `Deleted product ${label} - opening stock removed from ${number}`,
        createdBy: userId,
      });
      const net = Math.round((liveNet - productValue) * 100) / 100;
      if (remaining.rows[0].n > 0 && net !== 0) {
        await postJournalEntry(client, {
          date,
          referenceType: 'stock_adjustment',
          referenceId: adjustmentId,
          description: `Opening Stock ${number} (without deleted product ${label})`,
          createdBy: userId,
          lines: [
            { code: ACCOUNT_CODES.INVENTORY, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 },
            { code: ACCOUNT_CODES.OWNERS_EQUITY, debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0 },
          ],
        });
      }
    }

    if (remaining.rows[0].n === 0) {
      const adjustment = await client.query('DELETE FROM stock_adjustments WHERE id = $1 RETURNING *', [adjustmentId]);
      await logAction(userId, 'DELETE', 'stock_adjustments', adjustmentId, adjustment.rows[0], null, client);
    }
  }

  await client.query('DELETE FROM stock_transactions WHERE product_id = $1', [productId]);
  await client.query('DELETE FROM stock_levels WHERE product_id = $1', [productId]);
  return items.rows.length;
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
  assertStockColumnsAllowed,
  parseQuantity,
  normalizeOpeningDate,
  applyOpeningStock,
  removeUnusedOpeningStock,
  loadStockMatrix,
};
