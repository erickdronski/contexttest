import { appendFile, lstat, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { damagedWorktreeEvaluation, evaluateAssertions } from './assertions.mjs';
import { agentStartFailure, agentVersion, CLAUDE_BRIDGE_IMPORT, deliveryFor, deliveryWarning, describeInvocation, runAgent } from './adapters.mjs';
import { applyDeliveryBridge, applyVariant, assertGitRepository, createWorktree, currentCommit, describeSharedStateChanges, headCommit, persistedGitCredentials, readVariantInstructions, removeWorktree, sharedStateSnapshot, snapshotTrialBaseline, worktreeDamage } from './git.mjs';
import { validateConfig, variantAgents } from './config.mjs';
import { renderHtmlReport } from './reporter.mjs';
import { assessTreatmentDelivery, compareVariants, pairTrials, summarizeTrials } from './stats.mjs';
import { JOURNAL_FILE, keptTrials, loadResumeState, RESUME_FILE, resumeCommand, trialId, verifyResumable, writeJournal, writeResumeState } from './resume.mjs';
import { ensureDir, environmentSecrets, exists, isPathInside, redact, runProcess, safeEnvironment, seededShuffle, slug, stableStringify, timestampId, VERSION, writeJson } from './utils.mjs';

// Raised when the run was interrupted (Ctrl-C, SIGTERM, a cancelled CI job).
// `exitCode` follows the shell convention: 128 plus the signal number.
export class InterruptedError extends Error {
  constructor(message, signal = 'SIGINT') {
    super(message);
    this.name = 'InterruptedError';
    this.exitCode = signal === 'SIGTERM' ? 143 : 130;
  }
}

async function pool(items, concurrency, worker, signal) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length && !signal?.aborted) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

async function runSetupCommands(config, worktree) {
  const commands = config.setup?.commands ?? [];
  if (!commands.length) return;
  const env = safeEnvironment(config.environment);
  const secrets = environmentSecrets(config.environment, { ...process.env, ...env });
  for (const [command, ...args] of commands) {
    const result = await runProcess(command, args, { cwd: worktree, env, timeoutMs: (config.setup?.timeoutMinutes ?? 10) * 60_000, trial: true });
    if (result.code !== 0 || result.timedOut) {
      const outcome = result.timedOut ? 'timed out' : `exited with code ${result.code}`;
      const diagnostics = redact(result.stderr || result.stdout, secrets).slice(-4000);
      throw new Error(`Setup command ${command} ${outcome}.${diagnostics ? `\n${diagnostics}` : ''}`);
    }
  }
}

// What each arm's instruction file contains, without recording the text itself.
export async function describeInstructions({ root, variant }) {
  const content = await readVariantInstructions({ root, variant });
  const mode = variant.disabled ? 'disabled' : typeof variant.content === 'string' ? 'content' : 'source';
  return {
    mode,
    ...(mode === 'source' ? { source: variant.source } : {}),
    bytes: content?.length ?? 0,
    digest: content ? createHash('sha256').update(content).digest('hex') : null,
  };
}

// Worktrees share refs, configuration, hooks, and the stash with the main
// repository, and an agent can write outside its worktree. Changes found
// during a trial are reported; ContextTest does not undo them.
export function sharedStateWarnings(trials, concurrency = 1) {
  const changed = trials.filter((trial) => trial?.sharedStateChanges?.length);
  if (!changed.length) return [];
  const listed = changed.slice(0, 5).map((trial) => `${trial.id}: ${trial.sharedStateChanges.slice(0, 6).join(', ')}${trial.sharedStateChanges.length > 6 ? ', …' : ''}`).join('; ');
  const more = changed.length > 5 ? `; and ${changed.length - 5} more trial(s)` : '';
  const overlap = concurrency > 1 ? ' Trials ran concurrently, so a change is attributed to every trial that was running at the time.' : '';
  return [{ code: 'shared-state', message: `${changed.length} trial(s) changed state outside their worktree that the main repository and later trials share: ${listed}${more}.${overlap} ContextTest does not undo these changes; check the repository (git config --local --list, git for-each-ref, the hooks directory, the main checkout) before you commit or trust the results.` }];
}

