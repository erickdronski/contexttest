import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { describeAgent, describeTreatment, runExperiment, scheduleTrials } from '../src/lib/engine.mjs';
import { renderHtmlReport, renderTerminalReport } from '../src/lib/reporter.mjs';
import { assertMatchesReportSchema } from './support/report-schema.mjs';

const exec = promisify(execFile);

async function git(root, ...args) {
  await exec('git', args, { cwd: root, env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' } });
}

test('runs a complete paired experiment and keeps instruction changes out of metrics', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-integration-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'candidate.md'), 'MAKE_GOOD_CHANGE\n');
  await writeFile(path.join(root, 'agent.mjs'), `
    import { readFile, writeFile } from 'node:fs/promises';
    let rules = ''; try { rules = await readFile('AGENTS.md', 'utf8'); } catch {}
    await writeFile('value.txt', rules.includes('MAKE_GOOD_CHANGE') ? 'expected\\n' : 'wrong\\n');
  `);
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'integration', baseRef: 'HEAD', instructionFile: 'AGENTS.md',
    agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 2, concurrency: 2 }, environment: { inherit: false },
    setup: { commands: [[process.execPath, '-e', 'require("fs").writeFileSync("prepared.txt", "ready\\n")']], timeoutMinutes: 1 },
    variants: [{ name: 'baseline', disabled: true }, { name: 'candidate', source: 'candidate.md' }],
    tasks: [{ name: 'change', prompt: 'change the value', mock: { command: ['node', 'agent.mjs'] }, assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }, { type: 'maxChangedFiles', value: 1 }] }],
  };
  const started = [];
  const report = await runExperiment({ config, root, onEvent: (event) => { if (event.type === 'trial:start') started.push(`${event.variant.name}-${event.attempt}`); } });
  assert.equal(report.comparison.winner, 'candidate');
  assert.equal(report.variants[0].summary.passRate, 0);
  assert.equal(report.variants[1].summary.passRate, 1);
  assert.deepEqual(report.variants[1].trials[0].files, ['value.txt']);
  assert.deepEqual(started, ['baseline-1', 'candidate-1', 'candidate-2', 'baseline-2']);
  assert.equal(await readFile(report.artifacts.html, 'utf8').then((html) => html.startsWith('<!doctype html>')), true);
  assert.equal(report.comparison.paired.pairs, 2);
  assert.equal(report.experiment.setupCommands, 1);
  assert.equal(report.experiment.configDigest.length, 64);
  assert.equal(report.taskRefs.change, report.commit);
  assert.equal(report.taskResults[0].name, 'change');
});

