import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { benchmarkJobs, runBenchmark } from '../src/lib/benchmark.mjs';
import { benchmarkSummary, names, renderBenchmark } from '../src/lib/benchmark-summary.mjs';
import { renderReport, renderReportTerminal } from '../src/lib/reporter.mjs';
import { summarizeTrials } from '../src/lib/stats.mjs';

const exec = promisify(execFile);
const tasks = ['bug-fix', 'tests', 'refactor'];
const design = attempts => benchmarkJobs(tasks.map(name => ({ name })), names.map(name => ({ name })), attempts);
const sample = () => design(1).map(({ arm, task, attempt }) => ({
  task: task.name, variant: arm.name, attempt, passed: task.name !== 'tests',
  timedOut: false, exitCode: 0, usage: { costUsd: 2, totalInputTokens: 30, outputTokens: 4 }, changedFiles: 1,
}));

test('each task and attempt has a matched triplet with balanced positions over two attempts', () => {
  const jobs = design(2);
  assert.equal(jobs.length, 18);
  const orders = [];
  for (let i = 0; i < jobs.length; i += 3) {
    const block = jobs.slice(i, i + 3);
    assert.equal(new Set(block.map(job => job.task.name + job.attempt)).size, 1);
    assert.deepEqual(block.map(job => job.armIndex).sort(), [0, 1, 2]);
    orders.push(block.map(job => job.armIndex).join(''));
  }
  assert.equal(new Set(orders).size, 6);
});

test('all three independent graders reject the unmodified ledger despite its green visible suite', async () => {
  const root = path.resolve(import.meta.dirname, '../examples/instruction-benchmark');
  const cwd = path.join(root, 'fixture');
  await exec(process.execPath, ['--test', 'ledger.test.mjs'], { cwd });
  for (const task of tasks) {
    await assert.rejects(exec(process.execPath, [path.join(root, 'grade.mjs'), task], { cwd }), err => {
      assert.match(err.stderr, /ERR_ASSERTION/);
      return true;
    });
  }
});

test('cost per acceptance includes the cost of unsuccessful changes and handles missing data', () => {
  const trials = sample();
  const report = benchmarkSummary(trials, tasks, 1);
  assert.deepEqual(report.variants[0].perAccepted, { usd: 3, inputTokens: 45, outputTokens: 6 });
  assert.equal(report.variants[0].medianChangedFiles, 1);
  assert.equal(report.comparisons.length, 3);
  assert.ok(report.comparisons.every(c => c.bothPass === 2 && c.bothFail === 1 && c.holmPValue === 1));
  assert.equal(summarizeTrials(trials).costPerSuccessUsd, 3);
  trials[0].usage = {};
  assert.equal(benchmarkSummary(trials, tasks, 1).variants[0].perAccepted.usd, null);
  assert.equal(summarizeTrials(trials).costPerSuccessUsd, null);
  for (const trial of trials) trial.passed = false;
  assert.deepEqual(benchmarkSummary(trials, tasks, 1).variants[1].perAccepted, { usd: null, inputTokens: null, outputTokens: null });
});

test('incomplete, duplicated, mismatched and invalid trials never become benchmark evidence', () => {
  const trials = sample();
  assert.throws(() => benchmarkSummary(trials.slice(1), tasks, 1), /Incomplete/);
  for (const patch of [{ task: 'other' }, { variant: 'handwritten' }, { infrastructureError: true }, { timedOut: true }, { exitCode: 1 }]) {
    assert.throws(() => benchmarkSummary([{ ...trials[0], ...patch }, ...trials.slice(1)], tasks, 1), /Invalid/);
  }
});

test('live runs require an explicit provider, a model ID and a bounded trial budget', async () => {
  for (const options of [{ provider: 'custom' }, { model: 'model-id' }, { provider: 'codex' }, { provider: 'claude', model: '--help' }, { attempts: 0 }, { attempts: 11 }]) {
    await assert.rejects(runBenchmark(options));
  }
  const cli = path.resolve(import.meta.dirname, '../src/cli.mjs');
  await assert.rejects(exec(process.execPath, [cli, 'benchmark', '--live', 'codex', '--model', 'x', '--attmpts', '2']), /Unexpected benchmark/);
});

test('offline mode runs all nine independent checks and renders a portable report', async () => {
  const report = await runBenchmark();
  assert.equal(report.mode, 'offline');
  assert.equal(report.trials.length, 9);
  assert.ok(report.trials.every(t => t.passed && t.changedFiles === 1 && t.assertions.length === 5));
  assert.equal(new Set(Object.values(report.instructions)).size, 3);
  assert.equal(report.variants[0].perAccepted.inputTokens, null);
  assert.doesNotMatch(JSON.stringify(report), /\/Users\/|\.contexttest\/worktrees|stdout|stderr/);
  assert.match(renderBenchmark(report), /scripted patches only/);
  assert.match(renderReportTerminal(report), /Offline grader check/);
  assert.match(renderReport(report), /No live model ran/);
  const live = { ...report, mode: 'live', agent: { model: '<unsafe>' }, cliVersion: '1' };
  assert.match(renderReport(live), /Holm p/);
  assert.match(renderReport(live), /&lt;unsafe&gt;/);
  assert.doesNotMatch(renderReport(live), /<unsafe>/);
  assert.throws(() => renderReport({ ...report, trials: report.trials.slice(1) }), /Incomplete/);
});

test('published Codex observation counts and hashes reproduce from the compact trials', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createHash } = await import('node:crypto');
  const directory = path.resolve(import.meta.dirname, '../examples/instruction-benchmark');
  const recorded = JSON.parse(await readFile(path.join(directory, 'codex-2026-12-11.json'), 'utf8'));
  assert.equal(recorded.mode, 'live');
  assert.equal(recorded.trials.length, 18);
  assert.ok(recorded.trials.every(t => t.usage.totalInputTokens > 0 && t.usage.outputTokens > 0 &&
    t.passed === t.assertions.every(a => a.pass) && t.assertions.length === 5));
  const summary = benchmarkSummary(recorded.trials, tasks, recorded.attempts);
  assert.deepEqual(summary.variants, recorded.variants);
  assert.deepEqual(summary.comparisons, recorded.comparisons);
  const digest = async name => createHash('sha256').update(await readFile(path.join(directory, name))).digest('hex');
  assert.equal(await digest('tasks.json'), recorded.tasksHash);
  assert.equal(await digest('grade.mjs'), recorded.graderHash);
  for (const name of names.slice(1)) assert.equal(await digest(name + '.md'), recorded.instructions[name]);
  assert.doesNotMatch(JSON.stringify(recorded), /\/Users\/|\/private\/|stdout|stderr|\.contexttest\/worktrees/);
});
