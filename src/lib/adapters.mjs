import path from 'node:path';
import { environmentSecrets, interpolate, redact, runProcess, safeEnvironment } from './utils.mjs';

// Which instruction files each agent loads by itself. Anything else reaches the
// agent only if the repository or prompt points at it, so ContextTest cannot
// promise the treatment was delivered.
const NATIVE_INSTRUCTION_FILES = {
  codex: new Set(['AGENTS.md', 'AGENTS.override.md']),
  claude: new Set(['CLAUDE.md', 'CLAUDE.local.md']),
};
export const CLAUDE_BRIDGE_IMPORT = '@AGENTS.md';

export function deliveryFor(provider, instructionFile = 'AGENTS.md') {
  const file = instructionFile.replaceAll('\\', '/');
  const name = path.posix.basename(file);
  if (!NATIVE_INSTRUCTION_FILES[provider]) return { file, method: 'unknown', bridgedVia: null };
  if (NATIVE_INSTRUCTION_FILES[provider].has(name)) return { file, method: 'native', bridgedVia: null };
  // Claude Code reads CLAUDE.md, not AGENTS.md. A sibling CLAUDE.md that imports
  // AGENTS.md delivers the same text without rewriting the file under test.
  if (provider === 'claude' && name === 'AGENTS.md') {
    const bridge = path.posix.join(path.posix.dirname(file), 'CLAUDE.md');
    return { file, method: 'bridged', bridgedVia: `${bridge} @import`, bridge };
  }
  return { file, method: 'unverified', bridgedVia: null };
}

const PROVIDER_NAMES = { codex: 'Codex', claude: 'Claude Code' };

// Plain-language consequence of a delivery method, or null when nothing is at risk.
export function deliveryWarning(provider, delivery) {
  if (delivery.method !== 'unverified') return null;
  const loader = provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md';
  return `${PROVIDER_NAMES[provider] ?? provider} does not load ${delivery.file} by itself. Reference it from ${loader} or the task prompt, or the treatment may never reach the agent.`;
}

// Recognize runs where the agent never started, so they invalidate the
// experiment instead of being scored as the agent failing the task.
export function agentStartFailure(agent, result) {
  if (result.spawnError === 'E2BIG') return `Could not start ${result.command}: the prompt and arguments are too long for a command line (E2BIG). Shorten the task prompt, or have the agent read it from a file.`;
  if (result.spawnError) return `Could not start ${result.command}: ${result.spawnError}. Check that the agent executable is installed and on PATH.`;
  if (agent.provider === 'codex' && Number.isInteger(result.code) && result.code !== 0 && !result.timedOut && typeof result.stdout === 'string') {
    const usage = result.usage ?? {};
    if (!usage.inputTokens && !usage.cachedInputTokens && !usage.outputTokens && codexRefusedBeforeWork(result.stdout)) {
      return 'Codex reported a provider refusal before any recorded model work. Check authentication, model access, and usage limits.';
    }
  }
  if (agent.provider === 'claude') {
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    const usage = result.usage ?? {};
    const consumed = (usage.inputTokens ?? 0) + (usage.cachedInputTokens ?? 0) + (usage.outputTokens ?? 0);
    if (output.includes('[claude-code:unrecognized_model]') && consumed === 0) {
      return `Claude Code did not recognize model ${JSON.stringify(agent.model ?? 'default')}; the agent never ran. Check agent.model.`;
    }
    // Claude Code can count a refused request as a turn. Require its explicit
    // error and no evidence of inference before discarding the experiment.
    const envelope = typeof result.stdout === 'string' ? lastJsonObject(result.stdout) : null;
    if (!result.timedOut && consumed === 0 && (usage.costUsd ?? 0) === 0 && envelope?.type === 'result' && envelope.is_error === true
      && envelope.duration_api_ms === 0 && envelope.modelUsage && typeof envelope.modelUsage === 'object'
      && !Array.isArray(envelope.modelUsage) && Object.keys(envelope.modelUsage).length === 0) {
      return 'Claude Code reported a provider error before inference. Check authentication, model access, and usage limits.';
    }
    // A reported result with zero turns and zero tokens means Claude Code
    // stopped before asking the model anything. A timeout is different: the
    // agent was working, so it stays a scored outcome.
    if (Number.isInteger(result.code) && result.code !== 0 && !result.timedOut && usage.requests === 0 && consumed === 0) {
      return `Claude Code exited with code ${result.code} before its first turn; the agent never ran.`;
    }
  }
  return null;
}

