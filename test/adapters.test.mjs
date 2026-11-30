import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { agentEnvironment, agentStartFailure, agentVersion, buildCommand, deliveryFor, deliveryWarning, describeInvocation, parseClaudeUsage, parseCodexUsage, runAgent } from '../src/lib/adapters.mjs';

test('builds the verified Codex CLI contract without bypass flags', () => {
  const invocation = buildCommand({ provider: 'codex', model: 'gpt-test', ignoreUserConfig: true }, 'do work', '/repo');
  assert.equal(invocation.command, 'codex');
  assert.deepEqual(invocation.args, ['exec', '--ephemeral', '--sandbox', 'workspace-write', '--color', 'never', '--json', '-C', '/repo', '--model', 'gpt-test', '--ignore-user-config', 'do work']);
  assert.equal(invocation.args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
});

test('builds the documented Claude Code print-mode contract', () => {
  const invocation = buildCommand({ provider: 'claude', model: 'sonnet', maxTurns: 8, allowedTools: ['Read', 'Bash(git diff:*)'], disallowedTools: ['WebFetch'] }, 'do work', '/repo');
  assert.equal(invocation.command, 'claude');
  assert.deepEqual(invocation.args, ['-p', 'do work', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--max-turns', '8', '--model', 'sonnet', '--allowedTools', 'Read,Bash(git diff:*)', '--disallowedTools', 'WebFetch']);
  assert.equal(invocation.args.includes('--dangerously-skip-permissions'), false);
});

test('parses provider usage without trusting diagnostic lines', () => {
  const codex = parseCodexUsage('diagnostic\n{"usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":2}}\n{"data":{"usage":{"inputTokens":15,"outputTokens":3}}}');
  assert.deepEqual(codex, { inputTokens: 15, cachedInputTokens: 4, outputTokens: 3, costUsd: null, totalInputTokens: 15, requests: null });
  const claude = parseClaudeUsage(JSON.stringify({ total_cost_usd: 0.012, num_turns: 3, usage: { input_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 7 } }));
  assert.deepEqual(claude, { inputTokens: 20, cachedInputTokens: 7, outputTokens: 7, costUsd: 0.012, totalInputTokens: 27, requests: 3 });
  assert.deepEqual(parseClaudeUsage('not json'), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, totalInputTokens: 0, requests: null });
  assert.equal(parseClaudeUsage(`warning: diagnostic\n${JSON.stringify({ num_turns: 2, usage: { input_tokens: 9 } })}`).inputTokens, 9);
});

test('command adapter substitutes prompt and cwd as complete arguments', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'contexttest-adapter-'));
  const result = await runAgent({
    agent: { provider: 'command', command: [process.execPath, '-e', 'process.stdout.write(process.argv.slice(1).join("|"))', '{prompt}', '{cwd}'] },
    prompt: 'prompt with spaces; $(not-a-shell)', cwd, environment: { inherit: false },
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, `prompt with spaces; $(not-a-shell)|${cwd}`);
});

test('mock adapter redacts secrets from captured output', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'contexttest-mock-'));
  const result = await runAgent({
    agent: { provider: 'mock' }, mock: { command: [process.execPath, '-e', 'process.stdout.write("sk-abcdefghijklmnopqrstuvwxyz")'] },
    prompt: 'unused', cwd, environment: { inherit: false },
  });
  assert.equal(result.stdout, '[REDACTED]');
});

test('mock adapter requires a command', async () => {
  await assert.rejects(() => runAgent({ agent: { provider: 'mock' }, prompt: 'x', cwd: process.cwd(), environment: {} }), /mock\.command/i);
});

test('knows which instruction files each provider loads by itself', () => {
  assert.deepEqual(deliveryFor('codex', 'AGENTS.md'), { file: 'AGENTS.md', method: 'native', bridgedVia: null });
  assert.deepEqual(deliveryFor('claude', 'CLAUDE.md'), { file: 'CLAUDE.md', method: 'native', bridgedVia: null });
  assert.deepEqual(deliveryFor('claude', 'AGENTS.md'), { file: 'AGENTS.md', method: 'bridged', bridgedVia: 'CLAUDE.md @import', bridge: 'CLAUDE.md' });
  assert.equal(deliveryFor('claude', 'packages/api/AGENTS.md').bridge, 'packages/api/CLAUDE.md');
  assert.equal(deliveryFor('claude', 'docs/rules.md').method, 'unverified');
  assert.equal(deliveryFor('codex', 'CLAUDE.md').method, 'unverified');
  assert.equal(deliveryFor('mock', 'AGENTS.md').method, 'unknown');
  assert.match(deliveryWarning('claude', deliveryFor('claude', 'docs/rules.md')), /Claude Code does not load docs\/rules\.md/);
  assert.equal(deliveryWarning('claude', deliveryFor('claude', 'AGENTS.md')), null);
});

