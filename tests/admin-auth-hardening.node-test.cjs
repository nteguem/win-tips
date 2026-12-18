const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const sift = require('sift').default;

process.env.JWT_ADMIN_SECRET = 'test-admin-secret';
process.env.JWT_USER_SECRET = 'test-mobile-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
const root = path.resolve(__dirname, '..');
const id = '0123456789abcdef01234567';
const copy = value => value == null ? value : structuredClone(value);

function load(file, dependencies = {}) {
  const filename = path.join(root, file);
  const nativeRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, process, Buffer, console, Date, setTimeout, clearTimeout,
    __dirname: path.dirname(filename),
    require(name) {
      const key = Object.keys(dependencies).find(key => name.endsWith(key));
      return key ? dependencies[key] : nativeRequire(name);
    }
  }, { filename });
  return module.exports;
}

// Only the database boundary is replaced. Queries execute when awaited, and
// conditional updates match current stored state to model MongoDB atomicity.
function adminStore(admin = {}) {
  const rows = [{ _id: id, email: 'old@example.test', password: 'old-password',
    firstName: 'Old', lastName: 'Admin', isActive: true, refreshTokens: [], authVersion: 0, ...admin }];
  const Model = { rows, queries: 0, beforeCompare: null, beforeUpdate: null };
  function hydrate(row) {
    if (!row) return null;
    const doc = copy(row);
    doc.comparePassword = async password => {
      if (Model.beforeCompare) { const hook = Model.beforeCompare; Model.beforeCompare = null; hook(); }
      return doc.password.startsWith('$2') ? bcrypt.compare(password, doc.password) : password === doc.password;
    };
    doc.save = async () => {
      const index = rows.findIndex(row => row._id === doc._id);
      const plain = Object.fromEntries(Object.entries(doc).filter(([, value]) => typeof value !== 'function'));
      if (index !== -1) rows[index] = copy(plain);
      return doc;
    };
    return doc;
  }
  function query(execute) {
    return { select() { return this; }, then(resolve, reject) {
      return Promise.resolve().then(() => { Model.queries++; return execute(); }).then(resolve, reject);
    } };
  }
  function update(row, changes, filter) {
    for (const [key, value] of Object.entries(changes.$set || {})) {
      if (key === 'refreshTokens.$') {
        const index = row.refreshTokens.indexOf(filter.refreshTokens);
        assert.notEqual(index, -1, 'positional update requires matching membership');
        row.refreshTokens[index] = value;
      } else row[key] = copy(value);
    }
    for (const [key, value] of Object.entries(changes.$inc || {})) row[key] = (row[key] || 0) + value;
    for (const [key, value] of Object.entries(changes.$push || {})) (row[key] ||= []).push(copy(value));
    for (const [key, value] of Object.entries(changes.$pull || {})) row[key] = row[key].filter(item => item !== value);
  }
  Model.findOne = filter => query(() => hydrate(rows.find(sift(filter))));
  Model.findById = value => Model.findOne({ _id: String(value) });
  Model.findOneAndUpdate = (filter, changes) => query(() => {
    if (Model.beforeUpdate) { const hook = Model.beforeUpdate; Model.beforeUpdate = null; hook(); }
    const row = rows.find(sift(filter));
    if (!row) return null;
    update(row, changes, filter);
    return hydrate(row);
  });
  Model.findByIdAndUpdate = (value, changes) => Model.findOneAndUpdate({ _id: String(value) },
    Object.keys(changes).some(key => key.startsWith('$')) ? changes : { $set: changes });
  Model.updateOne = (filter, changes) => query(() => {
    const row = rows.find(sift(filter));
    if (row) update(row, changes, filter);
    return { matchedCount: row ? 1 : 0, modifiedCount: row ? 1 : 0 };
  });
  Model.create = async data => {
    const row = { _id: 'abcdef0123456789abcdef01', authVersion: 0, refreshTokens: [],
      ...copy(data), password: await bcrypt.hash(data.password, 4) };
    rows.push(row);
    return hydrate(row);
  };
  return Model;
}

