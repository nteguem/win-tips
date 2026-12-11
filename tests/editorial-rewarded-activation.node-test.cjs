'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../src/api/services/common/editorialRewardedActivation');
const { LIMITS } = require('../src/api/services/common/rewardedDurationPolicy');
const { validateRewardedGate } = require('../src/api/services/common/rewardedGateOptions');
const { parseArgs } = require('../tools/editorial-rewarded-access.cjs');
const clone = value => JSON.parse(JSON.stringify(value));
const category = (id = 'a', patch = {}) => ({ _id: id.repeat(24), isVip: false, isActive: true,
  editorialSource: 'rdj_petit_journal', name: { fr: 'Unchanged', en: 'Unchanged' }, ...patch });
const planFor = rows => policy.createPlan({ databaseName: 'wintips', categories: rows });

test('activation reuses the established shared rewarded policy without inventing ad counts', () => {
  const rows = [category(), category('b', { editorialSource: 'rdj_turf_quinte', accessGate: null })], before = clone(rows);
  const plan = planFor(rows); assert.deepEqual(rows, before);
  assert.equal(plan.operations.length, 2); assert.equal(plan.targetCount, 2);
  const expected = Object.entries(LIMITS).map(([duration, adsRequired]) => ({ durationMinutes: duration === 'lifetime' ? null : Number(duration), adsRequired }));
  for (const operation of plan.operations) {
    assert.deepEqual(operation.afterGate, { type: 'ad_reward', options: expected });
    assert.equal(operation.before.isVip, false);
    assert.equal(operation.before.editorialSource, rows.find(row => row._id === operation.id).editorialSource);
  }
  assert.equal(plan.userProgressModified, false); assert.equal(plan.paidEntitlementsModified, false);
  assert.equal(plan.publicationModified, false); assert.equal(plan.notificationsSent, false);
  policy.verifyPlan(plan, plan.planHash);
});

test('only active WinTips free editorial categories are eligible; existing BO policies stay exact', () => {
  const custom = { type: 'ad_reward', options: [{ durationMinutes: 17, adsRequired: 1 }] };
  const rows = [category(), category('b', { accessGate: custom }),
    category('c', { isVip: true, editorialSource: 'rdj_football_analysis' }),
    category('d', { isActive: false }), category('e', { catalogueArchived: true }),
    category('f', { editorialSource: null }), category('1', { appId: 'bigwin' }),
    category('2', { appId: 'predictfoot' }), category('3', { appIds: ['goatips'] })];
  const plan = planFor(rows);
  assert.deepEqual(plan.operations.map(row => row.id), ['a'.repeat(24)]);
  assert.deepEqual(plan.preservedCategoryIds, ['b'.repeat(24)]);
  assert.deepEqual(rows[1].accessGate, custom);
  const applied = rows.map(row => row._id === 'a'.repeat(24) ? { ...row, accessGate: clone(policy.DEFAULT_GATE) } : row);
  assert.equal(planFor(applied).operations.length, 0);
  for (const databaseName of ['bigwin-api-v2', 'predictfoot', 'wintips_test'])
    assert.throws(() => policy.createPlan({ databaseName, categories: rows }), { code: 'EDITORIAL_GATE_SCOPE_INVALID' });
});

test('invalid policies and altered confirmations fail before a write', () => {
  for (const invalid of [false, {}, { type: 'ad_reward', options: [] },
    { type: 'ad_reward', options: [{ durationMinutes: 60, adsRequired: 0 }] },
    { type: 'ad_reward', options: [{ durationMinutes: 60, adsRequired: 1.5 }] },
    { type: 'ad_reward', options: [{ durationMinutes: 0, adsRequired: 1 }] },
    { type: 'ad_reward', options: [{ durationMinutes: 60, adsRequired: 1 }, { durationMinutes: 60, adsRequired: 2 }] }]) {
    assert.throws(() => validateRewardedGate(invalid));
    assert.throws(() => planFor([category('a', { accessGate: invalid })]), { code: 'EDITORIAL_GATE_EXISTING_POLICY_INVALID' });
  }
  assert.equal(validateRewardedGate(null), null);
  const plan = planFor([category()]);
  assert.throws(() => policy.verifyPlan(plan, '0'.repeat(64)), { code: 'EDITORIAL_GATE_PLAN_HASH_MISMATCH' });
  const tampered = clone(plan); tampered.operations[0].afterGate.options[0].adsRequired = 1;
  const { planHash, ...body } = tampered; tampered.planHash = policy.hash(body);
  assert.throws(() => policy.verifyPlan(tampered, tampered.planHash), { code: 'EDITORIAL_GATE_PLAN_INVALID' });
});

