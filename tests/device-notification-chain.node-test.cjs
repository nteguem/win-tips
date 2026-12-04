'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const modules = require('./support/notification-module-loader.cjs');
const owner = '111111111111111111111111', other = '222222222222222222222222';
const input = { deviceId: 'fixture-device', platform: 'android', fcmToken: 'fixture-token' };

function store() {
  const rows = [], writes = [], queries = [];
  const matches = (row, query) => Object.entries(query).every(([key, value]) => {
    if (value && typeof value === 'object' && '$ne' in value) return row[key] !== value.$ne;
    if (value === null) return row[key] == null;
    return String(row[key]) === String(value);
  });
  class Device {
    constructor(data) { Object.assign(this, { isActive: true }, data); }
    async save() { if (!rows.includes(this)) rows.push(this); writes.push('save'); return this; }
    async linkToUser(userId) { this.user = userId; this.userType = 'registered'; return this.save(); }
    async unlinkFromUser() { this.user = null; this.userType = 'guest'; return this.save(); }
    static async findOne(query) { queries.push(query); return rows.find(row => matches(row, query)) || null; }
    static async updateMany(query) { queries.push(query); writes.push('transfer'); }
    static async findOneAndUpdate(query, update) {
      queries.push(query); const row = rows.find(value => matches(value, query));
      if (!row) return null;
      writes.push('update'); Object.assign(row, update.$set || update); return row;
    }
  }
  const load = modules({ 'src/api/models/common/Device.js': Device });
  return { rows, writes, queries, Device, load, service: load('src/api/services/common/deviceService.js') };
}

test('registration persists 0/1/2 capability and consent; old refresh cannot reset explicit opt-out', async () => {
  const h = store();
  await h.service.registerDevice({ ...input, nativeNotificationActionsVersion: 2, notificationsEnabled: false, language: 'en-GB' });
  assert.equal(h.rows[0].nativeNotificationActionsVersion, 2); assert.equal(h.rows[0].notificationsEnabled, false); assert.equal(h.rows[0].language, 'en');
  await h.service.registerDevice(input);
  assert.equal(h.rows[0].nativeNotificationActionsVersion, 2); assert.equal(h.rows[0].notificationsEnabled, false);
  for (const version of [0, 1]) {
    await h.service.registerDevice({ ...input, nativeNotificationActionsVersion: version });
    assert.equal(h.rows[0].nativeNotificationActionsVersion, version);
  }
});

test('invalid registration metadata is rejected before any storage query or write', async () => {
  for (const patch of [{ nativeNotificationActionsVersion: '2' }, { nativeNotificationActionsVersion: null },
    { nativeNotificationActionsVersion: 3 }, { notificationsEnabled: 'false' }, { language: 'de' }]) {
    const h = store();
    await assert.rejects(h.service.registerDevice({ ...input, ...patch }), error => error.statusCode === 400);
    assert.equal(h.queries.length, 0); assert.equal(h.writes.length, 0);
  }
});

test('new FCM-only device omits indexed playerId instead of storing null', async () => {
  const h = store();
  await h.service.registerDevice(input); await h.service.registerDevice({ ...input, deviceId: 'second', fcmToken: 'second-token' });
  assert.equal(h.rows.length, 2); assert.ok(h.rows.every(row => !Object.hasOwn(row, 'playerId')));
  const model = require('../src/api/models/common/Device');
  assert.equal(model.schema.path('playerId').defaultValue, undefined);
  for (const value of [0, 1, 2]) assert.equal(new model({ ...input, nativeNotificationActionsVersion: value }).validateSync(), undefined);
  assert.ok(new model({ ...input, nativeNotificationActionsVersion: 3 }).validateSync().errors.nativeNotificationActionsVersion);
  const doc = new model(input); assert.equal(Object.hasOwn(doc.toObject(), 'playerId'), false);
});

test('refresh keeps existing owner, consent and native version; authenticated foreign user cannot take it over', async () => {
  const h = store();
  await h.service.registerDevice({ ...input, user: owner, notificationsEnabled: false, nativeNotificationActionsVersion: 2 });
  await h.service.registerDevice(input);
  assert.equal(h.rows[0].user, owner); assert.equal(h.rows[0].notificationsEnabled, false);
  const before = h.writes.length;
  await assert.rejects(h.service.registerDevice({ ...input, user: other, notificationsEnabled: true }), error => error.statusCode === 403);
  assert.equal(h.rows[0].user, owner); assert.equal(h.rows[0].notificationsEnabled, false); assert.equal(h.writes.length, before);
});

