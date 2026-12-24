#!/usr/bin/env node
'use strict';

// skills/documentation/scripts/artifact-sync.js: which artifacts are due, the hook's guards, the sync run, and the
// review exemption for an artifact PR. Git and the push use temporary repositories with a bare origin; the agent
// and gh are faked.

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');
const sync = require('../skills/documentation/scripts/artifact-sync');
const { parseBlastRadius } = require('../skills/git-workflow-and-versioning/scripts/brainfab-git-check');

const dirs = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const BRANCH = 'FAC-1-feature';
const CONFIG = {
  'artifact-sync': { label: 'Sync', harness: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
  artifacts: [
    { path: 'docs/map.md', sources: ['src/**/*.js'], then: 'cp docs/map.md docs/map.html', outputs: ['docs/map.html'] },
    { path: 'docs/page.html', sources: ['web/**'] },
    { path: 'docs/flow-map.json', sources: ['lib/**'], then: 'cp docs/flow-map.json docs/flow-map.html', outputs: ['docs/flow-map.html'] },
  ],
};

// A repository with an origin, a pushed code branch FAC-1-feature, and one pushed commit on it that changes `change`.
function repo({ change = 'src/a.js', harness = 'claude' } = {}) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-sync-'));
  dirs.push(top);
  const origin = path.join(top, 'origin.git');
  const root = path.join(top, 'proj');
  git(['init', '--bare', '-q', '-b', 'main', origin], top);
  git(['init', '-q', '-b', 'main', root], top);
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) git(['config', k, v], root);
  for (const d of ['src', 'docs', 'web', 'lib']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'lib/x.js'), '1\n');
  fs.mkdirSync(path.join(root, 'scripts'));
  // A stand-in for brainfab's renderer: --check passes when the page is the data.
  fs.writeFileSync(path.join(root, 'scripts/build-flow-map.js'), "const fs = require('fs');\nconst d = fs.readFileSync('docs/flow-map.json', 'utf8');\nif (process.argv.includes('--check')) process.exit(fs.readFileSync('docs/flow-map.html', 'utf8') === d ? 0 : 1);\nfs.writeFileSync('docs/flow-map.html', d);\n");
  fs.writeFileSync(path.join(root, 'docs/flow-map.json'), '{"v":1}\n');
  fs.writeFileSync(path.join(root, 'docs/flow-map.html'), '{"v":1}\n');
  const config = structuredClone(CONFIG);
  config['artifact-sync'].harness = harness;
  if (harness === 'pi') config['artifact-sync'].model = 'test/fixture';
  fs.writeFileSync(path.join(root, 'models.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'src/a.js'), '1\n');
  fs.writeFileSync(path.join(root, 'src/b.js'), 'unchanged\n');
  fs.writeFileSync(path.join(root, 'web/app.js'), '1\n');
  fs.writeFileSync(path.join(root, 'docs/map.md'), 'v1\n');
  fs.writeFileSync(path.join(root, 'docs/map.html'), 'v1\n');
  fs.writeFileSync(path.join(root, 'docs/page.html'), '<p>v1</p>\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'init'], root);
  git(['remote', 'add', 'origin', origin], root);
  git(['push', '-q', 'origin', 'main'], root);
  git(['fetch', '-q', 'origin'], root);
  const base = git(['rev-parse', 'HEAD'], root);
  git(['checkout', '-qb', BRANCH], root);
  fs.mkdirSync(path.dirname(path.join(root, change)), { recursive: true });
  fs.writeFileSync(path.join(root, change), '2\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'change'], root);
  git(['push', '-q', '-u', 'origin', BRANCH], root);
  return { top, root, origin, base, head: git(['rev-parse', 'HEAD'], root) };
}

let counter = 0;
// Commit a code change on the branch and push it; returns the new head.
function pushChange(root, file = 'src/a.js') {
  fs.writeFileSync(path.join(root, file), `// fixture change ${++counter}\n`);
  git(['commit', '-qam', `change ${file}`], root);
  git(['push', '-q', 'origin', BRANCH], root);
  return git(['rev-parse', 'HEAD'], root);
}

const stateFile = (root, ext) => path.join(root, '.git/brainfab/artifact-sync', `${sync.safeName(BRANCH)}.${ext}`);
const readState = root => JSON.parse(fs.readFileSync(stateFile(root, 'json'), 'utf8'));
const remote = (root, ref) => git(['ls-remote', 'origin', `refs/heads/${ref}`], root).split(/\s/)[0];
const fakeLaunch = calls => (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: process.pid, once() {}, unref() {} }; };

// The fake agent edits files in its cwd, the sync worktree; gh answers list (no PR) and create (a URL).
function fakeExec(calls, edit, gh = {}) {
  return (cmd, args, opts) => {
    const call = { cmd, args, cwd: opts.cwd };
    calls.push(call);
    if (['claude', 'pi', 'agy'].includes(cmd)) {
      call.prompt = cmd === 'pi' ? args.at(-1) : args[1];
      const [, manifest] = /inspection manifest (\S+\.json) /.exec(call.prompt);
      call.scopes = JSON.parse(fs.readFileSync(path.join(opts.cwd, manifest)));
      edit(opts.cwd);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'gh' && args[1] === 'list') return gh.list || { status: 0, stdout: '[]' };
    if (cmd === 'gh' && args[1] === 'create') return { status: 0, stdout: 'https://example.com/pr/7\n' };
    return { status: 1, stderr: 'unexpected' };
  };
}
const edit = cwd => fs.writeFileSync(path.join(cwd, 'docs/map.md'), `v2 ${++counter}\n`);
const runIt = (r, opts = {}) => sync.run({ root: r.root, branch: BRANCH, base: opts.base || r.base, head: opts.head || r.head },
  { spawnSync: fakeExec(opts.calls || [], opts.edit || edit, opts.gh), repo: 'o/r', ...opts.deps });

test('globs are repository-relative', () => {
  const m = (g, f) => sync.globToRegExp(g).test(f);
  assert.ok(m('src/**/*.js', 'src/a.js'));
  assert.ok(m('src/**/*.js', 'src/x/y/a.js'));
  assert.ok(m('src/**/*.js', 'src/multi\nline/a.js'));
  assert.ok(!m('src/*.js', 'src/x/a.js'));
  assert.ok(m('**/*.md', 'README.md'));
  assert.ok(!m('*.md', 'docs/a.md'));
  assert.ok(m('skills/*/SKILL.md', 'skills/linear/SKILL.md'));
  assert.ok(!m('a.js', 'a_js'));
  assert.ok(m('file?.txt', 'file1.txt'));
});

test('an artifact is due only for a changed source that is not itself or its output', () => {
  const art = CONFIG.artifacts[0];
  assert.deepEqual(sync.dueEntries([art], ['README.md']), []);
  assert.deepEqual(sync.dueEntries([{ ...art, sources: ['docs/**'] }], ['docs/map.md', 'docs/map.html']), []);
  assert.deepEqual(sync.dueEntries([art], ['src/a.js', 'docs/x'])[0].changed, ['src/a.js']);
  assert.equal(sync.ticketOf('FAC-39-artifact-sync'), 'FAC-39');
  assert.equal(sync.ticketOf('feature/x'), null);
  assert.notEqual(sync.safeName('a/b'), sync.safeName('a_b'), 'two branches never share a state file');
});

test('the hook starts one background sync per pushed head, and never for the sync agent, main, or an -artifacts branch', () => {
  const r = repo();
  const calls = [];
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls), { branch: 'other' }), /checkout moved/);
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls), { head: r.base }), /checkout moved/);
  assert.match(sync.hook(r.root, { BRAINFAB_ARTIFACT_SYNC: '1' }, fakeLaunch(calls)), /sync agent/);
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls)), /started the artifact sync for docs\/map\.md/);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(1, 3), ['run', '--root']);
  assert.ok(calls[0].args.includes(r.head));
  assert.equal(calls[0].opts.env.BRAINFAB_ARTIFACT_SYNC, '1');
  assert.ok(calls[0].opts.detached);
  fs.rmSync(stateFile(r.root, 'lock'));
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls)), /already synced or attempted/);
  git(['checkout', '-q', 'main'], r.root);
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls)), /not a code branch/);
  git(['checkout', '-qb', `${BRANCH}-artifacts`], r.root);
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls)), /not a code branch/);
  assert.equal(calls.length, 1);
});

test('the hook syncs only the published tip, never local commits that are not pushed', () => {
  const r = repo();
  fs.writeFileSync(path.join(r.root, 'src/a.js'), 'local only\n');
  git(['commit', '-qam', 'unpushed'], r.root);
  assert.equal(sync.plan(r.root, {}).head, r.head);
  const calls = [];
  sync.hook(r.root, {}, fakeLaunch(calls));
  assert.ok(calls[0].args.includes(r.head) && !calls[0].args.includes(git(['rev-parse', 'HEAD'], r.root)));
});

test('a head that touches no source is recorded as synced without starting anything', () => {
  const r = repo({ change: 'README.md' });
  const calls = [];
  assert.match(sync.hook(r.root, {}, fakeLaunch(calls)), /no artifact is due/);
  assert.equal(calls.length, 0);
  assert.equal(readState(r.root).synced, r.head);
});

test('an unpushed branch, a running sync, or a stale lock start nothing; a stale lock is reported, never taken over', () => {
  const r = repo();
  git(['checkout', '-qb', 'FAC-2-local'], r.root);
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /not on origin yet/);
  git(['checkout', '-q', BRANCH], r.root);
  const lock = stateFile(r.root, 'lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /already running/);
  fs.writeFileSync(lock, '999999999');
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /stale lock .* remove .*\.lock to resume/);
  assert.equal(fs.readFileSync(lock, 'utf8'), '999999999');
  fs.rmSync(lock);
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /started/);
  assert.match(fs.readFileSync(lock, 'utf8'), /^starting:[0-9a-f]{16}$/);
});

const SYNC_CLI = require.resolve('../skills/documentation/scripts/artifact-sync');

// The real guard must see a GitHub origin, while every upload/receive uses the fixture's bare repository.
const MANUAL_CLI = '.agents/skills/documentation/scripts/artifact-sync.js';
function guardedHandoff(r, manual = false, duringRead = '') {
  const bin = path.join(r.top, 'bin');
  fs.mkdirSync(bin);
  const put = (name, script) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/usr/bin/env node\n${script}`, { mode: 0o755 });
    return file;
  };
  const transports = path.join(r.top, 'transports');
  const prs = path.join(r.top, 'pr-requests');
  const ssh = put('fixture-ssh', `
const fs = require('node:fs');
const cp = require('node:child_process');
const args = /^(git-upload-pack|git-receive-pack) '(Owner|Other)\\/Repo\\.git'$/.exec(process.argv.at(-1));
if (!args) process.exit(1);
fs.appendFileSync(${JSON.stringify(transports)}, args[1] + ' ' + args[2] + '\\n');
if (args[1] === 'git-upload-pack') { ${duringRead} }
const repo = args[2] === 'Owner' ? ${JSON.stringify(r.origin)} : ${JSON.stringify(path.join(r.top, 'other.git'))};
process.exitCode = cp.spawnSync(args[1], [repo], { stdio: 'inherit' }).status;
`);
  git(['remote', 'set-url', 'origin', 'git@github.com:Owner/Repo.git'], r.root);
  const calls = path.join(r.top, 'agent-calls');
  put('claude', `
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.equal(process.env.BRAINFAB_ARTIFACT_SYNC, '1');
const head = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
fs.appendFileSync(${JSON.stringify(calls)}, head);
fs.writeFileSync('docs/map.md', 'updated by fake agent\\n');
`);
  put('gh', `
const args = process.argv.slice(2);
if (process.env.BRAINFAB_ARTIFACT_SYNC) require('node:fs').appendFileSync(${JSON.stringify(prs)}, args[1] + ' ' + args[args.indexOf('--repo') + 1] + '\\n');
console.log(args[1] === 'list' ? '[]' : 'https://github.com/Owner/Repo/pull/1');
`);
  const guard = path.join(r.root, '.brainfab/guard');
  fs.cpSync(path.resolve(__dirname, '../runtime/guard'), guard, { recursive: true });
  const installed = path.join(r.root, MANUAL_CLI);
  const trace = manual ? stateFile(r.root, 'log') : path.join(r.top, 'handoffs');
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  // Test-only observation of the detached invocation: record contention and completion without replacing the CLI.
  if (manual) fs.copyFileSync(SYNC_CLI, installed); // Run the documented installed command, with its own detached child.
  else fs.writeFileSync(installed, `
const fs = require('node:fs');
const log = fs.openSync(${JSON.stringify(trace)}, 'a');
const result = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(SYNC_CLI)}, ...process.argv.slice(2)],
  { stdio: ['ignore', log, log], timeout: 15000 });
