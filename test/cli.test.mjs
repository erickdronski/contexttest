import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

async function contexttest(cwd, ...args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [cli, ...args], { cwd, maxBuffer: 10_000_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

// A repository whose config has no `trials` object, like many hand-written ones.
async function repository() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-cli-'));
  await exec('git', ['init'], { cwd: root, env: gitEnv });
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), "import { readFile, writeFile } from 'node:fs/promises';\nlet rules = ''; try { rules = await readFile('AGENTS.md', 'utf8'); } catch {}\nawait writeFile('value.txt', rules.includes('GOOD') ? 'expected\\n' : 'wrong\\n');\n");
  await writeFile(path.join(root, 'contexttest.json'), `${JSON.stringify({
    version: 1, project: 'cli', agent: { provider: 'mock', timeoutMinutes: 1 }, environment: { inherit: false },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'GOOD\n' }],
    tasks: [{ name: 'change', prompt: 'change the value', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }] }],
  }, null, 2)}\n`);
  await exec('git', ['add', '.'], { cwd: root, env: gitEnv });
  await exec('git', ['commit', '-m', 'fixture'], { cwd: root, env: gitEnv });
  return root;
}

test('command-line overrides work on a config without a trials object and record the seed', async () => {
  const root = await repository();
  const result = await contexttest(root, 'run', '--attempts', '2', '--seed', '7', '--json');
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout.trim());
  assert.equal(report.experiment.attemptsPerVariant, 2);
  assert.deepEqual([report.experiment.order, report.experiment.seed], ['seeded', 7]);
  assert.equal(report.comparison.winner, 'candidate');
});

test('value flags without a value fail instead of silently becoming 1', async () => {
  const root = await repository();
  const missing = await contexttest(root, 'run', '--attempts');
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--attempts requires a value/);
  const malformed = await contexttest(root, 'run', '--seed', 'abc');
  assert.equal(malformed.code, 1);
  assert.match(malformed.stderr, /--seed must be an integer/);
  const outOfRange = await contexttest(root, 'run', '--seed', '-1');
  assert.equal(outOfRange.code, 1);
  assert.match(outOfRange.stderr, /trials.seed must be an integer/);
});

test('ablate --dry-run prints the plan and budget without creating anything', async () => {
  const root = await repository();
  const config = JSON.parse(await readFile(path.join(root, 'contexttest.json'), 'utf8'));
  config.variants[1].content = '# Rules\n\n## One\n\nGOOD\n\n## Two\n\nnoise\n';
  await writeFile(path.join(root, 'contexttest.json'), `${JSON.stringify(config, null, 2)}\n`);
  const result = await contexttest(root, 'ablate', '--dry-run', '--attempts', '4');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Budget: 3 arms \(full \+ 2 without one section\) × 1 task\(s\) × 4 attempt\(s\) = 12 agent runs\./);
  assert.match(result.stdout, /would take 16\./);
  assert.match(result.stdout, /Dry run: no worktrees were created/);
  await assert.rejects(() => access(path.join(root, '.contexttest')), 'nothing was written');
  const json = await contexttest(root, 'ablate', '--dry-run', '--json', '--sections', 'two');
  assert.deepEqual(JSON.parse(json.stdout).budget, { arms: 2, tasks: 1, attempts: 3, trials: 6, separateExperiments: 6 });
  const unknown = await contexttest(root, 'ablate', '--dry-run', '--sections', 'three');
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /No level-2 section matches "three"/);
});

test('report regenerates HTML for old and new report kinds and refuses unknown ones', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'contexttest-report-'));
  const legacy = path.join(directory, 'report.json');
  await writeFile(legacy, await readFile(new URL('./fixtures/report-v0.2.0.json', import.meta.url)));
  const rendered = await contexttest(directory, 'report', legacy);
  assert.equal(rendered.code, 0, rendered.stderr);
  assert.match(rendered.stdout, /\(experiment report\)/);
  assert.match(await readFile(path.join(directory, 'report.html'), 'utf8'), /^<!doctype html>/);
  const ablation = new URL('../examples/ablation/output/report.json', import.meta.url);
  const output = path.join(directory, 'ablation.html');
  const ablated = await contexttest(directory, 'report', fileURLToPath(ablation), '--output', output);
  assert.equal(ablated.code, 0, ablated.stderr);
  assert.equal(await readFile(output, 'utf8'), await readFile(new URL('../examples/ablation/output/report.html', import.meta.url), 'utf8'));
  await writeFile(path.join(directory, 'future.json'), JSON.stringify({ schemaVersion: 9, kind: 'experiment' }));
  const future = await contexttest(directory, 'report', 'future.json');
  assert.equal(future.code, 1);
  assert.match(future.stderr, /schemaVersion 9/);
});

