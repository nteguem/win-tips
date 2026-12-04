'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { createRequire } = require('node:module');
const ROOT = path.resolve(__dirname, '..');
const apiRequire = createRequire(path.join(ROOT, 'package.json'));
const { createCouponNotificationTargetService } = require('../src/api/services/common/couponNotificationTargetService');
const { createController } = require('../src/api/controllers/user/couponNotificationTargetController');
const originalAppId = process.env.APP_ID; process.env.APP_ID = 'wintips';
test.after(() => { if (originalAppId === undefined) delete process.env.APP_ID; else process.env.APP_ID = originalAppId; });
const tid = '111111111111111111111111', cid = '222222222222222222222222';
const privateData = { event: { label: 'SECRET PICK' }, odds: 67, prediction: 'SECRET', analysis: 'PRIVATE', stake: 90000 };
function fixture({ visible = true, draft = false, accessible = true, isVip = true, gated = false, editorialSource = null, archived = false } = {}) {
  const queries = [], projection = [];
  const chain = result => ({ select(fields) { projection.push(fields); return this; },
    maxTimeMS(value) { assert.ok(value > 0 && value <= 1000); return this; },
    sort() { return this; }, limit(value) { assert.equal(value, 2); return this; },
    lean: async () => result, then(resolve, reject) { return Promise.resolve(result).then(resolve, reject); } });
  const ticket = { _id: tid, category: cid, isVisible: visible, date: '2026-11-16T00:00:00Z', closingAt: '2026-11-16T22:00:00Z', status: draft ? 'draft' : 'active', ...privateData };
  const category = { _id: cid, name: { fr: 'Le Coup Sur', en: 'Sure Bet' }, description: { fr: 'Programme', en: 'Fixtures' }, icon: 'star',
    isVip, isActive: true, editorialSource, catalogueArchived: archived, accessGate: gated ? { type: 'ad_reward', options: [{ durationMinutes: 60, adsRequired: 2 }] } : null };
  const predictions = [{ ...privateData, matchData: { teams: { home: { name: 'France', logo: 'https://assets.example.com/fr.png' },
    away: { name: 'Italie', logo: 'https://assets.example.com/it.png' } }, league: { name: 'Nations League' }, date: '2026-11-16T19:45:00Z', ...privateData } }];
  const service = createCouponNotificationTargetService({
    Ticket: { findOne(query) { queries.push(['ticket', query]); assert.equal(query.isVisible, true); assert.deepEqual(query.status, { $ne: 'draft' }); return chain(visible && !draft ? ticket : null); } },
    Category: { findOne(query) { queries.push(['category', query]); assert.equal(query._id, cid); assert.equal(query.isActive, true);
      assert.ok(!Object.hasOwn(query, '$or')); assert.ok(!Object.hasOwn(query, 'appId')); assert.ok(!Object.hasOwn(query, 'appIds')); return chain(accessible ? category : null); } },
    Prediction: { find(query) { queries.push(['fixtures', query]); return chain(predictions); }, countDocuments(query) { queries.push(['count', query]); return chain(5); } },
  });
  return { service, queries, projection };
}
test('public identity has exact ticket/category and public fixtures, zero protected content or access grants', async () => {
  const data = fixture();
  const result = await data.service.get({ appId: 'wintips', ticketId: tid, lang: 'en' });
  assert.deepEqual(Object.keys(result).sort(), ['category', 'coupon', 'preview']);
  assert.deepEqual(Object.keys(result.coupon).sort(), ['accessMode', 'closingAt', 'date', 'id', 'status', 'totalPredictions']);
  assert.equal(result.category.name, 'Sure Bet'); assert.equal(result.category.id, cid); assert.equal(result.coupon.id, tid);
  assert.equal(result.coupon.accessMode, 'vip'); assert.equal(result.coupon.totalPredictions, 5);
  assert.equal(result.preview[0].homeName, 'France'); assert.equal(result.preview[0].awayName, 'Italie');
  assert.equal(result.preview[0].startsAt, '2026-11-16T19:45:00.000Z');
  assert.doesNotMatch(JSON.stringify(result), /SECRET|PRIVATE|"odds"|"predictions"|"event"|"analysis"|"stake"|"canRead"/u);
  assert.ok(data.projection.every(value => !/event|odds|selection|analysis|stake/u.test(value)));
});
for (const setting of [{ visible: false }, { draft: true }, { accessible: false }]) test('hidden/draft/inaccessible deployment ticket returns no metadata: ' + JSON.stringify(setting), async () => {
  const result = await fixture(setting).service.get({ appId: 'wintips', ticketId: tid });
  assert.equal(result, null);
});
test('malformed resource/app/language cannot query storage', async () => {
  const data = fixture();
  for (const query of [{ appId: 'unknown', ticketId: tid }, { appId: 'wintips', ticketId: 'bad' },
    { appId: 'wintips', ticketId: { $ne: null } }, { appId: 'wintips', ticketId: tid, lang: 'de' }]) assert.equal(await data.service.get(query), null);
  assert.deepEqual(data.queries, []);
});
for (const [setting, expected] of [[{ isVip: false }, 'free'], [{ isVip: false, gated: true }, 'ad_reward']]) test('mode is actual current category configuration: ' + expected, async () => {
  assert.equal((await fixture(setting).service.get({ appId: 'wintips', ticketId: tid })).coupon.accessMode, expected);
});
test('actual router exposes preview to guest/optional auth while content remains protected', async () => {
  const data = fixture();
  const metadata = createController({ service: data.service });
  let optionalCalls = 0, protectedCalls = 0;
  const noop = (_req, res) => res.sendStatus(204);
  const stubs = {
    '../../controllers/user/couponController': new Proxy({}, { get: () => noop }),
    '../../middlewares/user/userAuth': {
      optional(req, _res, next) { optionalCalls++; if (req.get('Authorization')) req.user = { id: 'test-user' }; next(); },
      protect(_req, res) { protectedCalls++; res.sendStatus(401); },
    },
    '../../middlewares/user/checkSubscription': { checkCouponsVipAccess: noop },
    '../../controllers/user/publicYesterdayWinnerController': noop,
    '../../controllers/user/publicWinningCouponController': (_req, res) => res.sendStatus?.(204),
    '../../controllers/user/yesterdayWinnersController': noop,
    '../../controllers/user/couponNotificationTargetController': metadata,
  };
  const module = { exports: {} };
  const filename = path.join(ROOT, 'src/api/routes/user/couponRoutes.js');
  new Function('module', 'exports', 'require', fs.readFileSync(filename, 'utf8'))(module, module.exports, name => {
    if (Object.hasOwn(stubs, name)) return stubs[name];
    if (name.startsWith('.')) return apiRequire(path.resolve(path.dirname(filename), name));
    return apiRequire(name);
  });
  const app = express(); app.use((req, _res, next) => { req.appId = 'untrusted-request-app'; next(); }); app.use('/api/user/coupons', module.exports);
  const guest = await request(app).get('/api/user/coupons/' + tid + '/preview').expect(200);
  const member = await request(app).get('/api/user/coupons/' + tid + '/preview').set('Authorization', 'test').expect(200);
  assert.deepEqual(guest.body, member.body); assert.equal(guest.headers['cache-control'], 'no-store');
  await request(app).get('/api/user/coupons/bad/preview').expect(404);
  await request(app).get('/api/user/coupons?isVip=true').expect(401);
  await request(app).get('/api/user/coupons/history?isVip=true').expect(401);
  assert.equal(optionalCalls, 0); assert.equal(protectedCalls, 2);
});
test('a preview storage outage gives 503 without leaking internal errors or private rows', async () => {
  const app = express(); app.get('/preview', createController({ service: { get: async () => { throw new Error('PRIVATE STORAGE CREDENTIAL'); } } }));
  const result = await request(app).get('/preview').expect(503);
  assert.equal(result.body.code, 'COUPON_PREVIEW_UNAVAILABLE'); assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE/u);
});


test('preview controller ignores untrusted request identity and only publishes navigation metadata', async () => {
  const data = fixture();
  const app = express();
  app.use((req, _res, next) => { req.appId = { $ne: null }; req.user = { email: 'PRIVATE', isVip: true }; next(); });
  app.get('/preview/:id', createController({ service: data.service }));
  const result = await request(app).get('/preview/' + tid).expect(200);
  assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE|SECRET|"email"|"user"|"predictions"/u);
  for (const [, query] of data.queries) {
    assert.ok(!Object.hasOwn(query, 'appId') && !Object.hasOwn(query, 'appIds'));
  }
});

test('a preview from a different deployment is rejected before querying any model', async () => {
  const data = fixture();
  assert.equal(await data.service.get({ appId: 'predictfoot', ticketId: tid }), null);
  assert.deepEqual(data.queries, []);
});

for (const setting of [{ editorialSource: 'rdj_football' }, { archived: true }]) {
  test('retired legacy catalogue identity cannot send an old notification to checkout: ' + JSON.stringify(setting), async () => {
    const data = fixture(setting);
    assert.equal(await data.service.get({ appId: 'wintips', ticketId: tid }), null);
    assert.deepEqual(data.queries.map(([name]) => name), ['ticket', 'category']);
  });
}
