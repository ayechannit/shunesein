const express = require('express');
const paymentCtrl = require('../controllers/PaymentController');
const { verifyToken, checkPermission } = require('../middleware/auth');
const { MANAGE_PAYMENTS, MANAGE_PAYMENTS_EDIT, MANAGE_PAYMENTS_DELETE, RECEIVE_CUSTOMER_PAYMENTS } = require('../utils/permissions');

const router = express.Router();

// Payment Routes
router.get('/', verifyToken, paymentCtrl.getAll);
// Receiving payment on a sales invoice needs receive_customer_payments;
// paying a supplier (purchase voucher) still needs manage_payments. A paid
// amount entered while creating an invoice goes through createInvoice instead.
const guardPaymentCreate = (req, res, next) => {
  const permission = req.body?.transaction_type === 'sale' ? RECEIVE_CUSTOMER_PAYMENTS : MANAGE_PAYMENTS;
  return checkPermission(permission)(req, res, next);
};

router.post('/', verifyToken, guardPaymentCreate, paymentCtrl.create);
router.put('/:id', verifyToken, checkPermission(MANAGE_PAYMENTS_EDIT), paymentCtrl.update);
router.delete('/:id', verifyToken, checkPermission(MANAGE_PAYMENTS_DELETE), paymentCtrl.delete);

module.exports = router;
