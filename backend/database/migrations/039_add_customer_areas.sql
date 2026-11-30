-- Customer areas for market analysis: Division -> City -> Township.
--
-- Three lookup tables, managed under Master Data (writes need
-- manage_customers, like the Customers page). A customer is linked to ONE
-- township; its city and division come from that township, so a customer can
-- never point at a city outside its division. Reports use the customer's
-- CURRENT area (client decision 2026-11-30): if a customer moves, past sales
-- move with them.
--
-- Township is required for new customers and whenever a customer is edited
-- (enforced in the app, not here, so existing customers keep working until
-- someone edits them).
--
-- Also adds three report permissions (Sales by Area, Sales by Area & Product,
-- Outstanding by Area), granted to every role that already has Sales Summary /
-- Outstanding. Additive only. Safe to re-run.

CREATE TABLE IF NOT EXISTS divisions (
    id SERIAL PRIMARY KEY,
    name VARCHAR(150) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS divisions_name_key ON divisions (LOWER(TRIM(name)));

CREATE TABLE IF NOT EXISTS cities (
    id SERIAL PRIMARY KEY,
    division_id INTEGER NOT NULL REFERENCES divisions(id),
    name VARCHAR(150) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS cities_division_name_key ON cities (division_id, LOWER(TRIM(name)));

CREATE TABLE IF NOT EXISTS townships (
    id SERIAL PRIMARY KEY,
    city_id INTEGER NOT NULL REFERENCES cities(id),
    name VARCHAR(150) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS townships_city_name_key ON townships (city_id, LOWER(TRIM(name)));

ALTER TABLE customers ADD COLUMN IF NOT EXISTS township_id INTEGER REFERENCES townships(id);
CREATE INDEX IF NOT EXISTS customers_township_id_idx ON customers (township_id);

INSERT INTO permissions (name, module, description) VALUES
    ('view_report_sales_by_area', 'Reports', 'Can view the Sales by Area report'),
    ('view_report_sales_by_area_product', 'Reports', 'Can view the Sales by Area & Product report'),
    ('view_report_outstanding_by_area', 'Reports', 'Can view the Outstanding by Area report')
ON CONFLICT (name) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT rp.role_id, new_p.id
FROM role_permissions rp
JOIN permissions old_p ON old_p.id = rp.permission_id AND old_p.name = 'view_report_sales_summary'
JOIN permissions new_p ON new_p.name IN ('view_report_sales_by_area', 'view_report_sales_by_area_product')
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT rp.role_id, new_p.id
FROM role_permissions rp
JOIN permissions old_p ON old_p.id = rp.permission_id AND old_p.name = 'view_report_outstanding'
JOIN permissions new_p ON new_p.name = 'view_report_outstanding_by_area'
ON CONFLICT DO NOTHING;
