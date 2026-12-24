#!/usr/bin/env node
'use strict';

// Keeps artifacts current (documentation W12): the md, html, and similar files that are built from code or describe it.
// models.json at the repository root maps each artifact to its sources and names the model that updates it.
//
//   hook [--cwd <dir>]                    an agent finished: when committed code since the last sync touches an
//                                         artifact's sources, start `run` in the background and return at once
//   handoff <base-owner/repo> <head-owner/repo> <head-branch> <head-sha>
//                                         after PR creation: validate the PR identity locally and detach a scoped hook
//   run --root <dir> --branch <b> --base <sha> --head <sha>
//                                         (background) update the artifacts in a fresh worktree at <head>, commit once,
//                                         push that commit to <b>-artifacts, and open a PR into <b>
//   due [--cwd <dir>]                     print what `hook` would sync now, without starting anything
//   context --path <repo-relative file> [--cwd <dir>]  JSON freshness for one mapped artifact or rendered output
//   scope --pr <number>                   exit 0 when the PR is this clone's published sync commit on <base>-artifacts,
//                                         from the same repository, and changes only brainfab's flow map
//   merge --pr <number>                   scope, run the flow map's check at the head, refuse any red GitHub check,
//                                         scope again, then merge exactly that head
//
// Code decides everything but the edit: which artifacts are due, the worktree, the commit, the push, and the PR.
// Only the edit itself is the agent's. BRAINFAB_ARTIFACT_SYNC=1 marks the sync agent, so its own finish starts nothing.

const { execFileSync, spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG = 'models.json';
const ENV_FLAG = 'BRAINFAB_ARTIFACT_SYNC';
const SUFFIX = '-artifacts';
const AGENT_TIMEOUT_MS = 30 * 60 * 1000;
const STALE_START_MS = 60 * 1000;
const HANDOFF_POLL_MS = 1000;
const RENDER_TIMEOUT_MS = 10 * 60 * 1000;
const AGY_SYNC_SETTINGS = JSON.stringify({
  permissions: {
    allow: ['read_file(*)', 'edit_file(*)', 'write_file(*)'],
    deny: ['command(*)'],
  },
});
const HARNESSES = {
  claude: (entry, prompt) => ['claude', ['-p', prompt, '--model', entry.model, '--effort', entry.effort,
    '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash(git diff:*),Bash(git log:*),Bash(git show:*)']],
  pi: (entry, prompt) => {
    const slash = entry.model.indexOf('/');
    return ['pi', ['-p', '--provider', entry.model.slice(0, slash), '--model', entry.model.slice(slash + 1),
      '--thinking', entry.effort, '--tools', 'read,grep,find,ls,edit,write', prompt]];
  },
  agy: (entry, prompt) => ['agy', ['-p', prompt, '--model', entry.model, '--effort', entry.effort, '--mode', 'accept-edits', '--settings', AGY_SYNC_SETTINGS]],
};

// Strip any PATH directory holding brainfab's branch-guard shim (FAC-49), identified by its marker rather than
// directory name, so linked shim directories are skipped while unrelated `guard/bin` directories stay intact.
const SHIM_MARKER = '# brainfab-guard-shim';
const LEGACY_SHIM_MARKER = '# agent-brain-guard-shim'; // migration (FAC-102): an earlier shim, removed in a major release after 7.x
function isGuardShimDir(dir) {
  for (const name of ['git', 'gh']) {
    try {
      const target = path.join(dir, name);
      if (!fs.statSync(target).isFile()) continue;
      const fd = fs.openSync(target, 'r');
      try {
        const buf = Buffer.alloc(256);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        const head = buf.subarray(0, n).toString('utf8');
        if (head.includes(SHIM_MARKER) || head.includes(LEGACY_SHIM_MARKER)) return true;
      } finally { fs.closeSync(fd); }
    } catch { /* absent or unreadable */ }
  }
  return false;
}
function unwrappedEnv(env = process.env) {
  if (!env.PATH) return env;
  const kept = env.PATH.split(path.delimiter).filter(dir => !dir || !isGuardShimDir(dir));
  return { ...env, PATH: kept.join(path.delimiter) };
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: unwrappedEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function tryGit(args, cwd) {
  try { return git(args, cwd); } catch { return null; }
}

function lines(text) {
  return text ? text.split('\n').filter(Boolean) : [];
}

// Globs are repository-relative: `**` crosses directories, `*` and `?` stay within one. `*.md` matches only root
// files; `**/*.md` matches at any depth.
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; out += '(?:.*/)?'; } else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 's'); // Git paths can contain newlines.
}

function matchesAny(file, globs) {
  return globs.some(g => globToRegExp(g).test(file));
}

// The two keys this script reads. models.json's shape is checked by scripts/validate-models.js in brainfab.
function parseConfig(text) {
  let cfg;
  try { cfg = JSON.parse(text); } catch { return null; }
  if (!cfg || typeof cfg !== 'object') return null;
  const artifacts = Array.isArray(cfg.artifacts) ? cfg.artifacts.filter(a => a && typeof a.path === 'string' && Array.isArray(a.sources)) : [];
  return { sync: cfg['artifact-sync'] || null, artifacts };
}

function loadConfig(root) {
  try { return parseConfig(fs.readFileSync(path.join(root, CONFIG), 'utf8')); } catch { return null; }
}

function configAt(root, ref) {
  const text = tryGit(['show', `${ref}:${CONFIG}`], root);
  return text === null ? null : parseConfig(text);
}

// An entry is due when a file changed in the range matches one of its sources and is not the artifact itself.
function dueEntries(artifacts, changed) {
  return artifacts
    .map(a => ({ ...a, changed: changed.filter(f => f !== a.path && !(a.outputs || []).includes(f) && matchesAny(f, a.sources)) }))
    .filter(a => a.changed.length);
}

// Skipped mappings may become eligible without a matching source diff (e.g. removing src/vendor).
// A repaired artifact carried solely by this queue remains due until its replacement publication lands.
function scheduledEntries(root, state, config, base, head) {
  const changed = changedFiles([base, head], root);
  const ordinary = new Map(dueEntries(config.artifacts, changed).map(d => [d.path, d]));
  const retries = new Map((state.pending || []).filter(p => !p.resolvedBy ||
    tryGit(['merge-base', '--is-ancestor', p.resolvedBy, head], root) === null).map(p => [p.path, p]));
  return config.artifacts.flatMap(entry => {
    const due = ordinary.get(entry.path), retry = retries.get(entry.path);
    if (retry) return [{ ...entry, changed: due?.changed || [], retry }];
    return due ? [due] : [];
  });
}

function skipDetails(skipped) {
  return skipped.length ? `; skipped ${skipped.map(s => `${s.path}: ${s.reason} ${s.file}`).join('; ')}` : '';
}

function ownedPaths(artifacts) {
  return new Set(artifacts.flatMap(a => [a.path, ...(a.outputs || [])]));
}

function ticketOf(branch) {
  const m = /^([A-Za-z][A-Za-z0-9]*-\d+)(?:-|$)/.exec(branch);
  return m ? m[1].toUpperCase() : null;
}

// A readable file name for a branch that two branches can never share.
function safeName(branch) {
  return `${branch.replace(/[^A-Za-z0-9._-]/g, '_')}-${crypto.createHash('sha1').update(branch).digest('hex').slice(0, 8)}`;
}

function stateDir(root) {
  const common = path.resolve(root, git(['rev-parse', '--git-common-dir'], root));
  // migration (FAC-102): state an earlier sync wrote stays where it is while only that folder exists. Removed in a major release after 7.x.
  const current = path.join(common, 'brainfab', 'artifact-sync');
  const legacy = path.join(common, 'agent-brain', 'artifact-sync');
  return fs.existsSync(current) || !fs.existsSync(legacy) ? current : legacy;
}

