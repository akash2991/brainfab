'use strict';

// FAC-102: a project installed by a release named agent-brain (4.0.0 to 6.0.0, whose state is in .agent-brain/) is
// moved by the next pull and ends up as a fresh install would be. Needs the pinned commits: run in a full checkout.

const assert = require('assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
// FAC-102: a dead .agent-brain/guard/bin entry on the developer's own PATH would make status --check fail here.
process.env.PATH = (process.env.PATH || '').split(path.delimiter).filter(e => !/[\\/]\.agent-brain[\\/]guard[\\/]bin[\\/]?$/.test(e)).join(path.delimiter);
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const PINS = [['4.0.0', 'a1fa68104851ecf43f82adaa44ce1da5e1e562d5'], ['5.0.0', 'daa72bbeed3fdc14afa7b7110ba4a42723d6d624'],
  ['6.0.0', '6b8e7067cb3352cf029f24df47c4fcd32d078436']];
const SETTINGS = ['.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json', '.pi/settings.json'];
const temps = [];
test.after(() => { for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true }); });

function tmpDir(name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `brainfab-migration-${name}-`)));
  temps.push(dir);
  return dir;
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function project() {
  const dir = tmpDir('project');
  git(dir, 'init', '-q', '-b', 'main');
  return dir;
}

function run(script, target, home, ...args) {
  const env = { ...process.env, HOME: home, HERDR_ENV: '0', BRAINFAB_TELEMETRY_DIR: path.join(home, 'telemetry') };
  for (const key of ['AGENT_BRAIN_TELEMETRY_DIR', 'AGENT_BRAIN_TELEMETRY', 'BRAINFAB_TELEMETRY', 'ORCHESTRATOR_DB']) delete env[key];
  return spawnSync(process.execPath, [script, ...args, '--target', target], { encoding: 'utf8', env });
}

function pinnedSource(t, pin, commit) {
  if (spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: ROOT }).status !== 0) {
    t.skip(`requires the ${pin} commit; run in a full checkout`);
    return null;
  }
  const dir = tmpDir(`source-${pin}`);
  const archive = path.join(dir, 'src.tar');
  git(ROOT, 'archive', `--output=${archive}`, commit);
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  fs.rmSync(archive);
  return path.join(dir, 'scripts', 'agent-brain.js');
}

// Every file under dir except .git, as relative path → bytes.
function tree(dir, skip = () => false) {
  const out = new Map();
  for (const rel of fs.readdirSync(dir, { recursive: true }).sort()) {
    if (rel === '.git' || rel.startsWith(`.git${path.sep}`) || skip(rel)) continue;
    const file = path.join(dir, rel);
    if (fs.lstatSync(file).isFile()) out.set(rel, fs.readFileSync(file));
  }
  return out;
}

for (const [pin, commit] of PINS) {
  test(`a ${pin} install moves to .brainfab/ and matches a fresh install`, t => {
    const legacyCli = pinnedSource(t, pin, commit);
    if (!legacyCli) return;
    const home = tmpDir('home');
    const target = project();
    const installed = run(legacyCli, target, home, 'pull');
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(fs.existsSync(path.join(target, '.agent-brain', 'install-state.json')));
    assert.ok(fs.existsSync(path.join(target, '.claude', 'commands', 'brain.md')));
    // The orchestrator's record, held open by live sessions, stays where it is.
    fs.writeFileSync(path.join(target, '.agent-brain', 'orchestrator.db'), 'record');
    git(target, 'add', '-A', '-f');
    git(target, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', `install ${pin}`);

    const upgraded = run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'pull');
    assert.equal(upgraded.status, 0, upgraded.stderr);
    assert.match(upgraded.stdout, /moved \.agent-brain\/ to \.brainfab\//);
    assert.match(upgraded.stdout, /orchestrator/);
    assert.deepEqual(fs.readdirSync(path.join(target, '.agent-brain')), ['orchestrator.db']);
    for (const rel of SETTINGS) assert.doesNotMatch(fs.readFileSync(path.join(target, rel), 'utf8'), /agent-brain/, rel);
    // FAC-145: the tracing runtime that release installed is pruned, and no settings file still names it.
    assert.match(upgraded.stdout, /\.brainfab\/observability\/bootstrap-claude\.cjs/);
    assert.equal(fs.existsSync(path.join(target, '.brainfab', 'observability')), false);
    for (const rel of SETTINGS) assert.doesNotMatch(fs.readFileSync(path.join(target, rel), 'utf8'), /observability|bootstrap-claude|brain-trace/, rel);

    const fresh = project();
    const clean = run(path.join(ROOT, 'scripts', 'brainfab.js'), fresh, home, 'pull');
    assert.equal(clean.status, 0, clean.stderr);
    const ours = tree(target, rel => rel.startsWith('.agent-brain'));
    const theirs = tree(fresh);
    assert.deepEqual([...ours.keys()], [...theirs.keys()], 'the same files');
    for (const [rel, bytes] of theirs) assert.ok(bytes.equals(ours.get(rel)), `${rel} matches a fresh install`);

    const status = run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'status', '--check');
    assert.equal(status.status, 0, status.stdout + status.stderr);
  });
}

