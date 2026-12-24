#!/usr/bin/env node
'use strict';

// Harness-agnostic PATH shim entrypoint for the branch guard (FAC-49).
// Placed behind `runtime/guard/bin/git` and `runtime/guard/bin/gh` (installed at `.brainfab/guard/bin/`).
// Prepending `.brainfab/guard/bin` to PATH protects any harness (Codex, Gemini CLI, Hermes, Cursor,
// OpenCode, Antigravity, shell scripts, inline interpreters) using the exact same rules as guard.cjs.
//
// Safe invocations resolve and exec the real binary by absolute path. Note: Git prepends its own
// `git --exec-path` (which contains a `git` binary) ahead of PATH for child processes such as
// pre-configured shell aliases or filters, so this shim guards direct `git`/`gh` invocations from
// harnesses, shell scripts, and inline interpreters rather than pre-configured `.git/config` aliases.
// Verified cleanup scripts (merge-pr.js, agent-env.js, artifact-sync.js) strip `.../guard/bin` from
// their own child PATH. A supported gh pr create also notifies W12 after success, via the
// same checkout's installed hook. The shim pins the candidate with local Git checks before create;
// it never waits for the detached revalidation or sync.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { checkArgv } = require('./guard.cjs');

const SHIM_DIR = path.join(__dirname, 'bin');
const SHIM_MARKER = '# brainfab-guard-shim';

function realOrNull(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

function isExecutableFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

// Identifies any installation (or symlink) of brainfab's PATH shim, across worktrees and clones.
function isGuardShim(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const head = buf.subarray(0, n).toString('utf8');
      // migration (FAC-102): an earlier shim still on PATH carries the pre-7.0.0 marker; removed in a major release after 7.x.
      return head.includes(SHIM_MARKER) || head.includes('# agent-brain-guard-shim');
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

function findRealBinary(program, pathEnv = process.env.PATH || '', shimDir = SHIM_DIR) {
  const shimDirReal = realOrNull(shimDir);
  const shimBinReal = realOrNull(path.join(shimDir, program));
  for (const rawDir of String(pathEnv || '').split(path.delimiter)) {
    if (!rawDir) continue;
    const dir = path.resolve(rawDir);
    const dirReal = realOrNull(dir);
    if (shimDirReal && dirReal === shimDirReal) continue;
    const candidate = path.join(dir, program);
    if (!isExecutableFile(candidate)) continue;
    const candReal = realOrNull(candidate);
    if (shimBinReal && candReal === shimBinReal) continue;
    if (isGuardShim(candidate)) continue;
    return candidate;
  }
  return null;
}

// Only recognize the direct, noninteractive create form. Explicit --repo and an unqualified --head
// make gh submit to that repository without push/fork selection. An allowlist keeps success from
// meaning a browser preview, dry run, help, or anything whose arguments we don't understand.
const CREATE_OPTIONS = new Map(Object.entries({
  '-R': 'repo', '--repo': 'repo', '-H': 'head', '--head': 'head', '-B': 'base', '--base': 'base',
  '-t': 'title', '--title': 'title', '-b': 'body', '--body': 'body', '-F': 'body-file', '--body-file': 'body-file',
}));
const GITHUB_REPO = /^github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)$/i;
const GITHUB_ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;
const REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_CONFIG'];

function createScope(args) {
  if (args[0] !== 'pr' || args[1] !== 'create' || process.env.BRAINFAB_ARTIFACT_SYNC || process.env.BRAIN_ARTIFACT_SYNC /* migration (FAC-102): an earlier sync agent */) return null;
  if (!process.env.GH_PROMPT_DISABLED && (process.env.GH_FORCE_TTY || (process.stdin.isTTY && process.stdout.isTTY))) return null;
  if (REPO_ENV.some(key => key in process.env)) return null;
  const values = new Map();
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    if (arg === '--draft' || arg === '-d') continue;
    const key = CREATE_OPTIONS.get(eq < 0 ? arg : arg.slice(0, eq));
    if (!key || values.has(key)) return null;
    const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
    if (value === undefined) return null;
    values.set(key, value);
  }
  const repo = GITHUB_REPO.exec(values.get('repo') || '')?.[1];
  const head = values.get('head');
  if (!repo || !head || head.startsWith('-') || head.includes(':') || head.endsWith('-artifacts')) return null;
  if (!values.get('title') || values.has('body') === values.has('body-file') || values.get('body-file') === '') return null;
  return [repo, head];
}