function readState(dir, branch) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${safeName(branch)}.json`), 'utf8')); } catch { return {}; }
}

function writeState(dir, branch, patch) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${safeName(branch)}.json`);
  const next = { ...readState(dir, branch), ...patch };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return next;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// One sync per code branch. The lock holds "starting:<token>" while the hook reserves it, then the sync's pid. A lock
// is never taken over automatically: a stale one (its pid gone, or a reservation older than a minute) is reported,
// and the next sync starts once someone removes it. Exclusive by construction; nothing races a takeover.
function lockStatus(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    // A reader may see an empty file between exclusive creation and the first write.
    const stale = !raw || raw.startsWith('starting:')
      ? Date.now() - fs.statSync(file).mtimeMs >= STALE_START_MS
      : !/^[1-9]\d*$/.test(raw) || !alive(Number(raw));
    return { raw, stale };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function acquireLock(file, token) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, `starting:${token}`, { flag: 'wx' });
    return { ok: true };
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return { ok: false, stale: lockStatus(file)?.stale ?? false, file };
  }
}

function releaseLock(file, holder) {
  try { if (fs.readFileSync(file, 'utf8') === holder) fs.rmSync(file, { force: true }); } catch { /* already gone */ }
}

// run's side of the lock: the reservation its hook made (by token), or a free lock when run is started by hand,
// becomes this process's. Anything else is another sync's, and run refuses.
function claimLock(file, token) {
  const mine = String(process.pid);
  if (token) {
    let held = null;
    try { held = fs.readFileSync(file, 'utf8'); } catch { /* gone */ }
    if (held !== `starting:${token}`) throw new Error(`the lock ${path.basename(file)} is not this sync's reservation (${held})`);
    const tmp = `${file}.${mine}.tmp`;
    fs.writeFileSync(tmp, mine);
    fs.renameSync(tmp, file);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.writeFileSync(file, mine, { flag: 'wx' }); }
  catch (err) { if (err.code === 'EEXIST') throw new Error(`another sync holds ${path.basename(file)} (${fs.readFileSync(file, 'utf8')})`); throw err; }
}

// owner/name of origin on GitHub; every gh call names it, so gh never infers another repository.
function originRepo(root) {
  const url = tryGit(['remote', 'get-url', 'origin'], root) || '';
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) throw new Error(`origin (${url || 'none'}) is not a GitHub repository`);
  return m[1];
}

// For a PR handoff, address the captured transports, not the mutable named origin. get-url has
// already applied Git's URL rewrites. Use one-use aliases so Git expands to those exact URLs once,
// rather than rewriting them a second time. An explicit pushurl also disables pushInsteadOf.
function publicationRemote(destination) {
  if (!destination) return { name: 'origin', config: [] }; // Native finish / unscoped run.
  const name = `w12-${crypto.randomUUID()}`;
  const config = [];
  for (const [key, url] of Object.entries(destination)) {
    const alias = `${name}:${key}`;
    config.push('-c', `remote.${name}.${key}=${alias}`, '-c', `url.${url}.insteadOf=${alias}`);
  }
  return { name, config };
}

function remoteTip(root, branch, remote) {
  const out = tryGit([...remote.config, 'ls-remote', remote.name, `refs/heads/${branch}`], root);
  return out ? out.split(/\s/)[0] : '';
}

function defaultBranch(root) {
  const ref = tryGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], root);
  return ref ? ref.replace(/^refs\/remotes\/origin\//, '') : 'main';
}

// Work is computed from the baseline: the last code commit whose artifacts are in the code branch. A publication not
// merged yet does not move it, so the next sync redoes that work too instead of dropping it. Both the hook and run
// compute it from the state, under the lock; run never trusts a base it is handed.
// The baseline may move to <head> only when no publication is outstanding: none was made, or the last one is merged.
// A run that edits nothing (the model judged the docs current, or stopped early) says nothing about unmerged work.
function settled(root, state, head) {
  return !state.published || tryGit(['merge-base', '--is-ancestor', state.published, head], root) !== null;
}

function baselineFor(root, state, head) {
  const isAncestor = (a, b) => !!a && tryGit(['merge-base', '--is-ancestor', a, b], root) !== null;
  const merged = state.published && state.publishedFor && isAncestor(state.published, head) ? state.publishedFor : null;
  const known = [merged, state.baseline].filter(c => isAncestor(c, head));
  const latest = known.length === 2 ? (isAncestor(known[0], known[1]) ? known[1] : known[0]) : known[0];
  const main = defaultBranch(root);
  return latest || tryGit(['merge-base', head, `refs/remotes/origin/${main}`], root) || tryGit(['merge-base', head, main], root);
}