function* codexEvents(stdout) {
  for (const line of stdout.split('\n')) {
    try { const event = JSON.parse(line); if (event && typeof event === 'object') yield event; }
    catch { /* Non-JSON diagnostic lines are expected. */ }
  }
}

function codexRefusedBeforeWork(stdout) {
  const events = [...codexEvents(stdout)];
  if (events[0]?.type !== 'thread.started') return false;
  const last = events.at(-1);
  if (last?.type !== 'turn.failed' || !/^(?:unexpected status (?:401|403|429)\b|quota exceeded\b|you['’]ve hit your usage limit\b)/i.test(last.error?.message ?? '')) return false;
  let turns = 0;
  for (const event of events.slice(1, -1)) {
    if (event.type === 'turn.started') turns++;
    else if (event.type !== 'error' && !(event.type === 'item.completed' && event.item?.type === 'error')) return false;
  }
  return turns === 1;
}

export function parseCodexUsage(stdout) {
  const usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, totalInputTokens: 0, requests: null };
  for (const event of codexEvents(stdout)) {
    const candidate = event.usage ?? event.data?.usage ?? event.item?.usage;
    if (!candidate) continue;
    usage.inputTokens = Math.max(usage.inputTokens, candidate.input_tokens ?? candidate.inputTokens ?? 0);
    usage.cachedInputTokens = Math.max(usage.cachedInputTokens, candidate.cached_input_tokens ?? candidate.cachedInputTokens ?? 0);
    usage.outputTokens = Math.max(usage.outputTokens, candidate.output_tokens ?? candidate.outputTokens ?? 0);
  }
  // Codex counts cached input inside input_tokens and does not report how many
  // model requests a run made.
  usage.totalInputTokens = usage.inputTokens;
  return usage;
}

function lastJsonObject(stdout) {
  try { return JSON.parse(stdout); } catch { /* Diagnostics can precede the result object. */ }
  for (const line of stdout.trim().split('\n').reverse()) {
    try { const value = JSON.parse(line); if (value && typeof value === 'object') return value; } catch { /* Keep looking. */ }
  }
  return null;
}

export function parseClaudeUsage(stdout) {
  const data = lastJsonObject(stdout);
  if (!data) return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, totalInputTokens: 0, requests: null };
  const candidate = data.usage ?? {};
  const inputTokens = candidate.input_tokens ?? 0;
  const cachedInputTokens = (candidate.cache_read_input_tokens ?? 0) + (candidate.cache_creation_input_tokens ?? 0);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens: candidate.output_tokens ?? 0,
    costUsd: data.total_cost_usd ?? null,
    totalInputTokens: inputTokens + cachedInputTokens,
    requests: Number.isInteger(data.num_turns) ? data.num_turns : null,
  };
}

// Flags that keep the experimenter's personal agent setup out of every trial.
// Claude Code: no MCP servers unless the project declares them, and no user
// settings (plugins, hooks). Codex: no ~/.codex/config.toml.
export const ISOLATION_FLAGS = {
  claude: ['--strict-mcp-config', '--setting-sources', 'project,local'],
  codex: ['--ignore-user-config'],
};

// Variables isolation adds to the agent's environment. Claude Code keys its
// auto-memory directory by repository, and every trial worktree belongs to
// the same repository, so without this all trials—both arms, every attempt—
// would share one memory directory: a memory written in one trial could be
// read by a later trial in the other arm.
export const ISOLATION_ENV = {
  claude: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
};

// The environment an agent runs with: the configured environment, then the
// isolation variables, which win over inherited or configured values so a
// stray setting cannot quietly reopen the channel isolation closes.
export function isolationEnvironment(agent) {
  return agent.isolate ? { ...(ISOLATION_ENV[agent.provider] ?? {}) } : {};
}

export function agentEnvironment(agent, environment = {}, source = process.env) {
  return { ...safeEnvironment(environment, source), ...isolationEnvironment(agent) };
}

