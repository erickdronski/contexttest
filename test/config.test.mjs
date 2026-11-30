import test from 'node:test';
import assert from 'node:assert/strict';
import { configWarnings, createStarterConfig, resolveVariantAgent, validateConfig, variantAgents } from '../src/lib/config.mjs';

test('starter configuration is valid', () => {
  assert.deepEqual(validateConfig(createStarterConfig()), []);
});

test('rejects ambiguous variants', () => {
  const config = createStarterConfig();
  config.variants[0] = { name: 'ambiguous', disabled: true, content: 'also set' };
  assert.match(validateConfig(config).join('\n'), /exactly one/);
});

test('requires exactly two variants', () => {
  const config = createStarterConfig();
  config.variants.pop();
  assert.match(validateConfig(config).join('\n'), /exactly two/);
});

test('bounds concurrency and attempts', () => {
  const config = createStarterConfig();
  config.trials = { attempts: 0, concurrency: 99 };
  const errors = validateConfig(config).join('\n');
  assert.match(errors, /attempts/);
  assert.match(errors, /concurrency/);
});

test('rejects names that collide directly or after slug normalization', () => {
  const config = createStarterConfig();
  config.variants[1].name = config.variants[0].name;
  config.tasks.push({ ...config.tasks[0], name: 'focused change' });
  const errors = validateConfig(config).join('\n');
  assert.match(errors, /variant names must be unique/);
  assert.match(errors, /task names must remain unique/);
});

test('rejects unsafe paths and malformed assertions before a paid run', () => {
  const config = createStarterConfig();
  config.instructionFile = '../AGENTS.md';
  config.variants[1].source = '/tmp/instructions.md';
  config.tasks[0].assertions = [
    { type: 'command', command: 'npm test' },
    { type: 'allowedPaths', patterns: [] },
    { type: 'fileContains', path: '../../secret', value: '' },
    { type: 'imaginary' },
  ];
  const errors = validateConfig(config).join('\n');
  assert.match(errors, /instructionFile/);
  assert.match(errors, /source/);
  assert.match(errors, /command must be/);
  assert.match(errors, /patterns/);
  assert.match(errors, /path must be relative/);
  assert.match(errors, /not supported/);
});

test('validates setup commands and provider-specific mock commands', () => {
  const config = createStarterConfig();
  config.agent = { provider: 'mock', timeoutMinutes: -1 };
  config.setup = { commands: [['npm', 'ci'], []], timeoutMinutes: 0 };
  const errors = validateConfig(config).join('\n');
  assert.match(errors, /agent.timeoutMinutes/);
  assert.match(errors, /mock.command/);
  assert.match(errors, /setup.commands\[1\]/);
  assert.match(errors, /setup.timeoutMinutes/);
});

test('returns useful errors for structurally malformed JSON without throwing', () => {
  const config = createStarterConfig();
  config.extraTypo = true;
  config.agent = [];
  config.trials = [];
  config.environment = 'all';
  config.variants = [null, 7];
  config.tasks = [null];
  const errors = validateConfig(config).join('\n');
  assert.match(errors, /Unknown top-level property/);
  assert.match(errors, /agent must be an object/);
  assert.match(errors, /trials must be an object/);
  assert.match(errors, /environment must be an object/);
  assert.match(errors, /variants\[0\] must be an object/);
  assert.match(errors, /tasks\[0\] must be an object/);
});

test('isolation is a boolean for providers that support it', () => {
  const config = createStarterConfig();
  config.agent = { provider: 'claude', isolate: 'yes' };
  assert.match(validateConfig(config).join('\n'), /agent.isolate must be a boolean/);
  config.agent = { provider: 'command', command: ['agent'], isolate: true };
  assert.match(validateConfig(config).join('\n'), /agent.isolate is supported only for the codex and claude providers/);
  config.agent = { provider: 'claude', isolate: true };
  assert.deepEqual(validateConfig(config), []);
});