function database(rows) {
  const state = { rows: clone(rows), writes: 0, ended: 0 };
  const collection = {
    async findOne(query) { return clone(state.rows.find(row => row._id === query._id) || null); },
    async updateOne(filter, update) {
      assert.deepEqual(Object.keys(update), Object.hasOwn(update, '$set') ? ['$set'] : ['$unset']);
      assert.deepEqual(Object.keys(update.$set || update.$unset), ['accessGate']);
      const id = filter.$and[0]._id, row = state.rows.find(row => row._id === id);
      const matches = filter.$and.slice(1).every(clause => Object.entries(clause).every(([key, condition]) =>
        Object.hasOwn(condition, '$eq') ? JSON.stringify(row[key]) === JSON.stringify(condition.$eq) : Object.hasOwn(row, key) === condition.$exists));
      if (!matches) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) row.accessGate = clone(update.$set.accessGate); else delete row.accessGate;
      state.writes++; return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  const db = { databaseName: 'wintips', admin: () => ({ command: async () => ({ setName: 'rs' }) }),
    collection(name) { assert.equal(name, 'categories'); return collection; } };
  const client = { startSession: () => ({
    async withTransaction(action) { const snapshot = clone(state.rows), writes = state.writes;
      try { await action(); } catch (error) { state.rows = snapshot; state.writes = writes; throw error; } },
    async endSession() { state.ended++; },
  }) };
  return { state, db, client };
}

test('reviewed apply is idempotent and rollback restores null versus absent gate without deleting any data', async () => {
  const rows = [category(), category('b', { editorialSource: 'rdj_turf_quinte', accessGate: null })];
  const plan = planFor(rows), f = database(rows), options = { confirmHash: plan.planHash, objectId: String };
  const applied = await policy.applyPlan(f.db, f.client, plan, options);
  assert.equal(applied.changed, 2); assert.equal(f.state.writes, 2);
  assert.equal((await policy.applyPlan(f.db, f.client, plan, options)).skipped, 2);
  const rollback = await policy.applyPlan(f.db, f.client, plan, { ...options, mode: 'rollback' });
  assert.equal(rollback.changed, 2); assert.deepEqual(f.state.rows, rows);
  assert.equal((await policy.applyPlan(f.db, f.client, plan, { ...options, mode: 'rollback' })).skipped, 2);
  assert.equal(f.state.ended, 4);
});

test('stale category edits abort the entire activation transaction and scope cannot change', async () => {
  const rows = [category(), category('b')], plan = planFor(rows), f = database(rows);
  f.state.rows[1].isVip = true;
  await assert.rejects(policy.applyPlan(f.db, f.client, plan, { confirmHash: plan.planHash, objectId: String }),
    { code: 'EDITORIAL_GATE_STALE_PLAN' });
  assert.equal(f.state.writes, 0); assert.equal(Object.hasOwn(f.state.rows[0], 'accessGate'), false);
  f.db.databaseName = 'bigwin-api-v2';
  await assert.rejects(policy.applyPlan(f.db, f.client, plan, { confirmHash: plan.planHash, objectId: String }),
    { code: 'EDITORIAL_GATE_SCOPE_INVALID' });
});

test('CLI defaults to a read-only plan and writes need exact explicit intent', () => {
  assert.equal(parseArgs(['--out', 'plan.json']).mode, 'plan');
  assert.throws(() => parseArgs(['--apply', '--out', 'result.json']), { code: 'EDITORIAL_GATE_ARGUMENTS' });
  assert.throws(() => parseArgs(['--plan', '--rollback', '--out', 'result.json']), { code: 'EDITORIAL_GATE_ARGUMENTS' });
  const applied = parseArgs(['--apply', '--out', 'result.json', '--plan-file', 'plan.json',
    '--confirm-sha256', 'reviewed-hash', '--confirm-free-editorial-gate-mutation']);
  assert.equal(applied.intent, true); assert.equal(applied.mode, 'apply');
});
