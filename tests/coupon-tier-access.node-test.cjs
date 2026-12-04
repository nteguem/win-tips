'use strict';
// Real controllers, Express router and tier parser. Storage/auth transports are
// bounded in-memory fixtures; no DB, endpoint, credentials or push is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const express = require('express');
const request = require('supertest');
const ROOT = path.resolve(__dirname, '..');
const realRequire = createRequire(path.join(ROOT, 'package.json'));
const FREE = '111111111111111111111111', ALLOWED = '222222222222222222222222', DENIED = '333333333333333333333333';
function ticket(id, isVip, pick) {
  return { _id: 'ticket-' + id, title: isVip ? 'VIP fixture' : 'Free fixture',
    date: '2026-11-12T00:00:00.000Z', closingAt: '2026-11-12T18:00:00.000Z',
    status: 'closed', isVisible: true,
    category: { _id: id, name: { fr: id, en: id }, description: { fr: '', en: '' },
      icon: '', successRate: 80, isVip, isActive: true },
    predictions: [{ _id: 'prediction-' + id, odds: 2.5, status: 'won',
      sport: { id: 'football', name: 'Football' }, reason: pick,
      event: { id: 'event-' + id, label: { fr: pick, en: pick }, description: { current: pick }, category: 'fixture' },
      matchData: { id: 'match-' + id, date: '2026-11-12T16:00:00.000Z', status: 'finished',
        league: { name: 'Fixture League' }, teams: { home: { name: 'Home' }, away: { name: 'Away' } } } }],
  };
}
function harness() {
  const counters = { storage: 0, entitlement: 0, optional: 0, protect: 0, vip: 0 };
  const rows = [ticket(FREE, false, 'FREE_PICK'), ticket(ALLOWED, true, 'VIP_ALLOWED_PICK'), ticket(DENIED, true, 'PRIVATE_DENIED_PICK')];
  const controllerStubs = {
    '../../services/common/ticketService': {
      async getTickets() { counters.storage++; return { data: rows }; },
      async getTicketsByDateRange() { counters.storage++; return rows; },
    },
    '../../services/user/subscriptionService': {
      async getUserVipCategories(id) { assert.equal(id, 'member'); counters.entitlement++; return [{ _id: ALLOWED }]; },
    },
    '../../services/common/accessGateService': { categoryIsGated: () => false },
    '../../models/common/UserAccessUnlock': { find: () => { throw new Error('Unexpected gated storage'); } },
    '../../models/common/Category': { pickLang: (value, lang) => value?.[lang] || value?.fr || '' },
    '../../services/common/editorialLegacyBridge': { showLegacyTicket: () => true },
  };
  function load(relative, stubs) {
    const filename = path.join(ROOT, relative), module = { exports: {} };
    new Function('module', 'exports', 'require', 'console', fs.readFileSync(filename, 'utf8'))(
      module, module.exports, name => {
        if (Object.hasOwn(stubs, name)) return stubs[name];
        return name.startsWith('.') ? realRequire(path.resolve(path.dirname(filename), name)) : realRequire(name);
      }, { log() {}, error() {} });
    return module.exports;
  }
  const controller = load('src/api/controllers/user/couponController.js', controllerStubs);
  const noop = (_req, res) => res.sendStatus(204);
  const router = load('src/api/routes/user/couponRoutes.js', {
    '../../controllers/user/couponController': controller,
    '../../middlewares/user/userAuth': {
      optional(req, _res, next) { counters.optional++; if (req.get('authorization') === 'test-member') req.user = { _id: 'member' }; next(); },
      protect(req, res, next) { counters.protect++; if (req.get('authorization') !== 'test-member') return res.status(401).json({ success: false }); req.user = { _id: 'member' }; next(); },
    },
    '../../middlewares/user/checkSubscription': { checkCouponsVipAccess(req, res, next) {
      counters.vip++; if (req.get('x-test-vip') !== 'yes') return res.status(403).json({ success: false }); next();
    } },
    '../../controllers/user/publicWinningCouponController': noop,
    '../../controllers/user/couponNotificationTargetController': noop,
  });
  const app = express(); app.set('query parser', 'extended'); app.use('/coupons', router);
  return { app, controller, counters };
}
function freeOnly(body) {
  const output = JSON.stringify(body);
  assert.match(output, /FREE_PICK/);
  assert.doesNotMatch(output, /VIP_ALLOWED_PICK|PRIVATE_DENIED_PICK/);
}
function allowedOnly(body) {
  const output = JSON.stringify(body);
  assert.match(output, /VIP_ALLOWED_PICK/);
  assert.doesNotMatch(output, /FREE_PICK|PRIVATE_DENIED_PICK/);
}
async function direct(controller, name, query, user) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  await controller[name]({ query, user }, res);
  return res;
}
test('tier parser defaults only omission to free and rejects non-string/ambiguous values', () => {
  const { couponTierQuery } = require('../src/api/services/common/couponTierQuery');
  assert.equal(couponTierQuery(undefined), 'false');
  for (const value of ['true', 'false']) assert.equal(couponTierQuery(value), value);
  for (const value of [null, '', 'null', 'undefined', 'TRUE', 'False', 'all', ' true ', true, false, 0, 1, [], ['true'], ['false', 'true'], {}, { value: 'true' }]) {
    assert.equal(couponTierQuery(value), null);
  }
});
for (const [method, route] of [['getCoupons', '/coupons'], ['getTicketsHistory', '/coupons/history']]) {
  test(method + ': omitted tier remains compatible for guests and authenticated users, returning free only', async () => {
    const { app, counters } = harness();
    freeOnly((await request(app).get(route).expect(200)).body);
    freeOnly((await request(app).get(route).set('authorization', 'test-member').set('x-test-vip', 'yes').expect(200)).body);
    freeOnly((await request(app).get(route + '?isVip=false').expect(200)).body);
    assert.equal(counters.optional, 3); assert.equal(counters.protect, 0); assert.equal(counters.vip, 0);
    assert.equal(counters.entitlement, 0); assert.equal(counters.storage, 3);
  });
  test(method + ': route rejects malformed/repeated/object tier before auth or storage', async () => {
    const { app, counters } = harness();
    for (const query of ['isVip=', 'isVip=all', 'isVip=null', 'isVip=TRUE', 'isVip=0', 'isVip=false&isVip=true', 'isVip[]=true', 'isVip[x]=true']) {
      const result = await request(app).get(route + '?' + query).expect(400);
      assert.doesNotMatch(JSON.stringify(result.body), /FREE_PICK|VIP_ALLOWED_PICK|PRIVATE_DENIED_PICK/);
    }
    assert.deepEqual(counters, { storage: 0, entitlement: 0, optional: 0, protect: 0, vip: 0 });
  });
  test(method + ': VIP route requires auth plus VIP middleware and still enforces actual category rights', async () => {
    const { app, counters } = harness();
    await request(app).get(route + '?isVip=true').expect(401);
    await request(app).get(route + '?isVip=true').set('authorization', 'test-member').expect(403);
    allowedOnly((await request(app).get(route + '?isVip=true').set('authorization', 'test-member').set('x-test-vip', 'yes').expect(200)).body);
    assert.equal(counters.protect, 3); assert.equal(counters.vip, 2); assert.equal(counters.storage, 1);
    assert.equal(counters.entitlement, 1); assert.equal(counters.optional, 0);
  });
  test(method + ': direct controller invocation cannot bypass tier validation, auth or category filtering', async () => {
    const { controller, counters } = harness();
    freeOnly((await direct(controller, method, {})).body);
    freeOnly((await direct(controller, method, {}, { _id: 'member' })).body);
    const before = counters.storage;
    for (const value of [null, '', ['true'], { $ne: false }, 'all', true, false]) {
      assert.equal((await direct(controller, method, { isVip: value }, { _id: 'member' })).statusCode, 400);
    }
    assert.equal((await direct(controller, method, { isVip: 'true' })).statusCode, 401);
    assert.equal(counters.storage, before);
    allowedOnly((await direct(controller, method, { isVip: 'true' }, { _id: 'member' })).body);
    assert.equal(counters.entitlement, 1);
  });
}
