const db = require('../config/db');
const bcrypt = require('bcryptjs');
const MasterDataController = require('./MasterDataController');
const logAction = require('../utils/auditLogger');

class UserController extends MasterDataController {
  constructor() {
    super('users', ['username', 'full_name']);
  }

  // Override create to hash password
  create = async (req, res) => {
    try {
      const { username, password, full_name, role_id, status, timezone } = req.body;
      const salt = await bcrypt.genSalt(10);
      const password_hash = await bcrypt.hash(password, salt);

      const query = `
        INSERT INTO users (username, password_hash, full_name, role_id, status, timezone)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, username, full_name, role_id, status, timezone, created_at
      `;

      const result = await db.query(query, [username, password_hash, full_name, role_id, status || 'active', timezone || 'UTC']);
      await logAction(req.user?.id, 'CREATE', 'users', result.rows[0].id, null, result.rows[0]);
      res.status(201).json(result.rows[0]);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Override update to handle optional password update
  update = async (req, res) => {
    try {
      const { id } = req.params;
      
      const oldResult = await db.query('SELECT id, username, full_name, role_id, status, timezone FROM users WHERE id = $1', [id]);
      if (oldResult.rows.length === 0) return res.status(404).json({ message: 'User not found' });
      const oldRecord = oldResult.rows[0];

      const { username, password, full_name, role_id, status, timezone } = req.body;

      let query;
      let params;

      if (password) {
        const salt = await bcrypt.genSalt(10);
        const password_hash = await bcrypt.hash(password, salt);
        query = `
          UPDATE users
          SET username = $1, password_hash = $2, full_name = $3, role_id = $4, status = $5, timezone = $6, updated_at = CURRENT_TIMESTAMP
          WHERE id = $7 RETURNING id, username, full_name, role_id, status, timezone
        `;
        params = [username, password_hash, full_name, role_id, status, timezone || 'UTC', id];
      } else {
        query = `
          UPDATE users
          SET username = $1, full_name = $2, role_id = $3, status = $4, timezone = $5, updated_at = CURRENT_TIMESTAMP
          WHERE id = $6 RETURNING id, username, full_name, role_id, status, timezone
        `;
        params = [username, full_name, role_id, status, timezone || 'UTC', id];
      }

      const result = await db.query(query, params);
      await logAction(req.user?.id, 'UPDATE', 'users', id, oldRecord, result.rows[0]);
      res.json(result.rows[0]);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // List users with role names
  getAll = async (req, res) => {
    try {
      let { page = 1, limit = 10, search = '', sortBy = 'id', order = 'ASC' } = req.query;
      page = Math.max(1, parseInt(page, 10) || 1);
      limit = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (page - 1) * limit;

      // sortBy/order come straight from query params - never interpolate them
      // into SQL without an allowlist, unlike page/limit below which are safe
      // because arithmetic coercion turns any non-numeric input into NaN
      // (a syntax error, not an injection vector).
      const allowedSortColumns = { id: 'u.id', username: 'u.username', full_name: 'u.full_name', role_name: 'role_name', status: 'u.status', timezone: 'u.timezone', last_login: 'u.last_login', created_at: 'u.created_at' };
      const safeSortBy = allowedSortColumns[sortBy] || 'u.id';
      const safeOrder = String(order).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';

      let whereClause = '';
      let params = [];

      if (search) {
        whereClause = 'WHERE u.username ILIKE $1 OR u.full_name ILIKE $1';
        params.push(`%${search}%`);
      }

      const dataQuery = `
        SELECT u.id, u.username, u.full_name, u.role_id, r.name as role_name, u.status, u.timezone, u.last_login, u.created_at
        FROM users u
        LEFT JOIN roles r ON u.role_id = r.id
        ${whereClause}
        ORDER BY ${safeSortBy} ${safeOrder}
        LIMIT ${limit} OFFSET ${offset}
      `;

      const countResult = await db.query(`SELECT COUNT(*) FROM users u ${whereClause}`, params);

      const dataResult = await db.query(dataQuery, params);

      res.json({
        data: dataResult.rows,
        total: parseInt(countResult.rows[0].count),
        page: parseInt(page),
        limit: parseInt(limit)
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Warehouse assignment (migration 040) - gated by assign_user_warehouses in
  // userManagementRoutes. Returns EVERY warehouse with an `assigned` flag, so
  // the picker can show the full list even to an admin who is themselves
  // restricted, plus whether the user's role bypasses the list entirely.
  getWarehouses = async (req, res) => {
    try {
      const userResult = await db.query(
        `SELECT u.id, u.username, u.full_name,
                EXISTS (
                  SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
                  WHERE rp.role_id = u.role_id AND p.name = 'access_all_warehouses'
                ) AS access_all_warehouses
         FROM users u WHERE u.id = $1`,
        [req.params.id]
      );
      if (userResult.rows.length === 0) return res.status(404).json({ message: 'User not found' });

      const warehouses = await db.query(
        `SELECT w.id, w.name, w.location, w.warehouse_type, (uw.user_id IS NOT NULL) AS assigned
         FROM warehouses w
         LEFT JOIN user_warehouses uw ON uw.warehouse_id = w.id AND uw.user_id = $1
         ORDER BY w.name`,
        [req.params.id]
      );
      res.json({ user: userResult.rows[0], warehouses: warehouses.rows });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Replaces the user's whole assignment with `warehouse_ids` ([] = none).
  setWarehouses = async (req, res) => {
    const raw = req.body?.warehouse_ids;
    if (!Array.isArray(raw)) return res.status(400).json({ message: 'warehouse_ids must be a list' });
    const warehouseIds = [...new Set(raw.map(Number))];
    if (warehouseIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      return res.status(400).json({ message: 'warehouse_ids must contain warehouse ids only' });
    }

    try {
      const result = await db.withTransaction(async (client) => {
        const userResult = await client.query('SELECT id FROM users WHERE id = $1', [req.params.id]);
        if (userResult.rows.length === 0) return null;

        const known = await client.query('SELECT id FROM warehouses WHERE id = ANY($1::int[])', [warehouseIds]);
        if (known.rows.length !== warehouseIds.length) {
          const err = new Error('One or more warehouses no longer exist - reload and try again');
          err.statusCode = 400;
          throw err;
        }

        const before = await client.query(
          'SELECT warehouse_id FROM user_warehouses WHERE user_id = $1 ORDER BY warehouse_id',
          [req.params.id]
        );
        await client.query('DELETE FROM user_warehouses WHERE user_id = $1', [req.params.id]);
        if (warehouseIds.length > 0) {
          await client.query(
            `INSERT INTO user_warehouses (user_id, warehouse_id)
             SELECT $1, UNNEST($2::int[])`,
            [req.params.id, warehouseIds]
          );
        }
        const oldIds = before.rows.map((row) => row.warehouse_id);
        const newIds = [...warehouseIds].sort((a, b) => a - b);
        await logAction(req.user?.id, 'UPDATE_WAREHOUSES', 'users', req.params.id,
          { warehouse_ids: oldIds }, { warehouse_ids: newIds }, client);
        return newIds;
      });
      if (result === null) return res.status(404).json({ message: 'User not found' });
      res.json({ message: 'Warehouses updated', warehouse_ids: result });
    } catch (error) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  };
}

module.exports = new UserController();