export function deliveryWarnings(comparison) {
  if (comparison.treatmentDelivery !== 'doubtful') return [];
  return [{ code: 'treatment-delivery', message: `Treatment delivery is doubtful. ${comparison.deliveryCheck.reason} The evidence label is downgraded to "doubtful"; check the agent's instruction file before trusting any difference.` }];
}

// Every number in a report comes from here, so a stored report can be
// re-analyzed from its trials with exactly the rules that produced it.
export function analyzeExperiment({ variants, tasks, taskRefs = {}, provider }) {
  const summarized = variants.map((variant) => ({ ...variant, summary: summarizeTrials(variant.trials) }));
  const [left, right] = summarized;
  const checkDelivery = (trials) => {
    const side = (variant) => ({ name: variant.name, trials: trials.filter((trial) => trial.variant === variant.name), bytes: variant.instructions?.bytes, agent: variant.agent?.digest ?? 'shared', provider: variant.agent?.provider ?? provider });
    return assessTreatmentDelivery({ left: side(left), right: side(right) });
  };
  const compare = (trials) => {
    const summaries = summarized.map((variant) => summarizeTrials(trials.filter((trial) => trial.variant === variant.name)));
    return { summaries, comparison: compareVariants(summaries[0], summaries[1], pairTrials(trials, left.name, right.name), checkDelivery(trials)) };
  };
  const allTrials = summarized.flatMap((variant) => variant.trials);
  const taskResults = tasks.map((name) => {
    const { summaries, comparison } = compare(allTrials.filter((trial) => trial.task === name));
    return { name, ref: taskRefs[name], variants: summarized.map((variant, index) => ({ name: variant.name, summary: summaries[index] })), comparison };
  });
  return { variants: summarized, comparison: compare(allTrials).comparison, taskResults };
}

