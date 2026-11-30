import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { trialProblems } from './report-check.mjs';
import { exists, readJson, slug, stableStringify, VERSION, writeJson } from './utils.mjs';

// Resuming an interrupted run. While a run is in progress its report
// directory holds two files besides the eventual report:
//
// - resume.json: what the run is (its kind, ID, configuration digest, the
//   commit each task started from, the instruction digests, the agent
//   versions, and the options it was started with);
// - trials.jsonl: one scored trial per line, appended as each finishes.
//
// `--resume <runId>` reads both, refuses unless the experiment would be the
// same one, keeps every (task, attempt) block whose arms all finished, runs
// the rest, and analyzes everything together. Both files are removed once
// the report is written.

export const RESUME_FILE = 'resume.json';
export const JOURNAL_FILE = 'trials.jsonl';

export const trialId = (job) => `${slug(job.task.name)}-${slug(job.arm.name)}-${job.attempt}`;

const quote = (value) => (/^[\w./@:-]+$/.test(value) ? value : JSON.stringify(value));

// The command that resumes a run, with the flags needed to find it again.
export function resumeCommand(kind, runId, { configPath, reportDir } = {}) {
  const parts = ['contexttest', kind === 'ablation' ? 'ablate' : 'run', '--resume', runId];
  if (configPath && !['contexttest.json', '.contexttest.json'].includes(path.basename(configPath))) parts.push('--config', quote(path.relative(process.cwd(), configPath) || configPath));
  if (reportDir) parts.push('--report-dir', quote(reportDir));
  return parts.join(' ');
}

export async function writeResumeState(artifactRoot, state) {
  await writeJson(path.join(artifactRoot, RESUME_FILE), { schemaVersion: 1, version: VERSION, ...state });
}

// Every complete line of the journal. A run stopped mid-write (a second
// Ctrl-C, a killed job) can leave a partial last line; that trial was not
// finished, so the line is dropped. A damaged line anywhere else is an error.
export async function readJournal(file) {
  const text = await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  const lines = text.split('\n');
  const complete = text.endsWith('\n') || text === '' ? lines.slice(0, -1) : lines;
  const trials = [];
  for (const [index, line] of complete.entries()) {
    if (!line.trim()) continue;
    try { trials.push(JSON.parse(line)); } catch {
      if (index === complete.length - 1 && !text.endsWith('\n')) break;
      throw new Error(`${file} line ${index + 1} is not valid JSON; the journal is damaged, so the run cannot be resumed.`);
    }
  }
  return trials;
}

// Rewrite the journal to hold exactly `trials`, atomically.
export async function writeJournal(file, trials) {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, trials.map((trial) => `${JSON.stringify(trial)}\n`).join(''), 'utf8');
  await rename(temporary, file);
}

// Load what an interrupted run left behind, or say plainly why it cannot be
// resumed.
export async function loadResumeState({ repository, runId, reportDir, kind }) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runId) || runId.includes('..')) {
    throw new Error(`--resume needs the run ID an interrupted run printed, such as 20261130T014807903Z-my-project-a5aa; got ${JSON.stringify(runId)}.`);
  }
  const artifactRoot = path.resolve(reportDir || path.join(repository, '.contexttest', 'reports', runId));
  const manifestPath = path.join(artifactRoot, RESUME_FILE);
  if (await exists(path.join(artifactRoot, 'report.json')) && !await exists(manifestPath)) {
    throw new Error(`Run ${runId} already finished; its report is ${path.join(artifactRoot, 'report.json')}.`);
  }
  if (!await exists(manifestPath)) {
    throw new Error(`There is no interrupted run ${runId} to resume: ${manifestPath} does not exist.${reportDir ? '' : ' If the run used --report-dir, pass the same --report-dir.'}`);
  }
  const manifest = await readJson(manifestPath, 'resume state (resume.json)');
  if (manifest.runId !== runId) throw new Error(`${manifestPath} belongs to run ${manifest.runId}, not ${runId}.`);
  if (manifest.kind !== kind) {
    throw new Error(`Run ${runId} is ${manifest.kind === 'ablation' ? 'an ablation' : 'an experiment'}; resume it with \`contexttest ${manifest.kind === 'ablation' ? 'ablate' : 'run'} --resume ${runId}\`.`);
  }
  if (manifest.version !== VERSION) {
    throw new Error(`Run ${runId} was started by ContextTest ${manifest.version}, and this is ${VERSION}. Trials from two versions would be analyzed as one experiment; start a new run.`);
  }
  const trials = await readJournal(path.join(artifactRoot, JOURNAL_FILE));
  return { manifest, artifactRoot, trials };
}

// Refuse to continue a run whose definition has changed: the trials already
// paid for and the ones still to run must belong to one experiment.
export function verifyResumable(manifest, current) {
  const changed = [];
  if (manifest.configDigest !== current.configDigest) changed.push(`the configuration changed (digest ${manifest.configDigest.slice(0, 12)} when the run started, ${current.configDigest.slice(0, 12)} now)`);
  if (stableStringify(manifest.instructions) !== stableStringify(current.instructions)) changed.push('an instruction file the variants use changed');
  if (stableStringify(manifest.agents) !== stableStringify(current.agents)) {
    const describe = (agents) => (agents ?? []).map((agent) => `${agent.executable} ${agent.version ?? '(no version)'}`).join(', ') || 'none';
    changed.push(`the agent changed (${describe(manifest.agents)} when the run started, ${describe(current.agents)} now)`);
  }
  if (changed.length) {
    throw new Error(`Run ${manifest.runId} cannot be resumed: ${changed.join('; ')}. Its finished trials and new ones would not be one experiment. Restore what changed, or start a new run.`);
  }
}

// The finished trials to keep, keyed by trial ID. A (task, attempt) block is
// kept only when every arm in it finished, so both arms of every pair run
// side by side; an arm whose partner never finished is run again with it.
export function keptTrials(jobs, trials, journal = JOURNAL_FILE) {
  const byId = new Map(jobs.map((job) => [trialId(job), job]));
  const finished = new Map();
  for (const [index, trial] of trials.entries()) {
    const where = `${journal} line ${index + 1}`;
    const job = byId.get(trial?.id);
    const problems = trialProblems(trial, where);
    if (!job || trial.task !== job.task.name || trial.variant !== job.arm.name || trial.attempt !== job.attempt || trial.infrastructureError) problems.push(`${where} is not a trial this run scheduled`);
    if (finished.has(trial?.id)) problems.push(`${where} repeats trial ${trial.id}`);
    if (problems.length) throw new Error(`The journal of this run is damaged, so it cannot be resumed:\n- ${problems.join('\n- ')}`);
    finished.set(trial.id, trial);
  }
  const blocks = new Map();
  for (const job of jobs) {
    const key = `${job.task.name}\u0000${job.attempt}`;
    blocks.set(key, [...(blocks.get(key) ?? []), trialId(job)]);
  }
  const kept = new Map();
  for (const ids of blocks.values()) {
    if (ids.every((id) => finished.has(id))) for (const id of ids) kept.set(id, finished.get(id));
  }
  return kept;
}