function pushedHead(root, branch) {
  return tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`], root);
}

function attemptedTip(state, head) {
  if (state.synced === head || state.attempted === head) {
    return `${head.slice(0, 7)} already synced or attempted${state.error ? `; last error: ${state.error}` : ''}${skipDetails((state.pending || []).filter(s => !s.resolvedBy))}`;
  }
}

// Both fetch and push must name the created PR's GitHub repo. Local paths, lookalike hosts
// and multiple remote URLs are ambiguous. Keep the exact verified transports for the worker.
function checkoutScope(root, branch, head, expected) {
  const destination = {};
  if (expected.repo) {
    const url = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i;
    for (const [key, flags] of [['url', []], ['pushurl', ['--push']]]) {
      const dest = tryGit(['remote', 'get-url', ...flags, '--all', 'origin'], root);
      if (url.exec(dest || '')?.[1].toLowerCase() !== expected.repo.toLowerCase()) return { skip: 'origin does not match the PR repository' };
      destination[key] = dest;
    }
    if (tryGit(['rev-parse', '--verify', 'HEAD^{commit}'], root) !== expected.head) return { skip: 'the checkout moved since PR creation' };
  }
  if ((expected.branch && expected.branch !== branch) || (expected.head && expected.head !== head)) return { skip: 'the checkout moved since PR creation' };
  return { destination: expected.repo ? destination : null };
}

function currentScope(root, expected) {
  return checkoutScope(root, tryGit(['branch', '--show-current'], root), pushedHead(root, expected.branch), expected);
}

function checkoutTarget(cwd, env, expected) {
  if (env[ENV_FLAG] || env.BRAIN_ARTIFACT_SYNC /* migration (FAC-102): an earlier sync agent */) return { skip: 'this is the sync agent' };
  const root = tryGit(['rev-parse', '--show-toplevel'], cwd);
  if (!root) return { skip: 'not a git repository' };
  const branch = tryGit(['branch', '--show-current'], root);
  if (!branch) return { skip: 'detached HEAD' };
  const main = defaultBranch(root);
  if (branch === main || branch === 'main' || branch.endsWith(SUFFIX)) return { skip: `branch ${branch} is not a code branch` };
  // Only published code is synced: the remote-tracking tip, never local commits that are not pushed yet.
  const head = pushedHead(root, branch);
  const scope = checkoutScope(root, branch, head, expected);
  if (scope.skip) return scope;
  if (!head) return { skip: `${branch} is not on origin yet` };
  return { root, branch, head };
}

// What `hook` would do now, and with what. Never writes anything; `hook` repeats it under the lock.
function plan(cwd, env = process.env, expected = {}) {
  const target = checkoutTarget(cwd, env, expected);
  if (target.skip) return target;
  const { root, branch, head } = target;
  const config = configAt(root, head);
  if (!config || !config.artifacts.length) return { skip: `no artifacts in ${CONFIG} at ${head.slice(0, 7)}` };
  if (!config.sync) return { skip: `no artifact-sync model in ${CONFIG}` };
  const dir = stateDir(root);
  const state = readState(dir, branch);
  const attempted = attemptedTip(state, head);
  if (attempted) return { skip: attempted };
  const base = baselineFor(root, state, head);
  if (!base) return { skip: `no base to compare ${branch} with` };
  const due = scheduledEntries(root, state, config, base, head);
  return { root, branch, base, head, dir, due, config };
}

function staleLockMessage(lock) {
  return `a stale lock from a sync that no longer runs blocks this branch; remove ${lock} to resume`;
}

function tryHook(cwd, env, launch, expected) {
  const first = plan(cwd, env, expected);
  if (first.skip) return { message: first.skip };
  const lock = path.join(first.dir, `${safeName(first.branch)}.lock`);
  const token = crypto.randomBytes(8).toString('hex');
  const got = acquireLock(lock, token);
  if (!got.ok) return got.stale ? { message: staleLockMessage(lock) }
    : { message: 'a sync is already running for this branch', pending: { ...first, lock } };
  const reserved = `starting:${token}`;
  let handedOff = false;
  try {
    // Plan again under the lock: a sync that just finished may have moved the state.
    const p = plan(cwd, env, expected);
    if (p.skip) return { message: p.skip };
    if (p.branch !== first.branch || p.head !== first.head) return { message: 'the checkout moved during hook planning' };
    if (!p.due.length) {
      const state = readState(p.dir, p.branch);
      writeState(p.dir, p.branch, { synced: p.head, pending: [], ...(settled(p.root, state, p.head) ? { baseline: p.head } : {}) });
      return { message: 'no artifact is due' };
    }
    writeState(p.dir, p.branch, { attempted: p.head, error: null });
    try {
      const log = fs.openSync(path.join(p.dir, `${safeName(p.branch)}.log`), 'a');
      try {
        const child = launch(process.execPath, [__filename, 'run', '--root', p.root, '--branch', p.branch, '--base', p.base, '--head', p.head, '--token', token,
          ...(expected.repo ? ['--expect-repo', expected.repo] : [])],
          { cwd: p.root, detached: true, stdio: ['ignore', log, log], env: { ...env, [ENV_FLAG]: '1' } });
        child.once('error', () => {}); // Spawn failures emit asynchronously even when there is no child pid.
        if (!child.pid) throw new Error('could not start the artifact sync process');
        handedOff = true;
        child.unref();
      } finally { fs.closeSync(log); }
    } catch (err) {
      if (!handedOff) writeState(p.dir, p.branch, { error: `${new Date().toISOString()} ${p.head.slice(0, 7)}: ${err.message}` });
      throw err;
    }
    return { message: `started the artifact sync for ${p.due.map(d => d.path).join(', ')}` };
  } finally {
    if (!handedOff) releaseLock(lock, reserved);
  }
}

function hook(cwd, env = process.env, launch = spawn, expected = {}) {
  return tryHook(cwd, env, launch, expected).message;
}

// Only the scoped PR-create helper (detached by the shim or manual handoff) waits. Native Stop hooks never wait. A retry
// belongs to the original branch and pushed head, not to whatever is current after release. Duplicate helpers all
// go through the same lock and attempted-head check, so at most one can schedule that tip.
async function scopedHook(cwd, env, expected) {
  let result = tryHook(cwd, env, spawn, expected);
  while (result.pending) {
    const { root, branch, head, dir, lock } = result.pending;
    console.error(`artifact-sync: waiting for the active sync before trying ${head.slice(0, 7)}`);
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, HANDOFF_POLL_MS));
      const scope = currentScope(root, expected);
      if (scope.skip) return scope.skip;
      const attempted = attemptedTip(readState(dir, branch), head);
      if (attempted) return attempted;
      const held = lockStatus(lock);
      if (held?.stale) return staleLockMessage(lock);
      if (!held) break;
    }
    result = tryHook(cwd, env, spawn, expected);
  }
  return result.message;
}

function prompt({ head, manifest, harness }) {
  return [
    `Read the entire inspection manifest ${manifest} in this worktree, in pages through EOF if necessary. It describes your scope at ${head}.`,
    'For each artifact path, read every present source and account for every removed source. A null since means inspect the full mapping (globs), including claims no longer supported by any source. Otherwise inspect all mapped changes since that revision.',
    ...(harness === 'claude' ? [`For incremental scopes use git diff <since> ${head} --ignore-submodules=none -- <source> for each changed source, including removals.`] : []),
    'For gitlinks inspect only the listed superproject pointer (file and commit oid); do not read or make claims about submodule contents.',
    'Update each artifact so it is accurate for the inspected code.',
    'Edit only the listed artifact files. Do not edit the manifest, code, tests, config, or any other file. Do not commit, push, or run builds: the caller does that.',
    'If an artifact is already accurate, leave it unchanged. Keep each artifact\'s existing structure and voice; follow the repository\'s AGENTS.md and documentation conventions.',
  ].join('\n');
}

function sh(command, cwd) {
  const r = spawnSync(command, { cwd, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: RENDER_TIMEOUT_MS });
  if (r.error || r.status !== 0) throw new Error(`"${command}" failed: ${(r.stderr || r.stdout || '').trim().slice(-2000)}`);
}

// A fresh detached worktree at <head>, private to this run and removed after it: nobody else's work is ever in it.
function freshWorktree(root, head) {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-sync-'));
  const dir = path.join(holder, 'wt');
  // Checkout hooks off: nothing may change the files between the commit and what is read or checked.
  git(['-c', `core.hooksPath=${os.devNull}`, 'worktree', 'add', '--quiet', '--detach', dir, head], root);
  const remove = () => { tryGit(['worktree', 'remove', '--force', dir], root); fs.rmSync(holder, { recursive: true, force: true }); tryGit(['worktree', 'prune'], root); };
  try {
    if (tryGit(['config', '--bool', 'core.sparseCheckout'], dir) === 'true') {
      // Never disable sparsity through shared config. A normal sparse checkout has worktree-local settings.
      if (tryGit(['config', '--bool', 'extensions.worktreeConfig'], dir) !== 'true') throw new Error('cannot materialize sparse sources without worktree-local config');
      git(['-c', `core.hooksPath=${os.devNull}`, 'sparse-checkout', 'disable'], dir);
    }
    if (git(['status', '--porcelain', '--untracked-files=all'], dir) !== '' || git(['rev-parse', 'HEAD'], dir) !== head) throw new Error(`the worktree for ${head.slice(0, 7)} does not match the commit`);
    return { dir, remove };
  } catch (err) { remove(); throw err; }
}

// A publication must have exactly one parent (<head>) and only add or modify allowed regular files.
// Return a reason for a commit that fails these checks; let Git read failures propagate.
function publicationViolation(cwd, head, commit, allowed) {
  const parents = git(['rev-list', '--parents', '-n', '1', commit], cwd).split(' ').slice(1);
  if (parents.length !== 1 || parents[0] !== head) return `the artifact commit's parent is not ${head.slice(0, 7)}; not pushed`;
  const raw = execFileSync('git', ['diff-tree', '-r', '--no-renames', '-z', head, commit], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
  const bad = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldMode, newMode, , , status] = raw[i].replace(/^:/, '').split(' ');
    const file = raw[i + 1];
    const regular = ['100644', '100755'];
    const ok = allowed.has(file) && regular.includes(newMode) && (status === 'A' ? oldMode === '000000' : status === 'M' && oldMode === newMode);
    if (!ok) bad.push(`${file} (${status} ${oldMode}->${newMode})`);
  }
  return bad.length ? `the artifact commit changes more than its artifacts; not pushed: ${bad.join(', ')}` : null;
}

// Refuse to push a commit that violates these checks, even if it was changed by a commit hook.
function checkPublication(cwd, head, commit, allowed) {
  const violation = publicationViolation(cwd, head, commit, allowed);
  if (violation) throw new Error(violation);
}

