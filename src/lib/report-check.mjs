import { summarizeTrials, pairTrials } from './stats.mjs';

// Checks for a report.json read back from disk. A report is evidence, so a
// damaged one should fail with a sentence that names the broken field, and a
// stored summary that no longer matches the trials it contains should be
// called out rather than re-rendered as fact.

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fraction = (value) => Number.isFinite(value) && value >= 0 && value <= 1;

// Problems with one trial record, or none.
export function trialProblems(trial, where) {
  if (!isObject(trial)) return [`${where} must be an object`];
  const problems = [];
  if (typeof trial.task !== 'string' || !trial.task) problems.push(`${where}.task must be a task name`);
  if (!Number.isSafeInteger(trial.attempt) || trial.attempt < 1) problems.push(`${where}.attempt must be a positive integer`);
  if (typeof trial.passed !== 'boolean') problems.push(`${where}.passed must be true or false`);
  if (trial.score !== undefined && !fraction(trial.score)) problems.push(`${where}.score must be a number from 0 to 1`);
  if (trial.durationMs !== undefined && !(Number.isFinite(trial.durationMs) && trial.durationMs >= 0)) problems.push(`${where}.durationMs must be a non-negative number`);
  if (trial.files !== undefined && !Array.isArray(trial.files)) problems.push(`${where}.files must be a list`);
  if (trial.diff !== undefined && !isObject(trial.diff)) problems.push(`${where}.diff must be an object`);
  if (trial.assertions !== undefined && !Array.isArray(trial.assertions)) problems.push(`${where}.assertions must be a list`);
  return problems;
}

function armProblems(arms, label) {
  if (!Array.isArray(arms) || !arms.length) return [`${label} must be a non-empty list`];
  return arms.flatMap((arm, index) => {
    const where = `${label}[${index}]`;
    if (!isObject(arm)) return [`${where} must be an object`];
    const problems = [];
    if (typeof arm.name !== 'string' || !arm.name) problems.push(`${where}.name must be a name`);
    if (!isObject(arm.summary)) problems.push(`${where}.summary must be an object`);
    if (!Array.isArray(arm.trials)) problems.push(`${where}.trials must be a list`);
    else arm.trials.forEach((trial, trialIndex) => problems.push(...trialProblems(trial, `${where}.trials[${trialIndex}]`)));
    return problems;
  });
}

// Throw when a report cannot be rendered faithfully.
export function assertRenderableReport(report, kind) {
  const problems = [];
  if (kind === 'experiment' || kind === 'aggregate') {
    problems.push(...armProblems(report.variants, 'variants'));
    if (Array.isArray(report.variants) && report.variants.length !== 2) problems.push('variants must hold exactly two variants');
    if (!isObject(report.comparison)) problems.push('comparison must be an object');
    if (report.taskResults !== undefined && !Array.isArray(report.taskResults)) problems.push('taskResults must be a list');
    if (kind === 'aggregate' && !Array.isArray(report.sources)) problems.push('sources must be a list');
  }
  if (kind === 'ablation') {
    problems.push(...armProblems(report.arms, 'arms'));
    if (!Array.isArray(report.effects)) problems.push('effects must be a list');
    if (!isObject(report.ablation)) problems.push('ablation must be an object');
  }
  if (problems.length) throw new Error(`This ${kind} report is incomplete or damaged, so it cannot be rendered:\n- ${problems.slice(0, 8).join('\n- ')}${problems.length > 8 ? `\n- and ${problems.length - 8} more` : ''}`);
}

const close = (left, right) => left === right || (Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) < 1e-9);

// Differences between the stored summaries and what the stored trials give.
export function summaryMismatches(report, kind) {
  const arms = kind === 'ablation' ? report.arms : report.variants;
  const mismatches = [];
  for (const [index, arm] of arms.entries()) {
    const derived = summarizeTrials(arm.trials);
    for (const field of ['attempts', 'successes', 'passRate', 'meanAssertionScore', 'medianDurationMs', 'medianDiffLines', 'medianChangedFiles']) {
      if (arm.summary[field] !== undefined && !close(arm.summary[field], derived[field])) mismatches.push(`${kind === 'ablation' ? 'arms' : 'variants'}[${index}].summary.${field} is ${arm.summary[field]}, but its trials give ${derived[field]}`);
    }
  }
  if (kind !== 'ablation' && report.comparison?.paired) {
    const [left, right] = report.variants;
    const paired = pairTrials([...left.trials, ...right.trials], left.name, right.name);
    for (const field of ['pairs', 'leftWins', 'rightWins']) {
      if (report.comparison.paired[field] !== undefined && report.comparison.paired[field] !== paired[field]) mismatches.push(`comparison.paired.${field} is ${report.comparison.paired[field]}, but the trials give ${paired[field]}`);
    }
  }
  return mismatches;
}