function fixture(admin = {}) {
  const Admin = adminStore(admin);
  const authService = load('src/api/services/common/authService.js');
  const controller = load('src/api/controllers/admin/authController.js', { '/Admin': Admin, '/authService': authService });
  const auth = load('src/api/middlewares/admin/adminAuth.js', { '/Admin': Admin, '/authService': authService });
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use('/auth', load('src/api/routes/admin/authRoutes.js', { '/authController': controller, '/adminAuth': auth }));
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  return { Admin, authService, controller, auth, app };
}

const authorization = token => `Bearer ${token}`;

test('password login preserves frontend response, credentials and existing profile fields', async () => {
  const f = fixture({ authVersion: 7 });
  const response = await request(f.app).post('/auth/login').send({ email: 'OLD@example.test', password: 'old-password' });
  assert.equal(response.status, 200);
  assert.equal(response.body.data.user.email, 'old@example.test');
  assert.equal(response.body.data.user.firstName, 'Old');
  assert.equal(f.Admin.rows[0].password, 'old-password');
  assert.equal(jwt.decode(response.body.data.accessToken).authVersion, 7);
  assert.equal(jwt.decode(response.body.data.refreshToken).authVersion, 7);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', authorization(response.body.data.accessToken))).status, 200);
});

test('legacy account with missing authVersion logs in as version zero', async () => {
  const f = fixture();
  delete f.Admin.rows[0].authVersion;
  const response = await request(f.app).post('/auth/login').send({ email: 'old@example.test', password: 'old-password' });
  assert.equal(response.status, 200);
  assert.equal(jwt.decode(response.body.data.accessToken).authVersion, 0);
});

for (const body of [undefined, {}, { email: { $ne: null }, password: 'old-password' },
  { email: 'old@example.test', password: { $ne: null } }, { email: ['old@example.test'], password: 'old-password' }]) {
  test(`login rejects malformed scalar input before DB access: ${JSON.stringify(body)}`, async () => {
    const f = fixture();
    const response = await request(f.app).post('/auth/login').send(body);
    assert.equal(response.status, 400);
    assert.equal(f.Admin.queries, 0);
  });
}

test('credential failure and disabled accounts cannot issue tokens', async () => {
  for (const [admin, password] of [[{}, 'wrong'], [{ isActive: false }, 'old-password']]) {
    const f = fixture(admin);
    assert.equal((await request(f.app).post('/auth/login').send({ email: 'old@example.test', password })).status, 401);
    assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  }
});

test('concurrent logins have distinct refresh tokens and preserve both sessions', async () => {
  const f = fixture();
  const responses = await Promise.all(Array.from({ length: 2 }, () => request(f.app).post('/auth/login').send({ email: 'old@example.test', password: 'old-password' })));
  assert.ok(responses.every(response => response.status === 200));
  assert.equal(new Set(responses.map(response => response.body.data.refreshToken)).size, 2);
  assert.equal(f.Admin.rows[0].refreshTokens.length, 2);
});

test('login cannot revive sessions revoked while comparing credentials', async () => {
  const f = fixture({ authVersion: 3 });
  f.Admin.beforeCompare = () => { f.Admin.rows[0].authVersion = 4; f.Admin.rows[0].refreshTokens = []; };
  const response = await request(f.app).post('/auth/login').send({ email: 'old@example.test', password: 'old-password' });
  assert.equal(response.status, 401);
  assert.equal(f.Admin.rows[0].authVersion, 4);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
});

test('access protection rejects wrong type/use/id/version before database reads', async () => {
  const f = fixture({ authVersion: 3 });
  for (const payload of [
    { id, type: 'admin' }, { id, type: 'user', tokenUse: 'access', authVersion: 3 },
    { id, type: 'admin', tokenUse: 'refresh', authVersion: 3 },
    { id: { $ne: null }, type: 'admin', tokenUse: 'access', authVersion: 3 },
    { id: 'broken', type: 'admin', tokenUse: 'access', authVersion: 3 },
    { id, type: 'admin', tokenUse: 'access', authVersion: -1 }
  ]) {
    const token = jwt.sign(payload, process.env.JWT_ADMIN_SECRET);
    assert.equal((await request(f.app).get('/auth/me').set('Authorization', authorization(token))).status, 401);
  }
  assert.equal(f.Admin.queries, 0);
  const stale = f.authService.generateTokens(id, 'admin', 2);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', authorization(stale.accessToken))).status, 401);
});

