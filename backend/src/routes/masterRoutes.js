const MasterDataController = require('../controllers/MasterDataController');
const printSetupCtrl = require('../controllers/PrintSetupController');
const createMasterRouter = require('./masterRouterFactory');
const express = require('express');
const { verifyToken, checkPermission } = require('../middleware/auth');
const { getWarehouseScope, warehouseCondition, assignNewWarehouseToCreator } = require('../utils/warehouseAccess');
const {
  MANAGE_CATEGORIES,
  MANAGE_PRODUCTS,
  MANAGE_SUPPLIERS,
  MANAGE_CUSTOMERS,
  MANAGE_WAREHOUSES,
  MANAGE_ACCOUNTS,
  MANAGE_PAYMENT_METHODS,
  MANAGE_SETTINGS,
  MANAGE_PRICE_LEVELS,
} = require('../utils/permissions');
const router = express.Router();

// Define Controllers for each Master Data table
const categoryCtrl = new MasterDataController('categories', ['name']);
const productCtrl = new MasterDataController('products', ['name', 'product_code', 'barcode']);
const supplierCtrl = new MasterDataController('suppliers', ['name', 'contact_person', 'phone', 'email']);
const customerCtrl = new MasterDataController('customers', ['name', 'contact_person', 'phone', 'email', 'customer_type', 'township_name', 'city_name', 'division_name']);
// Customer areas (migration 039): Division -> City -> Township.
const divisionCtrl = new MasterDataController('divisions', ['name']);
const cityCtrl = new MasterDataController('cities', ['name', 'division_name']);
const townshipCtrl = new MasterDataController('townships', ['name', 'city_name', 'division_name']);
const warehouseCtrl = new MasterDataController('warehouses', ['name', 'location', 'warehouse_type']);
// Each user only sees the warehouses assigned to them (migration 040) - this
// list feeds every warehouse dropdown in the app, so filtering here limits
// Sales, Procurement, Inventory, Route Trips and Reports at once. The
// controllers still re-check every warehouse id they're sent.
warehouseCtrl.readScope = async (req, params) => warehouseCondition(await getWarehouseScope(req), 'id', params);
warehouseCtrl.afterCreate = (req, row) => assignNewWarehouseToCreator(req, row.id);
const accountCtrl = new MasterDataController('accounts', ['name', 'bank_name', 'account_number']);
const paymentMethodCtrl = new MasterDataController('payment_methods', ['name', 'code', 'description']);
const productTypeCtrl = new MasterDataController('product_types', ['name']);
const priceLevelCtrl = new MasterDataController('price_levels', ['name']);

// Register Routes
router.use('/categories', verifyToken, createMasterRouter(categoryCtrl, MANAGE_CATEGORIES));
router.use('/products', verifyToken, createMasterRouter(productCtrl, MANAGE_PRODUCTS));
router.use('/suppliers', verifyToken, createMasterRouter(supplierCtrl, MANAGE_SUPPLIERS));
router.use('/customers', verifyToken, createMasterRouter(customerCtrl, MANAGE_CUSTOMERS));
router.use('/divisions', verifyToken, createMasterRouter(divisionCtrl, MANAGE_CUSTOMERS));
router.use('/cities', verifyToken, createMasterRouter(cityCtrl, MANAGE_CUSTOMERS));
router.use('/townships', verifyToken, createMasterRouter(townshipCtrl, MANAGE_CUSTOMERS));
router.use('/warehouses', verifyToken, createMasterRouter(warehouseCtrl, MANAGE_WAREHOUSES));
router.use('/accounts', verifyToken, createMasterRouter(accountCtrl, MANAGE_ACCOUNTS));
router.use('/payment-methods', verifyToken, createMasterRouter(paymentMethodCtrl, MANAGE_PAYMENT_METHODS));
router.use('/price-levels', verifyToken, createMasterRouter(priceLevelCtrl, MANAGE_PRICE_LEVELS));

// Product types are fixed to "Raw Material" / "Finished Goods" - read-only
// lookup for the Products form and Production pickers, no create/edit/delete
// exposed at all (not even behind a permission check).
router.use('/product-types', verifyToken, createMasterRouter(productTypeCtrl, null, { readOnly: true }));

// Print Page Setups - multiple named margin/page-size profiles, one marked
// default. The generic CRUD covers list/create/edit/delete; "set default" is
// its own action since it must clear every other row's flag atomically.
router.post('/print-page-setups/:id/set-default', verifyToken, checkPermission(MANAGE_SETTINGS), printSetupCtrl.setDefault);
router.use('/print-page-setups', verifyToken, createMasterRouter(printSetupCtrl, MANAGE_SETTINGS));

module.exports = router;
