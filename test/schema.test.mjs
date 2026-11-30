import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStarterConfig, validateConfig } from '../src/lib/config.mjs';
import { strictProblems, validate } from './support/json-schema.mjs';
import { assertMatchesReportSchema, reportSchema } from './support/report-schema.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configSchema = JSON.parse(await readFile(path.join(repository, 'schema/contexttest.schema.json'), 'utf8'));
const read = async (file) => JSON.parse(await readFile(path.join(repository, file), 'utf8'));

async function exampleReports() {
  const found = [];
  const walk = async (directory) => {
    for (const entry of await readdir(path.join(repository, directory), { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(target);
      else if (entry.name === 'report.json') found.push(target);
    }
  };
  await walk('examples');
  return found.sort();
}

test('both schemas follow the rules strict JSON Schema validators enforce', () => {
  // Ajv 8 with `strict: true` compiles both (checked when they changed);
  // these are the rules a later edit is most likely to break.
  assert.deepEqual(strictProblems(configSchema), []);
  assert.deepEqual(strictProblems(reportSchema), []);
  assert.equal(configSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(reportSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
});

test('the test validator refuses keywords it does not implement instead of skipping them', () => {
  assert.throws(() => validate({ type: 'string', format: 'email' }, 'x'), /Unsupported JSON Schema keyword "format"/);
  assert.deepEqual(validate({ $ref: '#/$defs/n', $defs: { n: { type: 'integer', minimum: 1 } } }, 0), ['$ must be at least 1']);
});

test('every committed report, and a preserved 0.2.0 report, matches the report schema with every field declared', async () => {
  const files = [...await exampleReports(), 'test/fixtures/report-v0.2.0.json'];
  assert.equal(files.length, 6);
  for (const file of files) assertMatchesReportSchema(await read(file), file);
});

test('the report schema rejects reports the reporter could not render or that hold impossible values', async () => {
  const experiment = await read('examples/calculator/output/report.json');
  const ablation = await read('examples/ablation/output/report.json');
  const errors = (report) => validate(reportSchema, report);
  const { arms, ...armless } = ablation;
  assert.match(errors(armless).join('\n'), /must have property "arms"/);
  const impossible = structuredClone(experiment);
  impossible.variants[0].trials[0].score = 7;
  assert.match(errors(impossible).join('\n'), /\$\.variants\[0\]\.trials\[0\]\.score must be at most 1/);
  const three = { ...experiment, variants: [...experiment.variants, experiment.variants[0]] };
  assert.match(errors(three).join('\n'), /\$\.variants must have at most 2 item\(s\)/);
  assert.match(errors({ ...experiment, kind: 'benchmark' }).join('\n'), /\$\.kind must be one of/);
  assert.match(errors({ ...experiment, comparison: { ...experiment.comparison, winner: 'with-instructions' } }).join('\n'), /\$\.comparison\.winner must be one of "candidate", "baseline", "tie"/);
  assert.match(errors({ ...experiment, schemaVersion: 2 }).join('\n'), /\$\.schemaVersion must be 1/);
  const undocumented = { ...experiment, surprise: true };
  assert.deepEqual(errors(undocumented), [], 'the published schema lets fields grow within a schema version');
  assert.throws(() => assertMatchesReportSchema(undocumented), /has undeclared property "surprise"/, 'tests still require every field to be declared');
});

test('every complete configuration in the repository and the README is valid for the schema and the runtime', async () => {
  const readme = await readFile(path.join(repository, 'README.md'), 'utf8');
  const fromReadme = [...readme.matchAll(/^```json\n([\s\S]*?)^```$/gm)].map((match) => { try { return JSON.parse(match[1]); } catch { return null; } }).filter((value) => value?.version === 1);
  assert.ok(fromReadme.length >= 1, 'the README shows a complete configuration');
  const configs = [
    ['starter', createStarterConfig()],
    ['examples/calculator/contexttest.json', await read('examples/calculator/contexttest.json')],
    ['examples/ablation/contexttest.json', await read('examples/ablation/contexttest.json')],
    ...fromReadme.map((config, index) => [`README complete configuration ${index + 1}`, config]),
  ];
  for (const [label, config] of configs) {
    assert.deepEqual(validate(configSchema, config), [], `${label}: schema`);
    assert.deepEqual(validateConfig(config), [], `${label}: runtime validator`);
  }
});

// The schema and the runtime validator must agree on every probe, except the
// rules only the runtime can apply, which ROADMAP.md lists.
test('the configuration schema and the runtime validator agree, except where only the runtime can check', () => {
  const base = () => structuredClone({
    version: 1, project: 'p', agent: { provider: 'codex' },
    variants: [{ name: 'without', disabled: true }, { name: 'with', source: 'AGENTS.candidate.md' }],
    tasks: [{ name: 't', prompt: 'do it', assertions: [{ type: 'command', command: ['npm', 'test'] }] }],
  });
  const probe = (label, edit, expected) => {
    const config = base();
    edit(config);
    const schemaAccepts = validate(configSchema, config).length === 0;
    const runtimeAccepts = validateConfig(config).length === 0;
    return { label, schemaAccepts, runtimeAccepts, expected };
  };
  const agreeing = [
    probe('the base configuration', () => {}, true),
    probe('no agent provider', (c) => { delete c.agent.provider; }, false),
    probe('an unknown top-level key', (c) => { c.extra = 1; }, false),
    probe('a misspelled agent key', (c) => { c.agent.isloate = true; }, false),
    probe('a misspelled task key', (c) => { c.tasks[0].asertions = []; }, false),
    probe('a key another assertion type uses', (c) => { c.tasks[0].assertions[0].value = 3; }, false),
    probe('attempts of 0', (c) => { c.trials = { attempts: 0 }; }, false),
    probe('attempts of 1.5', (c) => { c.trials = { attempts: 1.5 }; }, false),
    probe('concurrency of 9', (c) => { c.trials = { concurrency: 9 }; }, false),
    probe('a negative seed', (c) => { c.trials = { seed: -1 }; }, false),
    probe('an empty baseRef', (c) => { c.baseRef = ''; }, false),
    probe('a command agent without a command', (c) => { c.agent = { provider: 'command' }; }, false),
    probe('isolate on a custom command agent', (c) => { c.agent = { provider: 'command', command: ['x'], isolate: true }; }, false),
    probe('an invalid variable name in allow', (c) => { c.environment = { allow: ['1BAD'] }; }, false),
    probe('an object as a set value', (c) => { c.environment = { set: { MODE: {} } }; }, false),
    probe('one variant', (c) => { c.variants.pop(); }, false),
    probe('a variant with source and content', (c) => { c.variants[1].content = 'x'; }, false),
    probe('an empty command assertion', (c) => { c.tasks[0].assertions[0].command = []; }, false),
    probe('a negative diff limit', (c) => { c.tasks[0].assertions = [{ type: 'maxDiffLines', value: -1 }]; }, false),
    probe('fileContains without a value', (c) => { c.tasks[0].assertions = [{ type: 'fileContains', path: 'a.txt' }]; }, false),
    probe('an empty stdoutContains value', (c) => { c.tasks[0].assertions = [{ type: 'stdoutContains', value: '' }]; }, false),
    probe('a timeout above 1440 minutes', (c) => { c.agent.timeoutMinutes = 1441; }, false),
    probe('every optional section, valid', (c) => {
      c.baseRef = 'main'; c.instructionFile = 'docs/AGENTS.md'; c.trials = { attempts: 5, concurrency: 2, seed: 7 };
      c.setup = { commands: [['npm', 'ci']], timeoutMinutes: 5 }; c.environment = { inherit: true, allow: ['OPENAI_API_KEY'], deny: ['NPM_TOKEN'], set: { MODE: 'ci', LEVEL: 2 } };
      c.variants[1].agent = { model: 'other-model' };
    }, true),
  ];
  for (const result of agreeing) {
    assert.deepEqual([result.schemaAccepts, result.runtimeAccepts], [result.expected, result.expected], result.label);
  }
  // Rules JSON Schema cannot state; ROADMAP.md names each one.
  const runtimeOnly = [
    probe('an absolute variant source', (c) => { c.variants[1].source = '/etc/hosts'; }),
    probe('a variant source outside the project', (c) => { c.variants[1].source = '../outside.md'; }),
    probe('duplicate variant names', (c) => { c.variants[1].name = 'without'; }),
    probe('duplicate task names', (c) => { c.tasks.push({ ...c.tasks[0] }); }),
    probe('an instructionFile inside .git', (c) => { c.instructionFile = '.git/config'; }),
    probe('an empty executable in a command array', (c) => { c.tasks[0].assertions[0].command = ['', 'test']; }),
    probe('a mock agent task without mock.command', (c) => { c.agent = { provider: 'mock' }; }),
    probe('a variant agent whose isolate merges onto an inherited custom command', (c) => { c.agent = { provider: 'command', command: ['x'] }; c.variants[1].agent = { isolate: true }; }),
  ];
  for (const result of runtimeOnly) assert.deepEqual([result.schemaAccepts, result.runtimeAccepts], [true, false], result.label);
});
