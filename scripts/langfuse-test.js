'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { RUNTIME_PATH, LEGACY_PI_PACKAGE, LEGACY_CLAUDE_PLUGIN, CLAUDE_HOOK_COMMAND, HOOK_EVENTS, planLangfuseMarker, planLangfuseSettings, preflightLangfuse, installLangfuse } = require('./lib/langfuse');
const { dependencyCacheDir, LOCK_FINGERPRINT } = require('../runtime/langfuse/dependencies.cjs');
const releaseRuntime = path.resolve(__dirname, '../runtime/langfuse');
const releaseBytes = file => fs.readFileSync(path.join(releaseRuntime, file));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-tracing-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'consumer'), home = path.join(root, 'home');
  fs.mkdirSync(target); fs.mkdirSync(home);
  const options = { home, agentDir: path.join(home, '.pi/agent'), claudeDir: path.join(home, '.claude') };
  return { root, target, home, options };
}
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data)); };
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function runtime(target) {
  const dir = path.join(target, RUNTIME_PATH);
  for (const file of ['pi.js', 'claude.cjs', 'bootstrap.js', 'bootstrap-claude.cjs', 'brain-trace.cjs']) write(path.join(dir, file), '// synthetic runtime fixture\n');
  write(path.join(dir, 'package.json'), { name: 'synthetic-test', version: '1.0.0', dependencies: {} });
  write(path.join(dir, 'package-lock.json'), { name: 'synthetic-test', lockfileVersion: 3, packages: {} });
  write(path.join(dir, 'dependencies.cjs'), '// Inert target fixture, not a dependency location provider.\n');
}
function runner(calls = []) {
  return (command, args, opts) => {
    calls.push([command, args, opts]);
    if (command === 'npm' || command === 'npm.cmd') write(path.join(opts.cwd, 'node_modules/@langfuse/otel/package.json'), { version: '0.0.0-synthetic' });
    return { status: 0, stdout: command === 'pi' && args[0] === '--version' ? '1.3.0' : command === 'claude' && args[0] === '--version' ? '2.1.304 (Claude Code)' : '' };
  };
}

test('metadata-only registration preserves unrelated settings and suppresses legacy exporters', t => {
  const f = fixture(t); runtime(f.target); const calls = []; const run = runner(calls);
  const otherHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo preserve-existing-hook' }] };
  write(path.join(f.target, '.pi/settings.json'), { theme: 'dark', packages: ['npm:unrelated-package', LEGACY_PI_PACKAGE] });
  write(path.join(f.target, '.claude/settings.json'), { env: { KEEP_ME: 'unchanged' }, hooks: { Stop: [otherHook] }, enabledPlugins: { 'other@example': false, [LEGACY_CLAUDE_PLUGIN]: true } });
  write(path.join(f.target, '.claude/settings.local.json'), { env: { LOCAL_PRIVATE: 'SYNTHETIC_NOT_A_REAL_SECRET' } });
  write(path.join(f.target, '.env'), 'DO_NOT_COPY=SYNTHETIC_NOT_A_REAL_SECRET\n');
  preflightLangfuse(f.target, run, f.options);
  const message = installLangfuse(f.target, run, f.options);
  assert.match(message, /metadata-only/); assert.doesNotMatch(message, /SYNTHETIC_NOT_A_REAL_SECRET/);
  const pi = json(path.join(f.target, '.pi/settings.json'));
  assert.equal(pi.theme, 'dark'); assert.ok(pi.packages.includes('npm:unrelated-package'));
  assert.ok(pi.extensions.includes('../.agent-brain/observability/pi.js'));
  assert.ok(!pi.packages.some(entry => entry === LEGACY_PI_PACKAGE || entry.source === LEGACY_PI_PACKAGE), 'project-only legacy package is removed, not downloaded again');
  const claude = json(path.join(f.target, '.claude/settings.json'));
  assert.deepEqual(claude.env, { KEEP_ME: 'unchanged' }); assert.equal(claude.enabledPlugins['other@example'], false);
  assert.equal(claude.enabledPlugins[LEGACY_CLAUDE_PLUGIN], false);
  assert.deepEqual(claude.hooks.Stop[0], otherHook);
  for (const event of HOOK_EVENTS) {
    const ours = claude.hooks[event].filter(entry => entry.hooks.some(hook => hook.command === CLAUDE_HOOK_COMMAND));
    assert.equal(ours.length, 1);
    // Only dispatch and skill calls need PreToolUse; other events see every call.
    assert.equal(ours[0].matcher, event === 'PreToolUse' ? '^(?:Agent|Task|Skill)$' : undefined, event);
  }
  assert.equal(json(path.join(f.target, '.agent-brain/tracing.json')).captureMode, 'metadata-only');
  assert.equal(fs.readFileSync(path.join(f.target, '.env'), 'utf8'), 'DO_NOT_COPY=SYNTHETIC_NOT_A_REAL_SECRET\n');
  assert.deepEqual(json(path.join(f.target, '.claude/settings.local.json')), { env: { LOCAL_PRIVATE: 'SYNTHETIC_NOT_A_REAL_SECRET' } });
  assert.ok(!calls.some(([command, args]) => command === 'pi' && args[0] !== '--version'), 'default setup must not write Pi user settings');
  assert.ok(calls.some(([command, args]) => command === 'npm' && args.includes('--ignore-scripts')));
});

test('repeat setup is idempotent and the shared dependency cache is reused', t => {
  const f = fixture(t); runtime(f.target); const calls = []; const run = runner(calls);
  installLangfuse(f.target, run, f.options);
  const first = fs.readFileSync(path.join(f.target, '.claude/settings.json'), 'utf8');
  installLangfuse(f.target, run, f.options);
  assert.equal(fs.readFileSync(path.join(f.target, '.claude/settings.json'), 'utf8'), first);
  assert.equal(calls.filter(([command]) => command === 'npm').length, 1);
  assert.equal(json(path.join(f.target, '.pi/settings.json')).extensions.filter(entry => entry === '../.agent-brain/observability/pi.js').length, 1);
});

