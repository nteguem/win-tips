#!/usr/bin/env node
'use strict';

// Explicit maintenance only. Never imports the API, scheduler or publisher.
const fs = require('node:fs');
const policy = require('../src/api/services/common/editorialRewardedActivation');
const fail = code => { throw Object.assign(new Error(code), { code }); };
function parseArgs(argv) {
  const options = { mode: 'plan' }, modes = [];
  const values = { '--out': 'out', '--plan-file': 'planFile', '--confirm-sha256': 'confirmHash' };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (['--plan', '--apply', '--rollback'].includes(arg)) { options.mode = arg.slice(2); modes.push(arg); }
    else if (arg === '--confirm-free-editorial-gate-mutation') options.intent = true;
    else if (values[arg] && argv[index + 1] && !argv[index + 1].startsWith('--')) options[values[arg]] = argv[++index];
    else fail('EDITORIAL_GATE_ARGUMENTS');
  }
  if (modes.length > 1 || !options.out || options.mode !== 'plan' && (!options.intent || !options.planFile || !options.confirmHash))
    fail('EDITORIAL_GATE_ARGUMENTS');
  return options;
}
async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (!process.env.WINTIPS_GATE_MONGO_URI) fail('EDITORIAL_GATE_DATABASE_REQUIRED');
  const mongoose = require('mongoose');
  const connection = await mongoose.createConnection(process.env.WINTIPS_GATE_MONGO_URI,
    { autoCreate: false, autoIndex: false, maxPoolSize: 1, serverSelectionTimeoutMS: 10000 }).asPromise();
  let fd;
  try {
    const db = connection.db;
    if (db.databaseName !== policy.DATABASE) fail('EDITORIAL_GATE_SCOPE_INVALID');
    fd = fs.openSync(options.out, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ status: 'pending', mode: options.mode }) + '\n'); fs.fsyncSync(fd);
    let result;
    if (options.mode === 'plan') {
      const projection = Object.fromEntries(policy.GUARDS.map(key => [key, 1]));
      const categories = await db.collection('categories').find({ isActive: true, isVip: false },
        { projection, maxTimeMS: 5000 }).limit(1001).toArray();
      result = policy.createPlan({ databaseName: db.databaseName, categories });
    } else {
      const buffer = fs.readFileSync(options.planFile);
      if (buffer.length > 4 * 1024 * 1024) fail('EDITORIAL_GATE_PLAN_TOO_LARGE');
      result = await policy.applyPlan(db, connection.getClient(), JSON.parse(buffer.toString('utf8')),
        { confirmHash: options.confirmHash, objectId: value => new mongoose.Types.ObjectId(value), mode: options.mode });
    }
    fs.ftruncateSync(fd, 0); fs.writeSync(fd, JSON.stringify(result, null, 2) + '\n', 0, 'utf8'); fs.fsyncSync(fd);
    console.log(JSON.stringify({ status: 'completed', mode: options.mode, appId: 'wintips', planHash: result.planHash,
      targetCount: result.targetCount, operations: result.operations?.length, changed: result.changed, skipped: result.skipped,
      output: options.out, notificationsSent: false }));
    return result;
  } finally { if (fd !== undefined) fs.closeSync(fd); await connection.close(); }
}
if (require.main === module) main().catch(error => {
  console.error(JSON.stringify({ status: 'failed', code: String(error.code || error.name || 'ERROR') })); process.exitCode = 1;
});
module.exports = { parseArgs, main };
