-- Separate permission for receiving payment on a sales invoice later
-- ("Record Payment" on a credit invoice). Before this, manage_payments
-- covered customer receipts AND supplier payments together.
--
--   receive_customer_payments -> POST /payments with transaction_type 'sale'
--   manage_payments           -> still needed for supplier (purchase) payments
--
-- A paid amount entered while CREATING an invoice ("cash down") needs no
-- payment permission at all - any invoice creator may enter it (client
-- decision 2026-11-30, see SalesController.createInvoice).
--
-- Granted to Owner, Manager, Accountant and Cashier (NOT Sales Staff);
-- change per role under Roles > Permissions. Safe to re-run.

INSERT INTO permissions (name, module, description) VALUES
    ('receive_customer_payments', 'Payments', 'Can receive payment on credit sales invoices (Record Payment)')
ON CONFLICT (name) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.name = 'receive_customer_payments'
WHERE r.name IN ('Owner', 'Manager', 'Accountant', 'Cashier')
ON CONFLICT DO NOTHING;