test('cache preparation uses release manifests and bootstrap bytes, never the distinct target fixtures', t => {
  const f = fixture(t);
  runtime(f.target);
  const cache = dependencyCacheDir({ home: f.home });
  const manifests = ['package.json', 'package-lock.json'];
  const run = (command, _args, { cwd }) => {
    assert.match(command, /^npm(?:\.cmd)?$/);
    assert.equal(cwd, cache);
    for (const file of manifests) {
      assert.notDeepEqual(fs.readFileSync(path.join(f.target, RUNTIME_PATH, file)), releaseBytes(file));
      assert.deepEqual(fs.readFileSync(path.join(cwd, file)), releaseBytes(file));
    }
    return { status: 0 };
  };
  installLangfuse(f.target, run, f.options);
  const ready = path.join(cache, 'brain-ready.json');
  assert.deepEqual(json(ready), { schema: 1, fingerprint: LOCK_FINGERPRINT });
  const bootstrap = path.join(f.home, '.cache/agent-brain/bootstrap');
  for (const file of ['bootstrap.js', 'bootstrap-claude.cjs', 'brain-trace.cjs']) {
    assert.notDeepEqual(fs.readFileSync(path.join(f.target, RUNTIME_PATH, file)), releaseBytes(file));
    assert.deepEqual(fs.readFileSync(path.join(bootstrap, file)), releaseBytes(file));
  }

  const second = fixture(t);
  runtime(second.target);
  const secondCache = dependencyCacheDir({ home: second.home });
  const secondReady = path.join(secondCache, 'brain-ready.json');
  fs.mkdirSync(secondCache, { recursive: true, mode: 0o700 });
  write(secondReady, { schema: 1, fingerprint: LOCK_FINGERPRINT });
  const drift = (_command, _args, { cwd }) => {
    assert.equal(cwd, secondCache);
    write(path.join(cwd, 'package.json'), { name: 'inert-cache-edit' });
    return { status: 0 };
  };
  assert.throws(() => installLangfuse(second.target, drift, second.options), /cache not marked ready/);
  assert.equal(fs.existsSync(secondReady), false);
  assert.equal(fs.existsSync(markerPath(second.target)), false);
});

test('plain tracing refuses a legacy user exporter that remains selected under an empty project delta', t => {
  const f = fixture(t), calls = [], run = runner(calls);
  const profile = path.join(f.options.agentDir, 'settings.json');
  const project = path.join(f.target, '.pi/settings.json');
  const delta = { source: LEGACY_PI_PACKAGE, autoload: false, extensions: [], skills: [], prompts: [], themes: [] };
  const extension = 'extensions/inert-fixture.js';
  // Narrow in-memory Pi 1.10 selection fixture: for this one known identity, a full project entry
  // replaces the user entry, an autoload:false entry is a delta, and its empty list overrides nothing.
  const selectFixtureExtensions = (user, local) => {
    const source = entry => typeof entry === 'string' ? entry : entry.source;
    const userEntry = user.packages.find(entry => source(entry) === LEGACY_PI_PACKAGE);
    const localEntry = local.packages.find(entry => source(entry) === LEGACY_PI_PACKAGE);
    if (localEntry?.autoload === false) {
      assert.deepEqual(localEntry.extensions, []);
      return userEntry ? [extension] : [];
    }
    return localEntry || userEntry ? [extension] : [];
  };
  write(profile, { theme: 'unchanged', packages: [LEGACY_PI_PACKAGE] });
  write(project, { packages: [delta] });
  assert.deepEqual(selectFixtureExtensions(json(profile), json(project)), [extension]);
  const originalProfile = fs.readFileSync(profile), originalProject = fs.readFileSync(project);
  const failure = /Cannot verify suppression of the legacy Pi Langfuse exporter/;
  assert.throws(() => preflightLangfuse(f.target, run, f.options), failure);
  assert.throws(() => installLangfuse(f.target, run, f.options), failure);
  assert.deepEqual(calls, [], 'before native commands or dependency setup');
  assert.equal(fs.existsSync(markerPath(f.target)), false);
  assert.deepEqual(fs.readFileSync(profile), originalProfile);
  assert.deepEqual(fs.readFileSync(project), originalProject);

  // A clean profile is sufficient. Even if the old legacy delta is still in project settings,
  // this setup removes it rather than synthesizing a replacement or editing either user profile.
  const clean = path.join(f.home, 'clean-pi');
  const cleanSettings = path.join(clean, 'settings.json');
  write(cleanSettings, { packages: ['npm:keep'] });
  const cleanBytes = fs.readFileSync(cleanSettings);
  runtime(f.target);
  const options = { ...f.options, agentDir: clean };
  preflightLangfuse(f.target, run, options);
  assert.match(installLangfuse(f.target, run, options), /metadata-only/);
  assert.deepEqual(selectFixtureExtensions(json(cleanSettings), json(project)), []);
  assert.deepEqual(json(project).packages, []);
  assert.deepEqual(fs.readFileSync(cleanSettings), cleanBytes);
  assert.deepEqual(fs.readFileSync(profile), originalProfile);
});

test('explicit user bootstrap installs once when one Pi removal clears both legacy versions', t => {
  const f = fixture(t); runtime(f.target); const calls = []; const native = runner(calls);
  const profile = path.join(f.options.agentDir, 'settings.json');
  const keep = { source: 'npm:keep', extensions: ['+inert.js'] };
  write(profile, { theme: 'dark', extensions: ['../inert-local.js'], packages: [LEGACY_PI_PACKAGE, keep, 'npm:@langfuse/pi-observability-plugin@0.1.1'] });
  let bootstrap;
  const run = (command, args, options) => {
    const result = native(command, args, options);
    if (command === 'pi' && args[0] === 'remove') {
      assert.deepEqual(args, ['remove', LEGACY_PI_PACKAGE]);
      assert.ok(json(profile).packages.includes(LEGACY_PI_PACKAGE), 'do not try to remove an already absent package');
      write(profile, { ...json(profile), packages: [keep] });
    }
    if (command === 'pi' && args[0] === 'install') {
      bootstrap = path.relative(f.options.agentDir, args[1]);
      assert.deepEqual(json(profile).packages, [keep]);
      write(profile, { ...json(profile), theme: 'updated concurrently', packages: [keep, bootstrap] });
    }
    return result;
  };
  assert.match(installLangfuse(f.target, run, { ...f.options, worktreeBootstrap: true }), /Pi bootstrap: personal registration verified/);
  assert.deepEqual(json(path.join(f.target, '.pi/settings.json')).packages, [], 'no ineffective project shadow');
  const mutations = calls.filter(([command]) => command === 'pi').map(([, args]) => args);
  assert.deepEqual(mutations, [['remove', LEGACY_PI_PACKAGE], ['install', path.join(f.home, '.cache/agent-brain/bootstrap')]]);
  assert.deepEqual(json(profile), { theme: 'updated concurrently', extensions: ['../inert-local.js'], packages: [keep, bootstrap] }, 'post-verification preserves unrelated entries and edits');
  for (const [, args] of calls) assert.ok(!args.includes('--approve') && !args.includes('--api-key'));
});

