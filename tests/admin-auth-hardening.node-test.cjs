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

process.env.JWT_ADMIN_SECRET = 'QA_ONLY_ADMIN_SECRET';
process.env.JWT_USER_SECRET = 'QA_ONLY_MOBILE_SECRET';
process.env.JWT_REFRESH_SECRET = 'QA_ONLY_SHARED_REFRESH_SECRET';
const root = path.resolve(__dirname, '..');
const id = '0123456789abcdef01234567';
const copy = value => value == null ? value : structuredClone(value);

function load(file, dependencies = {}) {
  const filename = path.join(root, file), nativeRequire = createRequire(filename), module = { exports: {} };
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

// Real controllers, routes, JWT and bcrypt; only MongoDB persistence is replaced.
// Each predicate and update executes synchronously like one document operation.
function collection(initial) {
  const rows = copy(initial); let queries = 0;
  function doc(value) {
    if (!value) return null;
    const result = copy(value);
    Object.defineProperties(result, {
      save: { value: async () => { Object.assign(rows.find(row => row._id === result._id), copy(result)); return result; } },
      comparePassword: { value: async password => bcrypt.compare(password, result.password) },
      toJSON: { value: () => { const out = copy(result); delete out.password; delete out.refreshTokens; delete out.authVersion; return out; } }
    });
    return result;
  }
  function query(value) { const promise = Promise.resolve(doc(value)); promise.select = () => promise; return promise; }
  function update(row, changes, filter) {
    for (const [key, value] of Object.entries(changes.$set || {})) {
      if (key === 'refreshTokens.$') row.refreshTokens[row.refreshTokens.indexOf(filter.refreshTokens)] = value;
      else row[key] = copy(value);
    }
    for (const [key, value] of Object.entries(changes.$inc || {})) row[key] = (row[key] || 0) + value;
    for (const [key, value] of Object.entries(changes.$push || {})) (row[key] ||= []).push(value);
    for (const [key, value] of Object.entries(changes.$pull || {})) row[key] = row[key].filter(item => item !== value);
  }
  const model = {
    rows, get queries() { return queries; },
    findOne(filter) { queries++; return query(rows.find(sift(filter))); },
    findById(value) { return model.findOne({ _id: value }); },
    findOneAndUpdate(filter, changes, options = {}) {
      queries++; const row = rows.find(sift(filter)); if (!row) return query(null);
      const before = copy(row); update(row, changes, filter); return query(options.new ? row : before);
    },
    findByIdAndUpdate(value, changes, options) { return model.findOneAndUpdate({ _id: value }, changes, options); },
    async updateOne(filter, changes) { const result = await model.findOneAndUpdate(filter, changes); return { modifiedCount: result ? 1 : 0 }; },
    async create(value) { const row = { _id: '0123456789abcdef01234568', authVersion: 0, refreshTokens: [], ...copy(value), password: await bcrypt.hash(value.password, 4) }; rows.push(row); return doc(row); }
  };
  return model;
}

const passwordHash = bcrypt.hashSync('old-password', 4);
function fixture(fields = {}) {
  const Admin = collection([{ _id: id, email: 'old@example.test', password: passwordHash,
    firstName: 'Existing', isActive: true, authVersion: 0, refreshTokens: [], ...fields }]);
  const authService = load('src/api/services/common/authService.js');
  const dependencies = { '/Admin': Admin, '/authService': authService };
  const controller = load('src/api/controllers/admin/authController.js', dependencies);
  const auth = load('src/api/middlewares/admin/adminAuth.js', dependencies);
  const router = load('src/api/routes/admin/authRoutes.js', { '/authController': controller, '/adminAuth': auth });
  const app = express().set('trust proxy', 'loopback'); app.use(express.json()); app.use('/auth', router);
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  return { Admin, controller, auth, authService, app };
}
function invoke(handler, req = {}) {
  return new Promise(resolve => handler({ headers: {}, body: {}, ...req }, {
    status(statusCode) { this.statusCode = statusCode; return this; },
    json(body) { resolve({ statusCode: this.statusCode || 200, body }); }
  }, error => resolve({ statusCode: error?.statusCode || 200, error })));
}

for (const version of [0, 7]) test(`existing password login preserves contract and current version ${version}`, async () => {
  const f = fixture({ authVersion: version });
  const before = copy(f.Admin.rows[0]);
  const response = await request(f.app).post('/auth/login').send({ email: 'OLD@example.test', password: 'old-password' });
  assert.equal(response.status, 200); assert.equal(response.body.data.user.id, id);
  assert.equal(jwt.decode(response.body.data.accessToken).authVersion, version);
  assert.equal(jwt.decode(response.body.data.refreshToken).authVersion, version);
  for (const key of ['password', 'email', 'firstName', 'isActive']) assert.equal(f.Admin.rows[0][key], before[key]);
  assert.equal(f.Admin.rows[0].refreshTokens.length, 1);
});
test('legacy account without authVersion can log in at version zero', async () => {
  const f = fixture(); delete f.Admin.rows[0].authVersion;
  const response = await request(f.app).post('/auth/login').send({ email: 'old@example.test', password: 'old-password' });
  assert.equal(response.status, 200); assert.equal(jwt.decode(response.body.data.accessToken).authVersion, 0);
});
for (const body of [undefined, {}, { email: { $ne: null }, password: 'old-password' },
  { email: 'old@example.test', password: { $ne: null } }, { email: [], password: 'old-password' }]) {
  test(`login rejects malformed credentials before Mongo access: ${JSON.stringify(body)}`, async () => {
    const f = fixture(); const response = await request(f.app).post('/auth/login').send(body);
    assert.equal(response.status, 400); assert.equal(f.Admin.queries, 0);
  });
}
test('wrong password and disabled accounts cannot obtain sessions', async () => {
  for (const [fields, password] of [[{}, 'wrong'], [{ isActive: false }, 'old-password']]) {
    const f = fixture(fields); assert.equal((await request(f.app).post('/auth/login').send({ email: 'old@example.test', password })).status, 401);
    assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  }
});
test('access rejects stale/wrong-purpose/type/legacy/malformed tokens before privileged access', async () => {
  const f = fixture({ authVersion: 3 });
  for (const payload of [
    { id, type: 'admin', tokenUse: 'access', authVersion: 2 }, { id, type: 'admin' },
    { id, type: 'user', tokenUse: 'access', authVersion: 3 },
    { id, type: 'admin', tokenUse: 'refresh', authVersion: 3 },
    { id: { $ne: null }, type: 'admin', tokenUse: 'access', authVersion: 3 }
  ]) assert.equal((await request(f.app).get('/auth/me').set('Authorization', 'Bearer ' + jwt.sign(payload, process.env.JWT_ADMIN_SECRET))).status, 401);
  const tokens = f.authService.generateTokens(id, 'admin', 3);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', 'Bearer ' + tokens.accessToken)).status, 200);
});
test('refresh rotation succeeds once under concurrent reuse and uses current version', async () => {
  const f = fixture({ authVersion: 6 }), tokens = f.authService.generateTokens(id, 'admin', 6);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  const responses = await Promise.all(Array.from({ length: 4 }, () => request(f.app).post('/auth/refresh').send({ refreshToken: tokens.refreshToken })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 401, 401, 401]);
  const fresh = responses.find(r => r.status === 200).body.data;
  assert.equal(jwt.decode(fresh.accessToken).authVersion, 6); assert.notEqual(fresh.refreshToken, tokens.refreshToken);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, [fresh.refreshToken]);
});
test('refresh rejects malformed, user, access, stale and unlisted tokens', async () => {
  const f = fixture({ authVersion: 4 });
  for (const refreshToken of [undefined, { $ne: null },
    jwt.sign({ id, type: 'user', tokenUse: 'refresh', authVersion: 4 }, process.env.JWT_REFRESH_SECRET),
    jwt.sign({ id, type: 'admin', tokenUse: 'access', authVersion: 4 }, process.env.JWT_REFRESH_SECRET),
    jwt.sign({ id, type: 'admin', tokenUse: 'refresh', authVersion: 3 }, process.env.JWT_REFRESH_SECRET),
    f.authService.generateTokens(id, 'admin', 4).refreshToken]) {
    assert.equal((await request(f.app).post('/auth/refresh').send(refreshToken === undefined ? undefined : { refreshToken })).status, 401);
  }
});
test('logout-all revokes current access and refresh without changing credentials', async () => {
  const f = fixture({ authVersion: 2 }), tokens = f.authService.generateTokens(id, 'admin', 2);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  assert.equal((await request(f.app).post('/auth/logout-all').set('Authorization', 'Bearer ' + tokens.accessToken)).status, 200);
  assert.equal(f.Admin.rows[0].authVersion, 3); assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  assert.equal(f.Admin.rows[0].password, passwordHash);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', 'Bearer ' + tokens.accessToken)).status, 401);
});
test('password change revokes sessions and stores a bcrypt hash', async () => {
  const f = fixture({ authVersion: 2 }), tokens = f.authService.generateTokens(id, 'admin', 2);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  assert.equal((await request(f.app).patch('/auth/change-password').set('Authorization', 'Bearer ' + tokens.accessToken)
    .send({ currentPassword: 'old-password', newPassword: 'changed-password' })).status, 200);
  assert.equal(f.Admin.rows[0].authVersion, 3); assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  assert.equal(await bcrypt.compare('changed-password', f.Admin.rows[0].password), true);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', 'Bearer ' + tokens.accessToken)).status, 401);
});
test('stale login and refresh documents cannot restore revoked refresh state', async () => {
  const f = fixture({ authVersion: 4 }), tokens = f.authService.generateTokens(id, 'admin', 4);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  const stale = await f.Admin.findById(id);
  await invoke(f.controller.logoutAll, { admin: stale });
  const refreshed = await invoke(f.controller.refresh, { admin: stale, refreshToken: tokens.refreshToken });
  assert.equal(refreshed.statusCode, 401); assert.equal(f.Admin.rows[0].authVersion, 5);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  const originalFind = f.Admin.findOne;
  f.Admin.findOne = filter => {
    const result = originalFind(filter);
    f.Admin.rows[0].authVersion++; f.Admin.rows[0].refreshTokens = [];
    return result;
  };
  assert.equal((await invoke(f.controller.login, { body: { email: 'old@example.test', password: 'old-password' } })).statusCode, 401);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
});
test('single logout keeps existing access semantics and does not restore other refresh tokens', async () => {
  const f = fixture(), tokens = f.authService.generateTokens(id, 'admin', 0);
  f.Admin.rows[0].refreshTokens = [tokens.refreshToken, 'another-session'];
  const stale = await f.Admin.findById(id); f.Admin.rows[0].refreshTokens = [tokens.refreshToken];
  assert.equal((await invoke(f.controller.logout, { admin: stale, body: { refreshToken: tokens.refreshToken } })).statusCode, 200);
  assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
  assert.equal((await request(f.app).get('/auth/me').set('Authorization', 'Bearer ' + tokens.accessToken)).status, 200);
});
test('registration is protected and profile updates cannot alter account access fields', async () => {
  const f = fixture(); assert.equal((await request(f.app).post('/auth/register').send({ email: 'new@example.test', password: 'password' })).status, 401);
  const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  const response = await request(f.app).patch('/auth/me').set('Authorization', 'Bearer ' + token)
    .send({ firstName: 'Updated', password: 'attacker', isActive: false, authVersion: 999, refreshTokens: ['bad'] });
  assert.equal(response.status, 200); assert.equal(f.Admin.rows[0].password, passwordHash); assert.equal(f.Admin.rows[0].isActive, true);
  assert.equal(f.Admin.rows[0].authVersion, 0); assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
});
test('authenticated registration issues a versioned session with the existing contract', async () => {
  const f = fixture(), token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  const response = await request(f.app).post('/auth/register').set('Authorization', 'Bearer ' + token)
    .send({ email: 'new@example.test', password: 'new-password', firstName: 'New' });
  assert.equal(response.status, 201); assert.equal(response.body.data.user.email, 'new@example.test');
  assert.equal(jwt.decode(response.body.data.accessToken).authVersion, 0);
  assert.equal(jwt.decode(response.body.data.refreshToken).tokenUse, 'refresh');
  assert.deepEqual(f.Admin.rows.find(row => row.email === 'new@example.test').refreshTokens, [response.body.data.refreshToken]);
});
test('concurrent password changes cannot overwrite each other or revive earlier sessions', async () => {
  const f = fixture({ authVersion: 2 }), token = f.authService.generateTokens(id, 'admin', 2).accessToken;
  const responses = await Promise.all(['first-password', 'second-password'].map(newPassword => request(f.app)
    .patch('/auth/change-password').set('Authorization', 'Bearer ' + token).send({ currentPassword: 'old-password', newPassword })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
  assert.equal(f.Admin.rows[0].authVersion, 3); assert.deepEqual(f.Admin.rows[0].refreshTokens, []);
});
test('password scalar validation runs before persistence access', async () => {
  const f = fixture(), admin = await f.Admin.findById(id), before = f.Admin.queries;
  for (const body of [undefined, { currentPassword: { $ne: null }, newPassword: 'new-password' },
    { currentPassword: 'old-password', newPassword: { length: 10 } }, { currentPassword: 'old-password', newPassword: 'short' }]) {
    assert.equal((await invoke(f.controller.changePassword, { admin, body })).statusCode, 400);
  }
  assert.equal(f.Admin.queries, before);
});
test('new admin tokens have independent entropy and retain the shared refresh signing key', () => {
  const f = fixture(), a = f.authService.generateTokens(id, 'admin', 4), b = f.authService.generateTokens(id, 'admin', 4);
  assert.notEqual(a.accessToken, b.accessToken); assert.notEqual(a.refreshToken, b.refreshToken);
  assert.notEqual(jwt.decode(a.accessToken).jti, jwt.decode(a.refreshToken).jti);
  assert.equal(jwt.verify(a.refreshToken, process.env.JWT_REFRESH_SECRET).authVersion, 4);
});
test('mobile payloads, shared refresh verification and secrets stay compatible', () => {
  const f = fixture(), tokens = f.authService.generateTokens(id, 'user');
  for (const token of Object.values(tokens)) {
    const decoded = jwt.decode(token); assert.equal(decoded.type, 'user');
    assert.equal(decoded.authVersion, undefined); assert.equal(decoded.tokenUse, undefined); assert.equal(decoded.jti, undefined);
  }
  assert.equal(jwt.verify(tokens.accessToken, process.env.JWT_USER_SECRET).id, id);
  assert.equal(jwt.verify(tokens.refreshToken, process.env.JWT_REFRESH_SECRET).id, id);
  assert.equal(f.authService.verifyRefreshToken(tokens.refreshToken).id, id);
});
test('60 POST budget is shared across login/refresh, ignores OPTIONS and protected GETs', async () => {
  const f = fixture();
  for (let i = 0; i < 65; i++) {
    assert.notEqual((await request(f.app).options('/auth/login')).status, 429);
    assert.equal((await request(f.app).get('/auth/me')).status, 401);
  }
  for (let i = 0; i < 60; i++) {
    const result = await request(f.app).post(i % 2 ? '/auth/refresh' : '/auth/login').send({});
    assert.notEqual(result.status, 429); assert.match(result.headers['ratelimit-policy'], /60;w=900/);
  }
  assert.equal((await request(f.app).post('/auth/login').send({})).status, 429);
  assert.equal((await request(f.app).post('/auth/refresh').send({})).status, 429);
});
test('spoofed leftmost forwarding does not bypass the real client rate limit', async () => {
  const f = fixture();
  for (let i = 0; i < 60; i++) assert.notEqual((await request(f.app).post('/auth/login')
    .set('X-Forwarded-For', `198.51.100.${i}, 203.0.113.9`).send({})).status, 429);
  assert.equal((await request(f.app).post('/auth/login').set('X-Forwarded-For', '192.0.2.1, 203.0.113.9').send({})).status, 429);
});
test('the actual application trusts only its loopback proxy', () => {
  const passthrough = (req, res, next) => next();
  const app = load('src/app.js', {
    cors: () => passthrough, helmet: () => passthrough, compression: () => passthrough,
    'cookie-parser': () => passthrough, '/utils/logger': { info() {} },
    '/errorMiddleware': (error, req, res, next) => next(error), '/api/routes': express.Router()
  });
  const trust = app.get('trust proxy fn');
  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(trust(peer, 0), true);
  assert.equal(trust('203.0.113.7', 0), false);
});
test('configuration and manual notification routes keep their authenticated admin boundary', async () => {
  const f = fixture(), handlers = new Proxy({}, { get: () => (req, res) => res.json({ success: true }) });
  const app = express(); app.use(express.json());
  const dependencies = { '/adminAuth': f.auth, '/configController': handlers, '/notificationController': handlers,
    '/notificationMedia': { mediaFilename: () => false, async saveMedia() { throw Error('not exercised'); } } };
  app.use('/config', load('src/api/routes/common/configRoutes.js', dependencies));
  app.use('/notifications', load('src/api/routes/common/notificationRoutes.js', dependencies));
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const token = f.authService.generateTokens(id, 'admin', 0).accessToken;
  for (const [method, route] of [['get', '/config/admin'], ['post', '/config/admin'], ['put', '/config/admin/CM'],
    ['delete', '/config/admin/CM'], ['patch', '/config/admin/CM/toggle'], ['post', '/notifications/send'], ['get', '/notifications/active-players']]) {
    assert.equal((await request(app)[method](route)).status, 401);
    assert.equal((await request(app)[method](route).set('Authorization', 'Bearer ' + token)).status, 200);
  }
  assert.equal((await request(app).get('/config/countries')).status, 200);
});
test('admin model defaults the session version and hides it from responses', () => {
  const Admin = require('../src/api/models/admin/Admin');
  const admin = new Admin({ email: 'schema@example.test', password: 'unused' });
  assert.equal(admin.authVersion, 0); assert.equal(admin.toJSON().authVersion, undefined);
});
