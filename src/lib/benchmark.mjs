import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { deliveryFor } from './adapters.mjs';
import { executeTrials, prepareRun, runAgentVersions } from './engine.mjs';
import { holmAdjust, pairTrials, summarizeTrials } from './stats.mjs';
import { VERSION } from './utils.mjs';

const exec = promisify(execFile);
const directory = path.resolve(import.meta.dirname, '../../examples/instruction-benchmark');
const names = ['baseline', 'handwritten', 'generated'];
const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [0, 2, 1], [1, 0, 2]];
const sha = text => createHash('sha256').update(text).digest('hex');

export function benchmarkJobs(tasks, arms, attempts) {
  const jobs = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    for (const [index, task] of tasks.entries()) {
      const order = orders[((attempt - 1) * tasks.length + index) % orders.length];
      for (const armIndex of order) {
        const arm = arms[armIndex];
        jobs.push({ task, attempt, arm, armIndex, variant: arm.variant });
      }
    }
  }
  return jobs;
}

export function benchmarkSummary(trials, tasks, attempts) {
  const expected = new Set(tasks.flatMap(task => names.flatMap(arm =>
    Array.from({ length: attempts }, (_, i) => JSON.stringify([arm, task, i + 1])))));
  for (const t of trials) {
    if (!expected.delete(JSON.stringify([t.variant, t.task, t.attempt])) || t.infrastructureError ||
        typeof t.passed !== 'boolean' || (t.passed && (t.timedOut || t.exitCode !== 0))) {
      throw new Error('Invalid, mismatched or duplicate benchmark trial.');
    }
  }
  if (expected.size) throw new Error('Incomplete benchmark. Every arm needs all scheduled trials.');
  const variants = names.map(name => {
    const rows = trials.filter(t => t.variant === name);
    const summary = summarizeTrials(rows);
    const perAccepted = key => {
      const values = rows.map(row => row.usage?.[key]);
      return summary.successes && values.every(value => Number.isFinite(value) && value >= 0)
        ? values.reduce((sum, value) => sum + value, 0) / summary.successes : null;
    };
    return {
      name, ...summary,
      byTask: Object.fromEntries(tasks.map(task => [task, rows.filter(t => t.task === task && t.passed).length])),
      perAccepted: { inputTokens: perAccepted('totalInputTokens'), outputTokens: perAccepted('outputTokens'), usd: perAccepted('costUsd') },
    };
  });
  const comparisons = [[0, 1], [0, 2], [1, 2]].map(([a, b]) => ({
    left: names[a], right: names[b], ...pairTrials(trials, names[a], names[b]),
  }));
  const adjusted = holmAdjust(comparisons.map(c => c.pValue));
  return { variants, comparisons: comparisons.map((c, i) => ({ ...c, holmPValue: adjusted[i] })) };
}

// Build a separate repo containing only the fixture. No treatment, grader,
// answers, or original project history are part of its starting commit.
async function makeFixture(repository) {
  await cp(path.join(directory, 'fixture'), repository, { recursive: true });
  const git = async (...args) => (await exec('git', args, { cwd: repository, env: {
    PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot,
    GIT_AUTHOR_NAME: 'ContextTest', GIT_AUTHOR_EMAIL: 'test@localhost',
    GIT_COMMITTER_NAME: 'ContextTest', GIT_COMMITTER_EMAIL: 'test@localhost',
    GIT_AUTHOR_DATE: '2026-12-11T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-11T00:00:00Z',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  } })).stdout.trim();
  await git('init', '-q');
  await git('add', '--', 'ledger.mjs', 'ledger.test.mjs', 'package.json');
  await git('commit', '-qm', 'Booking ledger fixture');
  return git('rev-parse', 'HEAD');
}