// Read-side evidence only. Never use commit text to authorize a push, review exemption, or merge.
// v1 attested a source head but prompted from the scheduler watermark. It cannot prove inspection continuity.
// v2 did not guarantee that a sparse publishing worktree materialized the mapped source files.
// v3 did not bind the materialized source and artifact bytes to the blobs in the receipt's trees.
const INSPECTION = 'W12-Inspection-v4: ';

function inspectionValue({ due, head, branch, tree, touched }) {
  const artifacts = due.filter(d => [d.path, ...(d.outputs || [])].some(f => touched.includes(f))).map(d => d.path);
  return JSON.stringify({ source: head, tree, branch, artifacts });
}

// Git identifies the trailer block (not matching prose). NUL separates duplicates and cannot occur in JSON.
function committedInspection(root, commit) {
  const key = INSPECTION.slice(0, -2);
  const value = git(['-c', 'trailer.separators=:', 'show', '-s', `--format=%(trailers:key=${key},valueonly,unfold,separator=%x00)`, commit], root);
  return value && !value.includes('\0') ? value : null;
}

function commitMessage(opts) {
  const { due, head, ticket, sync } = opts;
  return [
    `docs(artifacts): bring ${due.length} artifact${due.length === 1 ? '' : 's'} up to date with ${head.slice(0, 7)}${ticket ? ` [${ticket}]` : ''}`,
    '',
    'Updated by the artifact sync (documentation W12) for:',
    ...due.map(d => `- ${d.path}`),
    '',
    `Model: ${sync.model}`,
    `Thinking-effort: ${sync.effort}`,
    `Harness: ${sync.harness}`,
    `${INSPECTION}${inspectionValue(opts)}`,
  ].join('\n');
}

function prBody({ branch, base, head, due, ticket }) {
  const details = due.map(d => `- \`${d.path}\`: ${d.retry ? 'full inspection after a skipped mapping' : `sources changed: ${d.changed.map(f => `\`${f}\``).join(', ')}`}`).join('\n');
  return [
    ...(ticket ? [`Ticket: ${ticket}`] : []),
    'Blast-radius: low — only artifact files mapped in models.json change; no code, config, or tests (documentation W12).',
    '',
    `Artifact sync for \`${branch}\` at ${head.slice(0, 7)} (from ${base.slice(0, 7)}).`,
    '',
    Buffer.byteLength(details) <= 32 * 1024 ? details : `${due.length} artifacts due; see the mapped sources in the code range above.`,
    '',
    'Only artifact files from `models.json` change here, in one commit on the code branch\'s pushed tip. Merge it into the code branch through the usual review and merge path.',
  ].join('\n');
}

// NUL-delimited and with rename detection off, so every path arrives literally and both ends of a move are listed.
function gitRecords(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: Infinity }).split('\0').filter(Boolean);
}