test('failed, unproductive, and exhausted Pi removals do not activate project tracing', async t => {
  for (const scenario of ['failure', 'no progress', 'attempt limit']) await t.test(scenario, sub => {
    const progress = scenario === 'attempt limit';
    const f = fixture(sub); runtime(f.target);
    const profile = path.join(f.options.agentDir, 'settings.json');
    const packages = Array.from({ length: 10 }, (_, i) => `npm:@langfuse/pi-observability-plugin@0.1.${i}`);
    write(profile, { packages: [...packages, 'npm:keep'] });
    const pi = path.join(f.target, '.pi/settings.json'), claude = path.join(f.target, '.claude/settings.json');
    const piBefore = '{ "theme": "project fixture" }\n', claudeBefore = '{ "hooks": {} }\n';
    write(pi, piBefore);
    write(claude, claudeBefore);
    assert.equal(fs.existsSync(markerPath(f.target)), false, 'first opt-in');
    const unchanged = () => {
      assert.equal(fs.existsSync(markerPath(f.target)), false, 'do not create an enabled marker');
      assert.equal(fs.readFileSync(pi, 'utf8'), piBefore, 'do not register the tracing extension');
      assert.equal(fs.readFileSync(claude, 'utf8'), claudeBefore, 'do not register tracing hooks');
    };
    const native = runner();
    const calls = [];
    let latest;
    const run = (command, args, options) => {
      if (command !== 'pi') return native(command, args, options);
      assert.deepEqual(args, ['remove', packages[progress ? calls.length : 0]], 'no install and no stale removal');
      calls.push(args[1]);
      unchanged();
      latest = { theme: 'unrelated edit', packages: [...packages.slice(progress ? calls.length : 0), 'npm:keep'] };
      write(profile, latest);
      return { status: scenario === 'failure' ? 1 : 0 };
    };
    assert.throws(() => installLangfuse(f.target, run, { ...f.options, worktreeBootstrap: true }),
      progress ? /removal reached its limit/ : scenario === 'failure' ? /removal failed before project tracing/ : /removal made no progress/);
    assert.equal(calls.length, progress ? 8 : 1);
    unchanged();
    assert.deepEqual(json(profile), latest, 'do not restore bytes from before the native command');
  });
});

test('Pi bootstrap stops before the next mutation when removal overlaps a consent or settings edit', async t => {
  for (const [edit, secondRemoval] of [['first consent', false], ['consent', false], ['consent', true], ['Claude local settings', true]]) {
    await t.test(`${edit}, before ${secondRemoval ? 'next removal' : 'install'}`, sub => {
      const f = fixture(sub); runtime(f.target);
      const profile = path.join(f.options.agentDir, 'settings.json');
      const remaining = secondRemoval ? ['npm:@langfuse/pi-observability-plugin@0.1.1', 'npm:keep'] : ['npm:keep'];
      write(profile, { theme: 'before', packages: [LEGACY_PI_PACKAGE, ...remaining] });
      const piCalls = [];
      const native = runner();
      const editingConsent = edit !== 'Claude local settings';
      const changedFile = editingConsent ? markerPath(f.target) : path.join(f.target, '.claude/settings.local.json');
      if (edit === 'consent') write(changedFile, META);
      else if (!editingConsent) fs.mkdirSync(path.dirname(changedFile));
      const profileAfterRemoval = `{"packages":${JSON.stringify(remaining)},"theme":"edit during removal"}\n`;
      let changedBytes;
      const run = (command, args, options) => {
        if (command !== 'pi') return native(command, args, options);
        piCalls.push(args);
        assert.deepEqual(piCalls, [['remove', LEGACY_PI_PACKAGE]], 'no subsequent removal or install');
        write(profile, profileAfterRemoval);
        if (edit === 'consent') assert.equal(json(changedFile).enabled, true);
        else assert.equal(fs.existsSync(changedFile), false, 'no marker or local override was created');
        const changed = editingConsent ? { ...META, enabled: false } : { fixture: 'local settings edit' };
        changedBytes = `${JSON.stringify(changed, null, 2)}\n`;
        write(changedFile, changedBytes);
        return { status: 0 };
      };
      assert.throws(() => installLangfuse(f.target, run, { ...f.options, worktreeBootstrap: true }),
        error => error.code === 'NATIVE_SETTINGS_CONFLICT' && error.message.includes(changedFile));
      assert.deepEqual(piCalls, [['remove', LEGACY_PI_PACKAGE]]);
      assert.equal(fs.readFileSync(changedFile, 'utf8'), changedBytes, 'preserve the newer bytes exactly');
      assert.equal(fs.readFileSync(profile, 'utf8'), profileAfterRemoval, 'do not restore the previous profile');
      for (const rel of ['.pi/settings.json', '.claude/settings.json']) assert.equal(fs.existsSync(path.join(f.target, rel)), false);
    });
  }
});

test('Pi bootstrap refuses changed profile placement even if settings bytes or absence are unchanged', async t => {
  for (const [label, absent, phase] of [
    ['existing directory before mutation', false, 'cache'],
    ['absent profile with an altered ancestor before mutation', true, 'before'],
    ['existing directory immediately after mutation', false, 'command'],
    ['absent profile with an altered ancestor after mutation', true, 'command'],
    ['existing directory while reading refreshed settings', false, 'read'],
  ]) await t.test(label, sub => {
    const f = fixture(sub); runtime(f.target);
    const profile = path.join(f.options.agentDir, 'settings.json');
    const before = absent ? null : JSON.stringify({ packages: [LEGACY_PI_PACKAGE], fixture: true });
    if (!absent) write(profile, before);
    const watched = fs.realpathSync.native(absent ? f.home : f.options.agentDir);
    const options = { ...f.options, worktreeBootstrap: true };
    const plan = planLangfuseSettings(f.target, options);
    const lstat = fs.lstatSync, open = fs.openSync;
    let changed = phase === 'before', returned = false;
    sub.mock.method(fs, 'lstatSync', (candidate, opts) => {
      const stat = lstat(candidate, opts);
      if (!changed || candidate !== watched || !opts?.bigint) return stat;
      return { dev: stat.dev, ino: stat.ino + 1n, isDirectory: () => true };
    });
    sub.mock.method(fs, 'openSync', (candidate, ...args) => {
      if (returned && phase === 'read' && candidate === profile) changed = true;
      return open(candidate, ...args);
    });
    const native = runner(), mutations = [];
    const run = (command, args, opts) => {
      if (command !== 'pi') {
        if (phase === 'cache') changed = true;
        return native(command, args, opts);
      }
      mutations.push(args[0]);
      returned = true;
      if (phase === 'command') changed = true;
      return { status: 0 }; // No real mutation or changes to profile settings bytes.
    };
    assert.throws(() => installLangfuse(f.target, run, options, plan),
      error => error.code === 'NATIVE_SETTINGS_CONFLICT' && /Pi profile placement changed/.test(error.message));
    assert.deepEqual(mutations, ['command', 'read'].includes(phase) ? [absent ? 'install' : 'remove'] : []);
    if (absent) assert.equal(fs.existsSync(profile), false);
    else assert.equal(fs.readFileSync(profile, 'utf8'), before);
    for (const rel of ['.pi/settings.json', '.claude/settings.json', '.agent-brain/tracing.json']) {
      assert.equal(fs.existsSync(path.join(f.target, rel)), false, 'do not newly activate project tracing');
    }
  });
});

