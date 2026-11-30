import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAblation } from '../src/lib/ablation.mjs';
import { InterruptedError, runExperiment } from '../src/lib/engine.mjs';
import { renderTerminalReport } from '../src/lib/reporter.mjs';
import { keptTrials, readJournal, resumeCommand } from '../src/lib/resume.mjs';
import { assertMatchesReportSchema } from './support/report-schema.mjs';

const exec = promisify(execFile);
const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.mjs');
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
const git = (root, ...args) => exec('git', args, { cwd: root, env: gitEnv });

// The agent's outcome depends only on the arm and the attempt (read from its
// worktree name), never on timing, so an interrupted-then-resumed run and an
// uninterrupted one must produce the same trials.
const AGENT = [
  "import { readFile, writeFile } from 'node:fs/promises';",
  "let rules = ''; try { rules = await readFile('AGENTS.md', 'utf8'); } catch {}",
  "const attempt = Number(process.cwd().split('-').at(-1));",
  "const good = rules.includes('GOOD') ? attempt !== 3 : attempt === 2;",
  "await writeFile('value.txt', good ? 'expected\\n' : 'wrong\\n');",
  '',
].join('\n');

async function repository(rules = 'GOOD\n') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-resume-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), AGENT);
  await writeFile(path.join(root, 'rules.md'), rules);
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  return root;
}

function config(overrides = {}) {
  return {
    version: 1, project: 'resume', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 4, concurrency: 1 }, environment: { inherit: false },
    variants: [{ name: 'without', disabled: true }, { name: 'with', source: 'rules.md' }],
    tasks: [{ name: 'change', prompt: 'change the value', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }] }],
    ...overrides,
  };
}

// Stop the run as Ctrl-C would, right after the nth trial finishes.
async function interruptAfter(run, count) {
  const controller = new AbortController();
  let finished = 0;
  const onEvent = (event) => { if (event.type === 'trial:complete' && ++finished === count) controller.abort('SIGINT'); };
  const error = await run({ signal: controller.signal, onEvent }).then(() => null, (caught) => caught);
  assert.ok(error instanceof InterruptedError, `expected an interrupt, got ${error?.stack ?? 'a finished run'}`);
  return { error, runId: error.message.match(/--resume (\S+)/)?.[1] };
}

// What must not depend on whether a run was interrupted.
const outcome = (report) => ({
  variants: report.variants.map((variant) => ({
    name: variant.name,
    trials: variant.trials.map((trial) => ({ id: trial.id, attempt: trial.attempt, passed: trial.passed, score: trial.score, files: trial.files, diff: trial.diff })),
    summary: { ...variant.summary, medianDurationMs: null },
  })),
  comparison: report.comparison,
  taskRefs: report.taskRefs,
  configDigest: report.experiment.configDigest,
});

test('an interrupted run resumes to the numbers an uninterrupted run gives, rerunning only unfinished pairs', async () => {
  const root = await repository();
  const uninterrupted = await runExperiment({ config: config(), root });
  // Order: attempt 1 (without, with), attempt 2 (with, without), ... Three
  // finished trials are one complete pair and half of the next.
  const { error, runId } = await interruptAfter((options) => runExperiment({ config: config(), root, ...options }), 3);
  assert.match(error.message, /Interrupted after 3 of 8 trial\(s\)\. .* Resume with: contexttest run --resume \S+$/);
  assert.equal(error.exitCode, 130);
  const reportDir = path.join(root, '.contexttest', 'reports', runId);
  assert.deepEqual((await readdir(reportDir)).sort(), ['resume.json', 'trials.jsonl']);
  assert.equal((await readJournal(path.join(reportDir, 'trials.jsonl'))).length, 3);

  const events = [];
  const resumed = await runExperiment({ config: config(), root, resume: runId, onEvent: (event) => events.push(event) });
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.experiment.resumedTrials, 2, 'the complete first pair is kept; the half-finished second pair runs again');
  assert.match(renderTerminalReport(resumed, { color: false }), new RegExp(`resume · ${runId} · resumed: 2 trial\\(s\\) ran before an interruption`));
  assert.match(await readFile(resumed.artifacts.html, 'utf8'), /<footer><span>Generated locally by ContextTest [^<]* · resumed: 2 trial\(s\) ran before an interruption<\/span>/);
  assert.deepEqual(events.find((event) => event.type === 'experiment:start').resumed, 2);
  assert.deepEqual(events.filter((event) => event.type === 'trial:start').map((event) => `${event.variant.name}-${event.attempt}`), ['with-2', 'without-2', 'without-3', 'with-3', 'with-4', 'without-4']);
  assert.deepEqual(outcome(resumed), outcome(uninterrupted));
  assert.equal(resumed.comparison.paired.pairs, 4);
  assertMatchesReportSchema(resumed);
  assert.deepEqual((await readdir(reportDir)).sort(), ['report.html', 'report.json'], 'the journal and resume state are removed once the report exists');
  const listed = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  assert.equal(listed.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
  await assert.rejects(() => runExperiment({ config: config(), root, resume: runId }), /Run \S+ already finished; its report is .*report\.json/);
});