test('guest refresh cannot redirect an owned device token or provider identifier', async () => {
  const h = store();
  await h.service.registerDevice({ ...input, user: owner, playerId: 'owner-player' });
  await h.service.registerDevice({ ...input, fcmToken: 'guest-token', playerId: 'guest-player', notificationsEnabled: false });
  assert.equal(h.rows[0].fcmToken, input.fcmToken); assert.equal(h.rows[0].playerId, 'owner-player');
  assert.equal(h.rows[0].notificationsEnabled, false);
  await h.service.registerDevice({ ...input, user: owner, fcmToken: 'rotated-owner-token' });
  assert.equal(h.rows[0].fcmToken, 'rotated-owner-token');
});

test('device identifiers reject object/array injection before any database operation', async () => {
  for (const deviceId of [{ $ne: null }, [], '', '   ', 'x'.repeat(257)]) {
    const h = store();
    await assert.rejects(h.service.registerDevice({ ...input, deviceId }), error => error.statusCode === 400);
    assert.equal(h.queries.length, 0); assert.equal(h.writes.length, 0);
  }
});

test('provider identifiers cannot inject a token-transfer query', async () => {
  for (const patch of [{ fcmToken: { $ne: null } }, { fcmToken: ['token'] }, { playerId: { $ne: null } }, { platform: { $ne: null } }]) {
    const h = store();
    await assert.rejects(h.service.registerDevice({ ...input, ...patch }), error => error.statusCode === 400);
    assert.equal(h.queries.length, 0); assert.equal(h.writes.length, 0);
  }
});

test('foreign token aliases cannot detach an owned endpoint into another account or guest record', async () => {
  for (const user of [other, null]) {
    const h = store();
    await h.service.registerDevice({ ...input, user: owner });
    await h.service.registerDevice({ ...input, deviceId: 'other-device', fcmToken: 'other-token', user });
    const before = h.writes.length;
    await assert.rejects(h.service.registerDevice({ ...input, deviceId: 'other-device', user }), error => error.statusCode === 403);
    assert.equal(h.writes.length, before);
    assert.equal(h.rows[0].user, owner); assert.equal(h.rows[0].fcmToken, input.fcmToken);
  }
});

test('a delayed registration save cannot overwrite an owner that changed after its read', async () => {
  let persistedToken = 'original-token';
  const stale = { deviceId: input.deviceId, user: owner, fcmToken: 'original-token',
    async save() {
      if (this.$where?.user !== other) throw Object.assign(new Error('changed owner'), { name: 'DocumentNotFoundError' });
      persistedToken = this.fcmToken; return this;
    } };
  const service = modules({ 'src/api/models/common/Device.js': { async findOne(query) { return query.deviceId === input.deviceId ? stale : null; }, async updateMany() {} } })('src/api/services/common/deviceService.js');
  await assert.rejects(service.registerDevice({ ...input, user: owner }), error => error.statusCode === 409);
  assert.equal(persistedToken, 'original-token');
});

test('link/unlink/deactivation require actual owner; logout then new account can register', async () => {
  const h = store();
  await h.service.registerDevice({ ...input, user: owner });
  for (const run of [() => h.service.linkDeviceToUser(input.deviceId, other),
    () => h.service.unlinkDeviceFromUser(input.deviceId, other), () => h.service.unlinkDeviceFromUser(input.deviceId),
    () => h.service.deactivateDevice(input.deviceId, other)]) {
    const before = h.writes.length;
    await assert.rejects(run(), error => error.statusCode === 403);
    assert.equal(h.rows[0].user, owner); assert.equal(h.writes.length, before);
  }
  await h.service.unlinkDeviceFromUser(input.deviceId, owner);
  assert.equal(h.rows[0].user, null);
  await h.service.registerDevice({ ...input, user: other }); assert.equal(h.rows[0].user, other);
  await h.service.deactivateDevice(input.deviceId, other); assert.equal(h.rows[0].isActive, false);
});

test('device metadata update cannot smuggle user/userType/device identity or opt-out resets', async () => {
  const h = store(); await h.service.registerDevice({ ...input, user: owner, notificationsEnabled: false, nativeNotificationActionsVersion: 2 });
  await h.service.updateDevice(input.deviceId, { user: other, userType: 'vip', deviceId: 'other-device', language: 'fr' }, owner);
  assert.equal(h.rows[0].user, owner); assert.equal(h.rows[0].userType, 'registered'); assert.equal(h.rows[0].deviceId, input.deviceId);
  assert.equal(h.rows[0].notificationsEnabled, false); assert.equal(h.rows[0].nativeNotificationActionsVersion, 2);
  await assert.rejects(h.service.updateDevice(input.deviceId, { language: 'en' }, other), error => error.statusCode === 403);
});