fs.writeSync(log, 'handoff exited: ' + result.status + '\\n');
fs.closeSync(log);
process.exitCode = result.status ?? 1;
`);
  const env = { ...process.env, BRAINFAB_ARTIFACT_SYNC: '', GH_PROMPT_DISABLED: '1', GIT_SSH_COMMAND: `"${ssh}"`, GIT_SSH_VARIANT: 'simple',
    PATH: [path.join(guard, 'bin'), bin, process.env.PATH].join(path.delimiter) };
  const exec = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: r.root, env, encoding: 'utf8', timeout: 5000, ...opts });
  const create = () => {
    const result = exec('gh', ['pr', 'create', '--repo', 'github.com/Owner/Repo', '--head', BRANCH, '--base', 'main', '--title', 'Code PR', '--body', 'Body']);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.equal(result.stdout.trim(), 'https://github.com/Owner/Repo/pull/1');
    assert.equal(result.stderr, '');
  };
  const handoff = (...identity) => exec('node', [MANUAL_CLI, 'handoff', ...identity]);
  return { exec, create, handoff, trace, calls, prs, transports };
}

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

async function waitFor(description, condition) {
  const deadline = Date.now() + 10000;
  do {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

for (const method of ['scoped gh', 'manual']) test(`duplicate ${method} handoffs for B survive A’s reservation and process B once after A fails obsolete`, async () => {
  const r = repo();
  const launches = [];
  assert.match(sync.hook(r.root, {}, fakeLaunch(launches)), /started/);
  const lock = stateFile(r.root, 'lock');
  const aReservation = fs.readFileSync(lock, 'utf8');
  const b = pushChange(r.root);
  const manual = method === 'manual';
  const { exec, create, handoff, trace, calls, prs, transports } = guardedHandoff(r, manual);
  for (let i = 0; i < 2; i++) {
    if (!manual) create();
    else {
      const result = handoff('Owner/Repo', 'Owner/Repo', BRANCH, b);
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      assert.ok(result.stdout.includes(`at ${b}`));
    }
  }
  await waitFor('both detached B handoffs to see contention', () => (readIfExists(trace).match(/waiting for the active sync/g) || []).length === 2);
  assert.doesNotMatch(readIfExists(trace), /handoff exited|already synced or attempted|started the artifact sync/, 'both callers already returned, but both helpers still wait');
  assert.equal(fs.readFileSync(lock, 'utf8'), aReservation);
  assert.equal(readState(r.root).attempted, r.head, 'B is not attempted until it owns the lock');
  assert.equal(readIfExists(calls), '');

  const old = exec(process.execPath, launches[0].args);
  assert.equal(old.status, 1, old.error?.message || old.stderr);
  assert.match(old.stderr, new RegExp(`is at ${b.slice(0, 7)} on origin, not ${r.head.slice(0, 7)}`));
  // Nothing triggers B after this release: the detached B helpers already have all the information they need.
  await waitFor('both handoffs to exit and B to finish', () =>
    (readIfExists(trace).match(manual ? /artifact-sync: (?:started the artifact sync|\w+ already synced or attempted)/g : /handoff exited: 0/g) || []).length === 2 &&
    readState(r.root).synced === b && !fs.existsSync(lock));
  assert.deepEqual(readIfExists(calls).trim().split('\n'), [b]);
  assert.deepEqual(readIfExists(transports).match(/git-receive-pack [^\n]+/g), ['git-receive-pack Owner']);
  assert.equal(readIfExists(prs), 'list github.com/Owner/Repo\ncreate github.com/Owner/Repo\n');
  assert.equal(readState(r.root).attempted, b);
  const published = readState(r.root).published;
  assert.equal(git(['rev-parse', `${published}^`], r.root), b);
  assert.equal(git(['rev-parse', `refs/heads/${BRANCH}-artifacts`], r.origin), published);
});

test('manual handoff refuses ambiguous or mismatched PR identity before detaching', () => {
  const r = repo();
  const { handoff, trace, calls } = guardedHandoff(r, true);
  const name = 'Owner/Repo';
  const refused = (msg, ...args) => {
    const result = handoff(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, msg);
    assert.ok(!fs.existsSync(trace));
  };
  refused(/needs/, name, name, BRANCH);
  refused(/needs/, name, name, BRANCH, r.head.slice(0, 7));
  refused(/fork PR/, name, 'Fork/Repo', BRANCH, r.head);
  refused(/origin does not match/, 'Other/Repo', 'Other/Repo', BRANCH, r.head);
  refused(/checkout moved/, name, name, 'other', r.head);
  refused(/checkout moved/, name, name, BRANCH, r.base);
  git(['commit', '--allow-empty', '-qm', 'unpushed'], r.root);
  refused(/checkout moved/, name, name, BRANCH, r.head);
  git(['reset', '--soft', r.head], r.root);
  git(['remote', 'set-url', '--push', 'origin', 'https://not-github.com/Owner/Repo'], r.root);
  refused(/origin does not match/, name, name, BRANCH, r.head);
  assert.equal(readIfExists(calls), '');
});

test('only scoped helpers wait, and they exit on a newer head, a different checkout or repository, or a stale reservation', async () => {
  for (const why of ['tip', 'branch', 'stale', 'repo']) {
    const r = repo();
    sync.hook(r.root, {}, fakeLaunch([]));
    const lock = stateFile(r.root, 'lock');
    const reservation = fs.readFileSync(lock, 'utf8');
    const b = pushChange(r.root);
    const manual = why === 'repo';
    const { exec, create, handoff, trace, calls } = guardedHandoff(r, manual);
    const stop = exec(process.execPath, [SYNC_CLI, 'hook', '--cwd', r.root, '--json']);
    assert.equal(stop.status, 0, stop.error?.message);
    assert.equal(stop.stdout, '{}\n');
    assert.match(stop.stderr, /already running/);
    if (manual) assert.equal(handoff('Owner/Repo', 'Owner/Repo', BRANCH, b).status, 0);
    else create();
    await waitFor('the scoped helper to wait', () => readIfExists(trace).includes('waiting for the active sync'));
    if (why === 'tip') git(['update-ref', `refs/remotes/origin/${BRANCH}`, r.head], r.root);
    if (why === 'branch') git(['checkout', '-q', 'main'], r.root);
    if (why === 'stale') fs.utimesSync(lock, new Date(0), new Date(0));
    if (why === 'repo') git(['remote', 'set-url', '--push', 'origin', 'git@github.com:Other/Repo.git'], r.root);
    await waitFor(`the scoped helper to exit (${why})`, () => readIfExists(trace).includes(manual ? 'origin does not match' : 'handoff exited: 0'));
    if (!manual) assert.match(readIfExists(trace), why === 'stale' ? /stale lock.*remove .*\.lock/ : /checkout moved/);
    assert.equal(fs.readFileSync(lock, 'utf8'), reservation, 'the waiter never takes over the old reservation');
    assert.equal(readIfExists(calls), '');
  }
});

test('real create shim abandons the waiting head if only the push destination changes before release', async () => {
  const r = repo();
  sync.hook(r.root, {}, fakeLaunch([])); // A is reserved and marked attempted.
  const b = pushChange(r.root);
  const { create, trace, calls, prs, transports } = guardedHandoff(r);
  create();
  await waitFor('detached B helper to wait', () => readIfExists(trace).includes('waiting for the active sync'));
  git(['remote', 'set-url', '--push', 'origin', 'git@github.com:Other/Repo.git'], r.root);
  fs.unlinkSync(stateFile(r.root, 'lock'));
  await waitFor('detached B helper to finish', () => readIfExists(trace).includes('handoff exited: 0'));
  assert.match(readIfExists(trace), /origin does not match/);
  assert.doesNotMatch(readIfExists(trace), /started the artifact sync/);
  assert.equal(readState(r.root).attempted, r.head, `the waiting ${b} must not be marked attempted`);
  for (const file of [calls, prs, transports]) assert.equal(readIfExists(file), '');
});

test('a detached worker does not adopt the repository it finds when it starts', () => {
  const r = repo();
  const { exec, calls, transports, prs } = guardedHandoff(r);
  const incomplete = exec(process.execPath, [SYNC_CLI, 'hook', '--cwd', r.root, '--expect-branch', BRANCH, '--expect-head', r.head]);
  assert.match(incomplete.stderr, /needs its repository, branch and head/);
  assert.ok(!fs.existsSync(stateFile(r.root, 'json')));
  const launches = [];
  assert.match(sync.hook(r.root, {}, fakeLaunch(launches), { repo: 'Owner/Repo', branch: BRANCH, head: r.head }), /started/);
  git(['remote', 'set-url', 'origin', 'git@github.com:Other/Repo.git'], r.root);
  const worker = exec(process.execPath, launches[0].args);
  assert.equal(worker.status, 1);
  assert.match(worker.stderr, /origin does not match/);
  assert.ok(!fs.existsSync(stateFile(r.root, 'lock')));
  for (const file of [calls, prs, transports]) assert.equal(readIfExists(file), '');
});

for (const manual of [false, true]) test(`${manual ? 'manual' : 'automatic'} worker keeps all publication I/O pinned across a late remote change`, async () => {
  const r = repo();
  const replacement = path.join(r.top, 'other.git');
  git(['clone', '--bare', '-q', r.origin, replacement], r.top); // Same branch and SHA, writable.
  const moved = path.join(r.top, 'moved');
  const { create, handoff, prs, transports } = guardedHandoff(r, manual, `
// While serving the worker's live-tip read after editing, replace origin and redirect bare URLs.
// Rechecking origin before push alone, or passing a URL through Git's rewriting twice, is unsafe.
if (fs.existsSync(${JSON.stringify(path.join(r.top, 'agent-calls'))}) && !fs.existsSync(${JSON.stringify(moved)})) {
  const set = (key, value) => cp.execFileSync('git', ['config', '--file', ${JSON.stringify(path.join(r.root, '.git/config'))}, key, value]);
  const other = 'git@github.com:Other/Repo.git';
  set('remote.origin.url', other);
  set('url.' + other + '.insteadOf', 'git@github.com:Owner/Repo.git');
  fs.writeFileSync(${JSON.stringify(moved)}, 'moved');
}`);
  if (manual) assert.equal(handoff('Owner/Repo', 'Owner/Repo', BRANCH, r.head).status, 0);
  else create();
  await waitFor('the worker to finish after the destination changed', () => fs.existsSync(moved) && !fs.existsSync(stateFile(r.root, 'lock')));
  assert.doesNotMatch(readIfExists(transports), /Other/);
  assert.equal(git(['for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}-artifacts`], replacement), '');
  assert.equal(readIfExists(prs), 'list github.com/Owner/Repo\ncreate github.com/Owner/Repo\n');
  const commit = git(['rev-parse', `refs/heads/${BRANCH}-artifacts`], r.origin);
  assert.equal(git(['rev-parse', `${commit}^`], r.origin), r.head);
  assert.equal(readState(r.root).published, commit);
});

