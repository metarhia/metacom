'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const IMPORT = /^import .* from '(.+)';$/gm;

const packageOf = (dir) =>
  JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));

test('Bundle: a bundler finds every module it imports', () => {
  const { browser, files, dependencies } = packageOf(ROOT);
  const entry = path.join(ROOT, browser['./metacom.js']);
  const source = fs.readFileSync(entry, 'utf8');
  const imports = Array.from(source.matchAll(IMPORT), (match) => match[1]);
  assert.ok(imports.length > 0);
  for (const name of imports) {
    const target = browser[name] ?? name;
    if (target.startsWith('./')) {
      assert.ok(files.includes(target.slice(2)), `${name} is published`);
      continue;
    }
    assert.ok(Object.hasOwn(dependencies, target), `${name} is installed`);
    const dir = path.join(ROOT, 'node_modules', target);
    const own = packageOf(dir);
    const main = own.browser?.[`./${own.main}`] ?? own.main;
    assert.ok(fs.existsSync(path.join(dir, main)), `${name} exists`);
  }
});