test('Pi bootstrap success verifies the personal declaration, not a project filter overriding selection', t => {
  const f = fixture(t); runtime(f.target);
  const bootstrap = path.join(f.home, '.cache/agent-brain/bootstrap');
  const projectDir = path.join(f.target, '.pi');
  const projectFile = path.join(projectDir, 'settings.json');
  const profile = path.join(f.options.agentDir, 'settings.json');
  const projectPackage = { source: path.relative(projectDir, bootstrap), extensions: [] };
  const personalPackage = { source: path.relative(f.options.agentDir, bootstrap), extensions: ['+bootstrap.js'] };
  write(projectFile, { theme: 'project', packages: [projectPackage] });
  const native = runner();
  const message = installLangfuse(f.target, (command, args, options) => {
    if (command === 'pi' && args[0] === 'install') {
      assert.equal(args[1], bootstrap);
      write(profile, { theme: 'personal', packages: [personalPackage] });
    }
    return native(command, args, options);
  }, { ...f.options, worktreeBootstrap: true });
  const project = json(projectFile), personal = json(profile);
  assert.deepEqual(project.packages, [projectPackage]);
  assert.deepEqual(personal, { theme: 'personal', packages: [personalPackage] });
  assert.ok(project.extensions.includes('../.agent-brain/observability/pi.js'));
  // Narrow in-memory fixture for Pi 1.10: the same local identity with a non-delta
  // project package wins over the user's enabled entry, and [] selects no extensions.
  const userEntry = personal.packages[0], projectEntry = project.packages[0];
  assert.deepEqual(userEntry.extensions, ['+bootstrap.js']);
  const samePackage = path.resolve(f.options.agentDir, userEntry.source) === path.resolve(projectDir, projectEntry.source);
  assert.ok(samePackage);
  const selected = samePackage && projectEntry.autoload !== false ? projectEntry : userEntry;
  assert.deepEqual(selected.extensions, []);
  assert.match(message, /Pi bootstrap: personal registration verified; project selection was not verified and project package settings can override or disable it/);
  assert.match(message, /The direct project Pi adapter is separate/);
});

test('zero-exit Pi package setup must leave an enabled bootstrap and no legacy exporter', t => {
  for (const [scenario, resultSettings] of [
    ['absent profile', () => null],
    ['unknown package', () => ({ packages: ['npm:unrelated'] })],
    ['disabled bootstrap', source => ({ packages: [{ source, autoload: false, extensions: [] }] })],
    ['filtered bootstrap', source => ({ packages: [{ source, extensions: ['-bootstrap.js'] }] })],
    ['legacy package', source => ({ packages: [source, LEGACY_PI_PACKAGE] })],
    ['legacy extension', source => ({ packages: [source], extensions: ['/fixture/@langfuse/pi-observability-plugin/inert.js'] })],
    ['malformed profile', () => 'not JSON'],
    ['oversized profile', () => ' '.repeat(1024 * 1024 + 1)],
    ['enabled exact filter', source => ({ packages: [{ source, autoload: true, extensions: ['+bootstrap.js'] }] })],
    ['other settings drift', source => ({ packages: [source] })],
  ]) {
    const f = fixture(t); runtime(f.target); const native = runner();
    // A first package install may create the target-relative Pi profile directory.
    const agentDir = scenario === 'enabled exact filter' ? 'new-profile' : f.options.agentDir;
    const profile = path.resolve(f.target, agentDir, 'settings.json');
    let written;
    const run = (command, args, options) => {
      if (command === 'pi' && args[0] === 'install') {
        written = resultSettings(args[1]);
        if (written !== null) write(profile, written);
        if (scenario === 'other settings drift') write(path.join(f.options.claudeDir, 'settings.json'), { fixture: 'unrelated edit' });
      }
      return native(command, args, options);
    };
    const setup = () => installLangfuse(f.target, run, { ...f.options, agentDir, worktreeBootstrap: true });
    if (scenario === 'enabled exact filter') assert.match(setup(), /personal registration verified/);
    else if (scenario === 'other settings drift') {
      assert.throws(setup, { code: 'NATIVE_SETTINGS_CONFLICT' });
      assert.deepEqual(json(path.join(f.options.claudeDir, 'settings.json')), { fixture: 'unrelated edit' });
    } else assert.throws(setup, /Pi profile did not verify an enabled tracing bootstrap/, scenario);
    if (written === null) assert.equal(fs.existsSync(profile), false);
    else assert.equal(fs.readFileSync(profile, 'utf8'), typeof written === 'string' ? written : JSON.stringify(written));
  }
});

test('preflight requires both current CLIs, but no Python/uv runtime', t => {
  const f = fixture(t); const calls = [];
  preflightLangfuse(f.target, runner(calls), f.options);
  assert.deepEqual(calls.map(row => row[0]), ['pi', 'claude']);
  for (const missing of ['pi', 'claude']) assert.throws(() => preflightLangfuse(f.target, command => command === missing ? { status: 1 } : { status: 0, stdout: '9.9.9' }, f.options), /requires/);
  assert.throws(() => preflightLangfuse(f.target, () => ({ status: 0, stdout: '1.0.0' }), f.options), /or newer/);
});