test('classifies an unrecognized Claude model as a run that never started', () => {
  const stdout = `[claude-code:unrecognized_model]\n${JSON.stringify({ type: 'result', is_error: true, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } })}`;
  const result = { command: 'claude', code: 1, stdout, stderr: '', usage: parseClaudeUsage(stdout) };
  assert.match(agentStartFailure({ provider: 'claude', model: 'claude-opus-5-5' }, result), /did not recognize model "claude-opus-5-5"; the agent never ran/);
  const ran = { ...result, usage: { inputTokens: 1200, cachedInputTokens: 0, outputTokens: 30 } };
  assert.equal(agentStartFailure({ provider: 'claude' }, ran), null);
  assert.equal(agentStartFailure({ provider: 'codex' }, { ...result, usage: {} }), null);
});

test('a Claude result with no turns is a start failure, but a timeout is a scored outcome', () => {
  const stdout = JSON.stringify({ type: 'result', is_error: true, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } });
  const result = { command: 'claude', code: 1, timedOut: false, stdout, stderr: '', usage: parseClaudeUsage(stdout) };
  assert.match(agentStartFailure({ provider: 'claude' }, result), /exited with code 1 before its first turn/);
  assert.equal(agentStartFailure({ provider: 'claude' }, { ...result, timedOut: true }), null);
  assert.equal(agentStartFailure({ provider: 'claude' }, { ...result, stdout: '', usage: parseClaudeUsage('') }), null, 'no result object: the agent may have crashed mid-run');
});

test('Claude authentication and quota refusals can report a turn without running the model', () => {
  const envelope = {
    type: 'result', subtype: 'success', is_error: true, num_turns: 1,
    duration_api_ms: 0, modelUsage: {}, usage: { input_tokens: 0, output_tokens: 0 },
  };
  function classify(changes = {}, options = {}) {
    const stdout = JSON.stringify({ ...envelope, ...changes });
    return agentStartFailure({ provider: 'claude' }, { code: 1, stdout, usage: parseClaudeUsage(stdout), ...options });
  }
  assert.match(classify(), /provider error before inference/);
  assert.match(classify({ api_error_status: 429 }), /provider error before inference/);
  assert.equal(classify({ is_error: false }), null);
  assert.equal(classify({ usage: { cache_read_input_tokens: 10 } }), null);
  assert.equal(classify({ total_cost_usd: 0.01 }), null);
  assert.equal(classify({ modelUsage: { example: {} } }), null);
  assert.equal(classify({ duration_api_ms: 20 }), null);
  assert.equal(classify({ modelUsage: undefined }), null);
  assert.equal(classify({}, { timedOut: true }), null);
});

test('Codex provider refusals before work invalidate the run, and mid-trial failures stay scored', () => {
  const started = [{ type: 'thread.started' }, { type: 'item.completed', item: { type: 'error', message: 'Using fallback model metadata.' } }, { type: 'turn.started' }];
  function classify(message, extra = [], options = {}, prefix = started) {
    const events = [...prefix, ...extra, { type: 'error', message }, { type: 'turn.failed', error: { message } }];
    const stdout = events.map((event) => JSON.stringify(event)).join('\n');
    return agentStartFailure({ provider: 'codex' }, { code: 1, stdout, usage: parseCodexUsage(stdout), ...options });
  }
  const quota = 'Quota exceeded. Check your plan and billing details.';
  assert.match(classify('unexpected status 401 Unauthorized: Invalid API key'), /Codex reported a provider refusal/);
  assert.match(classify(quota), /Codex reported a provider refusal/);
  assert.equal(classify('stream disconnected before completion'), null);
  assert.equal(classify(quota, [{ type: 'item.started', item: { type: 'command_execution' } }]), null);
  assert.equal(classify(quota, [{ type: 'turn.completed', usage: { input_tokens: 10 } }]), null);
  assert.equal(classify(quota, [], { timedOut: true }), null);
  assert.equal(classify(quota, [], {}, [{ type: 'turn.started' }]), null, 'truncated archived output has no thread start');
});

test('a missing agent executable is a start failure, not an agent failure', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'contexttest-missing-agent-'));
  const result = await runAgent({ agent: { provider: 'command', command: ['contexttest-definitely-missing-agent'] }, prompt: 'x', cwd, environment: { inherit: false } });
  assert.equal(result.spawnError, 'ENOENT');
  assert.match(agentStartFailure({ provider: 'command' }, result), /Could not start contexttest-definitely-missing-agent: ENOENT/);
});

