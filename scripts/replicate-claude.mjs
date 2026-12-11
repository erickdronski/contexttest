// Reproduce the four public Claude Code experiments from their original commit.
// No inference without --live. Resolve configs and instructions from Git objects.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { aggregateReports, loadReports, writeAggregate } from '../src/lib/aggregate.mjs';
import { ensureSafeStateDirectory, runExperiment } from '../src/lib/engine.mjs';
import { validateConfig } from '../src/lib/config.mjs';
import { safeEnvironment, VERSION } from '../src/lib/utils.mjs';

const exec = promisify(execFile);
export const fixture = 'af742fce8090abdc83be08bfacc0a1cb41e7ee0a';
const studies = [['currency-format', 2], ['currency-format-redundant', 2], ['scope-discipline', 1], ['scope-discipline-open', 1]];
const model = 'claude-opus-5';

export async function planReplication(root) {
  const git = async (...args) => (await exec('git', ['--no-replace-objects', ...args], { cwd: root })).stdout;
  if ((await git('rev-parse', 'HEAD')).trim() !== fixture) throw new Error('Use the original findings checkout at ' + fixture);
  const plan = [];
  for (const [project, repeats] of studies) {
    const read = file => git('show', fixture + ':experiments/' + project + '/' + file);
    const config = JSON.parse(await read('contexttest.json'));
    config.baseRef = fixture;
    config.environment = { inherit: false };
    // Freeze the candidate even if the local checkout is edited between batches.
    const candidate = config.variants[1];
    candidate.content = await read(candidate.source);
    delete candidate.source;
    const errors = validateConfig(config);
    if (errors.length || config.agent.model !== model || config.agent.provider !== 'claude'
      || !config.agent.isolate || config.instructionFile !== 'CLAUDE.md' || config.tasks.length !== 1
      || !config.variants[0].disabled || !candidate.content.trim() || config.trials.attempts !== 5) {
      throw new Error('Unexpected study design in ' + project + '. ' + errors.join(' '));
    }
    plan.push({ project, repeats, config });
  }
  return plan;
}

export function validateReplication(report, version) {
  if (report.commit !== fixture || report.version !== VERSION || report.instructionFile !== 'CLAUDE.md'
    || report.runtime.agents.length !== 1 || report.runtime.agents[0].version !== version
    || report.variants.length !== 2 || report.comparison.paired.pairs !== 5
    || report.variants[0].instructions.mode !== 'disabled' || !report.variants[1].instructions.bytes) {
    throw new Error('Unverified fixture, instruction assignment or runner version.');
  }
  for (const arm of report.variants) {
    if (arm.agent.provider !== 'claude' || arm.agent.model !== model || !arm.agent.isolate
      || arm.invocation.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1' || arm.delivery.method !== 'native'
      || arm.trials.length !== 5 || new Set(arm.trials.map(t => t.attempt)).size !== 5
      || arm.trials.some(t => t.variant !== arm.name || t.task !== report.tasks[0] || ![1,2,3,4,5].includes(t.attempt)
        || t.infrastructureError || !(t.usage?.totalInputTokens > 0) || !(t.usage?.outputTokens > 0))) {
      throw new Error('Incomplete model usage or isolation evidence. Keep this batch out of published findings.');
    }
  }
}

async function main(args) {
  if (!args[0] || args[0].startsWith('--') || args.length > 2 || (args.length === 2 && args[1] !== '--live')) {
    throw new Error('Usage: node scripts/replicate-claude.mjs PATH_TO_PINNED_FINDINGS [--live]');
  }
  const root = path.resolve(args[0]);
  const plan = await planReplication(root);
  for (const { project, repeats } of plan) console.log(project, repeats + ' × 10 trials');
  console.log('60 trials · ' + model + ' · auto memory disabled · ' + fixture);
  if (!args[1]) return console.log('Plan verified. No inference requested.');
  const env = safeEnvironment();
  const auth = await exec('claude', ['auth', 'status', '--json'], { env, timeout: 30000 }).catch(() => null);
  if (!auth || JSON.parse(auth.stdout).loggedIn !== true) throw new Error('Sign in with claude auth login before running the studies.');
  const version = (await exec('claude', ['--version'], { env })).stdout.trim().split('\n')[0];
  const state = path.join(root, '.contexttest');
  await ensureSafeStateDirectory(state, root);
  const output = await mkdtemp(path.join(state, 'replication-'));
  console.log('Local raw reports in ' + output);
  const manifest = { version: VERSION, fixture, model, cli: version, runs: [] };
  for (const { project, repeats, config } of plan) {
    const reports = [];
    for (let i = 1; i <= repeats; i++) {
      const run = project + '/run-' + i;
      const report = await runExperiment({ config, root, reportDir: path.join(output, run) });
      validateReplication(report, version);
      reports.push(report.artifacts.json);
      const passes = report.variants.map(v => v.summary.successes);
      manifest.runs.push({ run, passes, runId: report.runId, configDigest: report.experiment.configDigest });
      console.log(run, passes.join(' vs '), 'of 5');
    }
    if (reports.length === 2) {
      const inputs = await loadReports(reports, output);
      await writeAggregate({ report: aggregateReports(inputs), inputs, out: path.join(output, project, 'pooled') });
    }
  }
  await writeFile(path.join(output, 'complete.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  console.log('All batches verified. Review and redact raw reports before sharing.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
