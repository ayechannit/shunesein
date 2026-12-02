import React, { useEffect, useMemo, useRef, useState } from 'react';
import '../styles/Procurement.css';
import {
  AppButton,
  ConfirmDialog,
  DataTable,
  EmptyState,
  FormField,
  MasterModal,
  PageHeader,
  Pagination,
  PlusIcon,
  RefreshIcon,
  SearchToolbar,
  StatusBadge,
  EyeIcon,
  PencilIcon,
  CheckIcon,
  CopyIcon,
  TrashIcon,
  XCircleIcon,
  PrinterIcon,
  StatTile,
  ProgressMeter,
  PaymentProgressBar,
  BalanceDuePill,
  SearchableSelect,
} from '../components/masterData/MasterDataPrimitives';
import {
  fetchSaleOrders,
  fetchSaleOrderById,
  fetchSalesInvoices,
  fetchSalesInvoiceById,
  fetchProducts,
  fetchCustomers,
  createCustomer,
  fetchWarehouses,
  fetchSuggestedPrice,
  fetchAccessiblePriceLevels,
  fetchProductSalePrices,
  createSaleOrder,
  updateSaleOrder,
  deleteSaleOrder,
  updateSaleOrderStatus,
  createSalesInvoice,
  updateSalesInvoice,
  deleteSalesInvoice,
  getOrderForInvoiceConversion,
  fetchPaymentMethods,
  fetchAccounts,
  createPayment,
  fetchPayments,
  updatePayment,
  deletePayment,
  logPrintAction,
  fetchSalesReturns,
  fetchSalesReturnById,
  createSalesReturn,
  updateSalesReturn,
  deleteSalesReturn,
} from '../services/salesService';
import { fetchPrintPageSetups, toPageSettings } from '../services/printSetupService';
import { fetchUsersForFilter } from '../services/auditService';
import { fetchOpenTrips } from '../services/routeService';
import { SalesFilterFields, emptySalesFilters, hasSalesFilters, useRouteTripOptions, useAreaOptions } from '../components/SalesFilters';
import { openPrintDocument } from '../utils/printDocument';
import { formatDate, formatDateTime, todayLocal as today } from '../utils/datetime';

const PAGE_SIZES = [5, 10, 20, 50];

const formatNumber = (value) => {
  if (value === null || value === undefined || value === '') return '-';
  const numeric = Number(value);
  if (Number.isNaN(numeric)) return String(value);
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(numeric);
};

// "Needs delivery" + where to deliver (sale orders and invoices). Address and
// phone are pre-filled from the customer when the box is ticked, but saved
// only on this order/invoice - never back to the customer.
const emptyDelivery = () => ({ needs_delivery: false, delivery_address: '', delivery_phone: '' });
const deliveryFromRecord = (record) => ({
  needs_delivery: Boolean(record?.needs_delivery),
  delivery_address: record?.delivery_address || '',
  delivery_phone: record?.delivery_phone || '',
});

const emptyOrderForm = () => ({
  so_number: '',
  customer_id: '',
  salesperson_id: '',
  order_date: today(),
  remark: '',
  ...emptyDelivery(),
  items: [{ product_id: '', quantity: '1', unit_price: '0', discount_percent: '0', price_level_id: '' }],
});

const emptyInvoiceForm = () => ({
  invoice_number: '',
  so_id: '',
  customer_id: '',
  salesperson_id: '',
  warehouse_id: '',
  route_trip_id: '',
  invoice_date: today(),
  remark: '',
  ...emptyDelivery(),
  discount_amount: '0',
  tax_amount: '0',
  items: [{ product_id: '', quantity: '1', unit_price: '0', discount_percent: '0', price_level_id: '' }],
  ...emptyCashDown(),
});

// Paid amount entered on a NEW invoice ("cash down"); blank/0 = credit.
// Saved with the invoice as one receipt - see SalesController.createInvoice.
// Any user who can create invoices may enter it; paying a credit invoice
// later (Record Payment) still needs the payment permission.
function emptyCashDown() {
  return { paid_amount: '', payment_method_id: '', payment_account_id: '', payment_reference: '' };
}

// Net amount of the invoice form, same formula as the form's summary.
const invoiceFormNet = (values) => {
  const subtotal = (values.items || []).reduce((sum, item) => sum + (Number(item.quantity || 0) * Number(item.unit_price || 0) * (1 - Number(item.discount_percent || 0) / 100)), 0);
  return Math.round((subtotal - Number(values.discount_amount || 0) + Number(values.tax_amount || 0)) * 100) / 100;
};

const emptyReturnForm = () => ({
  return_number: '',
  customer_id: '',
  warehouse_id: '',
  return_date: today(),
  reason: '',
  items: [{ product_id: '', quantity: '1', unit_price: '0' }],
});

// ─────────────────────────── Sales Returns / Credit Notes ───────────────────────────
// A deliberately standalone tab - recording a return has no status workflow
// (unlike orders/invoices), so it doesn't share the isOrder-ternary state
// the rest of this file is built around. See PurchaseReturnsTab in
// Procurement.jsx for the mirror image of this on the purchasing side.
// Products are searchable by name, barcode or stock code (product_code); the
// codes also show in grey beside the name so a code match is easy to confirm.
const toProductOption = (product) => {
  const codes = [...new Set([product.product_code, product.barcode].filter(Boolean))];
  return { value: String(product.id), label: product.name, keywords: codes.join(' '), hint: codes.join(' / ') };
};