test('a failed worker launch records the error and releases only its reservation', () => {
  const r = repo();
  assert.throws(() => sync.hook(r.root, {}, () => ({ once() {} })), /could not start the artifact sync process/);
  assert.equal(fs.existsSync(stateFile(r.root, 'lock')), false);
  assert.match(sync.plan(r.root, {}).skip, /already synced or attempted; last error: .*could not start/);
  pushChange(r.root);
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /started/);
});

test('run publishes one validated commit on the pushed tip to <branch>-artifacts and opens a PR into the code branch', () => {
  const r = repo();
  const calls = [];
  assert.match(runIt(r, { calls }), /artifacts [0-9a-f]{7} on FAC-1-feature-artifacts; PR https:\/\/example\.com\/pr\/7/);
  const agent = calls.find(c => c.cmd === 'claude');
  assert.ok(agent.args.includes('claude-sonnet-5-5') && agent.args.includes('medium'));
  assert.equal(agent.scopes[0].path, 'docs/map.md');
  assert.equal(agent.scopes[0].since, null);
  assert.ok(!fs.existsSync(agent.cwd), 'the private worktree is removed after the run');
  const published = remote(r.root, `${BRANCH}-artifacts`);
  git(['fetch', '-q', 'origin'], r.root);
  assert.equal(git(['rev-parse', `${published}^`], r.root), r.head, 'one commit, on the pushed tip');
  assert.deepEqual(git(['diff', '--name-only', r.head, published], r.root).split('\n').sort(), ['docs/map.html', 'docs/map.md']);
  assert.equal(git(['show', `${published}:docs/map.html`], r.root), git(['show', `${published}:docs/map.md`], r.root), 'the then command ran');
  const message = git(['log', '-1', '--format=%B', published], r.root);
  assert.match(message, /^docs\(artifacts\): bring 1 artifact up to date with [0-9a-f]{7} \[FAC-1\]$/m);
  for (const t of ['Model: claude-sonnet-5-5', 'Thinking-effort: medium', 'Harness: claude']) assert.ok(message.includes(t), t);
  const create = calls.find(c => c.cmd === 'gh' && c.args[1] === 'create');
  assert.deepEqual(create.args.slice(4, 8), ['--base', BRANCH, '--head', `${BRANCH}-artifacts`]);
  assert.deepEqual(parseBlastRadius(create.args[create.args.indexOf('--body') + 1]), { level: 'low', error: null });
  const list = calls.find(c => c.cmd === 'gh' && c.args[1] === 'list');
  assert.ok(list.args.includes('--base') && list.args.includes(BRANCH));
  for (const c of calls.filter(x => x.cmd === 'gh')) assert.deepEqual(c.args.slice(2, 4), ['--repo', 'o/r'], 'every gh call names the repository');
  assert.equal(readState(r.root).published, published);
  assert.equal(readState(r.root).synced, r.head);
  assert.ok(!fs.existsSync(stateFile(r.root, 'lock')), 'the lock is released');
  assert.equal(fs.readFileSync(path.join(r.root, 'docs/map.md'), 'utf8'), 'v1\n', 'the code checkout is never touched');
  assert.equal(git(['status', '--porcelain'], r.root), '');
});

test('run refuses an agent that edits outside its artifacts, commits, or checks out a branch; nothing is pushed', () => {
  for (const [bad, re] of [
    [cwd => { edit(cwd); fs.writeFileSync(path.join(cwd, 'src/a.js'), 'hacked\n'); }, /not its artifacts, nothing published: src\/a\.js/],
    [cwd => { edit(cwd); git(['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qam', 'sneak'], cwd); }, /moved HEAD or checked out a branch/],
    [cwd => git(['checkout', '-qb', 'elsewhere'], cwd), /moved HEAD or checked out a branch/],
  ]) {
    const r = repo();
    assert.throws(() => runIt(r, { edit: bad }), re);
    assert.equal(remote(r.root, `${BRANCH}-artifacts`), '', 'nothing pushed');
    assert.match(readState(r.root).error, re);
  }
});

test('a commit-time change outside the artifacts is caught on the commit itself', () => {
  const r = repo();
  // A pre-commit hook that slips a code file into the commit.
  fs.writeFileSync(path.join(r.root, '.git/hooks/pre-commit'), '#!/bin/sh\necho sneaky > src/hook.js && git add src/hook.js\n', { mode: 0o755 });
  const calls = [];
  const rejection = /the artifact commit changes more than its artifacts; not pushed: src\/hook\.js/;
  assert.throws(() => runIt(r, { calls }), rejection);
  assert.deepEqual(calls.map(c => c.cmd), ['claude'], 'the rejected commit never reaches PR creation');
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), '');
  assert.match(readState(r.root).error, rejection);
});

test('run refuses when the code branch moved on origin, or the artifact branch holds commits it did not publish', () => {
  const r = repo();
  pushChange(r.root);
  assert.throws(() => runIt(r), /is at [0-9a-f]{7} on origin, not [0-9a-f]{7}/);
  const r2 = repo();
  git(['push', '-q', 'origin', `${r2.base}:refs/heads/${BRANCH}-artifacts`], r2.root);
  assert.throws(() => runIt(r2), /which this sync did not publish; not overwritten/);
  assert.equal(remote(r2.root, `${BRANCH}-artifacts`), r2.base, 'left as it was');
});

test("a later head replaces the sync's own earlier publication; a no-edit run publishes nothing", () => {
  const r = repo();
  runIt(r);
  const first = remote(r.root, `${BRANCH}-artifacts`);
  const head2 = pushChange(r.root);
  runIt(r, { base: r.head, head: head2 });
  const second = remote(r.root, `${BRANCH}-artifacts`);
  assert.notEqual(second, first);
  git(['fetch', '-q', 'origin'], r.root);
  assert.equal(git(['rev-parse', `${second}^`], r.root), head2);
  const head3 = pushChange(r.root);
  assert.match(runIt(r, { base: head2, head: head3, edit: () => {} }), /already current/);
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), second);
});

test('failures are recorded and fail closed: a failed push or gh lookup marks nothing synced', () => {
  const r = repo();
  assert.throws(() => runIt(r, { deps: { push: () => { throw new Error('network down'); } } }), /network down/);
  assert.notEqual(readState(r.root).synced, r.head);
  assert.throws(() => runIt(r, { gh: { list: { status: 1, stderr: 'HTTP 502' } } }), /gh pr list failed: HTTP 502/);
  assert.notEqual(readState(r.root).synced, r.head);
  // The hook shows the last error instead of silently retrying the same head.
  fs.writeFileSync(stateFile(r.root, 'json'), JSON.stringify({ ...readState(r.root), attempted: r.head }));
  assert.match(sync.plan(r.root, {}).skip, /last error: .*gh pr list failed/);
});

