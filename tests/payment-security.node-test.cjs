'use strict';
// Payment security regressions (2026-12-03): VIP is granted only from a payment
// the server verified with the PSP, once, and a second payment never vanishes.
// Isolated unit tests: no .env, database, provider SDK, express or jobs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { AppError, ErrorCodes } = require('../src/utils/AppError');
const { createSettlementService, capturePurchaseSnapshot } = require('../src/api/services/common/mobileMoneySettlement');

const DAY = 86400000;

function load(relative, mocks, env = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', relative), 'utf8'), {
    module, exports: module.exports, Buffer, Map, Set, Date, Math, Promise, process: { env },
    console: { log() {}, error() {}, warn() {} },
    require(key) { if (!(key in mocks)) throw new Error(`Unexpected dependency ${key}`); return mocks[key]; },
  }, { filename: relative });
  return module.exports;
}

function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
}

const anyHandler = new Proxy({}, { get: () => () => {} });

function routes(relative, controllerPath) {
  const calls = [];
  const record = method => (route) => { calls.push(`${method} ${route}`); return router; };
  const router = { get: record('GET'), post: record('POST'), put: record('PUT'), patch: record('PATCH'),
    delete: record('DELETE'), use: () => router,
    route(route) {
      const chain = {};
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        chain[method] = () => { calls.push(`${method.toUpperCase()} ${route}`); return chain; };
      }
      return chain;
    } };
  load(relative, { express: { Router: () => router }, [controllerPath]: anyHandler,
    '../../controllers/user/packageController': anyHandler,
    '../../controllers/user/packageAdUnlockController': anyHandler,
    '../../middlewares/user/userAuth': { protect: () => {} } });
  return calls;
}

// ---------------------------------------------------------------------------
// Endpoints that granted or broke purchases without a verified payment
// ---------------------------------------------------------------------------

test('no route lets a logged-in user create a subscription without paying', () => {
  const calls = routes('src/api/routes/user/subscriptionRoutes.js', '../../controllers/user/subscriptionController');
  assert.ok(calls.includes('GET /subscriptions'));
  assert.ok(!calls.some(call => /^(POST|PUT|PATCH) \/subscriptions$/.test(call)), calls.join(', '));
  const controller = load('src/api/controllers/user/subscriptionController.js', {
    '../../services/user/subscriptionService': {}, '../../../utils/AppError': { AppError, ErrorCodes },
    '../../../utils/catchAsync': fn => fn });
  assert.equal(controller.purchasePackage, undefined);
});

test('the broken Google validate-purchase route is gone and one-time validation stays', () => {
  const calls = routes('src/api/routes/user/googlePlayRoutes.js', '../../controllers/user/googlePlayController');
  assert.ok(!calls.includes('POST /validate-purchase'));
  assert.ok(calls.includes('POST /validate-one-time-purchase'));
});

// ---------------------------------------------------------------------------
// AfribaPay: the webhook body is untrusted, AfribaPay's status API decides
// ---------------------------------------------------------------------------