test('a variant agent merges over the default agent unless it names another provider', () => {
  const base = { provider: 'claude', executable: '/opt/claude', maxTurns: 30 };
  assert.deepEqual(resolveVariantAgent(base, { model: 'opus' }), { provider: 'claude', executable: '/opt/claude', maxTurns: 30, model: 'opus' });
  assert.deepEqual(resolveVariantAgent(base, { provider: 'codex', model: 'gpt' }), { provider: 'codex', model: 'gpt' }, 'no Claude executable leaks into Codex');
  assert.deepEqual(resolveVariantAgent(base, { provider: 'claude', maxTurns: 5 }).executable, '/opt/claude');
  const config = createStarterConfig();
  config.variants = [{ name: 'codex', source: 'AGENTS.md' }, { name: 'claude', source: 'AGENTS.md', agent: { provider: 'claude', isolate: true } }];
  assert.deepEqual(validateConfig(config), []);
  assert.deepEqual(variantAgents(config).map((agent) => agent.provider), ['codex', 'claude']);
});

test('validates variant agents as strictly as the default agent', () => {
  const config = createStarterConfig();
  config.variants[0].agent = { provider: 'gemini' };
  config.variants[1].agent = { provider: 'command', isolate: true, maxTurns: 0 };
  const errors = validateConfig(config).join('\n');
  assert.match(errors, /variants\[0\]\.agent\.provider must be codex, claude, command, or mock/);
  assert.match(errors, /variants\[1\]\.agent\.command must be a non-empty string argument array/);
  assert.match(errors, /variants\[1\]\.agent\.isolate is supported only/);
  assert.match(errors, /variants\[1\]\.agent\.maxTurns must be an integer/);
  config.variants[0] = { name: 'baseline', disabled: true, agent: 'claude' };
  config.variants[1] = { name: 'candidate', source: 'AGENTS.md', agnet: { provider: 'claude' } };
  const typos = validateConfig(config).join('\n');
  assert.match(typos, /variants\[0\]\.agent must be an object/);
  assert.match(typos, /Unknown property variants\[1\]\.agnet/, 'a typo must not silently turn a cross-agent run into an A/A test');
});

test('requires mock commands when any variant uses the mock agent', () => {
  const config = createStarterConfig();
  config.variants[1].agent = { provider: 'mock' };
  assert.match(validateConfig(config).join('\n'), /tasks\[0\]\.mock\.command/);
});

test('the published schema and the runtime validator accept the same keys', async () => {
  const { readFile } = await import('node:fs/promises');
  const keys = await import('../src/lib/config.mjs');
  const schema = JSON.parse(await readFile(new URL('../schema/contexttest.schema.json', import.meta.url), 'utf8'));
  const sorted = (items) => [...items].sort();
  const closed = (node) => assert.equal(node.additionalProperties, false, 'every object in the schema rejects unknown keys');
  for (const [node, list] of [
    [schema, keys.TOP_LEVEL_KEYS],
    [schema.properties.variants.items, keys.VARIANT_KEYS],
    [schema.properties.trials, keys.TRIAL_KEYS],
    [schema.properties.setup, keys.SETUP_KEYS],
    [schema.properties.environment, keys.ENVIRONMENT_KEYS],
    [schema.properties.tasks.items, keys.TASK_KEYS],
    [schema.properties.tasks.items.properties.mock, keys.MOCK_KEYS],
    [schema.$defs.agent, keys.AGENT_KEYS],
  ]) {
    closed(node);
    assert.deepEqual(sorted(Object.keys(node.properties)), sorted(list));
  }
  assert.equal(schema.properties.variants.items.properties.agent.$ref, '#/$defs/agent');
  assert.equal(schema.properties.agent.$ref, '#/$defs/agent');
  assert.equal(schema.properties.agent.type, 'object', 'a keyword like required needs a type beside it in strict validators');
  const assertion = schema.$defs.assertion;
  assert.deepEqual(sorted(assertion.properties.type.enum), sorted(Object.keys(keys.ASSERTION_KEYS)));
  for (const [type, fields] of Object.entries(keys.ASSERTION_KEYS)) {
    const branch = assertion.allOf.find((rule) => [rule.if.properties.type.const, ...(rule.if.properties.type.enum ?? [])].includes(type));
    assert.ok(branch, `the schema has a rule for ${type}`);
    assert.deepEqual(sorted(branch.then.propertyNames.enum), sorted(['type', 'label', ...fields]), type);
  }
});

