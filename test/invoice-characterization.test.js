const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const app = require('../server');
const invoice = require('../lib/invoice');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const store = require('../lib/store');

test('invoice matches checkout for a capped coupon on mixed GST slabs', async (t) => {
  let db = {
    nextOrderId: 1001,
    products: [
      { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 500, stock: 10 },
      { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', price: 600, stock: 10 },
      { id: 3, sku: 'TEA', name: 'Tea', hsn: '0902', price: 400, stock: 10 }
    ],
    orders: [],
    customers: [{ id: 42, name: 'Test customer', creditLimit: 5000 }]
  };
  t.mock.method(store, 'read', () => structuredClone(db));
  const write = t.mock.method(store, 'write', (updatedDb) => {
    db = structuredClone(updatedDb);
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const checkout = {
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }, { id: 3, qty: 1 }],
    coupon: ' save10 ',
    customerId: 42,
    paymentMode: 'khata'
  };
  const post = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(checkout)
  };

  const previewResponse = await fetch(baseUrl + '/api/pricing/preview', post);
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  assert.equal(preview.couponStatus.valid, true);
  assert.deepEqual(preview.totals, {
    subtotal: 2000,
    discount: 150,
    taxable: 1850,
    tax: 179.45,
    cgst: 89.73,
    sgst: 89.72,
    total: 2029.45,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000, discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 600, discount: 45, taxable: 555, tax: 66.6, net: 621.6 },
      { id: 3, name: 'Tea', hsn: '0902', gstPercent: 18, gross: 400, discount: 30, taxable: 370, tax: 66.6, net: 436.6 }
    ]
  });

  const orderResponse = await fetch(baseUrl + '/api/orders', post);
  assert.equal(orderResponse.status, 201);
  const order = await orderResponse.json();
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(db.orders, [order]);
  const { subtotal, discount, tax, total } = order;
  assert.deepEqual({ subtotal, discount, tax, total }, {
    subtotal: 2000, discount: 150, tax: 179.45, total: 2029.45
  });
  assert.equal(order.coupon, 'SAVE10');
  assert.deepEqual(order.items[0], { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', price: 500, qty: 2 });
  assert.equal(db.customers[0].totalBilled, 2029.45);
  assert.equal(db.customers[0].balance, 2029.45);

  assert.deepEqual(invoice.computeInvoiceFigures(db.orders[0]), {
    subtotal: 2000,
    discount: 150,
    tax: 179.45,
    cgst: 89.73,
    sgst: 89.72,
    total: 2029.45,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 500, gstPercent: 5, line: 1000, lineTax: 46.25 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 600, gstPercent: 12, line: 600, lineTax: 66.6 },
      { name: 'Tea', sku: 'TEA', hsn: '0902', qty: 1, price: 400, gstPercent: 18, line: 400, lineTax: 66.6 }
    ]
  });

  const invoiceResponse = await fetch(baseUrl + '/orders/' + order.id + '/invoice');
  assert.equal(invoiceResponse.status, 200);
  const html = await invoiceResponse.text();
  assert.match(html, /<td>1006<\/td>.*?<td class="r">5%<\/td><td class="r">₹46\.25<\/td>/);
  assert.match(html, /<td>CGST \+ SGST \(Total GST\)<\/td><td class="r">₹179\.45<\/td>/);
  assert.match(html, /Coupon Discount \(SAVE10\).*?-₹150\.00/);
  assert.match(html, /<td>Invoice Total<\/td><td class="r">₹2029\.45<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  const reportResponse = await fetch(baseUrl + '/api/reports/gst-reconciliation');
  assert.equal(reportResponse.status, 200);
  assert.deepEqual(await reportResponse.json(), {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: order.id,
      date: order.date,
      customer: 'Test customer',
      coupon: 'SAVE10',
      ledgerSubtotal: 2000,
      ledgerDiscount: 150,
      ledgerTax: 179.45,
      ledgerTotal: 2029.45,
      invoiceDiscount: 150,
      invoiceTax: 179.45,
      invoiceTotal: 2029.45,
      delta: 0,
      matched: true
    }]
  });
});

