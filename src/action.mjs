import { appendFile } from 'node:fs/promises';
import { configWarnings, loadConfig } from './lib/config.mjs';
import { runExperiment } from './lib/engine.mjs';
import { withInterrupts } from './lib/interrupt.mjs';
import { agentLabel, progressReporter, renderTerminalReport } from './lib/reporter.mjs';
import { formatDuration, formatMoney, parseInteger } from './lib/utils.mjs';

// The runner exports each input as INPUT_<NAME> with spaces turned into
// underscores and everything else, hyphens included, kept: `report-dir`
// arrives as INPUT_REPORT-DIR. The underscore spelling is accepted too.
const input = (name) => {
  const upper = name.toUpperCase().replaceAll(' ', '_');
  return (process.env[`INPUT_${upper}`] ?? process.env[`INPUT_${upper.replaceAll('-', '_')}`] ?? '').trim();
};
const output = async (name, value) => {
  if (process.env.GITHUB_OUTPUT) {
    const delimiter = `contexttest_${Math.random().toString(36).slice(2)}`;
    await appendFile(process.env.GITHUB_OUTPUT, `${name}<<${delimiter}\n${value}\n${delimiter}\n`, 'utf8');
  }
  else process.stdout.write(`${name}=${value}\n`);
};
const escapeCommand = (value) => String(value).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const percent = (value) => `${Math.round((value ?? 0) * 100)}%`;
const counted = (summary) => `${summary.successes}/${summary.attempts} (${percent(summary.passRate)})`;
const cell = (value) => String(value).replaceAll('|', '\\|');

async function main() {
  const loaded = await loadConfig(process.cwd(), input('config'));
  for (const message of configWarnings(loaded.config)) process.stderr.write(`::warning::${escapeCommand(message)}\n`);
  if (input('attempts')) loaded.config.trials = { ...loaded.config.trials, attempts: parseInteger(input('attempts'), 'The attempts input') };
  if (input('seed')) loaded.config.trials = { ...loaded.config.trials, seed: parseInteger(input('seed'), 'The seed input') };
  const log = (line) => process.stdout.write(`${line}\n`);
  const report = await withInterrupts((signal) => runExperiment({ ...loaded, taskFilter: input('task') || undefined, reportDir: input('report-dir') || undefined, signal, onEvent: progressReporter(log) }));
  log(renderTerminalReport(report, { color: false }));
  await output('winner', report.comparison.winner);
  await output('report-json', report.artifacts.json);
  await output('report-html', report.artifacts.html);
  const [baseline, candidate] = report.variants;
  const summary = `## ContextTest: ${report.comparison.winner === 'tie' ? 'no clear winner' : `${report.comparison.winner} leads`}\n\n${report.comparison.reason} ${report.treatment.summary}\n\n| Outcome | ${baseline.name} | ${candidate.name} |\n|---|---:|---:|\n| Agent | ${agentLabel(baseline.agent)} | ${agentLabel(candidate.agent)} |\n| Task success | ${counted(baseline.summary)} | ${counted(candidate.summary)} |\n| Assertion adherence | ${percent(baseline.summary.meanAssertionScore)} | ${percent(candidate.summary.meanAssertionScore)} |\n| Median duration | ${formatDuration(baseline.summary.medianDurationMs)} | ${formatDuration(candidate.summary.medianDurationMs)} |\n| Median cost | ${formatMoney(baseline.summary.medianCostUsd)} | ${formatMoney(candidate.summary.medianCostUsd)} |\n\nSignal: **${report.comparison.signal}**, based on ${report.comparison.minimumAttempts} paired attempt(s).\n`;
  const leader = (comparison) => comparison.winner === 'candidate' ? candidate.name : comparison.winner === 'baseline' ? baseline.name : 'tie';
  const tasks = report.taskResults.length > 1
    ? `\n| Task | ${cell(baseline.name)} | ${cell(candidate.name)} | Leader | Exact p |\n|---|---:|---:|---|---:|\n${report.taskResults.map((task) => `| ${cell(task.name)} | ${counted(task.variants[0].summary)} | ${counted(task.variants[1].summary)} | ${cell(leader(task.comparison))} | ${Number.isFinite(task.comparison.pValue) ? task.comparison.pValue.toFixed(3) : '—'} |`).join('\n')}\n`
    : '';
  const warnings = (report.warnings ?? []).map((warning) => `> **Warning:** ${warning.message}\n`).join('\n');
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}${tasks}${warnings ? `\n${warnings}` : ''}`, 'utf8');
  if (report.comparison.winner === 'baseline') process.exitCode = 2;
}

main().catch((error) => {
  process.stderr.write(`::error::${escapeCommand(error.message)}\n`);
  process.exitCode = error.exitCode ?? 1;
});