export async function ensureSafeStateDirectory(target, repository) {
  try {
    const details = await lstat(target);
    if (details.isSymbolicLink()) throw new Error(`Refusing symlinked ContextTest state directory: ${target}`);
    if (!details.isDirectory()) throw new Error(`ContextTest state path is not a directory: ${target}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await ensureDir(target);
  }
  const [realRepository, realTarget] = await Promise.all([realpath(repository), realpath(target)]);
  if (!isPathInside(realRepository, realTarget)) throw new Error(`ContextTest state directory escapes the repository: ${target}`);
}

// What a report says about an arm's agent. The digest covers every setting,
// so two arms are "the same agent" only if nothing about them differs.
export function describeAgent(agent) {
  return { provider: agent.provider, model: agent.model ?? null, isolate: agent.isolate === true, digest: createHash('sha256').update(stableStringify(agent)).digest('hex').slice(0, 16) };
}

const agentLabel = (agent) => agent ? [agent.provider, agent.model].filter(Boolean).join(' · ') : 'unrecorded agent';

// Say plainly what differs between the two arms, so a verdict is never read
// as being about instructions when the agent changed too.
export function describeTreatment(left, right, agents = []) {
  const instructionsDiffer = left.instructions?.digest !== right.instructions?.digest;
  const [leftAgent, rightAgent] = agents;
  const settings = leftAgent && rightAgent
    ? [...new Set([...Object.keys(leftAgent), ...Object.keys(rightAgent)])].filter((key) => stableStringify(leftAgent[key]) !== stableStringify(rightAgent[key])).sort()
    : [];
  const agentDiffers = left.agent?.digest !== right.agent?.digest;
  const differs = [...(instructionsDiffer ? ['instructions'] : []), ...(agentDiffers ? ['agent'] : [])];
  const identity = left.agent?.provider !== right.agent?.provider || left.agent?.model !== right.agent?.model;
  const agentChange = identity ? `${agentLabel(left.agent)} vs ${agentLabel(right.agent)}` : `settings: ${settings.filter((key) => !['provider', 'model'].includes(key)).join(', ') || 'unrecorded'}`;
  let summary;
  if (instructionsDiffer && agentDiffers) summary = `Instructions and agent both differ (${agentChange}); the result cannot be attributed to either one alone.`;
  else if (agentDiffers) summary = `Only the agent differs (${agentChange}); both arms receive the same instructions.`;
  else if (instructionsDiffer) summary = `Only the instructions differ; both arms use ${agentLabel(left.agent)}.`;
  else summary = 'The arms are identical (an A/A comparison); any difference is run-to-run noise.';
  return { differs, agentSettings: settings, summary };
}

// Resolve refs, task selection, and the run's directories once, before any
// worktree exists, so a bad configuration fails fast and leaves nothing behind.
// Every trial starts from the commit its task resolved to here, so a branch
// that moves during a long run (or before a resume) does not change the
// experiment halfway through. `resume` continues an interrupted run: its ID,
// report directory, and the commits its tasks started from.
export async function prepareRun({ config, root, taskFilter, reportDir, resume }) {
  const repository = await assertGitRepository(root);
  const runId = resume?.runId ?? `${timestampId()}-${slug(config.project)}-${randomBytes(2).toString('hex')}`;
  const stateRoot = path.join(repository, '.contexttest');
  const worktreeBase = path.join(stateRoot, 'worktrees');
  const reportBase = path.join(stateRoot, 'reports');
  const worktreeRoot = path.join(worktreeBase, runId);
  // An empty string means "not set", as it does for an omitted Action input.
  const artifactRoot = resume?.artifactRoot ?? path.resolve(reportDir || path.join(reportBase, runId));
  if (isPathInside(worktreeRoot, artifactRoot)) throw new Error('reportDir cannot be inside the temporary worktree directory.');
  if (!resume && await exists(path.join(artifactRoot, RESUME_FILE))) {
    throw new Error(`${artifactRoot} holds an interrupted run that has not been resumed (${RESUME_FILE}). Resume it with --resume, or choose another --report-dir.`);
  }
  const tasks = taskFilter ? config.tasks.filter((task) => task.name === taskFilter) : config.tasks;
  if (!tasks.length) throw new Error(`No task named ${taskFilter}.`);
  const taskRefs = {};
  for (const task of tasks) {
    const recorded = resume?.taskRefs?.[task.name];
    if (resume && !recorded) throw new Error(`Run ${runId} has no recorded commit for task ${task.name}; the run cannot be resumed.`);
    taskRefs[task.name] = recorded ? await currentCommit(repository, recorded).catch(() => { throw new Error(`Run ${runId} started task ${task.name} from commit ${recorded}, which this repository no longer has; the run cannot be resumed.`); }) : await currentCommit(repository, task.ref ?? config.baseRef ?? 'HEAD');
  }
  const resolvedCommits = [...new Set(Object.values(taskRefs))];
  // Every trial worktree inherits the repository's Git configuration, so a
  // stored authorization header is readable by every agent. In GitHub Actions
  // that is the job's token, and the run stops before any agent starts.
  const credentials = await persistedGitCredentials(repository);
  if (credentials.length && process.env.GITHUB_ACTIONS === 'true') {
    throw new Error(`This repository's Git configuration holds an HTTP authorization header (${credentials.join('; ')}). Every trial worktree inherits it, so any agent could read the job's token. Set \`persist-credentials: false\` on the actions/checkout step; ContextTest needs no Git credentials.`);
  }
  const credentialWarnings = credentials.length ? [{ code: 'credentials', message: `The repository's Git configuration holds an HTTP authorization header (${credentials.join('; ')}). Every trial worktree inherits it, so agents could read it. Reports redact recognized authorization headers, but remove the header before running untrusted agents.` }] : [];
  // ContextTest's own directories change during a run; they are not agent
  // changes to the main checkout.
  const sharedStateExclusions = [stateRoot, artifactRoot].filter((target) => isPathInside(repository, target)).map((target) => path.relative(repository, target).split(path.sep).join('/')).filter(Boolean);
  return {
    repository, runId, stateRoot, worktreeBase, worktreeRoot, artifactRoot, tasks, taskRefs, sharedStateExclusions, credentialWarnings,
    commit: resolvedCommits.length === 1 ? resolvedCommits[0] : null,
    // Reports are written after every trial has run, so prove now that the
    // report directory takes a file; otherwise a permission problem would be
    // discovered only after paying for every agent run.
    async createDirectories() {
      await ensureSafeStateDirectory(stateRoot, repository);
      await ensureSafeStateDirectory(worktreeBase, repository);
      if (!reportDir) await ensureSafeStateDirectory(reportBase, repository);
      const artifactExisted = await exists(artifactRoot);
      await ensureDir(worktreeRoot);
      try {
        await ensureDir(artifactRoot);
        const probe = path.join(artifactRoot, `.contexttest-write-check-${randomBytes(4).toString('hex')}`);
        await writeFile(probe, '', { flag: 'wx' });
        await rm(probe, { force: true });
      } catch (error) {
        await rmdir(worktreeRoot).catch(() => {});
        if (!artifactExisted) await rmdir(artifactRoot).catch(() => {});
        throw new Error(`Cannot write reports to ${artifactRoot} (${error.code ?? error.message}). No trial was run; choose a writable --report-dir.`);
      }
    },
  };
}