test('refresh requires stored membership and rotates once at the current version', async () => {
  const f = fixture({ authVersion: 6 });
  const tokens = f.authService.generateTokens(id, 'admin', 6);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  const responses = await Promise.all(Array.from({ length: 3 }, () => request(f.app).post('/auth/refresh').send({ refreshToken: tokens.refreshToken })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 401, 401]);
  const success = responses.find(response => response.status === 200);
  assert.notEqual(success.body.data.refreshToken, tokens.refreshToken);
  assert.equal(jwt.decode(success.body.data.accessToken).authVersion, 6);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, [success.body.data.refreshToken]);
});

test('refresh cannot restore tokens after a concurrent session revocation', async () => {
  const f = fixture({ authVersion: 2 });
  const tokens = f.authService.generateTokens(id, 'admin', 2);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  f.Admin.beforeUpdate = () => { f.Admin.rows[0].authVersion = 3; f.Admin.rows[0].refreshTokens = []; };
  assert.equal((await request(f.app).post('/auth/refresh').send({ refreshToken: tokens.refreshToken })).status, 401);
  assert.equal(f.Admin.rows[0].authVersion, 3);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
});

test('refresh rejects malformed and non-admin-purpose tokens before database reads', async () => {
  const f = fixture();
  for (const body of [undefined, {}, { refreshToken: { $ne: null } }, ...[
    { id, type: 'user', tokenUse: 'refresh', authVersion: 0 },
    { id, type: 'admin', tokenUse: 'access', authVersion: 0 }, { id, type: 'admin' },
    { id: { $ne: null }, type: 'admin', tokenUse: 'refresh', authVersion: 0 }
  ].map(payload => ({ refreshToken: jwt.sign(payload, process.env.JWT_REFRESH_SECRET) }))]) {
    assert.equal((await request(f.app).post('/auth/refresh').send(body)).status, 401);
  }
  assert.equal(f.Admin.queries, 0);
});

test('stale, unlisted and disabled-account refresh tokens are rejected', async () => {
  for (const [admin, version, stored] of [[{ authVersion: 2 }, 1, true], [{}, 0, false], [{ isActive: false }, 0, true]]) {
    const f = fixture(admin);
    const tokens = f.authService.generateTokens(id, 'admin', version);
    if (stored) f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
    assert.equal((await request(f.app).post('/auth/refresh').send({ refreshToken: tokens.refreshToken })).status, 401);
  }
});

test('logout-all revokes old access and refresh sessions without changing credentials', async () => {
  const f = fixture({ authVersion: 2 });
  const tokens = f.authService.generateTokens(id, 'admin', 2);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  assert.equal((await request(f.app).post('/auth/logout-all').set('Authorization', authorization(tokens.accessToken))).status, 200);
  assert.equal(f.Admin.rows[0].authVersion, 3);
  assert.equal(f.Admin.rows[0].password, 'old-password');
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', authorization(tokens.accessToken))).status, 401);
});

test('single logout removes only the requested refresh session and keeps access compatibility', async () => {
  const f = fixture();
  const tokens = f.authService.generateTokens(id, 'admin', 0);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken, 'other-session'];
  assert.equal((await request(f.app).post('/auth/logout').set('Authorization', authorization(tokens.accessToken)).send({ refreshToken: tokens.refreshToken })).status, 200);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, ['other-session']);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', authorization(tokens.accessToken))).status, 200);
});

test('password change hashes the new password and revokes all old sessions', async () => {
  const f = fixture({ authVersion: 2 });
  const tokens = f.authService.generateTokens(id, 'admin', 2);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  const response = await request(f.app).patch('/auth/change-password').set('Authorization', authorization(tokens.accessToken)).send({ currentPassword: 'old-password', newPassword: 'changed-password' });
  assert.equal(response.status, 200);
  assert.equal(f.Admin.rows[0].authVersion, 3);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  assert.equal(await bcrypt.compare('changed-password', f.Admin.rows[0].password), true);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', authorization(tokens.accessToken))).status, 401);
});

