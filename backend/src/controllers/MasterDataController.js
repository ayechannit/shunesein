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
const { getWarehouseScope } = require('../utils/warehouseAccess');
const logAction = require('../utils/auditLogger');
const { calculateSellingPrice } = require('../utils/pricing');

// Cache to store column existence to optimize performance and prevent redundant schema queries
const tableColumnsCache = {};

const tableColumnFallbacks = {
  categories: ['id', 'name', 'description', 'created_at'],
  products: ['id', 'product_code', 'barcode', 'name', 'category_id', 'group_name', 'unit', 'contains', 'cost_price', 'markup_type', 'markup_value', 'selling_price', 'min_stock_level', 'product_type_id', 'status', 'created_at', 'updated_at'],
  suppliers: ['id', 'name', 'contact_person', 'phone', 'email', 'address', 'outstanding_balance', 'created_at'],
  customers: ['id', 'name', 'customer_type', 'contact_person', 'phone', 'email', 'address', 'credit_limit', 'outstanding_balance', 'township_id', 'created_at'],
  divisions: ['id', 'name', 'created_at'],
  cities: ['id', 'division_id', 'name', 'created_at'],
  townships: ['id', 'city_id', 'name', 'created_at'],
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
  // Customer area (migration 039): required for new customers and on every
  // edit, so existing customers get one the next time they're saved.
  customers: ['township_id'],
};
const requiredColumnLabels = {
  township_id: 'Township',
};

// Customer areas (migration 039): list reads come from a joined source so the
// list shows names and can filter/sort by city or division. Writes still go to
// the plain table. `extraColumns` are the joined, read-only columns.
const AREA_JOINS = `
  LEFT JOIN townships t ON t.id = x.township_id
  LEFT JOIN cities ci ON ci.id = t.city_id
  LEFT JOIN divisions d ON d.id = ci.division_id`;
const listSources = {
  customers: {
    from: `(SELECT x.*, t.name AS township_name, ci.id AS city_id, ci.name AS city_name,
                   d.id AS division_id, d.name AS division_name
            FROM customers x ${AREA_JOINS}) src`,
    extraColumns: ['township_name', 'city_id', 'city_name', 'division_id', 'division_name'],
  },
  cities: {
    from: `(SELECT x.*, d.name AS division_name, x.name || ' (' || d.name || ')' AS full_name
            FROM cities x JOIN divisions d ON d.id = x.division_id) src`,
    extraColumns: ['division_name', 'full_name'],
  },
  townships: {
    from: `(SELECT x.*, ci.name AS city_name, ci.division_id, d.name AS division_name,
                   x.name || ' (' || ci.name || ', ' || d.name || ')' AS full_name
            FROM townships x JOIN cities ci ON ci.id = x.city_id JOIN divisions d ON d.id = ci.division_id) src`,
    extraColumns: ['city_name', 'division_id', 'division_name', 'full_name'],
  },
};

