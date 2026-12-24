const db = require('../config/db');
const logAction = require('../utils/auditLogger');
const recordStockTransaction = require('../utils/stockLogger');
const HttpError = require('../utils/HttpError');
const { postInventoryVarianceEntry, reverseJournalEntries } = require('../utils/journalPoster');
const { nowPartsInTimeZone } = require('../utils/dateUtils');
const { getWarehouseScope, assertWarehouseAccess, warehouseCondition } = require('../utils/warehouseAccess');

const ALLOWED_SORT = {
  production_batches: ['id', 'batch_number', 'start_date', 'end_date', 'production_date', 'completed_date', 'status', 'created_at'],
  stock_transfers: ['id', 'transfer_number', 'from_warehouse_id', 'to_warehouse_id', 'date', 'status', 'created_at'],
  stock_adjustments: ['id', 'adjustment_number', 'warehouse_id', 'date', 'created_at'],
};

const sanitizeSort = (table, sortBy, fallback) => {
  const allowed = ALLOWED_SORT[table] || [];
  return allowed.includes(sortBy) ? sortBy : fallback;
};

// Production / completed dates are civil dates picked by the user (migration
// 041), kept as YYYY-MM-DD strings throughout. A missing one means today in
// Myanmar, the same default the column has.
const pad2 = (n) => String(n).padStart(2, '0');
const todayInMyanmar = () => {
  const { year, month, day } = nowPartsInTimeZone('Asia/Yangon');
  return `${year}-${pad2(month)}-${pad2(day)}`;
};
const readCivilDate = (value, label) => {
  if (!value) return todayInMyanmar();
  const text = String(value);
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00Z`) : null;
  // The round trip rejects days that don't exist, such as 2026-02-30.
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) {
    throw new HttpError(400, `${label} must be a valid date (YYYY-MM-DD).`);
  }
  return text;
};

// Production consumes Raw Material products and outputs Finished Goods and/or
// Raw Materials: a batch can make something that later batches consume (star
// fruit + salt -> juice + pulp, then juice + ginger, pulp + tea leaf). This
// rejects any other mix (e.g. consuming a finished good as a raw material)
// rather than trusting the frontend filter alone.
const OUTPUT_PRODUCT_TYPES = ['Finished Goods', 'Raw Material'];

const validateProductTypes = async (client, productIds, allowedTypeNames) => {
  const uniqueIds = [...new Set(productIds)];
  const result = await client.query(
    `SELECT p.id FROM products p
     JOIN product_types pt ON pt.id = p.product_type_id
     WHERE p.id = ANY($1) AND pt.name = ANY($2::text[])`,
    [uniqueIds, allowedTypeNames]
  );
  const validIds = new Set(result.rows.map((row) => row.id));
  const invalidIds = uniqueIds.filter((id) => !validIds.has(id));
  if (invalidIds.length > 0) {
    throw new HttpError(400, `Only ${allowedTypeNames.map((name) => `"${name}"`).join(' or ')} products are allowed here. Invalid product ID(s): ${invalidIds.join(', ')}.`);
  }
};

// Warehouse access (migration 040). A production batch has no warehouse of its
// own - each line does (raw materials taken from, finished goods put into) - so
// a restricted user sees a batch when any line touches one of their warehouses.
// A raw-material line with no warehouse keeps the batch visible.
const batchWarehouseCondition = (scope, batchIdColumn, params) => {
  const rawCondition = warehouseCondition(scope, 'prm.warehouse_id', params);
  if (!rawCondition) return '';
  return `(EXISTS (SELECT 1 FROM production_raw_materials prm WHERE prm.batch_id = ${batchIdColumn} AND (prm.warehouse_id IS NULL OR ${rawCondition}))
    OR EXISTS (SELECT 1 FROM production_finished_goods pfg WHERE pfg.batch_id = ${batchIdColumn} AND pfg.warehouse_id = ANY($${params.length}::int[])))`;
};

// Warehouses a saved batch takes raw materials from - editing, deleting or
// moving it through its status flow needs all of them.
const storedRawMaterialWarehouses = async (queryable, batchId) => {
  const result = await queryable.query('SELECT warehouse_id FROM production_raw_materials WHERE batch_id = $1', [batchId]);
  return result.rows.map((row) => row.warehouse_id);
};

// A transfer is visible from either end, so the receiving branch sees what's
// coming in (only the sending side may create/edit it - see createTransfer).
const transferWarehouseCondition = (scope, params) => {
  const fromCondition = warehouseCondition(scope, 'st.from_warehouse_id', params);
  return fromCondition ? `(${fromCondition} OR st.to_warehouse_id = ANY($${params.length}::int[]))` : '';
};

class InventoryController {
  // --- Production Batches ---
  getAllBatches = async (req, res) => {
    try {
      let { page = 1, limit = 10, search = '', sortBy = 'start_date', order = 'DESC' } = req.query;
      page = Math.max(1, parseInt(page, 10) || 1);
      limit = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (page - 1) * limit;
      let whereClause = search ? 'WHERE batch_number ILIKE $1' : '';
      let params = search ? [`%${search}%`] : [];
      const scopeCondition = batchWarehouseCondition(await getWarehouseScope(req), 'production_batches.id', params);
      if (scopeCondition) whereClause += whereClause ? ` AND ${scopeCondition}` : `WHERE ${scopeCondition}`;
      const safeSortBy = sanitizeSort('production_batches', sortBy, 'start_date');
      const safeOrder = String(order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

      const dataQuery = `SELECT * FROM production_batches ${whereClause} ORDER BY ${safeSortBy} ${safeOrder}, id ${safeOrder} LIMIT ${limit} OFFSET ${offset}`;
      const countQuery = `SELECT COUNT(*) FROM production_batches ${whereClause}`;

      const [dataResult, countResult] = await Promise.all([db.query(dataQuery, params), db.query(countQuery, params)]);
      res.json({ data: dataResult.rows, total: parseInt(countResult.rows[0].count), page: parseInt(page), limit: parseInt(limit) });
    } catch (error) { res.status(500).json({ error: error.message }); }
  };

  getBatchById = async (req, res) => {
    try {
      const { id } = req.params;
      const params = [id];
      const scopeCondition = batchWarehouseCondition(await getWarehouseScope(req), 'pb.id', params);
      // Another warehouse's batch reads as not found (migration 040).
      const batchResult = await db.query(
        `SELECT pb.*, u.full_name as created_by_name FROM production_batches pb LEFT JOIN users u ON pb.created_by = u.id WHERE pb.id = $1${scopeCondition ? ` AND ${scopeCondition}` : ''}`,
        params
      );
      if (batchResult.rows.length === 0) return res.status(404).json({ error: 'Production batch not found' });

      const [rawMaterials, finishedGoods] = await Promise.all([
        db.query(
          `SELECT prm.*, p.name as product_name, p.product_code, w.name as warehouse_name
           FROM production_raw_materials prm
           LEFT JOIN products p ON prm.product_id = p.id
           LEFT JOIN warehouses w ON prm.warehouse_id = w.id
           WHERE prm.batch_id = $1`,
          [id]
        ),
        db.query(
          `SELECT pfg.*, p.name as product_name, p.product_code, w.name as warehouse_name
           FROM production_finished_goods pfg
           LEFT JOIN products p ON pfg.product_id = p.id
           LEFT JOIN warehouses w ON pfg.warehouse_id = w.id
           WHERE pfg.batch_id = $1`,
          [id]
        ),
      ]);

      res.json({ ...batchResult.rows[0], raw_materials: rawMaterials.rows, finished_goods: finishedGoods.rows });
    } catch (error) { res.status(500).json({ error: error.message }); }
  };

  createBatch = async (req, res) => {
    const { batch_number, remark, raw_materials, production_date } = req.body;

    if (!raw_materials || raw_materials.length === 0) {
      return res.status(400).json({ error: 'At least one raw material is required' });
    }

    try {
      const batch = await db.withTransaction(async (client) => {
        // Raw materials may only come from the user's own warehouses (migration 040).
        await assertWarehouseAccess(req, raw_materials.map((item) => item.warehouse_id));
        await validateProductTypes(client, raw_materials.map((item) => item.product_id), ['Raw Material']);

        const batchResult = await client.query(
          'INSERT INTO production_batches (batch_number, remark, created_by, status, production_date) VALUES ($1, $2, $3, $4, $5) RETURNING *',
          [batch_number, remark, req.user.id, 'pending', readCivilDate(production_date, 'Production date')]
        );
        const batchRecord = batchResult.rows[0];

        for (const item of raw_materials) {
          await client.query(
            'INSERT INTO production_raw_materials (batch_id, product_id, quantity, warehouse_id, unit_cost) VALUES ($1, $2, $3, $4, $5)',
            [batchRecord.id, item.product_id, item.quantity, item.warehouse_id, item.unit_cost || null]
          );
        }

        await logAction(req.user.id, 'CREATE', 'production_batches', batchRecord.id, null, batchRecord, client);
        return batchRecord;
      });

      res.status(201).json(batch);
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Update Production Batch - only while still 'pending' (before raw
  // materials are deducted at in_progress), same convention as Sale/Purchase
  // Orders. No stock/GL reversal needed since nothing has been applied yet.
  updateBatch = async (req, res) => {
    try {
      const { id } = req.params;
      const { batch_number, remark, raw_materials, production_date } = req.body;

      if (!raw_materials || raw_materials.length === 0) {
        return res.status(400).json({ error: 'At least one raw material is required' });
      }

      const existing = await db.query('SELECT * FROM production_batches WHERE id = $1', [id]);
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Production batch not found' });
      }
      if (existing.rows[0].status !== 'pending') {
        return res.status(400).json({ error: 'Only pending batches can be edited' });
      }
      // Both the saved and the new raw-material warehouses (migration 040).
      await assertWarehouseAccess(req, await storedRawMaterialWarehouses(db, id), raw_materials.map((item) => item.warehouse_id));

      const batch = await db.withTransaction(async (client) => {
        await validateProductTypes(client, raw_materials.map((item) => item.product_id), ['Raw Material']);

        const updateResult = await client.query(
          'UPDATE production_batches SET batch_number = $1, remark = $2, production_date = COALESCE($4::date, production_date) WHERE id = $3 RETURNING *',
          [batch_number, remark, id, production_date ? readCivilDate(production_date, 'Production date') : null]
        );
        const updated = updateResult.rows[0];

        await client.query('DELETE FROM production_raw_materials WHERE batch_id = $1', [id]);
        for (const item of raw_materials) {
          await client.query(
            'INSERT INTO production_raw_materials (batch_id, product_id, quantity, warehouse_id, unit_cost) VALUES ($1, $2, $3, $4, $5)',
            [id, item.product_id, item.quantity, item.warehouse_id, item.unit_cost || null]
          );
        }

        await logAction(req.user.id, 'UPDATE', 'production_batches', id, existing.rows[0], updated, client);
        return updated;
      });

      res.json({ message: 'Production batch updated successfully', data: batch });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Delete Production Batch - only while still 'pending'.
  deleteBatch = async (req, res) => {
    try {
      const { id } = req.params;
      const existing = await db.query('SELECT * FROM production_batches WHERE id = $1', [id]);
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Production batch not found' });
      }
      if (existing.rows[0].status !== 'pending') {
        return res.status(400).json({ error: 'Only pending batches can be deleted' });
      }
      await assertWarehouseAccess(req, await storedRawMaterialWarehouses(db, id));

      await db.query('DELETE FROM production_batches WHERE id = $1', [id]);
      await logAction(req.user.id, 'DELETE', 'production_batches', id, existing.rows[0], null);

      res.json({ message: 'Production batch deleted successfully' });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  };

  // Status flow: pending -> in_progress -> completed, or pending/in_progress -> cancelled.
  // in_progress deducts raw materials (checked against available stock first);
  // completed adds the products made (finished goods or raw materials); cancelling from in_progress reverses the deduction.
  updateBatchStatus = async (req, res) => {
    const { id } = req.params;
    const { status, finished_goods, completed_date } = req.body;
    const validTransitions = {
      pending: ['in_progress', 'cancelled'],
      in_progress: ['completed', 'cancelled'],
    };

    try {
      const batch = await db.withTransaction(async (client) => {
        const oldBatchResult = await client.query('SELECT * FROM production_batches WHERE id = $1 FOR UPDATE', [id]);
        if (oldBatchResult.rows.length === 0) {
          throw new HttpError(404, 'Production batch not found');
        }
        const oldBatch = oldBatchResult.rows[0];
        const oldStatus = oldBatch.status;
        let completedDate = null;

        const allowedNext = validTransitions[oldStatus] || [];
        if (!allowedNext.includes(status)) {
          throw new HttpError(400, `Cannot move a ${oldStatus} batch to ${status}.`);
        }

        // Every status change moves (or reverses) stock in the raw-material
        // warehouses; completing also puts finished goods into the warehouses
        // picked now - the user needs all of them (migration 040).
        await assertWarehouseAccess(
          req,
          await storedRawMaterialWarehouses(client, id),
          status === 'completed' && Array.isArray(finished_goods) ? finished_goods.map((item) => item.warehouse_id) : []
        );

        if (status === 'in_progress') {
          const rawMaterials = await client.query('SELECT * FROM production_raw_materials WHERE batch_id = $1', [id]);
          for (const item of rawMaterials.rows) {
            const stockResult = await client.query(
              'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
              [item.warehouse_id, item.product_id]
            );
            const available = Number(stockResult.rows[0]?.quantity || 0);
            if (available < Number(item.quantity)) {
              throw new HttpError(400, `Insufficient stock for product ID ${item.product_id} to start production. Available: ${available}, required: ${item.quantity}.`);
            }
            await client.query('UPDATE stock_levels SET quantity = quantity - $1 WHERE warehouse_id = $2 AND product_id = $3', [item.quantity, item.warehouse_id, item.product_id]);
            await recordStockTransaction(client, item.product_id, item.warehouse_id, -item.quantity, 'production', id);
          }
        } else if (status === 'cancelled' && oldStatus === 'in_progress') {
          const rawMaterials = await client.query('SELECT * FROM production_raw_materials WHERE batch_id = $1', [id]);
          for (const item of rawMaterials.rows) {
            await client.query(
              'INSERT INTO stock_levels (warehouse_id, product_id, quantity) VALUES ($1, $2, GREATEST($3::numeric, 0)) ON CONFLICT (warehouse_id, product_id) DO UPDATE SET quantity = stock_levels.quantity + $3::numeric',
              [item.warehouse_id, item.product_id, item.quantity]
            );
            await recordStockTransaction(client, item.product_id, item.warehouse_id, item.quantity, 'production_reversal', id);
          }
        } else if (status === 'completed') {
          if (!finished_goods || finished_goods.length === 0) {
            throw new HttpError(400, 'At least one product made is required to complete a batch.');
          }
          await validateProductTypes(client, finished_goods.map((item) => item.product_id), OUTPUT_PRODUCT_TYPES);

          completedDate = readCivilDate(completed_date, 'Completed date');
          // Compared in SQL so the DATE never passes through a JS Date.
          const dateCheck = await client.query(
            'SELECT $1::date < production_date AS too_early FROM production_batches WHERE id = $2',
            [completedDate, id]
          );
          if (dateCheck.rows[0].too_early) {
            throw new HttpError(400, 'Completed date cannot be before the production date.');
          }

          let finishedGoodsValue = 0;
          for (const item of finished_goods) {
            await client.query(
              'INSERT INTO production_finished_goods (batch_id, product_id, quantity, warehouse_id, unit_cost, lot_number, expiry_date) VALUES ($1, $2, $3, $4, $5, $6, $7)',
              [id, item.product_id, item.quantity, item.warehouse_id, item.unit_cost || null, item.lot_number || null, item.expiry_date || null]
            );
            await client.query(
              'INSERT INTO stock_levels (warehouse_id, product_id, quantity) VALUES ($1, $2, GREATEST($3::numeric, 0)) ON CONFLICT (warehouse_id, product_id) DO UPDATE SET quantity = stock_levels.quantity + $3::numeric',
              [item.warehouse_id, item.product_id, item.quantity]
            );
            await recordStockTransaction(client, item.product_id, item.warehouse_id, item.quantity, 'production', id);

            let unitCost = Number(item.unit_cost || 0);
            if (!unitCost) {
              const productResult = await client.query('SELECT cost_price FROM products WHERE id = $1', [item.product_id]);
              unitCost = Number(productResult.rows[0]?.cost_price || 0);
            }
            finishedGoodsValue += Number(item.quantity) * unitCost;
          }

          const rawMaterialsResult = await client.query('SELECT product_id, quantity, unit_cost FROM production_raw_materials WHERE batch_id = $1', [id]);
          let rawMaterialCost = 0;
          for (const rm of rawMaterialsResult.rows) {
            let unitCost = Number(rm.unit_cost || 0);
            if (!unitCost) {
              const productResult = await client.query('SELECT cost_price FROM products WHERE id = $1', [rm.product_id]);
              unitCost = Number(productResult.rows[0]?.cost_price || 0);
            }
            rawMaterialCost += Number(rm.quantity) * unitCost;
          }

          // General Ledger: previously production never touched the GL at all.
          // Raw materials consumed and finished goods produced both live in
          // the same Inventory account in this system's simplified chart of
          // accounts, so a batch is normally a wash - only a genuine yield
          // variance (finished-goods value != raw-material cost) hits P&L.
          // See journalPoster.postInventoryVarianceEntry.
          await postInventoryVarianceEntry(client, {
            date: completedDate,
            referenceType: 'production_batch',
            referenceId: id,
            description: `Production Batch ${oldBatch.batch_number} completed`,
            createdBy: req.user.id,
            valueIn: finishedGoodsValue,
            valueOut: rawMaterialCost,
          });
        }

        const result = await client.query('UPDATE production_batches SET status = $1, end_date = CURRENT_TIMESTAMP, completed_date = $3 WHERE id = $2 RETURNING *', [status, id, completedDate]);
        await logAction(req.user.id, 'UPDATE', 'production_batches', id, oldBatch, result.rows[0], client);
        return result.rows[0];
      });

      res.json(batch);
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // --- Stock Transfers ---
  getAllTransfers = async (req, res) => {
    try {
      let { page = 1, limit = 10, search = '', sortBy = 'date', order = 'DESC' } = req.query;
      page = Math.max(1, parseInt(page, 10) || 1);
      limit = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (page - 1) * limit;
      let whereClause = search ? 'WHERE st.transfer_number ILIKE $1' : '';
      let params = search ? [`%${search}%`] : [];
      const scopeCondition = transferWarehouseCondition(await getWarehouseScope(req), params);
      if (scopeCondition) whereClause += whereClause ? ` AND ${scopeCondition}` : `WHERE ${scopeCondition}`;
      const safeSortBy = sanitizeSort('stock_transfers', sortBy, 'date');
      const safeOrder = String(order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

      const dataQuery = `
        SELECT st.*, fw.name as from_warehouse_name, tw.name as to_warehouse_name
        FROM stock_transfers st
        LEFT JOIN warehouses fw ON st.from_warehouse_id = fw.id
        LEFT JOIN warehouses tw ON st.to_warehouse_id = tw.id
        ${whereClause}
        ORDER BY st.${safeSortBy} ${safeOrder}
        LIMIT ${limit} OFFSET ${offset}
      `;
      const countQuery = `SELECT COUNT(*) FROM stock_transfers st ${whereClause}`;

      const [dataResult, countResult] = await Promise.all([db.query(dataQuery, params), db.query(countQuery, params)]);
      res.json({ data: dataResult.rows, total: parseInt(countResult.rows[0].count), page: parseInt(page), limit: parseInt(limit) });
    } catch (error) { res.status(500).json({ error: error.message }); }
  };

  getTransferById = async (req, res) => {
    try {
      const { id } = req.params;
      const params = [id];
      const scopeCondition = transferWarehouseCondition(await getWarehouseScope(req), params);
      const transferResult = await db.query(
        `SELECT st.*, fw.name as from_warehouse_name, tw.name as to_warehouse_name, u.full_name as created_by_name
         FROM stock_transfers st
         LEFT JOIN warehouses fw ON st.from_warehouse_id = fw.id
         LEFT JOIN warehouses tw ON st.to_warehouse_id = tw.id
         LEFT JOIN users u ON st.created_by = u.id
         WHERE st.id = $1${scopeCondition ? ` AND ${scopeCondition}` : ''}`,
        params
      );
      if (transferResult.rows.length === 0) return res.status(404).json({ error: 'Stock transfer not found' });

      const itemsResult = await db.query(
        `SELECT sti.*, p.name as product_name, p.product_code FROM stock_transfer_items sti LEFT JOIN products p ON sti.product_id = p.id WHERE sti.transfer_id = $1`,
        [id]
      );

      res.json({ ...transferResult.rows[0], items: itemsResult.rows });
    } catch (error) { res.status(500).json({ error: error.message }); }
  };

  createTransfer = async (req, res) => {
    const { transfer_number, from_warehouse_id, to_warehouse_id, date, remark, items } = req.body;

    if (from_warehouse_id === to_warehouse_id) {
      return res.status(400).json({ error: 'Source and destination warehouse must be different' });
    }
    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }

    try {
      const transfer = await db.withTransaction(async (client) => {
        // Only the sending warehouse must be the user's (migration 040) - the
        // destination can be any warehouse, e.g. a branch returning stock to main.
        await assertWarehouseAccess(req, from_warehouse_id);
        const transferResult = await client.query(
          'INSERT INTO stock_transfers (transfer_number, from_warehouse_id, to_warehouse_id, date, remark, created_by, status) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
          [transfer_number, from_warehouse_id, to_warehouse_id, date, remark, req.user.id, 'pending']
        );
        const transferRecord = transferResult.rows[0];
        for (const item of items) {
          await client.query('INSERT INTO stock_transfer_items (transfer_id, product_id, quantity) VALUES ($1, $2, $3)', [transferRecord.id, item.product_id, item.quantity]);
        }
        await logAction(req.user.id, 'CREATE', 'stock_transfers', transferRecord.id, null, transferRecord, client);
        return transferRecord;
      });

      res.status(201).json(transfer);
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message }); }
  };

  // Update Stock Transfer - only while still 'pending' or 'approved' (before
  // stock leaves the source warehouse at 'received'). No stock reversal
  // needed since nothing has moved yet.
  updateTransfer = async (req, res) => {
    try {
      const { id } = req.params;
      const { transfer_number, from_warehouse_id, to_warehouse_id, date, remark, items } = req.body;

      if (from_warehouse_id === to_warehouse_id) {
        return res.status(400).json({ error: 'Source and destination warehouse must be different' });
      }
      if (!items || items.length === 0) {
        return res.status(400).json({ error: 'At least one item is required' });
      }

      const existing = await db.query('SELECT * FROM stock_transfers WHERE id = $1', [id]);
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Stock transfer not found' });
      }
      if (!['pending', 'approved'].includes(existing.rows[0].status)) {
        return res.status(400).json({ error: 'Only pending or approved transfers can be edited' });
      }
      // Sending side only, both as saved and as edited (migration 040).
      await assertWarehouseAccess(req, existing.rows[0].from_warehouse_id, from_warehouse_id);

      const transfer = await db.withTransaction(async (client) => {
        const updateResult = await client.query(
          'UPDATE stock_transfers SET transfer_number = $1, from_warehouse_id = $2, to_warehouse_id = $3, date = $4, remark = $5 WHERE id = $6 RETURNING *',
          [transfer_number, from_warehouse_id, to_warehouse_id, date, remark, id]
        );
        const updated = updateResult.rows[0];

        await client.query('DELETE FROM stock_transfer_items WHERE transfer_id = $1', [id]);
        for (const item of items) {
          await client.query('INSERT INTO stock_transfer_items (transfer_id, product_id, quantity) VALUES ($1, $2, $3)', [id, item.product_id, item.quantity]);
        }

        await logAction(req.user.id, 'UPDATE', 'stock_transfers', id, existing.rows[0], updated, client);
        return updated;
      });

      res.json({ message: 'Stock transfer updated successfully', data: transfer });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  };

  // Delete Stock Transfer - only while still 'pending' or 'approved'.
  deleteTransfer = async (req, res) => {
    try {
      const { id } = req.params;
      const existing = await db.query('SELECT * FROM stock_transfers WHERE id = $1', [id]);
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Stock transfer not found' });
      }
      if (!['pending', 'approved'].includes(existing.rows[0].status)) {
        return res.status(400).json({ error: 'Only pending or approved transfers can be deleted' });
      }
      await assertWarehouseAccess(req, existing.rows[0].from_warehouse_id);

      await db.query('DELETE FROM stock_transfers WHERE id = $1', [id]);
      await logAction(req.user.id, 'DELETE', 'stock_transfers', id, existing.rows[0], null);

      res.json({ message: 'Stock transfer deleted successfully' });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  };

  // Status flow is strictly pending -> approved -> received -> completed.
  // 'received' deducts from the source warehouse (checked against available stock);
  // 'completed' adds to the destination. Any other jump is rejected outright -
  // previously the status field updated unconditionally even when the stock
  // movement logic didn't run, so a transfer could say "completed" with stock
  // never actually having moved.
  updateTransferStatus = async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    const validTransitions = {
      pending: ['approved'],
      approved: ['received'],
      received: ['completed'],
    };

    try {
      const transfer = await db.withTransaction(async (client) => {
        const oldTransferResult = await client.query('SELECT * FROM stock_transfers WHERE id = $1 FOR UPDATE', [id]);
        if (oldTransferResult.rows.length === 0) {
          throw new HttpError(404, 'Stock transfer not found');
        }
        const oldTransfer = oldTransferResult.rows[0];
        const oldStatus = oldTransfer.status;

        const allowedNext = validTransitions[oldStatus] || [];
        if (!allowedNext.includes(status)) {
          throw new HttpError(400, `Cannot move a ${oldStatus} transfer to ${status}.`);
        }

        // Each step belongs to one end (migration 040): approving and
        // 'received' (stock leaves the source) are the sending warehouse's;
        // 'completed' (stock arrives) is the destination's.
        await assertWarehouseAccess(req, status === 'completed' ? oldTransfer.to_warehouse_id : oldTransfer.from_warehouse_id);

        const items = await client.query('SELECT * FROM stock_transfer_items WHERE transfer_id = $1', [id]);

        if (status === 'received') {
          for (const item of items.rows) {
            const stockResult = await client.query(
              'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
              [oldTransfer.from_warehouse_id, item.product_id]
            );
            const available = Number(stockResult.rows[0]?.quantity || 0);
            if (available < Number(item.quantity)) {
              throw new HttpError(400, `Insufficient stock for product ID ${item.product_id} at the source warehouse. Available: ${available}, required: ${item.quantity}.`);
            }
            await client.query('UPDATE stock_levels SET quantity = quantity - $1 WHERE warehouse_id = $2 AND product_id = $3', [item.quantity, oldTransfer.from_warehouse_id, item.product_id]);
            await recordStockTransaction(client, item.product_id, oldTransfer.from_warehouse_id, -item.quantity, 'transfer_out', id);
          }
        } else if (status === 'completed') {
          for (const item of items.rows) {
            await client.query(
              'INSERT INTO stock_levels (warehouse_id, product_id, quantity) VALUES ($1, $2, GREATEST($3::numeric, 0)) ON CONFLICT (warehouse_id, product_id) DO UPDATE SET quantity = stock_levels.quantity + $3::numeric',
              [oldTransfer.to_warehouse_id, item.product_id, item.quantity]
            );
            await recordStockTransaction(client, item.product_id, oldTransfer.to_warehouse_id, item.quantity, 'transfer_in', id);
          }
        }

        const result = await client.query('UPDATE stock_transfers SET status = $1 WHERE id = $2 RETURNING *', [status, id]);
        await logAction(req.user.id, 'UPDATE', 'stock_transfers', id, oldTransfer, result.rows[0], client);
        return result.rows[0];
      });

      res.json(transfer);
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // --- Stock Adjustments ---
  getAllAdjustments = async (req, res) => {
    try {
      let { page = 1, limit = 10, search = '', sortBy = 'date', order = 'DESC' } = req.query;
      page = Math.max(1, parseInt(page, 10) || 1);
      limit = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (page - 1) * limit;
      let whereClause = search ? 'WHERE sa.adjustment_number ILIKE $1' : '';
      let params = search ? [`%${search}%`] : [];
      // Only the user's warehouses (migration 040); one with no warehouse stays visible.
      const scopeCondition = warehouseCondition(await getWarehouseScope(req), 'sa.warehouse_id', params);
      if (scopeCondition) whereClause += `${whereClause ? ' AND' : 'WHERE'} (sa.warehouse_id IS NULL OR ${scopeCondition})`;
      const safeSortBy = sanitizeSort('stock_adjustments', sortBy, 'date');
      const safeOrder = String(order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

      const dataQuery = `
        SELECT sa.*, w.name as warehouse_name
        FROM stock_adjustments sa
        LEFT JOIN warehouses w ON sa.warehouse_id = w.id
        ${whereClause}
        ORDER BY sa.${safeSortBy} ${safeOrder}
        LIMIT ${limit} OFFSET ${offset}
      `;
      const countQuery = `SELECT COUNT(*) FROM stock_adjustments sa ${whereClause}`;

      const [dataResult, countResult] = await Promise.all([db.query(dataQuery, params), db.query(countQuery, params)]);
      res.json({ data: dataResult.rows, total: parseInt(countResult.rows[0].count), page: parseInt(page), limit: parseInt(limit) });
    } catch (error) { res.status(500).json({ error: error.message }); }
  };

  getAdjustmentById = async (req, res) => {
    try {
      const { id } = req.params;
      const params = [id];
      const scopeCondition = warehouseCondition(await getWarehouseScope(req), 'sa.warehouse_id', params);
      const adjustmentResult = await db.query(
        `SELECT sa.*, w.name as warehouse_name, u.full_name as created_by_name
         FROM stock_adjustments sa
         LEFT JOIN warehouses w ON sa.warehouse_id = w.id
         LEFT JOIN users u ON sa.created_by = u.id
         WHERE sa.id = $1${scopeCondition ? ` AND (sa.warehouse_id IS NULL OR ${scopeCondition})` : ''}`,
        params
      );
      if (adjustmentResult.rows.length === 0) return res.status(404).json({ error: 'Stock adjustment not found' });

      const itemsResult = await db.query(
        `SELECT sai.*, p.name as product_name, p.product_code FROM stock_adjustment_items sai LEFT JOIN products p ON sai.product_id = p.id WHERE sai.adjustment_id = $1`,
        [id]
      );

      res.json({ ...adjustmentResult.rows[0], items: itemsResult.rows });
    } catch (error) { res.status(500).json({ error: error.message }); }
  };

  // Applies immediately (no approval step), consistent with how this module has
  // always worked. Quantity is positive for increases, negative for decreases -
  // a decrease is checked against available stock first so it can never go negative.
  createAdjustment = async (req, res) => {
    const { adjustment_number, warehouse_id, date, reason, items } = req.body;

    if (!items || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }

    try {
      const adjustment = await db.withTransaction(async (client) => {
        await assertWarehouseAccess(req, warehouse_id);
        const adjResult = await client.query(
          'INSERT INTO stock_adjustments (adjustment_number, warehouse_id, date, reason, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *',
          [adjustment_number, warehouse_id, date, reason, req.user.id]
        );
        const adjustmentRecord = adjResult.rows[0];

        let gainValue = 0;
        let lossValue = 0;

        for (const item of items) {
          const quantity = Number(item.quantity);

          if (quantity < 0) {
            const stockResult = await client.query(
              'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
              [warehouse_id, item.product_id]
            );
            const available = Number(stockResult.rows[0]?.quantity || 0);
            if (available + quantity < 0) {
              throw new HttpError(400, `Adjustment would take product ID ${item.product_id} negative. Available: ${available}, adjustment: ${quantity}.`);
            }
          }

          await client.query('INSERT INTO stock_adjustment_items (adjustment_id, product_id, quantity, type) VALUES ($1, $2, $3, $4)', [adjustmentRecord.id, item.product_id, quantity, item.type]);
          await client.query(
            'INSERT INTO stock_levels (warehouse_id, product_id, quantity) VALUES ($1, $2, GREATEST($3::numeric, 0)) ON CONFLICT (warehouse_id, product_id) DO UPDATE SET quantity = stock_levels.quantity + $3::numeric',
            [warehouse_id, item.product_id, quantity]
          );
          await recordStockTransaction(client, item.product_id, warehouse_id, quantity, 'adjustment', adjustmentRecord.id);

          const productResult = await client.query('SELECT cost_price FROM products WHERE id = $1', [item.product_id]);
          const value = Math.abs(quantity) * Number(productResult.rows[0]?.cost_price || 0);
          if (quantity > 0) gainValue += value; else if (quantity < 0) lossValue += value;
        }

        // General Ledger: previously stock adjustments never touched the GL at
        // all, so the Balance Sheet's Inventory line could silently drift from
        // the Inventory Valuation report. Found stock is booked as other
        // income, written-off stock as an operating expense - see
        // journalPoster.postInventoryVarianceEntry.
        await postInventoryVarianceEntry(client, {
          date: adjustmentRecord.date,
          referenceType: 'stock_adjustment',
          referenceId: adjustmentRecord.id,
          description: `Stock Adjustment ${adjustmentRecord.adjustment_number}`,
          createdBy: req.user.id,
          valueIn: gainValue,
          valueOut: lossValue,
        });

        await logAction(req.user.id, 'CREATE', 'stock_adjustments', adjustmentRecord.id, null, adjustmentRecord, client);
        return adjustmentRecord;
      });

      res.status(201).json(adjustment);
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Update Stock Adjustment - reverses the old adjustment's stock/GL effect
  // (blocked if reversing an increase would take stock negative, i.e. it's
  // already moved on elsewhere), then reapplies the edited version. Mirrors
  // updateVoucher's "reverse old, reapply new" idiom.
  updateAdjustment = async (req, res) => {
    try {
      const { id } = req.params;
      const { adjustment_number, warehouse_id, date, reason, items } = req.body;

      if (!items || items.length === 0) {
        return res.status(400).json({ error: 'At least one item is required' });
      }

      const existing = await db.query('SELECT * FROM stock_adjustments WHERE id = $1', [id]);
      if (existing.rows.length === 0) {
        return res.status(404).json({ error: 'Stock adjustment not found' });
      }
      if (existing.rows[0].warehouse_id !== warehouse_id) {
        return res.status(400).json({ error: 'Changing the warehouse on an existing adjustment is not supported - delete and recreate it instead' });
      }
      await assertWarehouseAccess(req, existing.rows[0].warehouse_id, warehouse_id);

      const adjustment = await db.withTransaction(async (client) => {
        const oldItemsResult = await client.query('SELECT product_id, quantity FROM stock_adjustment_items WHERE adjustment_id = $1', [id]);

        // Reverse the old quantities (subtracting the signed value undoes
        // both increases and decreases uniformly, same as createAdjustment
        // applies them). Guard only matters for reversing an increase, since
        // that pulls stock back out and could go negative if it moved on.
        for (const item of oldItemsResult.rows) {
          const quantity = Number(item.quantity);
          if (quantity > 0) {
            const stockResult = await client.query(
              'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
              [warehouse_id, item.product_id]
            );
            const currentQty = Number(stockResult.rows[0]?.quantity || 0);
            if (currentQty < quantity) {
              throw new HttpError(400, `Cannot edit: the adjusted stock for product ID ${item.product_id} has already moved (sold, transferred, or adjusted). Reverse those movements before editing.`);
            }
          }
          await client.query('UPDATE stock_levels SET quantity = quantity - $1 WHERE warehouse_id = $2 AND product_id = $3', [quantity, warehouse_id, item.product_id]);
          await recordStockTransaction(client, item.product_id, warehouse_id, -quantity, 'adjustment_edit_reversal', id);
        }

        const updateResult = await client.query(
          'UPDATE stock_adjustments SET adjustment_number = $1, date = $2, reason = $3 WHERE id = $4 RETURNING *',
          [adjustment_number, date, reason, id]
        );
        const updated = updateResult.rows[0];

        await client.query('DELETE FROM stock_adjustment_items WHERE adjustment_id = $1', [id]);
        let gainValue = 0;
        let lossValue = 0;
        for (const item of items) {
          const quantity = Number(item.quantity);

          if (quantity < 0) {
            const stockResult = await client.query(
              'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
              [warehouse_id, item.product_id]
            );
            const available = Number(stockResult.rows[0]?.quantity || 0);
            if (available + quantity < 0) {
              throw new HttpError(400, `Adjustment would take product ID ${item.product_id} negative. Available: ${available}, adjustment: ${quantity}.`);
            }
          }

          await client.query('INSERT INTO stock_adjustment_items (adjustment_id, product_id, quantity, type) VALUES ($1, $2, $3, $4)', [id, item.product_id, quantity, item.type]);
          await client.query(
            'INSERT INTO stock_levels (warehouse_id, product_id, quantity) VALUES ($1, $2, GREATEST($3::numeric, 0)) ON CONFLICT (warehouse_id, product_id) DO UPDATE SET quantity = stock_levels.quantity + $3::numeric',
            [warehouse_id, item.product_id, quantity]
          );
          await recordStockTransaction(client, item.product_id, warehouse_id, quantity, 'adjustment_edit', id);

          const productResult = await client.query('SELECT cost_price FROM products WHERE id = $1', [item.product_id]);
          const value = Math.abs(quantity) * Number(productResult.rows[0]?.cost_price || 0);
          if (quantity > 0) gainValue += value; else if (quantity < 0) lossValue += value;
        }

        await reverseJournalEntries(client, { referenceType: 'stock_adjustment', referenceId: id, date, description: 'Superseded by edit', createdBy: req.user.id });
        await postInventoryVarianceEntry(client, {
          date: updated.date,
          referenceType: 'stock_adjustment',
          referenceId: id,
          description: `Stock Adjustment ${updated.adjustment_number} (edited)`,
          createdBy: req.user.id,
          valueIn: gainValue,
          valueOut: lossValue,
        });

        await logAction(req.user.id, 'UPDATE', 'stock_adjustments', id, existing.rows[0], updated, client);
        return updated;
      });

      res.json({ message: 'Stock adjustment updated successfully', data: adjustment });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Delete Stock Adjustment - fully reverses it: undoes the stock delta
  // (blocked if reversing an increase would take stock negative) and
  // reverses the variance GL entry. Neither existed for this module before.
  deleteAdjustment = async (req, res) => {
    try {
      const { id } = req.params;
      const adjustment = await db.withTransaction(async (client) => {
        const existingResult = await client.query('SELECT * FROM stock_adjustments WHERE id = $1 FOR UPDATE', [id]);
        if (existingResult.rows.length === 0) {
          throw new HttpError(404, 'Stock adjustment not found');
        }
        const adjustmentRecord = existingResult.rows[0];
        await assertWarehouseAccess(req, adjustmentRecord.warehouse_id);

        const itemsResult = await client.query('SELECT product_id, quantity FROM stock_adjustment_items WHERE adjustment_id = $1', [id]);
        for (const item of itemsResult.rows) {
          const quantity = Number(item.quantity);
          if (quantity > 0) {
            const stockResult = await client.query(
              'SELECT quantity FROM stock_levels WHERE warehouse_id = $1 AND product_id = $2 FOR UPDATE',
              [adjustmentRecord.warehouse_id, item.product_id]
            );
            const currentQty = Number(stockResult.rows[0]?.quantity || 0);
            if (currentQty < quantity) {
              throw new HttpError(400, `Cannot delete: the adjusted stock for product ID ${item.product_id} has already moved (sold, transferred, or adjusted). Reverse those movements before deleting.`);
            }
          }
        }
        for (const item of itemsResult.rows) {
          const quantity = Number(item.quantity);
          await client.query('UPDATE stock_levels SET quantity = quantity - $1 WHERE warehouse_id = $2 AND product_id = $3', [quantity, adjustmentRecord.warehouse_id, item.product_id]);
          await recordStockTransaction(client, item.product_id, adjustmentRecord.warehouse_id, -quantity, 'adjustment_reversal', id);
        }

        await reverseJournalEntries(client, { referenceType: 'stock_adjustment', referenceId: id, description: `Deleted Stock Adjustment ${adjustmentRecord.adjustment_number}`, createdBy: req.user.id });

        await client.query('DELETE FROM stock_adjustments WHERE id = $1', [id]);
        await logAction(req.user.id, 'DELETE', 'stock_adjustments', id, adjustmentRecord, null, client);
        return adjustmentRecord;
      });

      res.json({ message: 'Stock adjustment deleted successfully', data: adjustment });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Current stock for a single warehouse, used to build a stock-count entry
  // sheet. Deliberately separate from the Reports module (view_reports) - this
  // is an operational lookup any warehouse-permission user needs, not business
  // intelligence.
  getWarehouseStock = async (req, res) => {
    try {
      const { warehouse_id } = req.query;
      if (!warehouse_id) {
        return res.status(400).json({ error: 'warehouse_id is required' });
      }
      await assertWarehouseAccess(req, warehouse_id);
      const result = await db.query(
        `SELECT p.id as product_id, p.name as product_name, p.product_code, COALESCE(sl.quantity, 0) as quantity
         FROM products p
         LEFT JOIN stock_levels sl ON sl.product_id = p.id AND sl.warehouse_id = $1
         WHERE p.status = 'active'
         ORDER BY p.name`,
        [warehouse_id]
      );
      res.json(result.rows);
    } catch (error) { res.status(error.statusCode || 500).json({ error: error.message }); }
  };

  // Every warehouse (id + name only) for the transfer form's "To" picker.
  // A transfer's destination may be any warehouse - e.g. a branch sending
  // stock back to main - while the "From" picker stays limited to the user's
  // own warehouses (migration 040), so this deliberately skips that scope.
  getTransferDestinations = async (req, res) => {
    try {
      const result = await db.query('SELECT id, name FROM warehouses ORDER BY name');
      res.json(result.rows);
    } catch (error) { res.status(500).json({ error: error.message }); }
  };
}

module.exports = new InventoryController();
