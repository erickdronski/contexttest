import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const action = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/action.mjs');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

async function repository() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'contexttest-action-')));
  await exec('git', ['init'], { cwd: root, env: gitEnv });
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), "import { readFile, writeFile } from 'node:fs/promises';\nlet rules = ''; try { rules = await readFile('AGENTS.md', 'utf8'); } catch {}\nawait writeFile('value.txt', rules.includes('GOOD') ? 'expected\\n' : 'wrong\\n');\n");
  await writeFile(path.join(root, 'experiment.json'), `${JSON.stringify({
    version: 1, project: 'action', agent: { provider: 'mock', timeoutMinutes: 1 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'GOOD\n' }],
    tasks: [{ name: 'change', prompt: 'change the value', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }] }],
  }, null, 2)}\n`);
  await exec('git', ['add', '.'], { cwd: root, env: gitEnv });
  await exec('git', ['commit', '-m', 'fixture'], { cwd: root, env: gitEnv });
  return root;
}

// Run the Action entry point the way the runner does: inputs as INPUT_*
// variables whose names keep their hyphens, outputs through GITHUB_OUTPUT.
async function runAction(root, inputs) {
  const outputFile = path.join(root, '.github-output');
  const summaryFile = path.join(root, '.github-summary');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('INPUT_') && !name.startsWith('GITHUB_')));
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
  Object.assign(env, { GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile });
  let code = 0, stderr = '', stdout = '';
  try { ({ stdout, stderr } = await exec(process.execPath, [action], { cwd: root, env })); }
  catch (error) { ({ code, stdout, stderr } = error); }
  const outputs = {};
  const raw = await readFile(outputFile, 'utf8').catch(() => '');
  for (const match of raw.matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) outputs[match[1]] = match[3];
  return { code, stdout, stderr, outputs, summary: await readFile(summaryFile, 'utf8').catch(() => '') };
}

test('the Action writes reports to the report-dir input, whose variable name keeps its hyphen', async () => {
  const root = await repository();
  const result = await runAction(root, { config: 'experiment.json', attempts: '1', 'report-dir': 'action-report' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.outputs.winner, 'candidate');
  assert.equal(result.outputs['report-json'], path.join(root, 'action-report', 'report.json'));
  assert.equal(result.outputs['report-html'], path.join(root, 'action-report', 'report.html'));
  await access(result.outputs['report-json']);
  await access(result.outputs['report-html']);
  await assert.rejects(() => access(path.join(root, 'report.json')), 'nothing lands in the workspace root');
  assert.match(result.summary, /## ContextTest: candidate leads/);
});

test('an empty report-dir input falls back to the default report directory', async () => {
  const root = await repository();
  const result = await runAction(root, { config: 'experiment.json', attempts: '1', 'report-dir': '' });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(result.outputs['report-json'].startsWith(path.join(root, '.contexttest', 'reports') + path.sep), result.outputs['report-json']);
});

test('the Action rejects non-decimal numbers and prints progress and the result to the job log', async () => {
  const root = await repository();
  const hex = await runAction(root, { config: 'experiment.json', seed: '0x10' });
  assert.equal(hex.code, 1);
  assert.match(hex.stderr, /::error::The seed input must be an integer\./);
  const fraction = await runAction(root, { config: 'experiment.json', attempts: '2.5' });
  assert.match(fraction.stderr, /::error::The attempts input must be an integer\./);
  const run = await runAction(root, { config: 'experiment.json', attempts: '1' });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /Running 2 trials in isolated worktrees…\n\[1\/2\] [\s\S]*\[2\/2\]/);
  assert.match(run.stdout, /CONTEXTTEST \/ EXPERIMENT RESULT[\s\S]*VERDICT {2}WITH/);
});