function afribaPay({ apiStatus = 'PENDING', apiError = null, inFlight = false } = {}) {
  const calls = { audit: [], checked: [], processed: [], initiated: [], exists: [] };
  const rows = new Map([['order-1', { _id: 'tx-1', orderId: 'order-1', status: 'PENDING', amount: 1000, processed: false }]]);
  const Transaction = {
    async updateOne(query, update) {
      calls.audit.push({ query, update });
      const row = rows.get(query.orderId);
      if (!row) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(row, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async exists(query) { calls.exists.push(query); return inFlight ? { _id: 'tx-0' } : null; },
  };
  class AfribaPayError extends Error {}
  const service = {
    AfribaPayError, verifyHmacToken: () => false, isOtpRequired: () => false,
    async checkTransactionStatus(orderId) {
      calls.checked.push(orderId);
      if (apiError) throw apiError;
      const row = rows.get(orderId);
      row.status = apiStatus;
      return { ...row };
    },
    async initiatePayment(...args) {
      calls.initiated.push(args);
      return { transaction: { transactionId: 't-2', orderId: 'order-2', amount: 1000, currency: 'XOF', status: 'PENDING' } };
    },
  };
  const middleware = { async processTransactionUpdate(tx) { calls.processed.push(tx.status); return null; } };
  const controller = load('src/api/controllers/user/afribaPayController.js', {
    '../../services/user/AfribaPayService': service,
    '../../middlewares/payment/paymentMiddleware': middleware,
    '../../../utils/AppError': { AppError, ErrorCodes },
    '../../../utils/catchAsync': fn => fn,
    '../../models/user/AfribaPayTransaction': Transaction,
    '../../services/user/subscriptionService': { getActiveSubscriptions: async () => [] },
  });
  return { controller, calls, rows };
}

async function webhook(harness, body, headers = {}) {
  const res = response(); let error = null;
  await harness.controller.webhook({ body, headers }, res, value => { error = value; });
  return { res, error };
}

test('a forged AfribaPay SUCCESS notification grants nothing while AfribaPay reports the order pending', async () => {
  const h = afribaPay({ apiStatus: 'PENDING' });
  const { res, error } = await webhook(h, { order_id: 'order-1', status: 'SUCCESS', amount: 1, amount_total: 1 });
  assert.equal(error, null);
  assert.deepEqual(h.calls.checked, ['order-1']);
  assert.deepEqual(h.calls.processed, ['PENDING']);
  assert.deepEqual(Object.keys(h.calls.audit[0].update.$set).sort(), ['webhookData', 'webhookReceived', 'webhookVerified']);
  const row = h.rows.get('order-1');
  assert.equal(row.status, 'PENDING'); assert.equal(row.amount, 1000);
  assert.equal(res.statusCode, 200); assert.equal(res.body.success, true);
});

test('the AfribaPay webhook settles exactly the status the AfribaPay API confirms', async () => {
  const h = afribaPay({ apiStatus: 'SUCCESS' });
  const { res } = await webhook(h, { order_id: 'order-1', status: 'FAILED' });
  assert.deepEqual(h.calls.processed, ['SUCCESS']);
  assert.equal(res.body.success, true);
});

test('unknown or malformed AfribaPay notifications never reach AfribaPay or the settlement', async () => {
  for (const body of [{}, { order_id: '' }, { order_id: 42 }, { order_id: ['order-1'] }, ['order-1']]) {
    const h = afribaPay({ apiStatus: 'SUCCESS' });
    const { error } = await webhook(h, body);
    assert.equal(error.statusCode, 400, JSON.stringify(body));
    assert.equal(h.calls.checked.length + h.calls.processed.length + h.calls.audit.length, 0);
  }
  const h = afribaPay({ apiStatus: 'SUCCESS' });
  const { error } = await webhook(h, { order_id: 'order-unknown', status: 'SUCCESS' });
  assert.equal(error.statusCode, 404);
  assert.equal(h.calls.checked.length + h.calls.processed.length, 0);
});

test('an AfribaPay status API outage leaves the order for the verification cron', async () => {
  const h = afribaPay({ apiError: new Error('AfribaPay unavailable') });
  const { res, error } = await webhook(h, { order_id: 'order-1', status: 'SUCCESS' });
  assert.equal(error, null);
  assert.equal(res.statusCode, 200); assert.equal(res.body.success, false);
  assert.deepEqual(h.calls.processed, []);
  assert.equal(h.rows.get('order-1').status, 'PENDING');
});

const initiation = { packageId: 'pkg', phoneNumber: '+22670000000', operator: 'orange', country: 'BF', currency: 'XOF' };

test('a second AfribaPay payment for the same package is refused while the first is still pending', async () => {
  const h = afribaPay({ inFlight: true });
  const res = response(); let error = null;
  const before = Date.now();
  await h.controller.initiatePayment({ body: initiation, user: { _id: 'user-1' } }, res, value => { error = value; });
  assert.equal(error.statusCode, 409);
  assert.equal(h.calls.initiated.length, 0);
  const query = h.calls.exists[0];
  assert.equal(query.user, 'user-1'); assert.equal(query.package, 'pkg'); assert.equal(query.status, 'PENDING');
  assert.equal(query.processed.$ne, true);
  const window = before - query.createdAt.$gte.getTime();
  assert.ok(window >= 10 * 60000 - 50 && window <= 10 * 60000 + 50, String(window));
});

test('without a pending AfribaPay request the payment is initiated normally', async () => {
  const h = afribaPay({ inFlight: false });
  const res = response(); let error = null;
  await h.controller.initiatePayment({ body: initiation, user: { _id: 'user-1' } }, res, value => { error = value; });
  assert.equal(error, null);
  assert.equal(h.calls.initiated.length, 1);
  assert.equal(res.statusCode, 201);
});

// ---------------------------------------------------------------------------
// Smobilpay: same rule, verifytx decides
// ---------------------------------------------------------------------------

function smobilpay({ apiStatus = 'PENDING', known = true } = {}) {
  const calls = { checked: [], processed: [] };
  const controller = load('src/api/controllers/user/smobilpayController.js', {
    '../../services/user/SmobilpayService': { async checkTransactionStatus(paymentId) {
      calls.checked.push(paymentId); return { paymentId, status: apiStatus }; } },
    '../../middlewares/payment/paymentMiddleware': { async processTransactionUpdate(tx) { calls.processed.push(tx.status); } },
    '../../../utils/AppError': { AppError, ErrorCodes },
    '../../../utils/catchAsync': fn => fn,
    '../../models/user/SmobilpayTransaction': { async exists() { return known ? { _id: 'tx' } : null; } },
  });
  return { controller, calls };
}

test('a forged Smobilpay SUCCESS notification is checked with verifytx before anything is granted', async () => {
  const h = smobilpay({ apiStatus: 'PENDING' });
  const res = response(); let error = null;
  await h.controller.webhook({ body: { trid: 'pay-1', status: 'SUCCESS', errorCode: null } }, res, value => { error = value; });
  assert.equal(error, null);
  assert.deepEqual(h.calls.checked, ['pay-1']);
  assert.deepEqual(h.calls.processed, ['PENDING']);
  const unknown = smobilpay({ known: false }); let missing = null;
  await unknown.controller.webhook({ body: { trid: 'pay-x', status: 'SUCCESS' } }, response(), value => { missing = value; });
  assert.equal(missing.statusCode, 404);
  assert.equal(unknown.calls.checked.length, 0);
});

// ---------------------------------------------------------------------------
// Settlement of the legacy gateways (AfribaPay, CinetPay, Smobilpay)
// ---------------------------------------------------------------------------

function legacySettlement({ failCreates = 0 } = {}) {
  const state = { creates: 0, notifications: 0, failCreates, options: [], rows: new Map() };
  class LegacyTransaction {
    constructor(data) { Object.assign(this, data); }
    isSuccessful() { return this.status === 'SUCCESS'; }
    async populate() { return this; }
    async save() { Object.assign(state.rows.get(this._id), { status: this.status, processed: this.processed }); }
    static async updateOne(query, update) {
      const row = state.rows.get(query._id);
      // Atomic compare-and-set, like a single MongoDB document update.
      const matched = row && !(query.processed && query.processed.$ne === true && row.processed === true);
      if (matched) Object.assign(row, update.$set);
      await null;
      return { matchedCount: matched ? 1 : 0, modifiedCount: matched ? 1 : 0 };
    }
  }
  const middleware = load('src/api/middlewares/payment/paymentMiddleware.js', {
    '../../services/user/subscriptionService': { async createSubscription(user, pkg, currency, reference, options) {
      await null;
      if (state.failCreates-- > 0) throw new Error('temporary database failure');
      state.creates++; state.options.push(options);
      return { _id: `subscription-${state.creates}` };
    } },
    '../../services/common/notificationService': { async sendToUsers() { state.notifications++; } },
    '../../models/common/Device': { findOne: () => ({ sort: async () => ({ playerId: 'player-1' }) }) },
    '../../services/common/mobileMoneySettlement': { isSupportedTransaction: () => false },
  });
  const transaction = status => {
    if (!state.rows.has('tx-1')) {
      state.rows.set('tx-1', { _id: 'tx-1', status, processed: false });
    }
    return new LegacyTransaction({ _id: 'tx-1', user: 'user-1', package: { _id: 'pkg', name: { fr: 'VIP' } },
      currency: 'XOF', status, processed: state.rows.get('tx-1').processed });
  };
  return { middleware, state, transaction };
}

test('webhook, cron and /me confirming one payment at once create one subscription', async () => {
  const f = legacySettlement();
  const results = await Promise.all(Array.from({ length: 20 }, () => f.middleware.processTransactionUpdate(f.transaction('SUCCESS'))));
  assert.equal(f.state.creates, 1);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(f.state.notifications, 1);
  assert.equal(f.state.rows.get('tx-1').processed, true);
  assert.equal(f.state.options[0].verifiedPayment, true);
  assert.equal(await f.middleware.processTransactionUpdate(f.transaction('SUCCESS')), null);
  assert.equal(f.state.creates, 1);
});

test('a failed grant releases the claim so the next verification settles the payment', async () => {
  const f = legacySettlement({ failCreates: 1 });
  await assert.rejects(f.middleware.processTransactionUpdate(f.transaction('SUCCESS')), /temporary database failure/);
  assert.equal(f.state.rows.get('tx-1').processed, false);
  const subscription = await f.middleware.processTransactionUpdate(f.transaction('SUCCESS'));
  assert.equal(subscription._id, 'subscription-1');
  assert.equal(f.state.creates, 1);
  assert.equal(f.state.rows.get('tx-1').processed, true);
});

test('a failed payment reported several times is notified once', async () => {
  const f = legacySettlement();
  await f.middleware.processTransactionUpdate(f.transaction('FAILED'));
  await f.middleware.processTransactionUpdate(f.transaction('FAILED'));
  assert.equal(f.state.notifications, 1);
  assert.equal(f.state.creates, 0);
  assert.equal(f.state.rows.get('tx-1').processed, true);
});

// ---------------------------------------------------------------------------
// Two payments for the same package = two consecutive periods
// ---------------------------------------------------------------------------

function subscriptions(pkgOverrides = {}) {
  const rows = [];
  const pkg = { _id: 'pkg', isActive: true, duration: 1, pricing: new Map([['XOF', 1000]]), ...pkgOverrides };
  const Subscription = {
    findOne(query) {
      const chain = { sort: () => chain, select: () => chain, async lean() {
        const running = rows.filter(row => row.user === query.user && String(row.package) === String(query.package)
          && row.status === query.status && row.paymentProvider === query.paymentProvider && row.endDate > query.endDate.$gt)
          .sort((a, b) => b.endDate - a.endDate);
        return running[0] || null;
      } };
      return chain;
    },
    // Mongoose applies the schema default status 'active' on create.
    async create(data) { const row = { status: 'active', ...data }; rows.push(row); return { ...row }; },
  };
  const service = load('src/api/services/user/subscriptionService.js', {
    '../../models/common/Subscription': Subscription,
    '../../models/common/Package': { findById: async () => pkg },
    '../../models/user/User': { findById: async id => ({ _id: id }) },
    '../../models/common/Category': {},
    '../../models/user/GooglePlayTransaction': {},
    '../../../utils/AppError': { AppError, ErrorCodes },
    '../common/subscriptionEntitlements': { snapshotForPackage: () => ({ categorySnapshot: ['category'] }), categoryRights: () => ({}) },
  });
  return { service, rows, pkg };
}

test('a second payment while the same package is running starts when the first period ends', async () => {
  const f = subscriptions();
  const first = await f.service.createSubscription('user-1', 'pkg', 'XOF', 'tx-1', { verifiedPayment: true });
  assert.ok(Math.abs(first.startDate - Date.now()) < 5000);
  assert.equal(first.endDate - first.startDate, DAY);
  const second = await f.service.createSubscription('user-1', 'pkg', 'XOF', 'tx-2', { verifiedPayment: true });
  assert.equal(second.startDate.getTime(), first.endDate.getTime());
  assert.equal(second.endDate - first.startDate, 2 * DAY);
  const other = await f.service.createSubscription('user-2', 'pkg', 'XOF', 'tx-3', { verifiedPayment: true });
  assert.ok(Math.abs(other.startDate - Date.now()) < 5000);
});

test('an expired period, another package or a Google Play row never delays a new paid period', async () => {
  const f = subscriptions();
  const now = Date.now();
  f.rows.push({ user: 'user-1', package: 'pkg', status: 'active', paymentProvider: 'MOBILE_MONEY', endDate: new Date(now - 1000) });
  f.rows.push({ user: 'user-1', package: 'other', status: 'active', paymentProvider: 'MOBILE_MONEY', endDate: new Date(now + 5 * DAY) });
  f.rows.push({ user: 'user-1', package: 'pkg', status: 'active', paymentProvider: 'GOOGLE_PLAY', endDate: new Date(now + 5 * DAY) });
  f.rows.push({ user: 'user-1', package: 'pkg', status: 'cancelled', paymentProvider: 'MOBILE_MONEY', endDate: new Date(now + 5 * DAY) });
  const created = await f.service.createSubscription('user-1', 'pkg', 'XOF', 'tx-1', { verifiedPayment: true });
  assert.ok(Math.abs(created.startDate - now) < 5000);
});

test('a verified payment is honoured even if its package was retired before settlement', async () => {
  const f = subscriptions({ isActive: false });
  await assert.rejects(f.service.createSubscription('user-1', 'pkg', 'XOF', 'tx-1'), error => error.statusCode === 404);
  const created = await f.service.createSubscription('user-1', 'pkg', 'XOF', 'tx-1', { verifiedPayment: true });
  assert.equal(created.paymentReference, 'tx-1');
});

function verifiedSettlement() {
  const rows = [];
  const matches = (row, query) => Object.entries(query).every(([key, value]) => {
    if (key === '$or') return value.some(part => matches(row, part));
    if (value && typeof value === 'object' && !(value instanceof Date)) {
      if ('$in' in value) return value.$in.some(item => String(item) === String(row[key]));
      if ('$exists' in value) return (row[key] !== undefined) === value.$exists;
      if ('$gt' in value) return new Date(row[key]) > value.$gt;
    }
    return String(row[key]) === String(value);
  });
  class Subscription {
    constructor(data) { Object.assign(this, { _id: `sub-${rows.length + 1}` }, data); }
    async validate() {}
    toObject() { return { ...this }; }
    static hydrate(value) { return { ...value, $locals: {} }; }
  }
  Subscription.schema = { path: () => ({ cast: value => String(value) }) };
  Subscription.collection = {
    async createIndex() {},
    async findOne(query) { return rows.find(row => matches(row, query)) || null; },
    find(query) {
      const found = rows.filter(row => matches(row, query)).sort((a, b) => b.endDate - a.endDate);
      const cursor = { sort: () => cursor, limit: count => { found.splice(count); return cursor; }, toArray: async () => found };
      return cursor;
    },
    async updateOne(query, update, options) {
      if (rows.some(row => matches(row, query))) return { matchedCount: 1, upsertedCount: 0 };
      if (options?.upsert) { rows.push({ ...update.$setOnInsert }); return { matchedCount: 0, upsertedCount: 1 }; }
      return { matchedCount: 0, upsertedCount: 0 };
    },
  };
  class PawapayTransaction {
    static modelName = 'PawapayTransaction';
    static async updateOne() { return { matchedCount: 1 }; }
  }
  const clock = new Date('2026-12-03T11:36:00Z');
  const pkg = { _id: '300000000000000000000001', duration: 1, categories: ['400000000000000000000001'] };
  const transaction = id => Object.assign(new PawapayTransaction(), {
    _id: id, user: '200000000000000000000001', package: pkg._id, amount: 1000, currency: 'XOF',
    status: 'SUCCESS', processed: false, verifiedPaymentAt: clock, verifiedAmount: 1000, verifiedCurrency: 'XOF',
    purchaseSnapshot: capturePurchaseSnapshot(pkg, 'XOF', 1000) });
  const service = createSettlementService({ Subscription, Package: { findById: async () => pkg }, now: () => clock });
  return { service, rows, transaction, clock };
}

test('two verified pawaPay or Kora payments for a running package give two consecutive periods', async () => {
  const f = verifiedSettlement();
  const first = await f.service.settleVerifiedPayment(f.transaction('100000000000000000000001'));
  const second = await f.service.settleVerifiedPayment(f.transaction('100000000000000000000002'));
  assert.equal(new Date(first.startDate).getTime(), f.clock.getTime());
  assert.equal(new Date(second.startDate).getTime(), new Date(first.endDate).getTime());
  assert.equal(new Date(second.endDate) - f.clock, 2 * DAY);
  const replay = await f.service.settleVerifiedPayment(f.transaction('100000000000000000000002'));
  assert.equal(f.rows.length, 2);
  assert.equal(new Date(replay.endDate).getTime(), new Date(second.endDate).getTime());
});

// ---------------------------------------------------------------------------
// AfribaPay verification cron and /me catch-up
// ---------------------------------------------------------------------------

function verification({ statuses = {}, errors = {} } = {}) {
  const calls = { checked: [], processed: [], marks: [] };
  const now = Date.now();
  const rows = [
    { _id: 'a', orderId: 'order-a', user: 'user-1', status: 'PENDING', createdAt: new Date(now - 60000) },
    { _id: 'b', orderId: 'order-b', user: 'user-1', status: 'PENDING', createdAt: new Date(now - 60000), lastCheckedAt: new Date(now - 5000) },
  ];
  const service = load('src/api/services/user/afribaPayVerificationService.js', {
    '../../models/user/AfribaPayTransaction': {
      async find(query) { calls.query = query; return rows.filter(row => !query.user || row.user === query.user); },
      async updateOne(query) { calls.marks.push(query._id); return { matchedCount: 1 }; },
    },
    './AfribaPayService': { async checkTransactionStatus(orderId) {
      calls.checked.push(orderId);
      if (errors[orderId]) throw new Error(errors[orderId]);
      return { orderId, status: statuses[orderId] || 'PENDING' };
    } },
    '../../middlewares/payment/paymentMiddleware': { async processTransactionUpdate(tx) {
      calls.processed.push(`${tx.orderId}:${tx.status}`);
      return tx.status === 'SUCCESS' ? { _id: `sub-${tx.orderId}` } : null;
    } },
  });
  return { service, calls, rows, now };
}

test('the verification scan keeps unsettled successes and pending orders, never failures or old orders', () => {
  const { service } = verification();
  const now = Date.parse('2026-12-03T12:00:00Z');
  const query = service.unsettledQuery({ user: 'user-1' }, now);
  assert.equal(query.user, 'user-1');
  assert.equal(query.processed.$ne, true);
  assert.equal(query.createdAt.$gte.getTime(), now - DAY);
  for (const status of ['FAILED', 'CANCELLED', 'CANCELED', 'REFUSED', 'ERROR', 'EXPIRED']) assert.ok(query.status.$nin.includes(status));
  for (const status of ['SUCCESS', 'PENDING']) assert.ok(!query.status.$nin.includes(status));
});

test('the cron backoff checks fresh orders every tick and older ones less often', () => {
  const { service } = verification();
  const now = Date.parse('2026-12-03T12:00:00Z');
  const at = (ageMs, lastCheckMsAgo) => ({ createdAt: new Date(now - ageMs),
    lastCheckedAt: lastCheckMsAgo === undefined ? undefined : new Date(now - lastCheckMsAgo) });
  assert.equal(service.shouldCheckNow(at(60000, 10000), now), true);
  assert.equal(service.shouldCheckNow(at(10 * 60000, 2 * 60000), now), false);
  assert.equal(service.shouldCheckNow(at(10 * 60000, 6 * 60000), now), true);
  assert.equal(service.shouldCheckNow(at(2 * 3600000, 10 * 60000), now), false);
  assert.equal(service.shouldCheckNow(at(2 * 3600000, 31 * 60000), now), true);
  assert.equal(service.shouldCheckNow(at(DAY + 1000), now), false);
});

test('/me settles a confirmed AfribaPay payment and does not re-query an order checked seconds ago', async () => {
  const h = verification({ statuses: { 'order-a': 'SUCCESS' } });
  const results = await h.service.verifyUserPendingTransactions('user-1', h.now);
  assert.deepEqual(h.calls.checked, ['order-a']);
  assert.deepEqual(h.calls.processed, ['order-a:SUCCESS']);
  assert.deepEqual(h.calls.marks, ['a']);
  assert.equal(results.length, 1);
});

test('one AfribaPay outage does not stop the cron from settling the other orders', async () => {
  const h = verification({ statuses: { 'order-b': 'SUCCESS' }, errors: { 'order-a': 'AfribaPay unavailable' } });
  const summary = await h.service.verifyAllPendingTransactions(h.now);
  assert.deepEqual([...h.calls.checked].sort(), ['order-a', 'order-b']);
  assert.deepEqual(h.calls.processed, ['order-b:SUCCESS']);
  assert.equal(summary.checked, 2); assert.equal(summary.succeeded, 1);
});
