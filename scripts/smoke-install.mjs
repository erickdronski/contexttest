// Install the packed tarball the three ways a user can without npm
// publication (as a project dependency, globally, and through npx) and run
// an experiment, an ablation, and an aggregate with the installed binary.
// Everything happens under one temporary directory; the script checks at the
// end that no package.json above it was touched.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { withoutRepositoryGitVariables } from '../src/lib/utils.mjs';

const exec = promisify(execFile);
const projectRoot = path.resolve(import.meta.dirname, '..');
const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'contexttest-smoke-'));
const cache = path.join(temporaryRoot, 'npm-cache');
const consumer = path.join(temporaryRoot, 'consumer');
const globalPrefix = path.join(temporaryRoot, 'global');
const environment = {
  ...withoutRepositoryGitVariables(process.env),
  npm_config_cache: cache,
  npm_config_update_notifier: 'false',
  GIT_AUTHOR_NAME: 'ContextTest Smoke',
  GIT_AUTHOR_EMAIL: 'contexttest@localhost',
  GIT_COMMITTER_NAME: 'ContextTest Smoke',
  GIT_COMMITTER_EMAIL: 'contexttest@localhost',
};

async function run(command, args, cwd = consumer) {
  return exec(command, args, { cwd, env: environment, maxBuffer: 10_000_000 });
}

// npm installs into the nearest directory with a package.json. Without one in
// the consumer, a temporary directory inside some project would install into
// that project instead. Record every ancestor manifest to prove it did not.
async function ancestorManifests() {
  const manifests = new Map();
  for (let directory = path.dirname(temporaryRoot); ; directory = path.dirname(directory)) {
    for (const name of ['package.json', 'package-lock.json']) {
      const file = path.join(directory, name);
      const content = await readFile(file).catch(() => null);
      if (content) manifests.set(file, createHash('sha256').update(content).digest('hex'));
    }
    if (path.dirname(directory) === directory) return manifests;
  }
}

const expectVersion = (label, output, version) => {
  if (output.trim() !== version) throw new Error(`${label} printed ${JSON.stringify(output.trim())}, expected ${version}.`);
};

const manifestsBefore = await ancestorManifests();
try {
  await mkdir(consumer, { recursive: true });
  await writeFile(path.join(consumer, 'package.json'), '{\n  "name": "contexttest-smoke-consumer",\n  "private": true\n}\n');
  const packed = await run('npm', ['pack', '--json', '--pack-destination', temporaryRoot], projectRoot);
  const [{ filename }] = JSON.parse(packed.stdout);
  const tarball = path.join(temporaryRoot, filename);
  const { version: expected } = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'));
  await run('npm', ['install', '--prefix', consumer, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', tarball]);
  const bin = path.join(consumer, 'node_modules', '.bin', process.platform === 'win32' ? 'contexttest.cmd' : 'contexttest');
  const version = (await run(bin, ['--version'])).stdout.trim();
  expectVersion('The locally installed CLI', version, expected);

  // The other two ways to get the command without npm publication.
  await run('npm', ['install', '--global', '--prefix', globalPrefix, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', tarball], temporaryRoot);
  const globalBin = process.platform === 'win32' ? path.join(globalPrefix, 'contexttest.cmd') : path.join(globalPrefix, 'bin', 'contexttest');
  expectVersion('The globally installed CLI', (await run(globalBin, ['--version'], temporaryRoot)).stdout, expected);
  expectVersion('npx --package <tarball>', (await run('npx', ['--yes', '--offline', '--package', tarball, 'contexttest', '--version'], temporaryRoot)).stdout, expected);

  await run('git', ['init']);
  await run(bin, ['init']);
  await writeFile(path.join(consumer, 'value.txt'), 'original\n');
  await writeFile(path.join(consumer, 'agent.mjs'), `
    import { readFile, writeFile } from 'node:fs/promises';
    let instructions = ''; try { instructions = await readFile('AGENTS.md', 'utf8'); } catch {}
    await writeFile('value.txt', instructions.includes('MAKE_EXPECTED_CHANGE') ? 'expected\\n' : 'wrong\\n');
  `);
  const configPath = path.join(consumer, 'contexttest.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.project = 'clean-install-smoke';
  config.agent = { provider: 'mock', timeoutMinutes: 1 };
  config.trials = { attempts: 1, concurrency: 1 };
  config.variants = [{ name: 'without', disabled: true }, { name: 'with', content: '# Rules\n\n## Change\n\nMAKE_EXPECTED_CHANGE\n\n## Tone\n\nBe brief.\n' }];
  config.tasks = [{ name: 'change', prompt: 'change value', mock: { command: [process.execPath, 'agent.mjs'] }, assertions: [{ type: 'fileContains', path: 'value.txt', value: 'expected' }] }];
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  await run('git', ['add', '.gitignore', 'AGENTS.candidate.md', 'agent.mjs', 'contexttest.json', 'value.txt']);
  await run('git', ['commit', '-m', 'smoke fixture']);

  const experiment = await run(bin, ['run', '--json']);
  const report = JSON.parse(experiment.stdout.trim());
  if (report.comparison.winner !== 'candidate') throw new Error(`Expected candidate to lead; got ${report.comparison.winner}`);
  for (const artifact of [report.artifacts.json, report.artifacts.html]) await readFile(artifact);

  const ablation = JSON.parse((await run(bin, ['ablate', '--json'])).stdout.trim());
  const readings = ablation.effects.map((effect) => `${effect.section.title}:${effect.reading}`).join(', ');
  if (readings !== 'Change:helps, Tone:no clear effect') throw new Error(`Unexpected ablation readings: ${readings}`);
  await run(bin, ['report', ablation.artifacts.json]);

  const second = JSON.parse((await run(bin, ['run', '--json', '--seed', '3'])).stdout.trim());
  const pooled = JSON.parse((await run(bin, ['aggregate', report.artifacts.json, second.artifacts.json, '--json'])).stdout.trim());
  if (pooled.kind !== 'aggregate' || pooled.comparison.paired.pairs !== 2) throw new Error(`Unexpected aggregate: ${pooled.kind} with ${pooled.comparison.paired.pairs} pairs`);
  await run(bin, ['report', pooled.artifacts.json]);
  const manifestsAfter = await ancestorManifests();
  for (const [file, digest] of manifestsBefore) if (manifestsAfter.get(file) !== digest) throw new Error(`The smoke test changed ${file}, outside its temporary directory.`);
  for (const file of manifestsAfter.keys()) if (!manifestsBefore.has(file)) throw new Error(`The smoke test created ${file}, outside its temporary directory.`);
  process.stdout.write(`Clean-install smoke passed for ContextTest ${version}: project install, global install, and npx from the packed tarball.\n`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