function detach(args, options = {}) {
  const child = spawn(process.execPath, args, { ...options, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function localCreateTarget(repo, head) {
  // Only the checkout to which this shim belongs. Don't look for executable hooks in another repo on PATH or cwd.
  const layout = path.dirname(__dirname);
  const root = path.dirname(layout);
  const layoutName = path.basename(layout);
  if (layoutName !== 'runtime' && layoutName !== '.brainfab') return;
  const hook = path.join(root, layoutName === 'runtime' ? '' : '.agents', 'skills/documentation/scripts/artifact-sync.js');
  if (realOrNull(hook) !== hook || !fs.statSync(hook).isFile()) return;
  const gitBin = findRealBinary('git');
  if (!gitBin) return;
  const git = (...args) => {
    const res = spawnSync(gitBin, args, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    });
    return res.status === 0 ? res.stdout.trim() : null;
  };
  const top = git('rev-parse', '--show-toplevel');
  if (!top || realOrNull(top) !== root) return;
  const matchesOrigin = url => GITHUB_ORIGIN.exec(url || '')?.[1].toLowerCase() === repo.toLowerCase();
  if (!matchesOrigin(git('remote', 'get-url', '--all', 'origin')) ||
      !matchesOrigin(git('remote', 'get-url', '--push', '--all', 'origin'))) return;
  const published = git('rev-parse', '--verify', `refs/remotes/origin/${head}^{commit}`);
  if (!published || published !== git('rev-parse', '--verify', 'HEAD^{commit}')) return;
  if (git('symbolic-ref', '--quiet', 'HEAD') !== `refs/heads/${head}`) return;
  return { root, hook, published };
}

function createdPRHook(repo, head, expectedHead) {
  if (!expectedHead) return;
  const target = localCreateTarget(repo, head);
  if (target?.published === expectedHead) return target;
}

function main(argv) {
  const [program, ...args] = argv;
  if (program !== 'git' && program !== 'gh') {
    process.stderr.write(`exec-guard: unsupported program ${JSON.stringify(program)}\n`);
    return 2;
  }
  let refusal;
  try { refusal = checkArgv(program, args, process.env); } catch (error) {
    process.stderr.write(`Blocked by the branch guard (FAC-49): it failed while checking this command (${error.message}).\n`);
    return 126;
  }
  if (refusal) {
    process.stderr.write(`${refusal}\n`);
    return 126;
  }
  const real = findRealBinary(program, process.env.PATH, SHIM_DIR);
  if (!real) {
    process.stderr.write(`exec-guard: cannot find real ${program} on PATH\n`);
    return 127;
  }
  let handoff;
  if (program === 'gh') {
    try {
      const scope = createScope(args);
      const target = scope && localCreateTarget(...scope);
      // A later push must not become the revision for this create, even if the helper starts late.
      if (target) handoff = [...scope, target.published];
    } catch { /* W12 is best effort and never changes gh's result. */ }
  }
  const res = spawnSync(real, args, { stdio: 'inherit', env: process.env });
  if (res.error) {
    process.stderr.write(`exec-guard: failed to run ${real}: ${res.error.message}\n`);
    return 126;
  }
  if (res.signal) {
    process.kill(process.pid, res.signal);
    return 128;
  }
  if (handoff && res.status === 0) {
    try { detach([__filename, 'w12-pr-created', ...handoff]); }
    catch { /* W12 is best effort and never changes gh's result. */ }
  }
  return res.status ?? 1;
}

if (require.main === module) {
  const [program, ...args] = process.argv.slice(2);
  if (program === 'w12-pr-created') {
    try {
      const [repo, head, expectedHead] = args;
      const target = createdPRHook(repo, head, expectedHead);
      // W12 owns planning, published-tip checks, the lock, and once-per-head state (including Stop hooks).
      if (target) detach([target.hook, 'hook', '--cwd', target.root, '--expect-repo', repo, '--expect-branch', head, '--expect-head', expectedHead], { cwd: target.root });
    } catch { /* Best effort, like W12's native hooks. */ }
  } else {
    process.exitCode = main([program, ...args]);
  }
}

module.exports = { SHIM_MARKER, isGuardShim, findRealBinary, createScope, createdPRHook, main };
