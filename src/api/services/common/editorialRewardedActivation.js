'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { LIMITS } = require('./rewardedDurationPolicy');
const { validateRewardedGate } = require('./rewardedGateOptions');
const { sourceByKey } = require('./editorialSources');

const VERSION = 'wintips-free-editorial-rewarded-v1';
const DATABASE = 'wintips';
const GUARDS = ['appId', 'appIds', 'isActive', 'isVip', 'editorialSource', 'catalogueArchived', 'accessGate'];
const DEFAULT_GATE = Object.freeze({ type: 'ad_reward', options: Object.freeze(Object.entries(LIMITS).map(([duration, adsRequired]) =>
  Object.freeze({ durationMinutes: duration === 'lifetime' ? null : Number(duration), adsRequired }))) });
const fail = code => { throw Object.assign(new Error(code), { code }); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const hash = value => crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const critical = row => Object.fromEntries(GUARDS.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
const eligible = row => row.isActive === true && row.isVip === false && row.catalogueArchived !== true &&
  (!row.appId || row.appId === 'wintips') && (!row.appIds || Array.isArray(row.appIds) && row.appIds.every(id => id === 'wintips')) &&
  sourceByKey(row.editorialSource)?.access === 'free' && sourceByKey(row.editorialSource)?.appEnabled !== false;

function createPlan({ databaseName, categories }) {
  if (databaseName !== DATABASE || !Array.isArray(categories) || categories.length > 1000) fail('EDITORIAL_GATE_SCOPE_INVALID');
  const operations = [], preservedCategoryIds = [], seen = new Set();
  for (const row of categories) {
    if (!eligible(row)) continue;
    const id = String(row._id);
    if (!/^[a-f0-9]{24}$/.test(id) || seen.has(id)) fail('EDITORIAL_GATE_CATEGORY_INVALID');
    seen.add(id);
    if (row.accessGate != null) {
      try { validateRewardedGate(row.accessGate); } catch (_) { fail('EDITORIAL_GATE_EXISTING_POLICY_INVALID'); }
      preservedCategoryIds.push(id);
      continue;
    }
    operations.push({ id, before: critical(row), afterGate: JSON.parse(JSON.stringify(DEFAULT_GATE)) });
  }
  operations.sort((a, b) => a.id.localeCompare(b.id)); preservedCategoryIds.sort();
  const plan = { version: VERSION, appId: 'wintips', databaseName: DATABASE,
    policySource: 'rewardedDurationPolicy.LIMITS', policyHash: hash(DEFAULT_GATE),
    operations, preservedCategoryIds, targetCount: seen.size,
    userProgressModified: false, paidEntitlementsModified: false, publicationModified: false, notificationsSent: false };
  return { ...plan, planHash: hash(plan) };
}

function verifyPlan(plan, confirmHash) {
  const { planHash, ...body } = plan || {};
  if (typeof confirmHash !== 'string' || !/^[a-f0-9]{64}$/.test(confirmHash) || planHash !== confirmHash || hash(body) !== planHash)
    fail('EDITORIAL_GATE_PLAN_HASH_MISMATCH');
  if (plan.version !== VERSION || plan.appId !== 'wintips' || plan.databaseName !== DATABASE ||
      plan.policySource !== 'rewardedDurationPolicy.LIMITS' || plan.policyHash !== hash(DEFAULT_GATE) ||
      !Array.isArray(plan.operations) || !Array.isArray(plan.preservedCategoryIds) ||
      plan.targetCount !== plan.operations.length + plan.preservedCategoryIds.length ||
      plan.userProgressModified !== false || plan.paidEntitlementsModified !== false ||
      plan.publicationModified !== false || plan.notificationsSent !== false) fail('EDITORIAL_GATE_PLAN_INVALID');
  const expected = createPlan({ databaseName: DATABASE, categories: plan.operations.map(op => ({ _id: op.id, ...op.before })) });
  if (!isDeepStrictEqual(expected.operations, plan.operations) || expected.preservedCategoryIds.length !== 0)
    fail('EDITORIAL_GATE_PLAN_INVALID');
  if (new Set([...plan.operations.map(op => op.id), ...plan.preservedCategoryIds]).size !== plan.targetCount ||
      plan.preservedCategoryIds.some(id => !/^[a-f0-9]{24}$/.test(id))) fail('EDITORIAL_GATE_PLAN_INVALID');
  return plan;
}

async function applyPlan(db, client, plan, { confirmHash, objectId, mode = 'apply' }) {
  verifyPlan(plan, confirmHash);
  if (db.databaseName !== DATABASE || !['apply', 'rollback'].includes(mode) || typeof objectId !== 'function') fail('EDITORIAL_GATE_SCOPE_INVALID');
  const hello = await db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') fail('EDITORIAL_GATE_TRANSACTION_REQUIRED');
  const session = client.startSession(); let changed = 0, skipped = 0;
  try {
    await session.withTransaction(async () => {
      changed = 0; skipped = 0;
      const collection = db.collection('categories');
      for (const operation of plan.operations) {
        const after = { ...operation.before, accessGate: operation.afterGate };
        const before = mode === 'apply' ? operation.before : after;
        const desired = mode === 'apply' ? after : operation.before;
        const current = await collection.findOne({ _id: objectId(operation.id) }, { session, maxTimeMS: 5000 });
        if (!current) fail('EDITORIAL_GATE_CATEGORY_MISSING');
        if (isDeepStrictEqual(critical(current), desired)) { skipped++; continue; }
        if (!isDeepStrictEqual(critical(current), before)) fail('EDITORIAL_GATE_STALE_PLAN');
        const update = Object.hasOwn(desired, 'accessGate') ? { $set: { accessGate: desired.accessGate } } : { $unset: { accessGate: '' } };
        const filter = { $and: [{ _id: objectId(operation.id) }, ...GUARDS.map(key => Object.hasOwn(before, key)
          ? { [key]: { $eq: before[key] } } : { [key]: { $exists: false } })] };
        const result = await collection.updateOne(filter, update, { session, maxTimeMS: 5000 });
        if (result.matchedCount !== 1 || result.modifiedCount !== 1) fail('EDITORIAL_GATE_CAS_REFUSED');
        changed++;
      }
    }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, maxCommitTimeMS: 10000 });
  } finally { await session.endSession(); }
  return { version: VERSION, mode, appId: 'wintips', databaseName: DATABASE, planHash: plan.planHash, changed, skipped,
    userProgressModified: false, paidEntitlementsModified: false, publicationModified: false, notificationsSent: false };
}

module.exports = { VERSION, DATABASE, GUARDS, DEFAULT_GATE, hash, critical, eligible, createPlan, verifyPlan, applyPlan };
