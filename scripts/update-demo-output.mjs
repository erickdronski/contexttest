import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { analyzeAblation, runAblation } from '../src/lib/ablation.mjs';
import { aggregateReports } from '../src/lib/aggregate.mjs';
import { loadConfig } from '../src/lib/config.mjs';
import { analyzeExperiment, runExperiment } from '../src/lib/engine.mjs';
import { renderReport, renderReportTerminal } from '../src/lib/reporter.mjs';
import { ensureDir, writeJson } from '../src/lib/utils.mjs';

// Regenerate the committed example reports. Every example runs for real in
// detached worktrees. Afterwards only what differs between machines and runs
// is normalized: run IDs, timestamps, commit IDs, the runtime, absolute
// worktree paths, Node-internal stack locations, and timing. Every arm gets
// the same trial durations, so a committed report never shows a duration
// difference that was scheduling noise. Agent output and assertion output
// are otherwise kept exactly as the run produced them, and all numbers are
// re-derived from the normalized trials with the same analysis the engine
// uses.
const repository = path.resolve(import.meta.dirname, '..');
const ZERO_COMMIT = '0000000000000000000000000000000000000000';
const PORTABLE_RUNTIME = { node: 'v20+', platform: 'portable-example', arch: 'portable' };
// Deliberately synthetic, so it cannot be read as the date of a real run.
const SYNTHETIC_DATE = '1970-01-01T00:00:00.000Z';

// Machine- and run-specific fragments of command output.
function portableOutput(text) {
  return String(text ?? '')
    .replace(/(?:file:\/\/)?\/[^\s'"()]*?\.contexttest(?:\/|%2F)worktrees(?:\/|%2F)[^/\s]+(?:\/|%2F)[^/\s]+/g, '[WORKTREE]')
    .replace(/node:internal\/[^\s)]+/g, 'node:internal')
    .replace(/^Node\.js v\d+(?:\.\d+)*$/gm, 'Node.js [version]')
    .replace(/ \(\d+(?:\.\d+)?ms\)/g, ' (1ms)')
    .replace(/(duration_ms) \d+(?:\.\d+)?/g, '$1 50');
}

function normalizeTrial(trial, { durationMs }) {
  return {
    ...trial,
    durationMs,
    assertions: trial.assertions.map((assertion) => {
      if (assertion.type !== 'command') return assertion;
      return { ...assertion, durationMs: 120, stdout: portableOutput(assertion.stdout), stderr: portableOutput(assertion.stderr) };
    }),
    stdout: portableOutput(trial.stdout),
    stderr: portableOutput(trial.stderr),
  };
}

function portable(source, runId, directory) {
  return {
    runId,
    generatedAt: SYNTHETIC_DATE,
    commit: ZERO_COMMIT,
    taskRefs: Object.fromEntries(Object.keys(source.taskRefs).map((name) => [name, ZERO_COMMIT])),
    runtime: { ...PORTABLE_RUNTIME, agents: source.runtime.agents },
    artifacts: { json: `${directory}/report.json`, html: `${directory}/report.html` },
  };
}

async function calculator(runId = 'calculator-demo-example', directory = 'examples/calculator/output') {
  const loaded = await loadConfig(repository, path.join(repository, 'examples/calculator/contexttest.json'));
  const source = await runExperiment(loaded);
  const metadata = portable(source, runId, directory);
  const { variants, comparison, taskResults } = analyzeExperiment({
    variants: source.variants.map(({ summary, ...variant }) => ({
      ...variant,
      trials: variant.trials.map((trial) => normalizeTrial(trial, { durationMs: 300 + trial.attempt * 2 })),
    })),
    tasks: source.tasks,
    taskRefs: metadata.taskRefs,
    provider: source.agent.provider,
  });
  return { report: { ...source, ...metadata, variants, taskResults, comparison }, directory };
}

async function ablation() {
  const loaded = await loadConfig(repository, path.join(repository, 'examples/ablation/contexttest.json'));
  const source = await runAblation(loaded);
  const metadata = portable(source, 'inventory-ablation-example', 'examples/ablation/output');
  // Every arm gets the same timing, so the committed report cannot show a
  // duration effect that was only scheduling noise.
  const { arms, effects } = analyzeAblation({
    arms: source.arms.map(({ summary, ...arm }) => ({
      ...arm,
      trials: arm.trials.map((trial) => normalizeTrial(trial, { durationMs: 300 + trial.attempt * 2 })),
    })),
    tasks: source.tasks,
    taskRefs: metadata.taskRefs,
    provider: source.agent.provider,
  });
  return { report: { ...source, ...metadata, arms, effects }, directory: 'examples/ablation/output' };
}

// Two more independent runs of the calculator experiment, pooled. Each source
// is a complete experiment report; the aggregate is computed from them exactly
// as `contexttest aggregate` would.
async function aggregate() {
  const sources = [];
  for (const [runId, name] of [['calculator-demo-run-1', 'first'], ['calculator-demo-run-2', 'second']]) {
    const { report, directory } = await calculator(runId, `examples/aggregate/runs/${name}`);
    await save({ report, directory });
    sources.push({ path: `${directory}/report.json`, report });
  }
  const pooled = aggregateReports(sources);
  const directory = 'examples/aggregate/output';
  return {
    report: { ...pooled, aggregateId: 'calculator-aggregate-example', generatedAt: SYNTHETIC_DATE, artifacts: { json: `${directory}/report.json`, html: `${directory}/report.html` } },
    directory,
  };
}

async function save({ report, directory }) {
  const output = path.join(repository, directory);
  await ensureDir(output);
  await writeJson(path.join(output, 'report.json'), report);
  await writeFile(path.join(output, 'report.html'), renderReport(report), 'utf8');
  process.stdout.write(renderReportTerminal(report, { color: false }));
  process.stdout.write(`Updated ${directory}.\n`);
}

for (const example of [calculator, ablation, aggregate]) await save(await example());