test('a resumed run continues from the commit it started from, even after the branch moved', async () => {
  const root = await repository();
  const started = (await git(root, 'rev-parse', 'HEAD')).stdout.trim();
  const { runId } = await interruptAfter((options) => runExperiment({ config: config(), root, ...options }), 2);
  // A new commit makes every attempt pass; the resumed trials must not see it.
  await writeFile(path.join(root, 'agent.mjs'), "import { writeFile } from 'node:fs/promises';\nawait writeFile('value.txt', 'expected\\n');\n");
  await git(root, 'commit', '-am', 'make everything pass');
  const resumed = await runExperiment({ config: config(), root, resume: runId });
  assert.equal(resumed.taskRefs.change, started);
  assert.deepEqual(resumed.variants.map((variant) => variant.trials.map((trial) => trial.passed)), [[false, true, false, false], [true, true, false, true]]);
});

test('resume refuses when the experiment changed, and names what changed', async () => {
  const root = await repository();
  const { runId } = await interruptAfter((options) => runExperiment({ config: config(), root, ...options }), 2);
  await assert.rejects(() => runExperiment({ config: config({ project: 'renamed' }), root, resume: runId }), new RegExp(`Run ${runId} cannot be resumed: the configuration changed \\(digest [0-9a-f]{12} when the run started, [0-9a-f]{12} now\\)`));
  await writeFile(path.join(root, 'rules.md'), 'GOOD, edited\n');
  await assert.rejects(() => runExperiment({ config: config(), root, resume: runId }), /an instruction file the variants use changed/);
  await writeFile(path.join(root, 'rules.md'), 'GOOD\n');
  await assert.rejects(() => runAblation({ config: config(), root, resume: runId }), new RegExp(`Run ${runId} is an experiment; resume it with \`contexttest run --resume ${runId}\``));
  await assert.rejects(() => runExperiment({ config: config(), root, resume: 'no-such-run' }), /There is no interrupted run no-such-run to resume: .*resume\.json does not exist\. If the run used --report-dir, pass the same --report-dir\./);
  await assert.rejects(() => runExperiment({ config: config(), root, resume: '../escape' }), /--resume needs the run ID/);
  // Nothing was changed by the refusals: the run still resumes.
  const resumed = await runExperiment({ config: config(), root, resume: runId });
  assert.equal(resumed.experiment.resumedTrials, 2);
});

test('the attempts and seed a run started with are restored on resume', async () => {
  const root = await repository();
  // As if started with `run --attempts 3 --seed 11`: the file says 4 attempts
  // and no seed, and a resumed run gets the run's own values back.
  const seeded = config({ trials: { attempts: 3, concurrency: 1, seed: 11 } });
  const { runId } = await interruptAfter((options) => runExperiment({ config: seeded, root, ...options }), 2);
  const resumed = await runExperiment({ config: config(), root, resume: runId });
  assert.deepEqual([resumed.experiment.attemptsPerVariant, resumed.experiment.seed, resumed.experiment.order], [3, 11, 'seeded']);
  assert.equal(resumed.variants[0].trials.length, 3);
});

