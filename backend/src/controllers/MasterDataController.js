const db = require('../config/db');
const { Parser } = require('json2csv');
const csv = require('csv-parser');
const fs = require('fs');
const { Readable } = require('stream');
const { CsvEncodingError, decodeCsvBuffer, detectSeparator, withBom, labelHeader, normalizeHeader } = require('../utils/csvText');
const HttpError = require('../utils/HttpError');
const { roleHasPermission } = require('../middleware/auth');
const { MANAGE_STOCK } = require('../utils/permissions');
const openingStock = require('../utils/openingStock');
const logAction = require('../utils/auditLogger');
const { calculateSellingPrice } = require('../utils/pricing');

// Cache to store column existence to optimize performance and prevent redundant schema queries
const tableColumnsCache = {};

const tableColumnFallbacks = {
  categories: ['id', 'name', 'description', 'created_at'],
  products: ['id', 'product_code', 'barcode', 'name', 'category_id', 'group_name', 'unit', 'contains', 'cost_price', 'markup_type', 'markup_value', 'selling_price', 'min_stock_level', 'product_type_id', 'status', 'created_at', 'updated_at'],
  suppliers: ['id', 'name', 'contact_person', 'phone', 'email', 'address', 'outstanding_balance', 'created_at'],
  customers: ['id', 'name', 'customer_type', 'contact_person', 'phone', 'email', 'address', 'credit_limit', 'outstanding_balance', 'created_at'],
  warehouses: ['id', 'name', 'location', 'warehouse_type', 'created_at'],
  accounts: ['id', 'name', 'account_type', 'account_number', 'bank_name', 'balance', 'created_at'],
  payment_methods: ['id', 'code', 'name', 'description', 'is_active'],
  product_types: ['id', 'name', 'created_at'],
  roles: ['id', 'name', 'description', 'created_at'],
  permissions: ['id', 'name', 'module', 'description'],
  users: ['id', 'username', 'password_hash', 'full_name', 'role_id', 'status', 'last_login', 'created_at', 'updated_at'],
  income_expense_categories: ['id', 'name', 'type', 'description'],
  price_levels: ['id', 'name', 'description', 'created_at'],
};

const quoteIdentifier = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;

// Columns a CSV *update* (matched by id) must never overwrite - these are kept
// in sync by other workflows (voucher receipts, payments) or are security
// sensitive, so a routine "export, edit something else, re-import" round trip
// must not silently reset them. Still fine to set when creating a brand-new row.
const importProtectedOnUpdateColumns = {
  suppliers: ['outstanding_balance'],
  customers: ['outstanding_balance'],
  accounts: ['balance'],
  users: ['password_hash'],
};

// Columns never included in a CSV export, regardless of table schema.
const exportExcludedColumns = {
  users: ['password_hash'],
};

// Balance-like numeric columns that must never become NULL from a blank CSV
// cell - they default to 0.00 in the schema, but that default only applies
// when the column is omitted entirely, not when it's explicitly set to NULL
// (which a blank CSV cell does). A NULL balance is worse than just wrong: any
// later `balance = balance + $1` increment (payments, fund transfers, etc.)
// stays NULL forever, since NULL + anything is NULL in SQL - this silently
// breaks that record's balance tracking until someone notices and manually
// fixes it directly in the database.
const importZeroDefaultColumns = {
  suppliers: ['outstanding_balance'],
  customers: ['outstanding_balance', 'credit_limit'],
  accounts: ['balance'],
  products: ['cost_price', 'markup_value', 'selling_price', 'min_stock_level'],
};

// Columns that must be present and non-blank on create/update, beyond
// whatever the DB schema itself enforces - product_code/barcode are the
// customer's stock-tracking identifiers and are not meant to be left blank,
// even though the column itself is nullable at the DB level.
const requiredColumnsByTable = {
  products: ['product_code', 'barcode'],
};

// Columns left out of the downloadable sample CSV: system-managed values a
// user should never type in when adding new records by import.
const sampleExcludedColumns = ['id', 'created_at', 'updated_at', 'last_login', 'password_hash'];
const sampleExcludedColumnsByTable = {
  // Recomputed from cost_price / markup on import, so typing it does nothing.
  // product_type_id: the sample asks for the type by name in "product_type" instead.
  products: ['selling_price', 'product_type_id'],
};