// Jobs are (task, attempt, arm) tuples. Within one task and attempt every arm
// runs back to back, and the arm order reverses on even attempts so no arm
// systematically runs first. With a seed, the (task, attempt) blocks run in a
// reproducible random order, so slow drift over a long run is not lined up
// with the task list; each block still keeps its arms together.
export function scheduleTrials({ tasks, arms, attempts, seed = null }) {
  const blocks = [];
  for (const task of tasks) for (let attempt = 1; attempt <= attempts; attempt += 1) blocks.push({ task, attempt });
  const jobs = [];
  for (const { task, attempt } of seed === null ? blocks : seededShuffle(blocks, seed)) {
    const ordered = attempt % 2 ? arms : [...arms].reverse();
    for (const arm of ordered) jobs.push({ arm, variant: arm.variant, armIndex: arms.indexOf(arm), task, attempt });
  }
  return jobs;
}

export function trialOrder(config) {
  const seed = Number.isInteger(config.trials?.seed) ? config.trials.seed : null;
  return { order: seed === null ? 'sequential' : 'seeded', seed };
}

export async function runAgentVersions(agents, environment) {
  const seen = new Map();
  for (const agent of agents) {
    const executable = agent.executable ?? (agent.provider === 'command' ? agent.command[0] : agent.provider);
    const key = `${agent.provider}\u0000${executable}`;
    if (!seen.has(key)) seen.set(key, { provider: agent.provider, executable, version: await agentVersion(agent, environment) });
  }
  return [...seen.values()];
}

// A bridged arm without instructions still gets an instruction file—an empty
// one—so its CLAUDE.md import resolves to nothing instead of dangling. Claude
// Code notices a dangling import and can spend a turn looking for the missing
// file, which would make "no instructions" a treatment of its own.
function bridgedVariant(arm) {
  return arm.delivery.method === 'bridged' && arm.variant.disabled ? { name: arm.variant.name, content: '' } : arm.variant;
}

export function deliveryRecord(arm) {
  return {
    file: arm.delivery.file, method: arm.delivery.method, bridgedVia: arm.delivery.bridgedVia,
    ...(bridgedVariant(arm) !== arm.variant ? { emptyTargetForDisabledArm: true } : {}),
  };
}