// FAC-145: a 9.0.0 install still carries the retired tracing runtime under .brainfab/observability; the next pull
// prunes it and ends where a fresh install does.
test('a 9.0.0 install loses .brainfab/observability and matches a fresh install', t => {
  const commit = '82cc9b8e3c58c90025746dfff378619b7a6009d5';
  if (spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: ROOT }).status !== 0) return t.skip('requires the 9.0.0 commit; run in a full checkout');
  const source = tmpDir('source-9.0.0');
  const archive = path.join(source, 'src.tar');
  git(ROOT, 'archive', `--output=${archive}`, commit);
  execFileSync('tar', ['-xf', archive, '-C', source]);
  const home = tmpDir('home');
  const target = project();
  const installed = run(path.join(source, 'scripts', 'brainfab.js'), target, home, 'pull');
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(fs.existsSync(path.join(target, '.brainfab', 'observability', 'bootstrap-claude.cjs')));
  // An edited copy is pruned too, as the changelog says.
  fs.appendFileSync(path.join(target, '.brainfab', 'observability', 'pi.js'), '\n// a local edit\n');
  const upgraded = run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'pull');
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.match(upgraded.stdout, /prune retired:[\s\S]*\.brainfab\/observability\/pi\.js/);
  assert.equal(fs.existsSync(path.join(target, '.brainfab', 'observability')), false);
  const fresh = project();
  assert.equal(run(path.join(ROOT, 'scripts', 'brainfab.js'), fresh, home, 'pull').status, 0);
  const ours = tree(target), theirs = tree(fresh);
  assert.deepEqual([...ours.keys()], [...theirs.keys()], 'the same files');
  for (const [rel, bytes] of theirs) assert.ok(bytes.equals(ours.get(rel)), `${rel} matches a fresh install`);
  assert.equal(run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'status', '--check').status, 0);
});

test('a pull that refuses after the move puts .agent-brain/ back', t => {
  const legacyCli = pinnedSource(t, PINS[1][0], PINS[1][1]);
  if (!legacyCli) return;
  const home = tmpDir('home');
  const target = project();
  assert.equal(run(legacyCli, target, home, 'pull').status, 0);
  const before = tree(target);
  // A settings file the pull refuses to merge, checked only after the move.
  fs.writeFileSync(path.join(target, '.pi', 'settings.json'), '{"extensions": {}}');
  const refused = run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'pull');
  assert.notEqual(refused.status, 0);
  assert.equal(fs.existsSync(path.join(target, '.brainfab')), false);
  const after = tree(target);
  after.delete(path.join('.pi', 'settings.json'));
  before.delete(path.join('.pi', 'settings.json'));
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [rel, bytes] of before) assert.ok(bytes.equals(after.get(rel)), `${rel} is restored`);
});

test('a dry run on an agent-brain install changes nothing and reports the move', t => {
  const legacyCli = pinnedSource(t, PINS[1][0], PINS[1][1]);
  if (!legacyCli) return;
  const home = tmpDir('home');
  const target = project();
  assert.equal(run(legacyCli, target, home, 'pull').status, 0);
  const before = tree(target);
  const dry = run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'pull', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would move \.agent-brain\/ to \.brainfab\//);
  const after = tree(target);
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [rel, bytes] of before) assert.ok(bytes.equals(after.get(rel)), rel);
  const status = run(path.join(ROOT, 'scripts', 'brainfab.js'), target, home, 'status', '--check');
  assert.equal(status.status, 1);
});

test('tracing registered before the rename is removed by a plain pull, and status --check fails until then (FAC-143)', t => {
  const legacyCli = pinnedSource(t, PINS[1][0], PINS[1][1]);
  if (!legacyCli) return;
  const home = tmpDir('home');
  const target = project();
  assert.equal(run(legacyCli, target, home, 'pull').status, 0);
  // What `agent-brain pull --langfuse` registered, without its network and user-profile steps.
  const file = path.join(target, '.claude', 'settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tracingHook = { hooks: [{ type: 'command', command: 'node "$HOME/.cache/agent-brain/bootstrap/bootstrap-claude.cjs"' }] };
  settings.hooks.SessionStart = [...(settings.hooks.SessionStart || []), tracingHook];
  settings.hooks.PostModelSwitch = [tracingHook];
  fs.writeFileSync(file, JSON.stringify(settings, null, 2));
  const piFile = path.join(target, '.pi', 'settings.json');
  const pi = JSON.parse(fs.readFileSync(piFile, 'utf8'));
  pi.extensions = [...(pi.extensions || []), '../.agent-brain/observability/pi.js'];
  fs.writeFileSync(piFile, JSON.stringify(pi, null, 2));
  fs.writeFileSync(path.join(target, '.agent-brain', 'tracing.json'), JSON.stringify({ schema: 1, enabled: true, captureMode: 'metadata-only', runtime: '.agent-brain/observability' }));
  const cli = path.join(ROOT, 'scripts', 'brainfab.js');
  const before = run(cli, target, home, 'status', '--check');
  assert.equal(before.status, 1, before.stdout);
  // A dry run, before the state folder moves, names the marker under its new name too and writes nothing.
  const dry = run(cli, target, home, 'pull', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /retired: would remove its registration from \.claude\/settings\.json, \.pi\/settings\.json, \.brainfab\/tracing\.json/);
  assert.ok(fs.existsSync(path.join(target, '.agent-brain', 'tracing.json')));
  const pulled = run(cli, target, home, 'pull');
  assert.equal(pulled.status, 0, pulled.stderr);
  assert.match(pulled.stdout, /retired: removed its registration from \.claude\/settings\.json, \.pi\/settings\.json, \.brainfab\/tracing\.json/);
  for (const rel of ['.claude/settings.json', '.pi/settings.json']) {
    assert.doesNotMatch(fs.readFileSync(path.join(target, rel), 'utf8'), /bootstrap-claude|observability/, rel);
  }
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.hooks.PostModelSwitch, undefined, 'an event only tracing filled goes with it');
  assert.ok(after.hooks.PreToolUse.some(group => group.hooks.some(hook => /guard/.test(hook.command))), 'the branch guard stays');
  assert.equal(fs.existsSync(path.join(target, '.brainfab', 'tracing.json')), false);
  const status = run(cli, target, home, 'status', '--check');
  assert.doesNotMatch(status.stdout, /Langfuse tracing/);
});
