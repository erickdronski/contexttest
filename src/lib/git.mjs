import { copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exists, isPathInside, runProcess, withoutRepositoryGitVariables } from './utils.mjs';

let worktreeMutationChain = Promise.resolve();

function serializeWorktreeMutation(operation) {
  const next = worktreeMutationChain.then(operation, operation);
  worktreeMutationChain = next.catch(() => {});
  return next;
}

async function git(args, cwd, options = {}) {
  const result = await runProcess('git', args, { cwd, env: withoutRepositoryGitVariables(options.env ?? process.env), timeoutMs: options.timeoutMs ?? 120_000 });
  if (result.code !== 0 && !options.allowFailure) throw new Error(`git ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  return result;
}

async function detailsOrNull(target) {
  try { return await lstat(target); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function assertGitRepository(root) {
  const result = await git(['rev-parse', '--show-toplevel'], root, { allowFailure: true });
  if (result.code !== 0) throw new Error('ContextTest must run inside a Git repository.');
  return result.stdout.trim();
}

export async function createWorktree({ repository, destination, ref, env }) {
  await mkdir(path.dirname(destination), { recursive: true });
  await serializeWorktreeMutation(async () => {
    const result = await git(['worktree', 'add', '--detach', destination, ref], repository, { env, allowFailure: true });
    if (result.code !== 0) throw new Error(`Could not create trial worktree at ${destination}:\n${result.stderr || result.stdout}`);
  });
}

export async function removeWorktree({ repository, destination, worktreeRoot, env }) {
  if (!isPathInside(worktreeRoot, destination) || path.resolve(destination) === path.resolve(worktreeRoot)) throw new Error(`Refusing to remove unsafe worktree path: ${destination}`);
  await serializeWorktreeMutation(async () => {
    await git(['worktree', 'remove', '--force', destination], repository, { env, allowFailure: true });
    if (await exists(destination)) await rm(destination, { recursive: true, force: true });
    await git(['worktree', 'prune'], repository, { env, allowFailure: true });
  });
}

async function resolveVariantSource(root, source) {
  const target = path.resolve(root, source);
  if (!isPathInside(root, target)) throw new Error(`Variant source escapes the project root: ${source}`);
  const [realRoot, realSource] = await Promise.all([realpath(root), realpath(target)]);
  if (!isPathInside(realRoot, realSource)) throw new Error(`Variant source traverses a symlink outside the project root: ${source}`);
  if (!(await lstat(realSource)).isFile()) throw new Error(`Variant source is not a regular file: ${source}`);
  return target;
}

// The exact bytes a variant writes to the instruction file, or null when the
// variant removes it. Sources pass the same containment checks as applyVariant.
export async function readVariantInstructions({ root, variant }) {
  if (variant.disabled) return null;
  if (typeof variant.content === 'string') return Buffer.from(variant.content, 'utf8');
  return readFile(await resolveVariantSource(root, variant.source));
}

export async function applyVariant({ root, worktree, instructionFile, variant }) {
  const destination = path.resolve(worktree, instructionFile);
  if (!isPathInside(worktree, destination)) throw new Error(`instructionFile escapes the worktree: ${instructionFile}`);
  await mkdir(path.dirname(destination), { recursive: true });
  const [realWorktree, realParent] = await Promise.all([realpath(worktree), realpath(path.dirname(destination))]);
  if (!isPathInside(realWorktree, realParent)) throw new Error(`instructionFile traverses a symlink outside the worktree: ${instructionFile}`);
  const destinationDetails = await detailsOrNull(destination);
  if (variant.disabled) {
    if (destinationDetails) await unlink(destination);
  } else if (variant.source) {
    const source = await resolveVariantSource(root, variant.source);
    if (destinationDetails?.isSymbolicLink()) throw new Error(`Refusing symlinked instruction destination: ${instructionFile}`);
    await copyFile(source, destination);
  } else {
    if (destinationDetails?.isSymbolicLink()) throw new Error(`Refusing symlinked instruction destination: ${instructionFile}`);
    await writeFile(destination, variant.content, 'utf8');
  }
}

// Write the same CLAUDE.md import into every arm so Claude Code reads the
// instruction file under test. The arm without instructions gets the bridge
// too: only the imported file differs between arms, never the bridge. It is
// written before the trial baseline, so it never counts as an agent change.
export async function applyDeliveryBridge({ worktree, bridge, importLine, target }) {
  const destination = path.resolve(worktree, bridge);
  const targetPath = path.resolve(worktree, target);
  if (!isPathInside(worktree, destination)) throw new Error(`Instruction bridge escapes the worktree: ${bridge}`);
  await mkdir(path.dirname(destination), { recursive: true });
  const [realWorktree, realParent] = await Promise.all([realpath(worktree), realpath(path.dirname(destination))]);
  if (!isPathInside(realWorktree, realParent)) throw new Error(`Instruction bridge traverses a symlink outside the worktree: ${bridge}`);
  const details = await detailsOrNull(destination);
  if (details?.isSymbolicLink()) {
    // A repository that already links CLAUDE.md to AGENTS.md needs no bridge.
    // Writing through any other link could modify files outside the treatment.
    if (path.resolve(path.dirname(destination), await readlink(destination)) === targetPath) return 'symlinked';
    throw new Error(`Refusing to write an instruction bridge through symlinked ${bridge}.`);
  }
  if (details && !details.isFile()) throw new Error(`Instruction bridge path is not a regular file: ${bridge}`);
  if (!details) { await writeFile(destination, `${importLine}\n`, 'utf8'); return 'created'; }
  const existing = await readFile(destination, 'utf8');
  const imports = new Set([importLine, importLine.replace('@', '@./')]);
  if (existing.split(/\r?\n/).some((line) => imports.has(line.trim()))) return 'already-imported';
  const separator = !existing ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  await writeFile(destination, `${existing}${separator}${importLine}\n`, 'utf8');
  return 'appended';
}

export async function pathExistsAtRef(repository, ref, file) {
  const result = await git(['cat-file', '-e', `${ref}:${file.replaceAll('\\', '/')}`], repository, { allowFailure: true });
  return result.code === 0;
}

// Commit everything ContextTest wrote before the agent starts (instruction
// file, bridge, setup output) and return that commit. Every change
// measurement is taken against it, so work an agent commits, stages, or
// leaves in the working tree is counted the same way.
export async function snapshotTrialBaseline(worktree) {
  await git(['add', '--all'], worktree);
  const staged = await git(['diff', '--cached', '--quiet'], worktree, { allowFailure: true });
  if (staged.code !== 0) {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'ContextTest', GIT_AUTHOR_EMAIL: 'contexttest@localhost',
      GIT_COMMITTER_NAME: 'ContextTest', GIT_COMMITTER_EMAIL: 'contexttest@localhost',
    };
    await git(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'contexttest: establish trial baseline'], worktree, { env });
  }
  return headCommit(worktree);
}

// Null when the worktree is still a working tree of its own; otherwise why
// it cannot be measured. An agent that deletes the worktree, or its `.git`
// file, would otherwise have Git find the enclosing repository and report
// that repository's files as the agent's changes.
export async function worktreeDamage(worktree) {
  if (!await exists(worktree)) return 'The agent deleted its worktree, so its changes cannot be measured.';
  const top = await git(['rev-parse', '--show-toplevel'], worktree, { allowFailure: true });
  const [expected, actual] = await Promise.all([realpath(worktree), top.code === 0 ? realpath(top.stdout.trim()).catch(() => top.stdout.trim()) : null]);
  if (actual !== expected) return "The agent removed or replaced its worktree's Git metadata (.git), so its changes cannot be measured.";
  return null;
}

export async function headCommit(worktree) {
  return (await git(['rev-parse', '--verify', 'HEAD^{commit}'], worktree)).stdout.trim();
}

// Git quotes unusual path names in line-oriented output; NUL-separated output
// keeps every name exactly as it is on disk.
const nulSeparated = (stdout) => stdout.split('\0').filter(Boolean);

// Renames count as the old path removed and the new path added, so a staged
// or committed rename measures the same as an unstaged one and a path rule
// sees both names.
const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv'];

async function untrackedFiles(worktree) {
  return nulSeparated((await git(['ls-files', '-z', '--others', '--exclude-standard'], worktree)).stdout);
}

export async function changedFiles(worktree, baseline = 'HEAD') {
  const tracked = await git(['diff', '--name-only', '-z', ...DIFF_FLAGS, baseline, '--'], worktree);
  return [...new Set([...nulSeparated(tracked.stdout), ...await untrackedFiles(worktree)])].sort();
}

export async function diffStats(worktree, baseline = 'HEAD') {
  const tracked = await git(['diff', '--numstat', '-z', ...DIFF_FLAGS, baseline, '--'], worktree);
  let additions = 0;
  let deletions = 0;
  // Each record is "added<TAB>deleted<TAB>path"; binary files report "-".
  for (const record of nulSeparated(tracked.stdout)) {
    const [add, del] = record.split('\t');
    additions += Number(add) || 0;
    deletions += Number(del) || 0;
  }
  for (const file of await untrackedFiles(worktree)) {
    try {
      const target = path.join(worktree, file);
      if ((await lstat(target)).isSymbolicLink()) continue;
      const content = await readFile(target);
      if (content.includes(0)) continue;
      const text = content.toString('utf8');
      additions += text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
    } catch { /* Unreadable and binary files still count as changed files, but not text lines. */ }
  }
  return { additions, deletions, total: additions + deletions };
}

// Everything a trial worktree shares with the main repository and the user's
// checkout: refs (branches, tags, the stash), local configuration, hook
// files, and the main working tree. Paths under `exclude` (ContextTest's own
// state and report directories) are ignored. Values are kept only to compare
// them; descriptions of a change name keys and paths, never config values,
// which can hold credentials.
export async function sharedStateSnapshot(repository, { exclude = [] } = {}) {
  const [refs, config, commonDir, status] = await Promise.all([
    git(['for-each-ref', '--format=%(objectname) %(refname)'], repository),
    git(['config', '--local', '--null', '--list'], repository, { allowFailure: true }),
    git(['rev-parse', '--git-common-dir'], repository),
    git(['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules'], repository),
  ]);
  const refMap = new Map(refs.stdout.split('\n').filter(Boolean).map((line) => { const space = line.indexOf(' '); return [line.slice(space + 1), line.slice(0, space)]; }));
  const configMap = new Map();
  for (const entry of nulSeparated(config.stdout)) {
    const newline = entry.indexOf('\n');
    const key = newline === -1 ? entry : entry.slice(0, newline);
    configMap.set(key, [...(configMap.get(key) ?? []), newline === -1 ? '' : entry.slice(newline + 1)]);
  }
  const hooks = new Map();
  const hooksDirectory = path.join(path.resolve(repository, commonDir.stdout.trim()), 'hooks');
  for (const name of await readdir(hooksDirectory).catch(() => [])) {
    const details = await lstat(path.join(hooksDirectory, name)).catch(() => null);
    if (details) hooks.set(name, `${details.size}:${details.mtimeMs}`);
  }
  const excluded = (file) => exclude.some((prefix) => file === prefix || file.startsWith(`${prefix}/`));
  const checkout = new Map();
  const entries = nulSeparated(status.stdout);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (/^[RC]/.test(entry)) index += 1;
    const file = entry.slice(3).replace(/\/$/, '');
    if (!file || excluded(file)) continue;
    const details = await lstat(path.join(repository, file)).catch(() => null);
    checkout.set(file, `${entry.slice(0, 2)}:${details ? `${details.size}:${details.mtimeMs}` : 'missing'}`);
  }
  return { refs: refMap, config: configMap, hooks, checkout };
}

// Plain descriptions of what changed between two snapshots.
export function describeSharedStateChanges(before, after) {
  const changes = [];
  const compare = (field, label, same = (left, right) => left === right) => {
    for (const [key, value] of after[field]) {
      if (!before[field].has(key)) changes.push(`${label} ${key} added`);
      else if (!same(before[field].get(key), value)) changes.push(`${label} ${key} changed`);
    }
    for (const key of before[field].keys()) if (!after[field].has(key)) changes.push(`${label} ${key} removed`);
  };
  compare('refs', 'ref');
  compare('config', 'config', (left, right) => JSON.stringify(left) === JSON.stringify(right));
  compare('hooks', 'hook');
  compare('checkout', 'main checkout file');
  return changes;
}

// HTTP authorization headers that Git would send from this repository or
// from its trial worktrees. actions/checkout stores the job token this way
// unless `persist-credentials: false` is set: directly as
// http.<url>.extraheader, or through includeIf entries whose included file
// sets it, one of them for every worktree of the repository. Returns where
// each header comes from, never the header itself.
export async function persistedGitCredentials(repository) {
  const found = [];
  const headers = await git(['config', '--show-origin', '--get-regexp', '^http\\..*extraheader$'], repository, { allowFailure: true });
  for (const line of headers.stdout.split('\n').filter(Boolean)) {
    const [origin, rest = ''] = line.split('\t');
    found.push(`${rest.split(' ')[0]} (${origin})`);
  }
  // NUL-separated records ("key\nvalue"): an includeIf key names a path,
  // and a path with a space would split a line-oriented record in the wrong
  // place, hiding the credential.
  const includes = await git(['config', '--local', '--null', '--get-regexp', '^includeif\\.'], repository, { allowFailure: true });
  for (const record of nulSeparated(includes.stdout)) {
    const newline = record.indexOf('\n');
    if (newline === -1) continue;
    const key = record.slice(0, newline);
    const file = path.resolve(repository, '.git', record.slice(newline + 1));
    const text = await readFile(file, 'utf8').catch(() => '');
    if (/^\s*extraheader\s*=/im.test(text) && !found.some((entry) => entry.includes(file))) found.push(`a file included by ${key} sets an HTTP extraheader`);
  }
  return found;
}

export async function hasCommits(root) {
  return (await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], root, { allowFailure: true })).code === 0;
}

export async function currentCommit(root, ref = 'HEAD') {
  const result = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root, { allowFailure: true });
  if (result.code === 0) return result.stdout.trim();
  if (!await hasCommits(root)) throw new Error(`Cannot resolve ${ref}: the repository has no commits yet. Commit your project, then run ContextTest again.`);
  throw new Error(`Cannot resolve ${ref} to a commit. Check baseRef and tasks[].ref in the configuration.`);
}
