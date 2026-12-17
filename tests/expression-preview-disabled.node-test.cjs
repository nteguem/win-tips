const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const express = require('express');

const root = path.resolve(__dirname, '..');
const counters = { correctorCalls: 0, inputReads: 0 };

function loadController() {
  const exported = {};
  class Corrector {
    testExpression() {
      counters.correctorCalls += 1;
      throw new Error('The expression evaluator must never be reached.');
    }
  }
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/api/controllers/admin/eventController.js'), 'utf8'), {
    exports: exported,
    require(name) {
      if (name.endsWith('/EventManager')) return class EventManager {};
      if (name.endsWith('/Corrector')) return Corrector;
      if (name.endsWith('/errorHandler')) return { AppError: class AppError extends Error {} };
      if (name.endsWith('/responseFormatter')) return {
        formatSuccess() { throw new Error('Disabled preview must not format a successful evaluation.'); },
        formatError() { throw new Error('Unexpected formatter.'); }
      };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  }, { filename: 'eventController.js' });
  return exported;
}

const controller = loadController();

function makeRouter() {
  const exported = { exports: {} };
  const handlers = Object.fromEntries(Object.keys(controller).map(name => [name,
    name === 'testExpression' ? controller.testExpression : (req, res) => res.status(200).json({ handler: name })
  ]));
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src/api/routes/admin/eventRoutes.js'), 'utf8'), {
    module: exported,
    require(name) {
      if (name === 'express') return express;
      if (name.endsWith('/eventController')) return handlers;
      if (name.endsWith('/adminAuth')) return { protect: (req, res, next) => next() };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  }, { filename: 'eventRoutes.js' });
  return exported.exports;
}

const router = makeRouter();

function dispatch(method, url) {
  return new Promise((resolve, reject) => {
    const req = { method, url, originalUrl: url, headers: {} };
    for (const field of ['query', 'body']) Object.defineProperty(req, field, {
      get() { counters.inputReads += 1; throw new Error(`Disabled preview accessed ${field}.`); }
    });
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ statusCode: this.statusCode, body }); return this; }
    };
    router.handle(req, res, error => error ? reject(error) : resolve({ statusCode: 404 }));
  });
}

test('direct controller refuses before reading any request field or evaluating', () => {
  const req = new Proxy({}, { get() { throw new Error('Request input must not be read.'); } });
  let response;
  const res = { status(code) { this.code = code; return this; }, json(body) { response = body; return this; } };
  controller.testExpression(req, res);
  assert.equal(res.code, 403);
  assert.equal(response.code, 'EXPRESSION_TEST_DISABLED');
  assert.equal(response.success, false);
  assert.equal(counters.correctorCalls, 0);
});

for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
  for (const suffix of ['', '/']) {
    test(`${method} preview${suffix ? ' with trailing slash' : ''} refuses without reading input`, async () => {
      const response = await dispatch(method, `/football/test-expression${suffix}?expression=not-used`);
      assert.equal(response.statusCode, 403);
      assert.equal(response.body.code, 'EXPRESSION_TEST_DISABLED');
      assert.equal(counters.correctorCalls, 0);
      assert.equal(counters.inputReads, 0);
    });
  }
}

test('case-insensitive route and another sport remain closed', async () => {
  const response = await dispatch('GET', '/BASKETBALL/TEST-EXPRESSION/');
  assert.equal(response.statusCode, 403);
  assert.equal(counters.correctorCalls, 0);
});

test('sports listing and correction routes keep their existing handlers', async () => {
  assert.equal((await dispatch('GET', '/sports')).body.handler, 'getConfiguredSports');
  assert.equal((await dispatch('POST', '/football/correct')).body.handler, 'correctEvent');
  assert.equal((await dispatch('POST', '/football/correct/multiple')).body.handler, 'correctMultipleEvents');
  assert.equal(counters.correctorCalls, 0);
});
