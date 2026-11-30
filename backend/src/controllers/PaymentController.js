const db = require('../config/db');
const logAction = require('../utils/auditLogger');
const { postJournalEntry, reverseJournalEntries, ACCOUNT_CODES } = require('../utils/journalPoster');
const HttpError = require('../utils/HttpError');

// transaction_type -> table holding the net_amount/payment_status being paid down
const TRANSACTION_TABLES = {
  purchase: 'purchase_vouchers',
  sale: 'sales_invoices',
};

// Records one receipt/payment against a sales invoice or purchase voucher,
// inside the caller's transaction: overpayment check, payment row, payment
// status, account balance, customer/supplier balance, journal entry, audit.
// Used by POST /payments (Record Payment) and by createInvoice for a sale
// paid on the spot ("Cash down"), so both create identical receipts.
const recordPayment = async (client, {
  transaction_type, transaction_id, payment_date, payment_method_id, amount,
  reference_no, bank_name, note, account_id, deposit_id, created_by,
}) => {
  const table = TRANSACTION_TABLES[transaction_type];
  if (!table) throw new HttpError(400, 'transaction_type must be "purchase" or "sale"');
  if (!transaction_id) throw new HttpError(400, 'transaction_id is required');
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new HttpError(400, 'Payment amount must be a positive number');
  }
  // A deposit can only reduce what we owe a supplier - there's no
  // equivalent concept on the sales side here.
  if (deposit_id && transaction_type !== 'purchase') {
    throw new HttpError(400, 'A supplier deposit can only be applied to a purchase payment');
  }
  // When funded from a deposit, the payment method is fixed to the
  // system 'Supplier Deposit' method below - the caller doesn't choose one.
  if (!deposit_id && !payment_method_id) {
    throw new HttpError(400, 'Payment method is required');
  }

  // Lock the row so two concurrent payments can't both pass the overpayment check
  const txResult = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [transaction_id]);
  if (txResult.rows.length === 0) {
    throw new HttpError(404, transaction_type === 'purchase' ? 'Purchase voucher not found' : 'Sales invoice not found');
  }
  const transaction = txResult.rows[0];

  const paidResult = await client.query(
    `SELECT COALESCE(SUM(amount), 0) as total_paid FROM payments WHERE transaction_type = $1 AND transaction_id = $2`,
    [transaction_type, transaction_id]
  );
  const alreadyPaid = Number(paidResult.rows[0].total_paid);
  const netAmount = Number(transaction.net_amount);
  const remaining = Math.round((netAmount - alreadyPaid) * 100) / 100;
  const documentLabel = transaction_type === 'purchase' ? 'voucher' : 'invoice';

  if (remaining <= 0) {
    throw new HttpError(400, `This ${documentLabel} is already fully paid.`);
  }
  if (numericAmount > remaining + 0.01) {
    throw new HttpError(400, `Payment exceeds outstanding balance. Remaining balance is ${remaining.toFixed(2)}.`);
  }

  // Optionally reduce a supplier deposit instead of moving cash - see
  // migration 026_add_supplier_deposits.sql. Resolve the deposit's
  // fixed method/account here so the caller can't pass a mismatched
  // payment_method_id/account_id for a deposit-funded payment.
  let resolvedPaymentMethodId = payment_method_id || null;
  let resolvedAccountId = account_id || null;

  if (deposit_id) {
    const depositResult = await client.query('SELECT * FROM supplier_deposits WHERE id = $1 FOR UPDATE', [deposit_id]);
    if (depositResult.rows.length === 0) {
      throw new HttpError(404, 'Supplier deposit not found');
    }
    const deposit = depositResult.rows[0];
    if (deposit.supplier_id !== transaction.supplier_id) {
      throw new HttpError(400, 'This deposit belongs to a different supplier');
    }
    const depositUsedResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) as total_used FROM payments WHERE deposit_id = $1`,
      [deposit_id]
    );
    const depositAvailable = Math.round((Number(deposit.amount) - Number(depositUsedResult.rows[0].total_used)) * 100) / 100;
    if (numericAmount > depositAvailable + 0.01) {
      throw new HttpError(400, `Payment exceeds available deposit balance. Available: ${depositAvailable.toFixed(2)}.`);
    }
    const methodResult = await client.query(`SELECT id FROM payment_methods WHERE code = 'SUPPLIER_DEPOSIT'`);
    if (methodResult.rows.length === 0) {
      throw new HttpError(500, 'Supplier Deposit payment method is not set up - run pending database migrations.');
    }
    resolvedPaymentMethodId = methodResult.rows[0].id;
    resolvedAccountId = null; // no cash/bank movement - funded from the deposit instead
  }

  // A vehicle's cash bag (route sales) only takes CASH for an invoice on
  // that vehicle's OPEN trip - settlement counts the bag as cash the rider
  // must hand in. KPay/bank money into the bag would show as a rider
  // shortage; a late credit collection into a settled van's bag would be
  // counted again on its next trip.
  if (resolvedAccountId) {
    const bag = (await client.query(
      `SELECT v.id AS vehicle_id, a.name AS account_name
       FROM vehicles v JOIN accounts a ON a.id = v.cash_account_id
       WHERE v.cash_account_id = $1`,
      [resolvedAccountId]
    )).rows[0];
    if (bag) {
      const method = (await client.query('SELECT name, affects_cash_drawer FROM payment_methods WHERE id = $1', [resolvedPaymentMethodId])).rows[0];
      if (!method?.affects_cash_drawer) {
        throw new HttpError(400, `${method?.name || 'This payment method'} is not cash, so it can't go into ${bag.account_name} (a vehicle's cash bag). Choose the bank / KPay account.`);
      }
      const trip = transaction_type === 'sale' && transaction.route_trip_id
        ? (await client.query('SELECT vehicle_id, status FROM route_trips WHERE id = $1', [transaction.route_trip_id])).rows[0]
        : null;
      if (!trip || trip.status !== 'on_route' || Number(trip.vehicle_id) !== Number(bag.vehicle_id)) {
        throw new HttpError(400, `${bag.account_name} is a vehicle's cash bag - only cash for invoices on that vehicle's open trip goes there. Choose the office cash account.`);
      }
    }
  }

  const paymentQuery = `
    INSERT INTO payments (
      transaction_type, transaction_id, payment_date, payment_method_id,
      amount, reference_no, bank_name, note, account_id, created_by, deposit_id
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING *
  `;
  const pResult = await client.query(paymentQuery, [
    transaction_type, transaction_id, payment_date, resolvedPaymentMethodId,
    numericAmount, reference_no, bank_name, note, resolvedAccountId, created_by, deposit_id || null,
  ]);
  const payment = pResult.rows[0];

  // payment_status must be judged against net_amount (total - discount + tax),
  // not total_amount, otherwise discounts/tax on the voucher throw the status off.
  const newPaidTotal = alreadyPaid + numericAmount;
  const newStatus = newPaidTotal >= netAmount - 0.01 ? 'paid' : 'partial';
  await client.query(`UPDATE ${table} SET payment_status = $1 WHERE id = $2`, [newStatus, transaction_id]);

  if (resolvedAccountId) {
    const adjustment = transaction_type === 'purchase' ? -numericAmount : numericAmount;
    await client.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [adjustment, resolvedAccountId]);
  }

  // Paying a supplier reduces what we owe them; a customer paying an invoice
  // reduces what they owe us. This holds whether the payment was funded by
  // cash/bank or drawn from a deposit - either way, less is now owed.
  if (transaction_type === 'purchase' && transaction.supplier_id) {
    await client.query('UPDATE suppliers SET outstanding_balance = outstanding_balance - $1 WHERE id = $2', [numericAmount, transaction.supplier_id]);
  }
  if (transaction_type === 'sale' && transaction.customer_id) {
    await client.query('UPDATE customers SET outstanding_balance = outstanding_balance - $1 WHERE id = $2', [numericAmount, transaction.customer_id]);
  }

  // General Ledger: a customer receipt moves cash in and clears AR; a
  // supplier payment moves cash out (or draws down the Advance to
  // Suppliers asset, if deposit-funded) and clears AP. Posted against
  // the single Cash & Bank system account regardless of which specific
  // cash/bank account this payment used - see migration 011 for why.
  await postJournalEntry(client, {
    date: payment.payment_date,
    referenceType: 'payment',
    referenceId: payment.id,
    description: transaction_type === 'purchase'
      ? `Payment to supplier (voucher #${transaction_id})${deposit_id ? ` from deposit #${deposit_id}` : ''}`
      : `Payment from customer (invoice #${transaction_id})`,
    createdBy: created_by,
    lines: transaction_type === 'purchase'
      ? [
          { code: ACCOUNT_CODES.ACCOUNTS_PAYABLE, debit: numericAmount },
          deposit_id
            ? { code: ACCOUNT_CODES.SUPPLIER_DEPOSITS, credit: numericAmount }
            : { code: ACCOUNT_CODES.CASH_AND_BANK, credit: numericAmount },
        ]
      : [
          { code: ACCOUNT_CODES.CASH_AND_BANK, debit: numericAmount },
          { code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE, credit: numericAmount },
        ],
  });

  await logAction(created_by, 'CREATE', 'payments', payment.id, null, payment, client);

  return { payment, remainingBalance: Math.round((remaining - numericAmount) * 100) / 100, status: newStatus };
};

