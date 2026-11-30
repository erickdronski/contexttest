#!/usr/bin/env node
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { configWarnings, createStarterConfig, loadConfig, suggestKey, variantAgents } from './lib/config.mjs';
import { runExperiment } from './lib/engine.mjs';
import { withInterrupts } from './lib/interrupt.mjs';
import { assertRenderableReport, summaryMismatches } from './lib/report-check.mjs';
import { agentEnvironment, deliveryFor, deliveryWarning, ISOLATION_ENV, ISOLATION_FLAGS } from './lib/adapters.mjs';
import { assertGitRepository, currentCommit, hasCommits, pathExistsAtRef, persistedGitCredentials } from './lib/git.mjs';
import { planAblation, runAblation } from './lib/ablation.mjs';
import { aggregateReports, loadReports, writeAggregate } from './lib/aggregate.mjs';
import { progressReporter, renderAblationPlan, renderAblationTerminal, renderAggregateTerminal, renderReport, renderTerminalReport, reportKind } from './lib/reporter.mjs';
import { describeFileError, exists, findExecutable, isPathInside, parseArgs, parseInteger, readJson, runProcess, stableStringify, VERSION, withoutRepositoryGitVariables, writeJson } from './lib/utils.mjs';

// Every command, its flags, and the help text built from them. Parsing is
// strict: an unknown or misspelled flag stops the command instead of being
// ignored, because an ignored `--atempts 5` silently runs the default.
const COMMANDS = {
  init: {
    usage: 'contexttest init [--force]',
    summary: 'Write a starter contexttest.json and AGENTS.candidate.md into the current directory and add .contexttest/ to .gitignore. --force replaces an existing contexttest.json.',
    booleans: ['force'],
  },
  run: {
    usage: 'contexttest run [--config path] [--task name] [--attempts n] [--seed n]\n                  [--keep-worktrees] [--report-dir path] [--json]\n  contexttest run --resume run-id [--config path] [--report-dir path] [--json]',
    summary: 'Run every task with both variants in paired, isolated worktrees and write report.json and report.html. --resume continues an interrupted run: it keeps the trials that finished and runs the rest.',
    values: ['config', 'task', 'attempts', 'seed', 'reportDir', 'resume'],
    booleans: ['keepWorktrees', 'json'],
  },
  ablate: {
    usage: 'contexttest ablate [--config path] [--variant name] [--level 2]\n                     [--sections "A,B"] [--task name] [--attempts n] [--seed n]\n                     [--dry-run] [--keep-worktrees] [--report-dir path] [--json]\n  contexttest ablate --resume run-id [--config path] [--report-dir path] [--json]',
    summary: "Measure each section of a variant's instruction file: the full file against the file without that section. --dry-run prints the outline and run budget without running anything. --resume continues an interrupted ablation.",
    values: ['config', 'variant', 'level', 'sections', 'task', 'attempts', 'seed', 'reportDir', 'resume'],
    booleans: ['dryRun', 'keepWorktrees', 'json'],
  },
  aggregate: {
    usage: 'contexttest aggregate <report.json> <report.json>... [--out dir] [--json]',
    summary: 'Pool two or more experiment reports of the same experiment into one paired analysis.',
    values: ['out'],
    booleans: ['json'],
    positionals: Infinity,
  },
  doctor: {
    usage: 'contexttest doctor [--config path]',
    summary: 'Check the configuration, Git state, task refs, instruction files, and the executables an experiment needs, without running an agent.',
    values: ['config'],
  },
  report: {
    usage: 'contexttest report <report.json> [--output report.html]',
    summary: 'Render the HTML for any report kind from its report.json.',
    values: ['output'],
    positionals: 1,
  },
};

const EXIT_CODES = `Exit codes
  0    success: the candidate leads or there is no clear winner; ablate, doctor,
       aggregate, and report completed
  1    configuration, input, or infrastructure failure
  2    the baseline leads on task success or assertion adherence (run, aggregate)
  130  interrupted (143 for SIGTERM); finished trials are kept in trials.jsonl
       and --resume <run-id> runs the rest`;