test('register controller forwards capability and only authenticated identity; body user is ignored', async () => {
  let actual;
  const controller = modules({ 'src/api/services/common/deviceService.js': { async registerDevice(data) { actual = data; return {}; } } })('src/api/controllers/common/deviceController.js');
  await new Promise((resolve, reject) => controller.registerDevice({ user: { id: owner }, body: { ...input, user: other,
    userType: 'vip', notificationsEnabled: false, nativeNotificationActionsVersion: 2 } },
  { status() { return this; }, json: resolve }, reject));
  assert.equal(actual.user, owner); assert.equal(actual.notificationsEnabled, false); assert.equal(actual.nativeNotificationActionsVersion, 2);
  assert.equal(actual.userType, undefined);
});

test('public registration validates optional JWT and active account in this deployment database', async () => {
  const secretBefore = process.env.JWT_USER_SECRET; process.env.JWT_USER_SECRET = 'synthetic-test-only-secret';
  try {
    const accounts = new Map([[owner, { id: owner, _id: owner, isActive: true }], [other, { id: other, isActive: false }]]);
    const h = store();
    const auth = modules({ 'src/api/models/user/User.js': { async findById(id) { return accounts.get(id); } } })('src/api/middlewares/user/userAuth.js');
    const load = modules({ 'src/api/services/common/deviceService.js': h.service, 'src/api/middlewares/user/userAuth.js': auth });
    const app = express(); app.use(express.json()); app.use('/devices', load('src/api/routes/common/deviceRoutes.js'));
    app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ error: error.code }));
    for (const [suffix, claims, expected] of [['valid', { id: owner, type: 'user' }, owner],
      ['inactive', { id: other, type: 'user' }, null], ['wrong-type', { id: owner, type: 'admin' }, null],
      ['missing', { id: '333333333333333333333333', type: 'user' }, null],
      ['wrong-app', { id: owner, type: 'user', appId: 'predictfoot' }, null]]) {
      const token = jwt.sign(claims, process.env.JWT_USER_SECRET, { expiresIn: '1h' });
      const result = await request(app).post('/devices/register').set('Authorization', 'Bearer ' + token)
        .send({ ...input, deviceId: suffix, fcmToken: suffix, user: other, nativeNotificationActionsVersion: 2, notificationsEnabled: false }).expect(200);
      if (expected === null) assert.equal(Object.hasOwn(result.body.data, 'user'), false); else assert.equal(result.body.data.user, expected);
      assert.equal(Object.hasOwn(result.body.data, 'fcmToken'), false);
      assert.equal(Object.hasOwn(result.body.data, 'fcmTokenSource'), false);
      assert.equal(Object.hasOwn(result.body.data, 'fcmTokenUpdatedAt'), false);
      assert.equal(result.body.data.nativeNotificationActionsVersion, 2);
    }
    await request(app).post('/devices/register').set('Authorization', 'Bearer invalid').send({ ...input, deviceId: 'invalid', user: owner }).expect(200);
    assert.equal(h.rows.at(-1).user, null);
    accounts.set(other, { id: other, _id: other, isActive: true });
    const ownerJwt = jwt.sign({ id: owner, type: 'user' }, process.env.JWT_USER_SECRET, { expiresIn: '1h' });
    const otherJwt = jwt.sign({ id: other, type: 'user' }, process.env.JWT_USER_SECRET, { expiresIn: '1h' });
    for (const endpoint of ['register', 'link', 'unlink']) {
      await request(app).post('/devices/' + endpoint).set('Authorization', 'Bearer ' + otherJwt)
        .send({ ...input, deviceId: 'valid' }).expect(403);
    }
    await request(app).delete('/devices/valid').set('Authorization', 'Bearer ' + otherJwt).expect(403);
    assert.equal(h.rows.find(row => row.deviceId === 'valid').user, owner);
    await request(app).post('/devices/unlink').set('Authorization', 'Bearer ' + ownerJwt).send({ deviceId: 'valid' }).expect(200);
    await request(app).post('/devices/register').set('Authorization', 'Bearer ' + otherJwt).send({ ...input, deviceId: 'valid' }).expect(200);
    assert.equal(h.rows.find(row => row.deviceId === 'valid').user, other);
    h.rows.find(row => row.deviceId === 'valid').playerId = 'private-legacy-recipient';
    const guest = await request(app).post('/devices/register').send({ ...input, deviceId: 'valid' }).expect(200);
    assert.equal(Object.hasOwn(guest.body.data, 'fcmToken'), false); assert.equal(Object.hasOwn(guest.body.data, 'user'), false);
    assert.equal(Object.hasOwn(guest.body.data, 'playerId'), false);
    assert.equal(h.rows.find(row => row.deviceId === 'valid').user, other);
  } finally {
    if (secretBefore === undefined) delete process.env.JWT_USER_SECRET; else process.env.JWT_USER_SECRET = secretBefore;
  }
});