test('aggregate pools committed runs, writes both artifacts, and explains refusals', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'contexttest-cli-aggregate-'));
  const runs = ['first', 'second'].map((name) => fileURLToPath(new URL(`../examples/aggregate/runs/${name}/report.json`, import.meta.url)));
  const pooled = await contexttest(directory, 'aggregate', ...runs, '--out', 'pooled', '--json');
  assert.equal(pooled.code, 0, pooled.stderr);
  const report = JSON.parse(pooled.stdout.trim());
  assert.deepEqual([report.kind, report.comparison.paired.pairs, report.comparison.signal], ['aggregate', 6, 'convincing']);
  assert.match(await readFile(path.join(directory, 'pooled', 'report.html'), 'utf8'), /More runs, <em>same<\/em> question/);
  const terminal = await contexttest(directory, 'aggregate', ...runs, '--out', 'again');
  assert.match(terminal.stdout, /SOURCE RUNS[\s\S]*calculator-demo-run-2/);
  const twice = await contexttest(directory, 'aggregate', runs[0], runs[0], '--out', 'twice');
  assert.equal(twice.code, 1);
  assert.match(twice.stderr, /appears more than once/);
  const ablation = fileURLToPath(new URL('../examples/ablation/output/report.json', import.meta.url));
  const mixed = await contexttest(directory, 'aggregate', runs[0], ablation, '--out', 'mixed');
  assert.equal(mixed.code, 1);
  assert.match(mixed.stderr, /is an ablation report/);
});

// Both arms crash; the arm with instructions takes longer to do it. Only
// duration differs, and duration must never produce a verdict or exit code 2.
test('agents that crash in both arms produce a tie and exit 0, whatever their durations', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-cli-crash-'));
  await exec('git', ['init'], { cwd: root, env: gitEnv });
  await writeFile(path.join(root, 'crash.mjs'), "import { existsSync } from 'node:fs';\nsetTimeout(() => process.exit(3), existsSync('AGENTS.md') ? 400 : 5);\n");
  await writeFile(path.join(root, 'contexttest.json'), `${JSON.stringify({
    version: 1, project: 'crash', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 3 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, 'crash.mjs'] } }],
  }, null, 2)}\n`);
  await exec('git', ['add', '.'], { cwd: root, env: gitEnv });
  await exec('git', ['commit', '-m', 'fixture'], { cwd: root, env: gitEnv });
  const result = await contexttest(root, 'run', '--json');
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout.trim());
  assert.deepEqual([report.variants[0].summary.passRate, report.variants[1].summary.passRate], [0, 0]);
  assert.ok(report.variants[1].summary.medianDurationMs > 2 * report.variants[0].summary.medianDurationMs, 'the arms differ in duration');
  assert.deepEqual([report.comparison.winner, report.comparison.basis], ['tie', null]);
});