// Run every job in its own detached worktree. Any trial that fails outside
// the agent's own work (worktree, setup, agent start, or the assertion
// harness) invalidates the whole experiment.
//
// Each scored trial is appended to trials.jsonl in the report directory as it
// finishes, so an interrupted or failed run keeps the work already paid for.
// The journal is removed once the report is written. When `signal` aborts,
// no new trial starts, running trials are discarded rather than scored, their
// worktrees are removed, and an InterruptedError names the journal and the
// command that resumes the run.
//
// `kept` holds trials a resumed run already finished, keyed by trial ID; their
// jobs are not run again. Results come back in schedule order either way.
export async function executeTrials({ config, root, run, jobs, kept = new Map(), keepWorktrees = false, onEvent = () => {}, signal, resume = null }) {
  const instructionFile = config.instructionFile ?? 'AGENTS.md';
  const journal = path.join(run.artifactRoot, JOURNAL_FILE);
  let finished = kept.size;
  const interrupted = () => signal?.aborted === true;
  const checkpoint = () => { if (interrupted()) throw new InterruptedError('Interrupted.', signal.reason); };
  const trialResults = jobs.map((job) => kept.get(trialId(job)));
  const pending = jobs.map((job, index) => ({ job, index })).filter(({ job }) => !kept.has(trialId(job)));
  await pool(pending, config.trials?.concurrency ?? 1, async ({ job, index: jobIndex }) => {
    trialResults[jobIndex] = await runTrial(job, jobIndex);
  }, signal);
  async function runTrial(job, jobIndex) {
    const { arm } = job;
    const id = trialId(job);
    const worktree = path.join(run.worktreeRoot, id);
    onEvent({ type: 'trial:start', ...job, index: jobIndex + 1, total: jobs.length });
    let created = false;
    // How far the trial got, so a failure is reported as happening before
    // the agent ran or after it, while its work was being checked.
    let agentRan = false;
    try {
      // The commit the task resolved to when the run started, so a branch
      // that moves during the run cannot change what later trials start from.
      await createWorktree({ repository: run.repository, destination: worktree, ref: run.taskRefs[job.task.name] });
      created = true;
      await applyVariant({ root, worktree, instructionFile, variant: bridgedVariant(arm) });
      const bridge = arm.delivery.method === 'bridged' ? await applyDeliveryBridge({ worktree, bridge: arm.delivery.bridge, importLine: CLAUDE_BRIDGE_IMPORT, target: instructionFile }) : null;
      checkpoint();
      await runSetupCommands(config, worktree);
      checkpoint();
      const baseline = await snapshotTrialBaseline(worktree);
      const sharedBefore = await sharedStateSnapshot(run.repository, { exclude: run.sharedStateExclusions ?? [] });
      const started = Date.now();
      const agentResult = await runAgent({ agent: arm.agent, prompt: job.task.prompt, cwd: worktree, environment: config.environment, mock: job.task.mock });
      // The agent's own wall-clock time: setup ran before `started`, and
      // assertions run after this point.
      const durationMs = Date.now() - started;
      const sharedStateChanges = describeSharedStateChanges(sharedBefore, await sharedStateSnapshot(run.repository, { exclude: run.sharedStateExclusions ?? [] }));
      checkpoint();
      const startFailure = agentStartFailure(arm.agent, agentResult);
      if (startFailure) throw new Error(startFailure);
      agentRan = true;
      const damage = await worktreeDamage(worktree);
      const evaluation = damage ? damagedWorktreeEvaluation(agentResult, damage) : await evaluateAssertions({ assertions: job.task.assertions, worktree, agentResult, environment: config.environment, baseline });
      // An agent that commits, resets, or checks out moves HEAD. Its changes
      // are still measured against the baseline; the record says it happened.
      const headMoved = !damage && await headCommit(worktree) !== baseline;
      const trial = {
        id, task: job.task.name, variant: arm.name, attempt: job.attempt,
        passed: evaluation.passed, score: evaluation.score, durationMs,
        assertions: evaluation.results, files: evaluation.files, diff: evaluation.diff,
        usage: agentResult.usage, exitCode: agentResult.code, timedOut: agentResult.timedOut, ...(agentResult.signal ? { signal: agentResult.signal } : {}),
        stdout: agentResult.stdout.slice(-10_000), stderr: agentResult.stderr.slice(-10_000),
        ...(bridge ? { bridge } : {}),
        ...(headMoved ? { headMoved: true } : {}),
        ...(sharedStateChanges.length ? { sharedStateChanges } : {}),
      };
      checkpoint();
      await appendFile(journal, `${JSON.stringify(trial)}\n`, 'utf8');
      finished += 1;
      onEvent({ type: 'trial:complete', trial, index: jobIndex + 1, total: jobs.length });
      return trial;
    } catch (error) {
      // A trial cut short by an interrupt is neither a result nor a failure.
      if (error instanceof InterruptedError || interrupted()) return undefined;
      const trial = { id, task: job.task.name, variant: arm.name, attempt: job.attempt, passed: false, score: 0, durationMs: 0, infrastructureError: true, failedAfterAgent: agentRan, assertions: [{ type: 'infrastructure', pass: false, message: error.message }], files: [], diff: { additions: 0, deletions: 0, total: 0 }, usage: {}, exitCode: 1, timedOut: false, stdout: '', stderr: error.stack ?? error.message };
      onEvent({ type: 'trial:error', trial, index: jobIndex + 1, total: jobs.length });
      return trial;
    } finally {
      if (created && !keepWorktrees) await removeWorktree({ repository: run.repository, destination: worktree, worktreeRoot: run.worktreeRoot }).catch(() => {});
    }
  }
  // Nothing finished, so there is nothing to resume: leave no state behind.
  const forget = async () => {
    if (finished) return;
    await rm(path.join(run.artifactRoot, RESUME_FILE), { force: true });
    await rm(journal, { force: true });
    await rmdir(run.artifactRoot).catch(() => {});
  };
  const resumeHint = finished && resume ? ` Resume with: ${resume}` : '';
  if (interrupted()) {
    if (!keepWorktrees) await rm(run.worktreeRoot, { recursive: true, force: true }).catch(() => {});
    await forget();
    const keptWorktrees = keepWorktrees ? `Worktrees were kept under ${run.worktreeRoot}.` : 'Worktrees were removed.';
    const saved = finished ? `The ${finished} finished trial(s) are saved, one JSON object per line, in ${journal}.` : 'No trial had finished.';
    throw new InterruptedError(`Interrupted after ${finished} of ${jobs.length} trial(s). Running agents were stopped. ${keptWorktrees} ${saved}${resumeHint}`, signal.reason);
  }
  const infrastructureFailures = trialResults.filter((trial) => trial.infrastructureError);
  if (infrastructureFailures.length) {
    if (!keepWorktrees) await rm(run.worktreeRoot, { recursive: true, force: true }).catch(() => {});
    await forget();
    const saved = finished ? `\nThe ${finished} scored trial(s) are saved in ${journal}; once the cause is fixed, the rest can run without repeating them.${resumeHint}` : '';
    const after = infrastructureFailures.filter((trial) => trial.failedAfterAgent);
    if (!after.length) throw new Error(`${infrastructureFailures.length} trial(s) failed before the agent could run. The experiment is invalid.\nFirst failure: ${infrastructureFailures[0].assertions[0].message}${saved}`);
    const before = infrastructureFailures.length - after.length;
    throw new Error(`${infrastructureFailures.length} trial(s) could not be scored${before ? ` (${before} before the agent could run, ${after.length} after it ran)` : ''}: ContextTest failed while measuring or checking the agent's work, so the outcome says nothing about the agent. The experiment is invalid.\nFirst failure after the agent ran: ${after[0].assertions[0].message}${saved}`);
  }
  return trialResults;
}

