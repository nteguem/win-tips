const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

function guardedRouter(relative) {
  const filename = path.join(__dirname, '../src/api/routes/admin', relative);
  const nativeRequire = createRequire(filename), module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports,
    require(name) {
      // Persistence and paid sports-provider controllers must never run in an
      // anonymous-route test. Real routers and admin auth remain in use.
      if (name.includes('/controllers/')) return new Proxy({}, {
        get: () => (req, res) => res.status(500).json({ error: 'privileged controller reached' })
      });
      return nativeRequire(name);
    }
  }, { filename });
  return module.exports;
}

// The real admin routers, mounted as src/api/routes/index.js mounts them. No
// token means no database lookup, so this needs neither MongoDB nor secrets.
function app() {
  const server = express();
  server.use(express.json());
  server.use('/api/admin/auth', require('../src/api/routes/admin/authRoutes'));
  server.use('/api/admin/sports', guardedRouter('sportsRoutes.js'));
  server.use('/api/admin/events', guardedRouter('eventRoutes.js'));
  server.use('/api/admin/categories', guardedRouter('categoryRoutes.js'));
  server.use((error, req, res, next) => res.status(error.statusCode || 500).json({ code: error.code || null }));
  return server;
}

async function statuses(requests) {
  const listener = app().listen(0);
  try {
    await new Promise(resolve => listener.once('listening', resolve));
    const result = [];
    for (const [method, url, body] of requests) {
      const response = await fetch(`http://127.0.0.1:${listener.address().port}${url}`, {
        method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      await response.arrayBuffer();
      result.push(response.status);
    }
    return result;
  } finally {
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  }
}

test('anonymous callers can no longer create admins or use the back-office tools', async () => {
  const closed = [
    ['POST', '/api/admin/auth/register', { email: 'someone@example.com', password: 'secret' }],
    ['GET', '/api/admin/sports'],
    ['GET', '/api/admin/sports/football/dates/2026-12-04/countries'],
    ['GET', '/api/admin/events/sports'],
    ['POST', '/api/admin/events/football/build', {}],
    ['POST', '/api/admin/events/football/correct', {}],
    ['POST', '/api/admin/events/football/reload', {}],
    ['POST', '/api/admin/categories', { name: 'Anonymous' }],
    ['PUT', '/api/admin/categories/6b117247959c8993ec51f26a', { name: 'Anonymous' }],
    ['DELETE', '/api/admin/categories/6b117247959c8993ec51f26a'],
  ];
  const result = await statuses(closed);
  assert.deepEqual(closed.map(([method, url], index) => `${method} ${url} ${result[index]}`),
    closed.map(([method, url]) => `${method} ${url} 401`));
});

test('the admin login stays reachable without a token', async () => {
  // An empty login is refused for its missing fields, not for a missing token.
  assert.deepEqual(await statuses([['POST', '/api/admin/auth/login', {}]]), [400]);
});