test('run takes only its own reservation, or a free lock when started by hand, and releases only its own', () => {
  const r = repo();
  const lock = stateFile(r.root, 'lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '1');
  assert.throws(() => runIt(r), /another sync holds/);
  assert.equal(fs.readFileSync(lock, 'utf8'), '1');
  fs.writeFileSync(lock, 'starting:aaaa');
  const run = token => sync.run({ root: r.root, branch: BRANCH, base: r.base, head: r.head, token }, { spawnSync: fakeExec([], edit), repo: 'o/r' });
  assert.throws(() => run('bbbb'), /not this sync's reservation/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'starting:aaaa');
  run('aaaa');
  assert.ok(!fs.existsSync(lock));
});

test('a hook that finds nothing due writes state only under the lock, and releases it', () => {
  const r = repo({ change: 'README.md' });
  const lock = stateFile(r.root, 'lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.pid));
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /already running/);
  assert.ok(!fs.existsSync(stateFile(r.root, 'json')), 'nothing written while another sync holds the lock');
  fs.rmSync(lock);
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /no artifact is due/);
  assert.ok(!fs.existsSync(lock));
});

test('an unmerged publication is not dropped: the next sync redoes it with the new work', () => {
  const r = repo();
  runIt(r);
  // A later push changes a different artifact's source while the first artifact PR is still open.
  const head2 = pushChange(r.root, 'web/app.js');
  const p = sync.plan(r.root, {});
  assert.equal(p.base, r.base, 'the baseline does not move past an unmerged publication');
  assert.deepEqual(p.due.map(d => d.path).sort(), ['docs/map.md', 'docs/page.html']);
  const calls = [];
  runIt(r, { base: p.base, head: head2, calls, edit: cwd => { edit(cwd); fs.writeFileSync(path.join(cwd, 'docs/page.html'), '<p>v2</p>\n'); } });
  const second = remote(r.root, `${BRANCH}-artifacts`);
  git(['fetch', '-q', 'origin'], r.root);
  assert.deepEqual(git(['diff', '--name-only', head2, second], r.root).split('\n').sort(), ['docs/map.html', 'docs/map.md', 'docs/page.html']);
  // Once the artifact PR is merged into the code branch, the baseline moves to the head it was made for.
  git(['merge', '-q', '--no-edit', second], r.root);
  git(['push', '-q', 'origin', BRANCH], r.root);
  git(['fetch', '-q', 'origin'], r.root);
  const after = sync.plan(r.root, {});
  assert.equal(after.base, head2);
  assert.deepEqual(after.due, []);
});

test('run computes its own baseline: a too-recent base handed to it cannot drop unmerged work', () => {
  const r = repo();
  runIt(r);
  const head2 = pushChange(r.root, 'web/app.js');
  // Handed the previous head as base, run still includes the unmerged docs/map.md work.
  const calls = [];
  runIt(r, { base: r.head, head: head2, calls, edit: cwd => { edit(cwd); fs.writeFileSync(path.join(cwd, 'docs/page.html'), '<p>v2</p>\n'); } });
  assert.deepEqual(calls.find(c => c.cmd === 'claude').scopes.map(s => s.path).sort(), ['docs/map.md', 'docs/page.html']);
  git(['fetch', '-q', 'origin'], r.root);
  assert.deepEqual(git(['diff', '--name-only', head2, remote(r.root, `${BRANCH}-artifacts`)], r.root).split('\n').sort(), ['docs/map.html', 'docs/map.md', 'docs/page.html']);
});

test('a run that edits nothing does not move the baseline past an unmerged publication', () => {
  const r = repo();
  runIt(r);
  const first = remote(r.root, `${BRANCH}-artifacts`);
  const head2 = pushChange(r.root, 'web/app.js');
  assert.match(runIt(r, { head: head2, edit: () => {} }), /already current/);
  const head3 = pushChange(r.root, 'web/app.js');
  const p = sync.plan(r.root, {});
  assert.equal(p.base, r.base, 'the baseline still precedes the unmerged publication');
  assert.deepEqual(p.due.map(d => d.path).sort(), ['docs/map.md', 'docs/page.html']);
  runIt(r, { head: head3, edit: cwd => { edit(cwd); fs.writeFileSync(path.join(cwd, 'docs/page.html'), '<p>v3</p>\n'); } });
  const third = remote(r.root, `${BRANCH}-artifacts`);
  assert.notEqual(third, first);
  git(['fetch', '-q', 'origin'], r.root);
  assert.ok(git(['diff', '--name-only', head3, third], r.root).split('\n').includes('docs/map.md'), 'the earlier map.md work is carried, not dropped');
});

const context = (cwd, file = 'docs/map.md') => sync.artifactContext(cwd, file);

test('context: pending, failed, unmerged, no-op, and scheduling watermarks are not inspections', () => {
  const r = repo();
  const unknown = () => {
    const result = context(r.root);
    assert.equal(result.status, 'unknown');
    assert.equal(result.inspectedSourceCommit, null);
    assert.deepEqual(result.changedSources, ['src/a.js']);
  };
  unknown();
  sync.hook(r.root, {}, fakeLaunch([]));
  unknown();
  fs.rmSync(stateFile(r.root, 'lock'));
  assert.throws(() => runIt(r, { deps: { push: () => { throw new Error('unavailable'); } } }), /unavailable/);
  unknown();
  runIt(r);
  unknown();
  git(['checkout', '-q', '--detach', readState(r.root).published], r.root);
  unknown(); // Even from the unmerged publication's own tree.
  const noOp = repo();
  assert.match(runIt(noOp, { edit: () => {} }), /already current/);
  assert.equal(context(noOp.root).status, 'unknown');
});

// Inspect the actual prompt passed to each harness. The fake updater makes no judgment about coverage.
function promptedRun(r, harness, head, editFiles = edit) {
  const calls = [];
  runIt(r, { head, calls, edit: editFiles });
  return calls.find(c => c.cmd === harness);
}
const land = r => git(['merge', '-q', '--ff-only', readState(r.root).published], r.root);

for (const harness of ['claude', 'pi', 'agy']) test(`${harness}: a landed inspection, not a later no-op watermark, scopes the next update`, () => {
  const r = repo({ harness });
  const first = promptedRun(r, harness, r.head);
  assert.equal(first.scopes[0].since, null);
  assert.match(first.prompt, /inspect the full mapping/);
  assert.deepEqual(first.scopes[0].present, ['src/a.js', 'src/b.js'], 'first inspection includes unchanged b');
  land(r);
  const a = pushChange(r.root);
  const noop = promptedRun(r, harness, a, () => {});
  assert.deepEqual(noop.scopes[0].present, ['src/a.js']);
  assert.equal(readState(r.root).baseline, a);
  const files = ['docs/map.md', 'docs/map.html'];
  for (const f of files) assert.deepEqual(context(r.root, f).changedSources, ['src/a.js']);

  const b = pushChange(r.root, 'src/b.js');
  assert.deepEqual(sync.plan(r.root).due[0].changed, ['src/b.js'], 'only b triggered scheduling');
  const next = promptedRun(r, harness, b);
  assert.equal(next.scopes[0].since, r.head);
  assert.deepEqual(next.scopes[0].present, ['src/a.js', 'src/b.js'], 'the updater must inspect both a and b');
  if (harness === 'claude') assert.ok(next.prompt.includes(`git diff <since> ${b}`));
  else assert.doesNotMatch(next.prompt, /git diff/);
  for (const f of files) assert.equal(context(r.root, f).status, 'stale', 'open publication is not evidence');
  land(r);
  for (const f of files) {
    const report = context(r.root, f);
    assert.equal(report.status, 'current');
    assert.equal(report.inspectedSourceCommit, b);
  }
});

test('referent-only drift after a landed inspection of a symlink never proves freshness or incremental scope', () => {
  const r = repo();
  const doc = 'docs/api.md', link = 'src/api.js', target = 'shared/api.js';
  const entry = { path: doc, sources: ['src/**'] };
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify({ ...CONFIG, artifacts: [entry] }));
  fs.mkdirSync(path.join(r.root, 'shared'));
  fs.writeFileSync(path.join(r.root, target), 'v1\n');
  fs.symlinkSync(`../${target}`, path.join(r.root, link));
  git(['add', '-A'], r.root);
  git(['commit', '-qm', 'link the mapped source'], r.root);
  const head = git(['rev-parse', 'HEAD'], r.root);
  // Land the kind of receipt the old updater actually issued at this tree, without permitting a new one.
  fs.copyFileSync(path.join(r.root, link), path.join(r.root, doc));
  git(['add', doc], r.root);
  git(['commit', '-qm', sync.commitMessage({ due: [entry], head, branch: BRANCH, tree: git(['write-tree'], r.root),
    touched: [doc], sync: CONFIG['artifact-sync'] })], r.root);
  const drift = pushChange(r.root, target);
  assert.notEqual(fs.readFileSync(path.join(r.root, link), 'utf8'), fs.readFileSync(path.join(r.root, doc), 'utf8'));
  const report = context(r.root, doc);
  assert.equal(report.status, 'unknown');
  assert.match(report.reason, /unsupported source symlink.*src\/api\.js/);
  const calls = [];
  assert.match(runIt(r, { head: drift, calls }), /no eligible artifacts; skipped docs\/api\.md: unsupported source symlink src\/api\.js/);
  assert.match(sync.plan(r.root, {}).skip, /skipped docs\/api\.md: unsupported source symlink src\/api\.js/);
  assert.deepEqual(calls, []);
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), '');

  fs.unlinkSync(path.join(r.root, link));
  const fixed = pushChange(r.root, 'src/a.js');
  const full = promptedRun(r, 'claude', fixed, cwd => fs.writeFileSync(path.join(cwd, doc), 'no linked API\n'));
  assert.equal(full.scopes[0].since, null, 'do not inherit the old link-based inspection after removing the link');
  assert.deepEqual(full.scopes[0].present, ['src/a.js', 'src/b.js']);
  land(r);
  assert.equal(context(r.root, doc).status, 'current');
});

test('a directory link above a mapped path is unsupported locally, staged, and in a symlinks-disabled checkout', () => {
  const r = repo();
  runIt(r);
  land(r);
  const link = 'src/vendor'; // not a direct match for src/**/*.js
  const file = path.join(r.root, link);
  fs.symlinkSync(r.top, path.join(r.root, 'unrelated'));
  assert.equal(context(r.root).status, 'current', 'ignore links outside this mapping');
  const src = path.join(r.root, 'src'), saved = path.join(r.top, 'original-src');
  fs.renameSync(src, saved);
  fs.symlinkSync(saved, src);
  assert.match(context(r.root).reason, /source symlink.*: src$/);
  fs.unlinkSync(src);
  fs.renameSync(saved, src);
  fs.symlinkSync(r.top, file); // outside the checkout; never enumerate or read through it
  const exclude = path.join(r.root, '.git/info/exclude');
  const original = fs.readFileSync(exclude);
  fs.appendFileSync(exclude, '\n/src/vendor\n');
  assert.equal(context(r.root).status, 'current', 'a wholly ignored link does not expand Git-visible source coverage');
  fs.writeFileSync(exclude, original);
  const unsupported = () => {
    const report = context(r.root);
    assert.equal(report.status, 'unknown');
    assert.match(report.reason, /source symlink.*src\/vendor/);
  };
  unsupported();
  git(['add', link], r.root);
  git(['config', 'core.symlinks', 'false'], r.root);
  fs.unlinkSync(file);
  git(['checkout-index', '-f', '--', link], r.root);
  assert.ok(fs.lstatSync(file).isFile());
  unsupported();
  const head = pushChange(r.root, 'src/a.js');
  unsupported();
  assert.match(runIt(r, { head }), /no eligible artifacts; skipped docs\/map\.md: unsupported source symlink src\/vendor/);
});

test('mixed publications and no-ops keep an opaque mapping pending until a full eligible inspection lands', () => {
  const r = repo();
  const cfg = structuredClone(CONFIG);
  // If the skipped renderer is ever invoked, even without editing its artifact, the run will fail.
  cfg.artifacts[0].then = 'test ! -L src/vendor && cp docs/map.md docs/map.html';
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify(cfg));
  const clean = pushChange(r.root);
  runIt(r, { head: clean });
  land(r);
  const link = 'src/vendor', doc = 'docs/map.md', healthy = 'docs/flow-map.json';
  fs.symlinkSync('../lib', path.join(r.root, link));
  git(['add', link], r.root);
  pushChange(r.root);
  const mixed = pushChange(r.root, 'lib/x.js');
  assert.throws(() => runIt(r, { head: mixed }), /not its artifacts.*docs\/map.md/, 'even a mapped but skipped path is outside the allowed set');
  const calls = [];
  assert.match(runIt(r, { head: mixed, calls, edit: cwd => fs.writeFileSync(path.join(cwd, healthy), '{"ok":true}\n') }),
    /; skipped docs\/map.md: unsupported source symlink src\/vendor/);
  assert.deepEqual(calls[0].scopes.map(s => s.path), [healthy]);
  const body = calls.find(c => c.args[1] === 'create').args.at(-1);
  assert.ok(body.includes(healthy) && !body.includes(doc));
  const partial = readState(r.root);
  assert.deepEqual(partial.pending, [{ path: doc, file: link, reason: 'unsupported source symlink' }]);
  assert.equal(partial.publishedFor, null, 'a landed partial commit is not a branch watermark');
  assert.deepEqual(git(['diff', '--name-only', mixed, partial.published], r.root).split('\n'), ['docs/flow-map.html', healthy]);
  assert.ok(!git(['log', '-1', '--format=%B', partial.published], r.root).includes(doc));
  land(r);
  assert.equal(context(r.root, 'docs/flow-map.html').status, 'current');
  assert.equal(context(r.root, doc).status, 'unknown');

  const noop = pushChange(r.root, 'lib/x.js');
  assert.match(runIt(r, { head: noop, edit: () => {} }), /eligible artifacts unchanged; skipped docs\/map.md/);
  assert.equal(readState(r.root).baseline, clean, 'a mixed no-op does not cover skipped work either');
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), partial.published);
  // Remove the obstruction and both original triggers. Only the persisted per-artifact retry schedules this work.
  git(['rm', link], r.root);
  git(['restore', `--source=${clean}`, '--staged', '--worktree', '--', 'src/a.js', 'lib/x.js'], r.root);
  git(['commit', '-qm', 'unblock mapping without a net source change'], r.root);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const plan = sync.plan(r.root, {});
  assert.deepEqual(plan.due.map(d => [d.path, d.changed]), [[doc, []]]);
  const full = promptedRun(r, 'claude', plan.head);
  assert.equal(full.scopes[0].since, null, 'retry in full despite the older clean inspection');
  assert.deepEqual(full.scopes[0].present, ['src/a.js', 'src/b.js']);
  const later = pushChange(r.root, 'web/app.js');
  assert.ok(sync.plan(r.root, {}).due.find(d => d.path === doc)?.retry, 'an unmerged repair cannot retire the retry');
  promptedRun(r, 'claude', later);
  land(r);
  assert.equal(context(r.root, doc).inspectedSourceCommit, later);
  assert.equal(context(r.root, doc).status, 'current');
  git(['push', '-q', 'origin', BRANCH], r.root);
  assert.deepEqual(sync.plan(r.root, {}).due, []);
});

test('an unrelated push after a partial land leaves only the blocked mapping pending, without running any updater', () => {
  const r = repo(), cfg = structuredClone(CONFIG);
  const [blocked, , healthy] = cfg.artifacts;
  for (const a of [blocked, healthy]) a.then = `echo ${a.path} >> "$(git rev-parse --git-common-dir)/renders" && ${a.then}`;
  const renders = () => fs.readFileSync(path.join(r.root, '.git/renders'), 'utf8').trim().split('\n');
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(r.root, 'README.md'), 'unrelated\n');
  const link = 'src/vendor';
  fs.symlinkSync('../lib', path.join(r.root, link));
  git(['add', '-A'], r.root);
  const mixed = pushChange(r.root, 'lib/x.js');
  runIt(r, { head: mixed, edit: cwd => fs.writeFileSync(path.join(cwd, healthy.path), '{"ok":true}\n') });
  const partial = readState(r.root);
  land(r);

  const head = pushChange(r.root, 'README.md'), calls = [];
  assert.deepEqual(sync.plan(r.root).due.map(d => d.path), [blocked.path, healthy.path]);
  assert.match(runIt(r, { head, calls }), /no eligible artifacts; skipped docs\/map.md: unsupported source symlink src\/vendor/);
  assert.deepEqual(calls, [], 'neither model nor gh was called');
  assert.deepEqual(renders(), [healthy.path], 'no renders since the partial publication');
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), partial.published);
  assert.equal(context(r.root, healthy.path).status, 'current');
  const state = readState(r.root);
  assert.deepEqual(state.pending, [{ path: blocked.path, file: link, reason: 'unsupported source symlink' }]);
  assert.equal(state.attempted, head);
  assert.notEqual(state.synced, head);
  assert.equal(state.baseline, partial.baseline);

  git(['rm', link], r.root); // not a matching .js path
  git(['commit', '-qm', 'remove obstruction only'], r.root);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const repaired = git(['rev-parse', 'HEAD'], r.root);
  runIt(r, { head: repaired, calls });
  assert.deepEqual(calls[0].scopes.map(s => [s.path, s.since, s.present]), [[blocked.path, null, ['src/a.js', 'src/b.js']]]);
  assert.deepEqual(renders(), [healthy.path, blocked.path]);
  const body = calls.find(c => c.args[1] === 'create').args.at(-1);
  assert.ok(body.includes(blocked.path) && !body.includes(healthy.path));
});