test('every trial starts from the commit its task resolved to when the run started', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-moving-head-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'agent.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('value.txt', 'wrong\\n');\n");
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const started = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  const config = {
    version: 1, project: 'moving-head', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 2, concurrency: 1 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'change', prompt: 'change the value', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }] }],
  };
  // After the first trial, a commit on the branch makes the agent succeed.
  let moved = false;
  const onEvent = (event) => {
    if (event.type !== 'trial:complete' || moved) return;
    moved = true;
    writeFileSync(path.join(root, 'agent.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('value.txt', 'expected\\n');\n");
    execFileSync('git', ['commit', '-qam', 'move the branch'], { cwd: root, env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' } });
  };
  const report = await runExperiment({ config, root, onEvent });
  assert.equal(report.taskRefs.change, started);
  assert.deepEqual(report.variants.map((variant) => variant.trials.map((trial) => trial.passed)), [[false, false], [false, false]], 'no trial ran the code committed after the run started');
});

test('rejects invalid programmatic configurations before creating worktrees', async () => {
  const config = {
    version: 1, project: 'invalid', agent: { provider: 'mock' }, trials: { attempts: Number.NaN, concurrency: 1 },
    variants: [{ name: 'same', disabled: true }, { name: 'same', content: 'x' }],
    tasks: [{ name: 'task', prompt: 'prompt' }],
  };
  await assert.rejects(() => runExperiment({ config, root: process.cwd() }), /Invalid ContextTest configuration/);
});

test('refuses a symlinked state directory before creating worktrees', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-symlink-repo-'));
  const outside = await mkdtemp(path.join(os.tmpdir(), 'contexttest-symlink-outside-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'seed.txt'), 'seed\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  await symlink(outside, path.join(root, '.contexttest'));
  const config = {
    version: 1, project: 'symlink', agent: { provider: 'mock' }, trials: { attempts: 1, concurrency: 1 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'instructions' }],
    tasks: [{ name: 'task', prompt: 'prompt', mock: { command: [process.execPath, '-e', ''] } }],
  };
  await assert.rejects(() => runExperiment({ config, root }), /Refusing symlinked ContextTest state directory/);
});

test('compares two agents on the same instructions and says only the agent differed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-cross-agent-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'rules.md'), 'MAKE_GOOD_CHANGE\n');
  await writeFile(path.join(root, 'agent.mjs'), `
    import { readFile, writeFile } from 'node:fs/promises';
    const rules = await readFile('AGENTS.md', 'utf8');
    const careful = process.argv[2] === 'careful';
    await writeFile('value.txt', careful && rules.includes('MAKE_GOOD_CHANGE') ? 'expected\\n' : 'wrong\\n');
  `);
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'cross-agent', agent: { provider: 'command', command: [process.execPath, 'agent.mjs', 'hasty'], timeoutMinutes: 1 },
    trials: { attempts: 2, concurrency: 1 }, environment: { inherit: false },
    variants: [
      { name: 'hasty-agent', source: 'rules.md' },
      { name: 'careful-agent', source: 'rules.md', agent: { command: [process.execPath, 'agent.mjs', 'careful'] } },
    ],
    tasks: [{ name: 'change', prompt: 'change the value', assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }] }],
  };
  const report = await runExperiment({ config, root });
  assert.equal(report.comparison.winner, 'candidate');
  assert.deepEqual(report.treatment.differs, ['agent']);
  assert.deepEqual(report.treatment.agentSettings, ['command']);
  assert.equal(report.treatment.summary, 'Only the agent differs (settings: command); both arms receive the same instructions.');
  assert.notEqual(report.variants[0].agent.digest, report.variants[1].agent.digest);
  assert.equal(report.variants[0].instructions.digest, report.variants[1].instructions.digest);
  assert.equal(report.comparison.treatmentDelivery, 'unknown');
  assert.match(report.comparison.deliveryCheck.reason, /different agents/);
  assert.deepEqual(report.variants[1].invocation.args.slice(-2), ['agent.mjs', 'careful']);
  const terminal = renderTerminalReport(report, { color: false });
  assert.match(terminal, /Agent +command +command/);
  assert.match(terminal, /Only the agent differs/);
  assert.match(renderHtmlReport(report), /<p class="treatment">Only the agent differs/);
  assert.deepEqual(report.warnings, []);
});

test('names both changes when instructions and agent differ, and recognizes an A/A comparison', () => {
  const codex = { provider: 'codex', model: 'gpt-x' };
  const claude = { provider: 'claude', model: 'opus', isolate: true };
  const arm = (agent, digest) => ({ agent: describeAgent(agent), instructions: { digest } });
  const confounded = describeTreatment(arm(codex, null), arm(claude, 'abc'), [codex, claude]);
  assert.deepEqual(confounded.differs, ['instructions', 'agent']);
  assert.equal(confounded.summary, 'Instructions and agent both differ (codex · gpt-x vs claude · opus); the result cannot be attributed to either one alone.');
  assert.deepEqual(confounded.agentSettings, ['isolate', 'model', 'provider']);
  const instructionsOnly = describeTreatment(arm(codex, null), arm(codex, 'abc'), [codex, codex]);
  assert.equal(instructionsOnly.summary, 'Only the instructions differ; both arms use codex · gpt-x.');
  const same = describeTreatment(arm(codex, 'abc'), arm(codex, 'abc'), [codex, codex]);
  assert.deepEqual(same.differs, []);
  assert.match(same.summary, /A\/A comparison/);
});