// For a resumed run, before anything is written: check that it is still the
// same experiment and decide which finished trials to keep (every complete
// (task, attempt) block in the journal). A fresh run keeps nothing.
export async function planResume({ run, jobs, state, resumed }) {
  if (!resumed) return new Map();
  verifyResumable(resumed.manifest, state);
  const kept = keptTrials(jobs, resumed.trials);
  // Worktrees an interrupted run kept (--keep-worktrees) would collide with
  // the trials that run again.
  const blocking = [];
  for (const job of jobs) {
    const worktree = path.join(run.worktreeRoot, trialId(job));
    if (!kept.has(trialId(job)) && await exists(worktree)) blocking.push(worktree);
  }
  if (blocking.length) throw new Error(`Worktrees kept from the interrupted run are in the way of the trials that still have to run: ${blocking.slice(0, 3).join(', ')}${blocking.length > 3 ? ', …' : ''}. Remove them (git worktree remove --force <path>), then resume.`);
  return kept;
}

// Once the run's directories exist: a fresh run records what it is in
// resume.json; a resumed run rewrites its journal to hold exactly the kept
// trials, so a dropped half-pair is never counted.
export async function startJournal({ run, jobs, state, resumed, kept }) {
  if (!resumed) return writeResumeState(run.artifactRoot, state);
  return writeJournal(path.join(run.artifactRoot, JOURNAL_FILE), jobs.map((job) => kept.get(trialId(job))).filter(Boolean));
}