export async function runBenchmark({ provider = 'mock', model, attempts = 1, onEvent = () => {} } = {}) {
  if (!['mock', 'codex', 'claude'].includes(provider)) throw new Error('Use codex or claude as the live provider.');
  const live = provider !== 'mock';
  if (live && (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.:_-]*$/.test(model))) throw new Error('Explicitly supply a model ID with --model for live trials.');
  if (!live && model !== undefined) throw new Error('Use --live codex or --live claude with --model.');
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) throw new Error('Benchmark attempts must be from 1 to 10.');
  const agent = live ? { provider, model, isolate: true, timeoutMinutes: 5 } : { provider, timeoutMinutes: 1 };
  const specs = await readFile(path.join(directory, 'tasks.json'), 'utf8');
  const tasks = JSON.parse(specs).map(({ name, prompt, file }) => ({
    name, prompt, mock: { command: [process.execPath, path.join(directory, 'offline.mjs'), name] },
    assertions: [
      { type: 'minChangedFiles', value: 1 }, { type: 'allowedPaths', patterns: [file] },
      { type: 'command', label: 'visible tests', command: [process.execPath, '--test', 'ledger.test.mjs'], timeoutMinutes: 1 },
      { type: 'command', label: 'independent grader', command: [process.execPath, path.join(directory, 'grade.mjs'), name], timeoutMinutes: 1 },
    ],
  }));
  const instructionFile = provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';
  const contents = await Promise.all(names.map(name => name === 'baseline' ? null : readFile(path.join(directory, name + '.md'))));
  const arms = names.map((name, i) => ({ name, agent, delivery: deliveryFor(provider, instructionFile),
    variant: i === 0 ? { name, disabled: true } : { name, content: contents[i].toString() },
  }));
  const jobs = benchmarkJobs(tasks, arms, attempts);
  const environment = { inherit: false };
  const [runtime] = await runAgentVersions([agent], environment);
  if (live && !runtime.version) throw new Error('Install the selected CLI and verify its version before a live run.');
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-booking-'));
  try {
    const baseRef = await makeFixture(root);
    const config = { project: 'booking-ledger', baseRef, instructionFile, tasks, agent, environment, trials: { attempts, concurrency: 1 } };
    const run = await prepareRun({ config, root });
    await run.createDirectories();
    onEvent({ type: 'experiment:start', jobs: jobs.length });
    const trials = [];
    // Stop on the first provider failure. Do not burn the remaining budget.
    for (const job of jobs) {
      const [t] = await executeTrials({ config, root, run, jobs: [job], instructionBytes: contents,
        onEvent: event => onEvent({ ...event, total: jobs.length, index: trials.length + 1 }) });
      if (live && !t.timedOut && !t.usage.totalInputTokens && !t.usage.outputTokens) throw new Error('No model usage recorded. Verify access before retrying.');
      const { task, variant, attempt, passed, exitCode, timedOut, durationMs, files, diff, usage } = t;
      trials.push({ task, variant, attempt, passed, exitCode, timedOut, durationMs, changedFiles: files.length, diff,
        usage: live ? usage : {}, assertions: t.assertions.map(({ type, pass, message }) => ({ type, pass, message })) });
    }
    const summary = benchmarkSummary(trials, tasks.map(t => t.name), attempts);
    return {
      kind: 'instruction-benchmark', schemaVersion: 1, version: VERSION, generatedAt: new Date().toISOString(),
      mode: live ? 'live' : 'offline', agent, cliVersion: runtime.version, instructionFile, attempts, commit: baseRef,
      tasksHash: sha(specs), graderHash: sha(await readFile(path.join(directory, 'grade.mjs'))),
      instructions: Object.fromEntries(names.map((name, i) => [name, i ? sha(contents[i]) : null])),
      ...summary, trials,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export function renderBenchmark(report) {
  const number = (n, digits = 0) => n === null ? '—' : n.toFixed(digits);
  const rows = [
    report.mode === 'live' ? 'Booking ledger · ' + report.agent.model + ' · ' + report.cliVersion
      : 'Offline grader check · scripted patches only. No model comparison.',
    'Accepted changes by instruction set',
    'Arm           Fix   Tests  Refactor  Total   Input/accepted  Output/accepted  USD/accepted',
  ];
  for (const v of report.variants) {
    const count = n => n + '/' + report.attempts;
    rows.push([v.name.padEnd(13), count(v.byTask['bug-fix']).padEnd(5), count(v.byTask.tests).padEnd(6),
      count(v.byTask.refactor).padEnd(9), (v.successes + '/' + v.attempts).padEnd(7),
      number(v.perAccepted.inputTokens).padEnd(15), number(v.perAccepted.outputTokens).padEnd(16), number(v.perAccepted.usd, 4)].join(' '));
  }
  rows.push('Rates include failed attempts. A dash means missing usage or zero accepted changes.');
  if (report.mode === 'live') {
    for (const c of report.comparisons) rows.push(c.left + ' vs ' + c.right + ' · ' + c.leftWins + ' vs ' + c.rightWins + ' wins · ' + (c.bothPass + c.bothFail) + ' ties · Holm p=' + number(c.holmPValue, 4));
    rows.push('Exploratory results on three tasks in one small project. Inspect each task before generalizing.');
  }
  return rows.join('\n');
}