test('isolation keeps user-level agent setup out of trials', () => {
  const claude = buildCommand({ provider: 'claude', isolate: true, model: 'sonnet' }, 'do work', '/repo');
  assert.deepEqual(claude.args, ['-p', 'do work', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--max-turns', '30', '--strict-mcp-config', '--setting-sources', 'project,local', '--model', 'sonnet']);
  assert.equal(claude.args.includes('--mcp-config'), false, 'strict MCP config with no server list means no MCP servers');
  const codex = buildCommand({ provider: 'codex', isolate: true, ignoreUserConfig: true }, 'do work', '/repo');
  assert.deepEqual(codex.args.filter((arg) => arg === '--ignore-user-config'), ['--ignore-user-config']);
});

test('records a portable invocation without the prompt, worktree, or secrets', () => {
  assert.deepEqual(describeInvocation({ provider: 'codex', isolate: true }).args, ['exec', '--ephemeral', '--sandbox', 'workspace-write', '--color', 'never', '--json', '-C', '[WORKTREE]', '--ignore-user-config', '[PROMPT]']);
  const custom = describeInvocation({ provider: 'command', command: ['agent', '--token', 'sk-abcdefghijklmnopqrstuvwxyz', '--cwd', '{cwd}', '{prompt}'] });
  assert.deepEqual(custom.args, ['--token', '[REDACTED]', '--cwd', '[WORKTREE]', '[PROMPT]']);
  assert.equal(describeInvocation({ provider: 'mock' }), null);
});

test('captures the agent CLI version without probing custom commands', async () => {
  assert.equal(await agentVersion({ provider: 'claude', executable: process.execPath }, { inherit: false }), process.version);
  assert.equal(await agentVersion({ provider: 'command', command: [process.execPath] }, {}), null);
  assert.equal(await agentVersion({ provider: 'codex', executable: 'contexttest-definitely-missing-codex' }, {}), null);
});

test('isolated Claude Code trials disable auto-memory whether the environment is inherited or not', () => {
  const source = { PATH: '/bin', HOME: '/home/user', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', UNRELATED: 'kept only when inherited' };
  const isolated = { provider: 'claude', isolate: true };
  const minimal = agentEnvironment(isolated, { inherit: false }, source);
  assert.equal(minimal.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  assert.equal(minimal.UNRELATED, undefined, 'isolation adds one variable; it does not widen the environment');
  const inherited = agentEnvironment(isolated, { inherit: true }, source);
  assert.equal(inherited.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1', 'an inherited 0 cannot reopen the shared memory directory');
  assert.equal(inherited.UNRELATED, 'kept only when inherited');
  assert.equal(agentEnvironment(isolated, { set: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: 'false' } }, source).CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  assert.equal(agentEnvironment({ provider: 'claude' }, { inherit: false }, source).CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined, 'without isolation nothing is added');
  assert.equal(agentEnvironment({ provider: 'codex', isolate: true }, { inherit: false }, source).CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined);
  assert.deepEqual(describeInvocation(isolated).env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  assert.deepEqual(describeInvocation({ provider: 'claude' }).env, {});
  assert.deepEqual(describeInvocation({ provider: 'codex', isolate: true }).env, {});
});

test('configured values reach the agent and are redacted the same way with or without inheritance', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'contexttest-set-env-'));
  const secret = 'configured-secret-value';
  // A secret-named configured value comes back redacted in both modes; an
  // ordinary one comes back as written. Raw output keeps both for assertions.
  const print = [process.execPath, '-e', 'const { AGENT_MODE, DEPLOY_TOKEN } = process.env; process.stdout.write(`${AGENT_MODE === "configured"}|${DEPLOY_TOKEN === "configured-secret-value"}|${AGENT_MODE}|${DEPLOY_TOKEN}`)'];
  for (const inherit of [false, true]) {
    const result = await runAgent({ agent: { provider: 'mock' }, mock: { command: print }, prompt: 'unused', cwd, environment: { inherit, set: { AGENT_MODE: 'configured', DEPLOY_TOKEN: secret } } });
    assert.equal(result.stdout, 'true|true|configured|[REDACTED]', `inherit: ${inherit}`);
    assert.equal(result.raw.stdout, `true|true|configured|${secret}`, `inherit: ${inherit}`);
  }
  // Isolation still applies last, so configuration cannot reopen auto-memory.
  for (const inherit of [false, true]) {
    const env = agentEnvironment({ provider: 'claude', isolate: true }, { inherit, set: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0', AGENT_MODE: 'configured' } }, { PATH: '/bin' });
    assert.deepEqual([env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, env.AGENT_MODE], ['1', 'configured'], `inherit: ${inherit}`);
  }
});

test('a prompt too long for a command line is named as the cause', () => {
  assert.match(agentStartFailure({ provider: 'codex' }, { command: 'codex', spawnError: 'E2BIG' }), /too long for a command line \(E2BIG\)/);
});