test('conflicting local overrides/direct extensions/manual hooks fail before writes', t => {
  for (const which of ['local', 'extension', 'hook']) {
    const f = fixture(t);
    if (which === 'local') write(path.join(f.target, '.claude/settings.local.json'), { enabledPlugins: { [LEGACY_CLAUDE_PLUGIN]: true } });
    if (which === 'extension') write(path.join(f.target, '.pi/settings.json'), { extensions: ['/synthetic/@langfuse/pi-observability-plugin/src/index.ts'] });
    if (which === 'hook') write(path.join(f.options.claudeDir, 'settings.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'python3 ~/.claude/hooks/langfuse_hook.py' }] }] } });
    assert.throws(() => preflightLangfuse(f.target, () => assert.fail('must not invoke a CLI'), f.options), /legacy|Legacy/);
    assert.ok(!fs.existsSync(path.join(f.target, '.agent-brain')));
  }
});

test('malformed settings and symlinked paths fail without echoing content', t => {
  const f = fixture(t);
  write(path.join(f.target, '.claude/settings.json'), '{"PRIVATE_CANARY":');
  assert.throws(() => preflightLangfuse(f.target, runner(), f.options), error => !error.message.includes('PRIVATE_CANARY'));
  fs.unlinkSync(path.join(f.target, '.claude/settings.json'));
  const outside = path.join(f.root, 'outside'); write(outside, '{}');
  fs.symlinkSync(outside, path.join(f.target, '.claude/settings.json'));
  assert.throws(() => preflightLangfuse(f.target, runner(), f.options), /Unsafe/);
});

test('failed dependency installation changes no native registration and hides third-party output', t => {
  const f = fixture(t); runtime(f.target);
  assert.throws(() => installLangfuse(f.target, () => ({ status: 1, stderr: 'PRIVATE_CANARY' }), f.options), error => !error.message.includes('PRIVATE_CANARY'));
  assert.ok(!fs.existsSync(path.join(f.target, '.pi/settings.json')));
  assert.ok(!fs.existsSync(path.join(f.target, '.claude/settings.json')));
});

test('dry run describes project and explicit user bootstrap without invoking CLIs/writing', t => {
  const f = fixture(t);
  const result = cli(f, ['--langfuse', '--worktree-bootstrap', '--dry-run']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /metadata-only/); assert.match(result.stdout, /Pi user bootstrap/);
  assert.deepEqual(fs.readdirSync(f.target), []);
});

test('shared Pi settings roles refuse plain setup and bootstrap before version checks or writes', t => {
  const f = fixture(t);
  const file = path.join(f.target, '.pi/settings.json');
  const initial = '{"theme":"inert fixture"}\n';
  write(file, initial);
  const preload = path.join(f.root, 'refuse-subprocess.cjs');
  write(preload, `const cp = require('node:child_process');
const run = cp.spawnSync;
cp.spawnSync = (command, ...args) => {
  if (['pi', 'claude', 'npm', 'npm.cmd'].includes(command)) throw new Error('unexpected native subprocess');
  return run(command, ...args);
};\n`);
  const stamp = fs.statSync(file).mtimeMs;
  for (const bootstrap of [false, true]) {
    const paths = ['.pi', './.PI', path.dirname(file), ...(bootstrap ? [f.options.claudeDir] : [])];
    for (const profile of paths) for (const flags of [[], ['--dry-run']]) {
      const out = spawnSync(process.execPath,
        [path.join(__dirname, 'agent-brain.js'), 'pull', '--target', f.target, '--langfuse',
          ...(bootstrap ? ['--worktree-bootstrap'] : []), ...flags], {
          encoding: 'utf8', env: { ...process.env, HOME: f.home, USERPROFILE: f.home, CLAUDE_CONFIG_DIR: f.options.claudeDir,
            PI_CODING_AGENT_DIR: profile, NODE_OPTIONS: `--require=${preload}` },
        });
      assert.equal(out.status, 2, `${profile}: ${out.stderr}`);
      assert.match(out.stderr, /Pi (personal|bootstrap) profile settings overlap.*separate PI_CODING_AGENT_DIR/);
      assert.equal(out.stdout, '');
      assert.deepEqual(fs.readdirSync(f.target, { recursive: true }).sort(), ['.pi', path.join('.pi', 'settings.json')]);
      assert.deepEqual(fs.readdirSync(f.home), []);
      assert.equal(fs.readFileSync(file, 'utf8'), initial);
      assert.equal(fs.statSync(file).mtimeMs, stamp);
    }
  }
  const calls = [];
  assert.throws(() => preflightLangfuse(f.target, runner(calls), { ...f.options, agentDir: '.pi' }), /Pi personal profile settings overlap/);
  assert.deepEqual(calls, []);
});

test('bootstrap flag cannot be accidentally used without tracing opt-in', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [path.join(__dirname, 'agent-brain.js'), 'pull', '--target', f.target, '--worktree-bootstrap'], { encoding: 'utf8' });
  assert.equal(result.status, 2); assert.match(result.stderr, /requires --langfuse/);
  assert.deepEqual(fs.readdirSync(f.target), []);
});

const { FULL_CAPTURE_POLICY: FULL, METADATA_CAPTURE_POLICY: META, findCapturePolicySync, isTracingAllowed } = require('../runtime/langfuse/bootstrap.js');
const markerPath = target => path.join(target, '.agent-brain/tracing.json');
const cli = (f, args) => spawnSync(process.execPath, [path.join(__dirname, 'agent-brain.js'), 'pull', '--target', f.target, ...args], {
  encoding: 'utf8', env: { ...process.env, HOME: f.home, PATH: '', PI_CODING_AGENT_DIR: f.options.agentDir, CLAUDE_CONFIG_DIR: f.options.claudeDir }
});