test('a seed shuffles task and attempt blocks reproducibly without splitting pairs', () => {
  const tasks = ['alpha', 'beta', 'gamma'].map((name) => ({ name }));
  const arms = [{ name: 'baseline' }, { name: 'candidate' }];
  const describe = (jobs) => jobs.map((job) => `${job.task.name}#${job.attempt}:${job.arm.name}`);
  const sequential = describe(scheduleTrials({ tasks, arms, attempts: 4 }));
  assert.deepEqual(sequential.slice(0, 4), ['alpha#1:baseline', 'alpha#1:candidate', 'alpha#2:candidate', 'alpha#2:baseline']);
  const seeded = scheduleTrials({ tasks, arms, attempts: 4, seed: 11 });
  assert.deepEqual(describe(scheduleTrials({ tasks, arms, attempts: 4, seed: 11 })), describe(seeded));
  assert.notDeepEqual(describe(seeded), sequential);
  assert.notDeepEqual(describe(scheduleTrials({ tasks, arms, attempts: 4, seed: 12 })), describe(seeded));
  assert.deepEqual([...describe(seeded)].sort(), [...sequential].sort());
  for (let index = 0; index < seeded.length; index += 2) {
    const [first, second] = [seeded[index], seeded[index + 1]];
    assert.equal(`${first.task.name}#${first.attempt}`, `${second.task.name}#${second.attempt}`, 'both arms of a pair run back to back');
    assert.equal(first.arm.name, first.attempt % 2 ? 'baseline' : 'candidate', 'order still alternates by attempt');
  }
});

test('an agent that commits its work is still measured, and a forbidden path it committed fails the trial', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-committing-agent-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), `
    import { writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    writeFileSync('value.txt', 'expected\\n');
    writeFileSync('extra-1.txt', 'forbidden\\n');
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Agent', GIT_AUTHOR_EMAIL: 'agent@example.com', GIT_COMMITTER_NAME: 'Agent', GIT_COMMITTER_EMAIL: 'agent@example.com' };
    execFileSync('git', ['add', '--all'], { env });
    execFileSync('git', ['commit', '-q', '-m', 'agent work'], { env });
  `);
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'committing', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 }, environment: { inherit: true },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'change', prompt: 'change the value', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [
      { type: 'fileContains', path: 'value.txt', value: 'expected' },
      { type: 'forbiddenPaths', patterns: ['extra-*.txt'] },
      { type: 'maxChangedFiles', value: 1 },
    ] }],
  };
  const report = await runExperiment({ config, root });
  for (const variant of report.variants) {
    const [trial] = variant.trials;
    assert.deepEqual(trial.files, ['extra-1.txt', 'value.txt']);
    assert.equal(trial.diff.total, 3);
    assert.equal(trial.headMoved, true);
    assert.equal(trial.passed, false);
    assert.deepEqual(trial.assertions.filter((item) => !item.pass).map((item) => item.type), ['forbiddenPaths', 'maxChangedFiles']);
  }
  assertMatchesReportSchema(report);
});

test('trial duration is the agent time and excludes slow assertions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-duration-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'seed.txt'), 'seed\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'duration', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, '-e', ''] }, assertions: [{ type: 'command', command: [process.execPath, '-e', 'setTimeout(() => {}, 1200)'] }] }],
  };
  const report = await runExperiment({ config, root });
  for (const variant of report.variants) {
    const [trial] = variant.trials;
    assert.ok(trial.assertions[1].durationMs >= 1000, 'the assertion itself took over a second');
    assert.ok(trial.durationMs < 800, `trial duration ${trial.durationMs}ms includes the assertion`);
  }
});

