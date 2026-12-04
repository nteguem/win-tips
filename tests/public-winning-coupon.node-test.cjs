'use strict';

// Exercise the public route/controller/service together against synthetic DB
// models. No API bootstrap, production credentials, subscriptions or ad rewards.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const service = require('../src/api/services/common/publicWinningCouponService');
const deployment = require('../src/api/services/push/appContext');
const originalAppId = process.env.APP_ID;
process.env.APP_ID = 'wintips';
test.after(() => { if (originalAppId === undefined) delete process.env.APP_ID; else process.env.APP_ID = originalAppId; });
const ticketId = '611111111111111111111111';
const categoryId = '622222222222222222222222';
let express;
try { express = require('express'); } catch (_) { /* Explicit skip below if unavailable. */ }

function load(relative, dependencies) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', relative), 'utf8'), {
    module, exports: module.exports, console: { error() {} },
    require(name) { assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency ${name}`); return dependencies[name]; },
  });
  return module.exports;
}

function matches(row, query) {
  return Object.entries(query).every(([key, value]) => {
    if (key === '$or') return value.some(condition => matches(row, condition));
    if (key === 'appIds' || key === 'appId') assert.fail('Single-tenant models must not be filtered using request app IDs');
    if (value?.$ne !== undefined) return row[key] !== value.$ne;
    if (value?.$gte !== undefined) return row[key] >= value.$gte && row[key] < value.$lt;
    return row[key] === value;
  });
}

function fixture(isVip = false) {
  const state = { now: '2026-11-08T12:00:00Z', calls: [], authCalls: 0,
    category: { _id: categoryId, isActive: true, isVip,
      name: { fr: 'Coupon du jour', en: 'Daily coupon' }, description: { fr: 'La sélection', en: 'The picks' },
      icon: 'football', successRate: 75, privateConfig: 'NEVER_PUBLIC' },
    ticket: { _id: ticketId, category: categoryId, title: 'Yesterday',
      date: new Date('2026-11-07T00:00:00Z'), closingAt: new Date('2026-11-07T20:00:00Z'),
      status: 'active', result: 'won', isVisible: true, createdBy: 'NEVER_PUBLIC' },
    predictions: [{ _id: '633333333333333333333333', ticket: ticketId, odds: 2.5, status: 'won',
      sport: { id: 'football', name: 'Football', icon: 'ball', private: 'NEVER_PUBLIC' },
      event: { id: 'away_win', label: { fr: 'Victoire B', en: 'B to win' }, description: { current: '' },
        category: 'match_result', expression: 'NEVER_PUBLIC' },
      correctionMetadata: { reason: 'NEVER_PUBLIC', correctedBy: 'NEVER_PUBLIC' },
      matchData: { id: '10001', date: '2026-11-07T19:00:00Z', status: 'FINISHED',
        league: { name: 'Test league', country: 'Portugal', logo: 'league.png', countryFlag: 'pt.png' },
        teams: { home: { id: 'a', name: 'A', logo: 'a.png' }, away: { id: 'b', name: 'B', logo: 'b.png' } },
        score: { home: 2, away: 3, provider: 'NEVER_PUBLIC' }, private: 'NEVER_PUBLIC' } }],
  };
  function makeModel(name, getRows) {
    function queryRows(query, one) {
      state.calls.push([name, query]);
      let limit = Infinity;
      return {
        select(projection) { state.calls.push([name + ':projection', projection]); return this; },
        sort() { return this; }, limit(value) { limit = value; return this; },
        async lean() {
          if (state.fail) throw new Error('NEVER_PUBLIC database credentials');
          const rows = getRows().filter(row => matches(row, query)).slice(0, limit);
          return one ? (rows[0] || null) : rows;
        },
      };
    }
    return { findOne: query => queryRows(query, true), find: query => queryRows(query, false) };
  }
  const models = { Category: makeModel('category', () => [state.category]),
    Ticket: makeModel('ticket', () => [state.ticket]), Prediction: makeModel('prediction', () => state.predictions) };
  const get = input => service.getPublicWinningCoupon({ ...input, now: state.now, models });
  const controller = load('src/api/controllers/user/publicWinningCouponController.js', {
    '../../services/common/publicWinningCouponService': { ...service, getPublicWinningCoupon: get },
    '../../services/push/appContext': deployment,
  });
  const routes = new Map();
  const guard = (_req, res) => { state.authCalls++; res.status(401).json({ success: false, code: 'AUTH_REQUIRED' }); };
  const router = load('src/api/routes/user/couponRoutes.js', {
    express: { Router() {
      const router = express ? express.Router() : {};
      const register = router.get?.bind(router);
      router.get = (route, ...handlers) => { routes.set(route, handlers); register?.(route, ...handlers); return router; };
      return router;
    } },
    '../../controllers/user/couponController': { getVipPreview() {}, getWeeklyReport() {}, getCoupons() {}, getTicketsHistory() {}, getCouponById() {} },
    '../../middlewares/user/userAuth': { protect: guard, optional(_req, _res, next) { next(); } },
    '../../middlewares/user/checkSubscription': { checkCouponsVipAccess: guard },
    '../../controllers/user/publicWinningCouponController': async (...args) => controller(...args),
    '../../controllers/user/yesterdayWinnersController': () => {},
    '../../controllers/user/couponNotificationTargetController': () => {},
    '../../services/common/couponTierQuery': require('../src/api/services/common/couponTierQuery'),
    '../../controllers/user/publicYesterdayWinnerController': () => {},
  });
  async function invoke({ id = ticketId, appId = 'other-request-app', query = { isVip: String(isVip) } } = {}) {
    const res = { code: 200, headers: {}, set(key, value) { this.headers[key] = value; return this; },
      status(code) { this.code = code; return this; }, json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; } };
    await routes.get('/winning/:ticketId')[0]({ appId, params: { ticketId: id }, query }, res);
    return res;
  }
  return { state, get, invoke, router, models };
}


for (const isVip of [false, true]) for (const date of ['2026-11-06', '2026-11-07', '2026-11-08']) {
  test(`guest reads a confirmed ${isVip ? 'VIP' : 'free'} winning coupon dated ${date}`, async () => {
    const f = fixture(isVip); f.state.ticket.date = new Date(date + 'T00:00:00Z');
    const response = await f.invoke({ query: {} });
    assert.equal(response.code, 200); assert.equal(response.headers['Cache-Control'], 'no-store');
    const data = response.body.data;
    assert.equal(data.publicResultScope, 'settled-win'); assert.equal(data.date, date);
    assert.equal(data.isVip, isVip); assert.equal(data.ticket.publicResult, true);
    assert.equal(data.ticket.predictions[0].event.label, 'Victoire B');
    assert.equal(new Date(data.validUntil) - new Date(data.generatedAt), 600000);
    assert.equal(f.state.authCalls, 0); assert.ok(!JSON.stringify(data).includes('NEVER_PUBLIC'));
  });
}
for (const [name, mutate] of Object.entries({
  hidden: s => { s.ticket.isVisible = false; }, draft: s => { s.ticket.status = 'draft'; },
  pending: s => { s.ticket.result = 'pending'; }, lost: s => { s.ticket.result = 'lost'; },
  void: s => { s.ticket.result = 'void'; }, missingCategory: s => { s.category._id = '644444444444444444444444'; },
  inactive: s => { s.category.isActive = false; }, missingTier: s => { delete s.category.isVip; },
  pendingLeg: s => { s.predictions[0].status = 'pending'; }, lostLeg: s => { s.predictions[0].status = 'lost'; },
  voidLeg: s => { s.predictions[0].status = 'void'; }, empty: s => { s.predictions = []; },
  futureTicket: s => { s.ticket.date = new Date('2026-11-09T00:00:00Z'); },
  futureLeg: s => { s.predictions[0].matchData.date = '2026-11-09T00:00:00Z'; },
  invalidDate: s => { s.ticket.date = 'invalid'; }, invalidLeg: s => { s.predictions[0].matchData.date = 'invalid'; },
  nullTicketDate: s => { s.ticket.date = null; }, nullKickoff: s => { s.predictions[0].matchData.date = null; },
  nullClosingAt: s => { s.ticket.closingAt = null; },
  invalidOdds: s => { s.predictions[0].odds = Infinity; },
  oversized: s => { s.predictions = Array(5001).fill(s.predictions[0]); },
})) test('public link refuses ' + name, async () => {
  const f = fixture(true); mutate(f.state); const response = await f.invoke();
  assert.equal(response.code, 404); assert.ok(!JSON.stringify(response.body).includes('Victoire B'));
});
test('a claim of FREE cannot override a stored VIP category; genuine winner stays public', async () => {
  const f = fixture(true); const response = await f.invoke({ query: { isVip: 'false', lang: 'en' } });
  assert.equal(response.code, 200); assert.equal(response.body.data.isVip, true);
  assert.equal(response.body.data.ticket.predictions[0].event.label, 'B to win');
});
test('a verified public winner without legacy league metadata is still readable', async () => {
  const f = fixture(true); delete f.state.predictions[0].matchData.league;
  const response = await f.invoke({ query: { lang: 'en' } });
  assert.equal(response.code, 200); assert.equal(response.body.data.publicResultScope, 'settled-win');
  assert.equal(response.body.data.ticket.predictions[0].event.label, 'B to win');
  assert.equal(f.state.authCalls, 0); assert.ok(!JSON.stringify(response.body).includes('NEVER_PUBLIC'));
});

test('old notification is still valid after midnight, but a corrected loss immediately stops access', async () => {
  const f = fixture(true); f.state.now = '2026-11-09T00:00:00Z';
  assert.equal((await f.invoke()).code, 200);
  f.state.predictions[0].status = 'lost'; assert.equal((await f.invoke()).code, 404);
});
test('invalid IDs, languages and DB outage fail closed without private errors', async () => {
  const f = fixture();
  assert.equal((await f.invoke({ id: { $ne: null } })).code, 400);
  assert.equal((await f.invoke({ query: { lang: ['fr'] } })).code, 400);
  assert.deepEqual(f.state.calls, []);
  f.state.fail = true; const response = await f.invoke();
  assert.equal(response.code, 503); assert.ok(!JSON.stringify(response.body).includes('NEVER_PUBLIC'));
});
test('real Express exposes only verified results publicly; ordinary coupon content stays authenticated',
  { skip: !express && 'Express unavailable' }, async t => {
    const f = fixture(true); const app = express();
    app.use((req, res, next) => { req.appId = 'other-request-app'; next(); });
    app.use('/api/user/coupons', f.router);
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/user/coupons/winning/${ticketId}`);
    assert.equal(response.status, 200); assert.equal((await response.json()).data.isVip, true);
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/user/coupons?isVip=true`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/user/coupons/history?isVip=true`)).status, 401);
    f.state.ticket.result = 'pending';
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/user/coupons/winning/${ticketId}`)).status, 404);
  });


test('request app ID cannot switch database identity or affect a public winner', async () => {
  const f = fixture(true);
  for (const appId of ['bigwin', 'predictfoot', { $ne: null }, undefined]) {
    assert.equal((await f.invoke({ appId, query: {} })).code, 200);
  }
  for (const [name, query] of f.state.calls.filter(([name]) => !name.includes(':'))) {
    assert.ok(!Object.hasOwn(query, 'appId') && !Object.hasOwn(query, 'appIds'), name);
  }
});

test('direct service rejects identities outside the configured deployment before DB lookup', async () => {
  const f = fixture();
  for (const appId of ['bigwin', 'predictfoot', '', { $ne: null }, undefined]) {
    assert.equal(await f.get({ appId, ticketId }), null);
  }
  assert.deepEqual(f.state.calls, []);
});

test('a second deployment uses its own fixed identity without category appIds fields', async () => {
  const previous = process.env.APP_ID;
  process.env.APP_ID = 'predictfoot';
  try {
    const f = fixture(true);
    assert.equal((await f.invoke({ appId: 'wintips', query: {} })).code, 200);
    const count = f.state.calls.length;
    assert.equal(await f.get({ appId: 'wintips', ticketId }), null);
    assert.equal(f.state.calls.length, count);
  } finally { process.env.APP_ID = previous; }
});