test('doctor fails when an assertion command is not installed', async () => {
  const root = await repository();
  const configPath = path.join(root, 'contexttest.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.tasks[0].assertions.push({ type: 'command', command: ['contexttest-definitely-missing-check'] });
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const result = await contexttest(root, 'doctor');
  assert.equal(result.code, 1);
  assert.match(result.stdout, /× assertion:contexttest-definitely-missing-check +not found on PATH/);
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The baseline arm finishes; the candidate arm starts a grandchild and hangs.
// Ctrl-C must stop both processes, remove every worktree, keep the finished
// trial, and exit 130.
test('an interrupt stops the agent and its children, removes worktrees, and keeps finished trials', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-cli-interrupt-'));
  const pidFile = path.join(await mkdtemp(path.join(os.tmpdir(), 'contexttest-pids-')), 'pids.txt');
  await exec('git', ['init'], { cwd: root, env: gitEnv });
  await writeFile(path.join(root, 'agent.mjs'), [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "if (existsSync('AGENTS.md')) {",
    "  const child = spawn('sleep', ['300'], { stdio: 'ignore' });",
    "  writeFileSync(process.env.PID_FILE, `${process.pid} ${child.pid}\\n`);",
    '  setInterval(() => {}, 1000);',
    '}',
    '',
  ].join('\n'));
  await writeFile(path.join(root, 'contexttest.json'), `${JSON.stringify({
    version: 1, project: 'interrupt', agent: { provider: 'mock', timeoutMinutes: 5 }, trials: { attempts: 1 },
    environment: { set: { PID_FILE: pidFile } },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, 'agent.mjs'] } }],
  }, null, 2)}\n`);
  await exec('git', ['add', '.'], { cwd: root, env: gitEnv });
  await exec('git', ['commit', '-m', 'fixture'], { cwd: root, env: gitEnv });
  const child = spawn(process.execPath, [cli, 'run', '--report-dir', 'reports'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  let pids = null;
  for (let waited = 0; !pids && waited < 15_000; waited += 50) {
    pids = await readFile(pidFile, 'utf8').then((text) => text.trim().split(' ').map(Number)).catch(() => null);
    if (!pids) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(pids, 'the hanging agent started');
  child.kill('SIGINT');
  assert.equal(await exited, 130, stderr);
  await new Promise((resolve) => setTimeout(resolve, 200));
  for (const pid of pids) assert.equal(alive(pid), false, `process ${pid} outlived the interrupt`);
  const listed = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  assert.equal(listed.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1, 'only the main checkout remains');
  const journal = (await readFile(path.join(root, 'reports', 'trials.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(journal.map((trial) => [trial.variant, trial.attempt]), [['without', 1]]);
  assert.match(stderr, /Interrupted after 1 of 2 trial\(s\)\. Running agents were stopped\. Worktrees were removed\./);
  await assert.rejects(() => access(path.join(root, 'reports', 'report.json')));
});

test('a completed run leaves only report.json and report.html in the report directory', async () => {
  const root = await repository();
  const result = await contexttest(root, 'run', '--attempts', '1', '--report-dir', 'out', '--json');
  assert.equal(result.code, 0, result.stderr);
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual((await readdir(path.join(root, 'out'))).sort(), ['report.html', 'report.json']);
});

test('doctor resolves a custom agent command without running it', { skip: process.platform === 'win32' }, async () => {
  const root = await repository();
  const record = path.join(root, 'invoked.txt');
  const agent = path.join(root, 'my-agent');
  await writeFile(agent, `#!/bin/sh\necho "invoked with: $* ; MY_API_KEY=$MY_API_KEY" > "${record}"\n`, { mode: 0o755 });
  const configPath = path.join(root, 'contexttest.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.agent = { provider: 'command', command: [agent, '{prompt}'], timeoutMinutes: 1 };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const { stdout } = await exec(process.execPath, [cli, 'doctor'], { cwd: root, env: { ...process.env, MY_API_KEY: 'sk-fake-0123456789abcdefghij' } }).catch((error) => error);
  assert.match(stdout, new RegExp(`✓ ${agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} +${agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  await assert.rejects(() => access(record), 'doctor must not execute a custom agent');
});

test('doctor fails a known agent whose --version does not work', { skip: process.platform === 'win32' }, async () => {
  const root = await repository();
  const broken = path.join(root, 'broken-codex');
  await writeFile(broken, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const configPath = path.join(root, 'contexttest.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.agent = { provider: 'codex', executable: broken, timeoutMinutes: 1 };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const result = await contexttest(root, 'doctor');
  assert.equal(result.code, 1);
  assert.match(result.stdout, /× .*broken-codex +.*broken-codex --version exited with code 3/);
});

test('a report directory that cannot be written is refused before any agent runs', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const root = await repository();
  const configPath = path.join(root, 'contexttest.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.tasks[0].mock.command = [process.execPath, '-e', "require('fs').writeFileSync(require('path').join(process.env.MARKER_DIR, 'agent-ran'), '')"];
  const markers = await mkdtemp(path.join(os.tmpdir(), 'contexttest-markers-'));
  config.environment.set = { MARKER_DIR: markers };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  await exec('git', ['commit', '-qam', 'marker agent'], { cwd: root, env: gitEnv });
  const readOnly = path.join(root, 'read-only');
  const { chmod, mkdir, readdir } = await import('node:fs/promises');
  await mkdir(readOnly);
  await chmod(readOnly, 0o555);
  try {
    const result = await contexttest(root, 'run', '--report-dir', 'read-only');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Cannot write reports to .*read-only \(EACCES\)\. No trial was run/);
    await assert.rejects(() => access(path.join(markers, 'agent-ran')), 'no agent ran');
    assert.deepEqual(await readdir(path.join(root, '.contexttest', 'worktrees')), [], 'no empty run directory is left behind');
  } finally {
    await chmod(readOnly, 0o755);
  }
});

test('a configuration saved with a byte-order mark loads, and file mistakes get plain messages', async () => {
  const root = await repository();
  const configPath = path.join(root, 'contexttest.json');
  await writeFile(configPath, `﻿${await readFile(configPath, 'utf8')}`);
  const doctor = await contexttest(root, 'doctor');
  assert.match(doctor.stdout, /✓ configuration/);
  const directory = await contexttest(root, 'run', '--config', '.git');
  assert.equal(directory.code, 1);
  assert.match(directory.stderr, /\.git is a directory; pass the path of the ContextTest configuration \(contexttest\.json\) itself\./);
  const missing = await contexttest(root, 'report', 'nope.json');
  assert.match(missing.stderr, /nope\.json does not exist; pass the path of the report\.json\./);
  const outputDirectory = await contexttest(root, 'report', path.join(cli, '../../examples/calculator/output/report.json'), '--output', root);
  assert.match(outputDirectory.stderr, /is a directory; pass the path of the HTML file to write itself\./);
});

test('misspelled flags, stray arguments, and bad boolean values stop the command', async () => {
  const root = await repository();
  const typo = await contexttest(root, 'run', '--atempts', '5');
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /Unknown option --atempts \(did you mean --attempts\?\)/);
  const stray = await contexttest(root, 'run', 'extra');
  assert.equal(stray.code, 1);
  assert.match(stray.stderr, /Unexpected argument "extra" for contexttest run/);
  const command = await contexttest(root, 'rn');
  assert.match(command.stderr, /Unknown command: rn \(did you mean run\?\)/);
  const value = await contexttest(root, 'run', '--json=maybe');
  assert.match(value.stderr, /--json takes no value \(or true or false\), not "maybe"/);
});

test('-h, -V, and per-command help work', async () => {
  const root = await repository();
  assert.match((await contexttest(root, '-V')).stdout, /^\d+\.\d+\.\d+\n$/);
  assert.match((await contexttest(root, '-h')).stdout, /Exit codes/);
  const runHelp = await contexttest(root, 'run', '--help');
  assert.equal(runHelp.code, 0);
  assert.match(runHelp.stdout, /^contexttest run \[--config path\][\s\S]*paired, isolated worktrees[\s\S]*130 +interrupted/);
  assert.equal((await contexttest(root, 'help', 'ablate')).stdout.startsWith('contexttest ablate'), true);
});

test('--keep-worktrees=false removes worktrees, and a boolean flag never swallows the next argument', async () => {
  const root = await repository();
  const result = await contexttest(root, 'run', '--attempts', '1', '--keep-worktrees=false', '--json');
  assert.equal(result.code, 0, result.stderr);
  const listed = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  assert.equal(listed.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
  const first = JSON.parse(result.stdout).artifacts.json;
  const second = JSON.parse((await contexttest(root, 'run', '--attempts', '1', '--json')).stdout).artifacts.json;
  const pooled = await contexttest(root, 'aggregate', '--json', first, second, '--out', 'pooled');
  assert.equal(pooled.code, 0, pooled.stderr);
  assert.equal(JSON.parse(pooled.stdout).sources.length, 2);
});

test('progress lines name the first failed check of a failing trial', async () => {
  const root = await repository();
  const result = await contexttest(root, 'run', '--attempts', '1');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /\[\d\/2\] without \/ change \/ 1 {2}FAIL {2}value\.txt does not contain the expected text\./);
  assert.match(result.stdout, /\[\d\/2\] with \/ change \/ 1 {2}PASS\n/);
});

test('init names the Git state an experiment needs, and run explains a repository without commits', async () => {
  const plain = await mkdtemp(path.join(os.tmpdir(), 'contexttest-cli-init-'));
  const outside = await contexttest(plain, 'init');
  assert.equal(outside.code, 0, outside.stderr);
  assert.match(outside.stdout, /not a Git repository yet\. Run `git init`, commit your project/);
  assert.match(outside.stdout, /Next: replace the example task and assertions in contexttest\.json, then run `doctor`, and `run --attempts 1`/);
  const starter = JSON.parse(await readFile(path.join(plain, 'contexttest.json'), 'utf8'));
  assert.equal(starter.agent.isolate, true, 'the starter keeps the experimenter\'s agent setup out of trials');
  await exec('git', ['init'], { cwd: plain, env: gitEnv });
  const empty = await contexttest(plain, 'init', '--force');
  assert.match(empty.stdout, /no commits yet\. Commit your project before running an experiment/);
  const run = await contexttest(plain, 'run', '--attempts', '1');
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Cannot resolve HEAD: the repository has no commits yet\. Commit your project, then run ContextTest again\./);
});

test('run warns that uncommitted changes are not part of the experiment', async () => {
  const root = await repository();
  await writeFile(path.join(root, 'value.txt'), 'edited but not committed\n');
  const result = await contexttest(root, 'run', '--attempts', '1', '--json');
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /warning: 1 uncommitted change\(s\) in the working tree are not part of the experiment/);
});

test('doctor lines up every detail, however long the check names are', async () => {
  const root = await repository();
  const configPath = path.join(root, 'contexttest.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.tasks[0].name = 'a-task-with-a-long-name';
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const result = await contexttest(root, 'doctor');
  const rows = result.stdout.split('\n').filter((line) => /^[✓!×] /.test(line));
  assert.ok(rows.some((line) => line.includes('ref:a-task-with-a-long-name')));
  // The detail starts after the name and a gap of at least two spaces, at
  // the same column on every row.
  const starts = new Set(rows.map((line) => { const gap = line.slice(2).search(/\S {2,}\S/); return gap === -1 ? -1 : 2 + gap + line.slice(2 + gap).search(/ \S/) + 2; }));
  assert.equal(starts.size, 1, rows.join('\n'));
});

test('report refuses a damaged report with the broken field named, and flags an edited summary', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'contexttest-report-check-'));
  const original = JSON.parse(await readFile(new URL('../examples/calculator/output/report.json', import.meta.url), 'utf8'));
  const partial = structuredClone(original);
  delete partial.variants[1].trials;
  await writeFile(path.join(directory, 'partial.json'), JSON.stringify(partial));
  const damaged = await contexttest(directory, 'report', 'partial.json');
  assert.equal(damaged.code, 1);
  assert.match(damaged.stderr, /This experiment report is incomplete or damaged, so it cannot be rendered:\n- variants\[1\]\.trials must be a list/);
  const edited = structuredClone(original);
  edited.variants[0].summary.passRate = 0.9;
  await writeFile(path.join(directory, 'edited.json'), JSON.stringify(edited));
  const flagged = await contexttest(directory, 'report', 'edited.json', '--output', 'edited.html');
  assert.equal(flagged.code, 0, flagged.stderr);
  assert.match(flagged.stderr, /warning: the stored numbers disagree with the trials[\s\S]*variants\[0\]\.summary\.passRate is 0\.9, but its trials give 0/);
  const clean = await contexttest(directory, 'report', fileURLToPath(new URL('../examples/calculator/output/report.json', import.meta.url)), '--output', 'clean.html');
  assert.equal(clean.stderr, '', 'an untouched report renders without warnings');
});

test('aggregate writes default state at the repository root and never replaces an unrelated report.json', async () => {
  const root = await repository();
  const first = JSON.parse((await contexttest(root, 'run', '--attempts', '1', '--json')).stdout).artifacts.json;
  const second = JSON.parse((await contexttest(root, 'run', '--attempts', '1', '--json')).stdout).artifacts.json;
  const { mkdir, readdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'nested'));
  const nested = await contexttest(path.join(root, 'nested'), 'aggregate', first, second, '--json');
  assert.equal(nested.code, 0, nested.stderr);
  assert.ok(JSON.parse(nested.stdout).artifacts.json.startsWith(path.join(await realpathOf(root), '.contexttest', 'aggregates')), nested.stdout);
  await assert.rejects(() => readdir(path.join(root, 'nested', '.contexttest')));
  await writeFile(path.join(root, 'nested', 'report.json'), '{"mine": true}\n');
  const refused = await contexttest(path.join(root, 'nested'), 'aggregate', first, second, '--out', '.');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Refusing to replace .*report\.json: it is not a ContextTest report/);
  assert.equal(await readFile(path.join(root, 'nested', 'report.json'), 'utf8'), '{"mine": true}\n');
});

async function realpathOf(target) { const { realpath } = await import('node:fs/promises'); return realpath(target); }
