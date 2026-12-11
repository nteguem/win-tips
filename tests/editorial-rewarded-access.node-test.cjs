'use strict';
// Real editorial service + real category gate reads, synthetic storage only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { createEditorialService } = require('../src/api/services/common/editorialService');
const { createEditorialRepository } = require('../src/api/services/common/editorialRepository');
const { summary } = require('../src/api/services/common/editorialService');
const realRequire = createRequire(path.join(__dirname, '../package.json'));
const date = '2026-12-11', a = 'a'.repeat(24), b = 'b'.repeat(24), user = { _id: 'c'.repeat(24) };
const otherUser = { _id: 'd'.repeat(24) };
const gate = { type: 'ad_reward', options: [{ durationMinutes: 60, adsRequired: 2 }, { durationMinutes: 1440, adsRequired: 3 }] };
const clone = value => JSON.parse(JSON.stringify(value));

function load(relative, stubs) {
  const filename = path.join(__dirname, '..', relative), module = { exports: {} };
  new Function('module', 'exports', 'require', 'console', fs.readFileSync(filename, 'utf8'))(
    module, module.exports, name => Object.hasOwn(stubs, name) ? stubs[name] :
      name.startsWith('.') ? realRequire(path.resolve(path.dirname(filename), name)) : realRequire(name), { error() {}, log() {} });
  return module.exports;
}
function item(kind = 'match', source = 'rdj_petit_journal', index = 1) {
  const payload = { source, editionDate: date, sourceId: String(index), sourceUrl: 'https://publisher.invalid/SECRET_PICK',
    kind, title: { fr: 'SECRET_PICK', en: 'SECRET_PICK_EN' }, summary: { fr: 'SECRET_PICK', en: 'SECRET_PICK_EN' },
    startsAtUtc: date + 'T19:00:00Z', sport: { key: 'football', name: 'Football' }, status: 'upcoming',
    competition: { name: 'Competition', countryCode: 'CM', logo: 'https://images.invalid/league.png' },
    teams: { home: { name: 'Home', logo: 'https://images.invalid/home.png' }, away: { name: 'Away', logo: 'https://images.invalid/away.png' } },
    artworkUrl: 'https://images.invalid/SECRET_PICK.png',
    selection: { label: { fr: 'SECRET_PICK', en: 'SECRET_PICK_EN' }, odds: 1.5 },
    analysis: { fr: [{ heading: 'Analysis', paragraphs: ['PRIVATE_ANALYSIS'] }], en: [{ heading: 'Analysis', paragraphs: ['PRIVATE_ANALYSIS_EN'] }] } };
  if (kind === 'combine') {
    delete payload.teams;
    payload.legs = [item('match', source, 11).payload, item('match', source, 12).payload];
    payload.selection.totalOdds = 2.25;
  }
  if (kind === 'horse_racing') {
    delete payload.teams;
    payload.sport = { key: 'horse_racing', name: 'Courses hippiques' };
    payload.race = { name: 'Prix Public', racecourse: 'Vincennes', meetingNumber: 1, raceNumber: 3,
      runners: [{ number: 4, name: 'PRIVATE_RUNNER' }] };
    payload.selection.orderedNumbers = [4, 2, 9];
  }
  if (kind === 'article') { delete payload.teams; payload.startsAtUtc = null; payload.status = 'unknown'; }
  return { _id: String(index).padStart(24, '0'), categoryId: a, source, sourceId: String(index), editionDate: date,
    isPublished: true, payload };
}

function fixture({ source = 'rdj_petit_journal', rows = [item(), item('match', 'rdj_petit_journal', 2)], vip = false } = {}) {
  const state = { now: Date.parse(date + 'T12:00:00Z'), docs: new Map(), subscription: false, vipAccess: false, writes: 0 };
  const category = { _id: a, isActive: true, isVip: vip, editorialSource: source, name: { fr: 'Coupon', en: 'Coupon' }, accessGate: clone(gate) };
  const access = load('src/api/services/common/accessGateService.js', {
    mongoose: {}, '../../models/common/UserAccessUnlock': {
      countDocuments: async () => [...state.docs.values()].filter(doc => doc.unlockedAt).length,
      findOne: async query => state.docs.get(`${query.user}:${query.resource}`) || null,
    },
  });
  const checks = createEditorialRepository({ subscriptionService: {
    getActiveSubscriptions: async () => state.subscription ? [{ package: 'active' }] : [],
    hasAccessToCategory: async () => state.vipAccess,
  }, accessGateService: access });
  const repo = { ...checks,
    categories: async () => [category], category: async id => String(id) === a ? category : null,
    availableDates: async () => [date], items: async (ids, day) => ids.map(String).includes(a) && day === date ? rows : [],
    item: async id => rows.find(row => row._id === id), copies: async () => [],
    reviewSummaries: async () => [], openingCounts: async () => [],
  };
  function setProgress(status, count, expiry = null, reader = user, resource = a) {
    const doc = { user: reader._id, resource, status, verifiedCount: count,
      selectedOption: clone(gate.options[0]), unlockedAt: status === 'unlocked' ? new Date(state.now - 1000) : null,
      expiresAt: expiry == null ? null : new Date(expiry),
      isAccessActive() { return this.status === 'unlocked' && (!this.expiresAt || this.expiresAt.getTime() > state.now); } };
    state.docs.set(`${reader._id}:${resource}`, doc); return doc;
  }
  return { state, category, rows, repo, setProgress,
    service: createEditorialService({ repository: repo, clock: () => new Date(state.now) }) };
}
function privateDataAbsent(data) {
  const serialized = JSON.stringify(data);
  assert.doesNotMatch(serialized, /SECRET_PICK|PRIVATE_ANALYSIS|PRIVATE_RUNNER|"selection"|"selectionPreview"|"analysis"|"orderedNumbers"|"artworkUrl"/);
}