test('a scope manifest cannot overwrite an existing checkout path or be replaced by the updater', t => {
  const r = repo();
  const id = require('node:crypto').randomUUID();
  const manifest = `w12-inspection-${id}.json`;
  const original = path.join(r.top, 'outside');
  fs.writeFileSync(original, 'unchanged');
  fs.symlinkSync(original, path.join(r.root, manifest));
  git(['add', manifest], r.root);
  const head = pushChange(r.root);
  const fixedName = t.mock.method(require('node:crypto'), 'randomUUID', () => id);
  const calls = [];
  assert.throws(() => runIt(r, { head, calls }), /EEXIST/);
  assert.deepEqual(calls, []);
  fixedName.mock.restore();
  assert.throws(() => runIt(r, { head, edit(cwd) {
    edit(cwd);
    const transient = fs.readdirSync(cwd).find(n => n !== manifest && n.startsWith('w12-inspection-'));
    fs.unlinkSync(path.join(cwd, transient));
    fs.symlinkSync(original, path.join(cwd, transient));
  } }), /changed its inspection manifest/);
  assert.equal(fs.readFileSync(original, 'utf8'), 'unchanged');
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), '');
});

for (const harness of ['claude', 'pi', 'agy']) test(`${harness}: a real process receives every path in oversized complete and incremental scopes`, () => {
  const r = repo({ harness });
  const docs = Array.from({ length: 4 }, (_, i) => `docs/mapped-${i}.md`);
  const config = JSON.parse(fs.readFileSync(path.join(r.root, 'models.json')));
  config.artifacts = docs.map(file => ({ path: file, sources: ['src/**'] }));
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify(config));
  const names = Array.from({ length: 1400 }, (_, i) => `${String(i).padStart(4, '0')}-${'x'.repeat(194)}.js`);
  names.push('last with a tab\tand a newline\n.js');
  fs.mkdirSync(path.join(r.root, 'src/old'));
  for (const name of names) fs.writeFileSync(path.join(r.root, 'src/old', name), 'source');
  const expected = path.join(r.top, 'expected.json');
  const bin = path.join(r.top, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, harness), `#!/usr/bin/env node
const assert = require('node:assert/strict'), fs = require('node:fs');
const args = process.argv.slice(2);
assert.ok(Buffer.byteLength(args.join(' ')) < 8192);
const prompt = ${harness === 'pi' ? 'args.at(-1)' : 'args[1]'};
const [, manifest] = /inspection manifest (\\S+\\.json) /.exec(prompt);
const text = fs.readFileSync(manifest, 'utf8');
assert.ok(Buffer.byteLength(text) > 1048576);
assert.deepEqual(JSON.parse(text), JSON.parse(fs.readFileSync(${JSON.stringify(expected)})));
for (const s of JSON.parse(text)) fs.writeFileSync(s.path, 'scope checked: ' + s.since);
`, { mode: 0o755 });
  const runLarge = (head, since, present, removed) => {
    fs.writeFileSync(expected, JSON.stringify(docs.map(file => ({ path: file, globs: ['src/**'], since, present, removed }))));
    runIt(r, { head, deps: { spawnSync(cmd, args, opts) {
      if (cmd === 'gh') {
        assert.ok(Buffer.byteLength(args.join(' ')) < 65536, 'the PR body does not overflow argv either');
        return fakeExec([], edit)(cmd, args, opts);
      }
      assert.equal(cmd, harness);
      return spawnSync(cmd, args, { ...opts, env: { ...opts.env, PATH: bin + path.delimiter + opts.env.PATH } });
    } } });
    land(r);
    assert.deepEqual(git(['diff', '--name-only', head, 'HEAD'], r.root).split('\n'), docs);
  };
  git(['add', '-A'], r.root);
  const a = pushChange(r.root);
  const old = names.map(n => `src/old/${n}`);
  runLarge(a, null, ['src/a.js', 'src/b.js', ...old], []);
  git(['mv', 'src/old', 'src/new'], r.root);
  runLarge(pushChange(r.root), a, ['src/a.js', ...names.map(n => `src/new/${n}`)], old);
});

test('mapping byte budget includes its sources and outputs, allows 128 MiB exactly and rejects one byte more', () => {
  const r = repo(), source = path.join(r.root, 'src/a.js');
  const other = ['src/b.js', 'docs/map.md', 'docs/map.html'].reduce((sum, file) => sum + fs.statSync(path.join(r.root, file)).size, 0);
  const pushSource = () => {
    git(['commit', '-qam', 'size boundary'], r.root);
    git(['push', '-q', 'origin', BRANCH], r.root);
    return git(['rev-parse', 'HEAD'], r.root);
  };
  fs.truncateSync(source, 128 * 1024 * 1024 - other);
  runIt(r, { head: pushSource(), edit: cwd => fs.writeFileSync(path.join(cwd, 'docs/map.md'), 'v2\n') });
  land(r);
  assert.equal(context(r.root).status, 'current');
  fs.appendFileSync(source, 'x');
  const calls = [];
  assert.match(runIt(r, { head: pushSource(), calls }), /exceeds 128 MiB/);
  assert.equal(calls.length, 0);
  assert.match(sync.plan(r.root, {}).skip, /exceeds 128 MiB/);
});

test('rendered output growth past the aggregate budget stays pending without blocking a healthy sibling', () => {
  const r = repo();
  const write = (cwd, file, text) => fs.writeFileSync(path.join(cwd, file), text);
  const cfg = structuredClone(CONFIG);
  cfg.artifacts[0].then = 'if grep -q v3 docs/map.md; then printf "v3!\\n"; else printf "v2\\n"; fi > docs/map.html';
  write(r.root, 'models.json', JSON.stringify(cfg));
  const other = ['src/b.js', 'docs/map.md', 'docs/map.html'].reduce((sum, file) => sum + fs.statSync(path.join(r.root, file)).size, 0);
  fs.truncateSync(path.join(r.root, 'src/a.js'), 128 * 1024 * 1024 - other);
  const push = () => {
    git(['commit', '-qam', 'update fixture inputs'], r.root);
    git(['push', '-q', 'origin', BRANCH], r.root);
    return git(['rev-parse', 'HEAD'], r.root);
  };
  const exact = push();
  runIt(r, { head: exact, edit: cwd => write(cwd, 'docs/map.md', 'v2\n') });
  land(r);
  assert.equal(context(r.root, 'docs/map.html').status, 'current');
  write(r.root, 'src/b.js', 'UNCHANGED\n'); // same length, different bytes
  write(r.root, 'web/app.js', 'update sibling\n');
  const head = push();
  const result = runIt(r, { head, edit: cwd => {
    write(cwd, 'docs/map.md', 'v3\n'); // only the renderer adds the extra byte
    write(cwd, 'docs/page.html', '<p>updated sibling</p>\n');
  } });
  assert.match(result, /skipped docs\/map\.md: materialized byte check exceeds 128 MiB/);
  const state = readState(r.root);
  assert.deepEqual(state.pending.map(d => d.path), ['docs/map.md']);
  assert.equal(git(['diff', '--name-only', head, state.published], r.root), 'docs/page.html');
  land(r);
  assert.equal(context(r.root, 'docs/page.html').status, 'current');
  assert.equal(context(r.root, 'docs/map.html').inspectedSourceCommit, exact);
  assert.equal(context(r.root, 'docs/map.html').status, 'stale');
});

test('shared sparse settings refuse the whole run rather than modifying the caller config', () => {
  const r = repo();
  git(['config', '--local', 'core.sparseCheckout', 'true'], r.root);
  fs.writeFileSync(path.join(r.root, '.git/info/sparse-checkout'), '/docs/\n');
  git(['read-tree', '-mu', 'HEAD'], r.root);
  const config = path.join(r.root, '.git/config'), before = fs.readFileSync(config);
  const calls = [];
  assert.throws(() => runIt(r, { calls }), /cannot materialize sparse sources without worktree-local config/);
  assert.equal(calls.length, 0);
  assert.match(readState(r.root).error, /worktree-local config/);
  assert.deepEqual(fs.readFileSync(config), before);
  assert.equal(fs.existsSync(path.join(r.root, 'src/a.js')), false);
});

test('sparse caller stays sparse while the updater can read the excluded source before certification', () => {
  const r = repo();
  const source = 'src/a.js';
  const expected = fs.readFileSync(path.join(r.root, source), 'utf8');
  git(['sparse-checkout', 'set', 'docs'], r.root);
  assert.equal(fs.existsSync(path.join(r.root, source)), false);
  runIt(r, { edit(cwd) {
    assert.equal(fs.readFileSync(path.join(cwd, source), 'utf8'), expected);
    assert.equal(git(['ls-files', '-v', '--', source], cwd), `H ${source}`);
    edit(cwd);
  } });
  assert.equal(git(['sparse-checkout', 'list'], r.root), 'docs');
  assert.equal(fs.existsSync(path.join(r.root, source)), false);
  land(r);
  git(['sparse-checkout', 'disable'], r.root);
  const report = context(r.root, 'docs/map.html');
  assert.equal(report.status, 'current');
  assert.equal(report.inspectedSourceCommit, r.head);
});

test('clean pointer and hydrated checkouts cannot share coverage or silently renew an unchanged source', () => {
  const r = repo();
  const file = 'src/b.js', healthy = 'docs/page.html';
  fs.writeFileSync(path.join(r.root, '.gitattributes'), `${file} filter=api\n`);
  git(['add', '.gitattributes'], r.root);
  const head = pushChange(r.root, 'web/app.js');
  runIt(r, { head, edit(cwd) {
    assert.equal(fs.readFileSync(path.join(cwd, file), 'utf8'), 'unchanged\n');
    edit(cwd);
    fs.writeFileSync(path.join(cwd, healthy), 'ordinary page\n');
  } });
  land(r);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const hydrate = cwd => {
    git(['config', 'filter.api.smudge', "sed 's/^unchanged$/implementation/'"], cwd);
    git(['config', 'filter.api.clean', "sed 's/^implementation$/unchanged/'"], cwd);
  };
  const reader = path.join(r.top, 'reader');
  git(['clone', '-q', '--no-checkout', r.origin, reader], r.top);
  hydrate(reader);
  git(['checkout', '-q', BRANCH], reader);
  for (const cwd of [r.root, reader]) {
    assert.equal(git(['status', '--porcelain'], cwd), '');
    assert.equal(git(['show', `HEAD:${file}`], cwd), 'unchanged');
    assert.equal(context(cwd, healthy).status, 'current');
  }
  assert.equal(context(r.root).status, 'current');
  assert.equal(fs.readFileSync(path.join(reader, file), 'utf8'), 'implementation\n');
  assert.equal(context(reader).status, 'unknown');
  assert.match(context(reader).reason, /materialized bytes.*src\/b.js/);
  fs.writeFileSync(path.join(reader, 'src/a.js'), 'local change\n');
  assert.equal(context(reader).status, 'unknown', 'a diff for a.js alone is not sufficient guidance either');

  // The new private worktree will also be hydrated. Only a.js, not b.js, changed in this mapping.
  hydrate(r.root);
  pushChange(r.root, 'src/a.js');
  const next = pushChange(r.root, 'web/app.js'), calls = [];
  assert.deepEqual(sync.plan(r.root).due.find(d => d.path === 'docs/map.md').changed, ['src/a.js']);
  assert.match(runIt(r, { head: next, calls, edit(cwd) {
    assert.equal(fs.readFileSync(path.join(cwd, file), 'utf8'), 'implementation\n');
    fs.writeFileSync(path.join(cwd, healthy), 'ordinary page updated\n');
  } }), /skipped docs\/map.md: .*src\/b.js/);
  assert.deepEqual(calls[0].scopes.map(s => s.path), [healthy]);
  land(r);
  assert.equal(context(r.root).inspectedSourceCommit, head, 'no renewed receipt');
  assert.equal(context(r.root, healthy).inspectedSourceCommit, next);
});