const HELP = `
ContextTest — A/B testing for coding-agent instructions

Usage
${Object.values(COMMANDS).map((command) => `  ${command.usage}`).join('\n')}
  contexttest <command> --help
  contexttest --version

Examples
  contexttest init
  contexttest run --attempts 5
  contexttest run --task focused-change --json
  contexttest ablate --dry-run
  contexttest ablate --sections "Testing,Style" --attempts 5
  contexttest aggregate runs/*/report.json --out pooled

${EXIT_CODES}

Documentation: https://github.com/erickdronski/contexttest#readme
`;

const kebab = (name) => name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);

function commandHelp(name) {
  const command = COMMANDS[name];
  return `${command.usage}\n\n${command.summary}\n\n${EXIT_CODES}\n\nDocumentation: https://github.com/erickdronski/contexttest#readme`;
}

function parseCommandLine(argv) {
  const aliases = { '-h': '--help', '-V': '--version', '-v': '--version' };
  const first = argv.findIndex((item) => !item.startsWith('-'));
  const name = first === -1 ? undefined : argv[first];
  const command = COMMANDS[name];
  if (name !== undefined && !command && name !== 'help' && name !== 'version') {
    const suggestion = suggestKey(name, Object.keys(COMMANDS));
    throw new Error(`Unknown command: ${name}${suggestion ? ` (did you mean ${suggestion}?)` : ''}\n\n${HELP.trim()}`);
  }
  const values = command?.values ?? [];
  const booleans = ['help', 'version', ...(command?.booleans ?? [])];
  const known = [...values, ...booleans].map(kebab);
  const { positional, flags } = parseArgs(argv, { values, booleans, aliases, suggest: (flag) => suggestKey(flag, known) });
  if (command && !flags.help) {
    const extra = positional.slice(1);
    const allowed = command.positionals ?? 0;
    if (extra.length > allowed) throw new Error(`Unexpected argument ${JSON.stringify(extra[allowed])} for contexttest ${name}.\n\n${commandHelp(name)}`);
  }
  return { positional, flags };
}

function log(message = '') { process.stdout.write(`${message}\n`); }