test('protected pull replans managed bytes after the native version checks', t => {
  const f = fixture(t);
  const first = cli(f, []);
  assert.equal(first.status, 0, first.stderr);
  const targetRuntime = path.join(fs.realpathSync.native(f.target), RUNTIME_PATH);
  const edits = {
    'dependencies.cjs': '// inert dependency module drift\n',
    'package.json': '{"name":"inert-target-package"}\n',
    'package-lock.json': '{"name":"inert-target-lock"}\n',
    'bootstrap.js': '// inert bootstrap drift\n',
  };
  for (const file of Object.keys(edits)) assert.deepEqual(fs.readFileSync(path.join(targetRuntime, file)), releaseBytes(file));
  const stub = path.join(f.root, 'preload.cjs');
  write(stub, `const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');
const targetRuntime = ${JSON.stringify(targetRuntime)};
const load = Module._load;
Module._load = function (request, ...args) {
  if (path.isAbsolute(request) && request.startsWith(targetRuntime + path.sep)) throw new Error('unexpected target module import');
  return load.call(this, request, ...args);
};
const run = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (command === 'pi' && args[0] === '--version') {
    for (const [file, value] of Object.entries(${JSON.stringify(edits)})) fs.writeFileSync(path.join(targetRuntime, file), value);
    return { status: 0, stdout: '1.10.0' };
  }
  if (command === 'claude' && args[0] === '--version') return { status: 0, stdout: '2.1.304' };
  if (['npm', 'npm.cmd'].includes(command) && args[0] === 'ci') return { status: 0 };
  return run(command, args, options);
};\n`);
  const result = spawnSync(process.execPath, [path.join(__dirname, 'agent-brain.js'), 'pull', '--langfuse', '--target', f.target], {
    encoding: 'utf8', env: { ...process.env, HOME: f.home, USERPROFILE: f.home, PI_CODING_AGENT_DIR: f.options.agentDir,
      CLAUDE_CONFIG_DIR: f.options.claudeDir, NODE_OPTIONS: `--require=${stub}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Brain tracing:.*metadata-only/);
  const state = json(path.join(f.target, '.agent-brain/install-state.json'));
  for (const file of Object.keys(edits)) {
    const installed = fs.readFileSync(path.join(targetRuntime, file));
    assert.deepEqual(installed, releaseBytes(file));
    const sha256 = createHash('sha256').update(installed).digest('hex');
    assert.equal(state.files.find(item => item.path === `${RUNTIME_PATH}/${file}`).sha256, sha256);
  }
  const cache = dependencyCacheDir({ home: f.home });
  for (const file of ['package.json', 'package-lock.json']) assert.deepEqual(fs.readFileSync(path.join(cache, file)), releaseBytes(file));
  assert.deepEqual(fs.readFileSync(path.join(f.home, '.cache/agent-brain/bootstrap/bootstrap.js')), releaseBytes('bootstrap.js'));
});

test('pull refuses to attest a managed file that no longer matches at the state write', t => {
  const { pullInstall } = require('./lib/pull-install');
  const f = fixture(t);
  pullInstall({ target: f.target });
  const target = fs.realpathSync.native(f.target);
  const file = path.join(target, RUNTIME_PATH, 'package-lock.json');
  const state = path.join(target, '.agent-brain/install-state.json');
  const bytes = fs.readFileSync(state), mtime = fs.statSync(state).mtimeMs;
  const read = fs.readFileSync;
  let observations = 0;
  t.mock.method(fs, 'readFileSync', (filePath, ...args) => {
    if (filePath === file && ++observations > 1) return Buffer.from('inert changed managed bytes');
    return read(filePath, ...args);
  });
  assert.throws(() => pullInstall({ target }), error => error.code === 'PULL_CONFLICT' && /before writing install state/.test(error.message));
  assert.equal(observations, 2);
  assert.deepEqual(fs.readFileSync(state), bytes);
  assert.equal(fs.statSync(state).mtimeMs, mtime);
});

test('the effective Pi profile is checked and pinned for target-relative and tilde overrides', t => {
  for (const override of ['profiles/pi', '~/profiles/pi']) {
    const f = fixture(t);
    const installer = path.join(f.root, 'installer');
    const effective = path.join(override.startsWith('~') ? f.home : f.target, 'profiles/pi');
    const wrong = path.join(installer, override);
    const other = path.join(f.root, 'unselected-profile');
    const profile = path.join(effective, 'settings.json');
    const log = path.join(f.root, 'calls.jsonl'), preload = path.join(f.root, 'stub.cjs');
    write(path.join(wrong, 'settings.json'), { theme: 'decoy' });
    write(path.join(other, 'settings.json'), { theme: 'unselected' });
    write(preload, `const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const run = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (command === 'pi') {
    const agentDir = options.env?.PI_CODING_AGENT_DIR;
    fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([args[0], options.cwd, agentDir, args[1]]) + '\\n');
    if (args[0] === '--version') process.env.PI_CODING_AGENT_DIR = process.env.FIXTURE_OTHER;
    if (args[0] === 'remove') fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [] }));
    if (args[0] === 'install' && !process.env.FIXTURE_BAD_RESULT) {
      fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [path.relative(agentDir, args[1])] }));
    }
    return { status: 0, stdout: '1.10.0' };
  }
  if (command === 'claude') return { status: 0, stdout: '2.1.304' };
  if (['npm', 'npm.cmd'].includes(command)) return { status: 0, stdout: '' };
  return run(command, args, options);
};\n`);
    const pull = (profileOverride = override, badResult = '', flags = ['--worktree-bootstrap']) => spawnSync(process.execPath,
      [path.join(__dirname, 'agent-brain.js'), 'pull', '--target', f.target, '--langfuse', ...flags], {
        cwd: installer, encoding: 'utf8', env: { ...process.env, HOME: f.home, USERPROFILE: f.home,
          CLAUDE_CONFIG_DIR: f.options.claudeDir, PI_CODING_AGENT_DIR: profileOverride,
          NODE_OPTIONS: `--require=${preload}`, FIXTURE_OTHER: other, FIXTURE_LOG: log, FIXTURE_BAD_RESULT: badResult },
      });
    write(profile, { extensions: ['/fixture/@langfuse/pi-observability-plugin/inert.js'] });
    const conflict = pull();
    assert.equal(conflict.status, 2, `${override}: ${conflict.stderr}`);
    assert.match(conflict.stderr, /direct legacy Pi Langfuse extension conflicts/);
    assert.doesNotMatch(conflict.stdout, /Brain tracing:|Known legacy project exporter declarations were reconciled/);
    assert.equal(fs.existsSync(markerPath(f.target)), false);
    assert.equal(fs.existsSync(log), false, 'the effective profile is validated before the version probe');

    const ambiguous = pull('~someone/profiles/pi');
    assert.equal(ambiguous.status, 2, ambiguous.stderr);
    assert.match(ambiguous.stderr, /Ambiguous PI_CODING_AGENT_DIR/);
    assert.equal(fs.existsSync(markerPath(f.target)), false);

    write(profile, { packages: [LEGACY_PI_PACKAGE] });
    const profileBefore = fs.readFileSync(profile);
    for (const flags of [['--dry-run'], []]) {
      const plain = pull(override, '', flags);
      assert.equal(plain.status, 2, plain.stderr);
      assert.match(plain.stderr, /Cannot verify suppression of the legacy Pi Langfuse exporter/);
      assert.equal(fs.existsSync(log), false);
      assert.equal(fs.existsSync(path.join(f.target, '.agent-brain')), false);
      assert.equal(fs.existsSync(path.join(f.target, '.pi/settings.json')), false);
      assert.deepEqual(fs.readFileSync(profile), profileBefore);
    }
    const inconsistent = pull(override, '1');
    assert.equal(inconsistent.status, 2, inconsistent.stderr);
    assert.match(inconsistent.stderr, /Pi profile did not verify an enabled tracing bootstrap/);
    assert.doesNotMatch(inconsistent.stdout, /Brain tracing:|Known legacy project exporter declarations were reconciled/);
    assert.deepEqual(json(profile), { packages: [] });
    fs.unlinkSync(log);
    write(profile, { packages: [LEGACY_PI_PACKAGE] }); // Start the successful fixture from the original package selection.
    const stable = pull();
    assert.equal(stable.status, 0, `${override}: ${stable.stderr}`);
    assert.match(stable.stdout, /Brain tracing:.*metadata-only/);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(([arg]) => arg), ['--version', 'remove', 'install']);
    for (const [, cwd, dir] of calls) {
      assert.equal(cwd, fs.realpathSync.native(f.target));
      // Pull canonicalizes its target; on macOS the fixture's temporary path may have an /var alias.
      assert.equal(fs.realpathSync.native(dir), fs.realpathSync.native(effective));
      assert.ok(path.isAbsolute(dir));
    }
    assert.equal(calls[0][2], calls[1][2]);
    assert.equal(calls[1][2], calls[2][2]);
    assert.equal(calls[1][3], LEGACY_PI_PACKAGE);
    assert.deepEqual(json(path.join(f.target, '.pi/settings.json')).packages, []);
    assert.deepEqual(json(path.join(wrong, 'settings.json')), { theme: 'decoy' });
    assert.deepEqual(json(path.join(other, 'settings.json')), { theme: 'unselected' });
  }
});

test('explicit full-content writes complete consent, retains it on reinstall and changes no permission/global settings', t => {
  const f = fixture(t); runtime(f.target); const calls = [], run = runner(calls);
  const globalPi = { defaultProjectTrust: 'always', packages: ['npm:unrelated'] };
  const globalClaude = { permissions: { allow: ['Read'] }, env: { KEEP: 'unchanged' } };
  const local = { permissions: { allow: ['Bash(printf *)'] }, env: { PRIVATE: 'SYNTHETIC_NO_COPY' } };
  write(path.join(f.options.agentDir, 'settings.json'), globalPi);
  write(path.join(f.options.claudeDir, 'settings.json'), globalClaude);
  write(path.join(f.target, '.claude/settings.local.json'), local);
  write(path.join(f.target, '.claude/settings.json'), { permissions: { allow: ['Read'] } });
  write(path.join(f.home, '.config/agent-brain/langfuse.json'), { secretKey: 'SYNTHETIC_NO_COPY' });
  write(path.join(f.target, '.env'), 'PRIVATE=SYNTHETIC_NO_COPY\n');
  installLangfuse(f.target, run, f.options);
  const nativeFiles = ['.pi/settings.json', '.claude/settings.json', '.claude/settings.local.json'];
  const before = nativeFiles.map(file => fs.readFileSync(path.join(f.target, file), 'utf8'));
  const message = installLangfuse(f.target, run, { ...f.options, captureMode: 'full-content' });
  assert.match(message, /full-content/); assert.match(message, /PII/); assert.match(message, /best effort/); assert.match(message, /durable/);
  assert.doesNotMatch(message, /SYNTHETIC_NO_COPY/);
  assert.deepEqual(json(markerPath(f.target)), { ...FULL, runtime: RUNTIME_PATH });
  assert.deepEqual(findCapturePolicySync(f.target), FULL, 'real discovery reads the installed marker');
  const first = fs.readFileSync(markerPath(f.target), 'utf8');
  installLangfuse(f.target, run, f.options);
  installLangfuse(f.target, run, { ...f.options, captureMode: 'full-content' });
  assert.equal(fs.readFileSync(markerPath(f.target), 'utf8'), first);
  assert.deepEqual(nativeFiles.map(file => fs.readFileSync(path.join(f.target, file), 'utf8')), before, 'only consent changes, not native permissions/hooks/extensions');
  assert.deepEqual(json(path.join(f.options.agentDir, 'settings.json')), globalPi);
  assert.deepEqual(json(path.join(f.options.claudeDir, 'settings.json')), globalClaude);
  assert.equal(fs.readFileSync(path.join(f.target, '.env'), 'utf8'), 'PRIVATE=SYNTHETIC_NO_COPY\n');
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
  for (const file of [...walk(path.join(f.home, '.cache')), ...walk(path.join(f.target, '.agent-brain'))]) {
    assert.ok(!fs.readFileSync(file, 'utf8').includes('SYNTHETIC_NO_COPY'), 'no secret copy into cache/managed runtime/marker');
  }
  assert.equal(calls.filter(([cmd]) => cmd === 'npm').length, 1);
  assert.ok(!calls.some(([cmd]) => cmd === 'pi'), 'full-content must not implicitly register a user package');
});

test('metadata schema stays frozen, explicit downgrade removes full consent and disabled marker stays disabled', t => {
  const f = fixture(t); runtime(f.target); const run = runner();
  installLangfuse(f.target, run, f.options);
  assert.deepEqual(json(markerPath(f.target)), { ...META, runtime: RUNTIME_PATH });
  installLangfuse(f.target, run, { ...f.options, captureMode: 'full-content' });
  installLangfuse(f.target, run, { ...f.options, captureMode: 'metadata-only' });
  assert.deepEqual(json(markerPath(f.target)), { ...META, runtime: RUNTIME_PATH });
  for (const policy of [META, FULL]) {
    write(markerPath(f.target), { ...policy, enabled: false });
    for (const captureMode of [undefined, 'full-content', 'metadata-only']) {
      const message = installLangfuse(f.target, run, { ...f.options, captureMode });
      assert.equal(json(markerPath(f.target)).enabled, false);
      assert.match(message, /disabled.*refusal preserved/);
      assert.equal(findCapturePolicySync(f.target), null);
      assert.equal(isTracingAllowed({ cwd: f.target, isProjectTrusted: () => true }, { perRun: true }), false);
    }
  }
  write(markerPath(f.target), { ...FULL, runtime: 'runtime/langfuse' });
  assert.deepEqual(planLangfuseMarker(f.target), { ...FULL, runtime: 'runtime/langfuse' }, 'keep native source selection');
});

test('invalid modes and marker controls fail before cache/native writes or CLI calls', t => {
  for (const captureMode of ['', null, 'full', 'FULL-CONTENT', 'full-content\n', { mode: 'full-content' }]) {
    const f = fixture(t); runtime(f.target);
    assert.throws(() => installLangfuse(f.target, () => assert.fail('no runner call'), { ...f.options, captureMode }), /Invalid capture mode/);
    assert.ok(!fs.existsSync(path.join(f.home, '.cache')));
    assert.ok(!fs.existsSync(path.join(f.target, '.pi')));
    assert.ok(!fs.existsSync(markerPath(f.target)));
  }
  const invalid = [{}, { ...META, captureMode: 'full-content' }, { ...FULL, schema: 3 }, { ...FULL, enabled: 'true' },
    { ...FULL, pii: 'redact' }, { ...FULL, durableRetry: false }, { ...FULL, runtime: '../outside' }, { ...FULL, unknownControl: true }];
  for (const key of Object.keys(FULL)) { const missing = { ...FULL }; delete missing[key]; invalid.push(missing); }
  for (const marker of invalid) {
    const f = fixture(t); runtime(f.target); write(markerPath(f.target), marker);
    const previous = fs.readFileSync(markerPath(f.target), 'utf8');
    const noRun = () => assert.fail('no CLI/install before validation');
    assert.throws(() => preflightLangfuse(f.target, noRun, f.options), /tracing marker/);
    assert.throws(() => installLangfuse(f.target, noRun, { ...f.options, captureMode: 'full-content' }), /tracing marker/);
    assert.equal(fs.readFileSync(markerPath(f.target), 'utf8'), previous);
    assert.ok(!fs.existsSync(path.join(f.home, '.cache')));
    assert.ok(!fs.existsSync(path.join(f.target, '.pi')));
    const result = cli(f, ['--langfuse', '--dry-run']);
    assert.equal(result.status, 2); assert.match(result.stderr, /tracing marker/);
    assert.ok(!fs.existsSync(path.join(f.target, 'AGENTS.md')), 'no asset pull before marker validation');
  }
});

test('CLI capture-mode controls reject invalid/missing/duplicate/unscoped input before any writes', t => {
  for (const args of [['--capture-mode', 'full-content'], ['--langfuse', '--capture-mode'],
    ['--langfuse', '--capture-mode', 'FULL-CONTENT'], ['--langfuse', '--capture-mode', 'full-content\n'],
    ['--langfuse', '--capture-mode', 'full-content', '--capture-mode', 'metadata-only']]) {
    const f = fixture(t), result = cli(f, args);
    assert.equal(result.status, 2, JSON.stringify(args)); assert.match(result.stderr, /capture-mode/);
    assert.deepEqual(fs.readdirSync(f.target), []); assert.deepEqual(fs.readdirSync(f.home), []);
  }
});

test('full-content dry-run reports consent without writes and omission reports existing policy honestly', t => {
  const f = fixture(t);
  const explicit = cli(f, ['--langfuse', '--capture-mode', 'full-content', '--dry-run']);
  assert.equal(explicit.status, 0, explicit.stderr); assert.match(explicit.stdout, /full-content/);
  assert.match(explicit.stdout, /PII/); assert.match(explicit.stdout, /best-effort/); assert.match(explicit.stdout, /durable/);
  assert.deepEqual(fs.readdirSync(f.target), []); assert.deepEqual(fs.readdirSync(f.home), []);
  write(markerPath(f.target), FULL);
  const retained = cli(f, ['--langfuse', '--dry-run']);
  assert.equal(retained.status, 0, retained.stderr); assert.match(retained.stdout, /full-content/);
  assert.deepEqual(json(markerPath(f.target)), FULL);
  write(markerPath(f.target), { ...FULL, enabled: false });
  const disabled = cli(f, ['--langfuse', '--dry-run']);
  assert.equal(disabled.status, 0, disabled.stderr); assert.match(disabled.stdout, /disabled.*refusal preserved/);
  assert.equal(json(markerPath(f.target)).enabled, false);
});

test('ordinary pull preserves full-content declarations, native discovery layout and unrelated settings', t => {
  const { pullInstall } = require('./lib/pull-install');
  const f = fixture(t);
  pullInstall({ target: f.target });
  installLangfuse(f.target, runner(), { ...f.options, captureMode: 'full-content' });
  const files = ['.pi/settings.json', '.claude/settings.json', '.agent-brain/tracing.json'];
  const before = files.map(file => fs.readFileSync(path.join(f.target, file), 'utf8'));
  pullInstall({ target: f.target });
  assert.deepEqual(files.map(file => fs.readFileSync(path.join(f.target, file), 'utf8')), before);
  assert.deepEqual(findCapturePolicySync(f.target), FULL);
  assert.deepEqual(fs.readFileSync(path.join(f.target, '.agents/skills/coding-standards/SKILL.md')), fs.readFileSync(path.join(__dirname, '../skills/coding-standards/SKILL.md')));
  assert.deepEqual(fs.readFileSync(path.join(f.target, '.claude/skills/coding-standards/SKILL.md')), fs.readFileSync(path.join(__dirname, '../skills/coding-standards/SKILL.md')));
  for (const dir of ['.pi/skills', '.hermes/skills', '.gemini/skills', '.codex/skills']) assert.ok(!fs.existsSync(path.join(f.target, dir)), dir);
});

test('context status uses real current full/metadata/disabled policy, never stored content or an old grant', t => {
  const { createFlow } = require('../runtime/langfuse/flow.cjs');
  const { runContext } = require('../runtime/langfuse/context-cli.cjs');
  const f = fixture(t); runtime(f.target); fs.mkdirSync(path.join(f.target, '.git'));
  write(markerPath(f.target), FULL);
  const env = {}, flow = createFlow({ cwd: f.target, stateDir: path.join(f.root, 'state'), env });
  const run = flow.begin({ cwd: f.target, nativeSessionId: '550e8400-e29b-41d4-a716-446655440000' });
  const { nonce } = flow.createToolLaunch(run);
  const status = () => runContext(['--actor', nonce, 'status'], { cwd: f.target, flow, env });
  for (const policy of [FULL, META, { ...FULL, enabled: false }, { ...FULL, pii: 'redact' }]) {
    write(markerPath(f.target), policy);
    const expected = policy.enabled && policy.pii !== 'redact' ? policy : null;
    assert.equal(status().captureMode, expected?.captureMode || 'disabled');
    assert.deepEqual(status().capturePolicy, expected);
  }
  write(markerPath(f.target), FULL);
  for (const key of ['BRAIN_TRACING_ENABLED', 'LANGFUSE_TRACING_ENABLED']) {
    env[key] = 'false'; assert.equal(status().captureMode, 'disabled'); assert.equal(status().capturePolicy, null); delete env[key];
  }
  assert.equal(isTracingAllowed({ cwd: f.target, isProjectTrusted: () => false }), false);
  fs.unlinkSync(markerPath(f.target));
  assert.equal(status().captureMode, 'metadata-only', 'old absent-marker per-run flag is not full consent');
  assert.deepEqual(status().capturePolicy, META);
  assert.ok(!Object.hasOwn(status(), 'content'));
});