function changedFiles(args, cwd) {
  return gitRecords(cwd, ['diff', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', ...args]);
}

function untrackedFiles(cwd) {
  return gitRecords(cwd, ['ls-files', '-z', '--others', '--exclude-standard']);
}

function treeLinks(root, ref, tracked) {
  const links = [];
  for (const row of gitRecords(root, ['ls-tree', '-r', '-z', ref])) {
    const file = row.slice(row.indexOf('\t') + 1);
    const [mode, , oid] = row.split('\t', 1)[0].split(' ');
    tracked?.set(file, { mode, oid });
    if (mode === '120000' || mode === '160000') links.push({ mode, file, oid });
  }
  return links;
}

// A link may itself match a glob or stand in for a directory above a match (Git never lists its children).
// Match directory prefixes too. Once ** can cross a slash it can hide an arbitrary subtree.
function possibleSourceLink(glob) {
  const star = glob.indexOf('**');
  const end = star < 0 ? glob : glob.slice(0, star + 2);
  const prefixes = [end];
  for (let i = 0; i < end.length; i++) if (end[i] === '/') prefixes.push(end.slice(0, i));
  const patterns = prefixes.map(globToRegExp);
  return file => patterns.some(re => re.test(file));
}

// A glob that matches a gitlink selects the superproject pointer, not files in the submodule.
// Check each glob separately: selecting the pointer cannot satisfy another glob requesting its children.
function linkPolicy(globs) {
  const rules = globs.map(g => ({ direct: globToRegExp(g), possible: possibleSourceLink(g) }));
  return {
    relevant: file => rules.some(r => r.possible(file)),
    reason: ({ mode, file }) => {
      if (!rules.some(r => r.possible(file) && (mode !== '160000' || !r.direct.test(file)))) return null;
      return mode === '160000' ? 'unsupported gitlink descendants' : 'unsupported source symlink';
    },
  };
}

function obstruction(links, policy) {
  for (const link of links) {
    const reason = policy.reason(link);
    if (reason) return { file: link.file, reason };
  }
  return null;
}

// Check index modes even on core.symlinks=false checkouts. Check worktree entries component by component:
// a directory replaced by a local link may appear in the diff only as deletions of its former children.
function checkoutSourceLink(root, policy, local, index) {
  const candidates = new Set(local);
  const pointers = new Set();
  for (const row of index) {
    const file = row.slice(row.indexOf('\t') + 1);
    const mode = row.slice(2, 8);
    if (mode === '120000' || mode === '160000') {
      const reason = policy.reason({ mode, file });
      if (reason) return { file, reason };
      if (mode === '160000') pointers.add(file);
    }
    if (/^[a-zS] /.test(row)) candidates.add(file); // git diff may omit it
  }
  const directories = new Map();
  for (const file of candidates) {
    let prefix = '';
    for (const part of file.split('/').filter(Boolean)) {
      prefix = prefix ? `${prefix}/${part}` : part;
      if (!policy.relevant(prefix)) break;
      if (!directories.has(prefix)) {
        const stat = fs.lstatSync(path.join(root, prefix), { throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) return { file: prefix, reason: 'unsupported source symlink' };
        // ls-files --others can list a newly introduced nested repository as a directory, not its files.
        if (stat?.isDirectory() && !pointers.has(prefix) && fs.lstatSync(path.join(root, prefix, '.git'), { throwIfNoEntry: false })) {
          return { file: prefix, reason: 'unsupported untracked nested repository' };
        }
        directories.set(prefix, stat?.isDirectory() && !pointers.has(prefix));
      }
      if (!directories.get(prefix)) break;
    }
  }
  return null;
}

// Only inspections incorporated into code history count. Looking through HEAD alone would treat a checkout of
// the open artifact PR as current. The default branch also witnesses landing after a topic branch is deleted.
function landed(root, commit, branch) {
  if (typeof branch !== 'string' || branch.endsWith(SUFFIX) || tryGit(['check-ref-format', `refs/heads/${branch}`], root) === null) return false;
  if ([branch, defaultBranch(root)].some(b => ['refs/heads/', 'refs/remotes/origin/'].some(prefix =>
    tryGit(['merge-base', '--is-ancestor', commit, `${prefix}${b}`], root) !== null))) return true;
  // Topic refs may be pruned in release-only clones. A reachable merge that introduced the publication
  // through a side parent is durable evidence; a checkout of the open publication itself has no such merge.
  if ((tryGit(['branch', '--show-current'], root) || '').endsWith(SUFFIX)) return false;
  for (const merge of lines(git(['rev-list', '--ancestry-path', '--merges', `${commit}..HEAD`], root))) {
    const parentBase = tryGit(['merge-base', commit, `${merge}^1`], root);
    if (parentBase && parentBase !== commit) return true;
  }
  return false;
}

function inspection(root, artifact) {
  // Do not look at other tips, the scheduler's watermark, an attempted sync, or the last edit of the doc.
  const candidates = lines(git(['log', '--topo-order', '--format=%H', `--grep=^${INSPECTION}`, 'HEAD'], root));
  for (const commit of candidates) {
    const value = committedInspection(root, commit);
    if (!value) continue;
    let proof;
    try { proof = JSON.parse(value); } catch { continue; }
    if (!Array.isArray(proof?.artifacts) || !proof.artifacts.includes(artifact.path)) continue;
    const [tree, parent] = git(['show', '-s', '--format=%T%n%P', commit], root).split('\n');
    if (tree !== proof.tree || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(parent) || parent !== proof.source || !landed(root, commit, proof.branch)) continue;
    const config = configAt(root, parent);
    const mapped = config?.artifacts.filter(a => proof.artifacts.includes(a.path)) || [];
    const entry = mapped.find(a => a.path === artifact.path);
    if (!entry || mapped.length !== proof.artifacts.length) continue;
    if (publicationViolation(root, parent, commit, ownedPaths(mapped))) continue;
    const paths = ownedPaths([entry]);
    if (!changedFiles([parent, commit], root).some(f => paths.has(f))) continue;
    return { commit, source: parent, entry };
  }
  return null;
}

function definition(a) { return JSON.stringify([a.sources, a.outputs || [], a.then || null]); }

function completePublication(root, commit, paths) {
  const tree = execFileSync('git', ['--literal-pathspecs', 'ls-tree', '-z', commit, '--', ...paths], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  return tree.length === paths.size && tree.every(row => /^100(?:644|755) blob /.test(row));
}

// Hash literal file bytes with Git's blob framing; never run a filter to prove what a checkout contains.
// Bound reads per mapping, stream large files, and share successful comparisons across overlapping mappings.
function byteCheck(root, tracked) {
  const verified = new Set(), chunk = Buffer.allocUnsafe(64 * 1024);
  return (files, allowNew = false) => {
    let remaining = 128 * 1024 * 1024;
    for (const file of files) {
      const blob = tracked.get(file);
      const failure = { file, reason: 'cannot verify materialized bytes against Git blob' };
      try {
        // Check ancestors top down before reading, including for a newly created artifact/output.
        const parts = file.split('/');
        if (parts.some(p => !p || p === '.' || p === '..')) return failure;
        let name = root;
        for (const part of parts.slice(0, -1)) {
          name = path.join(name, part);
          const dir = fs.lstatSync(name, { throwIfNoEntry: false });
          if (dir && !dir.isDirectory()) return failure;
        }
        name = path.join(root, file);
        const stat = fs.lstatSync(name, { throwIfNoEntry: false });
        if (!blob && allowNew && !stat) continue;
        if (!stat?.isFile() || !blob || !/^100(?:644|755)$/.test(blob.mode)) return failure;
        remaining -= stat.size;
        if (remaining < 0) return { file, reason: 'materialized byte check exceeds 128 MiB at' };
        if (verified.has(file)) continue;
        const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          if (!fs.fstatSync(fd).isFile()) return failure;
          const hash = crypto.createHash(blob.oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${stat.size}\0`);
          for (let left = stat.size; left > 0;) {
            const n = fs.readSync(fd, chunk, 0, Math.min(left, chunk.length));
            if (!n) return failure;
            hash.update(chunk.subarray(0, n));
            left -= n;
          }
          if (fs.readSync(fd, chunk, 0, 1) || hash.digest('hex') !== blob.oid) return failure;
          verified.add(file);
        } finally { fs.closeSync(fd); }
      } catch { return failure; }
    }
    return null;
  };
}

function materializedPaths(entry, tracked) {
  const paths = ownedPaths([entry]), sources = entry.sources.map(globToRegExp);
  for (const [file, { mode }] of tracked) {
    if (mode !== '160000' && sources.some(re => re.test(file))) paths.add(file);
  }
  return paths; // direct gitlink sources attest only the pointer; artifacts/outputs must be regular
}

// The watermark selects artifacts to schedule, never the scope of their receipts. Work from the private
// checkout at the publication parent. Reuse a landed inspection only for the same mapping and artifact tree.
function inspectionScopes(root, head, due) {
  const tracked = new Map();
  const links = treeLinks(root, head, tracked), check = byteCheck(root, tracked);
  const proofLinks = new Map();
  const eligible = [], scopes = [], skipped = [];
  for (const entry of due) {
    const policy = linkPolicy(entry.sources);
    const problem = obstruction(links, policy) || check(materializedPaths(entry, tracked), true);
    if (problem) { skipped.push({ path: entry.path, ...problem }); continue; }
    const proof = !entry.retry && inspection(root, entry);
    if (proof && !proofLinks.has(proof.source)) proofLinks.set(proof.source, treeLinks(root, proof.source));
    const paths = ownedPaths([entry]);
    const continuous = proof && !obstruction(proofLinks.get(proof.source), policy) && definition(entry) === definition(proof.entry) && completePublication(root, proof.commit, paths)
      && !changedFiles([proof.commit, head], root).some(f => paths.has(f));
    const files = continuous ? changedFiles([proof.source, head], root) : [...tracked.keys()];
    const sources = dueEntries([entry], files)[0]?.changed || [];
    if (continuous && !sources.length) continue; // Already inspected; a full retry never reuses a proof.
    const selected = new Set(sources);
    const gitlinks = links.filter(l => l.mode === '160000' && selected.has(l.file)).map(({ file, oid }) => ({ file, oid }));
    const present = sources.filter(f => tracked.has(f));
    eligible.push(entry);
    scopes.push({ path: entry.path, globs: entry.sources, since: continuous ? proof.source : null,
      present, removed: sources.filter(f => !tracked.has(f)), ...(gitlinks.length ? { gitlinks } : {}) });
  }
  return { eligible, scopes, skipped };
}

function artifactContext(cwd, file) {
  const result = { path: file, artifact: null, status: 'unknown', inspectedSourceCommit: null, sources: [], changedSources: [], changedArtifacts: [] };
  try {
    const root = git(['rev-parse', '--show-toplevel'], cwd);
    result.path = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
    const owners = loadConfig(root)?.artifacts.filter(a => ownedPaths([a]).has(result.path));
    if (owners?.length !== 1) return { ...result, reason: 'path has no unique mapping in models.json' };
    const [entry] = owners;
    result.artifact = entry.path;
    result.sources = entry.sources;
    const proof = inspection(root, entry);
    // With no proof, show candidate changes since the default branch fork, not a fictitious inspection at it.
    const main = defaultBranch(root);
    const since = proof?.source || tryGit(['merge-base', 'HEAD', `refs/remotes/origin/${main}`], root) || 'HEAD';
    const local = [...changedFiles(['--cached', 'HEAD'], root), ...changedFiles([], root), ...untrackedFiles(root)];
    const changes = [...new Set([...changedFiles([since, 'HEAD'], root), ...local])].sort();
    result.changedSources = dueEntries([entry], changes)[0]?.changed || [];
    if (!proof) return { ...result, reason: 'no landed W12 inspection for this artifact' };
    const policy = linkPolicy(entry.sources);
    const priorLink = obstruction(treeLinks(root, proof.source), policy);
    if (priorLink) return { ...result, reason: `${priorLink.reason} at inspected revision: ${priorLink.file}` };
    result.inspectedSourceCommit = proof.source;
    const index = gitRecords(root, ['ls-files', '-v', '--stage', '-z']);
    const tracked = new Map();
    const link = obstruction(treeLinks(root, 'HEAD', tracked), policy) || checkoutSourceLink(root, policy, local, index);
    if (link) return { ...result, reason: `${link.reason} in checkout mapping: ${link.file}` };
    if (definition(entry) !== definition(proof.entry)) return { ...result, reason: 'mapping changed since inspection' };
    const paths = ownedPaths([entry]);
    if (!completePublication(root, proof.commit, paths)) return { ...result, reason: 'publication lacks an inspected artifact or output' };
    // A sparse checkout or assume-unchanged entry can hide a real edit (or a missing file) from git diff.
    const hidden = index.filter(row => /^[a-zS] /.test(row)).map(row => row.slice(row.indexOf('\t') + 1))
      .filter(f => paths.has(f) || matchesAny(f, entry.sources));
    if (hidden.length) return { ...result, reason: `git skips worktree checks for: ${hidden.join(', ')}` };
    result.changedArtifacts = [...new Set([...changedFiles([proof.commit, 'HEAD'], root), ...local].filter(f => paths.has(f)))].sort();
    // A stale report also guides a reader to a subset of paths. Verify every path it would omit.
    const unchanged = materializedPaths(entry, tracked);
    for (const f of [...result.changedSources, ...result.changedArtifacts]) unchanged.delete(f);
    const mismatch = byteCheck(root, tracked)(unchanged);
    if (mismatch) return { ...result, reason: `${mismatch.reason}: ${mismatch.file}` };
    result.status = result.changedSources.length || result.changedArtifacts.length ? 'stale' : 'current';
    return result;
  } catch (err) { return { ...result, reason: `cannot establish freshness: ${err.message}` }; }
}

// deps.spawnSync runs the agent and gh, deps.push the push: tests replace them, never git itself.
// The run owns the lock from its first check to its last state write, and works only from <head>, the code branch's
// tip on origin: it re-checks that tip, builds one commit on it in a fresh worktree, validates that exact commit, and
// pushes it to <branch>-artifacts without overwriting anything it did not publish itself.
function run({ root, branch, head, token, expectRepo }, deps = {}) {
  const exec = deps.spawnSync || spawnSync;
  const dir = stateDir(root);
  const lock = path.join(dir, `${safeName(branch)}.lock`);
  claimLock(lock, token);
  let wt = null;
  try {
    const verifyScope = () => {
      if (!expectRepo) return null;
      const scope = currentScope(root, { repo: expectRepo, branch, head });
      if (scope.skip) throw new Error(scope.skip);
      return scope.destination;
    };
    const remote = publicationRemote(verifyScope());
    const state = readState(dir, branch);
    if (state.synced === head) return `${head.slice(0, 7)} is already synced`;
    const base = baselineFor(root, state, head);
    if (!base) throw new Error(`cannot establish where ${branch}'s outstanding artifact work starts (no recorded baseline and no default branch ref); fetch the default branch and retry`);
    const keep = settled(root, state, head) ? { baseline: head } : {};
    if (state.published && state.publishedFor && settled(root, state, head) && base !== state.baseline) writeState(dir, branch, { baseline: base });
    const tipOf = deps.remoteTip || (b => remoteTip(root, b, remote));
    const checkTip = () => {
      const live = tipOf(branch);
      if (live !== head) throw new Error(`${branch} is at ${live ? live.slice(0, 7) : 'nothing'} on origin, not ${head.slice(0, 7)}; the next agent finish syncs it`);
    };
    checkTip();
    // The config the commits themselves carry, not whatever the working copy holds now.
    const config = configAt(root, head);
    if (!config || !config.sync || !HARNESSES[config.sync.harness]) throw new Error(`no usable artifact-sync entry in ${CONFIG} at ${head.slice(0, 7)}`);
    const scheduled = scheduledEntries(root, state, config, base, head);
    if (!scheduled.length) { writeState(dir, branch, { synced: head, ...keep, pending: [], error: null }); return 'no artifact is due'; }
    const ticket = ticketOf(branch);
    const name = `${branch}${SUFFIX}`;
    wt = freshWorktree(root, head);
    const env = { ...process.env, [ENV_FLAG]: '1' };
    const { eligible, scopes, skipped } = inspectionScopes(wt.dir, head, scheduled);
    // Record obstructions before running any eligible work: failures must not erase a pending retry.
    const recordSkips = entries => writeState(dir, branch, { pending: [...skipped, ...entries.flatMap(d => d.retry || [])] });
    if (skipped.length) recordSkips(eligible);
    if (!eligible.length) {
      if (skipped.length) {
        writeState(dir, branch, { attempted: head, error: null });
        return `no eligible artifacts${skipDetails(skipped)}`;
      }
      writeState(dir, branch, { synced: head, ...keep, pending: [], error: null });
      return 'artifacts already current';
    }
    const repo = expectRepo ? `github.com/${expectRepo}` : deps.repo || originRepo(root);
    // One path per line for paged readers, no path list in argv. Exclusive creation never clobbers a checkout
    // file. Receipts come from the caller's own data, not a manifest returned or modified by the updater.
    const manifest = `w12-inspection-${crypto.randomUUID()}.json`;
    const file = path.join(wt.dir, manifest);
    fs.writeFileSync(file, JSON.stringify(scopes, null, 2) + '\n', { flag: 'wx', mode: 0o400 });
    const initial = fs.lstatSync(file, { bigint: true });
    const [cmd, args] = HARNESSES[config.sync.harness](config.sync, prompt({ head, manifest, harness: config.sync.harness }));
    const agent = exec(cmd, args, { cwd: wt.dir, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: AGENT_TIMEOUT_MS, env });
    if (agent.error || agent.status !== 0) throw new Error(`${cmd} failed: ${agent.error ? agent.error.message : (agent.stderr || '').trim().slice(-2000)}`);
    const final = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (final?.ino !== initial.ino || final.ctimeNs !== initial.ctimeNs || final.size !== initial.size) {
      throw new Error('the sync agent changed its inspection manifest; nothing published');
    }
    fs.unlinkSync(file); // before render, staging, and publication checks; on failure the private worktree is removed
    if (git(['rev-parse', 'HEAD'], wt.dir) !== head || tryGit(['symbolic-ref', '-q', 'HEAD'], wt.dir) !== null) {
      throw new Error('the sync agent moved HEAD or checked out a branch; nothing published');
    }
    for (const d of eligible) if (d.then) sh(d.then, wt.dir);
    const writable = ownedPaths(eligible);
    const edits = [...new Set([...changedFiles(['HEAD'], wt.dir), ...untrackedFiles(wt.dir)])];
    const outside = edits.filter(f => !writable.has(f));
    if (outside.length) throw new Error(`the sync agent changed files that are not its artifacts, nothing published: ${outside.join(', ')}`);
    if (edits.length) git(['--literal-pathspecs', 'add', '--', ...edits], wt.dir);
    // A render can change byte identity or push the aggregate over the reader's budget. Check the
    // complete staged mapping before issuing its receipt; unstage rejected edits in this private index.
    const staged = new Map();
    let tree = git(['write-tree'], wt.dir);
    treeLinks(wt.dir, tree, staged);
    const checkFinalMapping = byteCheck(wt.dir, staged);
    const due = eligible.filter(d => {
      const mismatch = checkFinalMapping(materializedPaths(d, staged));
      if (mismatch) skipped.push({ path: d.path, ...mismatch });
      return !mismatch;
    });
    const allowed = ownedPaths(due);
    if (due.length !== eligible.length) {
      recordSkips(due);
      const rejected = [...writable].filter(f => !allowed.has(f));
      if (rejected.length) git(['--literal-pathspecs', 'reset', '-q', head, '--', ...rejected], wt.dir);
      tree = git(['write-tree'], wt.dir);
    }
    const touched = changedFiles([head, tree], wt.dir);
    const report = skipDetails(skipped);
    const retries = due.filter(d => d.retry).map(d => d.retry);
    const finished = skipped.length ? { attempted: head } : { synced: head };
    if (!touched.length) {
      writeState(dir, branch, { ...finished, ...(skipped.length ? {} : keep),
        pending: [...skipped, ...retries.filter(r => r.resolvedBy)], error: null });
      return `${!due.length ? 'no eligible artifacts' : skipped.length ? 'eligible artifacts unchanged' : 'artifacts already current'}${report}`;
    }
    const receipt = { due, head, branch, tree, touched, ticket, sync: config.sync };
    execFileSync('git', ['commit', '--quiet', '-F', '-'], { cwd: wt.dir, input: commitMessage(receipt), env, stdio: ['pipe', 'pipe', 'pipe'] });
    const commit = git(['rev-parse', 'HEAD'], wt.dir);
    checkPublication(wt.dir, head, commit, allowed);
    if (committedInspection(wt.dir, commit) !== inspectionValue(receipt)) throw new Error('the committed inspection receipt is missing, ambiguous, or changed; not pushed');
    if (git(['rev-parse', `${commit}^{tree}`], wt.dir) !== tree) throw new Error('the artifact tree changed during commit; not pushed');
    // <branch>-artifacts is replaced only when it is absent or still holds what this clone last published.
    verifyScope(); // If the checkout moved while the agent worked, abandon the scoped publication.
    checkTip(); // A later origin edit cannot redirect these requests or the push.
    const current = tipOf(name);
    if (current && current !== state.published) throw new Error(`${name} on origin is at ${current.slice(0, 7)}, which this sync did not publish; not overwritten`);
    (deps.push || (() => git([...remote.config, 'push', '--quiet', `--force-with-lease=refs/heads/${name}:${current}`, remote.name, `${commit}:refs/heads/${name}`], wt.dir)))(commit, current);
    // A landed mixed publication is not a branch-wide baseline. A future run may recheck healthy
    // artifacts, but must retry omitted ones even if their original triggering change has disappeared.
    writeState(dir, branch, { published: commit, publishedFor: skipped.length ? null : head,
      pending: [...skipped, ...retries.map(r => ({ ...r, resolvedBy: commit }))] });
    // GitHub updates an open PR's head shortly after a push: a few tries before a mismatch counts.
    let match;
    for (let attempt = 0; ; attempt++) {
      const open = exec('gh', ['pr', 'list', '--repo', repo, '--head', name, '--base', branch, '--state', 'open', '--json', 'url,headRefOid,headRefName,baseRefName,isCrossRepository'], { cwd: wt.dir, encoding: 'utf8' });
      if (open.error || open.status !== 0) throw new Error(`pushed ${name}, but gh pr list failed: ${open.error ? open.error.message : (open.stderr || '').trim()}`);
      let found;
      try { found = JSON.parse(open.stdout || '[]'); } catch { throw new Error(`pushed ${name}, but gh pr list returned no JSON`); }
      match = found.find(x => x.headRefName === name && x.baseRefName === branch && x.isCrossRepository === false);
      if (!match || match.headRefOid === commit) break;
      if (attempt >= (deps.lookupTries ?? 5) - 1) throw new Error(`the open PR for ${name} is at ${String(match.headRefOid).slice(0, 7)}, not the pushed ${commit.slice(0, 7)}`);
      (deps.sleep || (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)))(2000);
    }
    let pr = match ? match.url : '';
    if (!pr) {
      const title = `${ticket ? `${ticket}: ` : ''}artifacts for ${branch} at ${head.slice(0, 7)}`;
      const made = exec('gh', ['pr', 'create', '--repo', repo, '--base', branch, '--head', name, '--title', title, '--body', prBody({ branch, base, head, due, ticket })], { cwd: wt.dir, encoding: 'utf8' });
      if (made.error || made.status !== 0) throw new Error(`pushed ${name}, but gh pr create failed: ${made.error ? made.error.message : (made.stderr || '').trim()}`);
      pr = (made.stdout || '').trim();
    } else if (due.length !== scheduled.length || retries.length) {
      // The previous body may advertise a blocked or already-covered artifact, or omit a repaired one.
      const updated = exec('gh', ['pr', 'edit', pr, '--repo', repo, '--body', prBody({ branch, base, head, due, ticket })], { cwd: wt.dir, encoding: 'utf8' });
      if (updated.error || updated.status !== 0) throw new Error(`pushed ${name}, but gh pr edit failed: ${updated.error ? updated.error.message : (updated.stderr || '').trim()}`);
    }
    writeState(dir, branch, { ...finished, error: null });
    return `artifacts ${commit.slice(0, 7)} on ${name}; PR ${pr}${report}`;
  } catch (err) {
    writeState(dir, branch, { error: `${new Date().toISOString()} ${head.slice(0, 7)}: ${err.message}` });
    throw err;
  } finally {
    if (wt) wt.remove();
    releaseLock(lock, String(process.pid));
  }
}

// What may skip review: brainfab's flow map, and nothing else. Its own check (build-flow-map.js --check) validates the
// data and proves the page; merge runs it at the exact head before merging. Every other mapping, Markdown and HTML
// pages included, is still synced but keeps the normal review.
const EXEMPT = ['docs/flow-map.json', 'docs/flow-map.html'];
const FLOW_MAP_CHECK = 'node scripts/build-flow-map.js --check';

function exemptPaths(artifacts) {
  const mapped = new Set(artifacts.flatMap(a => [a.path, ...(a.outputs || [])]));
  return new Set(EXEMPT.filter(f => mapped.has(f)));
}

// Files changed in base...head that may not skip review under <base>'s models.json. The base's config, so a PR cannot
// widen its own exemption; models.json is never exempt.
function scope(root, base, head = 'HEAD') {
  const config = configAt(root, base);
  const changed = changedFiles([`${base}...${head}`], root);
  if (!config || !config.artifacts.length) return { changed, outside: changed };
  const exempt = exemptPaths(config.artifacts);
  return { changed, outside: changed.filter(f => !exempt.has(f)) };
}

// The review exemption for one PR, checked against the PR's own base and head commits: its head branch is
// <base>-artifacts, its head commit is the one this clone's sync published for that branch (the sync's record, not a
// copyable trailer), and every file it changes may skip review.
function prScope(root, number, deps = {}) {
  const view = (deps.prView || (n => JSON.parse(execFileSync('gh', ['api', `repos/${originRepo(root)}/pulls/${n}`, '--jq',
    '{base: .base.ref, baseSha: .base.sha, head: .head.ref, headSha: .head.sha, headRepo: .head.repo.full_name, baseRepo: .base.repo.full_name, state: .state}'], { cwd: root, encoding: 'utf8' }))))(number);
  const reasons = [];
  if (view.state && view.state !== 'open') reasons.push(`the PR is ${view.state}`);
  if (view.headRepo !== view.baseRepo) reasons.push(`head ${view.headRepo} is not the base repository ${view.baseRepo}`);
  if (view.head !== `${view.base}${SUFFIX}`) reasons.push(`head branch ${view.head} is not ${view.base}${SUFFIX}`);
  const published = readState(stateDir(root), view.base).published;
  if (published !== view.headSha) reasons.push(`head ${String(view.headSha).slice(0, 7)} is not the commit this clone's sync published for ${view.base} (${published ? published.slice(0, 7) : 'none'})`);
  if (!reasons.length) {
    if (!deps.prView) tryGit(['fetch', '--quiet', 'origin', view.baseSha, view.headSha], root);
    const { changed, outside } = scope(root, view.baseSha, view.headSha);
    if (!changed.length) reasons.push('the PR changes nothing');
    if (outside.length) reasons.push(`files that may not skip review: ${outside.join(', ')}`);
  }
  return { view, reasons };
}

// The exemption, used: scope the PR; run the flow map's own check in a fresh worktree at its head (the check
// runs here, never assumed); refuse if GitHub reports any check that is not green; scope again
// and require the same base and head; then merge exactly that head. Anything else declines.
function mergeExempt(root, number, deps = {}) {
  const repo = deps.repo || originRepo(root);
  const first = prScope(root, number, deps);
  if (first.reasons.length) return { merged: null, reasons: first.reasons };
  const reasons = [];
  const local = (deps.localCheck || (head => {
    const wt = freshWorktree(root, head);
    try { sh(FLOW_MAP_CHECK, wt.dir); return null; } catch (err) { return err.message; } finally { wt.remove(); }
  }))(first.view.headSha);
  if (local) reasons.push(`the flow map's check fails at this head: ${local}`);
  const ran = (deps.checks || (n => {
    const r = spawnSync('gh', ['pr', 'checks', String(n), '--repo', repo, '--json', 'name,bucket'], { cwd: root, encoding: 'utf8' });
    if (r.status !== 0 && /no checks reported/i.test(r.stderr || '')) return [];
    try { return JSON.parse(r.stdout); } catch { return null; }
  }))(number);
  if (ran === null) reasons.push('could not read the PR checks');
  else {
    const notGreen = ran.filter(c => c.bucket !== 'pass' && c.bucket !== 'skipping');
    if (notGreen.length) reasons.push(`checks not green: ${notGreen.map(c => `${c.name} (${c.bucket})`).join(', ')}`);
  }
  if (reasons.length) return { merged: null, reasons };
  const again = prScope(root, number, deps);
  if (again.reasons.length) return { merged: null, reasons: again.reasons };
  if (again.view.baseSha !== first.view.baseSha || again.view.headSha !== first.view.headSha) {
    return { merged: null, reasons: ['the PR base or head changed while its checks were read; run merge again'] };
  }
  const doMerge = deps.merge || ((n, head) => spawnSync('gh', ['pr', 'merge', String(n), '--repo', repo, '--merge', '--match-head-commit', head], { cwd: root, encoding: 'utf8', stdio: 'inherit' }).status === 0);
  return doMerge(number, first.view.headSha) ? { merged: first.view.headSha, reasons: [] } : { merged: null, reasons: ['gh pr merge refused'] };
}

function readStdin(timeoutMs = 500) {
  return new Promise(resolve => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    const done = () => resolve(data);
    setTimeout(done, timeoutMs).unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => { data += d; });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

function option(args, name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

async function main(argv) {
  const [cmd, ...args] = argv;
  if (cmd === 'handoff') {
    const [baseRepo, repo, branch, head] = args;
    if (args.length !== 4 || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) || !branch || !/^[0-9a-f]{40}$/.test(head)) {
      console.error('handoff needs <base-owner/repo> <head-owner/repo> <head-branch> <full-head-sha> from the created PR');
      return 2;
    }
    if (baseRepo.toLowerCase() !== repo.toLowerCase()) { console.error('cannot hand off a fork PR'); return 1; }
    const target = checkoutTarget(process.cwd(), process.env, { repo, branch, head });
    if (target.skip) { console.error(`handoff refused: ${target.skip}`); return 1; }
    const dir = stateDir(target.root);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeName(branch)}.log`);
    const log = fs.openSync(file, 'a');
    try {
      const child = spawn(process.execPath, [__filename, 'hook', '--cwd', target.root, '--expect-repo', repo, '--expect-branch', branch, '--expect-head', head],
        { cwd: target.root, detached: true, stdio: ['ignore', log, log] });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
    } finally { fs.closeSync(log); }
    console.log(`Handed off ${repo}:${branch} at ${head}; see ${file}`);
    return 0;
  }
  if (cmd === 'hook') {
    // A hook never fails the agent: whatever happens, exit 0. Claude and Antigravity pass cwd on stdin, Pi with --cwd.
    // Antigravity expects a JSON object on stdout (--json).
    const jsonOut = args.includes('--json');
    try {
      let cwd = option(args, '--cwd');
      if (!cwd) { try { cwd = JSON.parse(await readStdin() || '{}').cwd; } catch { /* no payload */ } }
      cwd ||= process.cwd();
      const expected = { repo: option(args, '--expect-repo'), branch: option(args, '--expect-branch'), head: option(args, '--expect-head') };
      const scoped = Object.keys(expected).some(k => args.includes(`--expect-${k}`));
      if (scoped && Object.values(expected).some(v => !v)) throw new Error('a PR handoff needs its repository, branch and head');
      const message = scoped ? await scopedHook(cwd, process.env, expected) : hook(cwd);
      console.error(`artifact-sync: ${message}`);
    } catch (err) { console.error(`artifact-sync: ${err.message}`); }
    if (jsonOut) process.stdout.write('{}\n');
    return 0;
  }
  if (cmd === 'context') {
    const file = option(args, '--path');
    if (!file || file.startsWith('--')) { console.error('context needs --path <repo-relative file>'); return 2; }
    console.log(JSON.stringify(artifactContext(option(args, '--cwd') || process.cwd(), file), null, 2));
    return 0;
  }
  if (cmd === 'due') {
    const p = plan(option(args, '--cwd') || process.cwd());
    if (!p.skip) {
      const lock = path.join(p.dir, `${safeName(p.branch)}.lock`);
      const held = lockStatus(lock);
      if (held) console.log(held.stale ? `blocked by a stale lock: remove ${lock} to resume` : `a sync is running (${held.raw})`);
    }
    console.log(p.skip ? `nothing to do: ${p.skip}` : p.due.length ? p.due.map(d => `${d.path}  <-  ${d.retry ? `retry after ${d.retry.reason} ${d.retry.file}` : d.changed.join(', ')}`).join('\n') : 'no artifact is due');
    return 0;
  }
  if (cmd === 'run') {
    const opts = { root: option(args, '--root'), branch: option(args, '--branch'), base: option(args, '--base'), head: option(args, '--head') };
    const token = option(args, '--token');
    if (Object.values(opts).some(v => !v)) { console.error('run needs --root, --branch, --base and --head'); return 2; }
    try { console.log(`${new Date().toISOString()} ${run({ ...opts, token, expectRepo: option(args, '--expect-repo') })}`); return 0; }
    catch (err) { console.error(`${new Date().toISOString()} artifact sync failed: ${err.message}`); return 1; }
  }
  if (cmd === 'scope') {
    const pr = option(args, '--pr');
    if (!pr) { console.error('scope needs --pr <number>, run in the clone whose sync published it'); return 2; }
    const root = git(['rev-parse', '--show-toplevel'], process.cwd());
    const { view, reasons } = prScope(root, pr);
    if (reasons.length) { console.error(`PR #${pr} is not an exempt artifact PR; the full review applies:\n${reasons.map(r => `  ${r}`).join('\n')}`); return 1; }
    console.log(`PR #${pr}: artifact-only, published by this clone's sync; it may skip the double-pass review.\nMerge exactly this head: --match-head-commit ${view.headSha}`);
    return 0;
  }
  if (cmd === 'merge') {
    const pr = option(args, '--pr');
    if (!pr) { console.error('merge needs --pr <number>'); return 2; }
    const root = git(['rev-parse', '--show-toplevel'], process.cwd());
    const { merged, reasons } = mergeExempt(root, pr);
    if (!merged) { console.error(`PR #${pr} is not merged as an exempt artifact PR; review it as usual:\n${reasons.map(r => `  ${r}`).join('\n')}`); return 1; }
    console.log(`PR #${pr} merged at ${merged}`);
    return 0;
  }
  console.error('usage: artifact-sync.js hook [--cwd <dir>] | handoff <base-owner/repo> <head-owner/repo> <head-branch> <head-sha> | due [--cwd <dir>] | context --path <file> [--cwd <dir>] | scope --pr <number> | merge --pr <number> | run --root <dir> --branch <b> --base <sha> --head <sha>');
  return 2;
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });

module.exports = { CONFIG, ENV_FLAG, HARNESSES, artifactContext, changedFiles, mergeExempt, originRepo, releaseLock, exemptPaths, prScope, safeName, claimLock, globToRegExp, matchesAny, parseConfig, dueEntries, ownedPaths, ticketOf, plan, hook, run, scope, prompt, commitMessage, acquireLock };
