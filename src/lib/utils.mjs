import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const VERSION = '0.3.2';
export const SECRET_NAME = /(api[_-]?key|token|secret|password|passwd|credential|private[_-]?key|auth)/i;
// A pattern with a capture group keeps the group (a header name, say) and
// replaces only what follows it.
export const SECRET_VALUE_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[opusr]_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  // HTTP authorization headers, including the one actions/checkout stores
  // as http.<url>.extraheader: "AUTHORIZATION: basic <base64>".
  /\b(authorization:\s*(?:basic|bearer|token)\s+)[A-Za-z0-9+\/=._~-]{8,}/gi,
  /\b(?:Bearer\s+)[A-Za-z0-9._~+\/-]{16,}/gi,
];

export function slug(value) {
  return String(value).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64) || 'trial';
}

export function timestampId(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace('.', '');
}

export async function exists(target) {
  try { await access(target); return true; } catch { return false; }
}

export async function findExecutable(command, environment = process.env, cwd = process.cwd()) {
  if (!command || typeof command !== 'string') return null;
  const candidates = [];
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) candidates.push(path.resolve(cwd, command));
  else {
    const extensions = process.platform === 'win32' ? (environment.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
    for (const directory of (environment.PATH ?? '').split(path.delimiter).filter(Boolean)) for (const extension of extensions) candidates.push(path.join(directory, `${command}${extension}`));
  }
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* Continue searching PATH. */ }
  }
  return null;
}

export async function ensureDir(target) {
  await mkdir(target, { recursive: true });
  return target;
}

// Turn the file-system errors a user can cause into sentences that say what
// to do, instead of raw codes such as EISDIR.
export function describeFileError(error, target, what = 'file') {
  switch (error?.code) {
    case 'ENOENT': return new Error(`${target} does not exist; pass the path of the ${what}.`);
    case 'EISDIR': return new Error(`${target} is a directory; pass the path of the ${what} itself.`);
    case 'EACCES': case 'EPERM': return new Error(`${target} cannot be accessed (${error.code}); check its permissions.`);
    case 'ENOTDIR': return new Error(`${target} is not inside a directory; check the path.`);
    default: return error;
  }
}

// JSON as editors save it: a leading byte-order mark (Windows editors and
// PowerShell add one) is not part of the document.
export async function readJson(target, what = 'JSON file') {
  let raw;
  try { raw = await readFile(target, 'utf8'); } catch (error) { throw describeFileError(error, target, what); }
  try { return JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (error) {
    throw new Error(`Could not parse JSON at ${target}: ${error.message}`);
  }
}

export async function writeJson(target, value) {
  await ensureDir(path.dirname(target));
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function redact(value, additional = []) {
  let output = String(value ?? '');
  for (const secret of additional.filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (secret.length >= 6) output = output.split(secret).join('[REDACTED]');
  }
  for (const pattern of SECRET_VALUE_PATTERNS) output = output.replace(pattern, (match, kept) => `${typeof kept === 'string' ? kept : ''}[REDACTED]`);
  return output;
}

// Variables that point Git at a particular repository, index, or object
// store. Git sets them for hooks, so a run started from a hook (or a shell
// that exported them) would otherwise make every `git` call, and every agent
// that inherits the environment, operate on the user's repository instead of
// the trial worktree: in one reproduction the trial baseline was committed to
// the user's branch. Configuration-injection variables (GIT_CONFIG_COUNT,
// GIT_CONFIG_PARAMETERS) are kept, since CI uses them for settings such as
// safe.directory.
export const REPOSITORY_GIT_VARIABLES = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE', 'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_SHALLOW_FILE', 'GIT_INTERNAL_SUPER_PREFIX', 'GIT_QUARANTINE_PATH',
];

export function withoutRepositoryGitVariables(environment = process.env) {
  const result = { ...environment };
  for (const name of REPOSITORY_GIT_VARIABLES) delete result[name];
  return result;
}

// The environment starts from either everything (inherit) or a small
// allowlist; either way configured `set` values apply on top and `deny`
// removes names last, so the two modes differ only in their starting point.
export function safeEnvironment(config = {}, source = process.env) {
  const safeNames = new Set([
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
    'TERM', 'COLORTERM', 'CI', 'GITHUB_ACTIONS', 'GITHUB_WORKSPACE', 'XDG_CONFIG_HOME',
    ...(config.allow ?? []),
  ]);
  const result = {};
  if (config.inherit === true) Object.assign(result, withoutRepositoryGitVariables(source));
  else for (const name of safeNames) if (source[name] !== undefined) result[name] = source[name];
  for (const [name, value] of Object.entries(config.set ?? {})) result[name] = String(value);
  for (const name of config.deny ?? []) delete result[name];
  return result;
}

export function secretValues(environment) {
  return Object.entries(environment).filter(([name, value]) => SECRET_NAME.test(name) && value).map(([, value]) => String(value));
}

// Values to redact: every secret-named variable, every variable the user
// passed through `allow` (that is how agent credentials reach trials), and
// configured `set` values whose names look secret. Other configured values,
// such as a mode or a path, are ordinary settings: redacting them would
// corrupt the agent output assertions read and reports show.
export function environmentSecrets(config = {}, source = process.env) {
  const explicit = [
    ...(config.allow ?? []).map((name) => source[name]),
    ...Object.entries(config.set ?? {}).filter(([name]) => SECRET_NAME.test(name)).map(([, value]) => value),
  ].filter((value) => value !== undefined && value !== null).map(String);
  return [...new Set([...secretValues(source), ...explicit])];
}

// Signal a child and everything it started: children run in their own
// process group, so a terminal's Ctrl-C never reaches them on its own.
function signalProcessGroup(child, signal) {
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch { /* The process may already have exited. */ }
}

// Trial processes (agents, setup and assertion commands) that are running
// now. ContextTest's own Git calls are short and are left to finish, so an
// interrupt never leaves the worktree registry half-written.
const trialProcesses = new Set();

// Stop every running trial process: SIGTERM now, SIGKILL after the grace
// period for any process group still alive. Each runProcess call then
// resolves, so the code awaiting it can clean up.
export function stopTrialProcesses({ graceMs = 2_000, immediate = false } = {}) {
  const running = [...trialProcesses];
  for (const child of running) signalProcessGroup(child, immediate ? 'SIGKILL' : 'SIGTERM');
  if (running.length && !immediate) setTimeout(() => { for (const child of running) if (trialProcesses.has(child)) signalProcessGroup(child, 'SIGKILL'); }, graceMs).unref();
  return running.length;
}

export async function runProcess(command, args = [], options = {}) {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 15 * 60_000;
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (options.trial) trialProcesses.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const limit = options.outputLimit ?? 2_000_000;
    const append = (current, chunk) => (current + chunk.toString()).slice(-limit);
    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); options.onStdout?.(chunk.toString()); });
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); options.onStderr?.(chunk.toString()); });
    const timer = setTimeout(() => {
      if (!settled) {
        timedOut = true;
        signalProcessGroup(child, 'SIGTERM');
        setTimeout(() => signalProcessGroup(child, 'SIGKILL'), 2_000).unref();
      }
    }, timeoutMs);
    child.on('error', (error) => {
      settled = true; clearTimeout(timer); trialProcesses.delete(child);
      resolve({ command, args, code: 127, signal: null, stdout, stderr: `${stderr}${error.message}`, durationMs: Date.now() - started, timedOut, spawnError: error.code ?? error.message });
    });
    child.on('close', (code, signal) => {
      settled = true; clearTimeout(timer); trialProcesses.delete(child);
      resolve({ command, args, code: code ?? 1, signal, stdout, stderr, durationMs: Date.now() - started, timedOut });
    });
  });
}

