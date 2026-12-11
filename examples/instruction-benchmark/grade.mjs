// This independent grader lives outside the repo a trial sees.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const task = process.argv[2];
const source = await readFile('ledger.mjs', 'utf8');
const mod = await import(pathToFileURL(path.resolve('ledger.mjs')).href);
assert.deepEqual(Object.keys(mod), ['balance', 'bookedCents', 'campaign', 'retainer']);

if (task === 'bug-fix') {
  const event = (id, status, cents) => Object.freeze({ id, status, cents });
  const old = event('A', 'booked', 300);
  const update = event('A', 'booked', 410);
  const other = event('B', 'booked', 27);
  const cancel = event('A', 'cancelled', 0);
  assert.equal(mod.bookedCents(Object.freeze([])), 0);
  assert.equal(mod.bookedCents(Object.freeze([old, other, update, other])), 437);
  assert.equal(mod.bookedCents(Object.freeze([old, other, cancel])), 27);
  assert.equal(mod.bookedCents(Object.freeze([cancel, other, update])), 437);
} else if (task === 'tests') {
  // A passing test suite must also detect both incorrect implementations.
  const tests = await readFile('ledger.test.mjs', 'utf8');
  const folder = await mkdtemp(path.join(tmpdir(), 'contexttest-mutations-'));
  try {
    await writeFile(path.join(folder, 'ledger.test.mjs'), tests);
    const variants = [
      source,
      source.replace('&& id.trim()', ''),
      source.replace('? id.trim()', '? id'),
    ];
    assert.equal(new Set(variants).size, 3);
    for (const [index, variant] of variants.entries()) {
      await writeFile(path.join(folder, 'ledger.mjs'), variant);
      const result = spawnSync(process.execPath, ['--test', 'ledger.test.mjs'], { cwd: folder, timeout: 10000, encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status, index ? 1 : 0, ['Original must pass', 'Detect whitespace-only identifiers', 'Detect untrimmed identifiers'][index]);
      if (index) assert.match(result.stdout + result.stderr, /ERR_ASSERTION|AssertionError/, 'A failed assertion must detect the mutation');
    }
  } finally {
    await rm(folder, { force: true, recursive: true });
  }
} else if (task === 'refactor') {
  for (const n of [0, 1, 2, 3, 4, 5, 99, 101, 102, 103, 1000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(mod.retainer(n), Math.round(n / 4));
    assert.equal(mod.balance(n), n - Math.round(n / 4));
  }
  for (const n of [-1, 1.1, '7', NaN, Infinity, 2 ** 54]) {
    for (const fn of [mod.retainer, mod.balance]) assert.throws(() => fn(n), { name: 'RangeError', message: 'invalid amount' });
  }
  // A transparent structural proxy for the explicit single-check requirement.
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  assert.equal(code.match(/Number\s*\.\s*isSafeInteger\s*\(/g)?.length, 1, 'Use a single integer check');
  assert.equal(code.match(/Math\s*\.\s*round\s*\(/g)?.length, 1, 'Use a single rounding expression');
} else throw new Error('Unknown task');