for (const reader of [null, user]) test(`guest/member locked previews expose metadata only (${reader ? 'member' : 'guest'})`, async () => {
  const f = fixture();
  const library = await f.service.library({ user: reader });
  const detail = await f.service.edition(a, date, { user: reader });
  const feed = await f.service.feed({ user: reader });
  for (const result of [library, detail, feed]) privateDataAbsent(result);
  assert.equal(detail.locked, true); assert.equal(detail.requiresAuth, !reader);
  assert.equal(detail.selectionPreviewsAvailable, false); assert.equal(detail.inlineSelectionsComplete, false);
  assert.deepEqual(detail.gate.offers, gate.options);
  assert.equal(detail.previewItems[0].teams.away.logo, 'https://images.invalid/away.png');
  assert.equal(detail.previewItems[0].startsAtUtc, date + 'T19:00:00Z');
  for (const action of [() => f.service.content(a, date, { user: reader }), () => f.service.analysis(f.rows[0]._id, { user: reader })])
    await assert.rejects(action(), { statusCode: reader ? 403 : 401, errorCode: reader ? 'RESOURCE_LOCKED' : 'AUTH_TOKEN_MISSING' });
});

test('one shared partial progression never reveals any of the edition picks', async () => {
  const f = fixture(); f.setProgress('in_progress', 1);
  const detail = await f.service.edition(a, date, { user });
  assert.equal(detail.gate.state.verifiedCount, 1); assert.equal(detail.gate.state.adsRequired, 2);
  assert.equal(detail.gate.state.status, 'in_progress'); assert.equal(detail.itemCount, 2); privateDataAbsent(detail);
});

test('server grant reveals every event together and the gate retains its expiry for refresh', async () => {
  const f = fixture(); f.setProgress('unlocked', 2, f.state.now + 3600000);
  const detail = await f.service.edition(a, date, { user, lang: 'en' });
  assert.equal(detail.locked, false); assert.equal(detail.selectionPreviewsAvailable, true);
  assert.equal(detail.inlineSelectionsComplete, true); assert.equal(detail.gate.state.status, 'unlocked');
  assert.equal(detail.gate.state.expiresAt.getTime(), f.state.now + 3600000);
  assert.equal(detail.previewItems.length, 2);
  for (const row of detail.previewItems) assert.equal(row.selectionPreview.label, 'SECRET_PICK_EN');
  assert.equal((await f.service.content(a, date, { user })).items.length, 2);
  assert.equal((await f.service.analysis(f.rows[1]._id, { user })).analysis.fr[0].paragraphs[0], 'PRIVATE_ANALYSIS');
  // A catalogue remains a safe list even when the reader is entitled.
  assert.doesNotMatch(JSON.stringify(await f.service.library({ user })), /"selectionPreview"|"selection"|"analysis"/);
});

test('expired, wrong-user and wrong-category receipts cannot grant an edition', async () => {
  const f = fixture(); f.setProgress('unlocked', 2, f.state.now - 1);
  let detail = await f.service.edition(a, date, { user });
  assert.equal(detail.gate.state.verifiedCount, 0); assert.equal(detail.gate.state.expiresAt, null); privateDataAbsent(detail);
  f.setProgress('unlocked', 2, f.state.now + 3600000, otherUser);
  f.setProgress('unlocked', 2, f.state.now + 3600000, user, b);
  privateDataAbsent(await f.service.edition(a, date, { user }));
  await assert.rejects(f.service.content(a, date, { user }), { statusCode: 403 });
  await assert.rejects(f.service.edition(a, '2026-12-12', { user }), { statusCode: 404 });
  await assert.rejects(f.service.edition(b, date, { user }), { statusCode: 404 });
  f.setProgress('unlocked', 2, f.state.now + 1);
  assert.equal((await f.service.edition(a, date, { user })).locked, false);
  f.state.now += 2; privateDataAbsent(await f.service.edition(a, date, { user }));
});