export function buildCommand(agent, prompt, cwd) {
  if (agent.provider === 'codex') {
    const args = ['exec', '--ephemeral', '--sandbox', 'workspace-write', '--color', 'never', '--json', '-C', cwd];
    if (agent.model) args.push('--model', agent.model);
    if (agent.ignoreUserConfig || agent.isolate) args.push(...ISOLATION_FLAGS.codex);
    args.push(prompt);
    return { command: agent.executable ?? 'codex', args, parseUsage: parseCodexUsage };
  }
  if (agent.provider === 'claude') {
    const args = ['-p', prompt, '--output-format', 'json', '--permission-mode', agent.permissionMode ?? 'acceptEdits', '--max-turns', String(agent.maxTurns ?? 30)];
    if (agent.isolate) args.push(...ISOLATION_FLAGS.claude);
    if (agent.model) args.push('--model', agent.model);
    if (agent.allowedTools?.length) args.push('--allowedTools', agent.allowedTools.join(','));
    if (agent.disallowedTools?.length) args.push('--disallowedTools', agent.disallowedTools.join(','));
    return { command: agent.executable ?? 'claude', args, parseUsage: parseClaudeUsage };
  }
  if (agent.provider === 'command') {
    const variables = { prompt, cwd };
    const [command, ...args] = agent.command.map((part) => interpolate(part, variables));
    return { command, args, parseUsage: () => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null }) };
  }
  throw new Error(`Unsupported real agent provider: ${agent.provider}`);
}

// The command line a trial runs, with the prompt and worktree replaced by
// placeholders so the record is portable and never repeats the task prompt.
export function describeInvocation(agent, environment = {}) {
  if (agent.provider === 'mock') return null;
  const secrets = environmentSecrets(environment, { ...process.env, ...safeEnvironment(environment) });
  const invocation = buildCommand(agent, '[PROMPT]', '[WORKTREE]');
  // Only the variables ContextTest itself adds; the configured environment
  // can hold credentials and never enters a report.
  return { command: redact(invocation.command, secrets), args: invocation.args.map((arg) => redact(arg, secrets)), env: isolationEnvironment(agent) };
}

// Agent behavior changes between CLI releases, so the version belongs in the
// evidence record. Custom commands are never probed: an arbitrary executable
// may not treat --version as harmless.
export async function agentVersion(agent, environment = {}) {
  if (!['codex', 'claude'].includes(agent.provider)) return null;
  const result = await runProcess(agent.executable ?? agent.provider, ['--version'], { env: safeEnvironment(environment), timeoutMs: 30_000 });
  if (result.code !== 0 || result.timedOut) return null;
  return redact((result.stdout || result.stderr).trim().split('\n')[0], environmentSecrets(environment)) || null;
}

// `stdout` and `stderr` are redacted for the record; `raw` holds the output
// as the agent wrote it, which assertions check before anything is redacted.
export async function runAgent({ agent, prompt, cwd, environment, onOutput, mock }) {
  const env = agentEnvironment(agent, environment);
  const secrets = environmentSecrets(environment, { ...process.env, ...env });
  if (agent.provider === 'mock') {
    if (!mock?.command) throw new Error('Mock tasks require mock.command.');
    const [command, ...args] = mock.command.map((part) => interpolate(part, { prompt, cwd }));
    const result = await runProcess(command, args, { cwd, env, timeoutMs: (agent.timeoutMinutes ?? 5) * 60_000, onStdout: onOutput, trial: true });
    return { ...result, stdout: redact(result.stdout, secrets), stderr: redact(result.stderr, secrets), raw: { stdout: result.stdout, stderr: result.stderr }, usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null } };
  }
  const invocation = buildCommand(agent, prompt, cwd);
  const result = await runProcess(invocation.command, invocation.args, {
    cwd,
    env,
    timeoutMs: (agent.timeoutMinutes ?? 20) * 60_000,
    onStdout: onOutput,
    trial: true,
  });
  return {
    ...result,
    stdout: redact(result.stdout, secrets),
    stderr: redact(result.stderr, secrets),
    // Unredacted output, for assertions only; it never enters a report.
    raw: { stdout: result.stdout, stderr: result.stderr },
    usage: invocation.parseUsage(result.stdout),
    invocation: { command: invocation.command, args: invocation.args.map((arg) => arg === prompt ? '[PROMPT]' : redact(arg, secrets)), env: isolationEnvironment(agent) },
  };
}