test('a misspelled key in any configuration object is an error that suggests the right one', () => {
  const cases = [
    [(config) => { config.agent.isloate = true; }, /Unknown property agent\.isloate \(did you mean isolate\?\)/],
    [(config) => { config.agent.timoutMinutes = 5; }, /Unknown property agent\.timoutMinutes \(did you mean timeoutMinutes\?\)/],
    [(config) => { config.variants[1].agent = { modle: 'x' }; }, /Unknown property variants\[1\]\.agent\.modle \(did you mean model\?\)/],
    [(config) => { config.tasks[0].asertions = config.tasks[0].assertions; delete config.tasks[0].assertions; }, /Unknown property tasks\[0\]\.asertions \(did you mean assertions\?\)/],
    [(config) => { config.tasks[0].assertions[0].exitcode = 1; }, /Unknown property tasks\[0\]\.assertions\[0\]\.exitcode for a command assertion \(did you mean exitCode\?\)/],
    [(config) => { config.tasks[0].assertions[1].patterns = ['src/**']; }, /Unknown property tasks\[0\]\.assertions\[1\]\.patterns for a maxChangedFiles assertion/],
    [(config) => { config.setup.timeout = 5; }, /Unknown property setup\.timeout/],
    [(config) => { config.environment.alow = ['X']; }, /Unknown property environment\.alow \(did you mean allow\?\)/],
    [(config) => { config.tasks[0].mock = { comand: ['node'] }; }, /Unknown property tasks\[0\]\.mock\.comand \(did you mean command\?\)/],
    [(config) => { config.projcet = 'x'; }, /Unknown top-level property: projcet \(did you mean project\?\)/],
  ];
  for (const [mutate, expected] of cases) {
    const config = createStarterConfig();
    mutate(config);
    assert.match(validateConfig(config).join('\n'), expected);
  }
  const unrelated = createStarterConfig();
  unrelated.agent.somethingElse = true;
  assert.match(validateConfig(unrelated).join('\n'), /Unknown property agent\.somethingElse\.$/m, 'no suggestion when nothing is close');
});

test('a task without assertions is valid but produces a warning', () => {
  const config = createStarterConfig();
  assert.deepEqual(configWarnings(config), []);
  delete config.tasks[0].assertions;
  assert.deepEqual(validateConfig(config), []);
  assert.match(configWarnings(config).join('\n'), /tasks\[0\] \(focused-change\) has no assertions/);
});

test('validates the trial-order seed and rejects unknown trial settings', () => {
  const config = createStarterConfig();
  config.trials = { attempts: 3, seed: 7 };
  assert.deepEqual(validateConfig(config), []);
  for (const seed of [-1, 1.5, 2 ** 32, '7']) {
    config.trials = { seed };
    assert.match(validateConfig(config).join('\n'), /trials.seed must be an integer from 0 to 4294967295/);
  }
  config.trials = { atempts: 5 };
  assert.match(validateConfig(config).join('\n'), /Unknown property trials.atempts/);
});

test('the instruction file cannot live inside .git', () => {
  const config = createStarterConfig();
  config.instructionFile = '.git/config';
  assert.match(validateConfig(config).join('\n'), /instructionFile cannot be inside a \.git directory/);
});

test('the schema states the value rules the runtime enforces where JSON Schema can', async () => {
  const { readFile } = await import('node:fs/promises');
  const schema = JSON.parse(await readFile(new URL('../schema/contexttest.schema.json', import.meta.url), 'utf8'));
  const agent = schema.$defs.agent;
  for (const field of ['model', 'executable']) assert.equal(agent.properties[field].minLength, 1, `agent.${field}`);
  assert.equal(schema.properties.baseRef.minLength, 1);
  assert.equal(schema.properties.tasks.items.properties.ref.minLength, 1);
  assert.ok(agent.allOf.some((rule) => rule.if.properties.provider?.const === 'command' && rule.then.required.includes('command')), 'a command agent needs a command');
  const variableName = '^[A-Za-z_][A-Za-z0-9_]*$';
  assert.equal(schema.properties.environment.properties.allow.items.pattern, variableName);
  assert.equal(schema.properties.environment.properties.set.propertyNames.pattern, variableName);
});