// Finds a division / city by name (any letter case, extra spaces ignored),
// creating it when missing. Used by the area CSV imports.
const ensureDivision = async (client, name, counts) => {
  const found = await client.query('SELECT id FROM divisions WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))', [name]);
  if (found.rows[0]) return found.rows[0].id;
  const created = await client.query('INSERT INTO divisions (name) VALUES (TRIM($1)) RETURNING id', [name]);
  if (counts) counts.divisions += 1;
  return created.rows[0].id;
};
const ensureCity = async (client, divisionId, name, counts) => {
  const found = await client.query(
    'SELECT id FROM cities WHERE division_id = $1 AND LOWER(TRIM(name)) = LOWER(TRIM($2))',
    [divisionId, name]
  );
  if (found.rows[0]) return found.rows[0].id;
  const created = await client.query('INSERT INTO cities (division_id, name) VALUES ($1, TRIM($2)) RETURNING id', [divisionId, name]);
  if (counts) counts.cities += 1;
  return created.rows[0].id;
};
const cell = (row, key) => String(row[key] ?? '').trim();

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
  divisions: { name: 'မန္တလေးတိုင်းဒေသကြီး' },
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
  customers: ['division', 'city', 'township'],
  cities: ['division'],
  townships: ['division', 'city', 'township'],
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
    // Optional row-level read limit: async (req, params) => SQL condition on
    // this table's own columns (or '' for none), pushing its values onto
    // params. Applied to list, get-one and CSV export. Used by warehouses to
    // show each user only the warehouses assigned to them (migration 040).
    this.readScope = null;
    // Optional async (req, createdRow) => void, run after a successful create.
    this.afterCreate = null;
  }

  async readScopeCondition(req, params) {
    return this.readScope ? (await this.readScope(req, params)) || '' : '';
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

  // Customers CSV: the area is given by name in "division", "city" and
  // "township" columns (any letter case). Required on every row (client
  // decision: township is required for new and edited customers). A township
  // that doesn't exist under that city/division is an error - add it under
  // Townships first - rather than silently creating one from a typo. A file
  // with township_id instead (hand-made) still works.
  static async resolveCustomerAreas(rows) {
    const has = (key) => Object.prototype.hasOwnProperty.call(rows[0], key);
    const byName = has('township');
    if (!byName && !has('township_id')) {
      throw new HttpError(400, 'Columns "division", "city" and "township" are required. Download the Sample CSV for the format.');
    }
    const townships = (await db.query(
      `SELECT t.id, LOWER(TRIM(t.name)) AS t, LOWER(TRIM(ci.name)) AS c, LOWER(TRIM(d.name)) AS d
       FROM townships t JOIN cities ci ON ci.id = t.city_id JOIN divisions d ON d.id = ci.division_id`
    )).rows;
    const validIds = new Set(townships.map((t) => String(t.id)));
    const key = (d, c, t) => `${d}\u0000${c}\u0000${t}`;
    const byKey = new Map(townships.map((t) => [key(t.d, t.c, t.t), t.id]));

    rows.forEach((row, index) => {
      const rowNumber = index + 2;
      const division = cell(row, 'division');
      const city = cell(row, 'city');
      const township = cell(row, 'township');
      delete row.division;
      delete row.city;
      delete row.township;
      if (byName && (division || city || township)) {
        if (!division || !city || !township) {
          throw new HttpError(400, `Row ${rowNumber}: fill in all three of division, city and township.`);
        }
        const id = byKey.get(key(division.toLowerCase(), city.toLowerCase(), township.toLowerCase()));
        if (id === undefined) {
          throw new HttpError(400, `Row ${rowNumber}: township "${township}" in city "${city}", division "${division}" does not exist. Add it under Townships first.`);
        }
        row.township_id = id;
        return;
      }
      const id = cell(row, 'township_id');
      if (!id) throw new HttpError(400, `Row ${rowNumber}: township is required (division, city and township).`);
      if (!validIds.has(id)) throw new HttpError(400, `Row ${rowNumber}: township_id "${id}" does not exist.`);
      row.township_id = Number(id);
    });
  }

  // Divisions / Cities / Townships CSV import. Rows are matched by NAME (any
  // letter case, extra spaces ignored): an existing one is left as it is, a
  // missing one is created - including its division / city, so one Townships
  // file (division, city, township) can load the whole list. Renaming is done
  // on the page, not by import. All rows or nothing.
  //
  // Set-based (a handful of queries for the whole file, not several per row):
  // the full Myanmar list is 330 rows and the database is remote, so a
  // per-row import took minutes and could hit the proxy's request timeout.
  importAreas = async (rows) => {
    const counts = { divisions: 0, cities: 0, townships: 0, existing: 0 };
    const norm = (value) => value.toLowerCase();
    const parsed = rows.map((row, index) => {
      const rowNumber = index + 2;
      const need = (value, label) => {
        if (!value) throw new HttpError(400, `Row ${rowNumber}: ${label} is required.`);
        return value;
      };
      if (this.tableName === 'divisions') return { division: need(cell(row, 'name') || cell(row, 'division'), 'name') };
      if (this.tableName === 'cities') {
        return { division: need(cell(row, 'division'), 'division'), city: need(cell(row, 'name') || cell(row, 'city'), 'name') };
      }
      return {
        division: need(cell(row, 'division'), 'division'),
        city: need(cell(row, 'city'), 'city'),
        township: need(cell(row, 'township') || cell(row, 'name'), 'township'),
      };
    });

    await db.withTransaction(async (client) => {
      // Divisions: insert the missing names (first spelling in the file wins).
      const divisionIds = new Map((await client.query('SELECT id, LOWER(TRIM(name)) AS k FROM divisions')).rows.map((r) => [r.k, r.id]));
      const newDivisions = [...new Map(parsed.filter((p) => !divisionIds.has(norm(p.division))).map((p) => [norm(p.division), p.division])).values()];
      if (newDivisions.length > 0) {
        const inserted = await client.query('INSERT INTO divisions (name) SELECT UNNEST($1::text[]) RETURNING id, LOWER(TRIM(name)) AS k', [newDivisions]);
        inserted.rows.forEach((r) => divisionIds.set(r.k, r.id));
        counts.divisions = inserted.rows.length;
      }
      if (this.tableName === 'divisions') {
        counts.existing = parsed.length - counts.divisions;
        return;
      }

      // Cities, keyed by division id + name.
      const cityKey = (divisionId, name) => `${divisionId}\u0000${norm(name)}`;
      const cityIds = new Map((await client.query('SELECT id, division_id, name FROM cities')).rows.map((r) => [cityKey(r.division_id, r.name.trim()), r.id]));
      const newCities = new Map();
      parsed.forEach((p) => {
        const divisionId = divisionIds.get(norm(p.division));
        const k = cityKey(divisionId, p.city);
        if (!cityIds.has(k) && !newCities.has(k)) newCities.set(k, { divisionId, name: p.city });
      });
      if (newCities.size > 0) {
        const list = [...newCities.values()];
        const inserted = await client.query(
          'INSERT INTO cities (division_id, name) SELECT * FROM UNNEST($1::int[], $2::text[]) RETURNING id, division_id, name',
          [list.map((c) => c.divisionId), list.map((c) => c.name)]
        );
        inserted.rows.forEach((r) => cityIds.set(cityKey(r.division_id, r.name), r.id));
        counts.cities = inserted.rows.length;
      }
      if (this.tableName === 'cities') {
        counts.existing = parsed.length - counts.cities;
        return;
      }

      // Townships, keyed by city id + name.
      const townshipKey = (cityId, name) => `${cityId}\u0000${norm(name)}`;
      const existingTownships = new Set((await client.query('SELECT city_id, name FROM townships')).rows.map((r) => townshipKey(r.city_id, r.name.trim())));
      const newTownships = new Map();
      parsed.forEach((p) => {
        const cityId = cityIds.get(cityKey(divisionIds.get(norm(p.division)), p.city));
        const k = townshipKey(cityId, p.township);
        if (existingTownships.has(k) || newTownships.has(k)) counts.existing += 1;
        else newTownships.set(k, { cityId, name: p.township });
      });
      if (newTownships.size > 0) {
        const list = [...newTownships.values()];
        const inserted = await client.query(
          'INSERT INTO townships (city_id, name) SELECT * FROM UNNEST($1::int[], $2::text[]) RETURNING id',
          [list.map((t) => t.cityId), list.map((t) => t.name)]
        );
        counts.townships = inserted.rows.length;
      }
    });
    return counts;
  };

  // Create/update errors a user can fix get a readable 4xx instead of a 500.
  static sendWriteError(res, error) {
    if (error instanceof HttpError) return res.status(error.statusCode).json({ error: error.message });
    if (error.code === '23505') return res.status(409).json({ error: 'This name (or code) already exists. Use a different one.' });
    if (error.code === '23503') return res.status(400).json({ error: 'The selected item no longer exists. Reload the page and pick again.' });
    return res.status(500).json({ error: error.message });
  }

  // On update pass the saved record: the product form sends cost_price but not
  // the markup, so the saved markup must be kept, and selling_price is only
  // recomputed when a pricing value really changed (renaming a product must
  // not touch its price).
  static applyDerivedFields(tableName, payload = {}, oldRecord = null) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {};
    }

    if (tableName !== 'products') {
      return payload;
    }

    const nextPayload = { ...payload };
    const sent = (key) => Object.prototype.hasOwnProperty.call(nextPayload, key);

    if (sent('cost_price')) {
      const cost = Number(nextPayload.cost_price ?? 0);
      if (!Number.isFinite(cost) || cost < 0) {
        throw new HttpError(400, 'Cost Price needs to be 0 or more.');
      }
      nextPayload.cost_price = cost;
    }

    const changed = (key) => sent(key) && (!oldRecord || (key === 'markup_type'
      ? nextPayload[key] !== oldRecord[key]
      : Number(nextPayload[key] ?? 0) !== Number(oldRecord[key] ?? 0)));

    if (changed('cost_price') || changed('markup_type') || changed('markup_value')) {
      const pricing = { ...oldRecord, ...nextPayload };
      nextPayload.selling_price = calculateSellingPrice({
        costPrice: pricing.cost_price,
        markupType: pricing.markup_type,
        markupValue: pricing.markup_value,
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
    const allowedColumns = [...(tableColumnFallbacks[tableName] || []), ...(listSources[tableName]?.extraColumns || [])];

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
        return res.status(400).json({ message: `Required field(s) missing: ${missingRequired.map((c) => requiredColumnLabels[c] || c).join(', ')}` });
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
      if (this.afterCreate) await this.afterCreate(req, result.rows[0]);
      res.status(201).json(result.rows[0]);
    } catch (error) {
      MasterDataController.sendWriteError(res, error);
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
      const source = listSources[this.tableName];
      const allowedColumns = [
        ...(await MasterDataController.getAllowedColumns(this.tableName)),
        ...(source?.extraColumns || []),
      ];
      const safeSortBy = MasterDataController.sanitizeSortField(this.tableName, sortBy, 'id');
      const selectClause = MasterDataController.buildSelectClause(this.tableName, allowedColumns);
      const fromClause = source ? source.from : quoteIdentifier(this.tableName);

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

      const scopeCondition = await this.readScopeCondition(req, params);
      if (scopeCondition) conditions.push(scopeCondition);

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const dataQuery = `
        SELECT ${selectClause} FROM ${fromClause}
        ${whereClause}
        ORDER BY ${quoteIdentifier(safeSortBy)} ${safeOrder}
        LIMIT ${parsedLimit} OFFSET ${offset}
      `;

      const countQuery = `SELECT COUNT(*) FROM ${fromClause} ${whereClause}`;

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
      const params = [id];
      const scopeCondition = await this.readScopeCondition(req, params);
      const result = await db.query(
        `SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1${scopeCondition ? ` AND ${scopeCondition}` : ''}`,
        params
      );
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

      // readScope applies to edits too: a record outside it (e.g. a warehouse
      // the user isn't assigned to, migration 040) reads as not found.
      const oldParams = [id];
      const oldScope = await this.readScopeCondition(req, oldParams);
      const oldResult = await db.query(
        `SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1${oldScope ? ` AND ${oldScope}` : ''}`,
        oldParams
      );
      if (oldResult.rows.length === 0) return res.status(404).json({ message: 'Not found' });
      const oldRecord = oldResult.rows[0];

      const sanitizedPayload = await MasterDataController.sanitizePayload(this.tableName, req.body);
      const payloadWithDerivedFields = MasterDataController.applyDerivedFields(this.tableName, sanitizedPayload, oldRecord);
      const keys = Object.keys(payloadWithDerivedFields);
      const values = Object.values(payloadWithDerivedFields);
      if (keys.length === 0) {
        return res.status(400).json({ message: 'No valid fields provided' });
      }

      const missingRequired = MasterDataController.getMissingRequiredColumns(this.tableName, { ...oldRecord, ...payloadWithDerivedFields });
      if (missingRequired.length > 0) {
        return res.status(400).json({ message: `Required field(s) missing: ${missingRequired.map((c) => requiredColumnLabels[c] || c).join(', ')}` });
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
      MasterDataController.sendWriteError(res, error);
    }
  };

  // Delete
  delete = async (req, res) => {
    try {
      const { id } = req.params;

      const allowedColumns = await MasterDataController.getAllowedColumns(this.tableName);
      const selectClause = MasterDataController.buildSelectClause(this.tableName, allowedColumns);

      // Same readScope rule as update - can't delete what you can't see.
      const oldParams = [id];
      const oldScope = await this.readScopeCondition(req, oldParams);
      const oldResult = await db.query(
        `SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1${oldScope ? ` AND ${oldScope}` : ''}`,
        oldParams
      );
      if (oldResult.rows.length === 0) return res.status(404).json({ message: 'Not found' });
      const oldRecord = oldResult.rows[0];

      if (this.tableName === 'products') {
        // Unused opening stock goes with the product (see removeUnusedOpeningStock).
        const removedLines = await db.withTransaction(async (client) => {
          const product = await client.query('SELECT * FROM products WHERE id = $1 FOR UPDATE', [id]);
          if (product.rows.length === 0) throw new HttpError(404, 'Not found');
          const hasOpening = await client.query('SELECT EXISTS (SELECT 1 FROM stock_adjustment_items WHERE product_id = $1) AS has', [id]);
          if (hasOpening.rows[0].has && !(await roleHasPermission(req.user?.role_id, MANAGE_STOCK))) {
            throw new HttpError(403, 'This product has opening stock. Deleting it also removes that stock, which needs the stock adjustment permission.');
          }
          const lines = await openingStock.removeUnusedOpeningStock(client, { product: product.rows[0], userId: req.user?.id });
          await client.query('DELETE FROM products WHERE id = $1', [id]);
          await logAction(req.user?.id, 'DELETE', this.tableName, id, oldRecord, null, client);
          return lines;
        });
        return res.json({
          message: removedLines > 0
            ? `Deleted successfully. Its opening stock (${removedLines} line(s)) was removed too.`
            : 'Deleted successfully',
        });
      }

      await db.query(`DELETE FROM ${quoteIdentifier(this.tableName)} WHERE ${quoteIdentifier('id')} = $1 RETURNING ${selectClause}`, [id]);
      await logAction(req.user?.id, 'DELETE', this.tableName, id, oldRecord, null);
      res.json({ message: 'Deleted successfully' });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ error: error.message });
      }
      if (error.code === '23503') {
        // Still referenced by other records (foreign key) - say so instead of a 500.
        return res.status(409).json({ error: 'Cannot delete: this record is used by other records (transactions or settings). Remove those first.' });
      }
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
      const exportParams = [];
      const exportScope = await this.readScopeCondition(req, exportParams);
      const result = await db.query(
        `SELECT ${selectClause} FROM ${quoteIdentifier(this.tableName)}${exportScope ? ` WHERE ${exportScope}` : ''}`,
        exportParams
      );
      let fields = exportColumns;
      let rows = result.rows;
      // Products also export current stock, one "stock: <warehouse>" column per
      // warehouse, so the file can be edited and imported back (import SETS
      // stock to these numbers - see utils/openingStock.js).
      if (this.tableName === 'products') {
        // Only the user's own warehouses' stock (migration 040).
        const warehouses = await openingStock.loadWarehouses(db, await getWarehouseScope(req));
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

      // Customer areas by NAME (division / city / township), never by id, so the
      // file can be edited in Excel and imported back.
      if (this.tableName === 'customers' || this.tableName === 'cities' || this.tableName === 'townships') {
        const source = await db.query(`SELECT * FROM ${listSources[this.tableName].from} ORDER BY id`);
        if (this.tableName === 'customers') {
          fields = [...exportColumns.filter((c) => c !== 'township_id'), 'division', 'city', 'township'];
          rows = source.rows.map((row) => {
            const out = {};
            fields.forEach((f) => { out[f] = row[f]; });
            out.division = row.division_name ?? '';
            out.city = row.city_name ?? '';
            out.township = row.township_name ?? '';
            return out;
          });
        } else if (this.tableName === 'cities') {
          fields = ['id', 'division', 'name'];
          rows = source.rows.map((row) => ({ id: row.id, division: row.division_name, name: row.name }));
        } else {
          fields = ['id', 'division', 'city', 'township'];
          rows = source.rows.map((row) => ({ id: row.id, division: row.division_name, city: row.city_name, township: row.name }));
        }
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

          // Divisions / Cities / Townships: own import (match by name, create
          // missing parents) - see importAreas.
          if (this.tableName === 'cities' || this.tableName === 'townships' || this.tableName === 'divisions') {
            const counts = await this.importAreas(results);
            fs.unlinkSync(req.file.path);
            const parts = [];
            if (this.tableName === 'divisions' || counts.divisions) parts.push(`${counts.divisions} division(s)`);
            if (this.tableName !== 'divisions') parts.push(`${counts.cities} city(ies)`);
            if (this.tableName === 'townships') parts.push(`${counts.townships} township(s)`);
            let message = `Import complete: ${parts.join(', ')} created`;
            if (counts.existing > 0) message += `, ${counts.existing} row(s) already existed`;
            return res.json({ message });
          }

          if (this.tableName === 'customers') {
            await MasterDataController.resolveCustomerAreas(results);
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
            // No setting stock in a warehouse the user isn't assigned to (migration 040).
            openingStock.assertStockColumnsAllowed(results, stockColumns, await getWarehouseScope(req));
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

      // Areas by name. Customers: an existing township, so the unchanged sample
      // imports. Cities / Townships: the import creates missing parents.
      const isAreaTable = ['customers', 'cities', 'townships'].includes(this.tableName);
      const areaExample = (isAreaTable && (await db.query(
        `SELECT d.name AS division, ci.name AS city, t.name AS township
         FROM townships t JOIN cities ci ON ci.id = t.city_id JOIN divisions d ON d.id = ci.division_id
         ORDER BY t.id LIMIT 1`
      )).rows[0]) || { division: 'မန္တလေးတိုင်းဒေသကြီး', city: 'မန္တလေး', township: 'ချမ်းအေးသာဇံ' };
      if (this.tableName === 'customers') {
        columns.splice(columns.indexOf('township_id'), 1, 'division', 'city', 'township');
        Object.assign(example, areaExample);
      } else if (this.tableName === 'cities') {
        columns.splice(0, columns.length, 'division', 'name');
        Object.assign(example, { division: areaExample.division, name: areaExample.city });
      } else if (this.tableName === 'townships') {
        columns.splice(0, columns.length, 'division', 'city', 'township');
        Object.assign(example, areaExample);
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
        const warehouses = await openingStock.loadWarehouses(db, await getWarehouseScope(req));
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