test('invalid password-change scalars and short new passwords cannot write credentials', async () => {
  for (const body of [{ currentPassword: {}, newPassword: 'changed-password' }, { currentPassword: 'old-password', newPassword: {} }, { currentPassword: 'old-password', newPassword: 'short' }]) {
    const f = fixture();
    const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
    assert.equal((await request(f.app).patch('/auth/change-password').set('Authorization', authorization(token)).send(body)).status, 400);
    assert.equal(f.Admin.rows[0].password, 'old-password');
  }
});

test('registration requires an authenticated admin and preserves registration response', async () => {
  const f = fixture();
  const body = { email: 'new@example.test', password: 'new-password', firstName: 'New' };
  assert.equal((await request(f.app).post('/auth/register').send(body)).status, 401);
  const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  const response = await request(f.app).post('/auth/register').set('Authorization', authorization(token)).send(body);
  assert.equal(response.status, 201);
  assert.equal(response.body.data.user.email, 'new@example.test');
  assert.equal(jwt.decode(response.body.data.accessToken).authVersion, 0);
});

test('authenticated registration rejects malformed optional scalar profile fields', async () => {
  const f = fixture();
  const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  const response = await request(f.app).post('/auth/register').set('Authorization', authorization(token))
    .send({ email: 'new@example.test', password: 'new-password', firstName: { $ne: null } });
  assert.equal(response.status, 400);
  assert.equal(f.Admin.rows.length, 1);
});

test('profile rejects object fields and cannot modify password or session version', async () => {
  const f = fixture();
  const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  assert.equal((await request(f.app).patch('/auth/me').set('Authorization', authorization(token)).send({ firstName: { $ne: null } })).status, 400);
  assert.equal(f.Admin.rows[0].firstName, 'Old');
  const response = await request(f.app).patch('/auth/me').set('Authorization', authorization(token))
    .send({ firstName: 'Updated', password: 'ignored-password', authVersion: 99 });
  assert.equal(response.status, 200);
  assert.equal(f.Admin.rows[0].firstName, 'Updated');
  assert.equal(f.Admin.rows[0].password, 'old-password');
  assert.equal(f.Admin.rows[0].authVersion, 0);
});

test('password change cannot overwrite credentials after concurrent session revocation', async () => {
  const f = fixture({ authVersion: 2 });
  const token = f.authService.generateTokens(id, 'admin', 2).accessToken;
  f.Admin.beforeCompare = () => { f.Admin.rows[0].authVersion = 3; f.Admin.rows[0].refreshTokens = []; };
  const response = await request(f.app).patch('/auth/change-password').set('Authorization', authorization(token))
    .send({ currentPassword: 'old-password', newPassword: 'changed-password' });
  assert.equal(response.status, 401);
  assert.equal(f.Admin.rows[0].password, 'old-password');
  assert.equal(f.Admin.rows[0].authVersion, 3);
});

test('version-zero legacy account can rotate refresh then revoke all sessions', async () => {
  const f = fixture();
  delete f.Admin.rows[0].authVersion;
  const tokens = f.authService.generateTokens(id, 'admin', 0);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  const response = await request(f.app).post('/auth/refresh').send({ refreshToken: tokens.refreshToken });
  assert.equal(response.status, 200);
  assert.equal(jwt.decode(response.body.data.accessToken).authVersion, 0);
  assert.equal((await request(f.app).post('/auth/logout-all').set('Authorization', authorization(response.body.data.accessToken))).status, 200);
  assert.equal(f.Admin.rows[0].authVersion, 1);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
});

test('public auth limiter shares 60 POST budget while OPTIONS and protected GETs remain uncounted', async () => {
  const f = fixture();
  for (let i = 0; i < 61; i++) {
    assert.notEqual((await request(f.app).options('/auth/login')).status, 429);
    assert.equal((await request(f.app).get('/auth/me')).status, 401);
  }
  for (let i = 0; i < 60; i++) {
    const response = await request(f.app).post(i % 2 ? '/auth/refresh' : '/auth/login').send({});
    assert.notEqual(response.status, 429);
    assert.match(response.headers['ratelimit-policy'], /60;w=900/);
  }
  assert.equal((await request(f.app).post('/auth/login').send({})).status, 429);
  assert.equal((await request(f.app).post('/auth/refresh').send({})).status, 429);
});

