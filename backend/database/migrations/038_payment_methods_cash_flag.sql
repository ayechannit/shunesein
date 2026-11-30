-- Brings back the "this method is cash" flag on payment methods. It was
-- dropped with the POS feature in 016, but the Payment Methods form kept the
-- checkbox (silently not saved). Route sales need it now:
--   * a vehicle's cash bag may only receive CASH (KPay/bank money must go to
--     its own account, or settlement would expect cash the rider never had)
--   * the new-invoice Paid Amount preselects the cash method
-- See PaymentController.recordPayment.
--
-- Existing methods whose code is CASH or whose name says cash / ငွေသား are
-- marked as cash; change any method under Master Data > Payment Methods.
-- Safe to re-run.

ALTER TABLE payment_methods ADD COLUMN IF NOT EXISTS affects_cash_drawer BOOLEAN NOT NULL DEFAULT false;

UPDATE payment_methods
SET affects_cash_drawer = true
WHERE affects_cash_drawer = false
  AND (UPPER(code) = 'CASH' OR name ~* 'cash' OR name LIKE '%ငွေသား%');