test('subscribers bypass free ads, while paid categories require their exact VIP rights', async () => {
  const f = fixture(); f.state.subscription = true;
  assert.equal((await f.service.edition(a, date, { user })).locked, false);
  assert.equal((await f.service.edition(a, date, { user })).gate, null);
  assert.equal((await f.service.content(a, date, { user })).items.length, 2);
  const paid = fixture({ source: 'rdj_football_analysis', vip: true, rows: [item('match', 'rdj_football_analysis')] });
  paid.state.subscription = true; paid.setProgress('unlocked', 2, paid.state.now + 3600000);
  await assert.rejects(paid.service.content(a, date, { user }), { statusCode: 403, errorCode: 'SUBSCRIPTION_REQUIRED' });
  paid.state.vipAccess = true;
  assert.equal((await paid.service.content(a, date, { user })).items.length, 1);
});

test('nested legs and racing numbers stay private, then actual racing numbers are displayed after grant', async () => {
  const combined = fixture({ rows: [item('combine')] });
  const preview = await combined.service.edition(a, date, { user }); privateDataAbsent(preview);
  assert.equal(preview.previewItems[0].legs[1].teams.home.name, 'Home');
  combined.setProgress('unlocked', 2, combined.state.now + 3600000);
  const detail = await combined.service.edition(a, date, { user });
  assert.equal(detail.inlineSelectionsComplete, true); assert.equal(detail.previewItems[0].legs[1].selectionPreview.label, 'SECRET_PICK');
  delete combined.rows[0].payload.selection.label;
  const legOnly = await combined.service.edition(a, date, { user });
  assert.equal(legOnly.previewItems[0].selectionPreview, undefined);
  assert.equal(legOnly.inlineSelectionsComplete, true); // The picks belong to the legs, not a generic parent label.
  const racing = fixture({ source: 'rdj_turf_quinte', rows: [item('horse_racing', 'rdj_turf_quinte')] });
  privateDataAbsent(await racing.service.edition(a, date, { user }));
  racing.setProgress('unlocked', 2, racing.state.now + 3600000);
  const race = await racing.service.edition(a, date, { user });
  assert.equal(race.previewItems[0].selectionPreview.label, '4 – 2 – 9'); assert.equal(race.inlineSelectionsComplete, true);
  assert.deepEqual((await racing.service.content(a, date, { user })).items[0].selection.orderedNumbers, [4, 2, 9]);
});

test('plain article never advertises a generic selection heading as its complete content', async () => {
  const f = fixture({ rows: [item('article')] }); privateDataAbsent(await f.service.edition(a, date, { user }));
  f.setProgress('unlocked', 2, f.state.now + 3600000);
  const detail = await f.service.edition(a, date, { user });
  assert.equal(detail.selectionPreviewsAvailable, true); assert.equal(detail.inlineSelectionsComplete, false);
  assert.equal((await f.service.content(a, date, { user })).items[0].analysis.fr[0].paragraphs[0], 'PRIVATE_ANALYSIS');
});

test('public projection never mutates stored payloads or removes team badges', () => {
  const row = item('combine'), before = clone(row);
  privateDataAbsent(summary(row, true, 'fr', { protectSelections: true }));
  assert.deepEqual(row, before);
  assert.equal(summary(row, true, 'fr', { protectSelections: true }).legs[0].teams.home.logo, 'https://images.invalid/home.png');
});