test('a fresh run will not write into a report directory that holds an interrupted run', async () => {
  const root = await repository();
  const reportDir = path.join(root, 'out');
  const { error, runId } = await interruptAfter((options) => runExperiment({ config: config(), root, reportDir, ...options }), 2);
  assert.match(error.message, /Resume with: contexttest run --resume \S+ --report-dir .*out"?$/);
  await assert.rejects(() => runExperiment({ config: config(), root, reportDir }), /holds an interrupted run that has not been resumed \(resume\.json\)/);
  await assert.rejects(() => runExperiment({ config: config(), root, resume: runId }), /There is no interrupted run/, 'without --report-dir the run is looked for in the default place');
  const resumed = await runExperiment({ config: config(), root, reportDir, resume: runId });
  assert.equal(resumed.artifacts.json, path.join(reportDir, 'report.json'));
});

test('the journal tolerates a partly written last line and rejects damage elsewhere', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'contexttest-journal-'));
  const file = path.join(directory, 'trials.jsonl');
  await writeFile(file, '{"id":"a"}\n{"id":"b"}\n{"id":"c","pass');
  assert.deepEqual((await readJournal(file)).map((trial) => trial.id), ['a', 'b']);
  await writeFile(file, '{"id":"a"}\nnot json\n{"id":"c"}\n');
  await assert.rejects(() => readJournal(file), /line 2 is not valid JSON; the journal is damaged/);
  assert.deepEqual(await readJournal(path.join(directory, 'missing.jsonl')), []);
});

test('only complete (task, attempt) blocks are kept, and foreign or repeated trials are refused', () => {
  const task = { name: 'change' };
  const arms = [{ name: 'without' }, { name: 'with' }];
  const jobs = [1, 2].flatMap((attempt) => arms.map((arm) => ({ task, arm, attempt })));
  const trial = (variant, attempt) => ({ id: `change-${variant}-${attempt}`, task: 'change', variant, attempt, passed: true, score: 1, durationMs: 1, files: [], diff: {}, assertions: [] });
  assert.deepEqual([...keptTrials(jobs, [trial('without', 1), trial('with', 1), trial('with', 2)]).keys()], ['change-without-1', 'change-with-1']);
  assert.throws(() => keptTrials(jobs, [trial('without', 1), trial('without', 1)]), /repeats trial change-without-1/);
  assert.throws(() => keptTrials(jobs, [{ ...trial('with', 1), variant: 'other' }]), /is not a trial this run scheduled/);
  assert.throws(() => keptTrials(jobs, [{ ...trial('with', 1), score: 7 }]), /score must be a number from 0 to 1/);
});

test('the resume command names the flags needed to find the run again', () => {
  assert.equal(resumeCommand('experiment', 'r1', { configPath: path.join(process.cwd(), 'contexttest.json') }), 'contexttest run --resume r1');
  assert.equal(resumeCommand('ablation', 'r1', { configPath: path.join(process.cwd(), 'cases', 'v2.json'), reportDir: 'my reports' }), 'contexttest ablate --resume r1 --config cases/v2.json --report-dir "my reports"');
});