// One example row per table for the sample CSV - Burmese text on purpose, so
// the user can see the file keeps Myanmar Unicode intact in Excel.
const sampleRows = {
  categories: { name: 'မုန့်မျိုးစုံ', description: 'မုန့်အမျိုးအစားများ' },
  products: {
    product_code: 'P-0001', barcode: '8850000000001', name: 'ကြက်ဥမုန့်', group_name: 'မုန့်', unit: 'ထုပ်',
    contains: '၁၀ ခု ပါ', cost_price: '1000', markup_type: 'fixed', markup_value: '200', min_stock_level: '10', status: 'active',
    product_type: 'Finished Goods',
  },
  suppliers: {
    name: 'ရွှေမြန်မာ ကုန်သွယ်ရေး', contact_person: 'ဦးအောင်', phone: '09123456789', email: '',
    address: 'ရန်ကုန်မြို့', outstanding_balance: '0',
  },
  customers: {
    name: 'မေမေ ကုန်စုံဆိုင်', customer_type: 'Retail', contact_person: 'ဒေါ်မြ', phone: '09987654321', email: '',
    address: 'မန္တလေးမြို့', credit_limit: '0', outstanding_balance: '0',
  },
  warehouses: { name: 'ပင်မ ဂိုဒေါင်', location: 'ရန်ကုန်', warehouse_type: 'Finished goods' },
  accounts: { name: 'ငွေသား', account_type: 'cash', account_number: '', bank_name: '', balance: '0' },
  payment_methods: { code: 'KPAY', name: 'KBZ Pay', description: 'မိုဘိုင်း ငွေပေးချေမှု', is_active: 'true', affects_cash_drawer: 'false' },
  price_levels: { name: 'လက်ကား', description: 'လက်ကားဈေး' },
  income_expense_categories: { name: 'ဆိုင်ခန်းငှားခ', type: 'expense', description: 'လစဉ် ဆိုင်ခန်းငှားခ' },
  roles: { name: 'Cashier', description: 'ငွေကိုင်' },
  users: { username: 'newuser', full_name: 'မောင်မောင်', status: 'active' },
};

// Required in the forms but not NOT NULL in the DB schema - marked
// "(required)" in the sample on top of the schema's NOT NULL columns and
// requiredColumnsByTable.
const sampleRequiredExtra = {
  products: ['product_type'],
  users: ['role_id'],
};

// Foreign-key columns in the sample get the first existing id of the table
// they point at, so the example row imports cleanly as-is.
const sampleForeignKeys = {
  users: { role_id: 'roles' },
};

/**
 * Generic Controller for Master Data CRUD
 * Supports Search, Pagination, Sorting, Export, and Import
 */
class MasterDataController {
  constructor(tableName, searchFields = ['name']) {
    this.tableName = tableName;
    this.searchFields = searchFields;
  }

  static async getAllowedColumns(tableName) {
    const cacheKey = tableName;
    if (tableColumnsCache[cacheKey] !== undefined) {
      return tableColumnsCache[cacheKey];
    }

    const fallbackColumns = tableColumnFallbacks[tableName] || [];

    try {
      const query = `
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY ordinal_position
      `;
      const result = await db.query(query, [tableName]);
      const columns = result.rows.map((row) => row.column_name);
      const allowedColumns = columns.length > 0 ? columns : fallbackColumns;
      tableColumnsCache[cacheKey] = allowedColumns;
      return allowedColumns;
    } catch (error) {
      return fallbackColumns;
    }
  }

  static async sanitizePayload(tableName, payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {};
    }

    const allowedColumns = await MasterDataController.getAllowedColumns(tableName);
    const columnSet = new Set(allowedColumns);
    const sanitized = {};

    Object.entries(payload).forEach(([key, value]) => {
      if (key === 'id') return;
      if (columnSet.has(key)) {
        sanitized[key] = value;
      }
    });