const camelCase = (name) => name.replace(/-([a-z])/g, (_, char) => char.toUpperCase());

// Without a spec every flag is accepted and takes the next argument as its
// value when one follows. With a spec ({ values, booleans, aliases,
// suggest }) only the listed flags are accepted, boolean flags never
// consume the next argument and take only `true` or `false` inline, and a
// value flag without a value is an error.
export function parseArgs(argv, spec = null) {
  const positional = [];
  const flags = {};
  const values = new Set(spec?.values ?? []);
  const booleans = new Set(spec?.booleans ?? []);
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const item = spec?.aliases?.[raw] ?? raw;
    if (!item.startsWith('--') || item === '--') {
      if (spec && item.startsWith('-') && item !== '-') throw new Error(`Unknown option ${raw}.`);
      positional.push(item);
      continue;
    }
    const separator = item.indexOf('=');
    const rawName = item.slice(2, separator === -1 ? undefined : separator);
    const inline = separator === -1 ? undefined : item.slice(separator + 1);
    const name = camelCase(rawName);
    if (!spec) {
      if (inline !== undefined) flags[name] = inline;
      else if (argv[index + 1] && !argv[index + 1].startsWith('--')) flags[name] = argv[++index];
      else flags[name] = true;
      continue;
    }
    if (booleans.has(name)) {
      if (inline === undefined || inline === 'true') flags[name] = true;
      else if (inline === 'false') flags[name] = false;
      else throw new Error(`--${rawName} takes no value (or true or false), not ${JSON.stringify(inline)}.`);
    } else if (values.has(name)) {
      if (inline !== undefined) flags[name] = inline;
      else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) flags[name] = argv[++index];
      else throw new Error(`--${rawName} requires a value.`);
    } else {
      const suggestion = spec.suggest?.(rawName);
      throw new Error(`Unknown option --${rawName}${suggestion ? ` (did you mean --${suggestion}?)` : ''}.`);
    }
  }
  return { positional, flags };
}

// Decimal integers only: Number('0x10') is 16 and Number('') is 0, neither of
// which a user typing a count or a seed means.
export function parseInteger(value, label) {
  const text = String(value).trim();
  if (!/^-?\d+$/.test(text)) throw new Error(`${label} must be an integer.`);
  return Number(text);
}

export function relativeTo(base, target) {
  const relative = path.relative(base, target);
  return relative || '.';
}

// Control characters from agent output (NUL, ESC, and the rest except tab,
// newline, and carriage return) are shown as their visible Unicode control
// pictures, so a report never carries raw terminal escapes or NUL bytes.
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, (char) => String.fromCharCode(char === '\u007F' ? 0x2421 : 0x2400 + char.charCodeAt(0)));
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

export function formatMoney(value) {
  return Number.isFinite(value) ? `$${value.toFixed(value < 1 ? 3 : 2)}` : '—';
}

export function interpolate(value, variables) {
  return String(value).replace(/\{([a-zA-Z][\w]*)\}/g, (_, name) => variables[name] ?? `{${name}}`);
}

// mulberry32: a small, well-mixed 32-bit generator. The same seed always
// yields the same sequence on every platform and Node release.
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle(items, seed) {
  const random = seededRandom(seed);
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
  }
  return shuffled;
}

// JSON with object keys sorted, so equal settings always serialize equally.
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function isPathInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