test('a missing assertion executable invalidates the experiment and says it happened after the agent ran', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-missing-check-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'seed.txt'), 'seed\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'missing-check', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, '-e', ''] }, assertions: [{ type: 'command', command: ['contexttest-definitely-missing-check'] }] }],
  };
  await assert.rejects(() => runExperiment({ config, root }), /2 trial\(s\) could not be scored: ContextTest failed while measuring or checking the agent's work[\s\S]*First failure after the agent ran: Assertion command contexttest-definitely-missing-check could not start/);
  const listed = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  assert.equal(listed.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('an agent that changes shared repository state is reported, in its trial and as a warning', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'contexttest-shared-state-')));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import path from 'node:path';
    if (existsSync('AGENTS.md')) {
      execFileSync('git', ['config', 'core.hooksPath', '/tmp/agent-hooks']);
      execFileSync('git', ['branch', 'agent-branch']);
      writeFileSync(path.join(process.env.MAIN_REPOSITORY, 'ESCAPED.txt'), 'outside\\n');
    }
  `);
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'shared-state', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 },
    environment: { set: { MAIN_REPOSITORY: root } },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, 'agent.mjs'] } }],
  };
  const report = await runExperiment({ config, root });
  assert.equal(report.variants[0].trials[0].sharedStateChanges, undefined, 'the arm that changed nothing records nothing');
  assert.deepEqual(report.variants[1].trials[0].sharedStateChanges, ['ref refs/heads/agent-branch added', 'config core.hookspath added', 'main checkout file ESCAPED.txt added']);
  const warning = report.warnings.find((item) => item.code === 'shared-state');
  assert.match(warning.message, /1 trial\(s\) changed state outside their worktree[\s\S]*task-with-1: ref refs\/heads\/agent-branch added, config core\.hookspath added/);
  assert.equal(warning.message.includes('/tmp/agent-hooks'), false, 'config values never enter the report');
  assert.match(await readFile(report.artifacts.html, 'utf8'), /Changed outside the worktree/);
  assertMatchesReportSchema(report);
});

// Git exports GIT_DIR and GIT_INDEX_FILE to hooks. A run started there must
// still work on its own worktrees and leave the user's branch and index alone.
test('inherited GIT_DIR and GIT_INDEX_FILE never redirect trials to the user repository', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'contexttest-git-dir-')));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('value.txt', 'changed\\n');\nconsole.log(`GIT_DIR=${process.env.GIT_DIR ?? 'unset'}`);\n");
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  const config = {
    version: 1, project: 'git-dir', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 }, environment: { inherit: true },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'stdoutContains', value: 'GIT_DIR=unset' }, { type: 'maxChangedFiles', value: 1 }] }],
  };
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  let report;
  try {
    process.env.GIT_DIR = path.join(root, '.git');
    process.env.GIT_INDEX_FILE = path.join(root, '.git', 'index');
    report = await runExperiment({ config, root });
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  assert.equal((await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim(), head, 'the user branch did not move');
  await exec('git', ['diff', '--cached', '--quiet'], { cwd: root });
  assert.equal((await exec('git', ['status', '--porcelain', '--', 'value.txt', 'AGENTS.md'], { cwd: root })).stdout, '', 'the user checkout and index are untouched');
  for (const variant of report.variants) {
    assert.equal(variant.trials[0].passed, true, JSON.stringify(variant.trials[0].assertions));
    assert.deepEqual(variant.trials[0].files, ['value.txt']);
  }
});

// actions/checkout without `persist-credentials: false` stores the job token
// in an included config file that applies to every worktree of the repository.
async function repositoryWithCheckoutCredentials() {
  // A space in the repository path, as in ~/Library/Application Support,
  // must not hide the includeIf entry that carries the credential.
  const root = path.join(await realpath(await mkdtemp(path.join(os.tmpdir(), 'contexttest-checkout-credentials-'))), 'my project');
  await mkdir(root);
  const credentials = path.join(await mkdtemp(path.join(os.tmpdir(), 'contexttest-runner-temp-')), 'git-credentials.config');
  const token = Buffer.from('x-access-token:ghs_FAKEFAKEFAKEFAKEFAKEFAKE0123').toString('base64');
  await writeFile(credentials, `[http "https://github.com/"]\n\textraheader = AUTHORIZATION: basic ${token}\n`);
  await git(root, 'init');
  await git(root, 'config', '--local', `includeIf.gitdir:${root}/.git/worktrees/*.path`, credentials);
  await writeFile(path.join(root, 'agent.mjs'), "import { execFileSync } from 'node:child_process';\nconsole.log(execFileSync('git', ['config', '--get-all', 'http.https://github.com/.extraheader']).toString());\n");
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'credentials', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 }, environment: { inherit: true },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, 'agent.mjs'] } }],
  };
  return { root, config, token };
}

test('checkout credentials never reach a report, and a local run warns about them', async () => {
  const { root, config, token } = await repositoryWithCheckoutCredentials();
  const saved = process.env.GITHUB_ACTIONS;
  delete process.env.GITHUB_ACTIONS;
  try {
    const report = await runExperiment({ config, root });
    const json = await readFile(report.artifacts.json, 'utf8');
    assert.match(report.variants[1].trials[0].stdout, /AUTHORIZATION: basic \[REDACTED\]/, 'the agent could read the header, as the warning says');
    assert.equal(json.includes(token), false, 'the token is not in report.json');
    assert.equal((await readFile(report.artifacts.html, 'utf8')).includes(token), false, 'the token is not in report.html');
    assert.match(report.warnings.find((warning) => warning.code === 'credentials').message, /a file included by includeif\.gitdir:.*worktrees.* sets an HTTP extraheader/);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = saved;
  }
});

test('in GitHub Actions, persisted checkout credentials stop the run before any agent starts', async () => {
  const { root, config } = await repositoryWithCheckoutCredentials();
  const saved = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try {
    await assert.rejects(() => runExperiment({ config, root }), /holds an HTTP authorization header[\s\S]*persist-credentials: false/);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_ACTIONS; else process.env.GITHUB_ACTIONS = saved;
  }
  const listed = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: root });
  assert.equal(listed.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
});

test('output assertions read the agent output before redaction, and only real secrets are redacted', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-redaction-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'agent.mjs'), 'console.log(`probe mode=${process.env.PROBE_MODE} token=${process.env.API_TOKEN}`);\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const token = 'tok-0123456789-secret';
  const config = {
    version: 1, project: 'redaction', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 },
    environment: { set: { PROBE_MODE: 'unicode', API_TOKEN: token } },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'stdoutContains', value: 'mode=unicode' }, { type: 'stdoutContains', value: `token=${token}` }] }],
  };
  const report = await runExperiment({ config, root });
  for (const variant of report.variants) {
    const [trial] = variant.trials;
    assert.equal(trial.passed, true, JSON.stringify(trial.assertions));
    assert.equal(trial.stdout, 'probe mode=unicode token=[REDACTED]\n');
  }
  assert.equal((await readFile(report.artifacts.json, 'utf8')).includes(token), false);
});

test('a trial records the signal that killed its agent', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-signal-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'seed.txt'), 'seed\n');
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  const config = {
    version: 1, project: 'signal', agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 },
    variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
    tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, '-e', "process.kill(process.pid, 'SIGKILL')"] } }],
  };
  const report = await runExperiment({ config, root });
  for (const variant of report.variants) {
    assert.equal(variant.trials[0].signal, 'SIGKILL');
    assert.equal(variant.trials[0].assertions[0].message, 'Agent was killed by SIGKILL.');
  }
  assert.deepEqual([report.comparison.winner, report.comparison.basis], ['tie', null]);
  assertMatchesReportSchema(report);
});

test('an agent that deletes its worktree or its .git file fails its trial instead of being measured against the main repository', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'contexttest-destroyed-worktree-'));
  await git(root, 'init');
  await writeFile(path.join(root, 'value.txt'), 'original\n');
  await writeFile(path.join(root, 'agent.mjs'), "import { rmSync } from 'node:fs';\nrmSync(process.env.TARGET === 'all' ? process.cwd() : '.git', { recursive: true, force: true });\n");
  await git(root, 'add', '.');
  await git(root, 'commit', '-m', 'fixture');
  for (const [target, reason] of [['dotgit', /removed or replaced its worktree's Git metadata/], ['all', /deleted its worktree/]]) {
    const config = {
      version: 1, project: `destroy-${target}`, agent: { provider: 'mock', timeoutMinutes: 1 }, trials: { attempts: 1 },
      environment: { set: { TARGET: target } },
      variants: [{ name: 'without', disabled: true }, { name: 'with', content: 'Rules\n' }],
      tasks: [{ name: 'task', prompt: 'do it', mock: { command: [process.execPath, path.join(root, 'agent.mjs')] }, assertions: [{ type: 'maxChangedFiles', value: 5 }] }],
    };
    const report = await runExperiment({ config, root });
    for (const variant of report.variants) {
      const [trial] = variant.trials;
      assert.equal(trial.passed, false, target);
      assert.deepEqual(trial.files, [], `${target}: no files of the main repository are attributed to the agent`);
      assert.match(trial.assertions[1].message, reason);
    }
    const listed = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: root });
    assert.equal(listed.stdout.split('\n').filter((line) => line.startsWith('worktree ')).length, 1, `${target}: no worktree left registered`);
  }
});