// What resume.json records about a run, and what --resume compares.
export function resumeState({ kind, run, config, instructions, agents, options }) {
  return { kind, runId: run.runId, startedAt: new Date().toISOString(), configDigest: configDigest(config), trials: config.trials ?? null, options, taskRefs: run.taskRefs, instructions, agents };
}

// For --resume: the interrupted run's state, and the configuration as it
// was run, with the attempts and seed the run started with.
export async function resumeContext({ config, root, runId, reportDir, kind }) {
  if (!runId) return { config, resumed: null };
  const repository = await assertGitRepository(root);
  const resumed = await loadResumeState({ repository, runId, reportDir, kind });
  const { trials, ...rest } = config;
  const restored = resumed.manifest.trials === null ? rest : { ...config, trials: resumed.manifest.trials };
  return { config: restored, resumed };
}

export async function writeReport({ run, report, render, keepWorktrees = false }) {
  await writeJson(report.artifacts.json, report);
  await writeFile(report.artifacts.html, render(report), 'utf8');
  // report.json now holds every trial, so the journal and the resume state
  // are redundant.
  await rm(path.join(run.artifactRoot, JOURNAL_FILE), { force: true });
  await rm(path.join(run.artifactRoot, RESUME_FILE), { force: true });
  if (!keepWorktrees) await rm(run.worktreeRoot, { recursive: true, force: true }).catch(() => {});
}

export function configDigest(config) {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex');
}

export function runtimeMetadata(agents) {
  return { node: process.version, platform: os.platform(), arch: os.arch(), agents };
}