    return sanitized;
  }

  // Products CSV: "product_type" holds the type NAME (Raw Material / Finished
  // Goods, any letter case). Turn it into product_type_id on every row; the
  // old free-text product_type column is never written. A file with only
  // product_type_id (older exports) still works. Missing/unknown -> 400.
  static async resolveProductTypes(rows) {
    const hasName = Object.prototype.hasOwnProperty.call(rows[0], 'product_type');
    const hasId = Object.prototype.hasOwnProperty.call(rows[0], 'product_type_id');
    if (!hasName && !hasId) {
      throw new HttpError(400, 'Column "product_type" is required (Raw Material or Finished Goods).');
    }
    const types = (await db.query('SELECT id, name FROM product_types ORDER BY id')).rows;
    const byName = new Map(types.map((t) => [String(t.name).trim().toLowerCase(), t.id]));
    const byId = new Set(types.map((t) => String(t.id)));
    const allowed = types.map((t) => t.name).join(' or ');

    rows.forEach((row, index) => {
      const rowNumber = index + 2;
      const name = hasName ? String(row.product_type ?? '').trim() : '';
      const id = hasId ? String(row.product_type_id ?? '').trim() : '';
      let resolved = null;
      if (name !== '') {
        resolved = byName.get(name.toLowerCase()) ?? (byId.has(name) ? Number(name) : null);
        if (resolved === null) throw new HttpError(400, `Row ${rowNumber}: product_type "${name}" is not valid. Use ${allowed}.`);
      } else if (id !== '') {
        if (!byId.has(id)) throw new HttpError(400, `Row ${rowNumber}: product_type_id "${id}" is not valid.`);
        resolved = Number(id);
      } else {
        throw new HttpError(400, `Row ${rowNumber}: product_type is required. Use ${allowed}.`);
      }
      row.product_type_id = resolved;
      delete row.product_type;
    });
  }

  // Products CSV: optional "category" column holds the category NAME (any
  // letter case). Blank = no category. A name that doesn't exist is an error
  // (create it under Categories first) rather than silently making a new one
  // from a typo. Files with category_id (older exports) still work.
  static async resolveCategories(rows) {
    if (!Object.prototype.hasOwnProperty.call(rows[0], 'category')) return;
    const categories = (await db.query('SELECT id, name FROM categories ORDER BY id')).rows;
    const byName = new Map();
    categories.forEach((c) => {
      const key = String(c.name).trim().toLowerCase();
      if (!byName.has(key)) byName.set(key, c.id);
    });

    rows.forEach((row, index) => {
      const name = String(row.category ?? '').trim();
      delete row.category;
      if (name === '') {
        // Keep an explicit category_id if the file has one, else no category.
        if (!Object.prototype.hasOwnProperty.call(row, 'category_id')) row.category_id = '';
        return;
      }
      const id = byName.get(name.toLowerCase());
      if (id === undefined) {
        throw new HttpError(400, `Row ${index + 2}: category "${name}" does not exist. Create it under Categories first, or leave the cell blank.`);
      }
      row.category_id = id;
    });
  }

  static applyDerivedFields(tableName, payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {};
    }

    if (tableName !== 'products') {
      return payload;
    }

    const nextPayload = { ...payload };
    const hasPricingInputs = Object.prototype.hasOwnProperty.call(nextPayload, 'cost_price')
      || Object.prototype.hasOwnProperty.call(nextPayload, 'markup_type')
      || Object.prototype.hasOwnProperty.call(nextPayload, 'markup_value');

    if (hasPricingInputs) {
      nextPayload.selling_price = calculateSellingPrice({
        costPrice: nextPayload.cost_price,
        markupType: nextPayload.markup_type,
        markupValue: nextPayload.markup_value,
      });
    }

    return nextPayload;
  }

  // Returns a list of missing/blank required field names for this table, or
  // an empty array if everything required is present.
  static getMissingRequiredColumns(tableName, payload = {}) {
    const required = requiredColumnsByTable[tableName] || [];
    return required.filter((column) => {
      const value = payload[column];
      return value === undefined || value === null || String(value).trim() === '';
    });
  }

  static buildSelectClause(tableName, columns = []) {
    const safeColumns = (columns.length > 0 ? columns : tableColumnFallbacks[tableName] || []).filter(Boolean);
    return safeColumns.map((column) => quoteIdentifier(column)).join(', ');
  }

  static sanitizeSortField(tableName, sortBy, fallback = 'id') {
    const safeFallback = fallback || 'id';
    const input = typeof sortBy === 'string' ? sortBy.trim() : '';
    if (!input) {
      return safeFallback;
    }

    const normalized = input.split('.')[0].replace(/[^a-zA-Z0-9_]/g, '');
    const allowedColumns = tableColumnFallbacks[tableName] || [];

    if (!normalized || !allowedColumns.includes(normalized)) {
      return safeFallback;
    }

    return normalized;
  }

  // Create
  create = async (req, res) => {
    try {
      const sanitizedPayload = await MasterDataController.sanitizePayload(this.tableName, req.body);
      const payloadWithDerivedFields = MasterDataController.applyDerivedFields(this.tableName, sanitizedPayload);
      const keys = Object.keys(payloadWithDerivedFields);
      const values = Object.values(payloadWithDerivedFields);

      if (keys.length === 0) {
        return res.status(400).json({ message: 'No valid fields provided' });
      }

      const missingRequired = MasterDataController.getMissingRequiredColumns(this.tableName, payloadWithDerivedFields);
      if (missingRequired.length > 0) {
        return res.status(400).json({ message: `Required field(s) missing: ${missingRequired.join(', ')}` });
      }

      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const selectClause = MasterDataController.buildSelectClause(this.tableName, await MasterDataController.getAllowedColumns(this.tableName));
      const query = `
        INSERT INTO ${quoteIdentifier(this.tableName)} (${keys.map((key) => quoteIdentifier(key)).join(', ')})
        VALUES (${placeholders})
        RETURNING ${selectClause}
      `;

      const result = await db.query(query, values);
      await logAction(req.user?.id, 'CREATE', this.tableName, result.rows[0].id, null, result.rows[0]);
      res.status(201).json(result.rows[0]);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Read (List with Search, Sort, Pagination)
  getAll = async (req, res) => {
    try {
      let { page = 1, limit = 10, search = '', sortBy = 'id', order = 'ASC', ...filterParams } = req.query;
      const parsedPage = Math.max(1, parseInt(page, 10) || 1);
      const parsedLimit = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (parsedPage - 1) * parsedLimit;
      const safeOrder = String(order).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const safeSortBy = MasterDataController.sanitizeSortField(this.tableName, sortBy, 'id');
      const selectClause = MasterDataController.buildSelectClause(this.tableName, allowedColumns);

      const conditions = [];
      const params = [];

      if (search) {
        const validSearchFields = this.searchFields.filter((field) => allowedColumns.includes(field));
        if (validSearchFields.length > 0) {
          const searchValue = `%${String(search)}%`;
          const searchConditions = validSearchFields.map((field) => {
            params.push(searchValue);
            return `${quoteIdentifier(field)} ILIKE $${params.length}`;
          });
          conditions.push(`(${searchConditions.join(' OR ')})`);
        }
      }

      // Plain equality filters, e.g. ?product_type_id=2 for the Products
      // "Product Type" dropdown - only honored for columns that actually
      // exist on this table, so unrelated query params are silently ignored.
      Object.entries(filterParams).forEach(([field, value]) => {
        if (value === undefined || value === '' || !allowedColumns.includes(field)) return;
        params.push(value);
        conditions.push(`${quoteIdentifier(field)} = $${params.length}`);
      });

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const dataQuery = `
        SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)}
        ${whereClause}
        ORDER BY ${quoteIdentifier(safeSortBy)} ${safeOrder}
        LIMIT ${parsedLimit} OFFSET ${offset}
      `;

      const countQuery = `SELECT COUNT(*) FROM ${quoteIdentifier(this.tableName)} ${whereClause}`;

      const [dataResult, countResult] = await Promise.all([
        db.query(dataQuery, params),
        db.query(countQuery, params)
      ]);

      res.json({
        data: dataResult.rows,
        total: parseInt(countResult.rows[0].count, 10),
        page: parsedPage,
        limit: parsedLimit,
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Read One
  getOne = async (req, res) => {
    try {
      const { id } = req.params;
      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const selectClause = MasterDataController.buildSelectClause(this.tableName, allowedColumns);
      const result = await db.query(`SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1`, [id]);
      if (result.rows.length === 0) return res.status(404).json({ message: 'Not found' });
      res.json(result.rows[0]);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Update
  update = async (req, res) => {
    try {
      const { id } = req.params;

      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const selectClause = MasterDataController.buildSelectClause(this.tableName, allowedColumns);

      const oldResult = await db.query(`SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1`, [id]);
      if (oldResult.rows.length === 0) return res.status(404).json({ message: 'Not found' });
      const oldRecord = oldResult.rows[0];

      const sanitizedPayload = await MasterDataController.sanitizePayload(this.tableName, req.body);
      const payloadWithDerivedFields = MasterDataController.applyDerivedFields(this.tableName, sanitizedPayload);
      const keys = Object.keys(payloadWithDerivedFields);
      const values = Object.values(payloadWithDerivedFields);
      if (keys.length === 0) {
        return res.status(400).json({ message: 'No valid fields provided' });
      }

      const missingRequired = MasterDataController.getMissingRequiredColumns(this.tableName, { ...oldRecord, ...payloadWithDerivedFields });
      if (missingRequired.length > 0) {
        return res.status(400).json({ message: `Required field(s) missing: ${missingRequired.join(', ')}` });
      }

      const setClause = keys.map((key, i) => `${quoteIdentifier(key)} = $${i + 1}`).join(', ');
      const hasUpdatedAt = allowedColumns.includes('updated_at');
      const query = `
        UPDATE ${quoteIdentifier(this.tableName)}
        SET ${setClause}${hasUpdatedAt ? `, ${quoteIdentifier('updated_at')} = CURRENT_TIMESTAMP` : ''}
        WHERE ${quoteIdentifier('id')} = $${keys.length + 1}
        RETURNING ${selectClause}
      `;

      const result = await db.query(query, [...values, id]);
      await logAction(req.user?.id, 'UPDATE', this.tableName, id, oldRecord, result.rows[0]);
      res.json(result.rows[0]);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Delete
  delete = async (req, res) => {
    try {
      const { id } = req.params;

      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const selectClause = MasterDataController.buildSelectClause(this.tableName, allowedColumns);

      const oldResult = await db.query(`SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1`, [id]);
      if (oldResult.rows.length === 0) return res.status(404).json({ message: 'Not found' });
      const oldRecord = oldResult.rows[0];

      const result = await db.query(`DELETE FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1 RETURNING ${selectClause}`, [id]);
      await logAction(req.user?.id, 'DELETE', this.tableName, id, oldRecord, null);
      res.json({ message: 'Deleted successfully' });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Export to CSV
  exportCSV = async (req, res) => {
    try {
      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const excludedColumns = exportExcludedColumns[this.tableName] || [];
      const exportColumns = allowedColumns.filter((column) => !excludedColumns.includes(column));
      const selectClause = MasterDataController.buildSelectClause(this.tableName, exportColumns);
      const result = await db.query(`SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)}`);
      let fields = exportColumns;
      let rows = result.rows;
      // Products also export current stock, one "stock: <warehouse>" column per
      // warehouse, so the file can be edited and imported back (import SETS
      // stock to these numbers - see utils/openingStock.js).
      if (this.tableName === 'products') {
        const warehouses = await openingStock.loadWarehouses(db);
        const matrix = await openingStock.loadStockMatrix(db);
        // Product type by name ("Raw Material" / "Finished Goods") instead of its
        // id; the old unused product_type text column is replaced by it.
        const typeNames = new Map((await db.query('SELECT id, name FROM product_types')).rows.map((t) => [t.id, t.name]));
        const categoryNames = new Map((await db.query('SELECT id, name FROM categories')).rows.map((c) => [c.id, c.name]));
        fields = [
          ...exportColumns.filter((c) => c !== 'product_type_id').map((c) => (c === 'category_id' ? 'category' : c)),
          ...warehouses.map(openingStock.stockColumnName),
        ];
        if (!fields.includes('product_type')) fields.splice(fields.indexOf('name') + 1, 0, 'product_type');
        rows = result.rows.map((row) => {
          const out = {
            ...row,
            product_type: typeNames.get(row.product_type_id) ?? '',
            category: row.category_id == null ? '' : (categoryNames.get(row.category_id) ?? ''),
          };
          delete out.product_type_id;
          delete out.category_id;
          warehouses.forEach((warehouse) => {
            const quantity = matrix[row.id]?.[warehouse.id];
            out[openingStock.stockColumnName(warehouse)] = quantity === undefined ? '' : quantity;
          });
          return out;
        });
      }

      // Pass fields explicitly so an empty table still exports its header row.
      const json2csvParser = new Parser({ fields });
      const csvData = json2csvParser.parse(rows);

      // UTF-8 BOM so Excel reads Burmese text as UTF-8 instead of mojibake.
      res.header('Content-Type', 'text/csv; charset=utf-8');
      res.attachment(`${this.tableName}_export_${Date.now()}.csv`);
      return res.send(withBom(csvData));
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Import from CSV. Rows with an `id` that already exists are updated in
  // place (this is what makes an export -> edit in a spreadsheet -> re-import
  // round trip actually work, e.g. for bulk price edits); rows without an id,
  // or with one that doesn't exist yet, are inserted as new records.
  importCSV = async (req, res) => {
    if (!req.file) return res.status(400).json({ message: 'No file uploaded' });

    // Decode by hand (BOM / UTF-16 / strict UTF-8) - see utils/csvText.js.
    let text;
    try {
      text = decodeCsvBuffer(fs.readFileSync(req.file.path));
    } catch (error) {
      fs.unlink(req.file.path, () => {});
      const status = error instanceof CsvEncodingError ? 400 : 500;
      return res.status(status).json({ message: error.message });
    }

    const results = [];
    Readable.from([text])
      .pipe(csv({ separator: detectSeparator(text), mapHeaders: ({ header }) => normalizeHeader(header) }))
      .on('data', (data) => results.push(data))
      .on('error', (error) => {
        fs.unlink(req.file.path, () => {});
        res.status(400).json({ message: `Could not read CSV: ${error.message}` });
      })
      .on('end', async () => {
        try {
          if (results.length === 0) return res.status(400).json({ message: 'CSV is empty' });

          if (this.tableName === 'products') {
            await MasterDataController.resolveProductTypes(results);
            await MasterDataController.resolveCategories(results);
          }

          const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
          const validColumns = Object.keys(results[0]).filter((key) => allowedColumns.includes(key));

          if (validColumns.length === 0) {
            fs.unlinkSync(req.file.path);
            return res.status(400).json({ message: 'No valid columns found in import file' });
          }

          const hasIdColumn = validColumns.includes('id');
          const protectedOnUpdate = importProtectedOnUpdateColumns[this.tableName] || [];
          const zeroDefaultColumns = importZeroDefaultColumns[this.tableName] || [];

          // Products: opening stock columns ("stock: <warehouse name>").
          let stockColumns = [];
          let openingDate = null;
          if (this.tableName === 'products') {
            const warehouses = await openingStock.loadWarehouses(db);
            stockColumns = openingStock.resolveStockColumns(Object.keys(results[0]), warehouses);
            openingDate = openingStock.normalizeOpeningDate(req.body?.opening_date);
            // Validate every cell up front so a bad number fails before anything is written.
            results.forEach((row, index) => stockColumns.forEach(({ header }) => openingStock.parseQuantity(row[header], index + 2, header)));
            const hasStockValues = results.some((row) => stockColumns.some(({ header }) => String(row[header] ?? '').trim() !== ''));
            if (hasStockValues && !(await roleHasPermission(req.user?.role_id, MANAGE_STOCK))) {
              throw new HttpError(403, 'This file sets opening stock, which needs the stock adjustment permission. Clear the "stock:" columns or ask an Owner to import it.');
            }
          }

          const result = await db.withTransaction(async (client) => {
            let created = 0;
            let updated = 0;
            let skipped = 0;
            const stockEntries = [];

            for (const [index, row] of results.entries()) {
              const rowHasId = hasIdColumn && row.id !== undefined && row.id !== null && String(row.id).trim() !== '';
              // Rows without an id must not include the id column at all - passing
              // an explicit NULL (instead of omitting it) bypasses the SERIAL
              // default and violates the NOT NULL constraint on the primary key.
              const rowColumns = rowHasId ? validColumns : validColumns.filter((column) => column !== 'id');

              const rawPayload = {};
              rowColumns.forEach((column) => {
                if (row[column] === '') {
                  rawPayload[column] = zeroDefaultColumns.includes(column) ? '0' : null;
                } else {
                  rawPayload[column] = row[column];
                }
              });
              // Recompute selling_price from cost/markup the same way the single-record
              // API does, so a bulk price edit via CSV behaves identically to the UI.
              const payload = MasterDataController.applyDerivedFields(this.tableName, rawPayload);
              const finalColumns = Object.keys(payload);
              const finalValues = Object.values(payload);
              const finalPlaceholders = finalValues.map((_, i) => `$${i + 1}`).join(', ');
              const finalColumnsClause = finalColumns.map((column) => quoteIdentifier(column)).join(', ');
              const updateColumns = finalColumns.filter((column) => column !== 'id' && !protectedOnUpdate.includes(column));

              const rowNumber = index + 2; // header is row 1
              let recordId = null;

              // Products: product code is the key. A row without an id that
              // matches an existing product code UPDATES that product (so the
              // client can correct their file and import it again), and a
              // barcode/code already owned by a DIFFERENT product stops the
              // import - before, such a row was silently skipped and its stock
              // could land on the product that owned the barcode.
              let productTargetId = null;
              if (this.tableName === 'products') {
                const code = String(payload.product_code ?? '').trim();
                const barcode = String(payload.barcode ?? '').trim();
                if (code === '' || barcode === '') {
                  throw new HttpError(400, `Row ${rowNumber}: product_code and barcode are required.`);
                }
                const byCode = (await client.query('SELECT id FROM products WHERE product_code = $1', [code])).rows[0]?.id ?? null;
                if (rowHasId) {
                  if (byCode !== null && String(byCode) !== String(payload.id).trim()) {
                    throw new HttpError(400, `Row ${rowNumber}: product code "${code}" already belongs to another product.`);
                  }
                } else {
                  productTargetId = byCode;
                }
                const ownId = rowHasId ? String(payload.id).trim() : (productTargetId === null ? null : String(productTargetId));
                const byBarcode = (await client.query('SELECT id, product_code, name FROM products WHERE barcode = $1', [barcode])).rows[0] ?? null;
                if (byBarcode && String(byBarcode.id) !== ownId) {
                  throw new HttpError(400, `Row ${rowNumber}: barcode "${barcode}" already belongs to another product (${byBarcode.product_code || '-'} ${byBarcode.name || ''}).`);
                }
              }

              if (productTargetId !== null) {
                if (updateColumns.length > 0) {
                  const setClause = updateColumns.map((column, i) => `${quoteIdentifier(column)} = $${i + 1}`).join(', ');
                  await client.query(
                    `UPDATE products SET ${setClause} WHERE id = $${updateColumns.length + 1}`,
                    [...updateColumns.map((column) => payload[column]), productTargetId]
                  );
                }
                recordId = productTargetId;
                updated += 1;
              } else if (rowHasId && updateColumns.length > 0) {
                const setClause = updateColumns.map((column) => `${quoteIdentifier(column)} = EXCLUDED.${quoteIdentifier(column)}`).join(', ');
                const upsert = await client.query(
                  `INSERT INTO ${quoteIdentifier(this.tableName)} (${finalColumnsClause}) VALUES (${finalPlaceholders}) ON CONFLICT (id) DO UPDATE SET ${setClause} RETURNING ${quoteIdentifier('id')}`,
                  finalValues
                );
                recordId = upsert.rows[0]?.id ?? null;
                updated += 1;
              } else {
                const query = `INSERT INTO ${quoteIdentifier(this.tableName)} (${finalColumnsClause}) VALUES (${finalPlaceholders}) ON CONFLICT DO NOTHING RETURNING ${quoteIdentifier('id')}`;
                const inserted = await client.query(query, finalValues);
                if (inserted.rows.length > 0) {
                  recordId = inserted.rows[0].id;
                  created += 1;
                } else {
                  // Already exists (e.g. same product code) - nothing inserted.
                  skipped += 1;
                }
              }

              if (stockColumns.length > 0) {
                const quantities = stockColumns
                  .map(({ header, warehouse }) => ({ warehouse, quantity: openingStock.parseQuantity(row[header], rowNumber, header) }))
                  .filter((cell) => cell.quantity !== null);
                if (quantities.length > 0) {
                  if (recordId === null) {
                    throw new HttpError(400, `Row ${rowNumber}: product could not be saved, so its opening stock can't be set.`);
                  }
                  quantities.forEach(({ warehouse, quantity }) => stockEntries.push({ productId: recordId, warehouseId: warehouse.id, quantity }));
                }
              }
            }

            const stock = stockEntries.length > 0
              ? await openingStock.applyOpeningStock(client, { entries: stockEntries, date: openingDate, userId: req.user?.id })
              : { adjustments: 0, changedLines: 0 };

            return { created, updated, skipped, stock };
          });

          fs.unlinkSync(req.file.path);
          let message = `Import complete: ${result.created} created, ${result.updated} updated`;
          if (result.skipped > 0) message += `, ${result.skipped} skipped (already exist)`;
          if (stockColumns.length > 0) {
            message += result.stock.changedLines > 0
              ? `. Opening stock: ${result.stock.changedLines} stock line(s) changed in ${result.stock.adjustments} warehouse(s).`
              : '. Opening stock: no changes.';
          }
          res.json({ message });
        } catch (error) {
          fs.unlink(req.file.path, () => {});
          if (error instanceof HttpError) {
            return res.status(error.statusCode).json({ message: error.message });
          }
          if (error.code === '23505') {
            // Unique value (code, name...) already used by another record.
            return res.status(400).json({ message: `Import stopped, nothing was saved: a value that must be unique is already used. ${error.detail || ''}`.trim() });
          }
          res.status(500).json({ error: error.message });
        }
      });
  };

  // Sample CSV: the columns an import accepts for a new record, plus one
  // example row. UTF-8 with BOM like the export, so Burmese opens intact in Excel.
  sampleCSV = async (req, res) => {
    try {
      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const excluded = [...sampleExcludedColumns, ...(sampleExcludedColumnsByTable[this.tableName] || [])];
      // Products: the category is typed by name in a "category" column, in
      // place of category_id.
      const columns = allowedColumns
        .filter((column) => !excluded.includes(column))
        .map((column) => (this.tableName === 'products' && column === 'category_id' ? 'category' : column));

      const example = { ...(sampleRows[this.tableName] || {}) };
      if (this.tableName === 'products') {
        // Only an existing category, so the unchanged sample still imports.
        const firstCategory = await db.query('SELECT name FROM categories ORDER BY id LIMIT 1');
        example.category = firstCategory.rows[0]?.name ?? '';
      }
      const foreignKeys = sampleForeignKeys[this.tableName] || {};
      for (const [column, refTable] of Object.entries(foreignKeys)) {
        if (!columns.includes(column)) continue;
        try {
          const ref = await db.query(`SELECT MIN(${quoteIdentifier('id')}) AS id FROM ${quoteIdentifier(refTable)}`);
          if (ref.rows[0]?.id != null) example[column] = String(ref.rows[0].id);
        } catch (error) {
          // Leave the cell blank if the lookup table isn't there.
        }
      }

      const row = {};
      columns.forEach((column) => { row[column] = example[column] ?? ''; });

      // Required columns first, then optional ones; each header carries a
      // "(required)" / "(optional)" label that import strips again.
      const notNull = await db.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL`,
        [this.tableName]
      );
      const requiredSet = new Set([
        ...notNull.rows.map((r) => r.column_name),
        ...(requiredColumnsByTable[this.tableName] || []),
        ...(sampleRequiredExtra[this.tableName] || []),
      ]);
      const ordered = [...columns.filter((c) => requiredSet.has(c)), ...columns.filter((c) => !requiredSet.has(c))];

      const fields = [];
      const labelledRow = {};
      ordered.forEach((column) => {
        const header = labelHeader(column, requiredSet.has(column));
        fields.push(header);
        labelledRow[header] = row[column];
      });

      // Products: one opening-stock column per warehouse (example qty in the first).
      if (this.tableName === 'products') {
        const warehouses = await openingStock.loadWarehouses(db);
        warehouses.forEach((warehouse, index) => {
          const header = labelHeader(openingStock.stockColumnName(warehouse), false);
          fields.push(header);
          labelledRow[header] = index === 0 ? '100' : '';
        });
      }

      const csvData = new Parser({ fields }).parse([labelledRow]);

      res.header('Content-Type', 'text/csv; charset=utf-8');
      res.attachment(`${this.tableName}_sample.csv`);
      return res.send(withBom(csvData));
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };
}

module.exports = MasterDataController;
module.exports.MasterDataController = MasterDataController;