test('artifact and rendered bytes must match at inspection, staging and read time', () => {
  const r = repo(), doc = 'docs/map.md', output = 'docs/map.html', healthy = 'docs/page.html';
  fs.writeFileSync(path.join(r.root, '.gitattributes'), `${doc} filter=doc\n${output} filter=page\n`);
  git(['add', '.gitattributes'], r.root);
  const head = pushChange(r.root);
  runIt(r, { head });
  land(r);
  let inspected = head;
  for (const [file, driver] of [[doc, 'doc'], [output, 'page']]) {
    git(['config', `filter.${driver}.smudge`, "sed 's/^/hydrated:/'"], r.root);
    git(['config', `filter.${driver}.clean`, "sed 's/^hydrated://'"], r.root);
    fs.unlinkSync(path.join(r.root, file));
    git(['checkout-index', '--', file], r.root);
    assert.match(fs.readFileSync(path.join(r.root, file), 'utf8'), /^hydrated:/);
    assert.equal(git(['hash-object', file], r.root), git(['rev-parse', `HEAD:${file}`], r.root));
    git(['add', '--', file], r.root); // refresh the index stat cache after rematerializing the file
    assert.equal(git(['status', '--porcelain'], r.root), '');
    assert.equal(context(r.root, doc).status, 'unknown');
    assert.match(context(r.root, output).reason, new RegExp(`materialized bytes.*${file}`));
    const changed = pushChange(r.root);
    assert.match(runIt(r, { head: changed }), new RegExp(`skipped ${doc}: .*${file}`));
    git(['config', '--unset', `filter.${driver}.smudge`], r.root);
    fs.unlinkSync(path.join(r.root, file));
    git(['checkout-index', '--', file], r.root);
    inspected = pushChange(r.root);
    runIt(r, { head: inspected });
    land(r);
  }
  // Initially canonical bytes. Only the renderer's new output cleans differently at staging time.
  git(['config', '--unset', 'filter.doc.clean'], r.root);
  pushChange(r.root);
  const next = pushChange(r.root, 'web/app.js');
  assert.match(runIt(r, { head: next, edit(cwd) {
    fs.writeFileSync(path.join(cwd, doc), 'hydrated:new doc\n');
    fs.writeFileSync(path.join(cwd, healthy), 'verified\n');
  } }), /skipped docs\/map.md: .*docs\/map.html/);
  land(r);
  assert.equal(context(r.root, healthy).status, 'current');
  assert.equal(context(r.root, doc).inspectedSourceCommit, inspected);
  assert.deepEqual(git(['diff', '--name-only', next, 'HEAD'], r.root), healthy);
});

test('old receipts cannot establish freshness or narrow a new inspection; remapping also requires full coverage', () => {
  const r = repo();
  runIt(r);
  land(r);
  const message = git(['log', '-1', '--format=%B'], r.root);
  assert.match(message, /W12-Inspection-v4: /);
  git(['commit', '-q', '--amend', '-m', message.replace('W12-Inspection-v4: ', 'W12-Inspection-v3: ')], r.root);
  for (const f of ['docs/map.md', 'docs/map.html']) assert.equal(context(r.root, f).status, 'unknown');
  const next = promptedRun(r, 'claude', pushChange(r.root, 'src/b.js'));
  assert.equal(next.scopes[0].since, null);
  assert.deepEqual(next.scopes[0].present, ['src/a.js', 'src/b.js']);
  land(r);
  assert.equal(context(r.root, 'docs/map.html').status, 'current');

  const config = structuredClone(CONFIG);
  config.artifacts[0].sources.push('web/**');
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify(config));
  const remapped = pushChange(r.root, 'src/b.js');
  assert.equal(context(r.root).status, 'unknown');
  const full = promptedRun(r, 'claude', remapped);
  assert.equal(full.scopes[0].since, null);
  assert.deepEqual(full.scopes[0].present, ['src/a.js', 'src/b.js', 'web/app.js'], 'includes newly mapped but unchanged source');
  land(r);
  assert.equal(context(r.root, 'docs/map.html').status, 'current');
});

function alterReceipt(message, mode) {
  const line = message.split('\n').find(s => s.startsWith('W12-Inspection-v4: '));
  if (!line) return message;
  if (mode === 'sign') return message.trimEnd() + '\nSigned-off-by: Reviewer <t@example.com>\n';
  if (mode === 'remove') return message.replace(line, '');
  if (mode === 'duplicate') return message.replace(line, `${line}\n${line}`);
  if (mode === 'body') return message.trimEnd() + '\n\nThis final paragraph is not a trailer block.\n';
  return message.replace(line, 'W12-Inspection-v4: {}');
}

function receiptHook(r, mode) {
  fs.writeFileSync(path.join(r.root, '.git/hooks/commit-msg'), `#!/usr/bin/env node\nconst fs = require('fs'); const f = process.argv[2]; fs.writeFileSync(f, (${alterReceipt.toString()})(fs.readFileSync(f, 'utf8'), ${JSON.stringify(mode)}));\n`, { mode: 0o755 });
}

test('a sign-off after the receipt preserves landed evidence and incremental inspection', () => {
  const r = repo();
  receiptHook(r, 'sign');
  runIt(r);
  land(r);
  assert.match(git(['log', '-1', '--format=%B'], r.root), /Signed-off-by:.*$/);
  for (const f of ['docs/map.md', 'docs/map.html']) {
    const report = context(r.root, f);
    assert.equal(report.status, 'current');
    assert.equal(report.inspectedSourceCommit, r.head);
  }
  assert.equal(promptedRun(r, 'claude', pushChange(r.root, 'src/b.js')).scopes[0].since, r.head);
});

test('a hook cannot publish a removed, repeated, modified or body-only receipt', () => {
  for (const mode of ['remove', 'duplicate', 'change', 'body']) {
    const r = repo();
    receiptHook(r, mode);
    assert.throws(() => runIt(r), /inspection receipt.*not pushed/, mode);
    assert.equal(remote(r.root, `${BRANCH}-artifacts`), '', mode);
    assert.ok(!readState(r.root).published, mode);
  }
});

test('reader rejects matching prose and ambiguous or malformed historical trailers', () => {
  const r = repo();
  runIt(r);
  land(r);
  const original = git(['log', '-1', '--format=%B'], r.root);
  for (const mode of ['body', 'duplicate', 'change']) {
    git(['commit', '-q', '--amend', '-m', alterReceipt(original, mode)], r.root);
    assert.equal(context(r.root).status, 'unknown', mode);
  }
});

// Recreate a landed receipt with the right parent, tree, and mapping but an invalid publication diff.
function landMalformedReceipt(r) {
  const entry = CONFIG.artifacts[0], extra = 'outside.txt';
  const parent = git(['rev-parse', 'HEAD'], r.root);
  edit(r.root);
  fs.writeFileSync(path.join(r.root, extra), 'not an artifact\n');
  git(['add', entry.path, extra], r.root);
  const tree = git(['write-tree'], r.root);
  git(['commit', '-qm', sync.commitMessage({ due: [entry], head: parent, branch: BRANCH, tree,
    touched: [entry.path, extra], sync: CONFIG['artifact-sync'] })], r.root);
}

test('a malformed landed receipt does not hide older evidence of source and artifact drift or block the next run', () => {
  const r = repo();
  runIt(r);
  land(r);
  pushChange(r.root);
  landMalformedReceipt(r);
  const report = context(r.root);
  assert.equal(report.status, 'stale');
  assert.equal(report.inspectedSourceCommit, r.head);
  assert.deepEqual(report.changedSources, ['src/a.js']);
  assert.deepEqual(report.changedArtifacts, ['docs/map.md']);

  const nextHead = pushChange(r.root, 'src/b.js');
  const next = promptedRun(r, 'claude', nextHead);
  assert.equal(next.scopes[0].since, null, 'the artifact drift requires full coverage');
  assert.deepEqual(next.scopes[0].present, ['src/a.js', 'src/b.js']);
  land(r);
  assert.equal(context(r.root).status, 'current');
  assert.equal(context(r.root).inspectedSourceCommit, nextHead);
});

test('a malformed receipt with no valid predecessor leaves freshness unknown and requires full inspection', () => {
  const r = repo();
  landMalformedReceipt(r);
  const report = context(r.root);
  assert.equal(report.status, 'unknown');
  assert.equal(report.inspectedSourceCommit, null);
  assert.match(report.reason, /no landed W12 inspection/);
  const next = promptedRun(r, 'claude', pushChange(r.root, 'src/b.js'));
  assert.equal(next.scopes[0].since, null);
  assert.deepEqual(next.scopes[0].present, ['src/a.js', 'src/b.js']);
});