test('an interrupted ablation resumes to the same effects as an uninterrupted one', async () => {
  const rules = '# Rules\n\n## Style\n\n- Two spaces.\n\n## Behavior\n\n- GOOD\n';
  const root = await repository(rules);
  const ablationConfig = config({ trials: { attempts: 2, concurrency: 1 } });
  const uninterrupted = await runAblation({ config: ablationConfig, root });
  const { error, runId } = await interruptAfter((options) => runAblation({ config: ablationConfig, root, ...options }), 4);
  assert.match(error.message, /Resume with: contexttest ablate --resume /);
  const resumed = await runAblation({ config: ablationConfig, root, resume: runId });
  assert.equal(resumed.experiment.resumedTrials, 3, 'the first block (three arms) is kept');
  assertMatchesReportSchema(resumed);
  const effects = (report) => report.effects.map((effect) => ({ section: effect.section.title, reading: effect.reading, passRate: effect.deltas.passRate, pValue: effect.comparison.pValue, adjusted: effect.adjustedPValue }));
  assert.deepEqual(effects(resumed), effects(uninterrupted));
  assert.deepEqual(resumed.arms.map((arm) => arm.trials.map((trial) => trial.passed)), uninterrupted.arms.map((arm) => arm.trials.map((trial) => trial.passed)));
  await writeFile(path.join(root, 'rules.md'), `${rules}\n## Extra\n\n- More.\n`);
  const second = await interruptAfter((options) => runAblation({ config: ablationConfig, root, ...options }), 1);
  await writeFile(path.join(root, 'rules.md'), rules);
  await assert.rejects(() => runAblation({ config: ablationConfig, root, resume: second.runId }), /an instruction file the variants use changed/);
});

// The candidate arm of attempt 2 hangs until a marker file exists, so Ctrl-C
// lands after one complete pair. `run --resume` then finishes the run.
test('Ctrl-C prints the resume command, and contexttest run --resume finishes the run', { skip: process.platform === 'win32' }, async () => {
  const root = await repository();
  const marker = path.join(await mkdtemp(path.join(os.tmpdir(), 'contexttest-resume-marker-')), 'release');
  await writeFile(path.join(root, 'agent.mjs'), [
    "import { existsSync, writeFileSync } from 'node:fs';",
    "const attempt = Number(process.cwd().split('-').at(-1));",
    "if (existsSync('AGENTS.md') && attempt === 2 && !existsSync(process.env.MARKER)) { writeFileSync(`${process.env.MARKER}.started`, ''); setInterval(() => {}, 1000); }",
    "else writeFileSync('value.txt', existsSync('AGENTS.md') ? 'expected\\n' : 'wrong\\n');",
    '',
  ].join('\n'));
  await writeFile(path.join(root, 'contexttest.json'), `${JSON.stringify(config({ trials: { attempts: 2 }, environment: { inherit: false, set: { MARKER: marker } } }), null, 2)}\n`);
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'hanging agent');
  const child = spawn(process.execPath, [cli, 'run'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  for (let waited = 0; waited < 15_000; waited += 50) {
    if (await access(`${marker}.started`).then(() => true, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGINT');
  assert.equal(await exited, 130, stderr);
  const runId = stderr.match(/Resume with: contexttest run --resume (\S+)/)?.[1];
  assert.ok(runId, stderr);

  const refused = await exec(process.execPath, [cli, 'run', '--resume', runId, '--attempts', '5'], { cwd: root }).then(() => null, (error) => error);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /--resume continues the run with the options it started with; drop --attempts\./);

  await writeFile(marker, '');
  const { stdout } = await exec(process.execPath, [cli, 'run', '--resume', runId], { cwd: root });
  assert.match(stdout, new RegExp(`Resuming ${runId}: 2 of 4 trials already finished; running the other 2 in isolated worktrees`));
  assert.match(stdout, /\[3\/4\] with \/ change \/ 2  PASS/);
  const report = JSON.parse(await readFile(path.join(root, '.contexttest', 'reports', runId, 'report.json'), 'utf8'));
  assert.deepEqual(report.variants.map((variant) => variant.trials.map((trial) => trial.passed)), [[false, false], [true, true]]);
  assert.equal(report.experiment.resumedTrials, 2);
});

test('ablate --resume refuses flags that would change the ablation', async () => {
  const root = await repository();
  await writeFile(path.join(root, 'contexttest.json'), `${JSON.stringify(config(), null, 2)}\n`);
  const result = await exec(process.execPath, [cli, 'ablate', '--resume', 'some-run', '--sections', 'Style', '--dry-run'], { cwd: root }).then(() => null, (error) => error);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /drop --sections, --dry-run\./);
});