test('spoofed leftmost forwarded addresses cannot bypass the auth limiter', async () => {
  const f = fixture();
  for (let i = 0; i < 60; i++) assert.notEqual((await request(f.app).post('/auth/login').set('X-Forwarded-For', `198.51.100.${i}, 203.0.113.9`).send({})).status, 429);
  assert.equal((await request(f.app).post('/auth/login').set('X-Forwarded-For', '192.0.2.123, 203.0.113.9').send({})).status, 429);
});

test('actual app trusts loopback Nginx only and ignores direct-peer spoofing', () => {
  const passthrough = (req, res, next) => next();
  const app = load('src/app.js', {
    cors: () => passthrough, helmet: () => passthrough, compression: () => passthrough,
    'cookie-parser': () => passthrough, '/utils/logger': { info() {} },
    '/errorMiddleware': (error, req, res, next) => next(error), '/api/routes': express.Router()
  });
  const trust = app.get('trust proxy fn');
  assert.equal(trust('127.0.0.1', 0), true);
  assert.equal(trust('::1', 0), true);
  assert.equal(trust('::ffff:127.0.0.1', 0), true);
  assert.equal(trust('203.0.113.7', 0), false);
  const req = Object.create(express.request);
  req.app = app;
  req.headers = { 'x-forwarded-for': '198.51.100.1' };
  req.connection = { remoteAddress: '203.0.113.7' };
  assert.equal(req.ip, '203.0.113.7');
});

test('configuration and every manual notification route require admin auth; mobile country routes stay public', async () => {
  const f = fixture();
  const app = express();
  const handlers = new Proxy({}, { get: () => (req, res) => res.json({ success: true }) });
  const dependencies = { '/adminAuth': f.auth, '/configController': handlers, '/notificationController': handlers };
  app.use('/config', load('src/api/routes/common/configRoutes.js', dependencies));
  app.use('/notifications', load('src/api/routes/common/notificationRoutes.js', dependencies));
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  for (const [method, route] of [['get', '/config/admin'], ['post', '/config/admin'], ['put', '/config/admin/CM'], ['delete', '/config/admin/CM'], ['patch', '/config/admin/CM/toggle'], ['post', '/config/admin/cache/clear'], ['post', '/notifications/send'], ['post', '/notifications/broadcast'], ['post', '/notifications/send-with-filters'], ['post', '/notifications/check-players'], ['get', '/notifications/active-players']]) {
    assert.equal((await request(app)[method](route)).status, 401, route);
    assert.equal((await request(app)[method](route).set('Authorization', authorization(token))).status, 200, route);
  }
  assert.equal((await request(app).get('/config/countries')).status, 200);
  assert.equal((await request(app).post('/config')).status, 200);
});

test('mobile access and refresh token payloads and verification remain compatible', () => {
  const { authService } = fixture();
  const tokens = authService.generateTokens(id, 'user');
  for (const token of Object.values(tokens)) {
    const decoded = jwt.decode(token);
    assert.equal(decoded.type, 'user');
    assert.equal(decoded.authVersion, undefined);
    assert.equal(decoded.tokenUse, undefined);
    assert.equal(decoded.jti, undefined);
  }
  assert.equal(authService.verifyToken(tokens.accessToken, 'user').id, id);
  assert.equal(authService.verifyRefreshToken(tokens.refreshToken).id, id);
});

test('admin schema defaults to version zero without exposing hashes or refresh tokens', () => {
  const Admin = require('../src/api/models/admin/Admin');
  const admin = new Admin({ email: 'old@example.test', password: 'not-persisted', refreshTokens: ['not-exposed'] });
  assert.equal(admin.authVersion, 0);
  assert.equal(admin.toJSON().password, undefined);
  assert.equal(admin.toJSON().refreshTokens, undefined);
});