test('invoice matches billing for an item at the default GST rate without a coupon', () => {
  const items = [{ name: 'Unclassified item', qty: 2, price: 100 }];
  const billed = pricing.computeTotals(items);
  const order = { id: 1001, items, ...billed };

  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 200, discount: 0, tax: 36, cgst: 18, sgst: 18, total: 236,
    rows: [{ name: 'Unclassified item', sku: '-', hsn: '-', qty: 2, price: 100, gstPercent: 18, line: 200, lineTax: 36 }]
  });
  assert.equal(billed.tax, 36);
  assert.equal(billed.total, 236);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice taxes the discounted value for a flat coupon', () => {
  const items = [{ name: 'Ghee', qty: 1, price: 500, hsn: '0405', gstRate: 12 }];
  const billed = pricing.computeTotals(items, 'FLAT50');
  const printed = invoice.computeInvoiceFigures({ ...billed, items, coupon: 'FLAT50' });

  assert.equal(billed.discount, 50);
  assert.equal(billed.tax, 54);
  assert.equal(billed.total, 504);
  assert.equal(printed.discount, 50);
  assert.equal(printed.rows[0].lineTax, 54);
  assert.equal(printed.tax, 54);
  assert.equal(printed.total, 504);
});

test('invoice does not apply an expired coupon', () => {
  const items = [{ name: 'Tea', qty: 1, price: 1000, gstRate: 18 }];
  const billed = pricing.computeTotals(items, 'DIWALI20');
  const printed = invoice.computeInvoiceFigures({ ...billed, items, coupon: 'DIWALI20' });

  assert.equal(billed.discount, 0);
  assert.equal(billed.total, 1180);
  assert.equal(printed.tax, 180);
  assert.equal(printed.discount, 0);
  assert.equal(printed.total, 1180);
});

test('invoice accepts decimal and zero GST rates', () => {
  const items = [
    { name: 'Decimal GST', qty: 1, price: 100, gstRate: 0.05 },
    { name: 'Zero GST', qty: 1, price: 100, gstRate: 0 }
  ];
  const billed = pricing.computeTotals(items);
  const printed = invoice.computeInvoiceFigures({ ...billed, items });

  assert.deepEqual(billed.lines.map((line) => [line.gstPercent, line.tax]), [[5, 5], [0, 0]]);
  assert.deepEqual(printed.rows.map((row) => [row.gstPercent, row.lineTax]), [[5, 5], [0, 0]]);
  assert.equal(printed.tax, 5);
  assert.equal(printed.total, 205);
});

test('invoice sums rounded line taxes like checkout', () => {
  const items = [
    { name: 'Rice', qty: 1, price: 0.1, gstRate: 5 },
    { name: 'Dal', qty: 1, price: 0.1, gstRate: 5 }
  ];
  const billed = pricing.computeTotals(items);
  const order = { ...billed, id: 1001, items };
  const printed = invoice.computeInvoiceFigures(order);

  assert.deepEqual(billed.lines.map((line) => line.tax), [0.01, 0.01]);
  assert.deepEqual(printed.rows.map((row) => row.lineTax), [0.01, 0.01]);
  assert.equal(billed.tax, 0.02);
  assert.equal(billed.total, 0.22);
  assert.equal(printed.tax, 0.02);
  assert.equal(printed.cgst, 0.01);
  assert.equal(printed.sgst, 0.01);
  assert.equal(printed.total, 0.22);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('reconciliation matches when invoice and ledger GST agree', () => {
  const items = [{ name: 'Tea', hsn: '0902', qty: 1, price: 100 }];
  const billed = pricing.computeTotals(items, 'WELCOME');
  const order = { ...billed, id: 1001, items, coupon: 'WELCOME' };
  const result = reports.getGstReconciliation({ orders: [order] });

  assert.equal(result.mismatchCount, 0);
  assert.equal(result.totalDelta, 0);
  assert.equal(result.rows[0].matched, true);
  assert.equal(result.rows[0].ledgerTax, 17.1);
  assert.equal(result.rows[0].invoiceTax, 17.1);
  assert.equal(result.rows[0].ledgerTotal, 112.1);
  assert.equal(result.rows[0].invoiceTotal, 112.1);
  assert.equal(result.rows[0].delta, 0);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});