test('legacy list, detail and history redact gated picks; the same grant reveals them together', async () => {
  const state = { granted: false, subscriber: false };
  const category = { _id: a, name: { fr: 'Public coupon', en: 'Public coupon' }, description: { fr: '' },
    isVip: false, isActive: true, accessGate: gate };
  const ticket = { _id: 'ticket', title: 'SECRET_PICK', category, date: new Date(date + 'T00:00:00Z'),
    status: 'pending', isVisible: true, predictions: [{ _id: 'prediction', odds: 1.5, status: 'pending',
      reason: 'PRIVATE_ANALYSIS', event: { id: 'event', label: { fr: 'SECRET_PICK' }, description: { current: 'SECRET_PICK' } },
      matchData: { id: 'match', date: date + 'T19:00:00Z', league: { name: 'Public competition' },
        teams: { home: { name: 'Home', logo: 'home.png' }, away: { name: 'Away', logo: 'away.png' } } } }] };
  const doc = { resource: a, expiresAt: null, isAccessActive: () => state.granted };
  const gateState = async (_userId, _category, { isSubscriber } = {}) => ({
    gated: !isSubscriber, locked: !state.granted && !isSubscriber,
    offers: gate.options, state: state.granted ? { status: 'unlocked', expiresAt: null } : null, unlockCount: 0,
  });
  const controller = load('src/api/controllers/user/couponController.js', {
    '../../services/common/ticketService': { getTickets: async () => ({ data: [ticket] }),
      getTicketById: async () => ticket, getTicketsByDateRange: async () => [ticket] },
    '../../services/user/subscriptionService': { getActiveSubscriptions: async () => state.subscriber ? [{ package: 'vip' }] : [] },
    '../../services/common/accessGateService': { categoryIsGated: value => !!value.accessGate,
      countCategoryUnlocks: async () => new Map(), publicOption: value => value,
      buildState: value => value?.isAccessActive() ? { status: 'unlocked', expiresAt: null } : null, getCategoryGateState: gateState },
    '../../models/common/UserAccessUnlock': { find: async () => state.granted ? [doc] : [] },
    '../../models/common/Category': { pickLang: value => value?.fr || '' },
    '../../services/common/editorialLegacyBridge': { showLegacyTicket: () => true },
  });
  async function invoke(method, reader) {
    const res = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
    await controller[method]({ params: { id: 'ticket' }, query: { isVip: 'false', lang: 'fr' }, user: reader }, res);
    assert.equal(res.statusCode, 200); return res.body;
  }
  for (const method of ['getCoupons', 'getCouponById', 'getTicketsHistory']) {
    for (const reader of [null, user]) privateDataAbsent(await invoke(method, reader));
    state.granted = true;
    assert.match(JSON.stringify(await invoke(method, user)), /SECRET_PICK/);
    state.granted = false; state.subscriber = true;
    assert.match(JSON.stringify(await invoke(method, user)), /SECRET_PICK/);
    state.subscriber = false;
  }
});

test('access polling uses the same subscriber bypass as editorial content and cannot cache old ad state', async () => {
  let starts = 0;
  const controller = load('src/api/controllers/user/accessController.js', {
    mongoose: { Types: { ObjectId: { isValid: () => true } } },
    '../../models/common/Category': { findOne: async () => ({ _id: a, isActive: true, isVip: false, accessGate: gate }) },
    '../../services/user/subscriptionService': { getActiveSubscriptions: async () => [{ package: 'other-active-package' }] },
    '../../services/common/accessGateService': { categoryIsGated: () => true,
      getCategoryGateState: async (_user, _category, options) => {
        assert.equal(options.isSubscriber, true); return { gated: false, locked: false, offers: [], state: null };
      }, startOrSwitchUnlock: async () => { starts++; } },
    '../../../utils/catchAsync': handler => handler,
  });
  const req = { params: { categoryId: a }, user, body: { durationMinutes: 60 } };
  const res = { headers: {}, statusCode: 200, set(key, value) { this.headers[key] = value; return this; },
    status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  await controller.getCategoryAccessState(req, res);
  assert.equal(res.headers['Cache-Control'], 'private, no-store');
  assert.equal(res.body.data.locked, false); assert.equal(res.body.data.state, null);
  await assert.rejects(controller.unlockCategory(req, res), { statusCode: 400 }); assert.equal(starts, 0);
});

test('automatic push does not disclose gated article picks through its title, generated copy or artwork', async () => {
  const { message } = require('../src/api/services/common/editorialNotifications');
  const row = item('article'), category = { _id: a, isVip: false, editorialSource: 'rdj_petit_journal', accessGate: gate };
  const group = { source: 'rdj_petit_journal', editionDate: date, category, items: [row],
    editorialCopy: { body: { fr: 'SECRET_PICK', en: 'SECRET_PICK_EN' }, notificationBody: { fr: 'SECRET_PICK', en: 'SECRET_PICK_EN' } } };
  for (const lang of ['fr', 'en']) privateDataAbsent(message('wintips', group, lang));
  const chain = value => ({ select() { return this; }, sort() { return this; }, limit() { return this; },
    maxTimeMS() { return this; }, lean: async () => value });
  const loadPreview = load('src/api/services/push/publicNotificationPreview.js', {
    '../../models/common/Category': { findOne: () => chain(category) },
    '../../models/common/EditorialItem': { find: () => chain([{ payload: {
      kind: 'article', teams: item().payload.teams, artworkUrl: 'https://images.invalid/SECRET_PICK.png',
    } }]) },
  });
  const preview = await loadPreview({ action: 'journal', categoryId: a, editionDate: date });
  assert.equal(preview.images, undefined); privateDataAbsent(preview);
  assert.equal(preview.preview[0].teams.away.name, 'Away');
  category.accessGate = null;
  assert.equal((await loadPreview({ action: 'journal', categoryId: a, editionDate: date })).images, 'https://images.invalid/SECRET_PICK.png');
});
