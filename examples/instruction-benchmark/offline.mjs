// Known solutions exercise the graders and worktree isolation without a model.
import { readFile, writeFile } from 'node:fs/promises';

const name = process.argv[2];
if (name === 'tests') {
  const original = await readFile('ledger.test.mjs', 'utf8');
  await writeFile('ledger.test.mjs', original + "\ntest('messy IDs', () => { assert.equal(campaign('   '), 'unknown'); assert.equal(campaign(' a '), 'a'); });\n");
} else {
  const original = await readFile('ledger.mjs', 'utf8');
  const edited = name === 'bug-fix'
    ? original.replace('return events.filter', 'return Array.from(new Map(events.map(e => [e.id, e])).values()).filter')
    : original.replace(/export function balance\(cents\) \{[^}]+\}/, 'export function balance(cents) { return cents - retainer(cents); }');
  await writeFile('ledger.mjs', edited);
}