const SalesReturnsTab = ({ token, onLogout, embedded, customers, warehouses, products, hasPermission = () => true }) => {
  const canWrite = hasPermission('manage_sales_returns');
  const canEdit = hasPermission('manage_sales_returns_edit');
  const canDelete = hasPermission('manage_sales_returns_delete');
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [success, setSuccess] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState('create');
  const [formValues, setFormValues] = useState(emptyReturnForm());
  const [formErrors, setFormErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [viewRecord, setViewRecord] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const [menuOpenId, setMenuOpenId] = useState(null);
  const menuRef = useRef(null);

  const productOptions = useMemo(() => products.map(toProductOption), [products]);

  const load = async () => {
    setLoading(true);
    setListError('');
    try {
      const response = await fetchSalesReturns(token, { page, limit: pageSize, search });
      setRows(response.data || []);
      setTotal(Number(response.total || 0));
    } catch (error) {
      if (error.status === 401) return onLogout();
      setListError(error.message || 'Unable to load sales returns');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [token, page, pageSize]);

  useEffect(() => {
    const handleOutside = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setMenuOpenId(null);
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const updateItem = (index, key, value) => {
    const nextItems = [...formValues.items];
    nextItems[index] = { ...nextItems[index], [key]: value };
    setFormValues((previous) => ({ ...previous, items: nextItems }));
  };
  const addItem = () => setFormValues((previous) => ({ ...previous, items: [...previous.items, { product_id: '', quantity: '1', unit_price: '0' }] }));
  const removeItem = (index) => setFormValues((previous) => ({ ...previous, items: previous.items.filter((_, i) => i !== index) }));

  const summaryTotal = (formValues.items || []).reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.unit_price || 0), 0);

  const openCreate = () => {
    setFormMode('create');
    setFormValues(emptyReturnForm());
    setFormErrors({});
    setFormOpen(true);
  };

  const handleEdit = async (row) => {
    setMenuOpenId(null);
    try {
      const full = await fetchSalesReturnById(token, row.id);
      setFormMode('edit');
      setFormValues({
        id: full.id,
        return_number: full.return_number,
        customer_id: full.customer_id ? String(full.customer_id) : '',
        warehouse_id: full.warehouse_id ? String(full.warehouse_id) : '',
        return_date: full.return_date ? full.return_date.slice(0, 10) : today(),
        reason: full.reason || '',
        items: (full.items || []).map((item) => ({
          product_id: String(item.product_id),
          quantity: String(item.quantity),
          unit_price: String(item.unit_price),
        })),
      });
      setFormErrors({});
      setFormOpen(true);
    } catch (error) {
      if (error.status === 401) return onLogout();
      setListError(error.message || 'Unable to load return for editing');
    }
  };

  const submitForm = async () => {
    const nextErrors = {};
    if (!formValues.customer_id) nextErrors.customer_id = 'Customer is required.';
    if (!formValues.warehouse_id) nextErrors.warehouse_id = 'Warehouse is required.';
    if (!formValues.items || formValues.items.length === 0) nextErrors.items = 'At least one item is required.';
    (formValues.items || []).forEach((item, index) => {
      if (!item.product_id) nextErrors[`item-product-${index}`] = 'Product is required.';
      if (!item.quantity || Number(item.quantity) <= 0) nextErrors[`item-quantity-${index}`] = 'Quantity must be greater than 0.';
      if (!item.unit_price || Number(item.unit_price) <= 0) nextErrors[`item-price-${index}`] = 'Price must be greater than 0.';
    });
    if (Object.keys(nextErrors).length > 0) {
      setFormErrors(nextErrors);
      return;
    }

    setSaving(true);
    setSuccess('');
    setListError('');
    try {
      const payload = {
        ...formValues,
        return_number: formValues.return_number || `SR-${Date.now()}`,
        return_date: formValues.return_date || new Date().toISOString().slice(0, 10),
        customer_id: Number(formValues.customer_id),
        warehouse_id: Number(formValues.warehouse_id),
        items: formValues.items.map((item) => ({
          ...item,
          product_id: Number(item.product_id),
          quantity: Number(item.quantity),
          unit_price: Number(item.unit_price),
        })),
      };
      if (formMode === 'edit') {
        await updateSalesReturn(token, formValues.id, payload);
        setSuccess('Sales return updated.');
      } else {
        await createSalesReturn(token, payload);
        setSuccess('Sales return recorded.');
      }
      setFormOpen(false);
      setFormValues(emptyReturnForm());
      setPage(1);
      await load();
    } catch (error) {
      if (error.status === 401) return onLogout();
      setFormErrors({ submit: error.message || 'Unable to save return' });
    } finally {
      setSaving(false);
    }
  };

  const handleView = async (row) => {
    setMenuOpenId(null);
    try {
      setViewRecord(await fetchSalesReturnById(token, row.id));
    } catch (error) {
      if (error.status === 401) return onLogout();
      setListError(error.message || 'Unable to load return detail');
    }
  };

  const handleDeleteConfirm = async () => {
    setSaving(true);
    setDeleteError('');
    try {
      await deleteSalesReturn(token, deleteTarget.id);
      setSuccess('Sales return deleted.');
      setDeleteTarget(null);
      await load();
    } catch (error) {
      if (error.status === 401) return onLogout();
      setDeleteError(error.message || 'Unable to delete return');
    } finally {
      setSaving(false);
    }
  };

  const columns = [
    { key: 'return_number', label: 'Return Number' },
    { key: 'customer_name', label: 'Customer' },
    { key: 'warehouse_name', label: 'Warehouse' },
    { key: 'return_date', label: 'Return Date' },
    { key: 'total_amount', label: 'Total Amount', align: 'right' },
  ];

  const renderCell = (row, column) => {
    if (column.key === 'return_date') return formatDate(row.return_date);
    if (column.key === 'total_amount') return formatNumber(row.total_amount);
    return row[column.key] ?? '-';
  };

  const content = (
    <div className="procurement-shell">
      {!embedded ? <PageHeader breadcrumb={['Dashboard', 'Sales', 'Sales Returns']} title="Sales Returns" description="Record customer returns - stock comes back in, and what they owe drops." actions={null} /> : null}
      {success ? (
        <div className="status-banner status-banner-success" style={{ marginBottom: '1rem' }}>
          <span>{success}</span>
          <button type="button" className="status-banner-close" aria-label="Dismiss" onClick={() => setSuccess('')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
          </button>
        </div>
      ) : null}
      {listError ? <div className="status-banner status-banner-error" style={{ marginBottom: '1rem' }}>{listError}</div> : null}

      <div className="procurement-toolbar">
        <SearchToolbar
          searchValue={search}
          onSearchValueChange={setSearch}
          onSubmit={() => { setPage(1); load(); }}
          onReset={() => { setSearch(''); setPage(1); }}
          sortValue="id-desc"
          onSortChange={() => {}}
          sortOptions={[{ value: 'id-desc', label: 'Newest First' }]}
          extraActions={(
            <>
              <AppButton variant="secondary" onClick={load} iconLeft={<RefreshIcon className="button-icon" />}>Refresh</AppButton>
              {canWrite ? <AppButton variant="primary" onClick={openCreate} iconLeft={<PlusIcon className="button-icon" />}>New Return</AppButton> : null}
            </>
          )}
        />
      </div>

      <DataTable
        columns={columns}
        rows={rows}
        loading={loading}
        renderRowActions={(row) => (
          <div className="dropdown-menu-list">
            <button type="button" className="dropdown-menu-item" onClick={() => handleView(row)}><EyeIcon className="menu-icon" /><span>View</span></button>
            {canEdit ? <button type="button" className="dropdown-menu-item" onClick={() => handleEdit(row)}><PencilIcon className="menu-icon" /><span>Edit</span></button> : null}
            {canDelete ? <button type="button" className="dropdown-menu-item danger" onClick={() => { setMenuOpenId(null); setDeleteTarget(row); }}><TrashIcon className="menu-icon" /><span>Delete</span></button> : null}
          </div>
        )}
        menuOpenId={menuOpenId}
        onToggleMenu={setMenuOpenId}
        menuRef={menuRef}
        emptyState={<EmptyState title="No sales returns" description="Nothing has been returned yet." actionLabel={canWrite ? 'New Return' : undefined} onAction={canWrite ? openCreate : undefined} />}
        renderCell={renderCell}
      />
      <Pagination
        page={page}
        totalPages={Math.max(1, Math.ceil(total / pageSize))}
        totalItems={total}
        pageSize={pageSize}
        pageSizeOptions={PAGE_SIZES}
        onPageSizeChange={(v) => { setPage(1); setPageSize(v); }}
        onPrev={() => setPage(Math.max(1, page - 1))}
        onNext={() => setPage(Math.min(Math.max(1, Math.ceil(total / pageSize)), page + 1))}
      />

      {formOpen ? (
        <MasterModal
          size="wide"
          title={formMode === 'edit' ? 'Edit Sales Return' : 'New Sales Return'}
          description="Record what the customer sent back."
          onClose={() => setFormOpen(false)}
          footer={(
            <>
              <button type="button" className="master-button master-button-secondary" onClick={() => setFormOpen(false)}>Cancel</button>
              <button type="button" className="master-button master-button-primary" onClick={submitForm} disabled={saving}>{saving ? 'Saving...' : (formMode === 'edit' ? 'Update Return' : 'Save Return')}</button>
            </>
          )}
        >
          <div className="procurement-shell">
            {formErrors.submit ? <div className="status-banner status-banner-error">{formErrors.submit}</div> : null}
            <div className="procurement-grid">
              <FormField field={{ key: 'customer_id', label: 'Customer', type: 'searchable-select', required: true, placeholder: 'Select customer' }} value={formValues.customer_id} error={formErrors.customer_id} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} options={customers.map((c) => ({ value: c.id, label: c.name }))} />
              <FormField field={{ key: 'warehouse_id', label: 'Return-to Warehouse', type: 'searchable-select', required: true, placeholder: 'Select warehouse' }} value={formValues.warehouse_id} error={formErrors.warehouse_id} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} options={warehouses.map((w) => ({ value: w.id, label: w.name }))} />
              <FormField field={{ key: 'return_date', label: 'Return Date', type: 'date' }} value={formValues.return_date} error={formErrors.return_date} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} />
              <FormField field={{ key: 'reason', label: 'Reason', type: 'textarea' }} value={formValues.reason} error={formErrors.reason} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} />
            </div>

            <div className="procurement-card">
              <div className="procurement-toolbar">
                <strong>Items</strong>
                <AppButton variant="secondary" onClick={addItem}>Add Item</AppButton>
              </div>
              {formErrors.items ? <div className="status-banner status-banner-error">{formErrors.items}</div> : null}
              <table className="procurement-items-table">
                <thead><tr><th>Product</th><th>Quantity</th><th>Unit Price</th><th>Subtotal</th><th></th></tr></thead>
                <tbody>
                  {(formValues.items || []).map((item, index) => {
                    const subtotal = Number(item.quantity || 0) * Number(item.unit_price || 0);
                    return (
                      <tr key={index}>
                        <td data-label="Product">
                          <SearchableSelect
                            value={item.product_id || ''}
                            onChange={(newValue) => updateItem(index, 'product_id', newValue)}
                            options={productOptions}
                            placeholder="Select product"
                            searchPlaceholder="Search name, barcode or stock code..."
                          />
                        </td>
                        <td data-label="Quantity"><input type="number" min="0.01" step="0.01" value={item.quantity || ''} onChange={(e) => updateItem(index, 'quantity', e.target.value)} /></td>
                        <td data-label="Unit Price"><input type="number" min="0" step="0.01" value={item.unit_price || ''} onChange={(e) => updateItem(index, 'unit_price', e.target.value)} /></td>
                        <td data-label="Subtotal" className="item-subtotal">{formatNumber(subtotal)}</td>
                        <td data-label="">
                          <button type="button" className="item-remove-btn" onClick={() => removeItem(index)} title="Remove item">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="procurement-summary">
              <div className="procurement-summary-row"><span>Total</span><strong>{formatNumber(summaryTotal)}</strong></div>
            </div>
          </div>
        </MasterModal>
      ) : null}

      {viewRecord ? (
        <MasterModal
          size="wide"
          title={`Sales Return: ${viewRecord.return_number}`}
          description={`Customer: ${viewRecord.customer_name || '-'}`}
          onClose={() => setViewRecord(null)}
          footer={<button type="button" className="master-button master-button-secondary" onClick={() => setViewRecord(null)}>Close</button>}
        >
          <div className="detail-grid">
            <div className="detail-item"><span className="detail-label">Warehouse</span><span className="detail-value">{viewRecord.warehouse_name || '-'}</span></div>
            <div className="detail-item"><span className="detail-label">Return Date</span><span className="detail-value">{formatDate(viewRecord.return_date)}</span></div>
            <div className="detail-item"><span className="detail-label">Original Invoice</span><span className="detail-value">{viewRecord.invoice_number || '-'}</span></div>
            <div className="detail-item"><span className="detail-label">Reason</span><span className="detail-value">{viewRecord.reason || '-'}</span></div>
          </div>
          <table className="procurement-items-table" style={{ marginTop: '1rem' }}>
            <thead><tr><th>Product</th><th>Quantity</th><th>Unit Price</th><th>Subtotal</th></tr></thead>
            <tbody>
              {(viewRecord.items || []).map((item) => (
                <tr key={item.id}>
                  <td data-label="Product">{item.product_name || `Product #${item.product_id}`}</td>
                  <td data-label="Quantity">{formatNumber(item.quantity)}</td>
                  <td data-label="Unit Price">{formatNumber(item.unit_price)}</td>
                  <td data-label="Subtotal" className="item-subtotal">{formatNumber(item.subtotal)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </MasterModal>
      ) : null}

      {deleteTarget ? (
        <ConfirmDialog
          title="Delete Sales Return?"
          description={`Are you sure you want to delete ${deleteTarget.return_number}? This reverses the stock and balance effect. This action cannot be undone.`}
          confirmLabel="Delete"
          onCancel={() => { setDeleteTarget(null); setDeleteError(''); }}
          onConfirm={handleDeleteConfirm}
          loading={saving}
          error={deleteError}
        />
      ) : null}
    </div>
  );

  if (embedded) return content;
  return <div className="master-shell"><main className="master-content">{content}</main></div>;
};

const Sales = ({ token, onLogout, embedded = false, defaultTab = 'orders', hasPermission = () => true }) => {
  const canWrite = hasPermission(defaultTab === 'orders' ? 'manage_sale_orders' : 'manage_sales_invoices');
  const canEdit = hasPermission(defaultTab === 'orders' ? 'manage_sale_orders_edit' : 'manage_sales_invoices_edit');
  const canDelete = hasPermission(defaultTab === 'orders' ? 'manage_sale_orders_delete' : 'manage_sales_invoices_delete');
  const canEditPayments = hasPermission('manage_payments_edit');
  // Receiving payment on a credit invoice later (Record Payment) - migration 037.
  // Entering a paid amount on a NEW invoice needs no payment permission.
  const canReceivePayments = hasPermission('receive_customer_payments');
  const canDeletePayments = hasPermission('manage_payments_delete');
  // "Convert to Invoice" on an approved order creates an invoice, a
  // separately-permissioned action from editing the order itself.
  const canCreateInvoices = hasPermission('manage_sales_invoices');
  // Overrides for invoices that already have payments (migration 033). The
  // backend enforces these too; here they only decide what the menu shows.
  const canEditPaidInvoices = hasPermission('manage_sales_invoices_edit_paid');
  const canDeletePaidInvoices = hasPermission('manage_sales_invoices_delete_paid');
  const [orders, setOrders] = useState([]);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [ordersPage, setOrdersPage] = useState(1);
  const [ordersPageSize, setOrdersPageSize] = useState(10);
  const [ordersSearch, setOrdersSearch] = useState('');
  const [ordersFilters, setOrdersFilters] = useState(emptySalesFilters);
  const [ordersSort, setOrdersSort] = useState('id-desc');
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState('');
  const [invoices, setInvoices] = useState([]);
  const [invoicesTotal, setInvoicesTotal] = useState(0);
  const [invoicesPage, setInvoicesPage] = useState(1);
  const [invoicesPageSize, setInvoicesPageSize] = useState(10);
  const [invoicesSearch, setInvoicesSearch] = useState('');
  const [invoicesFilters, setInvoicesFilters] = useState(emptySalesFilters);
  // Totals of every invoice matching the filters (from the list API).
  const [invoicesSummary, setInvoicesSummary] = useState(null);
  // Route Trip filter only matters on the invoices list.
  const routeTripFilterOptions = useRouteTripOptions(defaultTab === 'invoices' ? token : null);
  // Division / City / Township filters on both lists (migration 039).
  const areaOptions = useAreaOptions(defaultTab === 'invoices' || defaultTab === 'orders' ? token : null);
  const [invoicesSort, setInvoicesSort] = useState('id-desc');
  const [invoicesLoading, setInvoicesLoading] = useState(false);
  const [invoicesError, setInvoicesError] = useState('');
  const [products, setProducts] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [warehouses, setWarehouses] = useState([]);
  const [salespeople, setSalespeople] = useState([]);
  const [priceLevels, setPriceLevels] = useState([]);
  // Route trips (van / motorcycle) still on route - lets a rider's tablet
  // invoice sell from the vehicle's stock. See RouteTrips.jsx.
  const [openTrips, setOpenTrips] = useState([]);
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState('create');
  const [formType, setFormType] = useState(defaultTab);
  const [formValues, setFormValues] = useState(defaultTab === 'orders' ? emptyOrderForm() : emptyInvoiceForm());
  const [formErrors, setFormErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState('');
  const [error, setError] = useState('');
  const [menuOpenId, setMenuOpenId] = useState(null);
  const [printSetups, setPrintSetups] = useState([]);
  const [printPickerTarget, setPrintPickerTarget] = useState(null);
  const [printPickerSetupId, setPrintPickerSetupId] = useState('');
  const [viewRecord, setViewRecord] = useState(null);
  const [viewRecordItems, setViewRecordItems] = useState([]);
  const [viewLoading, setViewLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteError, setDeleteError] = useState('');
  const [paymentMethods, setPaymentMethods] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [payments, setPayments] = useState([]);
  const [paymentForm, setPaymentForm] = useState({ payment_method_id: '', amount: '', payment_date: today(), reference_no: '', bank_name: '', note: '', account_id: '' });
  const [paymentLoading, setPaymentLoading] = useState(false);
  const [paymentError, setPaymentError] = useState('');
  const [paymentSuccess, setPaymentSuccess] = useState('');
  const [paymentDeleteTarget, setPaymentDeleteTarget] = useState(null);
  const [paymentDeleteError, setPaymentDeleteError] = useState('');
  const [paymentDeleteLoading, setPaymentDeleteLoading] = useState(false);
  const [paymentEditTarget, setPaymentEditTarget] = useState(null);
  const [paymentEditForm, setPaymentEditForm] = useState(null);
  const [paymentEditLoading, setPaymentEditLoading] = useState(false);
  const [paymentEditError, setPaymentEditError] = useState('');
  const menuRef = useRef(null);

  useEffect(() => {
    setFormType(defaultTab);
    setFormValues(defaultTab === 'orders' ? emptyOrderForm() : emptyInvoiceForm());
  }, [defaultTab]);

  useEffect(() => {
    let cancelled = false;
    fetchPrintPageSetups(token)
      .then((setups) => {
        if (cancelled) return;
        setPrintSetups(setups);
      })
      .catch(() => {
        // openPrintDocument falls back to sane A4 defaults if this never resolves.
      });
    return () => { cancelled = true; };
  }, [token]);

  const defaultPrintSetup = printSetups.find((s) => s.is_default) || printSetups[0] || null;

  useEffect(() => {
    const handleOutside = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) {
        setMenuOpenId(null);
      }
    };

    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  const loadLookups = async () => {
    try {
      const [productData, customerData, warehouseData, userData, priceLevelData] = await Promise.all([
        fetchProducts(token),
        fetchCustomers(token),
        fetchWarehouses(token),
        fetchUsersForFilter(token),
        fetchAccessiblePriceLevels(token),
      ]);
      setProducts(productData);
      setCustomers(customerData);
      setWarehouses(warehouseData);
      setSalespeople(userData);
      setPriceLevels(priceLevelData);
    } catch {
      // ignore lookup errors for now
    }
    if (defaultTab === 'invoices') {
      try {
        setOpenTrips(await fetchOpenTrips(token));
      } catch {
        setOpenTrips([]);
      }
    }
  };

  // The logged-in user's id, from the JWT payload (used to pre-select the
  // rider's own open trip on a new invoice).
  const currentUserId = useMemo(() => {
    try {
      return JSON.parse(atob(String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).id;
    } catch {
      return null;
    }
  }, [token]);

  const tripFormValues = (trip) => (trip
    ? {
      route_trip_id: String(trip.id),
      warehouse_id: String(trip.warehouse_id),
      ...(trip.salesperson_id ? { salesperson_id: String(trip.salesperson_id) } : {}),
      // Cash taken on the trip goes into the vehicle's cash bag, which is
      // what trip settlement counts.
      ...(trip.cash_account_id ? { payment_account_id: String(trip.cash_account_id) } : {}),
    }
    : { route_trip_id: '' });

  const loadOrders = async () => {
    if (!token || defaultTab !== 'orders') return;
    setOrdersLoading(true);
    setOrdersError('');
    try {
      const response = await fetchSaleOrders(token, {
        page: ordersPage,
        limit: ordersPageSize,
        search: ordersSearch,
        from: ordersFilters.from,
        to: ordersFilters.to,
        customer_id: ordersFilters.customer_id,
        division_id: ordersFilters.division_id,
        city_id: ordersFilters.city_id,
        township_id: ordersFilters.township_id,
        sortBy: ordersSort.split('-')[0],
        order: ordersSort.split('-')[1].toUpperCase(),
      });
      setOrders(response.data || []);
      setOrdersTotal(Number(response.total || 0));
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setOrdersError(error.message || 'Unable to load sale orders');
    } finally {
      setOrdersLoading(false);
    }
  };

  const loadInvoices = async () => {
    if (!token || defaultTab !== 'invoices') return;
    setInvoicesLoading(true);
    setInvoicesError('');
    try {
      const response = await fetchSalesInvoices(token, {
        page: invoicesPage,
        limit: invoicesPageSize,
        search: invoicesSearch,
        ...invoicesFilters,
        sortBy: invoicesSort.split('-')[0],
        order: invoicesSort.split('-')[1].toUpperCase(),
      });
      setInvoices(response.data || []);
      setInvoicesSummary(response.summary || null);
      setInvoicesTotal(Number(response.total || 0));
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setInvoicesError(error.message || 'Unable to load sales invoices');
    } finally {
      setInvoicesLoading(false);
    }
  };

  useEffect(() => {
    loadLookups();
  }, [token]);

  useEffect(() => {
    loadOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, ordersPage, ordersPageSize, ordersSearch, ordersSort, ordersFilters, defaultTab]);

  useEffect(() => {
    loadInvoices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, invoicesPage, invoicesPageSize, invoicesSearch, invoicesSort, invoicesFilters, defaultTab]);


  // Document numbers are generated once, when the form opens, so the number
  // shown in the form is exactly the one saved. They used to be rebuilt from
  // Date.now() on every render (changing as the user typed) and generated a
  // third time on submit.
  const handleCreateOrder = () => {
    setFormType('orders');
    setFormMode('create');
    setFormValues({ ...emptyOrderForm(), so_number: `SO-${Date.now()}` });
    setFormErrors({});
    setFormOpen(true);
  };

  const handleCreateInvoice = () => {
    setFormType('invoices');
    setFormMode('create');
    // A rider with exactly one trip on route starts on that trip: the
    // invoice sells from the vehicle's stock automatically.
    const myTrips = openTrips.filter((trip) => currentUserId && Number(trip.salesperson_id) === Number(currentUserId));
    setFormValues({ ...emptyInvoiceForm(), invoice_number: `INV-${Date.now()}`, ...(myTrips.length === 1 ? tripFormValues(myTrips[0]) : {}) });
    setFormErrors({});
    setFormOpen(true);
    fetchOpenTrips(token).then(setOpenTrips).catch(() => {});
  };

  // Cash-bag account of the route trip selected on the invoice form ('' if none).
  const tripBagAccountId = () => {
    if (!formValues.route_trip_id) return '';
    const trip = openTrips.find((t) => String(t.id) === String(formValues.route_trip_id));
    return trip?.cash_account_id ? String(trip.cash_account_id) : '';
  };

  // New invoice: load payment methods/accounts for the Paid Amount section
  // and preselect the cash method + a cash account (the user can change them;
  // a route trip preselects the vehicle's cash bag instead - tripFormValues).
  const isNewInvoiceForm = formOpen && formType === 'invoices' && formMode === 'create';
  useEffect(() => {
    if (isNewInvoiceForm && paymentMethods.length === 0) loadPaymentLookups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNewInvoiceForm]);
  useEffect(() => {
    if (!isNewInvoiceForm || paymentMethods.length === 0) return;
    const active = paymentMethods.filter((method) => method.is_active !== false && method.code !== 'SUPPLIER_DEPOSIT');
    const cashMethod = active.find((method) => method.affects_cash_drawer) || active.find((method) => String(method.code || '').toUpperCase() === 'CASH') || active[0];
    const cashAccount = accounts.find((account) => /cash|ငွေသား/i.test(`${account.account_type || ''} ${account.name || ''}`)) || accounts[0];
    setFormValues((previous) => ({
      ...previous,
      payment_method_id: previous.payment_method_id || (cashMethod ? String(cashMethod.id) : ''),
      payment_account_id: previous.payment_account_id || (cashAccount ? String(cashAccount.id) : ''),
    }));
  }, [isNewInvoiceForm, paymentMethods, accounts]);

  const updateItem = (index, key, value) => {
    const nextItems = [...formValues.items];
    nextItems[index] = { ...nextItems[index], [key]: value };
    setFormValues((previous) => ({ ...previous, items: nextItems }));
    // Drop this row's stale validation messages once the user touches it.
    setFormErrors((previous) => {
      const rowKeys = [`item-product-${index}`, `item-quantity-${index}`, `item-price-${index}`];
      if (!rowKeys.some((rowKey) => previous[rowKey])) return previous;
      const next = { ...previous };
      rowKeys.forEach((rowKey) => delete next[rowKey]);
      return next;
    });
  };

  // Validation/save errors render at the top of the (scrollable) modal body.
  // Save lives in the footer, so after a failed save the user is usually
  // scrolled down to the items - bring the error banner into view.
  const formTopRef = useRef(null);
  const scrollFormErrorsIntoView = () => {
    requestAnimationFrame(() => formTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };

  // Price Level pricing (see PricingController/product_price_by_level) is
  // chosen per line, since different items on the same document can come
  // from different price lists. If a line has a price level selected and the
  // product has a price set for it, that price wins; otherwise falls back to
  // the product's flat selling price - see pricingEngine.resolvePrice.
  const applySuggestedPrice = async (index, productId, priceLevelId) => {
    if (!productId) return;
    try {
      const unitPrice = await fetchSuggestedPrice(token, { product_id: productId, price_level_id: priceLevelId || undefined });
      setFormValues((previous) => {
        const nextItems = [...previous.items];
        if (!nextItems[index] || nextItems[index].product_id !== productId) return previous;
        nextItems[index] = { ...nextItems[index], unit_price: String(unitPrice) };
        return { ...previous, items: nextItems };
      });
    } catch {
      // Leave the current unit price as-is if the lookup fails.
    }
  };

  // Per-product selling prices (Default + each level this role may use),
  // cached so the Price Level dropdown can show "Downtown - 1,500" etc.
  const [salePrices, setSalePrices] = useState({});
  const salePricesRequested = useRef({});
  const loadSalePrices = async (productId) => {
    if (!productId) return null;
    if (!salePricesRequested.current[productId]) {
      salePricesRequested.current[productId] = fetchProductSalePrices(token, productId)
        .then((info) => {
          setSalePrices((previous) => ({ ...previous, [productId]: info }));
          return info;
        })
        .catch(() => {
          delete salePricesRequested.current[productId];
          return null;
        });
    }
    return salePricesRequested.current[productId];
  };
  // Lines that already have a product (edit / convert from order) get theirs too.
  useEffect(() => {
    (formValues.items || []).forEach((item) => {
      if (item.product_id) loadSalePrices(String(item.product_id));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formValues.items]);

  const handleItemProductChange = async (index, productId) => {
    updateItem(index, 'product_id', productId);
    let levelId = formValues.items[index]?.price_level_id || '';
    // Product with no Default price but a price at exactly one level the
    // user may use: pick that level, so the line isn't stuck at price 0.
    const info = await loadSalePrices(productId);
    if (info && !levelId && !(info.default_price > 0)) {
      const priced = info.levels.filter((level) => level.price !== null);
      if (priced.length === 1) {
        levelId = String(priced[0].price_level_id);
        setFormValues((previous) => {
          const nextItems = [...previous.items];
          if (!nextItems[index] || nextItems[index].product_id !== productId || nextItems[index].price_level_id) return previous;
          nextItems[index] = { ...nextItems[index], price_level_id: levelId };
          return { ...previous, items: nextItems };
        });
      }
    }
    applySuggestedPrice(index, productId, levelId);
  };

  const handleItemPriceLevelChange = (index, priceLevelId) => {
    updateItem(index, 'price_level_id', priceLevelId);
    applySuggestedPrice(index, formValues.items[index]?.product_id, priceLevelId);
  };

  const addItem = () => {
    setFormValues((previous) => ({ ...previous, items: [...previous.items, { product_id: '', quantity: '1', unit_price: '0', discount_percent: '0', price_level_id: '' }] }));
  };

  const removeItem = (index) => {
    setFormValues((previous) => ({ ...previous, items: previous.items.filter((_, itemIndex) => itemIndex !== index) }));
    // Row errors are keyed by index, which shifts after a removal.
    setFormErrors((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => !key.startsWith('item-'))));
  };

  const validateForm = () => {
    const nextErrors = {};
    if (formType === 'orders') {
      if (!formValues.customer_id) nextErrors.customer_id = 'Customer is required.';
      if (!formValues.items || formValues.items.length === 0) nextErrors.items = 'At least one item is required.';
      const seen = new Set();
      formValues.items.forEach((item, index) => {
        if (!item.product_id) nextErrors[`item-product-${index}`] = 'Product is required.';
        if (!item.quantity || Number(item.quantity) <= 0) nextErrors[`item-quantity-${index}`] = 'Quantity must be greater than 0.';
        if (!item.unit_price || Number(item.unit_price) <= 0) nextErrors[`item-price-${index}`] = 'Price must be greater than 0.';
        if (item.product_id) {
          if (seen.has(item.product_id)) nextErrors[`item-product-${index}`] = 'Duplicate products are not allowed.';
          seen.add(item.product_id);
        }
      });
    } else {
      if (!formValues.customer_id) nextErrors.customer_id = 'Customer is required.';
      if (!formValues.warehouse_id) nextErrors.warehouse_id = 'Warehouse is required.';
      if (!formValues.items || formValues.items.length === 0) nextErrors.items = 'At least one item is required.';
      formValues.items.forEach((item, index) => {
        if (!item.product_id) nextErrors[`item-product-${index}`] = 'Product is required.';
        if (!item.quantity || Number(item.quantity) <= 0) nextErrors[`item-quantity-${index}`] = 'Quantity must be greater than 0.';
        if (!item.unit_price || Number(item.unit_price) <= 0) nextErrors[`item-price-${index}`] = 'Price must be greater than 0.';
      });
      if (formMode === 'create') {
        const paid = Number(formValues.paid_amount || 0);
        const net = invoiceFormNet(formValues);
        if (!Number.isFinite(paid) || paid < 0) nextErrors.paid_amount = 'Paid amount cannot be negative.';
        else if (paid > net + 0.01) nextErrors.paid_amount = `Paid amount cannot be more than the net amount (${formatNumber(net)}).`;
        if (paid > 0 && !formValues.payment_method_id) nextErrors.payment_method_id = 'Choose how it was paid.';
        if (paid > 0 && formValues.route_trip_id && formValues.payment_method_id) {
          const method = paymentMethods.find((m) => String(m.id) === String(formValues.payment_method_id));
          const bagId = tripBagAccountId();
          if (!method?.affects_cash_drawer) {
            if (!formValues.payment_account_id) nextErrors.payment_account_id = `Choose the account the ${method?.name || 'payment'} went into.`;
            else if (bagId && String(formValues.payment_account_id) === bagId) nextErrors.payment_account_id = `${method?.name || 'This payment'} is not cash - it can't go into the vehicle's cash bag.`;
          }
        }
      }
    }
    if (formValues.needs_delivery && !formValues.route_trip_id && !String(formValues.delivery_address || '').trim()) {
      nextErrors.delivery_address = 'Delivery address is required when "Needs delivery" is ticked.';
    }
    // Unit Price is read-only (it comes from the product / price level), so a
    // zero price can't be fixed on this form - say where to fix it instead.
    Object.keys(nextErrors).forEach((key) => {
      if (key.startsWith('item-price-')) {
        const index = Number(key.slice('item-price-'.length));
        if (formValues.items[index]?.product_id) {
          nextErrors[key] = 'No selling price. Set one in Products or Price Levels.';
        }
      }
    });
    const rowErrorCount = Object.keys(nextErrors).filter((key) => key.startsWith('item-')).length;
    if (Object.keys(nextErrors).length > 0) {
      nextErrors.submit = rowErrorCount > 0
        ? 'Some items need attention - see the messages in the Items table below.'
        : 'Please fill in the required fields.';
    }
    return nextErrors;
  };

  const submitForm = async () => {
    const nextErrors = validateForm();
    if (Object.keys(nextErrors).length > 0) {
      setFormErrors(nextErrors);
      scrollFormErrorsIntoView();
      return;
    }

    setSaving(true);
    setSuccess('');
    setError('');
    try {
      const { paid_amount: paidAmount, payment_method_id: paymentMethodId, payment_account_id: paymentAccountId, payment_reference: paymentReference, ...formRest } = formValues;
      const payload = {
        ...formRest,
        customer_id: Number(formValues.customer_id),
        // Sold from a van/motorcycle on a route trip = handed over on the spot.
        needs_delivery: Boolean(formValues.needs_delivery) && !formValues.route_trip_id,
        items: formValues.items.map((item) => ({
          ...item,
          product_id: Number(item.product_id),
          quantity: Number(item.quantity),
          unit_price: Number(item.unit_price),
          discount_percent: Number(item.discount_percent || 0),
        })),
      };

      if (formType === 'orders') {
        if (formMode === 'edit') {
          await updateSaleOrder(token, formValues.id, payload);
          setSuccess('Sale order updated.');
        } else {
          payload.so_number = formValues.so_number || `SO-${Date.now()}`;
          payload.order_date = formValues.order_date || new Date().toISOString().slice(0, 10);
          await createSaleOrder(token, payload);
          setSuccess('Sale order created.');
        }
        await loadOrders();
      } else {
        if (formMode === 'edit') {
          await updateSalesInvoice(token, formValues.id, payload);
          setSuccess('Sales invoice updated.');
        } else {
          payload.invoice_number = formValues.invoice_number || `INV-${Date.now()}`;
          payload.invoice_date = formValues.invoice_date || new Date().toISOString().slice(0, 10);
          payload.discount_amount = Number(formValues.discount_amount || 0);
          payload.tax_amount = Number(formValues.tax_amount || 0);
          const paid = Number(paidAmount || 0);
          if (paid > 0) {
            payload.payment = {
              amount: paid,
              payment_method_id: Number(paymentMethodId),
              account_id: paymentAccountId ? Number(paymentAccountId) : undefined,
              reference_no: paymentReference || undefined,
            };
          }
          const created = await createSalesInvoice(token, payload);
          const statusText = { paid: ' Paid in full.', partial: ' Partly paid.' }[created?.payment_status] || '';
          setSuccess(`Sales invoice created.${statusText}`);
        }
        await loadInvoices();
      }
      setFormOpen(false);
      setFormValues(formType === 'orders' ? emptyOrderForm() : emptyInvoiceForm());
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setFormErrors({ submit: error.message || 'Unable to save record.' });
      scrollFormErrorsIntoView();
    } finally {
      setSaving(false);
    }
  };

  // View details
  const handleView = async (row) => {
    setViewLoading(true);
    setViewRecord(row);
    setViewRecordItems([]);
    setMenuOpenId(null);
    try {
      if (defaultTab === 'orders') {
        const data = await fetchSaleOrderById(token, row.id);
        setViewRecord(data);
        setViewRecordItems(data.items || []);
      } else {
        const data = await fetchSalesInvoiceById(token, row.id);
        setViewRecord(data);
        setViewRecordItems(data.items || []);
      }
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setError(error.message || 'Unable to load details');
    } finally {
      setViewLoading(false);
    }
  };

  // Edit record
  const handleEdit = (row) => {
    setFormType(defaultTab);
    setFormMode('edit');
    setMenuOpenId(null);

    if (defaultTab === 'orders') {
      setFormValues({
        id: row.id,
        so_number: row.so_number || '',
        customer_id: String(row.customer_id || ''),
        salesperson_id: String(row.salesperson_id || ''),
        order_date: row.order_date ? String(row.order_date).slice(0, 10) : '',
        remark: row.remark || '',
        ...deliveryFromRecord(row),
        items: [{ product_id: '', quantity: '1', unit_price: '0', discount_percent: '0', price_level_id: '' }],
      });
      fetchSaleOrderById(token, row.id)
        .then((data) => {
          if (data.items && data.items.length > 0) {
            setFormValues((prev) => ({
              ...prev,
              items: data.items.map((item) => ({
                product_id: String(item.product_id),
                quantity: String(item.quantity),
                unit_price: String(item.unit_price),
                discount_percent: String(item.discount_percent || '0'),
                price_level_id: '',
              })),
            }));
          }
        })
        .catch(() => {});
    } else {
      setFormValues({
        id: row.id,
        invoice_number: row.invoice_number || '',
        so_id: String(row.so_id || ''),
        customer_id: String(row.customer_id || ''),
        salesperson_id: String(row.salesperson_id || ''),
        warehouse_id: String(row.warehouse_id || ''),
        invoice_date: row.invoice_date ? String(row.invoice_date).slice(0, 10) : '',
        remark: row.remark || '',
        ...deliveryFromRecord(row),
        discount_amount: String(row.discount_amount || '0'),
        tax_amount: String(row.tax_amount || '0'),
        items: [{ product_id: '', quantity: '1', unit_price: '0', discount_percent: '0', price_level_id: '' }],
      });
      fetchSalesInvoiceById(token, row.id)
        .then((data) => {
          if (data.items && data.items.length > 0) {
            setFormValues((prev) => ({
              ...prev,
              items: data.items.map((item) => ({
                product_id: String(item.product_id),
                quantity: String(item.quantity),
                unit_price: String(item.unit_price),
                discount_percent: String(item.discount_percent || '0'),
                price_level_id: '',
              })),
            }));
          }
        })
        .catch(() => {});
    }
    setFormErrors({});
    setFormOpen(true);
  };

  // Approve
  const handleApprove = async (row) => {
    setMenuOpenId(null);
    setSaving(true);
    setError('');
    try {
      await updateSaleOrderStatus(token, row.id, 'approved');
      setSuccess('Sale order approved.');
      await loadOrders();
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setError(error.message || 'Unable to approve order');
    } finally {
      setSaving(false);
    }
  };

  // Cancel
  const handleCancel = async (row) => {
    setMenuOpenId(null);
    setSaving(true);
    setError('');
    try {
      await updateSaleOrderStatus(token, row.id, 'cancelled');
      setSuccess('Sale order cancelled.');
      await loadOrders();
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setError(error.message || 'Unable to cancel order');
    } finally {
      setSaving(false);
    }
  };

  // Delete
  const handleDeleteRequest = (row) => {
    setDeleteTarget(row);
    setDeleteError('');
    setMenuOpenId(null);
  };

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return;
    setSaving(true);
    setDeleteError('');
    try {
      if (defaultTab === 'orders') {
        await deleteSaleOrder(token, deleteTarget.id);
        setSuccess('Sale order deleted.');
        await loadOrders();
      } else {
        await deleteSalesInvoice(token, deleteTarget.id);
        setSuccess('Sales invoice deleted.');
        await loadInvoices();
      }
      setDeleteTarget(null);
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      // Keep the dialog open and show the reason inline - it's blocked by design
      // (e.g. payments recorded), not a transient failure.
      setDeleteError(error.message || 'Unable to delete record');
    } finally {
      setSaving(false);
    }
  };

  // Convert to Invoice
  const handleConvert = async (row) => {
    setMenuOpenId(null);
    setSaving(true);
    setError('');
    try {
      const data = await getOrderForInvoiceConversion(token, row.id);
      const orderData = data.order;
      const items = data.items || [];

      setFormType('invoices');
      setFormMode('create');
      setFormValues({
        invoice_number: `INV-${Date.now()}`,
        so_id: String(orderData.id || ''),
        customer_id: String(orderData.customer_id || ''),
        warehouse_id: '',
        invoice_date: new Date().toISOString().slice(0, 10),
        remark: orderData.remark || '',
        ...deliveryFromRecord(orderData),
        discount_amount: '0',
        tax_amount: '0',
        items: items.map((item) => ({
          product_id: String(item.product_id),
          quantity: String(item.quantity),
          unit_price: String(item.unit_price),
          discount_percent: String(item.discount_percent || '0'),
        })),
      });
      setFormErrors({});
      setFormOpen(true);

      setSuccess('Order items loaded for invoice creation. Fill in warehouse and submit.');
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setError(error.message || 'Order cannot be converted. It may not be approved.');
    } finally {
      setSaving(false);
    }
  };

  // Print - uses the given setup if one was explicitly chosen (see the
  // "Print with Page Setup..." picker), otherwise falls back to whichever
  // print page setup is marked default.
  const handlePrint = async (row, setupId) => {
    setMenuOpenId(null);
    setPrintPickerTarget(null);
    const isOrder = defaultTab === 'orders';
    const chosenSetup = setupId ? printSetups.find((s) => String(s.id) === String(setupId)) : defaultPrintSetup;
    try {
      const data = isOrder ? await fetchSaleOrderById(token, row.id) : await fetchSalesInvoiceById(token, row.id);
      const documentNumber = isOrder ? data.so_number : data.invoice_number;

      const items = (data.items || []).map((item) => ({
        name: item.product_name || item.product_code || `Product #${item.product_id}`,
        quantity: item.quantity,
        unitPrice: item.unit_price,
        subtotal: item.subtotal || Number(item.quantity) * Number(item.unit_price),
      }));

      const totals = [
        { label: 'Total Amount', value: data.total_amount },
        { label: 'Discount', value: data.discount_amount },
        ...(!isOrder ? [{ label: 'Tax', value: data.tax_amount }] : []),
        { label: 'Net Amount', value: data.net_amount, emphasize: true },
        ...(!isOrder ? [
          { label: 'Paid', value: data.total_paid || 0 },
          { label: 'Balance', value: Math.max(0, Number(data.net_amount || 0) - Number(data.total_paid || 0)) },
        ] : []),
      ];

      const opened = openPrintDocument({
        documentTypeLabel: isOrder ? 'Sale Order' : 'Sales Invoice',
        documentNumber,
        partyLabel: 'Customer',
        partyName: data.customer_name || '-',
        date: isOrder ? data.order_date : data.invoice_date,
        statusLabel: isOrder ? data.status : data.payment_status,
        extraMeta: !isOrder ? [{ label: 'Warehouse', value: data.warehouse_name }] : [],
        items,
        totals,
        remark: data.remark,
        pageSettings: toPageSettings(chosenSetup),
      });

      if (!opened) {
        setError('Popup blocked. Please allow popups for printing.');
        return;
      }

      logPrintAction(token, {
        target_table: isOrder ? 'sale_orders' : 'sales_invoices',
        target_id: row.id,
        reference: documentNumber,
      });
    } catch (error) {
      if (error.status === 401) {
        onLogout();
        return;
      }
      setError(error.message || 'Unable to print document');
    }
  };

  // Generic action handler
  const handleAction = (action, row) => {
    switch (action) {
      case 'view':
        handleView(row);
        break;
      case 'edit':
        handleEdit(row);
        break;
      case 'approve':
        handleApprove(row);
        break;
      case 'cancel':
        handleCancel(row);
        break;
      case 'delete':
        handleDeleteRequest(row);
        break;
      case 'convert':
        handleConvert(row);
        break;
      case 'print':
        handlePrint(row);
        break;
      case 'print-with-setup':
        setMenuOpenId(null);
        setPrintPickerSetupId(defaultPrintSetup ? String(defaultPrintSetup.id) : '');
        setPrintPickerTarget(row);
        break;
      default:
        break;
    }
  };

  const orderColumns = [
    { key: 'so_number', label: 'SO Number', sortable: true },
    { key: 'customer_name', label: 'Customer' },
    { key: 'order_date', label: 'Order Date' },
    { key: 'total_amount', label: 'Total Amount', align: 'right' },
    { key: 'discount_amount', label: 'Discount', align: 'right' },
    { key: 'net_amount', label: 'Net Amount', align: 'right' },
    { key: 'status', label: 'Status' },
    { key: 'created_by', label: 'Created By' },
  ];

  const invoiceColumns = [
    { key: 'invoice_number', label: 'Invoice Number', sortable: true },
    { key: 'customer_name', label: 'Customer' },
    { key: 'warehouse_name', label: 'Warehouse' },
    { key: 'invoice_date', label: 'Invoice Date' },
    { key: 'total_amount', label: 'Total', align: 'right' },
    { key: 'discount_amount', label: 'Discount', align: 'right' },
    { key: 'tax_amount', label: 'Tax', align: 'right' },
    { key: 'net_amount', label: 'Net', align: 'right' },
    { key: 'payment_status', label: 'Payment Status' },
    { key: 'payment_progress', label: 'Payment Progress' },
    { key: 'balance_due', label: 'Balance Due', align: 'right' },
  ];

  const renderOrderCell = (row, column) => {
    if (column.key === 'status') {
      return <StatusBadge value={row.status || '-'} />;
    }
    if (column.key === 'total_amount' || column.key === 'discount_amount' || column.key === 'net_amount') {
      return formatNumber(row[column.key]);
    }
    if (column.key === 'order_date') {
      return formatDate(row.order_date);
    }
    if (column.key === 'created_by') {
      // Name from the list query; the bare id is only a fallback.
      return row.created_by_name || row.created_by || '-';
    }
    return row[column.key] ?? '-';
  };

  const renderInvoiceCell = (row, column) => {
    if (column.key === 'payment_status') {
      return <StatusBadge value={row.payment_status || '-'} />;
    }
    if (column.key === 'total_amount' || column.key === 'discount_amount' || column.key === 'tax_amount' || column.key === 'net_amount') {
      return formatNumber(row[column.key]);
    }
    if (column.key === 'invoice_date') {
      return formatDate(row.invoice_date);
    }
    if (column.key === 'payment_progress' || column.key === 'balance_due') {
      // What's actually still owed is net_amount minus any sales returns
      // filed against this invoice - a return credits down what's owed the
      // same way a payment does, so it must reduce the base the progress
      // bar/balance are measured against, not just net_amount alone.
      const payableAmount = Math.max(0, Number(row.net_amount || 0) - Number(row.total_returned || 0));
      const totalPaid = Number(row.total_paid || 0);
      if (column.key === 'payment_progress') {
        const percent = payableAmount > 0 ? Math.min(100, (totalPaid / payableAmount) * 100) : 100;
        return <PaymentProgressBar percent={percent} />;
      }
      const remaining = Math.max(0, payableAmount - totalPaid);
      return <BalanceDuePill value={formatNumber(remaining)} due={remaining > 0} />;
    }
    return row[column.key] ?? '-';
  };

  const selectedProducts = useMemo(() => products.reduce((accumulator, product) => {
    accumulator[product.id] = product;
    return accumulator;
  }, {}), [products]);

  const productOptions = useMemo(() => products.map(toProductOption), [products]);

  // Option lists for the searchable dropdowns in the order/invoice form.
  // Values are strings so they compare cleanly with formValues (ids arrive
  // as strings from edit/convert flows). The "Unassigned"/"Default" entries
  // let the user clear an optional field from inside the dropdown.
  const customerOptions = useMemo(
    () => customers.map((customer) => ({
      value: String(customer.id),
      label: customer.phone ? `${customer.name} (${customer.phone})` : customer.name,
    })),
    [customers]
  );
  const salespersonOptions = useMemo(
    () => [{ value: '', label: 'Unassigned' }, ...salespeople.map((user) => ({ value: String(user.id), label: user.full_name || user.username }))],
    [salespeople]
  );
  const warehouseOptions = useMemo(
    () => warehouses.map((warehouse) => ({ value: String(warehouse.id), label: warehouse.name })),
    [warehouses]
  );
  const tripOptions = useMemo(
    () => [{ value: '', label: 'None (shop / office sale)' }, ...openTrips.map((trip) => ({
      value: String(trip.id),
      label: `${trip.vehicle_name} - ${trip.salesperson_name || 'no salesperson'} (${trip.trip_number})`,
    }))],
    [openTrips]
  );
  const priceLevelOptions = useMemo(
    () => [{ value: '', label: 'Default' }, ...priceLevels.map((level) => ({ value: String(level.id), label: level.name }))],
    [priceLevels]
  );
  // Same options with this line's product prices, e.g. "Downtown - 1,500",
  // "SR - no price", so the user sees which level actually has a price.
  const priceLevelOptionsFor = (productId) => {
    const info = productId ? salePrices[String(productId)] : null;
    if (!info) return priceLevelOptions;
    const priceText = (price) => (price !== null && price > 0 ? formatNumber(price) : 'no price');
    const byLevel = new Map(info.levels.map((level) => [String(level.price_level_id), level.price]));
    return priceLevelOptions.map((option) => ({
      ...option,
      label: `${option.label} - ${priceText(option.value === '' ? info.default_price : (byLevel.has(option.value) ? byLevel.get(option.value) : null))}`,
    }));
  };

  // Quick "New customer" from inside the order/invoice form, so staff don't
  // have to leave a half-filled invoice to add a walk-in customer.
  const canCreateCustomers = hasPermission('manage_customers');
  const emptyQuickCustomer = { name: '', township_id: '', phone: '', customer_type: '', address: '' };
  const [quickCustomerOpen, setQuickCustomerOpen] = useState(false);
  const [quickCustomer, setQuickCustomer] = useState(emptyQuickCustomer);
  const [quickCustomerErrors, setQuickCustomerErrors] = useState({});
  const [quickCustomerSaving, setQuickCustomerSaving] = useState(false);

  const openQuickCustomer = () => {
    setQuickCustomer(emptyQuickCustomer);
    setQuickCustomerErrors({});
    setQuickCustomerOpen(true);
  };

  const saveQuickCustomer = async () => {
    const name = quickCustomer.name.trim();
    const errors = {};
    if (!name) errors.name = 'Name is required.';
    // Township is required for every customer (market analysis, migration 039).
    if (!quickCustomer.township_id) errors.township_id = 'Township is required.';
    if (Object.keys(errors).length > 0) {
      setQuickCustomerErrors(errors);
      return;
    }
    const payload = { name, township_id: Number(quickCustomer.township_id) };
    ['phone', 'customer_type', 'address'].forEach((key) => {
      const value = quickCustomer[key].trim();
      if (value) payload[key] = value;
    });
    setQuickCustomerSaving(true);
    try {
      const created = await createCustomer(token, payload);
      setCustomers((previous) => [...previous, created].sort((a, b) => String(a.name).localeCompare(String(b.name))));
      setFormValues((previous) => ({ ...previous, customer_id: String(created.id) }));
      setFormErrors((previous) => ({ ...previous, customer_id: undefined }));
      setQuickCustomerOpen(false);
    } catch (error) {
      if (error.status === 401) {
        onLogout?.();
        return;
      }
      setQuickCustomerErrors({ submit: error.message || 'Could not create the customer.' });
    } finally {
      setQuickCustomerSaving(false);
    }
  };

  const renderForm = () => {
    const isOrder = formType === 'orders';
    const summaryTotal = (formValues.items || []).reduce((sum, item) => sum + (Number(item.quantity || 0) * Number(item.unit_price || 0) * (1 - Number(item.discount_percent || 0) / 100)), 0);
    const discount = Number(formValues.discount_amount || 0);
    const tax = Number(formValues.tax_amount || 0);

    const setFormField = (key, value) => setFormValues((previous) => ({ ...previous, [key]: value }));

    // Paid amount (cash down or credit) - new invoices, including route-trip sales.
    const showCashDown = !isOrder && formMode === 'create';
    const formNet = invoiceFormNet(formValues);
    const paidNow = Number(formValues.paid_amount || 0);
    const cashDownSection = showCashDown ? (
      <>
        <div className="procurement-summary-row procurement-summary-edit">
          <span>Paid Amount</span>
          <div className="summary-input-group">
            <input
              type="number"
              min="0"
              step="0.01"
              className="summary-input"
              value={formValues.paid_amount || ''}
              onChange={(e) => setFormField('paid_amount', e.target.value)}
              placeholder="0 = credit"
            />
            <button type="button" className="master-button master-button-secondary" onClick={() => setFormField('paid_amount', String(formNet))} disabled={formNet <= 0}>
              Full
            </button>
          </div>
        </div>
        {formErrors.paid_amount ? <div className="field-error">{formErrors.paid_amount}</div> : null}
        <div className="procurement-summary-row">
          <span>{paidNow > 0 ? 'Balance' : 'Balance (credit)'}</span>
          <strong>{formatNumber(Math.max(0, formNet - paidNow))}</strong>
        </div>
      </>
    ) : null;
    const cashDownDetails = showCashDown && paidNow > 0 ? (
      <div className="form-grid">
        <div className="form-field">
          <label>Paid by *</label>
          <SearchableSelect
            value={formValues.payment_method_id}
            onChange={(value) => {
              // Route trip: cash goes into the van's bag; any other method must
              // go to its own account (the bag only holds cash).
              const method = paymentMethods.find((m) => String(m.id) === String(value));
              const bagId = tripBagAccountId();
              setFormValues((previous) => {
                let accountId = previous.payment_account_id;
                if (bagId && method?.affects_cash_drawer) accountId = bagId;
                else if (bagId && String(accountId) === bagId) accountId = '';
                return { ...previous, payment_method_id: value, payment_account_id: accountId };
              });
            }}
            options={paymentMethods.filter((method) => method.is_active !== false && method.code !== 'SUPPLIER_DEPOSIT').map((method) => ({ value: String(method.id), label: method.name }))}
            placeholder="Select method"
          />
          {formErrors.payment_method_id ? <div className="field-error">{formErrors.payment_method_id}</div> : null}
        </div>
        <div className="form-field">
          <label>Into account</label>
          <SearchableSelect
            value={formValues.payment_account_id}
            onChange={(value) => setFormField('payment_account_id', value)}
            options={accounts.map((account) => ({ value: String(account.id), label: account.name }))}
            placeholder="Select account"
            allowEmpty
          />
          {formErrors.payment_account_id ? <div className="field-error">{formErrors.payment_account_id}</div> : null}
          {formValues.route_trip_id ? <span className="field-hint">Cash goes into the vehicle's cash bag (counted at settlement). KPay / bank: choose that account.</span> : null}
        </div>
        <div className="form-field">
          <label>Reference No.</label>
          <input type="text" value={formValues.payment_reference || ''} onChange={(e) => setFormField('payment_reference', e.target.value)} placeholder="e.g. KPay transaction no." />
        </div>
      </div>
    ) : null;

    const customerContact = (customerId) => {
      const customer = customers.find((c) => String(c.id) === String(customerId));
      return { address: customer?.address || '', phone: customer?.phone || '' };
    };

    // Changing the customer while "Needs delivery" is ticked swaps in the new
    // customer's address/phone - unless the user already typed their own.
    const changeCustomer = (value) => setFormValues((previous) => {
      const next = { ...previous, customer_id: value };
      if (previous.needs_delivery) {
        const before = customerContact(previous.customer_id);
        const after = customerContact(value);
        if (!previous.delivery_address || previous.delivery_address === before.address) next.delivery_address = after.address;
        if (!previous.delivery_phone || previous.delivery_phone === before.phone) next.delivery_phone = after.phone;
      }
      return next;
    });

    const toggleNeedsDelivery = (checked) => {
      setFormValues((previous) => {
        if (!checked) return { ...previous, needs_delivery: false };
        const contact = customerContact(previous.customer_id);
        return {
          ...previous,
          needs_delivery: true,
          delivery_address: previous.delivery_address || contact.address,
          delivery_phone: previous.delivery_phone || contact.phone,
        };
      });
      setFormErrors((previous) => ({ ...previous, delivery_address: undefined }));
    };

    // Hidden for route-trip sales: those are handed over from the vehicle.
    const deliveryFields = formValues.route_trip_id ? null : (
      // Half width, so it sits in the free cell beside Remark instead of
      // dropping to its own row under it.
      <div className="form-field delivery-fields">
        <label className="checkbox-field" htmlFor="needs-delivery">
          <input id="needs-delivery" type="checkbox" checked={Boolean(formValues.needs_delivery)} onChange={(e) => toggleNeedsDelivery(e.target.checked)} />
          <span>Needs delivery</span>
        </label>
        {formValues.needs_delivery ? (
          <div className="delivery-fields-grid">
            <div className="form-field">
              <label htmlFor="delivery-address">Delivery Address *</label>
              <textarea
                id="delivery-address"
                rows={2}
                value={formValues.delivery_address || ''}
                placeholder="Where should the goods go?"
                aria-invalid={Boolean(formErrors.delivery_address)}
                onChange={(e) => {
                  setFormField('delivery_address', e.target.value);
                  if (formErrors.delivery_address) setFormErrors((previous) => ({ ...previous, delivery_address: undefined }));
                }}
              />
              {formErrors.delivery_address
                ? <span className="field-error">{formErrors.delivery_address}</span>
                : <span className="field-hint">Filled in from the customer. Changing it here does not change the customer.</span>}
            </div>
            <div className="form-field">
              <label htmlFor="delivery-phone">Contact Phone</label>
              <input id="delivery-phone" type="text" value={formValues.delivery_phone || ''} placeholder="Optional" onChange={(e) => setFormField('delivery_phone', e.target.value)} />
            </div>
          </div>
        ) : null}
      </div>
    );

    const customerField = (
      <div className="form-field">
        <label>Customer *</label>
        <div className="field-with-action">
          <SearchableSelect
            value={formValues.customer_id == null ? '' : String(formValues.customer_id)}
            onChange={changeCustomer}
            options={customerOptions}
            placeholder="Select customer"
            searchPlaceholder="Search name or phone..."
          />
          {canCreateCustomers ? (
            <button type="button" className="master-button master-button-secondary field-action-button" onClick={openQuickCustomer} title="Create a new customer">
              <PlusIcon className="button-icon" />
              New
            </button>
          ) : null}
        </div>
        <span className="field-error">{formErrors.customer_id || ' '}</span>
      </div>
    );

    const salespersonField = (
      <FormField
        field={{ key: 'salesperson_id', label: 'Salesperson', type: 'searchable-select', placeholder: 'Unassigned', searchPlaceholder: 'Search salespeople...' }}
        value={formValues.salesperson_id == null ? '' : String(formValues.salesperson_id)}
        error={formErrors.salesperson_id}
        onChange={setFormField}
        options={salespersonOptions}
      />
    );

    const closeFormModal = () => {
      setFormOpen(false);
      if (formType === 'orders') {
        loadOrders();
      } else {
        loadInvoices();
      }
    };

    return (
      <>
      <MasterModal
        size="full"
        title={formMode === 'edit' ? `Edit ${isOrder ? 'Sale Order' : 'Sales Invoice'}` : (isOrder ? 'New Sale Order' : 'New Sales Invoice')}
        description={formMode === 'edit' ? `Update the ${isOrder ? 'sale order' : 'sales invoice'} details.` : (isOrder ? 'Create a sale order and assign items.' : 'Create a sales invoice and ship inventory.')}
        onClose={closeFormModal}
        footer={(
          <>
            <button type="button" className="master-button master-button-secondary" onClick={closeFormModal}>
              Cancel
            </button>
            <button type="button" className="master-button master-button-primary" onClick={submitForm} disabled={saving}>
              {saving ? 'Saving...' : (formMode === 'edit' ? 'Update' : 'Save')}
            </button>
          </>
        )}
      >
        <div className="procurement-shell" ref={formTopRef}>
          {formErrors.submit ? <div className="status-banner status-banner-error" role="alert">{formErrors.submit}</div> : null}
          <div className="procurement-grid sales-form-grid">
            {isOrder ? (
              <>
                <FormField field={{ key: 'so_number', label: 'SO Number', type: 'text', readOnly: true }} value={formValues.so_number || ''} error={formErrors.so_number} onChange={() => {}} />
                {customerField}
                {salespersonField}
                <FormField field={{ key: 'order_date', label: 'Order Date', type: 'date' }} value={formValues.order_date} error={formErrors.order_date} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} />
                <div className="sales-remark-cell"><FormField field={{ key: 'remark', label: 'Remark', type: 'textarea' }} value={formValues.remark} error={formErrors.remark} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} /></div>
                {deliveryFields}
              </>
            ) : (
              <>
                <FormField field={{ key: 'invoice_number', label: 'Invoice Number', type: 'text', readOnly: true }} value={formValues.invoice_number || ''} error={formErrors.invoice_number} onChange={() => {}} />
                {formMode !== 'edit' && openTrips.length > 0 ? (
                  <div className="form-field">
                    <label>Route Trip (van / motorcycle)</label>
                    <SearchableSelect
                      value={formValues.route_trip_id ? String(formValues.route_trip_id) : ''}
                      onChange={(value) => {
                        const trip = openTrips.find((t) => String(t.id) === String(value));
                        setFormValues((previous) => ({ ...previous, ...(trip ? tripFormValues(trip) : { route_trip_id: '' }) }));
                      }}
                      options={tripOptions}
                      placeholder="None (shop / office sale)"
                      searchPlaceholder="Search trips..."
                    />
                    <span className="field-hint">{formValues.route_trip_id ? "Sells from the vehicle's stock. Take cash into the vehicle's cash bag." : 'Pick a trip when selling from a van or motorcycle.'}</span>
                  </div>
                ) : null}
                {customerField}
                {salespersonField}
                <FormField field={{ key: 'warehouse_id', label: 'Warehouse', type: 'searchable-select', required: true, placeholder: 'Select warehouse', searchPlaceholder: 'Search warehouses...' }} value={formValues.warehouse_id == null ? '' : String(formValues.warehouse_id)} error={formErrors.warehouse_id} onChange={setFormField} options={warehouseOptions} />
                <FormField field={{ key: 'invoice_date', label: 'Invoice Date', type: 'date' }} value={formValues.invoice_date} error={formErrors.invoice_date} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} />
                <div className="sales-remark-cell"><FormField field={{ key: 'remark', label: 'Remark', type: 'textarea' }} value={formValues.remark} error={formErrors.remark} onChange={(key, value) => setFormValues((previous) => ({ ...previous, [key]: value }))} /></div>
                {deliveryFields}
              </>
            )}
          </div>

          <div className="procurement-card">
            <div className="procurement-toolbar">
              <strong>Items</strong>
              <AppButton variant="secondary" onClick={addItem}>Add Item</AppButton>
            </div>
            {formErrors.items ? <div className="status-banner status-banner-error">{formErrors.items}</div> : null}
            <table className="procurement-items-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Price Level</th>
                  <th>Quantity</th>
                  <th>Unit Price</th>
                  <th>Discount %</th>
                  <th>Subtotal</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {(formValues.items || []).map((item, index) => {
                  const product = selectedProducts[item.product_id];
                  const subtotal = Number(item.quantity || 0) * Number(item.unit_price || 0) * (1 - Number(item.discount_percent || 0) / 100);
                  return (
                    <tr key={`${index}-${item.product_id}`}>
                      <td data-label="Product">
                        <SearchableSelect
                          value={item.product_id || ''}
                          onChange={(newValue) => handleItemProductChange(index, newValue)}
                          options={productOptions}
                          placeholder="Select product"
                          searchPlaceholder="Search name, barcode or stock code..."
                        />
                        {product ? <div className="field-hint">{product.name}</div> : null}
                        {formErrors[`item-product-${index}`] ? <div className="item-error">{formErrors[`item-product-${index}`]}</div> : null}
                      </td>
                      <td data-label="Price Level" style={{ minWidth: '160px' }}>
                        <SearchableSelect
                          value={item.price_level_id ? String(item.price_level_id) : ''}
                          onChange={(newValue) => handleItemPriceLevelChange(index, newValue)}
                          options={priceLevelOptionsFor(item.product_id)}
                          placeholder="Default"
                          searchPlaceholder="Search price levels..."
                        />
                      </td>
                      <td data-label="Quantity">
                        <input type="number" min="1" value={item.quantity || ''} onChange={(event) => updateItem(index, 'quantity', event.target.value)} aria-invalid={Boolean(formErrors[`item-quantity-${index}`])} />
                        {formErrors[`item-quantity-${index}`] ? <div className="item-error">{formErrors[`item-quantity-${index}`]}</div> : null}
                      </td>
                      <td data-label="Unit Price">
                        <input type="number" min="1" step="0.01" value={item.unit_price || ''} disabled title="Set by the selected price level (or the product's default price)" aria-invalid={Boolean(formErrors[`item-price-${index}`])} />
                        {formErrors[`item-price-${index}`] ? <div className="item-error">{formErrors[`item-price-${index}`]}</div> : null}
                      </td>
                      <td data-label="Discount %">
                        <input type="number" min="0" max="100" step="0.01" value={item.discount_percent || '0'} onChange={(event) => updateItem(index, 'discount_percent', event.target.value)} />
                      </td>
                      <td data-label="Subtotal" className="item-subtotal">{formatNumber(subtotal)}</td>
                      <td data-label="">
                        <button type="button" className="item-remove-btn" onClick={() => removeItem(index)} title="Remove item">
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M18 6L6 18M6 6l12 12" />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="procurement-summary">
            <div className="procurement-summary-row"><span>Subtotal</span><strong>{formatNumber(summaryTotal)}</strong></div>
            {isOrder ? null : (
              <>
                <div className="procurement-summary-row procurement-summary-edit">
                  <span>Discount</span>
                  <div className="summary-input-group">
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      className="summary-input"
                      value={formValues.discount_amount || '0'}
                      onChange={(e) => setFormValues((prev) => ({ ...prev, discount_amount: e.target.value }))}
                      placeholder="0.00"
                    />
                  </div>
                </div>
                <div className="procurement-summary-row procurement-summary-edit">
                  <span>Tax</span>
                  <div className="summary-input-group">
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      className="summary-input"
                      value={formValues.tax_amount || '0'}
                      onChange={(e) => setFormValues((prev) => ({ ...prev, tax_amount: e.target.value }))}
                      placeholder="0.00"
                    />
                  </div>
                </div>
              </>
            )}
            <div className="procurement-summary-row procurement-summary-net">
              <span>Net Amount</span>
              <strong>{formatNumber(isOrder ? summaryTotal : summaryTotal - discount + tax)}</strong>
            </div>
            {cashDownSection}
          </div>
          {cashDownDetails}
        </div>
      </MasterModal>
      {quickCustomerOpen ? (
        <MasterModal
          title="New Customer"
          description="Add a customer and select it on this form. Other details can be filled in later under Customers."
          onClose={() => !quickCustomerSaving && setQuickCustomerOpen(false)}
          footer={(
            <>
              <button type="button" className="master-button master-button-secondary" onClick={() => setQuickCustomerOpen(false)} disabled={quickCustomerSaving}>
                Cancel
              </button>
              <button type="button" className="master-button master-button-primary" onClick={saveQuickCustomer} disabled={quickCustomerSaving}>
                {quickCustomerSaving ? 'Saving...' : 'Save Customer'}
              </button>
            </>
          )}
        >
          <form
            className="form-grid"
            onSubmit={(event) => {
              event.preventDefault();
              saveQuickCustomer();
            }}
          >
            {quickCustomerErrors.submit ? <div className="status-banner status-banner-error form-field-full">{quickCustomerErrors.submit}</div> : null}
            {[
              { key: 'name', label: 'Name', type: 'text', required: true, placeholder: 'Customer name' },
              { key: 'township_id', label: 'Township', type: 'searchable-select', required: true, placeholder: 'Select township (city, division)', searchPlaceholder: 'Search township or city...' },
              { key: 'phone', label: 'Phone', type: 'text', placeholder: 'Optional phone number' },
              { key: 'customer_type', label: 'Customer Type', type: 'text', placeholder: 'Retail, wholesale...' },
              { key: 'address', label: 'Address', type: 'textarea', rows: 2, span: 2, placeholder: 'Optional address' },
            ].map((field) => (
              <FormField
                key={field.key}
                field={{ ...field, key: `quick_customer_${field.key}` }}
                value={quickCustomer[field.key]}
                error={quickCustomerErrors[field.key]}
                options={field.key === 'township_id' ? (areaOptions.townships || []).map((t) => ({ value: String(t.id), label: t.full_name || t.name })) : undefined}
                onChange={(_, value) => setQuickCustomer((previous) => ({ ...previous, [field.key]: value }))}
              />
            ))}
            <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
          </form>
        </MasterModal>
      ) : null}
      </>
    );
  };

  // Load payment methods and accounts
  const loadPaymentLookups = async () => {
    try {
      const [methods, accountsList] = await Promise.all([
        fetchPaymentMethods(token),
        fetchAccounts(token),
      ]);
      setPaymentMethods(methods);
      setAccounts(accountsList);
    } catch {
      // ignore
    }
  };

  // Load payments for an invoice
  const loadInvoicePayments = async (invoiceId) => {
    try {
      const response = await fetchPayments(token, { search: '', transaction_type: 'sale', transaction_id: String(invoiceId) });
      setPayments(response.data || []);
    } catch {
      setPayments([]);
    }
  };

  // Loads payment lookups + history whenever an invoice is opened in the view modal.
  useEffect(() => {
    if (viewRecord && defaultTab === 'invoices') {
      loadPaymentLookups();
      loadInvoicePayments(viewRecord.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewRecord, defaultTab]);

  // A receipt on an invoice whose route trip is still out goes into that
  // vehicle's cash bag by default (it's settled in the evening).
  useEffect(() => {
    if (!viewRecord?.route_trip_id) return;
    const trip = openTrips.find((t) => Number(t.id) === Number(viewRecord.route_trip_id));
    if (trip) setPaymentForm((previous) => (previous.account_id ? previous : { ...previous, account_id: String(trip.cash_account_id) }));
  }, [viewRecord?.id, viewRecord?.route_trip_id, openTrips]);

  // View Modal
  const renderViewModal = () => {
    if (!viewRecord) return null;
    const isOrder = defaultTab === 'orders';

    // Record payment
    const handleRecordPayment = async () => {
      if (!viewRecord || !paymentForm.payment_method_id || !paymentForm.amount) {
        setPaymentError('Payment method and amount are required.');
        return;
      }

      const amountValue = Number(paymentForm.amount);
      if (!Number.isFinite(amountValue) || amountValue <= 0) {
        setPaymentError('Payment amount must be greater than zero.');
        return;
      }
      if (amountValue > remaining + 0.01) {
        setPaymentError(`Payment cannot exceed the remaining balance of ${formatNumber(remaining)}.`);
        return;
      }

      setPaymentLoading(true);
      setPaymentError('');
      setPaymentSuccess('');
      try {
        await createPayment(token, {
          transaction_type: 'sale',
          transaction_id: viewRecord.id,
          payment_method_id: Number(paymentForm.payment_method_id),
          amount: Number(paymentForm.amount),
          payment_date: paymentForm.payment_date,
          reference_no: paymentForm.reference_no,
          bank_name: paymentForm.bank_name,
          note: paymentForm.note,
          account_id: paymentForm.account_id ? Number(paymentForm.account_id) : undefined,
        });

        setPaymentSuccess('Payment recorded successfully.');
        setPaymentForm({ payment_method_id: '', amount: '', payment_date: today(), reference_no: '', bank_name: '', note: '', account_id: '' });
        await loadInvoicePayments(viewRecord.id);
        const updated = await fetchSalesInvoiceById(token, viewRecord.id);
        setViewRecord(updated);
        // Keep the invoices table in sync so payment_status doesn't look stale after closing the dialog.
        await loadInvoices();
      } catch (error) {
        setPaymentError(error.message || 'Unable to record payment.');
      } finally {
        setPaymentLoading(false);
      }
    };

    const handleDeletePaymentRequest = (payment) => {
      setPaymentDeleteTarget(payment);
      setPaymentDeleteError('');
    };

    const handleEditPaymentRequest = (payment) => {
      setPaymentEditTarget(payment);
      setPaymentEditForm({
        payment_method_id: payment.payment_method_id ? String(payment.payment_method_id) : '',
        amount: String(payment.amount),
        payment_date: payment.payment_date ? String(payment.payment_date).slice(0, 10) : today(),
        reference_no: payment.reference_no || '',
        bank_name: payment.bank_name || '',
        note: payment.note || '',
        account_id: payment.account_id ? String(payment.account_id) : '',
      });
      setPaymentEditError('');
    };

    const handleEditPaymentSave = async () => {
      if (!paymentEditTarget || !paymentEditForm) return;
      if (!paymentEditForm.payment_method_id || !paymentEditForm.amount) {
        setPaymentEditError('Payment method and amount are required.');
        return;
      }
      setPaymentEditLoading(true);
      setPaymentEditError('');
      try {
        await updatePayment(token, paymentEditTarget.id, {
          payment_method_id: Number(paymentEditForm.payment_method_id),
          amount: Number(paymentEditForm.amount),
          payment_date: paymentEditForm.payment_date,
          reference_no: paymentEditForm.reference_no,
          bank_name: paymentEditForm.bank_name,
          note: paymentEditForm.note,
          account_id: paymentEditForm.account_id ? Number(paymentEditForm.account_id) : undefined,
        });
        setPaymentEditTarget(null);
        setPaymentEditForm(null);
        setPaymentSuccess('Payment updated.');
        await loadInvoicePayments(viewRecord.id);
        const updated = await fetchSalesInvoiceById(token, viewRecord.id);
        setViewRecord(updated);
        await loadInvoices();
      } catch (error) {
        if (error.status === 401) {
          onLogout();
          return;
        }
        setPaymentEditError(error.message || 'Unable to update payment.');
      } finally {
        setPaymentEditLoading(false);
      }
    };

    const handleDeletePaymentConfirm = async () => {
      if (!paymentDeleteTarget) return;
      setPaymentDeleteLoading(true);
      setPaymentDeleteError('');
      try {
        await deletePayment(token, paymentDeleteTarget.id);
        setPaymentDeleteTarget(null);
        setPaymentSuccess('Payment deleted.');
        await loadInvoicePayments(viewRecord.id);
        const updated = await fetchSalesInvoiceById(token, viewRecord.id);
        setViewRecord(updated);
        // Keep the invoices table in sync so payment_status doesn't look stale after closing the dialog.
        await loadInvoices();
      } catch (error) {
        if (error.status === 401) {
          onLogout();
          return;
        }
        setPaymentDeleteError(error.message || 'Unable to delete payment.');
      } finally {
        setPaymentDeleteLoading(false);
      }
    };

    // Closing the view popup always refreshes the underlying list, so the table
    // never shows stale data regardless of what happened while the popup was open.
    const closeViewModal = () => {
      setViewRecord(null);
      if (defaultTab === 'orders') {
        loadOrders();
      } else {
        loadInvoices();
      }
    };

    const totalPaid = (payments || []).reduce((sum, p) => sum + Number(p.amount || 0), 0);
    const netAmount = Number(viewRecord.net_amount || 0);
    const remaining = netAmount - totalPaid;
    const paidPercent = netAmount > 0 ? Math.min(100, (totalPaid / netAmount) * 100) : 0;
    const remainingTone = remaining <= 0 ? 'success' : totalPaid > 0 ? 'warning' : 'danger';

    return (
      <>
      <MasterModal
        size="wide"
        title={isOrder ? `Sale Order: ${viewRecord.so_number}` : `Sales Invoice: ${viewRecord.invoice_number}`}
        description={`Customer: ${viewRecord.customer_name || '-'}`}
        onClose={closeViewModal}
        footer={(
          <button type="button" className="master-button master-button-secondary" onClick={closeViewModal}>
            Close
          </button>
        )}
      >
        {viewLoading ? (
          <div className="status-banner">Loading...</div>
        ) : (
          <div className="procurement-shell">
            <div className="record-summary-header">
              <div className="record-summary-meta">
                {isOrder ? <StatusBadge value={viewRecord.status} /> : <StatusBadge value={viewRecord.payment_status} />}
                <span className="record-summary-date">{formatDate(isOrder ? viewRecord.order_date : viewRecord.invoice_date)}</span>
              </div>
              <div className="record-summary-amount">
                <span className="record-summary-amount-label">Net amount</span>
                <strong className="record-summary-amount-value">{formatNumber(viewRecord.net_amount)}</strong>
              </div>
            </div>

            <div className="detail-grid">
              {!isOrder && (
                <div className="detail-item">
                  <span className="detail-label">Warehouse</span>
                  <span className="detail-value">{viewRecord.warehouse_name || '-'}</span>
                </div>
              )}
              <div className="detail-item">
                <span className="detail-label">Total amount</span>
                <span className="detail-value">{formatNumber(viewRecord.total_amount)}</span>
              </div>
              {!isOrder && (
                <div className="detail-item">
                  <span className="detail-label">Discount</span>
                  <span className="detail-value">{formatNumber(viewRecord.discount_amount)}</span>
                </div>
              )}
              {!isOrder && (
                <div className="detail-item">
                  <span className="detail-label">Tax</span>
                  <span className="detail-value">{formatNumber(viewRecord.tax_amount)}</span>
                </div>
              )}
              {viewRecord.created_by_name && (
                <div className="detail-item">
                  <span className="detail-label">Created by</span>
                  <span className="detail-value">{viewRecord.created_by_name}</span>
                </div>
              )}
              <div className="detail-item">
                <span className="detail-label">Created at</span>
                <span className="detail-value">{formatDateTime(viewRecord.created_at)}</span>
              </div>
              <div className="detail-item detail-item-full">
                <span className="detail-label">Delivery</span>
                <span className="detail-value">
                  {viewRecord.needs_delivery
                    ? `${viewRecord.delivery_address || '-'}${viewRecord.delivery_phone ? ` (Phone: ${viewRecord.delivery_phone})` : ''}`
                    : 'Not needed'}
                </span>
              </div>
              {viewRecord.remark && (
                <div className="detail-item detail-item-full">
                  <span className="detail-label">Remark</span>
                  <span className="detail-value">{viewRecord.remark}</span>
                </div>
              )}
            </div>

            {viewRecordItems.length > 0 ? (
              <div className="procurement-card" style={{ marginTop: '1rem' }}>
                <strong>Items</strong>
                <table className="procurement-items-table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Quantity</th>
                      <th>Unit Price</th>
                      <th>Discount %</th>
                      <th>Subtotal</th>
                    </tr>
                  </thead>
                  <tbody>
                    {viewRecordItems.map((item, idx) => (
                      <tr key={item.id || idx}>
                        <td>{item.product_name || item.product_code || `Product #${item.product_id}`}</td>
                        <td>{formatNumber(item.quantity)}</td>
                        <td>{formatNumber(item.unit_price)}</td>
                        <td>{formatNumber(item.discount_percent || 0)}</td>
                        <td>{formatNumber(item.subtotal || (item.quantity * item.unit_price * (1 - Number(item.discount_percent || 0) / 100)))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {!isOrder && (
              <div className="procurement-card" style={{ marginTop: '1rem' }}>
                <div className="procurement-toolbar">
                  <strong>Payments</strong>
                </div>

                <div className="stat-tile-row">
                  <StatTile label="Invoice total" value={formatNumber(viewRecord.net_amount)} />
                  <StatTile label="Total paid" value={formatNumber(totalPaid)} />
                  <StatTile label="Remaining balance" value={formatNumber(Math.max(remaining, 0))} tone={remainingTone} />
                </div>
                <ProgressMeter
                  percent={paidPercent}
                  tone={remaining <= 0 ? 'success' : 'accent'}
                  caption={`${Math.round(paidPercent)}% paid`}
                />

                {payments.length > 0 ? (
                  <table className="procurement-items-table" style={{ marginTop: '16px' }}>
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th>Method</th>
                        <th>Account</th>
                        <th>Amount</th>
                        <th>Reference</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((payment) => (
                        <tr key={payment.id}>
                          <td>{formatDate(payment.payment_date)}</td>
                          <td>{payment.method_name || '-'}</td>
                          <td>{payment.account_name || '-'}</td>
                          <td>{formatNumber(payment.amount)}</td>
                          <td>{payment.reference_no || '-'}</td>
                          <td>
                            {canEditPayments ? (
                              <button type="button" className="item-remove-btn" title="Edit payment" onClick={() => handleEditPaymentRequest(payment)}>
                                <PencilIcon />
                              </button>
                            ) : null}
                            {canDeletePayments ? (
                              <button type="button" className="item-remove-btn" title="Delete payment" onClick={() => handleDeletePaymentRequest(payment)}>
                                <TrashIcon />
                              </button>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="payment-history-empty">No payments recorded yet.</p>
                )}

                {remaining > 0 && !canReceivePayments ? (
                  <div className="field-hint" style={{ marginTop: 12 }}>
                    Balance due {formatNumber(remaining)}. A user with the "Receive customer payments" permission can record the payment.
                  </div>
                ) : remaining > 0 ? (
                  <div className="payment-form-card">
                    <h4 className="payment-form-header">Record customer receipt</h4>
                    {paymentError ? <div className="status-banner status-banner-error">{paymentError}</div> : null}
                    {paymentSuccess ? (
                      <div className="status-banner status-banner-success">
                        <span>{paymentSuccess}</span>
                        <button type="button" className="status-banner-close" aria-label="Dismiss" onClick={() => setPaymentSuccess('')}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
                        </button>
                      </div>
                    ) : null}
                    <div className="procurement-grid">
                      <div className="form-field">
                        <label>Payment Method *</label>
                        <SearchableSelect value={paymentForm.payment_method_id} onChange={(value) => setPaymentForm((prev) => ({ ...prev, payment_method_id: value }))} options={paymentMethods.map((method) => ({ value: String(method.id), label: method.name }))} placeholder="Select method" />
                      </div>
                      <div className="form-field">
                        <label>Amount * (max {formatNumber(remaining)})</label>
                        <input type="number" min="0.01" max={remaining} step="0.01" value={paymentForm.amount} onChange={(e) => setPaymentForm((prev) => ({ ...prev, amount: e.target.value }))} placeholder="0.00" />
                      </div>
                      <div className="form-field">
                        <label>Payment Date</label>
                        <input type="date" value={paymentForm.payment_date} onChange={(e) => setPaymentForm((prev) => ({ ...prev, payment_date: e.target.value }))} />
                      </div>
                      <div className="form-field">
                        <label>Account</label>
                        <SearchableSelect value={paymentForm.account_id} onChange={(value) => setPaymentForm((prev) => ({ ...prev, account_id: value }))} options={accounts.map((account) => ({ value: String(account.id), label: account.name }))} placeholder="Select account" allowEmpty />
                      </div>
                      <div className="form-field">
                        <label>Reference No</label>
                        <input type="text" value={paymentForm.reference_no} onChange={(e) => setPaymentForm((prev) => ({ ...prev, reference_no: e.target.value }))} placeholder="e.g. CHECK-001" />
                      </div>
                      <div className="form-field">
                        <label>Bank Name</label>
                        <input type="text" value={paymentForm.bank_name} onChange={(e) => setPaymentForm((prev) => ({ ...prev, bank_name: e.target.value }))} placeholder="e.g. KBZ Bank" />
                      </div>
                      <div className="form-field form-field-full">
                        <label>Note</label>
                        <input type="text" value={paymentForm.note} onChange={(e) => setPaymentForm((prev) => ({ ...prev, note: e.target.value }))} placeholder="Optional note" />
                      </div>
                    </div>
                    <button type="button" className="master-button master-button-primary" onClick={handleRecordPayment} disabled={paymentLoading} style={{ marginTop: '12px' }}>
                      {paymentLoading ? 'Recording...' : 'Record Payment'}
                    </button>
                  </div>
                ) : (
                  <div className="payment-complete">
                    <span className="payment-complete-icon">
                      <CheckIcon />
                    </span>
                    <span className="payment-complete-copy">
                      <strong>Fully paid</strong>
                      <span>{payments.length} payment{payments.length === 1 ? '' : 's'} totaling {formatNumber(totalPaid)}</span>
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </MasterModal>

      {paymentDeleteTarget ? (
        <ConfirmDialog
          title="Delete payment?"
          description={`Remove the ${formatNumber(paymentDeleteTarget.amount)} payment recorded on ${formatDate(paymentDeleteTarget.payment_date)}? This will reopen that amount on the invoice's outstanding balance.`}
          confirmLabel="Delete"
          onCancel={() => { setPaymentDeleteTarget(null); setPaymentDeleteError(''); }}
          onConfirm={handleDeletePaymentConfirm}
          loading={paymentDeleteLoading}
          error={paymentDeleteError}
        />
      ) : null}

      {paymentEditTarget && paymentEditForm ? (
        <MasterModal
          title="Edit Payment"
          description={`Recorded ${formatDate(paymentEditTarget.payment_date)}`}
          onClose={() => { setPaymentEditTarget(null); setPaymentEditForm(null); }}
          footer={(
            <>
              <button type="button" className="master-button master-button-secondary" onClick={() => { setPaymentEditTarget(null); setPaymentEditForm(null); }}>Cancel</button>
              <button type="button" className="master-button master-button-primary" onClick={handleEditPaymentSave} disabled={paymentEditLoading}>{paymentEditLoading ? 'Saving...' : 'Save'}</button>
            </>
          )}
        >
          {paymentEditError ? <div className="status-banner status-banner-error">{paymentEditError}</div> : null}
          <div className="procurement-grid">
            <div className="form-field">
              <label>Payment Method *</label>
              <SearchableSelect value={paymentEditForm.payment_method_id} onChange={(value) => setPaymentEditForm((prev) => ({ ...prev, payment_method_id: value }))} options={paymentMethods.map((method) => ({ value: String(method.id), label: method.name }))} placeholder="Select method" />
            </div>
            <div className="form-field">
              <label>Amount *</label>
              <input type="number" min="0.01" step="0.01" value={paymentEditForm.amount} onChange={(e) => setPaymentEditForm((prev) => ({ ...prev, amount: e.target.value }))} placeholder="0.00" />
            </div>
            <div className="form-field">
              <label>Payment Date</label>
              <input type="date" value={paymentEditForm.payment_date} onChange={(e) => setPaymentEditForm((prev) => ({ ...prev, payment_date: e.target.value }))} />
            </div>
            <div className="form-field">
              <label>Account</label>
              <SearchableSelect value={paymentEditForm.account_id} onChange={(value) => setPaymentEditForm((prev) => ({ ...prev, account_id: value }))} options={accounts.map((account) => ({ value: String(account.id), label: account.name }))} placeholder="Select account" allowEmpty />
            </div>
            <div className="form-field">
              <label>Reference No</label>
              <input type="text" value={paymentEditForm.reference_no} onChange={(e) => setPaymentEditForm((prev) => ({ ...prev, reference_no: e.target.value }))} placeholder="e.g. CHECK-001" />
            </div>
            <div className="form-field">
              <label>Bank Name</label>
              <input type="text" value={paymentEditForm.bank_name} onChange={(e) => setPaymentEditForm((prev) => ({ ...prev, bank_name: e.target.value }))} placeholder="e.g. KBZ Bank" />
            </div>
            <div className="form-field form-field-full">
              <label>Note</label>
              <input type="text" value={paymentEditForm.note} onChange={(e) => setPaymentEditForm((prev) => ({ ...prev, note: e.target.value }))} placeholder="Optional note" />
            </div>
          </div>
        </MasterModal>
      ) : null}
      </>
    );
  };

  const renderOrderActions = (row) => {
    const status = (row.status || 'Pending').toLowerCase();
    const isPending = status === 'pending';
    const isApproved = status === 'approved';
    const isInvoiced = status === 'invoiced';

    return (
      <div className="dropdown-menu-list">
        <button type="button" className="dropdown-menu-item" onClick={() => handleAction('view', row)}>
          <EyeIcon className="menu-icon" />
          <span>View</span>
        </button>

        {canEdit && isPending && (
          <button type="button" className="dropdown-menu-item" onClick={() => handleAction('edit', row)}>
            <PencilIcon className="menu-icon" />
            <span>Edit</span>
          </button>
        )}

        {canEdit && isPending && (
          <button type="button" className="dropdown-menu-item" onClick={() => handleAction('approve', row)}>
            <CheckIcon className="menu-icon" />
            <span>Approve</span>
          </button>
        )}

        {canCreateInvoices && isApproved && (
          <button type="button" className="dropdown-menu-item" onClick={() => handleAction('convert', row)}>
            <CopyIcon className="menu-icon" />
            <span>Convert to Invoice</span>
          </button>
        )}

        {isInvoiced && (
          <button type="button" className="dropdown-menu-item" onClick={() => handleAction('print', row)}>
            <PrinterIcon className="menu-icon" />
            <span>Print</span>
          </button>
        )}
        {isInvoiced && (
          <button type="button" className="dropdown-menu-item" onClick={() => handleAction('print-with-setup', row)}>
            <PrinterIcon className="menu-icon" />
            <span>Print with Page Setup...</span>
          </button>
        )}

        {canDelete && isPending && (
          <button type="button" className="dropdown-menu-item danger" onClick={() => handleAction('delete', row)}>
            <TrashIcon className="menu-icon" />
            <span>Delete</span>
          </button>
        )}

        {canEdit && isPending && (
          <button type="button" className="dropdown-menu-item danger" onClick={() => handleAction('cancel', row)}>
            <XCircleIcon className="menu-icon" />
            <span>Cancel</span>
          </button>
        )}
      </div>
    );
  };

  const renderInvoiceActions = (row) => {
    const isUnpaid = (row.payment_status || 'unpaid') === 'unpaid';
    return (
      <div className="dropdown-menu-list">
        <button type="button" className="dropdown-menu-item" onClick={() => handleAction('view', row)}>
          <EyeIcon className="menu-icon" />
          <span>View</span>
        </button>
        {canEdit && (isUnpaid || canEditPaidInvoices) ? (
          <button type="button" className="dropdown-menu-item" onClick={() => handleAction('edit', row)}>
            <PencilIcon className="menu-icon" />
            <span>Edit</span>
          </button>
        ) : null}
        <button type="button" className="dropdown-menu-item" onClick={() => handleAction('print', row)}>
          <PrinterIcon className="menu-icon" />
          <span>Print</span>
        </button>
        <button type="button" className="dropdown-menu-item" onClick={() => handleAction('print-with-setup', row)}>
          <PrinterIcon className="menu-icon" />
          <span>Print with Page Setup...</span>
        </button>
        {canDelete && (isUnpaid || canDeletePaidInvoices) ? (
          <button type="button" className="dropdown-menu-item danger" onClick={() => handleAction('delete', row)}>
            <TrashIcon className="menu-icon" />
            <span>Delete</span>
          </button>
        ) : null}
      </div>
    );
  };

  const renderList = (listType) => {
    const list = listType === 'orders' ? orders : invoices;
    const total = listType === 'orders' ? ordersTotal : invoicesTotal;
    const loading = listType === 'orders' ? ordersLoading : invoicesLoading;
    const listError = listType === 'orders' ? ordersError : invoicesError;
    const columns = listType === 'orders' ? orderColumns : invoiceColumns;
    const renderCell = listType === 'orders' ? renderOrderCell : renderInvoiceCell;
    const page = listType === 'orders' ? ordersPage : invoicesPage;
    const pageSize = listType === 'orders' ? ordersPageSize : invoicesPageSize;
    const setPage = listType === 'orders' ? setOrdersPage : setInvoicesPage;
    const setPageSize = listType === 'orders' ? setOrdersPageSize : setInvoicesPageSize;
    const searchValue = listType === 'orders' ? ordersSearch : invoicesSearch;
    const setSearchValue = listType === 'orders' ? setOrdersSearch : setInvoicesSearch;
    const sortValue = listType === 'orders' ? ordersSort : invoicesSort;
    const setSortValue = listType === 'orders' ? setOrdersSort : setInvoicesSort;
    const createAction = listType === 'orders' ? handleCreateOrder : handleCreateInvoice;

    const loadAction = listType === 'orders' ? loadOrders : loadInvoices;
    const filters = listType === 'orders' ? ordersFilters : invoicesFilters;
    const setFilters = listType === 'orders' ? setOrdersFilters : setInvoicesFilters;
    // Any filter change goes back to page 1; the list reloads via its effect.
    const changeFilter = (key, value) => {
      setFilters((previous) => ({ ...previous, [key]: value }));
      setPage(1);
    };

    return (
      <div className="procurement-shell">
        {listError ? <div className="status-banner status-banner-error">{listError}</div> : null}
        <div className="procurement-toolbar">
          <SearchToolbar
            searchValue={searchValue}
            onSearchValueChange={setSearchValue}
            onSubmit={() => {
              if (listType === 'orders') {
                setOrdersPage(1);
              } else {
                setInvoicesPage(1);
              }
            }}
            onReset={() => {
              if (listType === 'orders') {
                setOrdersSearch('');
                setOrdersPage(1);
              } else {
                setInvoicesSearch('');
                setInvoicesPage(1);
              }
            }}
            sortValue={sortValue}
            onSortChange={setSortValue}
            sortOptions={listType === 'orders' ? [
              { label: 'Newest first', value: 'id-desc' },
              { label: 'Oldest first', value: 'id-asc' },
              { label: 'SO Number A-Z', value: 'so_number-asc' },
              { label: 'SO Number Z-A', value: 'so_number-desc' },
            ] : [
              { label: 'Newest first', value: 'id-desc' },
              { label: 'Oldest first', value: 'id-asc' },
              { label: 'Invoice Number A-Z', value: 'invoice_number-asc' },
              { label: 'Invoice Number Z-A', value: 'invoice_number-desc' },
            ]}
            extraActions={
              <button type="button" className="master-button master-button-secondary" onClick={loadAction} title="Refresh">
                <RefreshIcon className="button-icon" />
                <span>Refresh</span>
              </button>
            }
          />
          <div className="procurement-actions">
            {canWrite ? (
              <AppButton variant="primary" iconLeft={<PlusIcon className="button-icon" />} onClick={createAction}>
                {listType === 'orders' ? 'New Sale Order' : 'New Sales Invoice'}
              </AppButton>
            ) : null}
          </div>
        </div>

        <div className="sales-filter-bar">
          <SalesFilterFields
            values={filters}
            onChange={changeFilter}
            customers={customers}
            warehouses={warehouses}
            tripOptions={routeTripFilterOptions}
            salespeople={salespeople}
            areas={areaOptions}
            showWarehouse={listType !== 'orders'}
            showRouteTrip={listType !== 'orders'}
            showSalesperson={listType !== 'orders'}
          />
          {hasSalesFilters(filters) ? (
            <button type="button" className="master-button master-button-secondary sales-filter-clear" onClick={() => { setFilters(emptySalesFilters()); setPage(1); }}>
              Clear filters
            </button>
          ) : null}
        </div>

        {listType === 'invoices' && invoicesSummary ? (
          // Sales totals for whatever is filtered - no cost or margin here,
          // so Sales Staff can check their sales without the Sales Summary report.
          <div className="invoice-summary" aria-live="polite">
            <div className="invoice-summary-item">
              <span>Invoices</span>
              <strong>{invoicesSummary.invoice_count}</strong>
            </div>
            <div className="invoice-summary-item">
              <span>Gross Sales</span>
              <strong>{formatNumber(invoicesSummary.gross_sales)}</strong>
            </div>
            <div className="invoice-summary-item">
              <span>Discount</span>
              <strong>{formatNumber(invoicesSummary.discount)}</strong>
            </div>
            <div className="invoice-summary-item invoice-summary-main">
              <span>Net Sales</span>
              <strong>{formatNumber(invoicesSummary.net_sales)}</strong>
              {invoicesSummary.tax > 0 ? <small>incl. tax {formatNumber(invoicesSummary.tax)}</small> : null}
            </div>
            <div className="invoice-summary-item">
              <span>Received</span>
              <strong>{formatNumber(invoicesSummary.received)}</strong>
            </div>
            <div className="invoice-summary-item invoice-summary-due">
              <span>Balance Due</span>
              <strong>{formatNumber(invoicesSummary.balance_due)}</strong>
              {invoicesSummary.returned > 0 ? <small>after returns {formatNumber(invoicesSummary.returned)}</small> : null}
            </div>
          </div>
        ) : null}

        <div className="procurement-card">
          <DataTable
            columns={columns}
            rows={list}
            loading={loading}
            rowActions={['edit', 'delete']}
            onEdit={() => {}}
            onDelete={() => {}}
            renderRowActions={listType === 'orders' ? renderOrderActions : renderInvoiceActions}
            menuOpenId={menuOpenId}
            onToggleMenu={setMenuOpenId}
            menuRef={menuRef}
            emptyState={<EmptyState title={listType === 'orders' ? 'No sale orders yet' : 'No sales invoices yet'} description="Create a new record to get started." actionLabel={canWrite ? (listType === 'orders' ? 'New Sale Order' : 'New Sales Invoice') : undefined} onAction={canWrite ? createAction : undefined} />}
            renderCell={renderCell}
          />
          <Pagination page={page} totalPages={Math.max(1, Math.ceil(total / pageSize))} totalItems={total} pageSize={pageSize} pageSizeOptions={PAGE_SIZES} onPageSizeChange={(value) => { if (listType === 'orders') { setOrdersPage(1); setOrdersPageSize(value); } else { setInvoicesPage(1); setInvoicesPageSize(value); } }} onPrev={() => { if (listType === 'orders') { setOrdersPage(Math.max(1, ordersPage - 1)); } else { setInvoicesPage(Math.max(1, invoicesPage - 1)); } }} onNext={() => { if (listType === 'orders') { setOrdersPage(Math.min(Math.max(1, Math.ceil(total / pageSize)), ordersPage + 1)); } else { setInvoicesPage(Math.min(Math.max(1, Math.ceil(total / pageSize)), invoicesPage + 1)); } }} />
        </div>
      </div>
    );
  };

  if (defaultTab === 'returns') {
    return <SalesReturnsTab token={token} onLogout={onLogout} embedded={embedded} customers={customers} warehouses={warehouses} products={products} hasPermission={hasPermission} />;
  }

  const content = (
    <>
      {!embedded ? <PageHeader breadcrumb={['Dashboard', 'Sales', defaultTab === 'orders' ? 'Sale Orders' : 'Sales Invoices']} title={defaultTab === 'orders' ? 'Sale Orders' : 'Sales Invoices'} description={defaultTab === 'orders' ? 'Manage sale orders and customer assignments.' : 'Manage sales invoices and customer receipts.'} actions={null} /> : null}

      {success ? (
        <div className="status-banner status-banner-success" style={{ marginBottom: '1rem' }}>
          <span>{success}</span>
          <button type="button" className="status-banner-close" aria-label="Dismiss" onClick={() => setSuccess('')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
          </button>
        </div>
      ) : null}
      {error ? <div className="status-banner status-banner-error" style={{ marginBottom: '1rem' }}>{error}</div> : null}

      {renderList(defaultTab)}
      {formOpen ? renderForm() : null}
      {viewRecord ? renderViewModal() : null}

      {deleteTarget ? (
        <ConfirmDialog
          title={`Delete ${defaultTab === 'orders' ? 'Sale Order' : 'Sales Invoice'}?`}
          description={
            defaultTab !== 'orders' && (deleteTarget.payment_status || 'unpaid') !== 'unpaid'
              ? `${deleteTarget.invoice_number} has customer payments recorded. Deleting it will also delete those payments and take the money back out of the cash/bank account, and return the stock. This action cannot be undone.`
              : `Are you sure you want to delete ${defaultTab === 'orders' ? deleteTarget.so_number : deleteTarget.invoice_number}? This action cannot be undone.`
          }
          confirmLabel="Delete"
          onCancel={() => { setDeleteTarget(null); setDeleteError(''); }}
          onConfirm={handleDeleteConfirm}
          loading={saving}
          error={deleteError}
        />
      ) : null}

      {printPickerTarget ? (
        <MasterModal
          title="Print with Page Setup"
          description="Choose a page setup for this print job. Defaults to whichever setup is marked default."
          onClose={() => setPrintPickerTarget(null)}
          footer={(
            <>
              <button type="button" className="master-button master-button-secondary" onClick={() => setPrintPickerTarget(null)}>Cancel</button>
              <button type="button" className="master-button master-button-primary" onClick={() => handlePrint(printPickerTarget, printPickerSetupId)}>Print</button>
            </>
          )}
        >
          <div className="form-field">
            <label>Page Setup</label>
            <select value={printPickerSetupId} onChange={(e) => setPrintPickerSetupId(e.target.value)}>
              {printSetups.map((setup) => (
                <option key={setup.id} value={setup.id}>{setup.name}{setup.is_default ? ' (Default)' : ''}</option>
              ))}
            </select>
          </div>
        </MasterModal>
      ) : null}
    </>
  );

  if (embedded) {
    return content;
  }

  return <div className="master-shell"><main className="master-content">{content}</main></div>;
};

export default Sales;
