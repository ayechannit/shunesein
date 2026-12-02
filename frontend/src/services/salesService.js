import { API_ROOT } from '../config/api';

const buildRequest = async (url, token, options = {}) => {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  });

  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();

  if (!response.ok) {
    const message = typeof payload === 'object' && payload !== null ? payload.message || payload.error : payload;
    const error = new Error(message || 'Request failed');
    error.status = response.status;
    throw error;
  }

  return payload;
};

// Sale Orders
export const fetchSaleOrders = async (token, params = {}) => {
  const query = new URLSearchParams({
    page: '1',
    limit: '20',
    ...params,
  });
  return buildRequest(`${API_ROOT}/sales/orders?${query.toString()}`, token);
};

export const fetchSaleOrderById = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/orders/${id}`, token);

export const createSaleOrder = async (token, payload) =>
  buildRequest(`${API_ROOT}/sales/orders`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

export const updateSaleOrder = async (token, id, payload) =>
  buildRequest(`${API_ROOT}/sales/orders/${id}`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

export const deleteSaleOrder = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/orders/${id}`, token, {
    method: 'DELETE',
  });

export const updateSaleOrderStatus = async (token, id, status) =>
  buildRequest(`${API_ROOT}/sales/orders/${id}/status`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });

export const getOrderForInvoiceConversion = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/orders/${id}/convert`, token);

// Sales Invoices
export const fetchSalesInvoices = async (token, params = {}) => {
  const query = new URLSearchParams({
    page: '1',
    limit: '20',
    ...params,
  });
  return buildRequest(`${API_ROOT}/sales/invoices?${query.toString()}`, token);
};

export const fetchSalesInvoiceById = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/invoices/${id}`, token);

export const createSalesInvoice = async (token, payload) =>
  buildRequest(`${API_ROOT}/sales/invoices`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

export const updateSalesInvoice = async (token, id, payload) =>
  buildRequest(`${API_ROOT}/sales/invoices/${id}`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

export const deleteSalesInvoice = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/invoices/${id}`, token, {
    method: 'DELETE',
  });

// Sales Returns / Credit Notes
export const fetchSalesReturns = async (token, params = {}) => {
  const query = new URLSearchParams({
    page: '1',
    limit: '20',
    ...params,
  });
  return buildRequest(`${API_ROOT}/sales/returns?${query.toString()}`, token);
};

export const fetchSalesReturnById = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/returns/${id}`, token);

export const createSalesReturn = async (token, payload) =>
  buildRequest(`${API_ROOT}/sales/returns`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

export const updateSalesReturn = async (token, id, payload) =>
  buildRequest(`${API_ROOT}/sales/returns/${id}`, token, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

export const deleteSalesReturn = async (token, id) =>
  buildRequest(`${API_ROOT}/sales/returns/${id}`, token, {
    method: 'DELETE',
  });

// Lookups
export const fetchCustomers = async (token) => {
  const response = await buildRequest(`${API_ROOT}/master/customers?page=1&limit=1000&search=&sortBy=name&order=ASC`, token);
  return response.data || [];
};

// Customer areas (Division > City > Township, migration 039) for pickers and
// filters. Each list is small (Myanmar has a few hundred townships).
export const fetchAreas = async (token) => {
  const get = async (path) => {
    const response = await buildRequest(`${API_ROOT}/master/${path}?page=1&limit=2000&search=&sortBy=name&order=ASC`, token);
    return response.data || [];
  };
  const [divisions, cities, townships] = await Promise.all([get('divisions'), get('cities'), get('townships')]);
  return { divisions, cities, townships };
};

// Quick-add from the Sale Order / Sales Invoice form. Same endpoint as the
// Customers master page; requires the manage_customers permission.
export const createCustomer = async (token, payload) =>
  buildRequest(`${API_ROOT}/master/customers`, token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

// Price suggestion for a line - if price_level_id is passed and the product
// has a price set for it, that price wins; otherwise the product's flat
// selling price is returned. See PricingController.
export const fetchSuggestedPrice = async (token, { product_id, price_level_id }) => {
  const params = { product_id: String(product_id) };
  if (price_level_id) params.price_level_id = String(price_level_id);
  const query = new URLSearchParams(params);
  const response = await buildRequest(`${API_ROOT}/pricing/suggest?${query.toString()}`, token);
  return response.unit_price;
};

// A product's selling price at Default and at each level the user's role may
// use ({ default_price, levels: [{ price_level_id, name, price|null }] }).
export const fetchProductSalePrices = async (token, productId) =>
  buildRequest(`${API_ROOT}/pricing/products/${productId}/sale-prices`, token);

// Price levels the current user's role is allowed to use - drives the Price
// Level dropdown on Sale Orders / Sales Invoices.
export const fetchAccessiblePriceLevels = async (token) => {
  const response = await buildRequest(`${API_ROOT}/pricing/accessible-levels`, token);
  return response.data || [];
};

// Products, warehouses, payment methods, accounts, and payment recording are
// shared with Procurement - reused rather than duplicated here.
export {
  fetchProducts,
  fetchWarehouses,
  fetchPaymentMethods,
  fetchAccounts,
  createPayment,
  fetchPayments,
  updatePayment,
  deletePayment,
  logPrintAction,
} from './procurementService';