// A flag given without a value parses as `true`; never let that become 1.
function valueFlag(flags, name) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`--${name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`)} requires a value.`);
  return value;
}

function integerFlag(flags, name) {
  const value = valueFlag(flags, name);
  if (value === undefined) return undefined;
  return parseInteger(value, `--${name}`);
}

function warn(message) { process.stderr.write(`ContextTest: warning: ${message}\n`); }

// A resumed run takes its options from the run itself; a flag that would
// change them is refused rather than silently ignored.
function refuseWithResume(flags, names) {
  if (valueFlag(flags, 'resume') === undefined) return;
  const given = names.filter((name) => flags[name] !== undefined).map(kebab);
  if (given.length) throw new Error(`--resume continues the run with the options it started with; drop ${given.map((name) => `--${name}`).join(', ')}.`);
}

// Command-line overrides replace config values; the engine validates bounds.
async function loadWithOverrides(flags) {
  const loaded = await loadConfig(process.cwd(), valueFlag(flags, 'config'));
  for (const message of configWarnings(loaded.config)) warn(message);
  // Trials start from a commit, so uncommitted work is silently left out.
  const repository = await assertGitRepository(loaded.root).catch(() => null);
  if (repository) {
    const status = await runProcess('git', ['status', '--porcelain'], { cwd: repository, env: withoutRepositoryGitVariables(), timeoutMs: 10_000 });
    const changed = status.stdout.split('\n').filter((line) => line && !line.slice(3).startsWith('.contexttest/'));
    if (changed.length) warn(`${changed.length} uncommitted change(s) in the working tree are not part of the experiment; every trial starts from a commit. Commit them first if the agent should see them.`);
  }
  const attempts = integerFlag(flags, 'attempts');
  const seed = integerFlag(flags, 'seed');
  if (attempts !== undefined) loaded.config.trials = { ...loaded.config.trials, attempts };
  if (seed !== undefined) loaded.config.trials = { ...loaded.config.trials, seed };
  return loaded;
}
function fail(error) { process.stderr.write(`ContextTest: ${error.message}\n`); process.exitCode = error.exitCode ?? 1; }

async function init(flags) {
  const target = path.resolve('contexttest.json');
  const candidate = path.resolve('AGENTS.candidate.md');
  if (await exists(target) && !flags.force) throw new Error('contexttest.json already exists. Pass --force to replace it.');
  await writeJson(target, createStarterConfig());
  if (!await exists(candidate)) await writeFile(candidate, '# Coding agent instructions\n\n- Keep changes focused.\n- Run the relevant tests before finishing.\n- Explain verification in the final response.\n', 'utf8');
  const ignore = path.resolve('.gitignore');
  const marker = '.contexttest/';
  if (!await exists(ignore)) await writeFile(ignore, `${marker}\n`, 'utf8');
  else if (!(await readFile(ignore, 'utf8')).split(/\r?\n/).includes(marker)) await appendFile(ignore, `\n${marker}\n`, 'utf8');
  log('Created contexttest.json, AGENTS.candidate.md, and .contexttest/ ignore rule.');
  // Name the Git state an experiment needs now, rather than in three
  // separate failures later.
  const repository = await assertGitRepository(process.cwd()).catch(() => null);
  if (!repository) log('This directory is not a Git repository yet. Run `git init`, commit your project, and then continue.');
  else if (!await hasCommits(repository)) log('This repository has no commits yet. Commit your project before running an experiment: trials start from a commit.');
  log('Next: replace the example task and assertions in contexttest.json, then run `doctor`, and `run --attempts 1` to check the setup before paying for more attempts. Run them the same way you ran `init` (for example `npx github:erickdronski/contexttest doctor`).');
}

async function run(flags) {
  refuseWithResume(flags, ['task', 'attempts', 'seed']);
  const loaded = await loadWithOverrides(flags);
  const report = await withInterrupts((signal) => runExperiment({
    ...loaded,
    taskFilter: valueFlag(flags, 'task'),
    keepWorktrees: flags.keepWorktrees === true,
    reportDir: valueFlag(flags, 'reportDir'),
    resume: valueFlag(flags, 'resume'),
    onEvent: progress(flags),
    signal,
  }));
  if (flags.json) log(JSON.stringify(report));
  else log(renderTerminalReport(report));
  if (report.comparison.winner === 'baseline') process.exitCode = 2;
}

function progress(flags) {
  const report = progressReporter(log);
  return (event) => { if (!flags.json) report(event); };
}

async function ablate(flags) {
  refuseWithResume(flags, ['variant', 'level', 'sections', 'task', 'attempts', 'seed', 'dryRun']);
  const loaded = await loadWithOverrides(flags);
  const options = {
    ...loaded,
    variantName: valueFlag(flags, 'variant'),
    level: integerFlag(flags, 'level') ?? 2,
    sections: valueFlag(flags, 'sections'),
    taskFilter: valueFlag(flags, 'task'),
  };
  const resume = valueFlag(flags, 'resume');
  if (resume !== undefined) {
    const report = await withInterrupts((signal) => runAblation({ ...options, resume, keepWorktrees: flags.keepWorktrees === true, reportDir: valueFlag(flags, 'reportDir'), onEvent: progress(flags), signal }));
    log(flags.json ? JSON.stringify(report) : renderAblationTerminal(report));
    return;
  }
  const plan = await planAblation(options);
  if (flags.dryRun) {
    if (flags.json) log(JSON.stringify({ variant: plan.variant.name, source: plan.variant.source ?? null, level: plan.level, sections: plan.split.sections.map((section) => ({ ...section, selected: plan.selected.includes(section) })), budget: plan.budget }));
    else log(`\n${renderAblationPlan(plan)}\n\nDry run: no worktrees were created and no agent ran.`);
    return;
  }
  if (!flags.json) log(`\n${renderAblationPlan(plan)}`);
  const report = await withInterrupts((signal) => runAblation({ ...options, keepWorktrees: flags.keepWorktrees === true, reportDir: valueFlag(flags, 'reportDir'), onEvent: progress(flags), signal }));
  log(flags.json ? JSON.stringify(report) : renderAblationTerminal(report));
}

async function aggregate(positional, flags) {
  const inputs = await loadReports(positional.slice(1));
  const report = aggregateReports(inputs);
  await writeAggregate({ report, inputs, out: valueFlag(flags, 'out') });
  log(flags.json ? JSON.stringify(report) : renderAggregateTerminal(report));
  if (report.comparison.winner === 'baseline') process.exitCode = 2;
}

async function doctor(flags) {
  const checks = [];
  // Only known tools are probed with --version, and agents only with the
  // environment a trial would give them. A custom agent command is never
  // run: an arbitrary executable may not treat --version as harmless.
  const checkExecutable = async (name, { probe = false, env = process.env, cwd } = {}) => {
    const executable = await findExecutable(name, process.env, cwd);
    if (!executable) { checks.push({ name, pass: false, detail: 'not found on PATH' }); return; }
    if (!probe) { checks.push({ name, pass: true, detail: executable }); return; }
    const result = await runProcess(executable, ['--version'], { timeoutMs: 10_000, env });
    const works = result.code === 0 && !result.timedOut;
    checks.push({ name, pass: works, detail: works ? (result.stdout || result.stderr).trim().split('\n')[0] || executable : `${executable} --version ${result.timedOut ? 'timed out' : `exited with code ${result.code}`}` });
  };
  await checkExecutable('git', { probe: true });
  let loaded;
  try { loaded = await loadConfig(process.cwd(), valueFlag(flags, 'config')); checks.push({ name: 'configuration', pass: true, detail: loaded.configPath }); }
  catch (error) { checks.push({ name: 'configuration', pass: false, detail: error.message }); }
  for (const message of loaded ? configWarnings(loaded.config) : []) checks.push({ name: 'configuration', pass: true, warn: true, detail: message });
  // One entry per distinct agent: variants may override the top-level agent.
  const agents = loaded ? [...new Map(variantAgents(loaded.config).map((agent) => [stableStringify(agent), agent])).values()] : [];
  if (loaded) {
    let repository;
    try { repository = await assertGitRepository(loaded.root); checks.push({ name: 'repository', pass: true, detail: repository }); }
    catch (error) { checks.push({ name: 'repository', pass: false, detail: error.message }); }
    if (repository) {
      const status = await runProcess('git', ['status', '--porcelain'], { cwd: repository, env: withoutRepositoryGitVariables(), timeoutMs: 10_000 });
      checks.push({ name: 'committed base', pass: true, warn: Boolean(status.stdout.trim()), detail: status.stdout.trim() ? 'working-tree changes are excluded from experiments' : 'working tree is clean' });
      const credentials = await persistedGitCredentials(repository);
      if (credentials.length) checks.push({ name: 'git credentials', pass: process.env.GITHUB_ACTIONS !== 'true', warn: true, detail: `every trial agent could read an HTTP authorization header: ${credentials.join('; ')}${process.env.GITHUB_ACTIONS === 'true' ? '; set persist-credentials: false on actions/checkout' : ''}` });
      for (const task of loaded.config.tasks) {
        try {
          const commit = await currentCommit(repository, task.ref ?? loaded.config.baseRef ?? 'HEAD');
          checks.push({ name: `ref:${task.name}`, pass: true, detail: commit.slice(0, 12) });
        } catch (error) { checks.push({ name: `ref:${task.name}`, pass: false, detail: error.message }); }
      }
    }
    for (const provider of [...new Set(agents.map((agent) => agent.provider))]) {
      const delivery = deliveryFor(provider, loaded.config.instructionFile ?? 'AGENTS.md');
      if (delivery.method === 'native') checks.push({ name: 'delivery', pass: true, detail: `${delivery.file} is loaded natively by ${provider}` });
      if (delivery.method === 'unverified') checks.push({ name: 'delivery', pass: true, warn: true, detail: deliveryWarning(provider, delivery) });
      if (delivery.method === 'bridged') {
        checks.push({ name: 'delivery', pass: true, warn: true, detail: `Claude Code does not read ${delivery.file}; every arm gets ${delivery.bridgedVia} so the treatment reaches it, and an arm without instructions gets an empty ${delivery.file} so the import never dangles` });
        const refs = [...new Set(loaded.config.tasks.map((task) => task.ref ?? loaded.config.baseRef ?? 'HEAD'))];
        if (repository) for (const ref of refs) {
          if (await pathExistsAtRef(repository, ref, delivery.bridge)) checks.push({ name: 'delivery', pass: true, warn: true, detail: `${ref} already has ${delivery.bridge}: its rules reach every arm, including the one without instructions, and ContextTest adds the import to it` });
        }
      }
    }
    for (const { provider, isolate } of agents) {
      const variables = Object.entries(ISOLATION_ENV[provider] ?? {}).map(([name, value]) => `${name}=${value}`);
      if (ISOLATION_FLAGS[provider] && isolate) checks.push({ name: 'isolation', pass: true, detail: `${provider} trials run with ${[...ISOLATION_FLAGS[provider], ...variables].join(' ')}` });
      if (ISOLATION_FLAGS[provider] && !isolate) checks.push({ name: 'isolation', pass: true, warn: true, detail: provider === 'claude' ? 'your user settings, plugins, hooks, and MCP servers load into every trial, and all trials share one auto-memory directory; set agent.isolate: true' : 'your ~/.codex/config.toml (profiles, MCP servers) applies to every trial; set agent.isolate: true' });
    }
    for (const variant of loaded.config.variants.filter((item) => item.source)) {
      const source = path.resolve(loaded.root, variant.source);
      const pass = isPathInside(loaded.root, source) && await exists(source);
      checks.push({ name: `variant:${variant.name}`, pass, detail: pass ? variant.source : `${variant.source} not found` });
    }
    for (const command of loaded.config.setup?.commands ?? []) {
      const executable = await findExecutable(command[0], process.env, repository ?? loaded.root);
      checks.push({ name: `setup:${command[0]}`, pass: Boolean(executable), detail: executable ?? 'not found on PATH' });
    }
    // Assertion commands run in the trial worktree; one that cannot start
    // would invalidate every trial after the agent has already been paid for.
    const assertionCommands = new Set(loaded.config.tasks.flatMap((task) => (task.assertions ?? []).filter((assertion) => assertion.type === 'command').map((assertion) => assertion.command[0])));
    for (const command of assertionCommands) {
      const executable = await findExecutable(command, process.env, repository ?? loaded.root);
      checks.push({ name: `assertion:${command}`, pass: Boolean(executable), detail: executable ?? 'not found on PATH' });
    }
  }
  const probed = new Set();
  for (const agent of agents.filter((item) => item.provider !== 'mock')) {
    const executable = agent.provider === 'command' ? agent.command[0] : agent.executable ?? agent.provider;
    if (probed.has(executable)) continue;
    probed.add(executable);
    if (agent.provider === 'command') await checkExecutable(executable, { cwd: loaded.root });
    else await checkExecutable(executable, { probe: true, env: agentEnvironment(agent, loaded.config.environment) });
  }
  if (agents.some((agent) => agent.provider === 'mock')) for (const task of loaded.config.tasks) {
    const executable = await findExecutable(task.mock.command[0]);
    checks.push({ name: `mock:${task.name}`, pass: Boolean(executable), detail: executable ?? `${task.mock.command[0]} not found on PATH` });
  }
  log('\nCONTEXTTEST / DOCTOR\n');
  const width = Math.max(16, ...checks.map((check) => check.name.length));
  for (const check of checks) log(`${!check.pass ? '×' : check.warn ? '!' : '✓'} ${check.name.padEnd(width)}  ${check.detail}`);
  if (checks.some((check) => !check.pass)) process.exitCode = 1;
}

async function reportCommand(positional, flags) {
  const input = positional[1];
  if (!input) throw new Error('report requires a report.json path.');
  const data = await readJson(path.resolve(input), 'report.json');
  const kind = reportKind(data);
  assertRenderableReport(data, kind);
  const mismatches = summaryMismatches(data, kind);
  if (mismatches.length) warn(`the stored numbers disagree with the trials in this report, which may have been edited; the HTML shows the stored numbers:\n  - ${mismatches.join('\n  - ')}`);
  const output = path.resolve(valueFlag(flags, 'output') ?? path.join(path.dirname(input), 'report.html'));
  try { await writeFile(output, renderReport(data), 'utf8'); } catch (error) { throw describeFileError(error, output, 'HTML file to write'); }
  log(`Wrote ${output} (${kind} report)`);
}

async function main() {
  const { positional, flags } = parseCommandLine(process.argv.slice(2));
  const command = positional[0];
  if (flags.version || command === 'version') return log(VERSION);
  if (command === 'help' && COMMANDS[positional[1]]) return log(commandHelp(positional[1]));
  if (flags.help && COMMANDS[command]) return log(commandHelp(command));
  if (flags.help || !command || command === 'help') return log(HELP.trim());
  if (command === 'init') return init(flags);
  if (command === 'run') return run(flags);
  if (command === 'ablate') return ablate(flags);
  if (command === 'aggregate') return aggregate(positional, flags);
  if (command === 'doctor') return doctor(flags);
  if (command === 'report') return reportCommand(positional, flags);
  throw new Error(`Unknown command: ${command}\n\n${HELP.trim()}`);
}

main().catch(fail);
