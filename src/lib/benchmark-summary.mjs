import { holmAdjust, pairTrials, summarizeTrials } from './stats.mjs';

export const names = Object.freeze(['baseline', 'handwritten', 'generated']);

export function benchmarkSummary(trials, tasks, attempts) {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10 || tasks.length !== 3 || new Set(tasks).size !== 3) throw new Error('Invalid benchmark design.');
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
    const summary = summarizeTrials(rows.map(t => ({ ...t, score: t.assertions?.length ? t.assertions.filter(a => a.pass).length / t.assertions.length : null })));
    const perAccepted = key => {
      const values = rows.map(row => row.timedOut && !row.usage?.totalInputTokens && !row.usage?.outputTokens ? null : row.usage?.[key]);
      return summary.successes && values.every(value => Number.isFinite(value) && value >= 0)
        ? values.reduce((sum, value) => sum + value, 0) / summary.successes : null;
    };
    return {
      name, ...summary,
      byTask: Object.fromEntries(tasks.map(task => [task, rows.filter(t => t.task === task && t.passed).length])),
      perAccepted: { inputTokens: perAccepted('totalInputTokens'), outputTokens: perAccepted('outputTokens'), usd: summary.costPerSuccessUsd },
    };
  });
  const comparisons = [[0, 1], [0, 2], [1, 2]].map(([a, b]) => ({
    left: names[a], right: names[b], ...pairTrials(trials, names[a], names[b]),
  }));
  const adjusted = holmAdjust(comparisons.map(c => c.pValue));
  return { variants, comparisons: comparisons.map((c, i) => ({ ...c, holmPValue: adjusted[i] })) };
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
