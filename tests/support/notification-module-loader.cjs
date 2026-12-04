'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const ROOT = path.resolve(__dirname, '../..');
const apiRequire = createRequire(path.join(ROOT, 'package.json'));

module.exports = function modules(stubs = {}) {
  const cache = new Map();
  function load(relative) {
    if (Object.hasOwn(stubs, relative)) return stubs[relative];
    if (cache.has(relative)) return cache.get(relative).exports;
    const filename = path.join(ROOT, relative), record = { exports: {} };
    cache.set(relative, record);
    const localRequire = name => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      if (!name.startsWith('.')) return apiRequire(name);
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(relative), name));
      if (!path.posix.extname(target)) target += '.js';
      return load(target);
    };
    new Function('require', 'module', 'exports', '__filename', '__dirname', fs.readFileSync(filename, 'utf8'))(
      localRequire, record, record.exports, filename, path.dirname(filename));
    return record.exports;
  }
  return load;
};