test('an unreadable historical publication diff fails closed instead of falling back to an older receipt', t => {
  const r = repo();
  runIt(r);
  land(r);
  const published = readState(r.root).published;
  landMalformedReceipt(r);
  const candidate = git(['rev-parse', 'HEAD'], r.root);
  const head = pushChange(r.root);
  // Fault only the candidate's diff read, so the test exercises publication validation and not log traversal.
  const bin = path.join(r.top, 'bin'), originalPath = process.env.PATH;
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'diff-tree' && args.includes(${JSON.stringify(candidate)})) {
  console.error('fatal: fixture I/O error reading publication diff');
  process.exit(128);
}
const run = require('node:child_process').spawnSync('git', args, {
  env: { ...process.env, PATH: ${JSON.stringify(originalPath)} }, stdio: 'inherit'
});
process.exitCode = run.status ?? 1;
`, { mode: 0o755 });
  process.env.PATH = bin + path.delimiter + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
  const report = context(r.root);
  assert.equal(report.status, 'unknown');
  assert.equal(report.inspectedSourceCommit, null);
  assert.match(report.reason, /cannot establish freshness: .*git diff-tree.*\n.*fixture I\/O error/);
  const calls = [];
  assert.throws(() => runIt(r, { head, calls }), /fixture I\/O error reading publication diff/);
  assert.deepEqual(calls, []);
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), published);
});

test('a pending or failed successor keeps the exact last landed source revision for the reader', () => {
  const r = repo();
  runIt(r);
  git(['merge', '-q', '--ff-only', readState(r.root).published], r.root);
  const file = 'docs/map.html';
  assert.equal(context(r.root, file).status, 'current');
  fs.writeFileSync(path.join(r.root, 'src/a.js'), 'new source revision\n');
  git(['commit', '-qam', 'advance source'], r.root);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const head = git(['rev-parse', 'HEAD'], r.root);
  const stale = () => {
    const result = context(r.root, file);
    assert.equal(result.status, 'stale');
    assert.equal(result.inspectedSourceCommit, r.head);
    assert.deepEqual(result.changedSources, ['src/a.js']);
  };
  assert.match(sync.hook(r.root, {}, fakeLaunch([])), /started/);
  stale();
  fs.rmSync(stateFile(r.root, 'lock'));
  assert.throws(() => runIt(r, { head, deps: { push() { throw Error('fixture push failed'); } } }), /fixture push failed/);
  stale();
});

test('context CLI reads a landed per-artifact inspection in a fresh clone, not a review exemption', () => {
  const { r, published, view } = publishedFlow();
  git(['merge', '--no-ff', '-qm', 'land artifact', published], r.root);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const fresh = path.join(r.top, 'reader');
  git(['clone', '-qb', BRANCH, r.origin, fresh], r.top);
  const cli = require.resolve('../skills/documentation/scripts/artifact-sync');
  const read = file => JSON.parse(execFileSync(process.execPath, [cli, 'context', '--cwd', fresh, '--path', file], { encoding: 'utf8' }));
  for (const file of ['docs/flow-map.json', 'docs/flow-map.html']) {
    assert.deepEqual(read(file), { path: file, artifact: 'docs/flow-map.json', status: 'current', inspectedSourceCommit: r.head,
      sources: ['lib/**'], changedSources: [], changedArtifacts: [] });
  }
  assert.match(sync.prScope(fresh, 1, view()).reasons.join(), /not the commit this clone's sync published/);
  assert.equal(read('docs/page.html').status, 'unknown');
  assert.equal(read('not-mapped').status, 'unknown');
  assert.equal(spawnSync(process.execPath, [cli, 'context'], { cwd: fresh }).status, 2);
  assert.equal(git(['status', '--porcelain'], fresh), '');
});

test('a fresh scheduler settles an already-covered tip without launching the updater', () => {
  const r = repo();
  runIt(r);
  land(r);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const root = path.join(r.top, 'scheduler');
  git(['clone', '-qb', BRANCH, r.origin, root], r.top);
  const { due, head } = sync.plan(root), calls = [];
  assert.deepEqual(due.map(d => d.path), ['docs/map.md']);
  assert.equal(runIt({ root, head }, { calls }), 'artifacts already current');
  assert.deepEqual(calls, []);
  const state = readState(root);
  assert.equal(state.synced, head);
  assert.equal(state.baseline, head);
  assert.deepEqual(state.pending, []);
});

test('release-only clone keeps a merged inspection after topic cleanup', () => {
  const { r, published } = publishedFlow();
  git(['merge', '--no-ff', '-qm', 'land artifact', published], r.root);
  git(['checkout', '-qb', 'release/v1', r.base], r.root);
  git(['merge', '--no-ff', '-qm', 'land topic', BRANCH], r.root);
  git(['push', '-q', 'origin', 'release/v1'], r.root);
  const fresh = path.join(r.top, 'release-reader');
  git(['clone', '--single-branch', '-qb', 'release/v1', r.origin, fresh], r.top);
  const report = context(fresh, 'docs/flow-map.html');
  assert.equal(report.status, 'current');
  assert.equal(report.inspectedSourceCommit, r.head);
});

test('submodule descendants cannot support a receipt in history, at the pushed tip, in the index or worktree', () => {
  const r = repo(), vendor = path.join(r.top, 'vendor'), sub = 'src/vendor', doc = 'docs/map.md';
  runIt(r);
  land(r);
  const lastGood = readState(r.root).published;
  git(['config', 'diff.ignoreSubmodules', 'all'], r.root);
  git(['init', '-q', vendor], r.top);
  fs.writeFileSync(path.join(vendor, 'api.js'), 'real nested source\n');
  git(['add', 'api.js'], vendor);
  git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'api'], vendor);
  git(['clone', '-q', vendor, sub], r.root);
  const unsupported = re => {
    const report = context(r.root);
    assert.equal(report.status, 'unknown');
    assert.match(report.reason, re);
  };
  unsupported(/untracked nested repository.*src\/vendor/);
  git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', vendor, sub], r.root);
  unsupported(/gitlink descendants.*src\/vendor/);
  const head = pushChange(r.root, 'src/a.js'); // matching superproject source makes map.md due
  unsupported(/gitlink descendants.*src\/vendor/);
  const calls = [];
  assert.match(runIt(r, { head, calls }), /no eligible artifacts; skipped docs\/map.md: unsupported gitlink descendants src\/vendor/);
  assert.deepEqual(calls, [], 'no model or gh invocation');
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), lastGood, 'no covering publication');

  // Land a synthetic receipt at this unsupported source, with the right parent, tree and paths.
  edit(r.root);
  fs.copyFileSync(path.join(r.root, doc), path.join(r.root, 'docs/map.html'));
  git(['add', 'docs'], r.root);
  git(['commit', '-qm', sync.commitMessage({ due: [CONFIG.artifacts[0]], head, branch: BRANCH,
    tree: git(['write-tree'], r.root), touched: [doc], sync: CONFIG['artifact-sync'] })], r.root);
  unsupported(/gitlink descendants at inspected revision: src\/vendor/);
  git(['rm', '-qf', sub], r.root);
  const fixed = pushChange(r.root);
  unsupported(/gitlink descendants at inspected revision: src\/vendor/);
  // A fresh scheduler knows nothing about the local skip. Historical evidence alone must force full scope.
  const fresh = path.join(r.top, 'fresh');
  git(['clone', '-qb', BRANCH, r.origin, fresh], r.top);
  const [scope] = promptedRun({ ...r, root: fresh }, 'claude', fixed, () => {}).scopes;
  assert.equal(scope.since, null);
  assert.deepEqual(scope.present, ['src/a.js', 'src/b.js']);
  runIt(r, { head: fixed });
  land(r);
  assert.equal(context(r.root).status, 'current');
  assert.equal(context(r.root).inspectedSourceCommit, fixed);
});

test('submodule-ignore preferences cannot hide working, staged, or committed gitlink drift', () => {
  const r = repo();
  const sdk = path.join(r.top, 'sdk');
  git(['init', '-q', sdk], r.top);
  const commitSDK = title => git(['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', title, '--allow-empty'], sdk);
  commitSDK('first');
  const sub = 'src/sdk.js'; // matches the fixture artifact source glob
  git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sdk, sub], r.root);
  git(['commit', '-qam', 'add mapped gitlink'], r.root);
  git(['push', '-q', 'origin', BRANCH], r.root);
  const [scope] = promptedRun(r, 'claude', git(['rev-parse', 'HEAD'], r.root)).scopes;
  assert.deepEqual(scope.gitlinks, [{ file: sub, oid: git(['rev-parse', 'HEAD'], sdk) }]);
  git(['merge', '--ff-only', readState(r.root).published], r.root);
  git(['config', 'diff.ignoreSubmodules', 'all'], r.root);
  assert.equal(context(r.root).status, 'current');
  commitSDK('second');
  git(['pull', '--ff-only'], path.join(r.root, sub));
  const stale = () => { const report = context(r.root); assert.equal(report.status, 'stale'); assert.deepEqual(report.changedSources, [sub]); };
  stale();
  git(['add', '--', sub], r.root);
  stale();
  git(['commit', '-qm', 'advance mapped gitlink'], r.root);
  stale();

  // Matching the pointer with one glob must not satisfy a second glob explicitly asking for its contents.
  const cfg = structuredClone(CONFIG);
  cfg.artifacts[0].sources.push(`${sub}/**`);
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify(cfg));
  const head = pushChange(r.root);
  assert.equal(context(r.root).status, 'unknown');
  assert.match(runIt(r, { head }), /no eligible artifacts; skipped docs\/map.md: unsupported gitlink descendants src\/sdk.js/);
});

test('context reports committed, staged, unstaged, untracked and renamed sources; output drift is not source drift', () => {
  const r = repo();
  runIt(r);
  git(['merge', '-q', '--ff-only', readState(r.root).published], r.root);
  const c = () => context(r.root, 'docs/map.html');
  assert.equal(c().status, 'current');
  fs.writeFileSync(path.join(r.root, 'src/a.js'), 'unstaged only');
  assert.deepEqual(c().changedSources, ['src/a.js']);
  assert.equal(c().status, 'stale');
  git(['update-index', '--assume-unchanged', 'src/a.js'], r.root);
  assert.equal(c().status, 'unknown');
  git(['update-index', '--no-assume-unchanged', 'src/a.js'], r.root);
  git(['restore', 'src/a.js'], r.root);
  fs.writeFileSync(path.join(r.root, 'web/app.js'), 'unrelated');
  assert.equal(c().status, 'current');
  fs.writeFileSync(path.join(r.root, 'docs/map.html'), 'manual output edit');
  assert.deepEqual(c().changedSources, []);
  assert.deepEqual(c().changedArtifacts, ['docs/map.html']);
  assert.equal(c().status, 'stale');
  git(['restore', '.'], r.root);
  git(['mv', 'src/a.js', 'src/committed.js'], r.root);
  git(['commit', '-qm', 'unpushed rename'], r.root);
  fs.writeFileSync(path.join(r.root, 'src/staged.js'), 'staged');
  git(['add', 'src/staged.js'], r.root);
  fs.rmSync(path.join(r.root, 'src/committed.js'));
  fs.writeFileSync(path.join(r.root, 'src/loose file.js'), 'untracked');
  assert.deepEqual(c().changedSources, ['src/a.js', 'src/committed.js', 'src/loose file.js', 'src/staged.js']);
  assert.equal(c().status, 'stale');
  assert.equal(c().inspectedSourceCommit, r.head);
  const changedMap = structuredClone(CONFIG);
  changedMap.artifacts[0].sources = ['web/**'];
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify(changedMap));
  assert.equal(c().status, 'unknown', 'a new source definition has not been inspected');
});

test('context never transfers a publication or a copied trailer to another artifact or source revision', () => {
  const r = repo();
  const head = pushChange(r.root, 'web/app.js');
  runIt(r, { head }); // Both map.md and page.html due, only the map edited.
  const published = readState(r.root).published;
  git(['merge', '-q', '--ff-only', published], r.root);
  assert.equal(context(r.root, 'docs/page.html').status, 'unknown');
  fs.writeFileSync(path.join(r.root, 'src/a.js'), 'new source');
  git(['commit', '-qa', '-C', published], r.root);
  assert.equal(context(r.root).inspectedSourceCommit, head);
  assert.equal(context(r.root).status, 'stale');
  git(['reset', '--hard', head], r.root);
  fs.writeFileSync(path.join(r.root, 'docs/map.md'), 'different artifact on the original parent');
  git(['commit', '-qa', '-C', published], r.root);
  assert.equal(context(r.root).status, 'unknown', 'copied message does not attest a different tree on the same parent');
});

test('a PR head that lags the push is retried before it counts as a mismatch', () => {
  const r = repo();
  let lists = 0;
  const exec = (cmd, args, opts) => {
    if (cmd === 'gh' && args[1] === 'list') {
      lists++;
      const head = lists < 3 ? 'f'.repeat(40) : remote(r.root, `${BRANCH}-artifacts`);
      return { status: 0, stdout: JSON.stringify([{ url: 'u', headRefName: `${BRANCH}-artifacts`, baseRefName: BRANCH, headRefOid: head, isCrossRepository: false }]) };
    }
    return fakeExec([], edit)(cmd, args, opts);
  };
  assert.match(sync.run({ root: r.root, branch: BRANCH, base: r.base, head: r.head }, { spawnSync: exec, repo: 'o/r', sleep: () => {} }), /PR u/);
  assert.equal(lists, 3);
});

test('run refuses when it cannot establish the baseline itself, whatever base it is handed', () => {
  const r = repo();
  git(['update-ref', '-d', 'refs/remotes/origin/main'], r.root);
  git(['branch', '-D', 'main'], r.root);
  assert.throws(() => runIt(r, { base: r.base }), /cannot establish where FAC-1-feature's outstanding artifact work starts/);
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), '', 'nothing published');
});

test('with a publication outstanding and no default-branch ref, a manual run refuses and leaves the publication alone', () => {
  const r = repo();
  runIt(r);
  const first = remote(r.root, `${BRANCH}-artifacts`);
  git(['update-ref', '-d', 'refs/remotes/origin/main'], r.root);
  git(['branch', '-D', 'main'], r.root);
  const head2 = pushChange(r.root, 'web/app.js');
  assert.throws(() => runIt(r, { base: r.head, head: head2, edit: cwd => fs.writeFileSync(path.join(cwd, 'docs/page.html'), '<p>v2</p>\n') }), /cannot establish where/);
  assert.equal(remote(r.root, `${BRANCH}-artifacts`), first);
  assert.notEqual(readState(r.root).synced, head2);
});

test('a mode change is refused, and so is a code branch that moved while the agent worked', () => {
  const r = repo();
  assert.throws(() => runIt(r, { edit: cwd => { edit(cwd); fs.chmodSync(path.join(cwd, 'docs/map.md'), 0o755); } }),
    /changes more than its artifacts; not pushed: docs\/map\.md \(M 100644->100755\)/);
  const r2 = repo();
  assert.throws(() => runIt(r2, { edit: cwd => { edit(cwd); pushChange(r2.root); } }), /on origin, not/);
  assert.equal(remote(r2.root, `${BRANCH}-artifacts`), '');
});

test('an open PR for the artifact branch at another commit is an error, not a match', () => {
  const r = repo();
  const list = { status: 0, stdout: JSON.stringify([{ url: 'u', headRefName: `${BRANCH}-artifacts`, baseRefName: BRANCH, headRefOid: 'f'.repeat(40), isCrossRepository: false }]) };
  assert.throws(() => runIt(r, { gh: { list }, deps: { sleep: () => {} } }), /the open PR for FAC-1-feature-artifacts is at fffffff, not the pushed/);
  assert.notEqual(readState(r.root).synced, r.head);
});

test('originRepo reads owner/name from a GitHub origin and refuses anything else', () => {
  const r = repo();
  assert.throws(() => sync.originRepo(r.root), /is not a GitHub repository/);
  git(['remote', 'set-url', 'origin', 'git@github.com:acme/widgets.git'], r.root);
  assert.equal(sync.originRepo(r.root), 'acme/widgets');
  git(['remote', 'set-url', 'origin', 'https://github.com/acme/widgets'], r.root);
  assert.equal(sync.originRepo(r.root), 'acme/widgets');
});

// A published sync of the JSON artifact, the one kind that may skip review.
function publishedFlow() {
  const r = repo({ change: 'lib/x.js' });
  runIt(r, { edit: cwd => fs.writeFileSync(path.join(cwd, 'docs/flow-map.json'), '{"v":2}\n') });
  git(['fetch', '-q', 'origin'], r.root);
  const published = readState(r.root).published;
  const view = (over = {}) => ({ prView: () => ({ base: BRANCH, baseSha: r.head, head: `${BRANCH}-artifacts`, headSha: published, headRepo: 'o/r', baseRepo: 'o/r', state: 'open', ...over }) });
  return { r, published, view };
}
const forge = (r, files) => {
  git(['checkout', '-q', '--detach', readState(r.root).published], r.root);
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(r.root, f), text);
  git(['commit', '-qam', 'hand'], r.root);
  const sha = git(['rev-parse', 'HEAD'], r.root);
  fs.writeFileSync(stateFile(r.root, 'json'), JSON.stringify({ ...readState(r.root), published: sha }));
  return sha;
};

test("scope --pr: exempt only for this clone's published commit on <base>-artifacts, from the same repository", () => {
  const { r, published, view } = publishedFlow();
  assert.deepEqual(sync.prScope(r.root, 1, view()).reasons, []);
  assert.match(sync.prScope(r.root, 1, view({ head: 'FAC-1-other' })).reasons.join(), /is not FAC-1-feature-artifacts/);
  assert.match(sync.prScope(r.root, 1, view({ headRepo: 'fork/r' })).reasons.join(), /head fork\/r is not the base repository o\/r/);
  assert.match(sync.prScope(r.root, 1, view({ state: 'closed' })).reasons.join(), /the PR is closed/);
  assert.match(sync.prScope(r.root, 1, view({ headSha: r.head })).reasons.join(), /not the commit this clone's sync published/);
  assert.ok(published);
});

test('merge --pr runs the flow map check at the head, refuses red checks or a moved pair, and merges exactly that head', () => {
  const { r, published, view } = publishedFlow();
  const merges = [];
  const deps = (over = {}) => ({ ...view(), repo: 'o/r', checks: () => [], merge: (n, head) => { merges.push(head); return true; }, ...over });
  // With GitHub CI off, no checks are reported: the local flow-map check (run for real here) is what decides.
  assert.deepEqual(sync.mergeExempt(r.root, 1, deps()), { merged: published, reasons: [] });
  assert.deepEqual(merges, [published]);
  for (const [over, re] of [
    [{ localCheck: () => 'docs/flow-map.html is out of date' }, /the flow map's check fails at this head: docs\/flow-map\.html is out of date/],
    [{ checks: () => [{ name: 'checks', bucket: 'fail' }] }, /checks not green: checks \(fail\)/],
    [{ checks: () => [{ name: 'checks', bucket: 'pending' }] }, /checks not green: checks \(pending\)/],
    [{ checks: () => null }, /could not read the PR checks/],
  ]) {
    const out = sync.mergeExempt(r.root, 1, deps(over));
    assert.equal(out.merged, null);
    assert.match(out.reasons.join('\n'), re);
  }
  // The base moves between the first scope and the second, to a commit the PR still scopes cleanly against.
  git(['checkout', '-q', BRANCH], r.root);
  const base2 = pushChange(r.root, 'src/a.js');
  let views = 0;
  const moving = () => ({ ...view().prView(), baseSha: ++views === 1 ? r.head : base2 });
  const out = sync.mergeExempt(r.root, 1, deps({ prView: moving }));
  assert.equal(out.merged, null);
  assert.match(out.reasons.join(), /base or head changed while its checks were read/);
  assert.equal(merges.length, 1, 'nothing else merged');
});

test('merge --pr refuses a hand-edited flow-map page: the real check fails at that head', () => {
  const { r, view } = publishedFlow();
  const sha = forge(r, { 'docs/flow-map.html': '<script>x</script>\n' });
  const out = sync.mergeExempt(r.root, 1, { ...view({ headSha: sha }), repo: 'o/r', checks: () => [], merge: () => true });
  assert.equal(out.merged, null);
  assert.match(out.reasons.join(), /the flow map's check fails at this head/);
});

test('a checkout hook cannot change what the merge check reads', () => {
  const { r, view } = publishedFlow();
  // A clone-wide post-checkout hook that would "fix" the page in any new worktree.
  fs.writeFileSync(path.join(r.root, '.git/hooks/post-checkout'), '#!/bin/sh\ncp docs/flow-map.json docs/flow-map.html 2>/dev/null; exit 0\n', { mode: 0o755 });
  const sha = forge(r, { 'docs/flow-map.html': 'stale\n' });
  const out = sync.mergeExempt(r.root, 1, { ...view({ headSha: sha }), repo: 'o/r', checks: () => [], merge: () => true });
  assert.equal(out.merged, null);
  assert.match(out.reasons.join(), /the flow map's check fails at this head/);
});

test('scope: only the flow map is exempt; Markdown, HTML, models.json and both ends of a rename are not', () => {
  const r = repo();
  git(['checkout', '-qb', 'x'], r.root);
  fs.writeFileSync(path.join(r.root, 'docs/page.html'), '<script>evil()</script>\n');
  fs.writeFileSync(path.join(r.root, 'docs/map.md'), 'ok\n');
  fs.writeFileSync(path.join(r.root, 'docs/flow-map.json'), '{"v":3}\n');
  git(['commit', '-qam', 'pages'], r.root);
  assert.deepEqual(sync.scope(r.root, BRANCH, 'x').outside.sort(), ['docs/map.md', 'docs/page.html']);
  git(['checkout', '-q', BRANCH], r.root);
  git(['checkout', '-qb', 'y'], r.root);
  git(['rm', '-q', 'docs/flow-map.json'], r.root);
  git(['mv', 'src/a.js', 'docs/flow-map.json'], r.root);
  fs.writeFileSync(path.join(r.root, 'models.json'), JSON.stringify({ ...CONFIG, artifacts: [{ path: 'src/a.js', sources: ['x'] }] }));
  git(['commit', '-qam', 'rename'], r.root);
  assert.deepEqual(sync.scope(r.root, BRANCH, 'y').outside.sort(), ['models.json', 'src/a.js']);
  assert.deepEqual([...sync.exemptPaths([{ path: 'x.json', sources: ['a'], then: 'b', outputs: ['models.json'] }, { path: 'z.md', sources: ['a'] }])], []);
  assert.deepEqual([...sync.exemptPaths(CONFIG.artifacts)].sort(), ['docs/flow-map.html', 'docs/flow-map.json']);
});

test('brainfab repository maps its artifacts, and the hook is wired for Claude, Pi, and Antigravity', () => {
  const ROOT = path.resolve(__dirname, '..');
  const models = JSON.parse(fs.readFileSync(path.join(ROOT, 'models.json'), 'utf8'));
  const flow = models.artifacts.find(a => a.path === 'docs/flow-map.json');
  assert.ok(flow.outputs.includes('docs/flow-map.html') && flow.sources.includes('.codex/hooks.json'));
  const telemetryGuide = 'runtime/telemetry/README.md';
  assert.equal(sync.ownedPaths(models.artifacts).has(telemetryGuide), false, 'W12 must not edit the shipped guide');
  assert.ok(require('../package.json').files.includes(telemetryGuide), 'the guide is part of the versioned package');
  const claude = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  for (const event of ['Stop', 'SubagentStop']) {
    assert.ok(claude.hooks[event].some(e => e.hooks.some(h => h.command.includes('skills/documentation/scripts/artifact-sync.js'))), event);
  }
  const pi = JSON.parse(fs.readFileSync(path.join(ROOT, '.pi/settings.json'), 'utf8'));
  assert.ok(pi.extensions.includes('../skills/documentation/scripts/artifact-sync-pi.js'));
  const calls = [];
  require('../skills/documentation/scripts/artifact-sync-pi.js')({ on: event => calls.push(event) });
  assert.deepEqual(calls.sort(), ['agent_end', 'tool_result']);
  const agy = JSON.parse(fs.readFileSync(path.join(ROOT, '.agents/hooks.json'), 'utf8'));
  assert.ok(agy['brainfab-artifact-sync'].Stop.some(h => h.command.includes('skills/documentation/scripts/artifact-sync.js')));
  // Antigravity runner builds the expected CLI invocation and `hook --json` emits valid JSON on stdout.
  const [cmd, args] = sync.HARNESSES.agy({ model: 'gemini-4-hydrogen-high', effort: 'high' }, 'update docs');
  assert.equal(cmd, 'agy');
  assert.deepEqual(args.slice(0, 8), ['-p', 'update docs', '--model', 'gemini-4-hydrogen-high', '--effort', 'high', '--mode', 'accept-edits']);
  assert.equal(args[8], '--settings');
  assert.deepEqual(JSON.parse(args[9]), { permissions: { allow: ['read_file(*)', 'edit_file(*)', 'write_file(*)'], deny: ['command(*)'] } });
  const out = spawnSync(process.execPath, [path.join(ROOT, 'skills/documentation/scripts/artifact-sync.js'), 'hook', '--json'],
    { input: JSON.stringify({ cwd: os.tmpdir() }), encoding: 'utf8', env: { ...process.env, BRAINFAB_ARTIFACT_SYNC: '1' } });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), {});
});
