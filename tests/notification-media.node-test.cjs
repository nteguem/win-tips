'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const media = require('../src/api/services/push/notificationMedia');
const { createRequire } = require('node:module');
const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRz8AAAAASUVORK5CYII=';

test('saves a small image outside the source tree using a generated filename', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notification-media-'));
  try {
    const result = await media.saveMedia(pixel, { directory: root, origin: 'https://api.wintips-expert.com' });
    assert.match(result.url, /^https:\/\/api\.wintips-expert\.com\/api\/notifications\/media\/[a-f0-9-]{36}\.png$/);
    assert.equal(result.sizeBytes, 68);
    assert.equal(result.mimeType, 'image/png');
    const stored = await fs.readFile(path.join(root, result.filename));
    assert.equal(stored.toString('base64'), pixel.split(',')[1]);
    const again = await media.saveMedia(pixel, { directory: root, origin: 'https://api.wintips-expert.com' });
    assert.notEqual(result.filename, again.filename);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

for (const [name, value] of [
  ['missing', undefined], ['SVG', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='],
  ['MIME spoof', pixel.replace('image/png', 'image/jpeg')],
  ['invalid base64', 'data:image/png;base64,!!!'],
  ['truncated PNG', 'data:image/png;base64,iVBORw0KGgo='],
  ['oversize', 'data:image/png;base64,' + Buffer.alloc(1024 * 1024 + 1).toString('base64')],
]) test('rejects ' + name + ' without writing files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notification-media-'));
  try {
    await assert.rejects(media.saveMedia(value, { directory: root, origin: 'https://api.wintips-expert.com' }), { statusCode: 400 });
    assert.deepEqual(await fs.readdir(root), []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('public filenames cannot escape the media directory', () => {
  for (const value of ['../x.png', '%2e%2e.png', 'foo.png', '00000000-0000-0000-0000-000000000000.svg']) {
    assert.equal(media.mediaFilename(value), false);
  }
  assert.equal(media.mediaFilename('12345678-1234-1234-1234-123456789012.png'), true);
});

test('upload ceiling agrees with the 512 KiB renderer already installed on Android', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notification-media-limit-'));
  const bytes = Buffer.alloc(512 * 1024 + 1);
  const original = Buffer.from(pixel.split(',')[1], 'base64');
  original.copy(bytes, 0, 0, 33);
  original.copy(bytes, bytes.length - 12, original.length - 12);
  try {
    await assert.rejects(media.saveMedia('data:image/png;base64,' + bytes.toString('base64'), { directory: root, origin: 'https://api.wintips-expert.com' }), { statusCode: 400 });
    assert.deepEqual(await fs.readdir(root), []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('upload and public download routes are bounded and admin protected', async () => {
  const source = await fs.readFile(path.join(__dirname, '../src/api/routes/common/notificationRoutes.js'), 'utf8');
  assert(source.indexOf("router.get('/media/:filename'") < source.indexOf('router.use(adminAuth.protect)'));
  assert(source.indexOf("router.post('/media'") > source.indexOf('router.use(adminAuth.protect)'));
  assert.match(source, /rateLimit\(/);
});

test('real HTTP routes require authentication for writes and serve only generated image names', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notification-media-http-'));
  const previous = process.env.NOTIFICATION_MEDIA_DIR;
  process.env.NOTIFICATION_MEDIA_DIR = root;
  try {
    const routeFile = path.join(__dirname, '../src/api/routes/common/notificationRoutes.js');
    const realRequire = createRequire(routeFile);
    const wrappedRequire = name => name.includes('middlewares/admin/adminAuth') ? {
      protect(req, res, next) { if (req.get('Authorization') === 'Bearer fixture') next(); else res.sendStatus(401); },
    } : name.includes('controllers/common/notificationController') ? new Proxy({}, { get: () => (_req, res) => res.sendStatus(204) }) : realRequire(name);
    const record = { exports: {} };
    new Function('require', 'module', 'exports', await fs.readFile(routeFile, 'utf8'))(wrappedRequire, record, record.exports);
    const express = realRequire('express');
    const request = realRequire('supertest');
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/api/notifications', record.exports);
    app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
    await request(app).post('/api/notifications/media').send({ dataUrl: pixel }).expect(401);
    assert.deepEqual(await fs.readdir(root), []);
    const upload = await request(app).post('/api/notifications/media').set('Authorization', 'Bearer fixture').send({ dataUrl: pixel }).expect(201);
    const image = await request(app).get('/api/notifications/media/' + upload.body.data.filename).expect(200).expect('Content-Type', /image\/png/);
    assert.equal(image.body.toString('base64'), pixel.split(',')[1]);
    assert.match(image.headers['cache-control'], /immutable/);
    await request(app).get('/api/notifications/media/not-generated.png').expect(404);
    await request(app).get('/api/notifications/media/00000000-0000-0000-0000-000000000000.png').expect(404);
    await request(app).post('/api/notifications/media').set('Authorization', 'Bearer fixture').send({ dataUrl: pixel.replace('image/png', 'image/jpeg') }).expect(400);
    assert.equal((await fs.readdir(root)).length, 1);
  } finally {
    if (previous === undefined) delete process.env.NOTIFICATION_MEDIA_DIR; else process.env.NOTIFICATION_MEDIA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
