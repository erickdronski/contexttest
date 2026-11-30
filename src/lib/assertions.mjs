import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { changedFiles, diffStats } from './git.mjs';
import { matchesAny } from './glob.mjs';
import { environmentSecrets, exists, formatDuration, isPathInside, redact, runProcess, safeEnvironment } from './utils.mjs';

function result(type, pass, message, details = {}) { return { type, pass, message, ...details }; }

async function resolvesInside(root, target) {
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
    return isPathInside(realRoot, realTarget);
  } catch { return false; }
}

// The implicit first check of every trial: the agent exited cleanly.
export function exitStatusResult(agentResult) {
  const passed = agentResult.code === 0 && !agentResult.timedOut && !agentResult.signal;
  const message = agentResult.timedOut ? `Agent timed out and was stopped after ${formatDuration(agentResult.durationMs)}.`
    : agentResult.signal ? `Agent was killed by ${agentResult.signal}.`
      : passed ? 'Agent completed successfully.' : `Agent exited with code ${agentResult.code}.`;
  return result('agentExitCode', passed, message, { actual: agentResult.code, expected: 0, ...(agentResult.signal ? { signal: agentResult.signal } : {}) });
}

// A trial whose worktree the agent destroyed fails on that alone: none of
// its changes can be measured, so no other check runs.
export function damagedWorktreeEvaluation(agentResult, reason) {
  const results = [exitStatusResult(agentResult), result('worktreeIntact', false, reason)];
  return { results, files: [], diff: { additions: 0, deletions: 0, total: 0 }, passed: false, score: results.filter((item) => item.pass).length / results.length };
}

// `baseline` is the commit the agent started from; measuring against it
// rather than the current HEAD keeps committed work in the counts.
export async function evaluateAssertions({ assertions = [], worktree, agentResult, environment, baseline = 'HEAD' }) {
  const files = await changedFiles(worktree, baseline);
  const diff = await diffStats(worktree, baseline);
  // Output assertions read what the agent wrote, before redaction.
  const agentStdout = agentResult.raw?.stdout ?? agentResult.stdout;
  const results = [exitStatusResult(agentResult)];
  for (const assertion of assertions) {
    switch (assertion.type) {
      case 'command': {
        const command = Array.isArray(assertion.command) ? assertion.command : [];
        if (!command.length) { results.push(result('command', false, 'Command assertion requires an argument array.')); break; }
        const [executable, ...args] = command;
        const env = safeEnvironment(environment);
        const secrets = environmentSecrets(environment, { ...process.env, ...env });
        const execution = await runProcess(executable, args, { cwd: worktree, env, timeoutMs: (assertion.timeoutMinutes ?? 10) * 60_000, trial: true });
        // A check that cannot start says nothing about the agent's work. It
        // invalidates the experiment instead of scoring a failure.
        if (execution.spawnError) throw new Error(`Assertion command ${executable} could not start: ${execution.spawnError}. Check that it is installed and on PATH.`);
        const passed = execution.code === (assertion.exitCode ?? 0) && !execution.timedOut;
        const label = assertion.label || executable;
        const outcome = execution.timedOut ? 'timed out' : passed ? 'passed' : `exited ${execution.code}`;
        results.push(result('command', passed, `${label} ${outcome}.`, { actual: execution.code, expected: assertion.exitCode ?? 0, durationMs: execution.durationMs, timedOut: execution.timedOut, stdout: redact(execution.stdout.slice(-4000), secrets), stderr: redact(execution.stderr.slice(-4000), secrets) }));
        break;
      }
      case 'maxChangedFiles': results.push(result(assertion.type, files.length <= assertion.value, `${files.length} changed file${files.length === 1 ? '' : 's'}; limit ${assertion.value}.`, { actual: files.length, expected: assertion.value })); break;
      case 'minChangedFiles': results.push(result(assertion.type, files.length >= assertion.value, `${files.length} changed file${files.length === 1 ? '' : 's'}; minimum ${assertion.value}.`, { actual: files.length, expected: assertion.value })); break;
      case 'maxDiffLines': results.push(result(assertion.type, diff.total <= assertion.value, `${diff.total} changed lines; limit ${assertion.value}.`, { actual: diff.total, expected: assertion.value })); break;
      case 'allowedPaths': {
        const violations = files.filter((file) => !matchesAny(file, assertion.patterns));
        results.push(result(assertion.type, violations.length === 0, violations.length ? `${violations.length} file(s) fell outside allowed paths.` : 'All changes stayed inside allowed paths.', { violations })); break;
      }
      case 'forbiddenPaths': {
        const violations = files.filter((file) => matchesAny(file, assertion.patterns));
        results.push(result(assertion.type, violations.length === 0, violations.length ? `${violations.length} forbidden path(s) changed.` : 'No forbidden paths changed.', { violations })); break;
      }
      case 'requiredFile': {
        const target = path.resolve(worktree, assertion.path);
        const pass = isPathInside(worktree, target) && await exists(target) && await resolvesInside(worktree, target);
        results.push(result(assertion.type, pass, pass ? `${assertion.path} exists.` : `${assertion.path} is missing.`)); break;
      }
      case 'forbiddenFile': {
        const target = path.resolve(worktree, assertion.path);
        const present = isPathInside(worktree, target) && await exists(target);
        results.push(result(assertion.type, !present, present ? `${assertion.path} exists but is forbidden.` : `${assertion.path} was not created.`)); break;
      }
      case 'fileContains': {
        const target = path.resolve(worktree, assertion.path);
        const readable = isPathInside(worktree, target) && await exists(target) && await resolvesInside(worktree, target);
        if (readable && !(await stat(target)).isFile()) { results.push(result(assertion.type, false, `${assertion.path} is not a regular file.`)); break; }
        const content = readable ? await readFile(target, 'utf8') : '';
        const pass = content.includes(assertion.value);
        results.push(result(assertion.type, pass, pass ? `${assertion.path} contains the expected text.` : `${assertion.path} does not contain the expected text.`)); break;
      }
      case 'stdoutContains': {
        const pass = agentStdout.includes(assertion.value);
        results.push(result(assertion.type, pass, pass ? 'Agent output contains the expected text.' : 'Agent output does not contain the expected text.')); break;
      }
      case 'stdoutNotContains': {
        const pass = !agentStdout.includes(assertion.value);
        results.push(result(assertion.type, pass, pass ? 'Agent output excludes the forbidden text.' : 'Agent output contains forbidden text.')); break;
      }
      default: results.push(result(assertion.type ?? 'unknown', false, `Unknown assertion type: ${assertion.type}`));
    }
  }
  return { results, files, diff, passed: results.every((item) => item.pass), score: results.filter((item) => item.pass).length / results.length };
}