class PaymentController {
  // List Payments (optionally scoped to one voucher/invoice via transaction_type + transaction_id)
  getAll = async (req, res) => {
    try {
      let { page = 1, limit = 10, search = '', sortBy = 'payment_date', order = 'DESC', transaction_type, transaction_id } = req.query;
      page = Math.max(1, parseInt(page, 10) || 1);
      limit = Math.max(1, parseInt(limit, 10) || 10);
      const offset = (page - 1) * limit;

      const conditions = [];
      const params = [];

      if (search) {
        params.push(`%${search}%`);
        conditions.push(`p.reference_no ILIKE $${params.length}`);
      }
      if (transaction_type) {
        params.push(transaction_type);
        conditions.push(`p.transaction_type = $${params.length}`);
      }
      if (transaction_id) {
        params.push(transaction_id);
        conditions.push(`p.transaction_id = $${params.length}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const allowedSortColumns = ['payment_date', 'amount', 'created_at', 'id'];
      const safeSortBy = allowedSortColumns.includes(sortBy) ? sortBy : 'payment_date';
      const safeOrder = String(order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

      const dataQuery = `
        SELECT p.*, pm.name as method_name, a.name as account_name, sd.reference_no as deposit_reference_no
        FROM payments p
        LEFT JOIN payment_methods pm ON p.payment_method_id = pm.id
        LEFT JOIN accounts a ON a.id = p.account_id
        LEFT JOIN supplier_deposits sd ON sd.id = p.deposit_id
        ${whereClause}
        ORDER BY p.${safeSortBy} ${safeOrder}
        LIMIT ${limit} OFFSET ${offset}
      `;
      const countQuery = `SELECT COUNT(*) FROM payments p ${whereClause}`;

      const [dataResult, countResult] = await Promise.all([
        db.query(dataQuery, params),
        db.query(countQuery, params)
      ]);

      res.json({ data: dataResult.rows, total: parseInt(countResult.rows[0].count), page: parseInt(page), limit: parseInt(limit) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  };

  // Record a new payment against a purchase voucher or sales invoice.
  // Validates the transaction exists, blocks overpayment/invalid amounts, and keeps
  // payment_status, the paying account's balance, and (for purchases) the supplier's
  // outstanding_balance consistent in one transaction.
  create = async (req, res) => {
    try {
      const result = await db.withTransaction((client) => recordPayment(client, { ...req.body, created_by: req.user.id }));

      res.status(201).json({
        message: 'Payment recorded successfully',
        data: result.payment,
        remaining_balance: result.remainingBalance,
        payment_status: result.status,
      });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Update a payment - reverses this payment's old effects (account balance,
  // supplier/customer balance, GL entry) the same way delete() does, then
  // re-validates the new amount against the remaining balance (excluding
  // this payment) and reapplies create()'s logic against the new values.
  // The transaction it's paying against (transaction_type/transaction_id)
  // cannot be changed - same convention as invoices/vouchers blocking a
  // warehouse change on edit.
  update = async (req, res) => {
    const { id } = req.params;
    const { payment_date, payment_method_id, amount, reference_no, bank_name, note, account_id } = req.body;

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ message: 'Payment amount must be a positive number' });
    }

    try {
      const result = await db.withTransaction(async (client) => {
        const existingResult = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [id]);
        if (existingResult.rows.length === 0) {
          throw new HttpError(404, 'Payment not found');
        }
        const existing = existingResult.rows[0];
        // Whether this payment is funded from a deposit is fixed at creation,
        // same as transaction_type/transaction_id - it can't be moved to/from
        // cash funding on edit, only its amount/date/reference/note can change.
        const fundedByDeposit = !!existing.deposit_id;

        if (!fundedByDeposit && !payment_method_id) {
          throw new HttpError(400, 'Payment method is required');
        }

        const table = TRANSACTION_TABLES[existing.transaction_type];
        const txResult = await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [existing.transaction_id]);
        if (txResult.rows.length === 0) {
          throw new HttpError(404, existing.transaction_type === 'purchase' ? 'Purchase voucher not found' : 'Sales invoice not found');
        }
        const transaction = txResult.rows[0];
        const documentLabel = existing.transaction_type === 'purchase' ? 'voucher' : 'invoice';

        // Reverse this payment's old effects first (same math as delete()).
        if (existing.account_id) {
          const oldAdjustment = existing.transaction_type === 'purchase' ? Number(existing.amount) : -Number(existing.amount);
          await client.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [oldAdjustment, existing.account_id]);
        }
        if (existing.transaction_type === 'purchase' && transaction.supplier_id) {
          await client.query('UPDATE suppliers SET outstanding_balance = outstanding_balance + $1 WHERE id = $2', [existing.amount, transaction.supplier_id]);
        }
        if (existing.transaction_type === 'sale' && transaction.customer_id) {
          await client.query('UPDATE customers SET outstanding_balance = outstanding_balance + $1 WHERE id = $2', [existing.amount, transaction.customer_id]);
        }

        // Re-validate the new amount against what's remaining, excluding this payment.
        const paidResult = await client.query(
          `SELECT COALESCE(SUM(amount), 0) as total_paid FROM payments WHERE transaction_type = $1 AND transaction_id = $2 AND id != $3`,
          [existing.transaction_type, existing.transaction_id, id]
        );
        const alreadyPaidExcl = Number(paidResult.rows[0].total_paid);
        const netAmount = Number(transaction.net_amount);
        const remaining = Math.round((netAmount - alreadyPaidExcl) * 100) / 100;

        if (remaining <= 0) {
          throw new HttpError(400, `This ${documentLabel} is already fully paid by other payments.`);
        }
        if (numericAmount > remaining + 0.01) {
          throw new HttpError(400, `Payment exceeds outstanding balance. Remaining balance is ${remaining.toFixed(2)}.`);
        }

        // If deposit-funded, also re-validate against what's left of the
        // deposit itself, excluding this payment's own prior draw on it.
        if (fundedByDeposit) {
          const depositUsedResult = await client.query(
            `SELECT COALESCE(SUM(amount), 0) as total_used FROM payments WHERE deposit_id = $1 AND id != $2`,
            [existing.deposit_id, id]
          );
          const depositResult = await client.query('SELECT amount FROM supplier_deposits WHERE id = $1 FOR UPDATE', [existing.deposit_id]);
          const depositAvailable = Math.round((Number(depositResult.rows[0].amount) - Number(depositUsedResult.rows[0].total_used)) * 100) / 100;
          if (numericAmount > depositAvailable + 0.01) {
            throw new HttpError(400, `Payment exceeds available deposit balance. Available: ${depositAvailable.toFixed(2)}.`);
          }
        }

        // Deposit-funded payments keep their existing payment_method_id/
        // account_id (fixed 'Supplier Deposit' method, no account) - only a
        // cash/bank-funded payment can have these edited.
        const resolvedPaymentMethodId = fundedByDeposit ? existing.payment_method_id : payment_method_id;
        const resolvedAccountId = fundedByDeposit ? null : (account_id || null);

        const updateQuery = `
          UPDATE payments
          SET payment_date = $1, payment_method_id = $2, amount = $3, reference_no = $4, bank_name = $5, note = $6, account_id = $7
          WHERE id = $8
          RETURNING *
        `;
        const updateResult = await client.query(updateQuery, [
          payment_date, resolvedPaymentMethodId, numericAmount, reference_no, bank_name, note, resolvedAccountId, id,
        ]);
        const updated = updateResult.rows[0];

        const newPaidTotal = alreadyPaidExcl + numericAmount;
        const newStatus = newPaidTotal >= netAmount - 0.01 ? 'paid' : 'partial';
        await client.query(`UPDATE ${table} SET payment_status = $1 WHERE id = $2`, [newStatus, existing.transaction_id]);

        if (resolvedAccountId) {
          const newAdjustment = existing.transaction_type === 'purchase' ? -numericAmount : numericAmount;
          await client.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [newAdjustment, resolvedAccountId]);
        }
        if (existing.transaction_type === 'purchase' && transaction.supplier_id) {
          await client.query('UPDATE suppliers SET outstanding_balance = outstanding_balance - $1 WHERE id = $2', [numericAmount, transaction.supplier_id]);
        }
        if (existing.transaction_type === 'sale' && transaction.customer_id) {
          await client.query('UPDATE customers SET outstanding_balance = outstanding_balance - $1 WHERE id = $2', [numericAmount, transaction.customer_id]);
        }

        await reverseJournalEntries(client, { referenceType: 'payment', referenceId: id, date: payment_date, description: 'Superseded by edit', createdBy: req.user.id });
        await postJournalEntry(client, {
          date: updated.payment_date,
          referenceType: 'payment',
          referenceId: updated.id,
          description: existing.transaction_type === 'purchase'
            ? `Payment to supplier (voucher #${existing.transaction_id}) (edited)`
            : `Payment from customer (invoice #${existing.transaction_id}) (edited)`,
          createdBy: req.user.id,
          lines: existing.transaction_type === 'purchase'
            ? [
                { code: ACCOUNT_CODES.ACCOUNTS_PAYABLE, debit: numericAmount },
                fundedByDeposit
                  ? { code: ACCOUNT_CODES.SUPPLIER_DEPOSITS, credit: numericAmount }
                  : { code: ACCOUNT_CODES.CASH_AND_BANK, credit: numericAmount },
              ]
            : [
                { code: ACCOUNT_CODES.CASH_AND_BANK, debit: numericAmount },
                { code: ACCOUNT_CODES.ACCOUNTS_RECEIVABLE, credit: numericAmount },
              ],
        });

        await logAction(req.user.id, 'UPDATE', 'payments', id, existing, updated, client);

        return { payment: updated, remainingBalance: Math.round((remaining - numericAmount) * 100) / 100, status: newStatus };
      });

      res.json({
        message: 'Payment updated successfully',
        data: result.payment,
        remaining_balance: result.remainingBalance,
        payment_status: result.status,
      });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };

  // Delete/undo a payment - the only way to remove a recorded payment, since a
  // voucher/invoice with payments can't itself be deleted. Reverses everything
  // create() did: recomputes payment_status from the remaining payments, and
  // reverses the account balance and (for purchases) the supplier's
  // outstanding_balance adjustments this payment made.
  delete = async (req, res) => {
    const { id } = req.params;

    try {
      const payment = await db.withTransaction(async (client) => {
        const paymentResult = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [id]);
        if (paymentResult.rows.length === 0) {
          throw new HttpError(404, 'Payment not found');
        }
        const paymentRecord = paymentResult.rows[0];

        const table = TRANSACTION_TABLES[paymentRecord.transaction_type];
        const txResult = table
          ? await client.query(`SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [paymentRecord.transaction_id])
          : { rows: [] };
        const transaction = txResult.rows[0];

        await client.query('DELETE FROM payments WHERE id = $1', [id]);

        if (transaction) {
          const paidResult = await client.query(
            `SELECT COALESCE(SUM(amount), 0) as total_paid FROM payments WHERE transaction_type = $1 AND transaction_id = $2`,
            [paymentRecord.transaction_type, paymentRecord.transaction_id]
          );
          const remainingPaid = Number(paidResult.rows[0].total_paid);
          const netAmount = Number(transaction.net_amount);
          const newStatus = remainingPaid <= 0.01 ? 'unpaid' : remainingPaid >= netAmount - 0.01 ? 'paid' : 'partial';
          await client.query(`UPDATE ${table} SET payment_status = $1 WHERE id = $2`, [newStatus, paymentRecord.transaction_id]);

          if (paymentRecord.transaction_type === 'purchase' && transaction.supplier_id) {
            await client.query('UPDATE suppliers SET outstanding_balance = outstanding_balance + $1 WHERE id = $2', [paymentRecord.amount, transaction.supplier_id]);
          }
          if (paymentRecord.transaction_type === 'sale' && transaction.customer_id) {
            await client.query('UPDATE customers SET outstanding_balance = outstanding_balance + $1 WHERE id = $2', [paymentRecord.amount, transaction.customer_id]);
          }
        }

        if (paymentRecord.account_id) {
          const adjustment = paymentRecord.transaction_type === 'purchase' ? Number(paymentRecord.amount) : -Number(paymentRecord.amount);
          await client.query('UPDATE accounts SET balance = balance + $1 WHERE id = $2', [adjustment, paymentRecord.account_id]);
        }

        await reverseJournalEntries(client, { referenceType: 'payment', referenceId: id, description: 'Deleted payment', createdBy: req.user.id });

        await logAction(req.user.id, 'DELETE', 'payments', id, paymentRecord, null, client);

        return paymentRecord;
      });

      res.json({ message: 'Payment deleted successfully', data: payment });
    } catch (error) {
      if (error instanceof HttpError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      res.status(500).json({ error: error.message });
    }
  };
}

module.exports = new PaymentController();
module.exports.recordPayment = recordPayment;
