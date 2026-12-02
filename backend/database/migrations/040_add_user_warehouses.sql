-- User <-> warehouse assignment.
--
-- A user only sees and uses the warehouses assigned to them, everywhere a
-- warehouse is picked or listed (sales, procurement, inventory, route trips,
-- stock reports). A user with NO assignment sees NO warehouses (client
-- decision 2026-12-02).
--
--   assign_user_warehouses -> may open Users > Warehouses and change a
--                             user's assignment (Owner by default)
--   access_all_warehouses  -> bypass: sees/uses every warehouse, ignoring
--                             the assignment list (Owner + Manager by default)
--
-- Vehicle warehouses (route sales) are ordinary warehouses here: a van
-- salesperson needs their vehicle's warehouse assigned to sell from it.
--
-- Backfill: every EXISTING user is assigned every EXISTING warehouse, so
-- nothing changes on the day this ships - the admin then removes what each
-- person shouldn't have. Users and warehouses created later start with no
-- assignment. The backfill runs only when the table is first created, so
-- re-running this file never re-grants access an admin removed.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'user_warehouses') THEN
        CREATE TABLE user_warehouses (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, warehouse_id)
        );
        CREATE INDEX user_warehouses_warehouse_idx ON user_warehouses (warehouse_id);

        INSERT INTO user_warehouses (user_id, warehouse_id)
        SELECT u.id, w.id FROM users u CROSS JOIN warehouses w;
    END IF;
END $$;

INSERT INTO permissions (name, module, description) VALUES
    ('assign_user_warehouses', 'User Management', 'Can assign which warehouses each user may use'),
    ('access_all_warehouses', 'User Management', 'Can see and use every warehouse, regardless of assignment')
ON CONFLICT (name) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.name = 'assign_user_warehouses'
WHERE r.name = 'Owner'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.name = 'access_all_warehouses'
WHERE r.name IN ('Owner', 'Manager')
ON CONFLICT DO NOTHING;
