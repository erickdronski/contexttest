import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, validateReplication } from '../scripts/replicate-claude.mjs';
import { VERSION } from '../src/lib/utils.mjs';

function testReport() {
  return { commit: fixture, version: VERSION, instructionFile: 'CLAUDE.md', tasks: ['fix'],
    runtime: { agents: [{ version: 'test-only' }] }, comparison: { paired: { pairs: 5 } },
    variants: ['control', 'treatment'].map((name, index) => ({
      name, agent: { provider: 'claude', model: 'claude-opus-5', isolate: true },
      delivery: { method: 'native' }, invocation: { env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } },
      instructions: index ? { mode: 'content', bytes: 32 } : { mode: 'disabled', bytes: 0 },
      trials: Array.from({ length: 5 }, (_, i) => ({ task: 'fix', variant: name, attempt: i + 1, usage: { totalInputTokens: 10, outputTokens: 5 } })),
    })) };
}

test('isolated replication requires the pinned fixture, CLI, arms and complete usage', () => {
  assert.doesNotThrow(() => validateReplication(testReport(), 'test-only'));
  const mutations = [
    r => r.commit = 'other', r => r.runtime.agents[0].version = 'changed', r => r.variants[1].instructions.bytes = 0,
    r => r.variants[1].invocation.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0', r => r.variants[0].agent.isolate = false,
    r => r.variants[0].trials.pop(), r => r.variants[1].trials[0].attempt = 2, r => r.variants[0].trials[0].usage.outputTokens = 0,
    r => r.variants[0].trials[1].infrastructureError = true,
  ];
  for (const mutate of mutations) {
    const report = testReport();
    mutate(report);
    assert.throws(() => validateReplication(report, 'test-only'), /Unverified|Incomplete/);
  }
});