// `resume` is the ID of an interrupted run to continue; its options come from
// the run itself, so `taskFilter`, and the attempts and seed in `config`,
// are taken from what that run started with.
export async function runExperiment({ config: given, root, taskFilter: requestedTask, keepWorktrees = false, reportDir, configPath, onEvent = () => {}, signal, resume }) {
  const configErrors = validateConfig(given);
  if (configErrors.length) throw new Error(`Invalid ContextTest configuration:\n- ${configErrors.join('\n- ')}`);
  const { config, resumed } = await resumeContext({ config: given, root, runId: resume, reportDir, kind: 'experiment' });
  const taskFilter = resumed ? resumed.manifest.options?.taskFilter ?? undefined : requestedTask;
  const run = await prepareRun({ config, root, taskFilter, reportDir, resume: resumed && { runId: resume, artifactRoot: resumed.artifactRoot, taskRefs: resumed.manifest.taskRefs } });
  const instructionFile = config.instructionFile ?? 'AGENTS.md';
  const agents = variantAgents(config);
  const instructions = await Promise.all(config.variants.map((variant) => describeInstructions({ root, variant })));
  const arms = config.variants.map((variant, index) => ({ name: variant.name, variant, agent: agents[index], delivery: deliveryFor(agents[index].provider, instructionFile) }));
  const agentRuntime = await runAgentVersions(agents, config.environment);
  const attempts = config.trials?.attempts ?? 3;
  const order = trialOrder(config);
  const jobs = scheduleTrials({ tasks: run.tasks, arms, attempts, seed: order.seed });
  const state = resumeState({ kind: 'experiment', run, config, instructions: instructions.map((item) => item.digest), agents: agentRuntime, options: { taskFilter: taskFilter ?? null } });
  const kept = await planResume({ run, jobs, state, resumed });
  await run.createDirectories();
  await startJournal({ run, jobs, state, resumed, kept });
  onEvent({ type: 'experiment:start', runId: run.runId, jobs: jobs.length, resumed: kept.size, ...order });
  const trialResults = await executeTrials({ config, root, run, jobs, kept, keepWorktrees, onEvent, signal, resume: resumeCommand('experiment', run.runId, { configPath, reportDir }) });
  const { variants, comparison, taskResults } = analyzeExperiment({
    variants: arms.map((arm, index) => ({
      name: arm.name,
      agent: describeAgent(arm.agent),
      instructions: instructions[index],
      delivery: deliveryRecord(arm),
      invocation: describeInvocation(arm.agent, config.environment),
      trials: trialResults.filter((trial) => trial.variant === arm.name),
    })),
    tasks: run.tasks.map(({ name }) => name),
    taskRefs: run.taskRefs,
    provider: config.agent.provider,
  });
  const deliveryMessages = [...new Set(arms.map((arm) => deliveryWarning(arm.agent.provider, arm.delivery)).filter(Boolean))];
  const treatment = describeTreatment(variants[0], variants[1], agents);
  const report = {
    schemaVersion: 1,
    kind: 'experiment',
    version: VERSION,
    runId: run.runId,
    generatedAt: new Date().toISOString(),
    project: config.project,
    commit: run.commit,
    taskRefs: run.taskRefs,
    instructionFile,
    agent: { provider: config.agent.provider, model: config.agent.model ?? null, isolate: config.agent.isolate === true },
    experiment: {
      attemptsPerVariant: attempts,
      concurrency: config.trials?.concurrency ?? 1,
      setupCommands: config.setup?.commands?.length ?? 0,
      configDigest: configDigest(config),
      ...order,
      ...(kept.size ? { resumedTrials: kept.size } : {}),
    },
    runtime: runtimeMetadata(agentRuntime),
    tasks: run.tasks.map(({ name }) => name),
    taskResults,
    variants,
    treatment,
    comparison,
    warnings: [
      ...run.credentialWarnings,
      ...deliveryMessages.map((message) => ({ code: 'delivery', message })),
      ...(treatment.differs.length === 2 ? [{ code: 'confounded', message: treatment.summary }] : []),
      ...deliveryWarnings(comparison),
      ...sharedStateWarnings(trialResults, config.trials?.concurrency ?? 1),
    ],
    artifacts: { json: path.join(run.artifactRoot, 'report.json'), html: path.join(run.artifactRoot, 'report.html') },
  };
  await writeReport({ run, report, render: renderHtmlReport, keepWorktrees });
  onEvent({ type: 'experiment:complete', report });
  return report;
}
