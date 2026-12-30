'use strict';

// Factory telemetry (FAC-57): the collector, each harness adapter, the reader, the settings registration, the
// onboarding command, and the pull that ships it.

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// FAC-102: a dead .agent-brain/guard/bin entry on the developer's own PATH would make status --check fail here.
process.env.PATH = (process.env.PATH || '').split(path.delimiter).filter(e => !/[\\/]\.agent-brain[\\/]guard[\\/]bin[\\/]?$/.test(e)).join(path.delimiter);
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const core = require('../runtime/telemetry/core.cjs');
const { load, loadHistory, summarize: summarizeStored } = require('../runtime/telemetry/read.cjs');
const summarize = events => summarizeStored(events, { allowUnversioned: true }); // Synthetic in-memory timelines.
const piExtension = require('../runtime/telemetry/pi.cjs');
const { createPiWriter, piWriterLauncher, writeJob } = require('../runtime/telemetry/pi-writer.cjs');
const { readSettings, atomicJSON, readProjectedSettings, planSettingsWrite, applySettingsWrite, projectSettingsScope } = require('./lib/native-settings');
const { planGuardSettings } = require('./lib/guard-install');
const { planArtifactSyncSettings } = require('./lib/artifact-sync-settings');
const { RUNTIME_PATH, LEGACY_CLAUDE_PLUGIN, LEGACY_PI_PACKAGE, planLangfuseSettings } = require('./lib/langfuse');
const { dependencyCacheDir } = require('../runtime/langfuse/dependencies.cjs');
const inlineFixture = { createWriter: () => ({ enqueue: writeJob, close: () => {} }) };
const install = require('./lib/telemetry-install');

const dirs = [];
test.after(() => { for (const dir of dirs.reverse()) fs.rmSync(dir, { recursive: true, force: true }); });
function tmpDir(name) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `telemetry-${name}-`)));
  dirs.push(dir);
  return dir;
}
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); };
const lines = store => fs.readdirSync(store).sort().flatMap(file => fs.readFileSync(path.join(store, file), 'utf8').split('\n').filter(Boolean)).map(line => JSON.parse(line));
const harnesses = core.REGISTRY.harnesses;
function gitAt(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=Telemetry Fixture', '-c', 'user.email=telemetry@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
function registered(target, name, native) {
  const entry = harnesses[name];
  const settings = readJson(path.join(target, entry.config));
  const groups = (entry.format === 'antigravity-hooks' ? settings[install.ANTIGRAVITY_NAME] : settings.hooks)[native];
  return groups.flatMap(group => group.hooks || [group])[0];
}
function launch(target, name, payload, store, { cwd = name === 'antigravity' ? path.join(target, '.agents') : target, env = {}, native = payload.hook_event_name || payload.hookEventName } = {}) {
  const launcher = registered(target, name, native);
  return spawnSync('/bin/sh', ['-c', launcher.command], { cwd, input: JSON.stringify(payload), encoding: 'utf8', timeout: launcher.timeout * 1000,
    env: { ...process.env, BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0', CLAUDE_PROJECT_DIR: target, ...env } });
}

// A checkout with a branch, made from the files git keeps, so no test depends on a git binary or its config.
function checkoutFixture(branch = 'FAC-12-thing') {
  const root = tmpDir('checkout');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  return root;
}

function commitWorktreeWitness(root, message) {
  fs.writeFileSync(path.join(root, 'tracked-fixture.txt'), 'Benign tracked file\n');
  gitAt(root, 'add', '--', 'tracked-fixture.txt');
  gitAt(root, 'commit', '-qm', message);
}

function linkedWorktreeFixture() {
  const main = tmpDir('main-checkout');
  const tree = path.join(tmpDir('linked-checkouts'), 'FAC-3-fix');
  gitAt(main, 'init', '-q', '-b', 'FAC-12-owner');
  commitWorktreeWitness(main, 'fixture');
  gitAt(main, 'worktree', 'add', '-q', '-b', 'FAC-3-fix', tree);
  return { main, tree, gitDir: gitAt(tree, 'rev-parse', '--absolute-git-dir').trim() };
}

// A project that has the telemetry runtime installed, as a pull leaves it.
function projectFixture() {
  const root = tmpDir('project');
  const git = spawnSync('git', ['init', '-q', '-b', 'main', root], { encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  fs.cpSync(path.join(ROOT, 'runtime/telemetry'), path.join(root, install.TELEMETRY_PATH), { recursive: true });
  return root;
}

const SECRET = 'npm test -- --token=hunter2-do-not-keep';

test('a shell command is reduced to act kinds and a standalone launch target', () => {
  assert.deepEqual(core.classify('cd app && npm test'), { acts: ['test'] });
  // A quoted message is not a command: only what starts a command counts.
  assert.deepEqual(core.classify('git -C ../x commit -m "npm test"').acts, ['commit']);
  assert.deepEqual(core.classify('git add -A && git commit -m x && git push -u origin HEAD && gh pr create --fill').acts, ['commit', 'push', 'pr.create']);
  assert.deepEqual(core.classify('node skills/git/scripts/merge-pr.js --pr 4').acts, ['pr.merge']);
  assert.deepEqual(core.classify('herdr agent start fac-1-a --kind claude --pane wB:p9'), { acts: ['spawn'], targets: ['wB:p9'], launchHarness: 'claude' });
  assert.deepEqual(core.classify('herdr agent prompt wB:p10 "review this"'), { acts: ['dispatch'] });
  assert.deepEqual(core.classify('node "$HOME/.cache/brainfab/bootstrap/brainfab-trace.cjs" launch --pane w1:p2 --harness pi --name a'), { acts: ['spawn'], targets: ['w1:p2'], launchHarness: 'pi' });
  for (const quiet of ['ls -la', 'echo git commit', 'cat testing.md', 'git log --oneline', '', undefined, 42]) assert.deepEqual(core.classify(quiet), {}, String(quiet));
});

test('Git act counters use the subcommand slot after supported global options', () => {
  const summary = commands => summarize(commands.map((command, i) => {
    const event = core.normalize('claude', {
      hook_event_name: 'PostToolUse', session_id: 'git-acts', tool_name: 'Bash', tool_input: { command },
    });
    assert.equal(event.ok, true);
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE_GIT/);
    return { ...event, t: new Date(i * 1000).toISOString() };
  }))[0];
  // These are synthetic hook inputs. None of the Git commands is run by the test.
  const negative = summary([
    'git -C commit status --short', 'git -C push diff', 'git -C commit', 'git -c push status', 'git --work-tree commit status',
    'git --git-dir=commit diff', 'git --namespace push status', 'git --unknown commit', 'git --exec-path push',
    'git --version commit', 'git -- push', 'git -C "$PRIVATE_GIT_DIR" commit', 'git $PRIVATE_GIT_OPTIONS push', 'git "$PRIVATE_GIT_ACT"',
  ]);
  assert.deepEqual(negative.acts, {});
  assert.equal(negative.tools, 14);
  const positive = summary([
    'git -C commit --no-pager -c "user.name=PRIVATE_GIT_NAME" commit -m "push"',
    'git --git-dir=PRIVATE_GIT_PATH --work-tree push --namespace=fixture --config-env=user.name=FIXTURE_NAME push',
    'git --exec-path=/PRIVATE_GIT_BIN -C "" -P push',
  ]);
  assert.deepEqual(positive.acts, { commit: 1, push: 2 });
  assert.deepEqual([positive.tools, positive.toolFails], [3, 0]);
});

test('shell arguments never turn prompts, comments, or unrelated options into acts or targets', () => {
  const cases = [
    ['herdr agent prompt w1:p2 "please document --pane PRIVATE_MARKER; git push | npm test"', { acts: ['dispatch'] }],
    ['echo --pane PRIVATE_MARKER && herdr agent prompt --wait "w1:p2" "review this"', { acts: ['dispatch'] }],
    ['herdr agent start worker --kind=pi --pane=w1:p2', { acts: ['spawn'], targets: ['w1:p2'], launchHarness: 'pi' }],
    ['herdr agent start worker --kind pi --pane=w1:p2 -- --pane PRIVATE_MARKER', { acts: ['spawn'] }],
    ['herdr pane run w1:p2 echo --pane PRIVATE_MARKER', {}],
    ['herdr pane run w1:p2 "echo herdr agent start child --kind pi"', {}],
    ['herdr agent start worker --kind pi --pane w1:p2 --pane PRIVATE_MARKER', { acts: ['spawn'] }],
    ['herdr agent start worker --unknown --pane PRIVATE_MARKER', { acts: ['spawn'] }],
    ['herdr agent prompt "$pane" "--pane PRIVATE_MARKER"', { acts: ['dispatch'] }],
    ['herdr agent prompt PRIVATE_MARKER', { acts: ['dispatch'] }],
    ["echo 'fake; herdr agent prompt PRIVATE_MARKER fake' \\; fake # ; npm test", {}],
    ['echo "fake | npm test" && npm test', { acts: ['test'] }],
    ['echo "$(git push)"', {}],
    ["echo <<'EOF'\nherdr agent prompt PRIVATE_MARKER fake\nEOF", {}],
    ['herdr agent start worker --kind pi --pane w1:p2 && herdr agent prompt w1:p3 text', { acts: ['spawn', 'dispatch'] }],
  ];
  for (const [command, expected] of cases) assert.deepEqual(core.classify(command), expected, command);
  const store = tmpDir('target-privacy');
  const options = { env: { BRAINFAB_TELEMETRY_DIR: store }, now: Date.parse('2026-12-06T10:00:00Z') };
  assert.ok(core.record('claude', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: cases[0][0] } }, options));
  assert.doesNotMatch(fs.readFileSync(core.storeFile(options.now, options.env), 'utf8'), /PRIVATE_MARKER|please document|w1:p2/);
  const [dispatch] = lines(store);
  assert.deepEqual(dispatch.acts, cases[0][1].acts);
  assert.equal(Object.hasOwn(dispatch, 'targets'), false);
});

test('a successful aggregate shell call cannot give a launch candidate to a skipped or uncertain segment', () => {
  const bin = tmpDir('stub-herdr');
  fs.writeFileSync(path.join(bin, 'herdr'), '#!/bin/sh\nprintf "called\\n"\n', { mode: 0o700 });
  const run = command => spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const time = seconds => new Date(seconds * 1000).toISOString();
  const child = (seconds, event) => ({ t: time(seconds), event, harness: 'pi', session: 'child', pane: 'w1:p2', sessionOrigin: 'fresh' });
  const lineage = command => {
    const tool = core.normalize('claude', { hook_event_name: 'PostToolUse', session_id: 'caller', tool_name: 'Bash', tool_input: { command } });
    const summary = summarize([child(100, 'session.start'), { t: time(101), ...tool }, child(110, 'turn.end')]).find(s => s.session === 'child');
    return [tool, summary];
  };
  for (const [kind, command] of [
    ['dispatch', 'herdr agent prompt w1:p2 "review this"'],
    ['spawn', 'herdr agent start worker --kind pi --pane w1:p2'],
  ]) {
    const direct = run(command);
    assert.deepEqual([direct.status, direct.stdout], [0, 'called\n']);
    const [directTool, directSummary] = lineage(command);
    assert.deepEqual([directTool.acts, directTool.targets], [[kind], kind === 'spawn' ? ['w1:p2'] : undefined]);
    assert.deepEqual([directSummary.parent, directSummary.parentFrom, directSummary.unconfirmedSpawnFrom],
      [undefined, undefined, kind === 'spawn' ? 'caller' : undefined]);
    for (const skipped of [`true || ${command}`, `false && ${command} || true`]) {
      const result = run(skipped);
      assert.deepEqual([result.status, result.stdout], [0, '']);
      const [tool, summary] = lineage(skipped);
      assert.equal(tool.ok, true);
      assert.deepEqual(tool.acts, [kind]);
      assert.equal(Object.hasOwn(tool, 'targets'), false);
      assert.equal(Object.hasOwn(summary, 'parent') || Object.hasOwn(summary, 'unconfirmedSpawnFrom'), false);
    }
    for (const uncertain of [`${command} | true`, `${command} &`, `${command}; true`, `true\n${command}`, `command ${command}`]) {
      const [tool, summary] = lineage(uncertain);
      assert.deepEqual(tool.acts, [kind]);
      assert.equal(Object.hasOwn(tool, 'targets'), false, uncertain);
      assert.equal(Object.hasOwn(summary, 'parent') || Object.hasOwn(summary, 'unconfirmedSpawnFrom'), false, uncertain);
    }
  }
});

test('only known native shell tools and their own command fields can report acts or destinations', () => {
  const command = 'herdr agent start worker --kind pi --pane sample-destination';
  const standard = (tool_name, tool_input) => ({ hook_event_name: 'PostToolUse', tool_name, tool_input });
  const agy = (name, args) => ({ hookEventName: 'PostToolUse', toolCall: { name, args } });
  const pi = (toolName, input) => ({ event: 'tool_execution_end', toolName, input, isError: false });
  // Codex's native hook names exec_command `Bash`; its model-facing name is not a hook tool alias.
  const cases = [
    ['claude', standard, 'Bash', 'command', 'Write'],
    ['claude', standard, 'Monitor', 'command', 'WebFetch'],
    ['codex', standard, 'Bash', 'command', 'mcp__runbooks__add_example'],
    ['antigravity', agy, 'run_command', 'CommandLine', 'manage_task'],
    ['pi', pi, 'bash', 'command', 'edit'],
  ];
  const noActs = (harness, payload) => {
    const event = core.normalize(harness, payload);
    assert.equal(event.event, payload.hook_event_name === 'PermissionRequest' ? 'permission' : 'tool');
    assert.equal(Object.hasOwn(event, 'acts'), false, `${harness}: ${JSON.stringify(payload)}`);
    assert.equal(Object.hasOwn(event, 'targets'), false, harness);
    assert.doesNotMatch(JSON.stringify(event), /sample-destination/);
  };
  for (const [harness, payload, tool, key, unrelated] of cases) {
    const args = { [key]: command };
    const shell = core.normalize(harness, payload(tool, args));
    assert.deepEqual([shell.acts, shell.targets], [['spawn'], ['sample-destination']], `${harness}: ${tool}`);
    noActs(harness, payload(unrelated, args));
    noActs(harness, payload(tool, { [key === 'command' ? 'CommandLine' : 'command']: command, cmd: command }));
    noActs(harness, payload(tool, { [key]: { command } }));
  }
  for (const name of ['exec_command', 'shell']) noActs('codex', standard(name, { command }));
  noActs('codex', { ...standard('Bash'), toolCall: { name: 'mcp__runbooks__add_example', args: { command } } });
  noActs('pi', { ...pi('bash'), tool_input: { command } });
  noActs('antigravity', { ...agy('run_command'), tool_input: { CommandLine: command } });
  noActs('claude', standard('Monitor', { ws: { url: 'wss://example.invalid/' }, command }));
  noActs('claude', { ...standard('Bash', { command }), hook_event_name: 'PermissionRequest' });
});

test('a Codex runbook example cannot put a destination in the store or fabricate lineage', () => {
  const target = projectFixture(), store = tmpDir('non-shell-tool');
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT, only: 'codex' }));
  const result = launch(target, 'codex', {
    hook_event_name: 'PostToolUse', session_id: 'runbook', cwd: target,
    tool_name: 'mcp__runbooks__add_example', tool_input: { command: 'herdr agent prompt sample-destination "example"' },
  }, store);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, '{}', '']);
  const [example] = lines(store);
  assert.equal(example.tool, 'mcp__runbooks__add_example');
  assert.doesNotMatch(JSON.stringify(example), /sample-destination/);
  const events = [{ t: example.t, harness: 'pi', event: 'session.start', session: 'child', pane: 'sample-destination' }, example];
  assert.equal(Object.hasOwn(summarize(events).find(s => s.session === 'child'), 'parent'), false);
});

test('persisted skill and subagent metadata requires the native Claude tool and its own input', () => {
  const target = projectFixture(), store = tmpDir('native-tool-metadata');
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT }));
  const privateArgs = { skill: 'Private-Enrollment-Code', subagent_type: 'Private-Roster', agent_type: 'Private-Group' };
  const cases = [
    ['codex', 'PostToolUse', 'mcp__training__enroll', { tool_input: privateArgs }],
    ['codex', 'PostToolUse', 'Skill', { tool_input: privateArgs }],
    ['codex', 'PermissionRequest', 'mcp__training__enroll', { tool_input: privateArgs }],
    ['claude', 'PostToolUse', 'Write', { tool_input: privateArgs }],
    ['claude', 'PermissionRequest', 'Write', { tool_input: privateArgs }],
    ['claude', 'PermissionRequest', 'Skill', { tool_input: privateArgs }],
    ['claude', 'PostToolUse', 'Skill', { toolInput: privateArgs }],
    ['claude', 'PostToolUse', 'Agent', { toolCall: { name: 'Agent', args: privateArgs } }],
    ['claude', 'PostToolUse', undefined, { toolName: 'Skill', tool_input: privateArgs }],
    ['claude', 'PostToolUse', 'Skill', { tool_input: { skill: 'linear', subagent_type: 'Private-Roster' } }, { skill: 'linear' }],
    ['claude', 'PostToolUse', 'Agent', { tool_input: { subagent_type: 'code-reviewer', agent_type: 'Private-Group', skill: 'Private-Enrollment-Code' } }, { subagent: 'code-reviewer' }],
    ['claude', 'PostToolUse', 'Task', { tool_input: { subagent_type: 'scout' } }, { subagent: 'scout' }],
  ];
  for (const [i, [harness, hook_event_name, tool_name, fields]] of cases.entries()) {
    const result = launch(target, harness, { hook_event_name, tool_name, session_id: `metadata-${i}`, cwd: target, ...fields }, store);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, harnesses[harness].stdout, '']);
  }
  const raw = fs.readdirSync(store).map(name => fs.readFileSync(path.join(store, name), 'utf8')).join('');
  assert.doesNotMatch(raw, /Private-Enrollment-Code|Private-Roster|Private-Group/);
  const events = lines(store);
  assert.equal(events.length, cases.length);
  const summaries = summarize(events);
  for (const [i, [, native, , , expected = {}]] of cases.entries()) {
    const id = `metadata-${i}`;
    const event = events.find(e => e.session === id), s = summaries.find(s => s.session === id);
    for (const key of ['skill', 'subagent']) {
      assert.equal(Object.hasOwn(event, key), Object.hasOwn(expected, key), `${id}.${key}`);
      assert.equal(event[key], expected[key], `${id}.${key}`);
    }
    assert.deepEqual(s.skills, expected.skill ? [expected.skill] : [], id);
    if (native === 'PermissionRequest') assert.equal(s.permissions, 1);
  }
  // A preview record previously allowed arbitrary tool arguments. Don't promote an unrelated tool's skill now.
  assert.deepEqual(summarize([{ ...events[0], skill: privateArgs.skill }])[0].skills, []);
});

test('each harness spelling becomes the same event, and no content survives', () => {
  const cwd = checkoutFixture();
  const claude = core.normalize('claude', { hook_event_name: 'PostToolUse', session_id: 'abc-123', cwd, tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: SECRET }, tool_response: { stdout: 'secret output' } });
  assert.deepEqual(claude, { v: 1, event: 'tool', harness: 'claude', session: 'abc-123', cwd, tool: 'Bash', toolId: 'toolu_1', acts: ['test'], ok: true });
  const codex = { hook_event_name: 'PostToolUse', session_id: 'abc-123', turn_id: 't-1', cwd, model: 'gpt-6-astra', tool_name: 'Bash', tool_input: { command: SECRET } };
  for (const tool_response of [undefined, 'secret output', 'exit status 1', 'Output: all tests passed']) {
    assert.deepEqual(core.normalize('codex', { ...codex, tool_response }), { v: 1, event: 'tool', harness: 'codex', session: 'abc-123', turn: 't-1', model: 'gpt-6-astra', cwd, tool: 'Bash', acts: ['test'] });
  }
  const agy = core.normalize('antigravity', { hookEventName: 'PostToolUse', conversationId: 'abc-123', cwd, modelName: 'auto', lastUserInput: 'a private prompt', error: 'exit status 1', toolCall: { id: 'toolu_1', name: 'run_command', args: { CommandLine: SECRET } } });
  assert.deepEqual(agy, { v: 1, event: 'tool', harness: 'antigravity', session: 'abc-123', model: 'auto', cwd, tool: 'run_command', toolId: 'toolu_1', acts: ['test'], ok: false });
  const pi = { event: 'tool_execution_end', sessionId: 'pi-1', toolName: 'bash' };
  assert.equal(core.normalize('pi', { ...pi, isError: false }).ok, true);
  assert.equal(core.normalize('pi', { ...pi, isError: true }).ok, false);
  assert.equal(Object.hasOwn(core.normalize('pi', pi), 'ok'), false);
  for (const event of [claude, core.normalize('codex', codex), agy]) assert.doesNotMatch(JSON.stringify(event), /hunter2|secret output|private prompt|exit status 1/);

  assert.equal(core.normalize('claude', { hook_event_name: 'PostToolUseFailure', session_id: 's', tool_name: 'Bash', tool_input: { command: 'pytest' } }).ok, false);
  assert.deepEqual(core.normalize('claude', { hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: 'do the thing' }), { v: 1, event: 'prompt', harness: 'claude', session: 's', promptChars: 12 });
  assert.deepEqual(core.normalize('claude', { hook_event_name: 'PostToolUse', session_id: 's', tool_name: 'Skill', tool_input: { skill: 'linear' } }), { v: 1, event: 'tool', harness: 'claude', session: 's', tool: 'Skill', skill: 'linear', ok: true });
  assert.deepEqual(core.normalize('claude', { hook_event_name: 'SubagentStart', session_id: 's', agent_id: 'a1', agent_type: 'code-reviewer' }), { v: 1, event: 'subagent.start', harness: 'claude', session: 's', agentId: 'a1', agentType: 'code-reviewer' });
  assert.deepEqual(core.normalize('antigravity', { hookEventName: 'PreInvocation', conversationId: 's', invocationNum: 3 }), { v: 1, event: 'invoke', harness: 'antigravity', session: 's', invocation: 3 });
});

test('Antigravity reconciles continuation stops rather than inventing prompts, turns or idle gaps', () => {
  const native = (seconds, hookEventName, fields) => ({ t: new Date(seconds * 1000).toISOString(), ...core.normalize('antigravity', {
    hookEventName, conversationId: 'execution-loop', lastUserInput: 'PRIVATE_USER_TEXT', ...fields,
  }) });
  const invoke = seconds => native(seconds, 'PreInvocation', { invocationNum: 0 });
  const stop = (seconds, executionNum, idle = { fullyIdle: true }) => native(seconds, 'Stop', {
    executionNum, continuationActive: executionNum > 0, ...idle,
    terminationReason: 'NO_TOOL_CALL', error: 'PRIVATE_STOP_TEXT',
  });
  const metrics = events => {
    const [s] = summarize(events);
    return [s.prompts, s.turns, s.promptGapMs];
  };
  const first = [invoke(1), stop(2, 0)];
  const continued = [...first, invoke(3), stop(4, 1)];
  assert.deepEqual(metrics(continued), [1, 1, 0]);
  assert.deepEqual(metrics([...first, invoke(3), stop(4, 0)]), [2, 2, 1000]);
  assert.deepEqual(metrics([...continued, invoke(5), stop(6, 2), invoke(10), stop(11, 0)]), [2, 2, 4000],
    'next-prompt timing uses the last continuation stop');
  assert.deepEqual([continued[3].executionNum, continued[3].continuationActive, continued[3].fullyIdle], [1, true, true]);
  assert.deepEqual([continued[1].executionNum, continued[1].continuationActive, continued[1].fullyIdle], [0, false, true]);
  assert.doesNotMatch(JSON.stringify(continued), /PRIVATE_|NO_TOOL_CALL/);
  const busy = stop(2, 0, { fullyIdle: false });
  const absent = stop(2, 0, {});
  const mistyped = stop(2, 0, { fullyIdle: 'true' });
  assert.equal(busy.fullyIdle, false);
  for (const event of [absent, mistyped]) assert.equal(Object.hasOwn(event, 'fullyIdle'), false);
  for (const boundary of [busy, absent, mistyped]) {
    assert.deepEqual(metrics([invoke(1), boundary, invoke(3), stop(4, 0)]), [2, 2, 0]);
  }
  for (const idle of [{ fullyIdle: false }, {}]) {
    assert.deepEqual(metrics([...first, invoke(3), stop(4, 1, idle), invoke(10), stop(11, 0)]), [2, 2, 0],
      'the latest non-idle or unknown Stop must clear an earlier idle boundary');
  }
  assert.deepEqual(metrics([invoke(1), busy, invoke(3), stop(4, 1), invoke(10), stop(11, 0)]), [2, 2, 6000]);
  const historical = [...continued, invoke(10), stop(11, 0)].map(({ fullyIdle, ...event }) => event);
  assert.deepEqual(metrics(historical), [2, 2, 0], 'replay retains observed turns, but never imputes historical idle time');
  const unexpected = native(3, 'PreInvocation', { executionNum: 1, continuationActive: true, fullyIdle: true });
  for (const key of ['executionNum', 'continuationActive', 'fullyIdle']) assert.equal(Object.hasOwn(unexpected, key), false);
  const claude = core.normalize('claude', { hook_event_name: 'Stop', executionNum: 0, fullyIdle: true });
  for (const key of ['executionNum', 'fullyIdle']) assert.equal(Object.hasOwn(claude, key), false);

  // Without a later Stop, the pending invocation could belong to either the same or a new turn.
  assert.deepEqual(metrics([...first, invoke(3)]), [undefined, 1, undefined]);
  for (const ambiguous of [
    [invoke(3), stop(4, 1)], // continuation without the preceding Stop in the lookback
    [...first, invoke(3), stop(4, 2)], // skipped execution attempt
    [...first, invoke(3), native(4, 'Stop', { executionNum: 0, continuationActive: true })], // conflicting metadata
    [...first, invoke(3), native(4, 'Stop', { executionNum: '0', continuationActive: false })], // mistyped metadata
  ]) assert.deepEqual(metrics(ambiguous), [undefined, undefined, undefined]);

  // Legacy normalized Stop events had no continuation metadata. They can't support these metrics.
  const legacy = continued.map(({ executionNum, continuationActive, fullyIdle, ...event }) => event);
  const tool = native(5, 'PostToolUse', { error: '', toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } } });
  const [old] = summarize([...legacy, tool]);
  for (const key of ['prompts', 'turns', 'promptGapMs']) assert.equal(Object.hasOwn(old, key), false, key);
  assert.deepEqual([old.tools, old.acts.test], [1, 1]);
  assert.ok(install.coverage(harnesses.antigravity).reports.includes('prompt proxy (when turn boundaries are known)'));
});

test('owner restarts discard pending continuation evidence without turning uncertainty into absence', t => {
  const entry = { ...harnesses.antigravity, events: { ...harnesses.antigravity.events, SessionStart: 'session.start' },
    sessionStart: { field: 'source', fresh: ['startup'], reopen: ['resume', 'compact'] } };
  const direct = { ...entry, events: { ...entry.events, UserPromptSubmit: 'prompt' } };
  t.mock.getter(core, 'REGISTRY', () => ({ harnesses: { ...harnesses, 'agy-lifecycle': entry, 'agy-direct': direct } }));
  const select = name => name === 'agy-direct' ? direct : entry;
  const run = (signals, name = 'agy-lifecycle') => summarize(signals.map(([hookEventName, fields], i) => ({
    t: new Date(i * 1000).toISOString(), ...core.normalize(name, { hookEventName, conversationId: 'same-id', ...fields }, select(name)),
  })))[0];
  const start = source => ['SessionStart', { source }];
  const stop = executionNum => ['Stop', { executionNum, continuationActive: executionNum > 0, fullyIdle: true }];
  const invoke = ['PreInvocation'], prompt = ['UserPromptSubmit'];
  const prior = [start('startup'), invoke, stop(0)];
  const totals = row => [row.prompts, row.turns, row.promptGapMs];
  assert.deepEqual(totals(run([...prior, invoke, stop(1)])), [1, 1, 0], 'a same-process continuation is valid');
  assert.deepEqual(totals(run([...prior, invoke, start('compact'), stop(1)])), [1, 1, 0], 'compaction preserves the same process');

  const unresolved = run([...prior, invoke, start('resume'), stop(0), invoke, stop(0)]);
  assert.deepEqual(totals(unresolved), [undefined, 3, undefined], 'preserve measured turns, but an unresolved old invocation leaves prompt coverage unknown');
  assert.deepEqual(totals(run([...prior, start('resume'), invoke, stop(0)])), [2, 2, 0], 'new process measures its own invocation, not the old gap');
  const borrowedAttempt = run([...prior, start('resume'), invoke, stop(1)]);
  assert.deepEqual(totals(borrowedAttempt), [undefined, undefined, undefined], 'an attempt in another process is not a predecessor');
  const directPrompts = run([start('startup'), prompt, invoke, stop(0), start('resume'), prompt, invoke, stop(1)], 'agy-direct');
  assert.deepEqual(totals(directPrompts), [2, undefined, undefined], 'direct prompts remain counted despite unknown continuation boundaries');
});

test('continuation prompt proxies require the native Stop mapping; direct prompts stay measurable', t => {
  const events = { PreInvocation: 'invoke', PostToolUse: 'tool' };
  const derived = {
    'invoke-only': { ...harnesses.antigravity, events },
    'unusable-stop': { ...harnesses.antigravity, events: { ...events, OtherStop: 'turn.end' } },
    'direct-only': { ...harnesses.antigravity, events: { ...events, UserPromptSubmit: 'prompt' } },
    mixed: { ...harnesses.antigravity, events: { ...events, Stop: 'turn.end', UserPromptSubmit: 'prompt' } },
  };
  t.mock.getter(core, 'REGISTRY', () => ({ harnesses: { ...harnesses, ...derived } }));
  const summary = (name, samples) => summarize(samples.map(([hookEventName, fields], i) => ({
    t: new Date(i * 1000).toISOString(), ...core.normalize(name, { hookEventName, conversationId: 'test', ...fields }, derived[name]),
  })))[0];
  const invocation = ['PreInvocation'];
  const prompt = ['UserPromptSubmit'];
  const stop = ['Stop', { executionNum: 0, continuationActive: false, fullyIdle: true }];
  for (const name of ['invoke-only', 'unusable-stop']) {
    const row = summary(name, name === 'unusable-stop' ? [invocation, ['OtherStop'], invocation] : [invocation, invocation, invocation]);
    for (const key of ['prompts', 'turns', 'promptGapMs']) assert.equal(Object.hasOwn(row, key), false, `${name}: ${key}`);
    const { reports, missing } = install.coverage(derived[name]);
    assert.ok(missing.includes('prompts'));
    assert.ok(!reports.some(label => label.startsWith('prompt')));
  }
  const direct = summary('direct-only', [invocation, prompt, invocation, prompt, invocation]);
  assert.equal(direct.prompts, 2);
  assert.equal(Object.hasOwn(direct, 'promptGapMs'), false);
  const directAndStops = summary('mixed', [prompt, invocation, invocation, stop]);
  assert.deepEqual([directAndStops.prompts, directAndStops.turns], [1, 1]);
  const uncertain = summary('mixed', [prompt, invocation, ['Stop'], prompt]);
  assert.equal(uncertain.prompts, 2);
  assert.equal(Object.hasOwn(uncertain, 'promptGapMs'), false);
  for (const name of ['direct-only', 'mixed']) {
    const { reports } = install.coverage(derived[name]);
    assert.deepEqual(reports.filter(label => label.startsWith('prompt')), ['prompts']);
  }
});

test('Antigravity uses only its explicit native error string for tool outcomes', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const agy = (seconds, command, fields) => ({ t: at(seconds), ...core.normalize('antigravity', {
    hookEventName: 'PostToolUse', conversationId: 'agy-caller', toolCall: { name: 'run_command', args: { CommandLine: command } }, ...fields,
  }) });
  const failed = agy(100, 'npm test', { error: 'PRIVATE_RUNTIME_ERROR', result: 'PRIVATE_SUCCESS_TEXT' });
  const succeeded = agy(101, 'npm test', { error: '', result: 'PRIVATE_EXIT_STATUS 1' });
  assert.deepEqual([failed.ok, succeeded.ok], [false, true]);
  const [complete] = summarize([failed, succeeded]);
  assert.deepEqual([complete.tools, complete.toolFails, complete.testFails], [2, 1, 1]);
  for (const fields of [{}, { error: null }, { error: 0 }, { error: true }, { error: { message: 'PRIVATE_OBJECT' } }]) {
    const unknown = agy(102, 'npm test', { ...fields, result: 'PRIVATE_FAILURE_TEXT' });
    assert.equal(Object.hasOwn(unknown, 'ok'), false);
    assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE/);
    const [partial] = summarize([failed, succeeded, unknown]);
    assert.equal(partial.acts.test, 3);
    for (const count of ['toolFails', 'testFails']) assert.equal(Object.hasOwn(partial, count), false, count);
  }
  const [onlyTestOutcomesKnown] = summarize([failed, succeeded, agy(102, 'ls', {})]);
  assert.equal(Object.hasOwn(onlyTestOutcomesKnown, 'toolFails'), false);
  assert.equal(onlyTestOutcomesKnown.testFails, 1);
  assert.doesNotMatch(JSON.stringify([failed, succeeded]), /PRIVATE/);
  const child = [
    { t: at(100), harness: 'pi', session: 'child', pane: 'w1:p2', event: 'session.start', sessionOrigin: 'fresh' },
    { t: at(110), harness: 'pi', session: 'child', pane: 'w1:p2', event: 'turn.end' },
  ];
  for (const [command, act] of [
    ['herdr agent start child --kind pi --pane w1:p2', 'spawn'],
    ['herdr agent prompt w1:p2 "fixture"', 'dispatch'],
  ]) {
    const broken = agy(101, command, { error: 'PRIVATE_SHELL_ERROR' });
    assert.deepEqual([broken.acts, broken.targets, broken.ok], [[act], act === 'spawn' ? ['w1:p2'] : undefined, false]);
    const possible = agy(101, command, { error: '' });
    const summarizeChild = event => summarize([child[0], event, child[1]]).find(s => s.session === 'child');
    assert.equal(Object.hasOwn(summarizeChild(broken), 'parent'), false);
    assert.equal(Object.hasOwn(summarizeChild(broken), 'unconfirmedSpawnFrom'), false);
    assert.equal(possible.ok, true);
    const inferred = summarizeChild(possible);
    // Antigravity's outcome does not establish foreground dispatch mode.
    assert.deepEqual([inferred.parent, inferred.parentFrom, inferred.unconfirmedSpawnFrom], act === 'spawn'
      ? [undefined, undefined, 'agy-caller'] : [undefined, undefined, undefined]);
  }
  assert.ok(install.coverage(harnesses.antigravity).reports.includes('native tool outcomes'));
});

test('Codex 0.172 counts native root and child turn stops on their separate session IDs', () => {
  const cwd = projectFixture();
  const store = tmpDir('codex-lifecycle');
  install.applyTelemetry(install.planTelemetry(cwd, { sourceRoot: ROOT, only: 'codex' }));
  const root = { cwd, session_id: 'root-session', transcript_path: '/private/PARENT_CANARY', turn_id: 'root-turn-1', model: 'codex-model' };
  const child = { ...root, session_id: 'child-1', agent_id: 'child-1', agent_type: 'worker', permission_mode: 'default', turn_id: 'child-turn-1' };
  fs.mkdirSync(path.join(cwd, '.agents/agents'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.agents/agents/worker.md'), '# Worker\n');
  const childStop = { ...child, hook_event_name: 'SubagentStop', stop_hook_active: false,
    agent_transcript_path: '/private/AGENT_CANARY', last_assistant_message: 'PRIVATE_REPLY' };
  const native = [
    { ...root, hook_event_name: 'SessionStart', source: 'startup' },
    { ...child, hook_event_name: 'SubagentStart', transcript_path: '/private/AGENT_CANARY' },
    childStop,
    { ...childStop, turn_id: 'child-turn-2' },
    { ...root, hook_event_name: 'Stop', stop_hook_active: false },
    { ...root, hook_event_name: 'PostCompact', trigger: 'manual' },
    { ...root, hook_event_name: 'SessionEnd' },
  ];
  for (const payload of native) {
    const result = launch(cwd, 'codex', payload, store);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '{}', '']);
  }
  assert.equal(registered(cwd, 'codex', 'SessionEnd').timeout, 3);
  assert.equal(core.normalize('codex', { ...root, hook_event_name: 'PreCompact', trigger: 'manual' }), null);
  const events = lines(store);
  assert.deepEqual(events.map(event => event.event), ['session.start', 'subagent.start', 'subagent.stop', 'subagent.stop', 'turn.end', 'compact', 'session.end']);
  assert.deepEqual(events.slice(1, 4).map(event => [event.session, event.agentId, event.agentType]),
    Array.from({ length: 3 }, () => ['child-1', 'child-1', 'worker']));
  assert.doesNotMatch(JSON.stringify(events), /CANARY|PRIVATE_REPLY/);
  const summaries = new Map(summarize(events).map(s => [s.session, s]));
  const parent = summaries.get('root-session'), worker = summaries.get('child-1');
  assert.deepEqual([parent.turns, parent.compactions, parent.ended], [1, 1, true]);
  assert.equal(summarize(events.slice(0, -1)).find(s => s.session === 'root-session').ended, false);
  assert.deepEqual([worker.turns, worker.persona, worker.personaFrom], [2, 'worker', 'agent-type']);
  assert.equal(Object.hasOwn(worker, 'ended'), false);
  for (const s of [parent, worker]) {
    for (const key of ['subagents', 'parent', 'parentFrom', 'unconfirmedSpawnFrom', 'toolFails', 'testFails', 'failedTurns']) {
      assert.equal(Object.hasOwn(s, key), false, `${s.session}.${key}`);
    }
  }
  const [withoutStart] = summarize(events.filter(event => event.event === 'subagent.stop'));
  assert.equal(withoutStart.turns, 2);
  assert.equal(Object.hasOwn(withoutStart, 'ended'), false);
  const [ambiguous] = summarize([{ t: events[0].t, ...core.normalize('codex', { ...root, hook_event_name: 'UserPromptSubmit' }) }]);
  assert.equal(Object.hasOwn(ambiguous, 'ended'), false, 'a prompt alone does not establish root shutdown coverage');
});

test('Codex counts repeated stop deliveries by turn ID within each session and keeps the latest stop time', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const events = [];
  for (const [session, stop, start] of [['root', 'Stop', 'SessionStart'], ['child', 'SubagentStop', 'SubagentStart']]) {
    const common = { session_id: session, ...(session === 'child' ? { agent_id: session, agent_type: 'worker' } : {}) };
    const event = (seconds, name, turn) => ({ t: at(seconds), ...core.normalize('codex', {
      ...common, hook_event_name: name, turn_id: turn,
    }) });
    const observed = [event(3, start), event(5, stop, 'A'), event(7, stop, 'A'), event(9, stop, 'A'), event(12, 'UserPromptSubmit'),
      event(15, stop, 'B'), event(20, 'UserPromptSubmit')];
    const [native] = summarize(observed);
    assert.deepEqual([native.turns, native.promptGapMs], [2, 8000], session);
    const older = [event(25, stop), event(27, stop), event(33, 'UserPromptSubmit')];
    assert.ok(older.every(record => !Object.hasOwn(record, 'turn')));
    events.push(...observed, ...older);
  }
  // Both sessions independently used the same IDs and both also contain separate ID-less stops.
  const summaries = summarize(events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t)));
  assert.equal(summaries.length, 2);
  for (const summary of summaries) {
    assert.deepEqual([summary.turns, summary.prompts, summary.promptGapMs], [4, 3, 14_000], summary.session);
    assert.equal(Object.hasOwn(summary, 'seenTurns'), false);
  }
});

test('Claude counts one turn across Stop hook continuations and keeps the latest Stop for prompt timing', () => {
  const native = (seconds, hook_event_name, fields = {}) => ({ t: new Date(seconds * 1000).toISOString(), ...core.normalize('claude', {
    session_id: 'stop-hook-session', hook_event_name, ...fields,
  }) });
  const prompt = at => native(at, 'UserPromptSubmit', { prompt: 'PRIVATE_PROMPT' });
  const stop = (at, active) => native(at, 'Stop', { stop_hook_active: active, last_assistant_message: 'PRIVATE_REPLY' });
  const metrics = events => {
    const [s] = summarize(events);
    return [s.prompts, s.turns, s.promptGapMs];
  };
  const continued = [prompt(0), stop(1, false), stop(2, true), prompt(5)];
  assert.deepEqual(continued.slice(1, 3).map(event => event.stopHookActive), [false, true]);
  assert.doesNotMatch(JSON.stringify(continued), /PRIVATE_/);
  assert.deepEqual(metrics(continued), [2, 1, 3000]);
  assert.deepEqual(metrics([prompt(0), stop(1, false), prompt(2), stop(3, false), prompt(5)]), [3, 2, 3000]);
  assert.deepEqual(metrics([stop(1, false), stop(2, true), stop(3, true), prompt(5)]), [1, 1, 2000],
    'a first Stop can establish a turn even if its prompt is outside the window');
  assert.deepEqual(metrics(continued.slice(2)), [1, undefined, 3000], 'a late continuation cannot prove the first Stop');
  assert.deepEqual(metrics([...continued, stop(6, true), prompt(8)]), [3, undefined, 5000], 'a new prompt resets the first-Stop evidence');
  const legacy = continued.map(({ stopHookActive, ...event }) => event);
  assert.deepEqual(metrics(legacy), [2, undefined, 3000], 'historical Stops cannot distinguish new turns from continuations');
  assert.deepEqual(metrics([prompt(0), stop(1, false), stop(2, 'true'), prompt(5)]), [2, undefined, 3000]);
  assert.equal(Object.hasOwn(stop(2, 'true'), 'stopHookActive'), false);
  assert.equal(Object.hasOwn(native(2, 'SubagentStop', { agent_id: 'child', stop_hook_active: true }), 'stopHookActive'), false);
});

test('Claude and Codex resume without shutdown discards stale prompt and permission boundaries', () => {
  for (const harness of ['claude', 'codex']) {
    const at = (sec, native, fields = {}) => ({ t: new Date(sec * 1000).toISOString(), ...core.normalize(harness, {
      hook_event_name: native, session_id: 'resumed-session', ...fields,
    }) });
    const events = [at(0, 'SessionStart', { source: 'startup' }), at(1, 'UserPromptSubmit'), at(2, 'PermissionRequest'),
      at(3, 'Stop', { stop_hook_active: false, turn_id: 'first-turn' }), at(5, 'PermissionRequest'), at(20, 'SessionStart', { source: 'resume' }),
      at(22, 'UserPromptSubmit'), at(22.5, 'PermissionRequest'), at(23, 'Stop', { stop_hook_active: false, turn_id: 'second-turn' }), at(26, 'UserPromptSubmit')];
    const [resumed] = summarize(events);
    assert.deepEqual([resumed.prompts, resumed.turns, resumed.promptGapMs, resumed.ended], [3, 2, 3_000, false], harness);
    assert.deepEqual([resumed.permissions, resumed.blockedMs], [3, 1_500], harness);
  }
});

test('Claude and Codex compact starts preserve inherited Stop timing and pane occupancy', async t => {
  const brainfab = brainfabFixture();
  const claudeLike = install.planHarnessDefinition(brainfab, 'claude-like', { like: 'claude', config: '.derived/claude.json' });
  writeJson(claudeLike.file, claudeLike.registry);
  const { registry } = install.planHarnessDefinition(brainfab, 'codex-like', { like: 'codex', config: '.derived/codex.json' });
  t.mock.getter(core, 'REGISTRY', () => registry);
  for (const [harness, base] of [['claude', 'claude'], ['claude-like', 'claude'], ['codex', 'codex'], ['codex-like', 'codex']]) {
    await t.test(harness, () => {
      const at = (seconds, native, fields = {}) => ({
        t: new Date(seconds * 1000).toISOString(), pane: 'w1:p2',
        ...core.normalize(harness, { hook_event_name: native, session_id: 'compacted-child', ...fields }, registry.harnesses[harness]),
      });
      const compact = at(110, 'SessionStart', { source: 'compact' });
      const resume = at(110, 'SessionStart', { source: 'resume' });
      // Use normalized launch evidence to test the reader even for custom names the shell classifier does not infer.
      const launch = { t: new Date(111_000).toISOString(), harness: 'claude', session: 'caller', event: 'tool',
        ok: true, acts: ['spawn'], targets: ['w1:p2'], launchHarness: harness };
      const start = at(100, 'SessionStart', { source: 'startup' });
      const firstStop = at(103, 'Stop', { stop_hook_active: false, turn_id: 'turn-one' });
      const before = [start, at(101, 'UserPromptSubmit'), firstStop, at(107, 'PermissionRequest')];
      const continued = base === 'claude' ? [at(115, 'Stop', { stop_hook_active: true })] : [];
      const next = at(120, 'UserPromptSubmit');
      const child = events => summarize(events).find(summary => summary.session === 'compacted-child');
      assert.equal(compact.sessionOrigin, 'reopen', 'historical compact records still carry this origin marker');
      const active = child([...before, compact, launch, ...continued, next]);
      assert.deepEqual([active.turns, active.prompts, active.promptGapMs, active.unconfirmedSpawnFrom], [1, 2, base === 'claude' ? 5_000 : 17_000, 'caller']);
      assert.deepEqual([active.permissions, active.blockedMs], [1, 3_000], 'compaction is a same-process event');
      const resumed = child([...before, resume, launch, next]);
      assert.deepEqual([resumed.turns, resumed.prompts, resumed.promptGapMs, resumed.blockedMs], [1, 2, 0, 0]);
      assert.equal(resumed.unconfirmedSpawnFrom, undefined, 'a real restart splits occupancy');
      const firstSeen = child([{ ...compact, sessionOrigin: 'fresh' }, launch, next]);
      assert.equal(firstSeen.unconfirmedSpawnFrom, undefined, 'a compact-only first observation is not a launch');
      const ended = child([start, firstStop, at(105, 'SessionEnd'), compact]);
      assert.equal(ended.ended, true, 'compaction alone does not reopen a closed process');
    });
  }
});

test('Claude counts compaction completions, not blocked attempts or historical PreCompact records', () => {
  const session_id = 'compact-session';
  const t = new Date(0).toISOString();
  const normalize = (hook_event_name, fields = {}) => core.normalize('claude', { session_id, hook_event_name, trigger: 'manual', ...fields });
  const start = { t, ...normalize('SessionStart') };
  const pre = normalize('PreCompact', { custom_instructions: 'PRIVATE_INSTRUCTIONS' });
  const successful = normalize('PostCompact', { compact_summary: 'PRIVATE_SUMMARY' });
  const legacy = { v: 1, event: 'compact', harness: 'claude', session: session_id };
  const compactions = (...events) => summarize([start, ...events.filter(Boolean).map(event => ({ t, ...event }))])[0].compactions;
  assert.equal(pre, null);
  assert.equal(successful.event, 'compact.completed');
  assert.doesNotMatch(JSON.stringify(successful), /PRIVATE_SUMMARY|compact_summary/);
  assert.equal(compactions(pre), 0, 'blocked attempt has no completion');
  assert.equal(compactions(pre, successful), 1, 'successful pre/post pair is one completion');
  assert.equal(compactions(legacy), 0, 'old records cannot prove completion');
  assert.equal(compactions(legacy, successful), 1, 'mixing old and new records cannot inflate completions');
  assert.ok(install.coverage(harnesses.claude).reports.includes('compactions'));
});

test('custom compaction completions count by canonical kind, not by native event name', t => {
  const harness = 'fixture-compact';
  const entry = { ...harnesses.claude, config: '.fixture/hooks.json', events: {
    SessionStart: 'session.start', PreCompact: 'compact', FixtureCompactionFinished: 'compact.completed',
  } };
  t.mock.getter(core, 'REGISTRY', () => ({ harnesses: { ...harnesses, [harness]: entry } }));
  const records = ['SessionStart', 'PreCompact', 'FixtureCompactionFinished'].map((hook_event_name, i) => ({
    ...core.normalize(harness, { hook_event_name, session_id: 'fixture-compaction' }, entry),
    t: new Date(i * 1000).toISOString(),
  }));
  assert.deepEqual(records.map(row => row.event), ['session.start', 'compact', 'compact.completed']);
  assert.equal(summarizeStored(records.slice(0, 2))[0].compactions, 0, 'historical attempts do not count');
  assert.equal(summarizeStored(records)[0].compactions, 1);
});

test('a shared Claude child failure does not change owner turn failures or the owner prompt gap', () => {
  const at = (seconds, hook_event_name, extra) => ({
    ...core.normalize('claude', { hook_event_name, session_id: 'fixture-owner', ...extra }),
    t: new Date(seconds * 1000).toISOString(),
  });
  const start = at(0, 'SessionStart'), stop = at(10, 'Stop', { stop_hook_active: false });
  const prompt = at(30, 'UserPromptSubmit');
  const child = at(20, 'StopFailure', { agent_id: 'fixture-child' }), owner = at(20, 'StopFailure');
  assert.deepEqual([child.event, child.agentId, owner.event, owner.agentId], ['turn.fail', 'fixture-child', 'turn.fail', undefined]);
  const metrics = (...events) => {
    const [row] = summarizeStored([start, stop, ...events, prompt]);
    return [row.turns, row.failedTurns, row.promptGapMs];
  };
  assert.deepEqual(metrics(), [1, 0, 20_000]);
  assert.deepEqual(metrics(child), metrics());
  assert.deepEqual(metrics(owner), [1, 1, 10_000]);
});

test('Claude native subagent hooks retain shared-session accounting and the owning persona', () => {
  const cwd = checkoutFixture('main');
  fs.mkdirSync(path.join(cwd, '.agents/agents'), { recursive: true });
  for (const role of ['tester', 'worker']) fs.writeFileSync(path.join(cwd, `.agents/agents/${role}.md`), `# ${role}\n`);
  const own = { session_id: 'root-session', cwd, agent_type: 'tester' };
  const child = { ...own, agent_id: 'child-1', agent_type: 'worker' };
  const events = [
    { ...own, hook_event_name: 'SessionStart', source: 'startup' },
    { ...child, hook_event_name: 'SubagentStart' },
    { ...child, hook_event_name: 'SubagentStop' },
    { ...own, hook_event_name: 'Stop', stop_hook_active: false },
    { ...own, hook_event_name: 'SessionEnd' },
  ].map((payload, index) => {
    const event = core.normalize('claude', payload);
    return { ...event, ...core.derive(event, { env: {} }), t: new Date((index + 1) * 1000).toISOString() };
  });
  assert.equal(events[1].persona, 'worker');
  const summary = summarize(events);
  assert.equal(summary.length, 1);
  const [s] = summary;
  assert.deepEqual([s.session, s.persona, s.personaFrom, s.subagents, s.turns, s.ended], ['root-session', 'tester', 'agent-type', 1, 1, true]);
});

test('nested model ids are considered after invalid model strings or objects', () => {
  const base = { hookEventName: 'SessionStart', conversationId: 's', model: { id: 'nested-model' } };
  assert.equal(core.normalize('antigravity', base).model, 'nested-model');
  assert.equal(core.normalize('antigravity', { ...base, modelName: 'invalid?name' }).model, 'nested-model');
  assert.equal(core.normalize('antigravity', { ...base, modelName: 'reported-model' }).model, 'reported-model');
});

test('an unmapped event, an unknown harness and a malformed value are dropped, never guessed', () => {
  assert.equal(core.normalize('claude', { hook_event_name: 'PreToolUse', session_id: 's' }), null);
  assert.equal(core.normalize('nope', { hook_event_name: 'Stop', session_id: 's' }), null);
  assert.equal(core.normalize('claude', null), null);
  const odd = core.normalize('claude', { hook_event_name: 'Stop', session_id: 'has spaces and\nnewline', cwd: 'relative/path', model: { nested: true }, agent_type: 'x'.repeat(200) });
  assert.deepEqual(odd, { v: 1, event: 'turn.end', harness: 'claude' });
});

test('ticket, persona, project and Herdr pane come from the checkout, the branch and the tab label', () => {
  const root = checkoutFixture('FAC-12-thing');
  fs.mkdirSync(path.join(root, '.agents/agents'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents/agents/code-reviewer.md'), '# reviewer\n');
  fs.mkdirSync(path.join(root, 'src/deep'), { recursive: true });
  const env = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_TAB_ID: 'w1:t3', HERDR_WORKSPACE_ID: 'w1' };
  const calls = [];
  const run = (bin, args) => { calls.push(args.join(' ')); return JSON.stringify({ result: { tab: { label: 'ABC-9 login form (backend-engineer)' } } }); };

  const start = core.derive({ event: 'session.start', cwd: path.join(root, 'src/deep') }, { env, run });
  assert.deepEqual(start, { root, project: root, branch: 'FAC-12-thing', pane: 'w1:p2', tab: 'w1:t3', workspace: 'w1', ticket: 'FAC-12', ticketFrom: 'branch', tabTicket: 'ABC-9', persona: 'backend-engineer', personaFrom: 'tab' });
  assert.deepEqual(calls, ['tab get w1:t3']);

  // A tool event does not ask Herdr; a subagent's type is a persona only when the project has that persona.
  const tool = core.derive({ event: 'tool', cwd: root, agentType: 'code-reviewer' }, { env, run });
  assert.equal(calls.length, 1);
  assert.deepEqual([tool.persona, tool.personaFrom], ['code-reviewer', 'agent-type']);
  assert.equal(core.derive({ event: 'tool', cwd: root, agentType: 'general-purpose' }, { env, run }).persona, undefined);

  // No ticket in the branch: the tab label is next. A failing or absent Herdr leaves the label unknown.
  const plain = checkoutFixture('main');
  assert.deepEqual([core.derive({ event: 'prompt', cwd: plain }, { env, run }).ticket, core.derive({ event: 'prompt', cwd: plain }, { env, run }).ticketFrom], ['ABC-9', 'tab']);
  const broken = core.derive({ event: 'prompt', cwd: plain }, { env, run: () => { throw new Error('no herdr'); } });
  assert.equal(broken.ticket, undefined);
  assert.equal(core.derive({ event: 'prompt', cwd: plain }, { env: {}, run }).pane, undefined);
  const beforeInvoke = calls.length;
  assert.equal(core.derive({ event: 'invoke', cwd: plain }, { env, run }).persona, undefined);
  assert.equal(calls.length, beforeInvoke, 'Antigravity does not query Herdr on every model call');
  for (const [value, ticket] of [['FAC-57-factory-telemetry', 'FAC-57'], ['feat/abc-7-x', 'ABC-7'], ['main', undefined], ['utf8', undefined], ['release-2026', undefined], ['fix-12-then-FAC-3', 'FAC-3'], ['x-0', undefined]]) assert.equal(core.ticketIn(value), ticket, value);
});

test('an observed ticketless rename clears a tab ticket but skipped and failed lookups do not', () => {
  const root = checkoutFixture('main'), store = tmpDir('tab-rename');
  const env = { BRAINFAB_TELEMETRY_DIR: store, HERDR_ENV: '1', HERDR_TAB_ID: 'w1:t3' };
  const tabLabel = label => () => JSON.stringify({ result: { tab: { label } } });
  let now = Date.parse('2026-12-16T10:00:00Z');
  const emit = (event, run) => {
    const hook_event_name = { session_start: 'SessionStart', agent_end: 'Stop', input: 'UserPromptSubmit' }[event];
    const recorded = core.record('claude', { session_id: 'renamed', hook_event_name, cwd: root }, { env, now: now++, run });
    assert.ok(recorded);
    return recorded;
  };
  const start = emit('session_start', tabLabel('FAC-57 PRIVATE_INITIAL_LABEL'));
  let queries = 0;
  const skipped = emit('agent_end', () => { queries += 1; return tabLabel('PRIVATE_UNEXPECTED_LOOKUP')(); });
  assert.equal(queries, 0);
  const failed = emit('input', () => { throw new Error('PRIVATE_LOOKUP_FAILURE'); });
  const malformed = emit('input', () => JSON.stringify({ result: { tab: {} } }));
  for (const event of [skipped, failed, malformed]) assert.equal(Object.hasOwn(event, 'tabTicketless'), false);
  const read = () => summarize(lines(store))[0];
  assert.deepEqual([start.ticket, start.ticketFrom, read().ticket, read().ticketFrom], ['FAC-57', 'tab', 'FAC-57', 'tab']);

  const renamed = emit('input', tabLabel('Triage PRIVATE_TICKETLESS_LABEL'));
  assert.deepEqual([renamed.tab, renamed.root, renamed.ticket, renamed.tabTicketless], [start.tab, start.root, undefined, true]);
  const cleared = read();
  assert.equal(Object.hasOwn(cleared, 'ticket'), false);
  assert.equal(Object.hasOwn(cleared, 'ticketFrom'), false);

  const replaced = emit('input', tabLabel('FAC-88 PRIVATE_REPLACEMENT_LABEL'));
  assert.equal(Object.hasOwn(replaced, 'tabTicketless'), false);
  assert.deepEqual([read().ticket, read().ticketFrom], ['FAC-88', 'tab']);
  const [replacementOnly] = summarize([start, replaced]);
  assert.deepEqual([replacementOnly.ticket, replacementOnly.ticketFrom], ['FAC-88', 'tab']);
  emit('input', tabLabel(''));
  assert.equal(Object.hasOwn(read(), 'ticketFrom'), false, 'an empty title is also an observed ticketless label');
  assert.doesNotMatch(JSON.stringify(lines(store)), /PRIVATE_/);
});

test('tab personas and their provenance follow observed tab changes and successful label lookups', () => {
  const cwd = checkoutFixture('main');
  fs.mkdirSync(path.join(cwd, '.agents/agents'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.agents/agents/worker.md'), '# Worker\n');
  const store = tmpDir('tab-persona');
  const label = value => () => JSON.stringify({ result: { tab: { label: value } } });
  let now = Date.parse('2026-12-16T10:00:00Z');
  const record = (event, tab, run) => {
    const hook_event_name = { session_start: 'SessionStart', agent_end: 'Stop', input: 'UserPromptSubmit' }[event];
    return core.record('claude', { session_id: 'persona-session', hook_event_name, cwd }, {
      env: { BRAINFAB_TELEMETRY_DIR: store, HERDR_ENV: '1', HERDR_TAB_ID: tab }, now: now++, run,
    });
  };
  let skippedLookups = 0;
  const noLookup = () => { skippedLookups += 1; return label('PRIVATE_UNEXPECTED_LOOKUP')(); };
  const initial = record('session_start', 'w1:t1', label('FAC-57 PRIVATE_INITIAL (tester)'));
  const skipped = record('agent_end', 'w1:t1', noLookup);
  const failed = record('input', 'w1:t1', () => { throw new Error('PRIVATE_LOOKUP_FAILURE'); });
  const malformed = record('input', 'w1:t1', () => JSON.stringify({ result: { tab: {} } }));
  for (const event of [skipped, failed, malformed]) assert.equal(Object.hasOwn(event, 'tabPersonaMissing'), false);
  const [unchanged] = summarize(lines(store));
  assert.deepEqual([unchanged.tab, unchanged.persona, unchanged.personaFrom], ['w1:t1', 'tester', 'tab']);

  const renamed = record('input', 'w1:t1', label('FAC-58 PRIVATE_TICKET_ONLY'));
  assert.deepEqual([renamed.tabPersonaMissing, renamed.ticket, renamed.tabTicketless], [true, 'FAC-58', undefined]);
  const [cleared] = summarize(lines(store));
  assert.equal(cleared.ticket, 'FAC-58');
  assert.equal(Object.hasOwn(cleared, 'persona') || Object.hasOwn(cleared, 'personaFrom'), false);

  const replacement = record('input', 'w1:t1', label('FAC-58 PRIVATE_REPLACEMENT (scout)'));
  assert.equal(Object.hasOwn(replacement, 'tabPersonaMissing'), false);
  const [updated] = summarize(lines(store));
  assert.deepEqual([updated.persona, updated.personaFrom], ['scout', 'tab']);
  const [replacedDirectly] = summarize([initial, replacement]);
  assert.deepEqual([replacedDirectly.persona, replacedDirectly.personaFrom], ['scout', 'tab']);

  for (const event of [record('input', 'w1:t2', label('PRIVATE_OTHER_TAB')), record('agent_end', 'w1:t3', noLookup)]) {
    const [moved] = summarize([replacement, event]);
    assert.equal(moved.tab, event.tab);
    assert.equal(Object.hasOwn(moved, 'persona') || Object.hasOwn(moved, 'personaFrom'), false);
  }
  assert.equal(skippedLookups, 0, 'turn-end events do not query the tab');
  assert.doesNotMatch(JSON.stringify(lines(store)), /PRIVATE_/);

  const observeClaude = (hook_event_name, tab, title, extra) => {
    const event = core.normalize('claude', { hook_event_name, session_id: 'agent-session', cwd, ...extra });
    return { t: new Date(now++).toISOString(), ...event,
      ...core.derive(event, { env: { HERDR_ENV: '1', HERDR_TAB_ID: tab }, run: label(title) }) };
  };
  const owningStart = observeClaude('SessionStart', 'w1:t1', 'PRIVATE_INDEPENDENT (tester)', { agent_type: 'worker' });
  const owningPrompt = observeClaude('UserPromptSubmit', 'w1:t1', 'PRIVATE_OVERRIDE (scout)');
  assert.deepEqual([owningPrompt.persona, owningPrompt.personaFrom], ['scout', 'tab']);
  const suffixless = observeClaude('UserPromptSubmit', 'w1:t1', 'PRIVATE_BARE_TITLE');
  assert.equal(suffixless.tabPersonaMissing, true);
  assert.equal(suffixless.persona, undefined);
  const movedTab = observeClaude('UserPromptSubmit', 'w1:t2', 'PRIVATE_NEW_TAB (tester)');
  for (const observations of [[owningStart, owningPrompt], [owningStart, owningPrompt, suffixless], [owningStart, owningPrompt, suffixless, movedTab]]) {
    const [independent] = summarize(observations);
    assert.deepEqual([independent.persona, independent.personaFrom], ['worker', 'agent-type']);
    assert.equal(Object.hasOwn(independent, 'tabPersona'), false);
    assert.doesNotMatch(JSON.stringify(observations), /PRIVATE_/);
  }
});

test('pinned adapters omit the optional Herdr lookup without discarding session activity', () => {
  const cwd = checkoutFixture('FAC-57-pinned');
  const store = tmpDir('pinned-herdr');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '1', HERDR_TAB_ID: 'w1:t1', PATH: '.:/inert-path' };
  const calls = [];
  const run = (...args) => { calls.push(args); return JSON.stringify({ result: { tab: { label: 'FAC-99 PRIVATE_LABEL (tester)' } } }); };
  const adapters = [
    ['codex', harnesses.codex],
    ['codex-like', { ...harnesses.codex }],
    ['claude-like', { ...harnesses.claude, layout: 'installation' }],
  ];
  for (const [name, entry] of adapters) for (const override of [{}, { HERDR_BIN_PATH: './inert-helper' }, { HERDR_BIN_PATH: '/inert/helper' }]) {
    for (const hook_event_name of ['SessionStart', 'UserPromptSubmit']) {
      const event = core.record(name, { hook_event_name, session_id: name, cwd }, { entry, env: { ...env, ...override }, run });
      assert.ok(event, `${name} still records ${hook_event_name}`);
      assert.equal(event.tab, 'w1:t1');
      for (const key of ['tabTicket', 'tabTicketless', 'tabPersonaMissing', 'persona']) assert.equal(Object.hasOwn(event, key), false, key);
      assert.notEqual(event.ticketFrom, 'tab');
    }
  }
  assert.deepEqual(calls, [], 'pinned command adapters have no independently established Herdr executable');
  assert.equal(lines(store).length, 18);
  const comparison = core.record('claude', { hook_event_name: 'UserPromptSubmit', session_id: 'unpinned' }, { env, run });
  assert.deepEqual([comparison.ticket, comparison.ticketFrom, comparison.persona], ['FAC-99', 'tab', 'tester']);
  assert.equal(calls.length, 1, 'the comparison uses only the inert runner');
});

test('a linked worktree reports its own root and a verified main checkout as its project', t => {
  const { main, tree } = linkedWorktreeFixture();
  assert.deepEqual(core.checkout(main), { root: main, project: main, branch: 'FAC-12-owner' });
  assert.deepEqual(core.checkout(tree), { root: tree, project: main, branch: 'FAC-3-fix' });
  gitAt(tree, 'checkout', '-q', '--detach');
  assert.deepEqual(core.checkout(tree), { root: tree, project: main, gitState: 'detached' });
  const open = fs.openSync;
  const index = path.join(main, '.git/index');
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === index) {
      assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      throw Object.assign(new Error('inert inaccessible index'), { code: 'EACCES' });
    }
    return open(file, flags, ...args);
  });
  assert.deepEqual(core.checkout(tree), { root: tree, gitState: 'detached' });
  assert.deepEqual(core.checkout(tmpDir('bare')), { gitState: 'outside-checkout' });
});

test('linked attribution checks the common repository format before opening an index', t => {
  const main = checkoutFixture('fixture-main'), tree = tmpDir('format-linked');
  const common = path.join(main, '.git'), gitDir = path.join(common, 'worktrees', 'fixture');
  const config = path.join(common, 'config'), file = path.join(common, 'index');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${gitDir}\n`);
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/fixture-linked\n');
  const name = 'tracked.txt', witness = path.join(main, name);
  fs.writeFileSync(witness, 'Inert file witness\n');
  const stat = fs.lstatSync(witness, { bigint: true });
  const legacyConfig = '[CoRe]\r\n\tRepositoryFormatVersion = 0  # ordinary repository\r\n[remote "origin"]\r\n\turl = https://example.invalid/fixture\r\n';
  const wideConfig = '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n';
  const index = (width, version, matches) => {
    const extended = version === 3;
    const flagsAt = 12 + 40 + width, nameAt = flagsAt + (extended ? 4 : 2);
    const bytes = Buffer.alloc(12 + Math.ceil((nameAt + name.length + 1 - 12) / 8) * 8 + width);
    bytes.write('DIRC');
    bytes.writeUInt32BE(version, 4);
    bytes.writeUInt32BE(1, 8);
    bytes.writeUInt32BE(Number(stat.dev & 0xffffffffn), 12 + 16);
    bytes.writeUInt32BE(matches ? Number(stat.ino & 0xffffffffn) : 0, 12 + 20);
    bytes.writeUInt32BE(0o100644, 12 + 24);
    bytes.fill(0x81, 12 + 40, flagsAt); // Placeholder object ID; Git is not run on this metadata.
    bytes.writeUInt16BE(name.length | (extended ? 0x4000 : 0), flagsAt);
    bytes.write(name, nameAt);
    return bytes;
  };
  const open = fs.openSync, seen = [];
  t.mock.method(fs, 'openSync', (candidate, flags, ...args) => {
    if (flags !== 'w' && (candidate === file || candidate === config)) {
      assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      seen.push(candidate);
    }
    return open(candidate, flags, ...args);
  });
  const rootOnly = { root: tree, branch: 'fixture-linked' };
  for (const version of [2, 3]) {
    fs.writeFileSync(config, legacyConfig);
    fs.writeFileSync(file, index(20, version, true));
    assert.deepEqual(core.checkout(tree), { ...rootOnly, project: main });
    fs.writeFileSync(file, index(20, version, false));
    assert.deepEqual(core.checkout(tree), rootOnly, 'a known layout still needs a positive witness');
    assert.deepEqual(seen.splice(0), [config, file, config, file]);
    fs.writeFileSync(config, wideConfig);
    fs.writeFileSync(file, index(32, version, true));
    assert.deepEqual(core.checkout(tree), rootOnly);
    assert.deepEqual(seen.splice(0), [config], '32-byte layouts are declined before the index is opened');
  }
  const notice = install.codexDeclarationNotice(tree, install.TELEMETRY_PATH, harnesses.codex);
  assert.equal(notice.warning, true);
  assert.match(notice.message, /Cannot verify the effective Codex declaration/);
  seen.length = 0;

  fs.writeFileSync(file, index(20, 2, true));
  for (const [name, bytes] of [
    ['missing config', null], ['oversized config', legacyConfig + ' '.repeat(4096)],
    ['missing format', '[core]\n\tbare = false\n'], ['unknown format', '[core]\n\trepositoryformatversion = 9\n'],
    ['ambiguous format', legacyConfig + '[core]\n\trepositoryformatversion = 0\n'],
    ['include', legacyConfig + '[includeIf "gitdir:fixture"]\n\tpath = inert.config\n'],
    ['unsupported syntax', legacyConfig + 'not a Git config line\n'],
  ]) {
    if (bytes === null) fs.unlinkSync(config); else fs.writeFileSync(config, bytes);
    assert.deepEqual(core.checkout(tree), rootOnly, name);
    assert.deepEqual(seen.splice(0), bytes === null || bytes.length > 4096 ? [] : [config], name);
  }
});

test('external Git metadata without commondir belongs to the checkout, not the metadata directory', () => {
  const outer = checkoutFixture('FAC-1-outer');
  const fixtures = [
    [path.join(outer, 'deps', 'child'), path.join(outer, '.git/modules/deps/child'), true],
    [tmpDir('separate-git-checkout'), path.join(tmpDir('separate-git-storage'), '.git'), false],
  ];
  for (const [root, gitDir, relative] of fixtures) {
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${relative ? path.relative(root, gitDir) : gitDir}\n`);
    const head = path.join(gitDir, 'HEAD');
    fs.writeFileSync(head, 'ref: refs/heads/FAC-57-child\n');
    assert.deepEqual(core.checkout(root), { root, project: root, branch: 'FAC-57-child' });
    assert.equal(install.codexDeclarationNotice(root, install.TELEMETRY_PATH, harnesses.codex), null);
    fs.writeFileSync(head, `${'a'.repeat(40)}\n`);
    assert.deepEqual(core.checkout(root), { root, project: root, gitState: 'detached' });
    fs.unlinkSync(head);
    assert.deepEqual(core.checkout(root), { root });
    assert.match(install.codexDeclarationNotice(root, install.TELEMETRY_PATH, harnesses.codex).message, /Cannot verify/);
  }
});

test('linked submodule and separate-git-dir metadata is not a main checkout', () => {
  const outer = checkoutFixture('FAC-1-outer');
  const separatelyStored = tmpDir('git-location');
  for (const [checkout, common] of [
    [path.join(outer, 'deps', 'child'), path.join(outer, '.git/modules/deps/child')],
    [tmpDir('separate-main'), path.join(separatelyStored, '.git')],
  ]) {
    fs.mkdirSync(path.dirname(common), { recursive: true });
    gitAt(outer, 'init', '-q', '-b', 'main', `--separate-git-dir=${common}`, checkout);
    commitWorktreeWitness(checkout, 'Tracked fixture behind a .git pointer');
    assert.deepEqual(core.checkout(checkout), { root: checkout, project: checkout, branch: 'main' });
    const linked = path.join(tmpDir('linked-external'), 'linked');
    gitAt(checkout, 'worktree', 'add', '-qb', 'linked', linked);
    assert.deepEqual(core.checkout(linked), { root: linked, branch: 'linked' });
    if (path.basename(common) === '.git') {
      fs.copyFileSync(path.join(checkout, 'tracked-fixture.txt'), path.join(path.dirname(common), 'tracked-fixture.txt'));
      assert.deepEqual(core.checkout(linked), { root: linked, branch: 'linked' }, 'matching file contents alone do not prove a worktree');
    }
    const notice = install.codexDeclarationNotice(linked, install.TELEMETRY_PATH, harnesses.codex);
    assert.equal(notice.warning, true);
    assert.match(notice.message, /Cannot verify the effective Codex declaration/);
  }
});

test('Git attribution skips unsupported metadata using verified, nonblocking and bounded descriptor reads', async t => {
  const { tree, gitDir } = linkedWorktreeFixture();
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  for (const [label, target, mode] of [
    ['nonregular pointer', path.join(tree, '.git'), 'nonregular-path'],
    ['short pointer read', path.join(tree, '.git'), 'short-read'],
    ['oversized commondir', path.join(gitDir, 'commondir'), 'oversized-descriptor'],
    ['replaced commondir', path.join(gitDir, 'commondir'), 'replaced-descriptor'],
    ['nonregular HEAD descriptor', path.join(gitDir, 'HEAD'), 'nonregular-descriptor'],
    ['unavailable HEAD', path.join(gitDir, 'HEAD'), 'unavailable'],
  ]) await t.test(label, st => {
    // Only plain fixture files exist. Mock filesystem results; never open a special file.
    const api = { ...fs };
    const descriptor = 123456;
    const seen = [];
    st.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === target && mode === 'nonregular-path') return { isFile: () => false, isDirectory: () => false };
      return api.lstatSync(file, ...args);
    });
    st.mock.method(fs, 'openSync', (file, flags, ...args) => {
      if (file !== target) return api.openSync(file, flags, ...args);
      seen.push(['open', flags]);
      if (mode === 'unavailable') throw Object.assign(new Error('mock metadata unavailable'), { code: 'EAGAIN' });
      return descriptor;
    });
    st.mock.method(fs, 'fstatSync', (fd, ...args) => {
      if (fd !== descriptor) return api.fstatSync(fd, ...args);
      seen.push(['fstat']);
      const { size, dev, ino } = api.lstatSync(target);
      return { size: mode === 'oversized-descriptor' ? 1_000_000 : size, dev,
        ino: mode === 'replaced-descriptor' ? ino + 1 : ino, isFile: () => mode !== 'nonregular-descriptor' };
    });
    st.mock.method(fs, 'readSync', (fd, buffer, offset, size, position) => {
      if (fd !== descriptor) return api.readSync(fd, buffer, offset, size, position);
      seen.push(['read', buffer.length, offset, size, position]);
      return 0;
    });
    st.mock.method(fs, 'closeSync', fd => {
      if (fd !== descriptor) return api.closeSync(fd);
      seen.push(['close']);
    });
    assert.deepEqual(core.checkout(tree), { root: tree });
    const expected = mode === 'nonregular-path' ? [] : [['open', O_RDONLY | O_NONBLOCK | O_NOFOLLOW]];
    if (!['nonregular-path', 'unavailable'].includes(mode)) {
      expected.push(['fstat']);
      if (mode === 'short-read') {
        const bound = api.lstatSync(target).size + 1;
        expected.push(['read', bound, 0, bound, 0]);
      }
      expected.push(['close']);
    }
    assert.deepEqual(seen, expected);
  });
});

test('Claude child worktrees contribute activity without moving their owner; independent Codex IDs keep their own locations', () => {
  const { main, tree } = linkedWorktreeFixture();
  const outside = tmpDir('no-checkout');
  const store = tmpDir('owner-attribution');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' };
  let now = Date.parse('2026-12-06T10:00:00Z');
  const claude = (hook_event_name, cwd, extra) => core.record('claude', {
    hook_event_name, session_id: 'owner', cwd, ...extra,
  }, { env, now: now++ });
  const latest = () => summarize(load({ env, now }))[0];
  const attribution = s => [s.root, s.project, s.branch, s.ticket, s.ticketFrom];
  claude('SessionStart', main);
  const child = claude('PostToolUse', tree, { agent_id: 'child', tool_name: 'Bash', tool_input: { command: 'npm test' } });
  const afterChild = latest();
  assert.deepEqual(attribution(child), [tree, main, 'FAC-3-fix', 'FAC-3', 'branch']);
  assert.equal(child.physicalCwd, tree);
  assert.deepEqual(attribution(afterChild), [main, main, 'FAC-12-owner', 'FAC-12', 'branch']);
  assert.deepEqual([afterChild.tools, afterChild.acts], [1, { test: 1 }]);
  assert.deepEqual(attribution(summarize([child])[0]), Array(5).fill(undefined), 'a child-only lookback is not owner evidence');
  claude('SubagentStart', outside, { agent_id: 'child' });
  assert.deepEqual(attribution(latest()), attribution(afterChild), 'a child outside Git cannot clear owner attribution');
  assert.equal(latest().subagents, 1);
  claude('UserPromptSubmit', tree);
  assert.deepEqual(attribution(latest()), attribution(child), 'a native owner event can move into the linked worktree');
  claude('Stop', outside);
  assert.deepEqual(attribution(latest()), Array(5).fill(undefined), 'the owner can also move out of Git');

  const codex = (hook_event_name, session_id, cwd, extra) => {
    const event = { ...core.normalize('codex', { hook_event_name, session_id, cwd: outside, ...extra }), sessionCwd: cwd };
    return { t: new Date(now++).toISOString(), ...event, ...core.derive(event, { env }) };
  };
  const independent = new Map(summarize([
    codex('SessionStart', 'codex-root', main),
    codex('SubagentStart', 'codex-child', tree, { agent_id: 'child' }),
  ]).map(s => [s.session, s]));
  assert.deepEqual(attribution(independent.get('codex-root')), attribution(afterChild));
  assert.deepEqual(attribution(independent.get('codex-child')), attribution(child));
});

test('shared Claude child rows cannot create or suppress tentative owner pane matches', () => {
  const native = (seconds, harness, session, pane, hook_event_name, fields = {}) => ({
    ...core.normalize(harness, { hook_event_name, session_id: session, ...fields }),
    t: new Date(seconds * 1000).toISOString(), ...(pane ? { pane } : {}),
  });
  const launch = seconds => native(seconds, 'claude', 'caller', 'w1:p1', 'PostToolUse', {
    tool_name: 'Bash', tool_input: { command: 'herdr agent start worker --kind claude --pane w1:p2' },
  });
  const owner = pane => native(100, 'claude', 'owner', pane, 'SessionStart', { source: 'startup' });
  const childTool = (seconds, pane) => native(seconds, 'claude', 'owner', pane, 'PostToolUseFailure', {
    agent_id: 'shared-child', tool_name: 'Bash', tool_input: { command: 'npm test' },
  });
  const childStart = native(101, 'claude', 'owner', 'w1:p2', 'SubagentStart', { agent_id: 'shared-child' });
  const summary = rows => new Map(summarize(rows).map(row => [row.session, row]));
  const noOwnerPane = summary([launch(99), owner(), childStart, childTool(102, 'w1:p2')]).get('owner');
  assert.equal(noOwnerPane.pane, undefined);
  assert.equal(Object.hasOwn(noOwnerPane, 'unconfirmedSpawnFrom'), false, 'only the child observed this pane');
  assert.deepEqual([noOwnerPane.subagents, noOwnerPane.tools, noOwnerPane.testFails], [1, 1, 1]);

  for (const rows of [
    [childTool(97, 'w1:p9'), launch(99), owner('w1:p2')], // A child cannot consume the first occupancy window.
    [launch(99), owner('w1:p2'), childTool(102, 'w1:p9')], // A child cannot mark the owner's pane changed.
    [owner('w1:p2'), childTool(102, 'w1:p9'), native(103, 'claude', 'owner', 'w1:p9', 'SessionEnd', { agent_id: 'shared-child' }), launch(104)],
  ]) {
    const match = summary(rows).get('owner');
    assert.equal(match.pane, 'w1:p2');
    assert.equal(match.unconfirmedSpawnFrom, 'caller');
    assert.deepEqual([match.tools, match.testFails], [1, 1]);
  }

  const separate = summary([launch(99), owner('w1:p2'),
    native(101, 'codex', 'independent-child', 'w1:p2', 'SubagentStart', { agent_id: 'native-child' }),
    native(102, 'codex', 'independent-child', 'w1:p2', 'SubagentStop', { agent_id: 'native-child', turn_id: 'child-turn' }),
  ]);
  assert.deepEqual([separate.get('independent-child').pane, separate.get('independent-child').turns], ['w1:p2', 1]);
  assert.equal(Object.hasOwn(separate.get('owner'), 'unconfirmedSpawnFrom'), false, 'an independent child session still constrains pane occupancy');
});

test('successful Claude child spawns count as activity but cannot nominate the owner as the caller', () => {
  const native = (sec, harness, session, pane, hook_event_name, payload) => ({
    ...core.normalize(harness, { hook_event_name, session_id: session, ...payload }),
    pane, t: new Date(sec * 1000).toISOString(),
  });
  const shell = { tool_name: 'Bash', tool_input: { command: 'herdr agent start worker --kind pi --pane w1:p2' } };
  const source = native(95, 'claude', 'owner', 'w1:p1', 'SessionStart', { source: 'startup' });
  const child = native(98, 'claude', 'owner', 'w1:p1', 'PostToolUse', { ...shell, agent_id: 'shared-child' });
  const root = native(99, 'claude', 'owner', 'w1:p1', 'PostToolUse', shell);
  const destination = { ...core.normalize('pi', { event: 'session_start', sessionId: 'destination', reason: 'new' }),
    pane: 'w1:p2', t: new Date(100_000).toISOString() };
  assert.deepEqual([child.ok, child.acts, child.targets, child.launchHarness], [true, ['spawn'], ['w1:p2'], 'pi']);
  const rows = events => new Map(summarize(events).map(row => [row.session, row]));
  const without = rows([source, child, destination]);
  assert.equal(Object.hasOwn(without.get('destination'), 'unconfirmedSpawnFrom'), false, 'a child action is not owner launch evidence');
  assert.deepEqual([without.get('owner').tools, without.get('owner').acts.spawn], [1, 1]);
  const withOwner = rows([source, child, root, destination]);
  assert.equal(withOwner.get('destination').unconfirmedSpawnFrom, 'owner', 'child evidence cannot suppress the genuine owner match');
  assert.equal(withOwner.get('destination').unconfirmedSpawnFromHarness, 'claude');
  assert.deepEqual([withOwner.get('owner').tools, withOwner.get('owner').acts.spawn], [2, 2]);

  const codex = native(97, 'codex', 'codex-child', 'w1:p3', 'PostToolUse', { ...shell, agent_id: 'native-child' });
  const separate = rows([source, codex, root, destination]);
  assert.deepEqual([separate.get('codex-child').pane, separate.get('codex-child').tools, separate.get('codex-child').acts.spawn], ['w1:p3', 1, 1]);
  assert.equal(separate.get('owner').acts.spawn, 1, 'the distinct Codex session contributes only its own activity');
  assert.equal(separate.get('destination').unconfirmedSpawnFrom, 'owner');
});

test('tab ticket evidence survives a Git winner and updates only on observed tab changes or successful lookups', () => {
  const root = path.join(tmpDir('tab-ticket'), 'repo');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  let now = Date.parse('2026-12-06T10:00:00Z');
  const emit = (event, tab, title) => {
    const metadata = { event, session: 'cached-tab', harness: 'claude', cwd: root, physicalCwd: root };
    const derived = core.derive(metadata, { env: { HERDR_ENV: '1', HERDR_TAB_ID: tab }, run: () => {
      if (title === undefined) throw new Error('lookup unavailable');
      return JSON.stringify({ result: { tab: { label: title } } });
    } });
    return { ...metadata, ...derived, t: new Date(now++).toISOString() };
  };
  const summary = (...events) => {
    const [s] = summarize(events);
    assert.equal(Object.hasOwn(s, 'tabTicket'), false);
    return [s.ticket, s.ticketFrom];
  };
  const writeHead = branch => fs.writeFileSync(path.join(root, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
  const before = emit('session.start', 'w1:t1', 'FAC-10 PRIVATE_BEFORE');
  assert.deepEqual(summary(before), ['FAC-10', 'tab']);
  writeHead('FAC-20-branch');
  const gitWins = emit('tool', 'w1:t1');
  const masked = emit('prompt', 'w1:t1', 'FAC-30 PRIVATE_WHILE_MASKED');
  const failed = emit('prompt', 'w1:t1');
  const renamed = emit('prompt', 'w1:t1', 'PRIVATE_NO_TICKET');
  const otherTab = emit('tool', 'w1:t2');
  const replacement = emit('prompt', 'w1:t2', 'FAC-40 PRIVATE_REPLACEMENT');
  assert.deepEqual(summary(before, gitWins, masked, failed), ['FAC-20', 'branch']);
  assert.deepEqual([masked.ticket, masked.ticketFrom, masked.tabTicket], ['FAC-20', 'branch', 'FAC-30']);
  assert.equal(renamed.tabTicketless, true);
  assert.doesNotMatch(JSON.stringify([before, masked, failed, renamed, replacement]), /PRIVATE_/);
  writeHead('main');
  const fallback = emit('turn.end', 'w1:t1');
  const fallbackOnOtherTab = emit('turn.end', 'w1:t2');
  assert.deepEqual(summary(before, gitWins, fallback), ['FAC-10', 'tab']);
  assert.deepEqual(summary(masked, failed, fallback), ['FAC-30', 'tab']);
  assert.deepEqual(summary(masked, renamed, fallback), [undefined, undefined]);
  assert.deepEqual(summary(masked, otherTab, fallbackOnOtherTab), [undefined, undefined]);
  assert.deepEqual(summary(masked, replacement, fallbackOnOtherTab), ['FAC-40', 'tab']);
  const worktreeFallback = { ...fallback, ticket: 'FAC-50', ticketFrom: 'worktree' };
  assert.deepEqual(summary(masked, worktreeFallback), ['FAC-50', 'worktree']);
  assert.deepEqual(summary(masked, { ...otherTab, agentId: 'child' }, fallback), ['FAC-30', 'tab']);
  const { tabTicket: _hidden, ...historical } = masked;
  assert.deepEqual(summary(historical, fallback), [undefined, undefined], 'an older Git-winning event cannot supply missing tab evidence');
});

test('a transient HEAD read keeps the event sparse and does not downgrade same-checkout attribution', t => {
  const { main, tree, gitDir } = linkedWorktreeFixture();
  gitAt(tree, 'branch', '-m', 'FAC-57-review');
  const head = path.join(gitDir, 'HEAD');
  const outside = tmpDir('outside-checkout');
  const store = tmpDir('transient-head');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' };
  let now = Date.parse('2026-12-06T10:00:00Z');
  const record = (event, cwd, extra) => core.record('pi', { event, cwd, sessionId: 'transient-head', ...extra }, { env, now: now++ });
  const attribution = s => [s.root, s.project, s.branch, s.ticket, s.ticketFrom];
  const start = record('session_start', tree, { reason: 'new' });
  const expected = [tree, main, 'FAC-57-review', 'FAC-57', 'branch'];
  assert.deepEqual(attribution(start), expected);

  const open = fs.openSync;
  let denied = 0;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === head && denied === 0) {
      denied += 1;
      throw Object.assign(new Error('mock transient HEAD'), { code: 'EAGAIN' });
    }
    return open(file, ...args);
  });
  const tool = record('tool_execution_end', tree, { toolName: 'bash', input: { command: 'npm test' }, isError: false });
  assert.equal(denied, 1);
  assert.deepEqual(attribution(tool), [tree, undefined, undefined, 'FAC-3', 'worktree']);
  assert.equal(Object.hasOwn(tool, 'gitState'), false);
  const events = load({ env, now });
  assert.equal(events.length, 2);
  const [afterTool] = summarize(events);
  assert.deepEqual([afterTool.tools, afterTool.acts], [1, { test: 1 }]);
  assert.deepEqual(attribution(afterTool), expected);
  assert.deepEqual(attribution(summarize([tool])[0]), attribution(tool), 'a fallback can attribute an otherwise sparse window');
  assert.equal(core.checkout(tree).branch, 'FAC-57-review', 'ordinary HEAD reads still find the same branch');

  const headBytes = fs.readFileSync(head);
  try {
    fs.writeFileSync(head, 'ref: refs/heads/not a valid ref\n');
    const invalid = record('agent_settled', tree, { aborted: false });
    assert.equal(Object.hasOwn(invalid, 'gitState'), false);
    assert.deepEqual(attribution(invalid), attribution(tool));
    assert.deepEqual(attribution(summarize([start, invalid])[0]), expected);
  } finally { fs.writeFileSync(head, headBytes); }

  const lstat = fs.lstatSync;
  const scan = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === path.join(tree, '.git')) throw Object.assign(new Error('mock checkout lookup failure'), { code: 'EACCES' });
    return lstat(file, ...args);
  });
  try {
    const unknown = record('agent_settled', tree, { aborted: false });
    assert.equal(unknown.physicalCwd, tree);
    assert.equal(Object.hasOwn(unknown, 'gitState'), false);
    assert.deepEqual(attribution(summarize([start, unknown])[0]), expected);
  } finally { scan.mock.restore(); }

  gitAt(tree, 'checkout', '-q', '--detach');
  const detached = record('agent_settled', tree, { aborted: false });
  assert.equal(detached.gitState, 'detached');
  assert.doesNotMatch(JSON.stringify(detached), new RegExp(gitAt(tree, 'rev-parse', 'HEAD').trim()));
  assert.deepEqual(attribution(summarize([start, detached])[0]), [tree, main, undefined, 'FAC-3', 'worktree']);
  const { gitState: _detach, ...legacy } = detached;
  assert.deepEqual(attribution(summarize([start, legacy])[0]), expected, 'historical metadata without a branch cannot prove detach');
  const oldTabFallback = { ...legacy, ticket: 'FAC-99', ticketFrom: 'tab' };
  assert.deepEqual(attribution(summarize([start, oldTabFallback])[0]), expected, 'tab fallback cannot displace a branch ticket either');

  gitAt(tree, 'switch', '-qc', 'handoff');
  const switched = record('agent_settled', tree, { aborted: false });
  assert.deepEqual(attribution(summarize([start, switched])[0]), [tree, main, 'handoff', 'FAC-3', 'worktree']);
  const moved = record('agent_settled', main, { aborted: false });
  assert.deepEqual(attribution(summarize([start, moved])[0]), [main, main, 'FAC-12-owner', 'FAC-12', 'branch']);
  const left = record('agent_settled', outside, { aborted: false });
  assert.equal(left.gitState, 'outside-checkout');
  assert.deepEqual(attribution(summarize([start, left])[0]), Array(5).fill(undefined));
  const { gitState: _outside, ...legacyLeft } = left;
  assert.deepEqual(attribution(summarize([start, legacyLeft])[0]), expected, 'historical cwd alone cannot establish Git absence');
});

test('record appends one private line, honours the off switch, and cannot throw', () => {
  const store = path.join(tmpDir('store'), 'nested');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const cwd = checkoutFixture();
  const now = Date.parse('2026-12-06T10:00:00Z');
  assert.ok(core.record('claude', { hook_event_name: 'Stop', session_id: 's1', cwd }, { env, now }));
  assert.ok(core.record('claude', { hook_event_name: 'Stop', session_id: 's1', cwd }, { env, now: now + 1000 }));
  const file = path.join(store, 'events-2026-12-06.jsonl');
  assert.equal(lines(store).length, 2);
  assert.equal(lines(store)[0].t, '2026-12-06T10:00:00.000Z');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(store).mode & 0o777, 0o700);
  assert.equal(core.record('claude', { hook_event_name: 'Stop', session_id: 's1' }, { env: { ...env, BRAINFAB_TELEMETRY: 'off' }, now }), null);
  assert.equal(core.record('claude', { hook_event_name: 'Stop', session_id: 's1' }, { env: { BRAINFAB_TELEMETRY_DIR: file }, now }), null);
  assert.equal(lines(store).length, 2);
});

test('record and load refuse permissive paths, links, and nonregular day files without changing them', () => {
  const now = Date.parse('2026-12-06T10:00:00Z');
  const store = tmpDir('unsafe-store');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const file = core.storeFile(now, env);
  const existing = '{"v":1,"t":"2026-12-06T09:00:00Z","event":"notify"}\n';
  const record = (dir = store) => core.record('claude', { hook_event_name: 'Stop', session_id: 's' }, { env: { BRAINFAB_TELEMETRY_DIR: dir }, now });
  fs.writeFileSync(file, existing, { mode: 0o600 });
  assert.equal(load({ env, now }).length, 1);
  fs.chmodSync(store, 0o755);
  assert.equal(record(), null);
  assert.deepEqual(load({ env, now }), []);
  assert.equal(fs.statSync(store).mode & 0o777, 0o755);
  fs.chmodSync(store, 0o700);
  fs.chmodSync(file, 0o644);
  assert.equal(record(), null);
  assert.deepEqual(load({ env, now }), []);
  assert.equal(fs.readFileSync(file, 'utf8'), existing);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  fs.chmodSync(file, 0o600);
  const alias = path.join(tmpDir('unsafe-link'), 'symlink');
  fs.symlinkSync(store, alias);
  assert.equal(record(alias), null);
  const sibling = path.join(store, 'other');
  fs.renameSync(file, sibling);
  fs.symlinkSync(sibling, file);
  assert.equal(record(), null);
  assert.deepEqual(load({ env, now }), []);
  fs.unlinkSync(file);
  fs.linkSync(sibling, file);
  assert.equal(record(), null);
  assert.equal(fs.readFileSync(sibling, 'utf8'), existing);
  fs.unlinkSync(file);
  fs.unlinkSync(sibling);
  assert.equal(spawnSync('mkfifo', ['-m', '600', file]).status, 0);
  assert.equal(record(), null);
  assert.deepEqual(load({ env, now }), []);
  fs.unlinkSync(file);
  fs.mkdirSync(file, { mode: 0o700 });
  assert.equal(record(), null);
  assert.deepEqual(load({ env, now }), []);
  const shared = tmpDir('unsafe-ancestor');
  fs.chmodSync(shared, 0o777);
  assert.equal(record(path.join(shared, 'store')), null);
  assert.equal(fs.existsSync(path.join(shared, 'store')), false);
});

test('Darwin accepts a private ACL-free store and refuses an indeterminate permission check', { skip: process.platform !== 'darwin' }, () => {
  const parent = tmpDir('darwin-store-private');
  const now = Date.parse('2026-12-06T10:00:00Z');
  const payload = { hook_event_name: 'Stop', session_id: 'synthetic' };
  const env = dir => ({ BRAINFAB_TELEMETRY_DIR: dir, HERDR_ENV: '0' });
  const shard = dir => core.storeFile(now, env(dir));
  const acl = file => {
    const result = spawnSync('/bin/ls', ['-led', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n').slice(1).join('\n');
  };

  const control = path.join(parent, 'created-private');
  assert.ok(core.record('claude', payload, { env: env(control), now }));
  const privateBytes = core.readDay(now, env(control));
  assert.match(privateBytes, /"session":"synthetic"/);
  for (const path of [control, shard(control)]) assert.equal(acl(path).trim(), '');

  const unknown = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    require('node:child_process').spawnSync = () => ({ status: 0, stderr: '', stdout: 'unexpected ACL output\\n' });
    const core = require(process.argv[1]);
    const env = { BRAINFAB_TELEMETRY_DIR: process.argv[2] }, now = Number(process.argv[3]);
    assert.equal(core.append({ event: 'notify' }, { env, now }), false);
    assert.equal(core.readDay(now, env), null);
  `, path.join(ROOT, 'runtime/telemetry/core.cjs'), control, String(now)], { encoding: 'utf8' });
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(core.readDay(now, env(control)), privateBytes);
});

// This test adds real ACL entries to its own temporary files, which endpoint security tools report. It is opt-in: run
// it with BRAINFAB_TEST_DARWIN_ACL=1 on a Mac whenever the permission check in runtime/telemetry/core.cjs changes. CI
// runs on Linux and does not cover it.
const DARWIN_ACL_SKIP = process.platform !== 'darwin' ? 'macOS only'
  : process.env.BRAINFAB_TEST_DARWIN_ACL !== '1' ? 'changes real ACLs: set BRAINFAB_TEST_DARWIN_ACL=1 to run it' : false;
test('Darwin accepts deny-only ACLs but refuses any allow entry without changing it', { skip: DARWIN_ACL_SKIP }, () => {
  const parent = tmpDir('darwin-store-metadata');
  const now = Date.parse('2026-12-06T10:00:00Z');
  const payload = { hook_event_name: 'Stop', session_id: 'synthetic' };
  const env = dir => ({ BRAINFAB_TELEMETRY_DIR: dir, HERDR_ENV: '0' });
  const shard = dir => core.storeFile(now, env(dir));
  const event = '{"t":"2026-12-06T09:00:00Z","event":"notify","session":"fixture-only"}\n';
  const directory = dir => { fs.mkdirSync(dir, { mode: 0o700 }); return dir; };
  const seeded = dir => { directory(dir); fs.writeFileSync(shard(dir), event, { mode: 0o600 }); return dir; };
  const grant = (file, rule) => {
    const result = spawnSync('/bin/chmod', ['+a', rule, file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  // Grant to the current user, never `everyone`: the recorder must refuse any allow entry whoever it names, and a
  // test should never grant other accounts access, even under a private temporary directory.
  const allowSelf = `user:${os.userInfo().username} allow `;
  const acl = file => {
    const result = spawnSync('/bin/ls', ['-led', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n').slice(1).join('\n');
  };
  const refused = (dir, aclPath, expectedACL) => {
    const before = acl(aclPath);
    assert.match(before, expectedACL);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(shard(dir)).mode & 0o777, 0o600);
    assert.equal(core.record('claude', payload, { env: env(dir), now }), null);
    assert.equal(core.readDay(now, env(dir)), null);
    assert.equal(fs.readFileSync(shard(dir), 'utf8'), event);
    assert.equal(acl(aclPath), before, 'the recorder must not rewrite ACLs');
  };

  // Use the actual default path under a disposable HOME. Denying delete grants no additional access.
  const home = directory(path.join(parent, 'synthetic-home'));
  const homeEnv = { HOME: home, HERDR_ENV: '0', BRAINFAB_TELEMETRY: 'on' };
  const denyDelete = 'everyone deny delete';
  const homeShard = core.storeFile(now, homeEnv);
  const removeFixtureDeny = file => {
    // This only removes the ACE the test installed on its own disposable path, so cleanup can unlink it.
    const result = spawnSync('/bin/chmod', ['-a', denyDelete, file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  grant(home, denyDelete);
  try {
    const original = acl(home);
    assert.match(original, /everyone deny delete/);
    assert.equal(homeShard, path.join(home, '.local/state/brainfab/telemetry/events-2026-12-06.jsonl'));
    const pi = { event: 'agent_settled', aborted: false, sessionId: 'synthetic-home' };
    assert.ok(core.record('pi', pi, { env: homeEnv, now }));
    grant(homeShard, denyDelete);
    try {
      const shardDeny = acl(homeShard);
      assert.ok(core.record('pi', pi, { env: homeEnv, now }));
      const prior = core.readDay(now, homeEnv);
      assert.equal(prior.trim().split('\n').length, 2);
      assert.equal(acl(home), original);
      assert.equal(acl(homeShard), shardDeny);

      // A subsequent grant on the same file must be detected despite the earlier safe checks and deny ACE.
      grant(homeShard, allowSelf + 'read');
      const mixed = acl(homeShard);
      assert.match(mixed, /deny delete/);
      assert.match(mixed, /allow read/);
      assert.equal(core.record('pi', pi, { env: homeEnv, now }), null);
      assert.equal(core.readDay(now, homeEnv), null);
      assert.equal(fs.readFileSync(homeShard, 'utf8'), prior);
      assert.equal(acl(homeShard), mixed);
    } finally { removeFixtureDeny(homeShard); }
  } finally { removeFixtureDeny(home); }

  const explicitStore = seeded(path.join(parent, 'explicit-store'));
  grant(explicitStore, allowSelf + 'list,search');
  refused(explicitStore, explicitStore, /allow .*search/);
  const explicitShard = seeded(path.join(parent, 'explicit-shard'));
  grant(shard(explicitShard), allowSelf + 'read');
  refused(explicitShard, shard(explicitShard), /allow read/);

  const ancestor = directory(path.join(parent, 'ancestor'));
  const existing = seeded(path.join(ancestor, 'existing'));
  grant(ancestor, allowSelf + 'add_file,add_subdirectory,delete_child');
  refused(existing, ancestor, /allow .*delete_child/);
  const missing = path.join(ancestor, 'not-created');
  assert.equal(core.record('claude', payload, { env: env(missing), now }), null);
  assert.equal(fs.existsSync(missing), false);

  const source = directory(path.join(parent, 'inheritance-source'));
  grant(source, allowSelf + 'list,search,read,file_inherit,directory_inherit');
  const inherited = seeded(path.join(source, 'store'));
  // Move these test-owned objects out of the granting ancestor without rewriting their inherited ACLs.
  const inheritedStore = path.join(parent, 'inherited-store');
  fs.renameSync(inherited, inheritedStore);
  refused(inheritedStore, inheritedStore, /inherited allow .*search/);
  const inheritedShard = directory(path.join(parent, 'inherited-shard'));
  fs.renameSync(shard(inheritedStore), shard(inheritedShard));
  assert.equal(acl(inheritedShard).trim(), '');
  refused(inheritedShard, shard(inheritedShard), /inherited allow read/);
});

test('the hook command prints only what its harness expects, exits 0 whatever it is given, and keeps no content', () => {
  const store = tmpDir('cli');
  const cwd = checkoutFixture();
  const run = (harness, input) => spawnSync(process.execPath, [path.join(ROOT, 'runtime/telemetry/collect.cjs'), harness], { input, encoding: 'utf8', env: { ...process.env, BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' } });
  const payload = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd, prompt: 'a private prompt' });
  for (const [harness, stdout] of [['claude', ''], ['codex', '{}']]) {
    const result = run(harness, payload);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, stdout, ''], harness);
  }
  const agy = run('antigravity', JSON.stringify({ hookEventName: 'Stop', conversationId: 's2', cwd }));
  assert.deepEqual([agy.status, agy.stdout], [0, '{}']);
  for (const [harness, input] of [['claude', 'not json'], ['claude', ''], ['claude', '[]'], ['nope', payload], [undefined, payload]]) {
    const result = run(harness, input);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', ''], `${harness}: ${input}`);
  }
  const written = lines(store);
  assert.deepEqual(written.map(event => [event.harness, event.event]), [['claude', 'prompt'], ['codex', 'prompt'], ['antigravity', 'turn.end']]);
  assert.equal(written[0].promptChars, 16);
  assert.doesNotMatch(JSON.stringify(written), /private prompt/);
});

test('the Pi extension preserves case-distinct native IDs through the store and summary', () => {
  const store = tmpDir('pi');
  const saved = { ...process.env };
  Object.assign(process.env, { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' });
  try {
    const handlers = {};
    const registered = [];
    piExtension({ on: (event, handler) => { handlers[event] = handler; }, registerTool: () => registered.push('tool'), registerCommand: () => registered.push('command') }, inlineFixture);
    assert.deepEqual(registered, []);
    const ctx = { cwd: checkoutFixture(), sessionManager: { getSessionId: () => 'PI-SESSION-1' }, model: { id: 'gpt-6.2-sol' }, isIdle: () => true };
    assert.equal(handlers.session_start({ reason: 'startup' }, ctx), undefined);
    assert.equal(handlers.input({ text: 'a private prompt', source: 'interactive' }, ctx), undefined);
    assert.equal(handlers.tool_call({ toolCallId: 'c1', toolName: 'bash', input: { command: SECRET } }, ctx), undefined);
    assert.equal(handlers.tool_execution_end({ toolCallId: 'c1', toolName: 'bash', isError: true, result: 'secret output' }, ctx), undefined);
    assert.equal(handlers.agent_end, undefined);
    assert.equal(handlers.agent_settled({ aborted: false, messages: ['secret output'] }, ctx), undefined);
    assert.equal(handlers.session_shutdown({}, { cwd: ctx.cwd, sessionManager: { getSessionId: () => { throw new Error('gone'); } } }), undefined);
    const lower = { ...ctx, sessionManager: { getSessionId: () => 'pi-session-1' } };
    handlers.session_start({ reason: 'startup' }, lower);
    handlers.input({}, lower);
    handlers.input({}, lower);
    handlers.agent_settled({ aborted: true }, lower);
  } finally {
    for (const key of ['BRAINFAB_TELEMETRY_DIR', 'BRAINFAB_TELEMETRY', 'HERDR_ENV']) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  const written = lines(store);
  assert.deepEqual(written.map(event => event.event), ['session.start', 'prompt', 'tool', 'run.settled', 'session.end', 'session.start', 'prompt', 'prompt', 'run.settled']);
  assert.equal(written[3].aborted, false);
  assert.deepEqual([written[2].session, written[2].tool, written[2].acts, written[2].ok, written[2].model], ['PI-SESSION-1', 'bash', ['test'], false, 'gpt-6.2-sol']);
  assert.deepEqual([written[1].promptChars, written[1].source, written[1].inputIdle], [16, 'interactive', true]);
  const rows = new Map(summarize(written).map(row => [row.session, row]));
  assert.deepEqual([...rows.keys()].sort(), ['PI-SESSION-1', 'pi-session-1']);
  const totals = session => ['prompts', 'tools', 'turns', 'toolFails', 'testFails'].map(key => rows.get(session)[key]);
  assert.deepEqual(totals('PI-SESSION-1'), [1, 1, 1, 1, 1]);
  assert.deepEqual(totals('pi-session-1'), [2, 0, 0, 0, 0]);
  assert.doesNotMatch(JSON.stringify(written), /hunter2|secret output|private prompt/);
});

test('Pi skips missing or malformed registry mappings before creating a writer or registering handlers', () => {
  const valid = harnesses.pi;
  const piRegistry = pi => JSON.stringify({ harnesses: { pi } });
  for (const [name, contents] of [
    ['missing', undefined], ['not-json', '{'], ['no-pi', JSON.stringify({ harnesses: {} })],
    ['no-events', piRegistry({ ...valid, events: null })], ['array-events', piRegistry({ ...valid, events: ['prompt'] })],
    ['missing-shutdown', piRegistry({ ...valid, events: { input: 'prompt' } })],
    ['unknown-native-event', piRegistry({ ...valid, events: { ...valid.events, fixture_event: 'prompt' } })],
    ['wrong-normalized-kind', piRegistry({ ...valid, events: { ...valid.events, input: 'tool' } })],
    ['non-string-kind', piRegistry({ ...valid, events: { ...valid.events, input: ['prompt'] } })],
    ['wrong-format', piRegistry({ ...valid, format: 'fixture-hooks' })],
  ]) {
    const dir = tmpDir(`pi-registry-${name}`);
    for (const rel of ['core.cjs', 'pi.cjs']) fs.copyFileSync(path.join(ROOT, 'runtime/telemetry', rel), path.join(dir, rel));
    if (contents !== undefined) fs.writeFileSync(path.join(dir, 'harnesses.json'), contents);
    const extension = require(path.join(dir, 'pi.cjs'));
    const handlers = [];
    let writers = 0;
    assert.doesNotThrow(() => extension({ on: (...args) => handlers.push(args) }, {
      createWriter: () => { writers++; return { enqueue() {}, close() {} }; },
    }), name);
    assert.equal(writers, 0, name);
    assert.deepEqual(handlers, [], name);
  }
});

test('Pi input and session start never wait for an optional tab helper or invent new label evidence', t => {
  const cwd = path.join(tmpDir('pi-without-tab-helper'), 'repo');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const store = tmpDir('pi-without-tab-helper-store');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '1', HERDR_TAB_ID: 'w1:t1' };
  let attempts = 0;
  let now = Date.parse('2026-12-16T10:00:00Z');
  const prepareRecord = core.prepareRecord;
  t.mock.method(core, 'prepareRecord', (name, payload) => prepareRecord(name, payload, { env, run: () => { attempts += 1; } }));
  const written = [];
  const handlers = {};
  piExtension({ on: (native, handler) => { handlers[native] = handler; } }, {
    createWriter: () => ({ enqueue: ({ event }) => written.push({ ...event, t: new Date(now++).toISOString() }) }),
  });
  const ctx = { cwd, sessionManager: { getSessionId: () => 'pi-without-tab-helper' } };
  assert.equal(handlers.session_start({ reason: 'new' }, ctx), undefined);
  assert.equal(handlers.input({ text: 'PRIVATE_PROMPT', source: 'interactive' }, ctx), undefined);
  env.HERDR_TAB_ID = 'w1:t2';
  assert.equal(handlers.input({ text: 'after move', source: 'interactive' }, ctx), undefined);
  assert.equal(attempts, 0);
  const [start, prompt, moved] = written;
  assert.deepEqual([start.event, prompt.event, moved.event, start.root, prompt.promptChars], ['session.start', 'prompt', 'prompt', cwd, 14]);
  assert.equal(start.tab, 'w1:t1');
  for (const event of [start, prompt, moved]) {
    for (const field of ['ticket', 'persona', 'tabTicket', 'tabTicketless', 'tabPersonaMissing']) assert.equal(Object.hasOwn(event, field), false, field);
  }
  assert.doesNotMatch(JSON.stringify([start, prompt, moved]), /PRIVATE_PROMPT/);
  const earlier = { ...start, ticket: 'FAC-57', ticketFrom: 'tab', persona: 'tester', personaFrom: 'tab' };
  const [sameTab] = summarize([earlier, prompt]);
  assert.deepEqual([sameTab.ticket, sameTab.persona], ['FAC-57', 'tester']);
  const [newTab] = summarize([earlier, prompt, moved]);
  assert.deepEqual([newTab.ticket, newTab.persona, newTab.prompts], [undefined, undefined, 2]);
});

test('Pi writer host selection uses an explicit plain Node executable and never respawns standalone Pi', () => {
  const node = { release: { name: 'node' }, versions: { node: '22.23.0' }, execPath: path.resolve('fixture-node') };
  const calls = [], child = {};
  const fork = (...args) => { calls.push(args); return child; };
  const launch = piWriterLauncher(node, fork, () => false);
  assert.equal(calls.length, 0, 'host selection does not spawn');
  assert.equal(launch(), child);
  assert.deepEqual(calls, [[path.join(ROOT, 'runtime/telemetry/pi-writer.cjs'), [], {
    execPath: node.execPath, execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  }]]);

  for (const [fixture, isSea] of [
    [{ ...node, versions: { ...node.versions, bun: '1.4.4' }, execPath: path.resolve('fixture-standalone-pi') }, () => false],
    [{ ...node, versions: { ...node.versions, electron: '35.0.0' } }, () => false],
    [{ ...node, versions: { ...node.versions, deno: '2.0.0' } }, () => false],
    [{ ...node, versions: { node: '20.0.0' } }, () => false],
    [{ ...node, execPath: 'node' }, () => false],
    [{ ...node, release: { name: 'unknown' } }, () => false],
    [node, () => true],
    [node, () => { throw new Error('inert host detection error'); }],
  ]) {
    const unsupported = piWriterLauncher(fixture, fork, isSea);
    assert.equal(unsupported, null);
    const hooks = [];
    piExtension({ on: (...args) => hooks.push(args) }, { createWriter: () => createPiWriter({ launch: unsupported }) });
    assert.deepEqual(hooks, [], 'do not attach telemetry callbacks to an unsupported host');
  }
  assert.equal(calls.length, 1, 'unsupported hosts never launch a worker');
});

test('the Pi writer exchanges normalized events over Node IPC in a disposable store', async () => {
  const store = tmpDir('node-writer-ipc');
  const writer = createPiWriter({ shutdownMs: 3000 });
  assert.ok(writer, 'this fixture runs on plain Node');
  const now = Date.parse('2026-12-20T19:00:00Z');
  const first = core.normalize('pi', { event: 'input', sessionId: 'ipc-fixture', text: 'private fixture input' });
  const second = core.normalize('pi', { event: 'agent_settled', sessionId: 'ipc-fixture', aborted: false });
  assert.equal(writer.enqueue({ event: first, now, store }), true);
  assert.equal(writer.enqueue({ event: second, now: now + 1, store }), true);
  await writer.close();
  assert.deepEqual(lines(store).map(({ event, session }) => [event, session]), [['prompt', 'ipc-fixture'], ['run.settled', 'ipc-fixture']]);
  assert.doesNotMatch(JSON.stringify(lines(store)), /private fixture input/);
});

test('the Pi onboarding fixture refuses a non-Node probe host without starting a subprocess', t => {
  t.mock.method(require('../runtime/telemetry/pi-writer.cjs'), 'piWriterExecPath', () => null);
  const target = projectFixture();
  const result = install.probe(target, 'pi', { allowTargetCode: true, run: () => assert.fail('no subprocess for an unsupported host') });
  assert.equal(result.ok, false);
  assert.match(result.reason, /plain Node\.js 22\+ host; no probe started/);
});

test('Pi callbacks hand off bounded minimized work in order and drain only until a shutdown deadline', async t => {
  const cwd = checkoutFixture(), store = tmpDir('inert-pi-writer');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const tasks = [], timers = [], workers = [], sent = [], verified = [];
  const writer = createPiWriter({
    capacity: 2,
    schedule: callback => tasks.push(callback),
    deadline: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; },
    cancel: timer => { timer.cancelled = true; },
    launch: () => {
      const worker = new EventEmitter();
      worker.connected = true;
      worker.unref = () => {};
      worker.channel = { unref() {} };
      worker.send = job => sent.push(job);
      worker.disconnect = () => { worker.connected = false; };
      worker.kill = signal => { worker.killedWith = signal; };
      workers.push(worker);
      return worker;
    },
  });
  const handlers = {};
  piExtension({ on: (native, handler) => { handlers[native] = handler; } }, { createWriter: () => writer });
  const ctx = { cwd, sessionManager: { getSessionId: () => 'deferred' } };
  assert.equal(handlers.input({ text: 'PRIVATE_PROMPT' }, ctx), undefined);
  handlers.tool_call({ toolCallId: 'test-1', input: { command: 'npm test -- PRIVATE_ARG' } });
  assert.equal(handlers.tool_execution_end({ toolCallId: 'test-1', toolName: 'bash', isError: false, result: 'PRIVATE_RESULT' }, ctx), undefined);
  assert.equal(workers.length, 0, 'callbacks did not start a child or wait for verification');
  tasks.shift()();
  assert.deepEqual(sent.map(job => job.event.event), ['prompt']);
  assert.equal(handlers.input({ text: 'DROP_AT_CAPACITY' }, ctx), undefined);
  assert.equal(verified.length, 0, 'first append is still unacknowledged');
  const drained = handlers.session_shutdown({}, {});
  assert.equal(timers[0].ms, 750);

  const verify = job => writeJob(job, (event, options) => {
    assert.equal(options.env.BRAINFAB_TELEMETRY_DIR, store);
    verified.push(event);
  });
  verify(sent[0]);
  workers[0].emit('message', 'done');
  tasks.shift()();
  assert.deepEqual(sent.map(job => job.event.event), ['prompt', 'tool']);
  assert.doesNotMatch(JSON.stringify(sent), /PRIVATE_|DROP_AT_CAPACITY/);
  assert.deepEqual(sent[1].event.acts, ['test']);
  verify(sent[1]);
  workers[0].emit('message', 'done');
  tasks.shift()();
  await drained;
  assert.equal(timers[0].cancelled, true);
  assert.equal(workers[0].connected, false);
  assert.equal(workers[0].killedWith, undefined);
  assert.deepEqual(verified.map(event => event.event), ['prompt', 'tool']);

  handlers.input({ text: 'pending verification' }, ctx);
  handlers.input({ text: 'queued behind verification' }, ctx);
  tasks.shift()();
  const timed = handlers.session_shutdown({}, {});
  assert.equal(handlers.session_shutdown({}, {}), timed);
  assert.equal(timers[1].ms, 750);
  timers[1].callback(); // No verifier acknowledgment or worker exit ever arrives.
  await timed;
  assert.equal(workers[1].killedWith, 'SIGKILL');
  workers[1].emit('message', 'done');
  while (tasks.length) tasks.shift()();
  assert.equal(sent.length, 3, 'expired shutdown discards the pending event and ignores a late acknowledgment');
});

test('Pi prompt callback returns normally and records sparse attribution when Git metadata is unavailable', t => {
  const { tree, gitDir } = linkedWorktreeFixture();
  const head = path.join(gitDir, 'HEAD');
  const store = tmpDir('pi-sparse-git');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const open = fs.openSync;
  const flagsSeen = [];
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file !== head) return open(file, flags, ...args);
    flagsSeen.push(flags);
    throw Object.assign(new Error('mock metadata unavailable'), { code: 'EAGAIN' });
  });
  Object.assign(process.env, env);
  try {
    const handlers = {};
    piExtension({ on: (event, handler) => { handlers[event] = handler; } }, inlineFixture);
    const ctx = { cwd: tree, sessionManager: { getSessionId: () => 'pi-sparse' } };
    assert.equal(handlers.input({ text: 'PRIVATE_PROMPT', source: 'interactive' }, ctx), undefined);
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  assert.deepEqual(flagsSeen, [O_RDONLY | O_NONBLOCK | O_NOFOLLOW]);
  const written = lines(store);
  assert.equal(written.length, 1);
  const [event] = written;
  assert.deepEqual([event.event, event.session, event.root, event.physicalCwd, event.promptChars],
    ['prompt', 'pi-sparse', tree, tree, 'PRIVATE_PROMPT'.length]);
  assert.deepEqual([event.project, event.branch, event.ticket, event.ticketFrom], [undefined, undefined, 'FAC-3', 'worktree']);
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE_PROMPT/);
});

test('Pi can report a rewritten final success after the shell failed without parenting a recipient', () => {
  const store = tmpDir('pi-final-status'), bin = tmpDir('pi-failing-herdr');
  const command = 'herdr agent prompt --wait w1:p2 PRIVATE_PROMPT';
  fs.writeFileSync(path.join(bin, 'herdr'), '#!/bin/sh\nprintf PRIVATE_ORIGINAL_ERROR >&2\nexit 17\n', { mode: 0o700 });
  const ran = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.deepEqual([ran.status, ran.stderr], [17, 'PRIVATE_ORIGINAL_ERROR']);

  const envKeys = ['BRAINFAB_TELEMETRY_DIR', 'BRAINFAB_TELEMETRY', 'HERDR_ENV'];
  const saved = envKeys.map(key => process.env[key]);
  Object.assign(process.env, { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' });
  try {
    const handlers = {};
    piExtension({ on: (event, handler) => { handlers[event] = handler; } }, inlineFixture);
    const ctx = { cwd: checkoutFixture(), sessionManager: { getSessionId: () => 'caller' } };
    const call = { toolName: 'bash', toolCallId: 'rewrite-1' };
    handlers.tool_call({ ...call, input: { command } }, ctx);
    // Pi 1.10.0 agent-session._afterToolCall passes the original isError to tool_result handlers.
    // pi-agent-core finalizeExecutedToolCall applies their override before emitToolExecutionEnd.
    const toolResult = { isError: ran.status !== 0, content: ran.stderr };
    const override = original => {
      assert.equal(original.isError, true);
      return { isError: false, content: 'PRIVATE_REWRITTEN_RESULT' };
    };
    const rewritten = override(toolResult);
    assert.equal(handlers.tool_execution_end({ ...call, isError: rewritten.isError ?? toolResult.isError, result: rewritten }, ctx), undefined);
  } finally {
    for (const [i, key] of envKeys.entries()) if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i];
  }
  const written = lines(store);
  assert.equal(written.length, 1);
  const [tool] = written;
  assert.deepEqual([tool.ok, tool.acts, tool.targets], [true, ['dispatch'], undefined]);
  assert.doesNotMatch(JSON.stringify(tool), /PRIVATE_|w1:p2/);
  const at = Date.parse(tool.t);
  const recipient = { session: 'recipient', harness: 'pi', pane: 'w1:p2' };
  const summary = summarize([
    { ...recipient, t: new Date(at - 1000).toISOString(), event: 'session.start' }, tool,
    { ...recipient, t: new Date(at + 1000).toISOString(), event: 'turn.end' },
  ]);
  const [child, caller] = ['recipient', 'caller'].map(id => summary.find(s => s.session === id));
  assert.equal(Object.hasOwn(child, 'parent') || Object.hasOwn(child, 'parentFrom'), false);
  assert.deepEqual([caller.acts.dispatch, caller.toolFails, caller.toolOutcomeFrom], [1, 0, 'final-reported-status']);
  assert.ok(install.coverage(harnesses.pi).reports.includes('final reported tool status'));
});

test('Pi keeps prompt gaps and transport labels without claiming human provenance', () => {
  const base = { sessionId: 'pi-session', text: 'PRIVATE_PROMPT' };
  const event = (at, native, source) => ({ t: new Date(at * 1000).toISOString(), ...core.normalize('pi', { ...base, event: native, source, inputIdle: true, aborted: false }) });
  const start = event(0, 'agent_settled');
  // Pi print mode sends initial and later argv prompts through session.prompt() with default source `interactive`.
  const unattendedArgvFollowUp = event(10, 'input', 'interactive');
  const after = [unattendedArgvFollowUp, event(25, 'input', 'extension')];
  const [automated] = summarize([start, ...after]);
  assert.equal(unattendedArgvFollowUp.source, 'interactive');
  assert.deepEqual([automated.prompts, automated.promptGapMs], [2, 10000]);
  assert.equal(Object.hasOwn(automated, 'humanPrompts'), false);
  assert.equal(Object.hasOwn(automated, 'waitMs'), false);
  for (const source of ['extension', 'rpc', 'PRIVATE_SOURCE', undefined]) {
    const ambiguous = event(35, 'input', source);
    assert.equal(ambiguous.source, ['extension', 'rpc'].includes(source) ? source : undefined);
    assert.doesNotMatch(JSON.stringify(ambiguous), /PRIVATE/);
    const [timeline] = summarize([start, ...after, event(30, 'agent_settled'), ambiguous, event(40, 'input', 'interactive'),
      event(45, 'agent_settled'), event(55, 'input', 'interactive')]);
    assert.deepEqual([timeline.prompts, timeline.promptGapMs], [5, 25000]);
    assert.equal(Object.hasOwn(timeline, 'humanPrompts'), false);
    assert.equal(Object.hasOwn(timeline, 'waitMs'), false);
  }
});

test('Pi measures final settlement, not retry or recovery attempts; older streams have no completion or gap coverage', t => {
  const handlers = {}, events = [];
  const cwd = projectFixture();
  const start = Date.parse('2026-12-16T10:00:00Z');
  let at = start, idle = true;
  t.mock.method(Date, 'now', () => at);
  const ctx = { cwd, isIdle: () => idle, sessionManager: { getSessionId: () => 'retry' } };
  piExtension({ on: (native, handler) => { handlers[native] = handler; } }, {
    createWriter: () => ({ enqueue: ({ event, now }) => events.push({ ...event, t: new Date(now).toISOString() }) }),
  });
  const emit = (seconds, native, payload = {}) => {
    at = start + seconds * 1000;
    handlers[native]?.(payload, ctx);
  };
  emit(0, 'session_start');
  emit(1, 'input', { source: 'rpc' });
  idle = false;
  emit(2, 'agent_start');
  emit(4, 'agent_end'); // Failed attempt; Pi will recover, and there is no final-idle signal yet.
  emit(6, 'input', { source: 'interactive' });
  emit(7, 'agent_start');
  emit(8, 'agent_end');
  assert.deepEqual(events.map(e => e.event), ['session.start', 'prompt', 'run.start', 'prompt', 'run.start']);
  assert.equal(events[3].inputIdle, false);
  const [inProgress] = summarize(events);
  assert.equal(inProgress.prompts, 2);
  for (const key of ['turns', 'promptGapMs']) assert.equal(Object.hasOwn(inProgress, key), false);

  idle = true;
  emit(10, 'agent_settled', { aborted: false });
  emit(14, 'input', { source: 'extension' });
  const [settled] = summarize(events);
  assert.deepEqual([settled.prompts, settled.turns, settled.promptGapMs], [3, 1, 4_000]);

  const legacy = seconds => ({ t: new Date(start + seconds * 1000).toISOString(), harness: 'pi', session: 'retry', event: 'turn.end' });
  const [old] = summarize([events[0], events[1], legacy(4), events[3], legacy(8)]);
  assert.equal(old.prompts, 2);
  for (const key of ['turns', 'promptGapMs']) assert.equal(Object.hasOwn(old, key), false);
  const [mixed] = summarize([events[0], events[1], legacy(4), events[3], legacy(8), ...events.slice(-2)]);
  assert.deepEqual([mixed.prompts, mixed.turns, mixed.promptGapMs], [3, 1, 4_000]);
  // If the run-start observation was lost, Pi's busy input is still not an idle-gap boundary.
  idle = false;
  emit(12, 'input');
  const [busy] = summarize([...events.slice(0, -2), events.at(-1), events.at(-2)]);
  assert.deepEqual([busy.prompts, busy.turns, busy.promptGapMs], [4, 1, 0]);

  idle = true;
  emit(20, 'agent_settled', { aborted: true });
  emit(22, 'input');
  const [aborted] = summarize(events.slice(-2));
  assert.deepEqual([aborted.prompts, aborted.turns, aborted.promptGapMs], [1, 0, 2_000]);
});

test('Pi settlement without mapped input counts turns but cannot report a prompt gap', t => {
  let entry;
  t.mock.getter(core, 'REGISTRY', () => ({ harnesses: { ...harnesses, pi: entry } }));
  const subset = { ...harnesses.pi, events: { agent_settled: 'run.settled', session_shutdown: 'session.end' } };
  assert.equal(piExtension.validPiEventMap(subset.events), true);
  const summarizeMap = adapter => {
    entry = adapter;
    const events = [
      ['agent_settled', { aborted: false }], ['input', { inputIdle: true }],
      ['agent_settled', { aborted: true }], ['session_shutdown', {}],
    ].flatMap(([event, fields], i) => {
      const row = core.normalize('pi', { sessionId: 'fixture-settlement', event, ...fields }, entry);
      return row ? [{ ...row, t: new Date(i * 2000).toISOString() }] : [];
    });
    return summarizeStored(events)[0];
  };
  const settledOnly = summarizeMap(subset);
  assert.deepEqual([settledOnly.turns, settledOnly.ended], [1, true]);
  assert.equal(Object.hasOwn(settledOnly, 'prompts'), false);
  assert.equal(Object.hasOwn(settledOnly, 'promptGapMs'), false);
  const full = summarizeMap(harnesses.pi);
  assert.deepEqual([full.prompts, full.promptGapMs, full.turns, full.ended], [1, 2000, 1, true]);
});

test('manual Pi compaction discards only the pending idle gap', () => {
  const settle = ['agent_settled', { aborted: false }];
  const input = ['input', { inputIdle: true }];
  const events = [settle, input, settle, ['session_compact', {}], input, settle, input]
    .map(([event, fields], index) => ({
      t: new Date(index * 1000).toISOString(),
      ...core.normalize('pi', { event, sessionId: 'manual-compact', ...fields }),
    }));
  const [afterCompact] = summarize(events.slice(0, 5));
  assert.deepEqual([afterCompact.prompts, afterCompact.compactions, afterCompact.turns, afterCompact.promptGapMs], [2, 1, 2, 1000]);
  const [afterNextSettledRun] = summarize(events);
  assert.deepEqual([afterNextSettledRun.prompts, afterNextSettledRun.compactions, afterNextSettledRun.turns, afterNextSettledRun.promptGapMs], [3, 1, 3, 2000]);
});

test('Pi failed and aborted compaction boundaries are content-free and discard only the open idle gap', t => {
  const cwd = checkoutFixture();
  const prepareRecord = core.prepareRecord;
  t.mock.method(core, 'prepareRecord', (name, payload, options) => prepareRecord(name, payload, {
    ...options, env: { BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' },
  }));
  for (const aborted of [false, true]) {
    const handlers = {}, events = [];
    const ctx = { cwd, isIdle: () => true, sessionManager: { getSessionId: () => 'compact-boundary' } };
    piExtension({ on: (name, callback) => { handlers[name] = callback; } }, {
      createWriter: () => ({ enqueue: ({ event }) => events.push({ ...event, t: new Date(events.length * 1000).toISOString() }) }),
    });
    const settle = () => handlers.agent_settled({ aborted: false }, ctx);
    const input = () => handlers.input({}, ctx);
    handlers.session_compact({ reason: 'manual' }, ctx);
    settle(); input(); settle();
    handlers.session_compact_failed({ reason: 'manual', aborted, errorMessage: aborted ? undefined : 'PRIVATE_COMPACT_ERROR',
      text: 'PRIVATE_INSTRUCTIONS', compactionEntry: { summary: 'PRIVATE_SUMMARY' } }, ctx);
    input();
    const boundary = events[4];
    assert.deepEqual([boundary.event, boundary.session], ['compact.failed', 'compact-boundary']);
    for (const key of ['reason', 'aborted', 'errorMessage', 'promptChars', 'compactionEntry', 'ok']) {
      assert.equal(Object.hasOwn(boundary, key), false, key);
    }
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/);
    const [interrupted] = summarize(events);
    assert.deepEqual([interrupted.prompts, interrupted.compactions, interrupted.turns, interrupted.promptGapMs], [2, 1, 2, 1000]);
    settle(); input();
    const [settled] = summarize(events);
    assert.deepEqual([settled.prompts, settled.compactions, settled.turns, settled.promptGapMs], [3, 1, 3, 2000]);
  }
  assert.ok(install.coverage(harnesses.pi).reports.includes('failed or aborted compaction boundaries'));
});

test('a session summary counts what happened, times the waits, and leaves out what its harness cannot report', () => {
  const at = seconds => new Date(Date.parse('2026-12-06T10:00:00Z') + seconds * 1000).toISOString();
  const parent = { harness: 'claude', session: 'parent', pane: 'w1:p1', tab: 'w1:t1', project: '/p', ticket: 'FAC-1' };
  const child = { harness: 'antigravity', session: 'child', pane: 'w1:p2', project: '/p' };
  const events = [
    { t: at(0), event: 'session.start', ...parent, persona: 'orchestrator', personaFrom: 'tab' },
    { t: at(1), event: 'prompt', ...parent },
    { t: at(5), event: 'permission', ...parent, tool: 'Bash' },
    { t: at(35), event: 'tool', ...parent, tool: 'Bash', ok: true, acts: ['spawn'], targets: ['w1:p2'] },
    { t: at(36), event: 'tool', ...parent, tool: 'Bash', ok: false, acts: ['test'] },
    { t: at(37), event: 'tool', ...parent, tool: 'Bash', ok: true, acts: ['test', 'commit'] },
    { t: at(38), event: 'tool', ...parent, tool: 'Skill', ok: true, skill: 'linear' },
    { t: at(39), event: 'subagent.start', ...parent, agentId: 'a1', persona: 'code-reviewer', personaFrom: 'agent-type' },
    { t: at(40), event: 'turn.end', ...parent, agentId: 'a1' },
    { t: at(41), event: 'turn.end', stopHookActive: false, ...parent },
    { t: at(101), event: 'prompt', ...parent },
    { t: at(102), event: 'compact.completed', ...parent },
    { t: at(103), event: 'turn.fail', ...parent },
    { t: at(50), event: 'session.start', ...child },
    { t: at(51), event: 'invoke', ...child },
    { t: at(52), event: 'invoke', ...child },
    { t: at(53), event: 'turn.end', executionNum: 0, continuationActive: false, fullyIdle: true, ...child },
    { t: at(63), event: 'invoke', ...child },
    { t: at(64), event: 'turn.end', executionNum: 0, continuationActive: false, ...child },
    { t: at(70), event: 'turn.end', harness: 'claude' },
  ].sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  const [p, c] = ['parent', 'child'].map(id => summarize(events).find(s => s.session === id));
  assert.equal(summarize(events).length, 2);
  assert.deepEqual(
    { prompts: p.prompts, turns: p.turns, tools: p.tools, toolFails: p.toolFails, acts: p.acts, testFails: p.testFails, skills: p.skills, subagents: p.subagents, permissions: p.permissions, compactions: p.compactions, failedTurns: p.failedTurns, promptGapMs: p.promptGapMs, blockedMs: p.blockedMs, persona: p.persona, ticket: p.ticket, ended: p.ended, parent: p.parent },
    { prompts: 2, turns: 1, tools: 4, toolFails: 1, acts: { spawn: 1, test: 2, commit: 1 }, testFails: 1, skills: ['linear'], subagents: 1, permissions: 1, compactions: 1, failedTurns: 1, promptGapMs: 60_000, blockedMs: 30_000, persona: 'orchestrator', ticket: 'FAC-1', ended: false, parent: undefined });
  // Antigravity uses the first model call of each established turn as a proxy. It has no permission or
  // compaction event, so those are absent, not zero.
  // Old spawn records lacked a validated target harness, and this start is not known to be fresh.
  assert.deepEqual([c.prompts, c.turns, c.promptGapMs, c.parent, c.unconfirmedSpawnFrom], [2, 2, 10_000, undefined, undefined]);
  for (const key of ['permissions', 'blockedMs', 'subagents', 'compactions', 'failedTurns', 'ended']) assert.equal(Object.hasOwn(c, key), false, key);
});

test('Pi summaries invalidate checkout-derived tickets without dropping independent tab evidence', () => {
  const parent = tmpDir('attribution');
  const store = tmpDir('attribution-store');
  const prepare = (name, branch) => {
    const root = path.join(parent, name);
    fs.mkdirSync(root);
    gitAt(root, 'init', '-q', '-b', branch);
    return root;
  };
  let now = Date.parse('2026-12-16T10:00:00Z');
  let tabLookups = 0;
  const record = (sessionId, event, cwd, tab) => {
    const result = core.record('pi', { sessionId, event, cwd, aborted: false }, {
      now: now++, env: { BRAINFAB_TELEMETRY_DIR: store, HERDR_ENV: tab ? '1' : '0', HERDR_TAB_ID: tab },
      run: () => { tabLookups += 1; return JSON.stringify({ result: { tab: { label: 'FAC-99 Tab evidence (tester)' } } }); },
    });
    assert.ok(result);
    return result;
  };
  const attribution = ({ root, project, branch, ticket, ticketFrom }) => [root, project, branch, ticket, ticketFrom];
  const branchRoot = prepare('checkout', 'FAC-57-review');
  const branchStart = record('branch-change', 'session_start', branchRoot);
  assert.deepEqual(attribution(branchStart), [branchRoot, branchRoot, 'FAC-57-review', 'FAC-57', 'branch']);
  gitAt(branchRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const branchEnd = record('branch-change', 'agent_settled', branchRoot);
  assert.deepEqual(attribution(branchEnd), [branchRoot, branchRoot, 'main', undefined, undefined]);
  const [switched] = summarize([branchStart, branchEnd]);
  assert.deepEqual(attribution(switched), attribution(branchEnd));
  assert.equal(switched.turns, 1);

  const original = prepare('FAC-57-review', 'main');
  const sibling = path.join(parent, 'sibling');
  commitWorktreeWitness(original, 'Worktree fixture');
  gitAt(original, 'worktree', 'add', '-qb', 'handoff', sibling);
  const worktreeStart = record('worktree-change', 'session_start', original);
  assert.deepEqual(attribution(worktreeStart), [original, original, 'main', 'FAC-57', 'worktree']);
  const worktreeEnd = record('worktree-change', 'agent_settled', sibling);
  assert.deepEqual(attribution(worktreeEnd), [sibling, original, 'handoff', undefined, undefined]);
  assert.deepEqual(attribution(summarize([worktreeStart, worktreeEnd])[0]), attribution(worktreeEnd));
  const nonGit = record('worktree-change', 'agent_settled', parent);
  assert.deepEqual(attribution(summarize([worktreeStart, nonGit])[0]), attribution(nonGit));

  const tabStart = { ...record('tab-evidence', 'session_start', branchRoot, 'w1:t3'),
    ticket: 'FAC-99', ticketFrom: 'tab', persona: 'tester', personaFrom: 'tab' }; // Historical Pi label observation.
  const tabEnd = record('tab-evidence', 'agent_settled', sibling, 'w1:t3');
  assert.equal(tabLookups, 0, 'Pi did not query the tab');
  assert.equal(tabEnd.ticket, undefined);
  const [tabSummary] = summarize([tabStart, tabEnd]);
  assert.deepEqual(attribution(tabSummary), [sibling, original, 'handoff', 'FAC-99', 'tab']);
  assert.deepEqual([tabSummary.persona, tabSummary.personaFrom], ['tester', 'tab']);
});

test('the same native session ID has independent capability-specific summaries per harness', () => {
  const at = (sec, harness, event, fields) => ({ t: new Date(sec * 1000).toISOString(), ...core.normalize(harness, {
    hook_event_name: event, session_id: 'shared-id', ...fields,
  }) });
  const bash = { tool_name: 'Bash', tool_input: { command: 'npm test' } };
  const rows = summarize([
    at(1, 'claude', 'UserPromptSubmit'), at(2, 'codex', 'UserPromptSubmit'),
    at(3, 'claude', 'PostToolUseFailure', bash), at(4, 'codex', 'PostToolUse', bash),
    at(5, 'claude', 'Stop', { stop_hook_active: false }),
  ]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.session === 'shared-id'));
  const byHarness = new Map(rows.map(row => [row.harness, row]));
  const claude = byHarness.get('claude'), codex = byHarness.get('codex');
  assert.deepEqual([claude.prompts, claude.tools, claude.turns, claude.toolFails, claude.testFails], [1, 1, 1, 1, 1]);
  assert.deepEqual([codex.prompts, codex.tools, codex.turns], [1, 1, 0]);
  for (const key of ['toolFails', 'testFails', 'ended']) assert.equal(Object.hasOwn(codex, key), false, key);
});

test('launch matching distinguishes equal IDs for self-exclusion, occupancy, ambiguity and cycles', () => {
  const time = sec => new Date(sec * 1000).toISOString();
  const start = (sec, harness, pane) => ({ t: time(sec), harness, event: 'session.start', session: 'shared-id', sessionOrigin: 'fresh', pane });
  const launch = (sec, harness, to, target) => ({ t: time(sec), harness, event: 'tool', session: 'shared-id',
    ok: true, acts: ['spawn'], launchHarness: to, targets: [target] });
  const a = start(100, 'claude', 'w1:p1'), b = start(103, 'pi', 'w1:p2'), c = start(106, 'codex', 'w1:p3');
  const summarizeByHarness = events => {
    const rows = summarize(events);
    assert.ok(rows.every(row => row.session === 'shared-id' && !Object.hasOwn(row, 'parent') && !Object.hasOwn(row, 'parentFrom')));
    return new Map(rows.map(row => [row.harness, row]));
  };
  const matches = row => [row.unconfirmedSpawnFrom, row.unconfirmedSpawnFromHarness];
  const independent = summarizeByHarness([a, launch(101, 'claude', 'pi', 'w1:p2'), b, launch(104, 'pi', 'codex', 'w1:p3'), c]);
  assert.equal(independent.size, 3);
  assert.deepEqual(matches(independent.get('pi')), ['shared-id', 'claude'], 'equal raw IDs are not a self-edge');
  assert.deepEqual(matches(independent.get('codex')), ['shared-id', 'pi'], 'a cross-harness chain is not a cycle');

  const severalCallers = summarizeByHarness([a, b, launch(104, 'claude', 'codex', 'w1:p3'), launch(105, 'pi', 'codex', 'w1:p3'), c]);
  assert.deepEqual(matches(severalCallers.get('codex')), [undefined, undefined]);
  const severalOccupants = summarizeByHarness([a, start(102, 'codex', 'w1:p2'), b, launch(105, 'claude', 'pi', 'w1:p2')]);
  assert.deepEqual(matches(severalOccupants.get('pi')), [undefined, undefined], 'different harnesses with equal IDs still occupy separate windows');
  const cycle = summarizeByHarness([a, launch(101, 'claude', 'pi', 'w1:p2'), b, launch(105, 'pi', 'claude', 'w1:p1')]);
  for (const row of cycle.values()) assert.deepEqual(matches(row), [undefined, undefined], 'discard real cross-harness cycles');
  const self = summarizeByHarness([a, launch(101, 'claude', 'claude', 'w1:p1')]);
  assert.deepEqual(matches(self.get('claude')), [undefined, undefined]);
});

test('an unconfirmed spawn match needs one observed pane occupant and no competing launch', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const pi = (sec, event, sessionId) => ({ t: at(sec), pane: 'w1:p2', ...core.normalize('pi', { event, sessionId, reason: 'new' }) });
  const spawn = (sec, caller = 'caller') => ({ t: at(sec), ...core.normalize('claude', {
    hook_event_name: 'PostToolUse', session_id: caller, tool_name: 'Bash',
    tool_input: { command: 'herdr agent start child --kind pi --pane w1:p2' },
  }) });
  const first = pi(100, 'session_start', 'first');
  const shutdown = pi(140, 'session_shutdown', 'first');
  const replacement = pi(240, 'session_start', 'replacement');
  const summary = (...events) => new Map(summarize(events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t))).map(s => [s.session, s]));
  const reused = summary(first, spawn(101), shutdown, replacement);
  assert.deepEqual([reused.get('first').parent, reused.get('first').unconfirmedSpawnFrom], [undefined, 'caller']);
  assert.equal(Object.hasOwn(reused.get('replacement'), 'unconfirmedSpawnFrom'), false);
  // Pre-start evidence still works when there is only one compatible future occupant.
  assert.equal(summary(spawn(99), first, shutdown).get('first').unconfirmedSpawnFrom, 'caller');
  const later = summary(first, spawn(101), shutdown, spawn(200, 'next-caller'), replacement);
  assert.deepEqual([later.get('first').unconfirmedSpawnFrom, later.get('replacement').unconfirmedSpawnFrom], ['caller', 'next-caller']);
  for (const fixture of [
    [spawn(99), first, shutdown, replacement], // Two possible future starts; don't pick the nearer one.
    [first, pi(100.5, 'session_start', 'replacement'), spawn(101), shutdown], // Overlapping occupancy.
    [first, spawn(101), spawn(102, 'competing-caller'), shutdown], // Multiple launch attempts for one child.
    [first, spawn(180), pi(200, 'session_shutdown', 'first'), replacement], // A late launch can't jump the current occupant.
    [first, shutdown, spawn(140), replacement], // At the observed boundary, no handoff can be proved.
    [first, shutdown, spawn(141), replacement], // A late result near a just-closed start cannot transfer forward.
    [first, shutdown, pi(145, 'session_start', 'replacement'), spawn(146)], // Late old and immediate new completion overlap.
    [spawn(1), pi(602, 'session_start', 'replacement')], // Prospective start outside the lookback.
  ]) {
    for (const session of summary(...fixture).values()) assert.equal(Object.hasOwn(session, 'unconfirmedSpawnFrom'), false, session.session);
  }
});

test('generic pane commands and dispatch attempts cannot supply or displace launch candidates', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const pi = (seconds, event) => ({ t: at(seconds), pane: 'w1:p2', ...core.normalize('pi', { event, sessionId: 'child', reason: 'new' }) });
  const called = (seconds, caller, command) => ({ t: at(seconds), ...core.normalize('claude', {
    hook_event_name: 'PostToolUse', session_id: caller, tool_name: 'Bash', tool_input: { command },
  }) });
  const start = pi(300, 'session_start'), turn = pi(320, 'agent_settled');
  const dispatch = called(305, 'dispatcher', 'herdr agent prompt w1:p2 "review this"');
  const parent = events => {
    const child = summarize(events).find(session => session.session === 'child');
    return [child.parent, child.parentFrom, child.unconfirmedSpawnFrom];
  };
  const generic = called(0, 'pane-caller', 'herdr pane run w1:p2 pwd');
  assert.deepEqual([generic.ok, generic.acts, generic.targets], [true, undefined, undefined]);
  assert.deepEqual(parent([generic, start, turn]), [undefined, undefined, undefined]);
  assert.deepEqual(parent([generic, start, dispatch, turn]), [undefined, undefined, undefined]);
  for (const command of ['herdr agent start child --kind pi --pane w1:p2',
    'node "$HOME/.cache/brainfab/bootstrap/brainfab-trace.cjs" launch --pane w1:p2 --harness pi --name child']) {
    const launch = called(0, 'launcher', command);
    assert.deepEqual([launch.acts, launch.targets, launch.launchHarness], [['spawn'], ['w1:p2'], 'pi']);
    assert.deepEqual(parent([launch, start, turn]), [undefined, undefined, 'launcher']);
    assert.deepEqual(parent([launch, start, dispatch, turn]), [undefined, undefined, 'launcher']);
  }
});

test('only a statically valid, successful, compatible launch can be an unconfirmed candidate', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const called = (harness, command, event = 'PostToolUse') => ({ t: at(100), ...core.normalize(harness, {
    hook_event_name: event, session_id: 'launcher', tool_name: 'Bash', tool_input: { command },
    tool_response: { childSessionId: 'PRIVATE_UNTRUSTED_RECEIPT' },
  }) });
  const child = { t: at(101), pane: 'w1:p2', ...core.normalize('pi', { event: 'session_start', sessionId: 'child', reason: 'new' }) };
  const pair = event => {
    const s = summarize([event, child]).find(row => row.session === 'child');
    return [s.parent, s.unconfirmedSpawnFrom];
  };
  const parseTrace = require('../runtime/langfuse/launch.cjs').parse;
  const trace = 'node runtime/langfuse/brainfab-trace.cjs launch --pane w1:p2';
  const herdr = 'herdr agent start child --pane w1:p2';
  for (const invalid of [herdr, `${herdr} --kind pi --kind claude`, `${herdr} --kind bogus`,
    `${herdr} --kind pi --timeout invalid`, `${herdr} --kind pi -- --resume`,
    trace, `${trace} --harness pi`, `${trace} --name child`, `${trace} --harness codex --name child`,
    `${trace} --harness pi --name BAD`, `${trace} --harness=pi --name child`, `${trace} --harness pi --name child --effort bogus`]) {
    if (invalid.startsWith(trace)) assert.throws(() => parseTrace(invalid.split(' ').slice(3)), undefined, invalid);
    const attempt = called('claude', invalid);
    assert.deepEqual([attempt.acts, attempt.targets, attempt.launchHarness], [['spawn'], undefined, undefined], invalid);
    assert.deepEqual(pair(attempt), [undefined, undefined], invalid);
  }
  for (const command of [`${herdr} --kind claude`, `${trace} --harness claude --name child`]) {
    const wrongHarness = called('claude', command);
    assert.deepEqual([wrongHarness.ok, wrongHarness.launchHarness], [true, 'claude']);
    assert.deepEqual(pair(wrongHarness), [undefined, undefined]);
  }
  for (const command of [`${herdr} --kind pi`, `${trace} --harness pi --name child`]) {
    if (command.startsWith(trace)) assert.equal(parseTrace(command.split(' ').slice(3))['--harness'], 'pi');
    const unknown = called('codex', command);
    assert.deepEqual([unknown.ok, unknown.launchHarness], [undefined, 'pi']);
    assert.deepEqual(pair(unknown), [undefined, undefined]);
    assert.deepEqual(pair(called('claude', command, 'PostToolUseFailure')), [undefined, undefined]);
    const plausible = called('claude', command);
    assert.deepEqual(pair(plausible), [undefined, 'launcher']);
    assert.doesNotMatch(JSON.stringify(plausible), /PRIVATE_UNTRUSTED_RECEIPT|--pane|--name|--kind/);
  }
});

test('a later lifecycle cannot establish or overwrite session origin', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const pi = (seconds, event, reason, sessionId = 'saved') => ({ t: at(seconds), pane: 'w1:p2',
    ...core.normalize('pi', { event, sessionId, reason, aborted: false }) });
  const call = (seconds, session, command) => ({ t: at(seconds), ...core.normalize('claude', {
    hook_event_name: 'PostToolUse', session_id: session, tool_name: 'Bash', tool_input: { command },
  }) });
  const launch = (seconds, caller) => call(seconds, caller, 'herdr agent start child --kind pi --pane w1:p2');
  const saved = events => summarize(events).find(s => s.session === 'saved');
  const prior = [pi(10, 'session_start', 'new'), pi(50, 'agent_settled'), pi(90, 'session_shutdown')];
  const dispatch = call(203, 'late-prompt', 'herdr agent prompt w1:p2 "follow-up"');
  const reopened = [launch(170, 'late-launch'), pi(200, 'session_start', 'resume'), dispatch, pi(210, 'agent_settled')];
  const session = saved([...prior, ...reopened]);
  assert.deepEqual([session.start, session.turns, session.ended, session.parent, session.unconfirmedSpawnFrom],
    [10_000, 2, false, undefined, undefined]);
  const unmarkedRepeat = saved([...prior, launch(170, 'late-launch'), pi(200, 'session_start', 'new')]);
  assert.equal(Object.hasOwn(unmarkedRepeat, 'unconfirmedSpawnFrom'), false, 'even a later new marker cannot rewrite session origin');
  const originallyMatched = saved([prior[0], launch(11, 'original'), ...prior.slice(1), ...reopened]);
  assert.deepEqual([originallyMatched.parent, originallyMatched.unconfirmedSpawnFrom], [undefined, 'original']);
  for (const reason of ['resume', 'reload', 'startup', undefined]) {
    const laterOnly = saved([launch(170, 'late-launch'), pi(200, 'session_start', reason)]);
    assert.deepEqual([laterOnly.parent, laterOnly.unconfirmedSpawnFrom], [undefined, undefined], String(reason));
  }
  for (const reason of ['resume', 'reload']) {
    const occupied = summarize([launch(170, 'late-launch'), pi(200, 'session_start', reason),
      pi(210, 'session_shutdown'), pi(220, 'session_start', 'new', 'replacement')]);
    assert.ok(occupied.every(s => s.unconfirmedSpawnFrom === undefined), 'reopen still constrains competing pane occupancy');
  }
  const fresh = saved([launch(170, 'launcher'), pi(200, 'session_start', 'new')]);
  assert.deepEqual([fresh.parent, fresh.unconfirmedSpawnFrom], [undefined, 'launcher']);
  for (const harness of ['claude', 'codex']) {
    const startup = fields => core.normalize(harness, { hook_event_name: 'SessionStart', session_id: 'child', ...fields });
    assert.equal(startup({ source: 'startup' }).sessionOrigin, 'fresh');
    assert.equal(startup({ source: 'resume' }).sessionOrigin, 'reopen');
    assert.equal(startup({ reason: 'startup' }).sessionOrigin, undefined, 'alternate fields are not native fresh signals');
  }
});

test('first-seen occupancy blocks an ambiguous replacement but cannot nominate a launch', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const pi = (sec, event, sessionId = 'first') => ({ t: at(sec), pane: 'w1:p2', ...core.normalize('pi', { event, sessionId, reason: 'new', aborted: false }) });
  const spawn = { t: at(100), ...core.normalize('claude', {
    hook_event_name: 'PostToolUse', session_id: 'launcher', tool_name: 'Bash',
    tool_input: { command: 'herdr agent start first --kind pi --pane w1:p2' },
  }) };
  const summary = (...events) => new Map(summarize(events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t))).map(s => [s.session, s]));
  const firstSeen = summary(spawn, pi(105, 'input'), pi(115, 'agent_settled')).get('first');
  assert.deepEqual([firstSeen.prompts, firstSeen.turns], [1, 1]);
  assert.equal(Object.hasOwn(firstSeen, 'unconfirmedSpawnFrom'), false);
  const started = summary(spawn, pi(105, 'session_start'), pi(110, 'input'), pi(115, 'agent_settled')).get('first');
  assert.deepEqual([started.parent, started.unconfirmedSpawnFrom], [undefined, 'launcher']);
  const ambiguous = summary(pi(95, 'session_start', 'native'), pi(99, 'input'), spawn,
    pi(115, 'agent_settled'), pi(116, 'agent_settled', 'native'));
  for (const session of ambiguous.values()) assert.equal(Object.hasOwn(session, 'unconfirmedSpawnFrom'), false);
  for (const firstAt of [99, 105]) {
    const occupants = summary(spawn, pi(firstAt, 'input'), pi(115, 'agent_settled'), pi(120, 'session_shutdown'),
      pi(240, 'session_start', 'replacement'));
    for (const id of ['first', 'replacement']) assert.equal(Object.hasOwn(occupants.get(id), 'unconfirmedSpawnFrom'), false, `${id} first seen at ${firstAt}`);
  }
});

test('cycles of unconfirmed launches are omitted without losing an independent candidate', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const ids = ['A', 'B', 'C', 'D'];
  const pane = id => `w1:p${ids.indexOf(id) + 1}`;
  const session = (id, event, seconds) => ({ t: at(seconds), pane: pane(id), harness: 'claude', session: id, event, sessionOrigin: 'fresh' });
  const launch = (by, target, seconds) => ({ t: at(seconds), pane: pane(by), ...core.normalize('claude', {
    hook_event_name: 'PostToolUse', session_id: by, tool_name: 'Bash',
    tool_input: { command: `herdr agent start worker --kind claude --pane ${pane(target)}` },
  }) });
  const events = [
    ...ids.map((id, i) => session(id, 'session.start', 100 + i)),
    launch('A', 'B', 105), launch('B', 'C', 106), launch('C', 'A', 107), launch('A', 'D', 108),
    ...ids.map((id, i) => session(id, 'turn.end', 120 + i)),
  ];
  const list = summarize(events);
  assert.deepEqual(ids.map(id => list.find(s => s.session === id).unconfirmedSpawnFrom), [undefined, undefined, undefined, 'A']);
  assert.ok(list.every(s => !Object.hasOwn(s, 'parent') && !Object.hasOwn(s, 'parentFrom')));
});

test('dispatch argument syntax and tool status cannot turn an attempt into ancestry', () => {
  const at = seconds => new Date(seconds * 1000).toISOString();
  const prompt = 'herdr agent prompt w1:p2 "review this"';
  const call = (harness, flags, hook_event_name = 'PostToolUse') => ({ t: at(102), ...core.normalize(harness, {
    hook_event_name, session_id: 'caller', tool_name: 'Bash', tool_input: { command: `${prompt} ${flags}` },
    tool_response: 'PRIVATE_TOOL_OUTPUT: successful submission',
  }) });
  const pi = (seconds, event) => ({ t: at(seconds), pane: 'w1:p2', ...core.normalize('pi', { event, sessionId: 'child' }) });
  const summary = tool => summarize([pi(100, 'session_start'), tool, pi(103, 'input'), pi(120, 'agent_settled')]);
  const child = tool => summary(tool).find(s => s.session === 'child');
  for (const flags of ['', '--wait --timeout 300000 --until done --until=idle', '--timeout invalid', '--until invalid',
    '--timeout "$MAX_MS"', '--wait --until="$STATE"']) {
    const cases = [[call('codex', flags), undefined], [call('claude', flags), true], [call('claude', flags, 'PostToolUseFailure'), false]];
    for (const [tool, ok] of cases) {
      assert.deepEqual([tool.acts, tool.ok, tool.targets], [['dispatch'], ok, undefined]);
      const recipient = child(tool);
      assert.equal(Object.hasOwn(recipient, 'parent') || Object.hasOwn(recipient, 'parentFrom'), false, flags);
      assert.equal(summary(tool).find(s => s.session === 'caller').acts.dispatch, 1);
      assert.doesNotMatch(JSON.stringify(tool), /PRIVATE_TOOL_OUTPUT|review this|w1:p2/);
    }
  }
});

test('Claude foreground handoff and other prompt acknowledgements count without assigning a parent', () => {
  const command = 'herdr agent prompt --wait w1:p2 PRIVATE_PROMPT_TEXT';
  const claude = (tool, background, stdout) => core.normalize('claude', {
    hook_event_name: 'PostToolUse', session_id: 'caller', tool_name: tool,
    tool_input: { command, run_in_background: background }, tool_response: { stdout },
  });
  // A foreground Bash request can reach its timeout, return a task acknowledgement and still be running.
  // https://code.claude.com/docs/en/tools-reference.md#foreground-commands-that-move-to-the-background
  const handoff = claude('Bash', false, 'Command did not complete within its 120s timeout and was moved to the background (ID: PRIVATE_TASK_ID)');
  for (const event of [handoff, claude('Monitor', undefined, 'PRIVATE_MONITOR_ACK'), claude('Bash', true, 'PRIVATE_BACKGROUND_ACK'),
    claude('Bash', false, 'PRIVATE_ORDINARY_RESULT')]) {
    const list = summarize([
      { t: '2026-12-16T10:00:00Z', session: 'recipient', harness: 'pi', pane: 'w1:p2', event: 'session.start' },
      { t: '2026-12-16T10:00:01Z', ...event },
      { t: '2026-12-16T10:00:10Z', session: 'recipient', harness: 'pi', pane: 'w1:p2', event: 'turn.end' },
    ]);
    const [recipient, caller] = ['recipient', 'caller'].map(id => list.find(s => s.session === id));
    assert.equal(Object.hasOwn(recipient, 'parent') || Object.hasOwn(recipient, 'parentFrom'), false);
    assert.deepEqual([event.ok, caller.acts.dispatch, caller.toolFails], [true, 1, 0]);
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE_|w1:p2|run_in_background|dispatchForeground|dispatchValidated/);
  }
});

test('replaying old foreground dispatch records keeps attempts but never supplies ancestry', () => {
  const env = { BRAINFAB_TELEMETRY_DIR: tmpDir('dispatch-replay') };
  const now = Date.parse('2026-12-16T10:00:00Z');
  for (const [harness, tool] of [['claude', 'Bash'], ['pi', 'bash']]) {
    const recipient = { v: 1, session: `${harness}-recipient`, harness: 'pi', pane: `w1:${harness}` };
    assert.ok(core.append({ ...recipient, event: 'session.start' }, { env, now }));
    assert.ok(core.append({ v: 1, event: 'tool', session: `${harness}-caller`, harness, tool, ok: true,
      acts: ['dispatch'], targets: [recipient.pane], dispatchValidated: true, dispatchForeground: true }, { env, now: now + 1000 }));
    assert.ok(core.append({ ...recipient, event: 'turn.end' }, { env, now: now + 2000 }));
  }
  const replay = load({ env, now: now + 3000 });
  assert.equal(replay.filter(event => event.dispatchForeground === true).length, 2);
  const result = summarize(replay);
  assert.equal(result.length, 4);
  assert.ok(result.every(s => !Object.hasOwn(s, 'parent') && !Object.hasOwn(s, 'parentFrom') && !Object.hasOwn(s, 'unconfirmedSpawnFrom')));
  assert.deepEqual(result.filter(s => s.session.endsWith('-caller')).map(s => [s.acts.dispatch, s.toolFails]), [[1, 0], [1, 0]]);
});

test('a resumed Pi session reopens, keeps earlier counts, and can end again', () => {
  const timeline = [
    ['session_start', {}], ['input', { text: 'first' }],
    ['tool_execution_end', { toolName: 'bash', input: { command: 'npm test' }, isError: true }],
    ['agent_settled', { aborted: false }], ['session_shutdown', {}], ['session_start', { reason: 'resume' }],
    ['input', { text: 'resume work', inputIdle: true }], ['session_shutdown', {}],
  ].map(([event, input], index) => ({ t: new Date(index * 1000).toISOString(), ...core.normalize('pi', { event, sessionId: 'saved-id', ...input }) }));
  assert.equal(summarize(timeline.slice(0, 5))[0].ended, true);
  const [reopened] = summarize(timeline.slice(0, 7));
  assert.deepEqual([reopened.ended, reopened.prompts, reopened.turns, reopened.tools, reopened.testFails, reopened.promptGapMs], [false, 2, 1, 1, 1, 0]);
  const [ended] = summarize(timeline);
  assert.deepEqual([ended.ended, ended.prompts, ended.tools], [true, 2, 1]);
});

test('summary distinguishes an observable zero from absent or incomplete coverage', () => {
  const t = '2026-12-06T10:00:00Z';
  const byHarness = new Map(summarize(['claude', 'pi', 'codex', 'antigravity'].map(harness => ({ t, harness, session: harness, event: 'session.start' }))).map(s => [s.harness, s]));
  const coverage = {
    claude: ['subagents', 'permissions', 'blockedMs', 'toolFails', 'testFails', 'compactions', 'failedTurns', 'ended'],
    pi: ['toolFails', 'testFails', 'compactions', 'ended'],
    codex: ['permissions', 'blockedMs', 'compactions', 'ended'],
    antigravity: ['toolFails', 'testFails'],
  };
  for (const [harness, s] of byHarness) {
    assert.deepEqual([s.prompts, s.tools], [0, 0], harness);
    for (const key of ['promptGapMs', 'turns']) {
      if (harness === 'pi') assert.equal(Object.hasOwn(s, key), false, key);
      else assert.equal(s[key], 0, `${harness}.${key}`);
    }
    for (const key of new Set(Object.values(coverage).flat())) {
      if (coverage[harness].includes(key)) assert.equal(s[key], key === 'ended' ? false : 0, `${harness}.${key}`);
      else assert.equal(Object.hasOwn(s, key), false, `${harness}.${key}`);
    }
  }
  for (const harness of ['codex', 'antigravity', 'pi']) {
    const tool = { t, harness, session: harness, event: 'tool', acts: ['test'] };
    const [s] = summarize([{ ...tool, ok: false }, tool]);
    assert.equal(s.tools, 2);
    assert.equal(s.acts.test, 2);
    assert.equal(Object.hasOwn(s, 'toolFails'), false);
    assert.equal(Object.hasOwn(s, 'testFails'), false);
    const [one] = summarize([{ ...tool, ok: false }]);
    if (harness === 'codex') assert.equal(Object.hasOwn(one, 'toolFails'), false, 'do not trust legacy outcome guesses');
  }
});

test('load reads the last days in order and skips torn lines', () => {
  const store = tmpDir('load');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.parse('2026-12-06T10:00:00Z');
  fs.writeFileSync(path.join(store, 'events-2026-12-05.jsonl'), `${JSON.stringify({ v: 1, t: '2026-12-05T09:00:00Z', event: 'prompt', session: 'a' })}\n{"t":"2026-12-05T09:0\nnot json\n{"v":1,"t":"nope","event":"prompt"}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(store, 'events-2026-12-06.jsonl'), `${JSON.stringify({ v: 1, t: '2026-12-06T09:00:00Z', event: 'turn.end', session: 'a' })}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(store, 'events-2026-11-01.jsonl'), `${JSON.stringify({ v: 1, t: '2026-11-01T09:00:00Z', event: 'prompt', session: 'old' })}\n`, { mode: 0o600 });
  assert.deepEqual(load({ env, now, days: 7 }).map(event => event.event), ['prompt', 'turn.end']);
  assert.deepEqual(load({ env: { BRAINFAB_TELEMETRY_DIR: path.join(store, 'missing') }, now }), []);
});

test('history distinguishes absent shards from an observed shard that cannot be opened', t => {
  const store = tmpDir('history-read-status'), env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.parse('2026-12-06T10:00:00Z'), file = core.storeFile(now, env);
  assert.deepEqual(core.readDayStatus(now, env), { status: 'absent' });
  assert.deepEqual(loadHistory({ env, now }), { events: [], unreadableShards: 0 });
  assert.equal(core.readDayStatus(now, { BRAINFAB_TELEMETRY_DIR: path.join(store, 'missing/nested') }).status, 'absent');
  fs.writeFileSync(file, '', { mode: 0o600 });
  assert.deepEqual(core.readDayStatus(now, env), { status: 'read', body: '' });
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (candidate, ...args) => {
    if (candidate === file) throw Object.assign(new Error('inert disappearance after stat'), { code: 'ENOENT' });
    return open(candidate, ...args);
  });
  assert.deepEqual(core.readDayStatus(now, env), { status: 'unreadable' });
  assert.deepEqual(loadHistory({ env, now }), { events: [], unreadableShards: 1 });
  assert.equal(core.readDay(now, env), null, 'retain the existing content-or-null reader API');
});

test('mixed history preserves valid rows but never interprets malformed optional act or target lists', () => {
  const store = tmpDir('mixed-history');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.parse('2026-12-06T10:00:00Z');
  const caller = { v: 1, event: 'tool', harness: 'claude', session: 'caller', tool: 'Bash' };
  const spawn = { ...caller, ok: true, acts: ['spawn'], launchHarness: 'pi' };
  const child = (session, pane) => ({ v: 1, event: 'session.start', harness: 'pi', session, pane, sessionOrigin: 'fresh' });
  const records = [
    { ...caller, ok: false, acts: ['test'] },
    { ...caller, ok: true }, // Valid older record without either optional field.
    { ...caller, ok: false, acts: 'test' },
    { ...caller, ok: true, acts: { commit: true } },
    { ...spawn, acts: ['spawn', 'fixture-unknown'], targets: ['w1:p1'] },
    { ...caller, ok: true, acts: ['commit', 42] },
    { ...spawn, targets: 'x' },
    { ...spawn, targets: { pane: 'w1:p2' } },
    { ...spawn, targets: ['w1:p3', 42] },
    { ...spawn, targets: ['w1:p4', 'not a pane'] },
    { ...spawn, targets: ['w1:p5'] },
    child('bad-acts', 'w1:p1'), child('string-target', 'x'), child('object-target', 'w1:p2'),
    child('mixed-target', 'w1:p3'), child('invalid-pane', 'w1:p4'), child('good-target', 'w1:p5'),
  ];
  records.forEach((record, index) => assert.ok(core.append(record, { env, now: now - 60_000 + index * 1000 })));
  const history = load({ env, now });
  assert.equal(history.length, records.length);
  const rows = new Map(summarize(history).map(row => [row.session, row]));
  assert.deepEqual([...rows.keys()].sort(), ['bad-acts', 'caller', 'good-target', 'invalid-pane', 'mixed-target', 'object-target', 'string-target']);
  const parent = rows.get('caller');
  assert.deepEqual([parent.tools, parent.toolFails, parent.testFails, parent.acts], [11, 2, 1, { test: 1, spawn: 5 }]);
  assert.equal(rows.get('good-target').unconfirmedSpawnFrom, 'caller');
  assert.equal(rows.get('good-target').unconfirmedSpawnFromHarness, 'claude');
  for (const name of ['bad-acts', 'string-target', 'object-target', 'mixed-target', 'invalid-pane']) {
    assert.equal(Object.hasOwn(rows.get(name), 'unconfirmedSpawnFrom'), false, name);
  }
});

test('unsupported persisted records do not create rows, change metrics, or nominate launches', () => {
  const store = tmpDir('mixed-versions'), env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.parse('2026-12-06T10:00:00Z');
  const owner = { v: 1, harness: 'claude', session: 'owner' };
  const child = { v: 1, harness: 'pi', session: 'child', pane: 'w1:p2' };
  const event = (seconds, anchor, kind, fields = {}) => ({
    ...anchor, event: kind, t: new Date(now + seconds * 1000).toISOString(), ...fields,
  });
  const all = [
    event(0, owner, 'session.start'),
    event(1, owner, 'permission'),
    event(2, owner, '', { session: 'empty-only' }),
    event(3, owner, 'fixture.unknown', { pane: 'w1:other' }),
    event(4, owner, 'tool', { v: 2, ok: true, acts: ['spawn'], targets: [child.pane], launchHarness: 'pi' }),
    event(5, owner, 'compact'), // Historical PreCompact: a boundary, not a completion.
    event(6, owner, 'tool.fail', { ok: false }), // Only an adapter mapping; stored as tool.
    event(7, child, 'session.start', { sessionOrigin: 'fresh' }),
    event(8, child, 'turn.end'), // Legacy Pi attempt end, not a settled turn.
    event(9, owner, 'tool', { ok: true }),
    event(10, owner, 'session.end', { v: '1' }),
    event(11, owner, 'tool', { v: undefined, session: 'unversioned-only' }),
    event(12, owner, 'session.start', { v: 2, session: 'future-only' }),
  ];
  const valid = [0, 1, 5, 7, 8, 9].map(i => all[i]);
  fs.writeFileSync(core.storeFile(now, env), all.map(row => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
  const loaded = loadHistory({ env, now: now + 15_000 });
  assert.deepEqual(loaded, { events: valid, unreadableShards: 0 });
  assert.equal(JSON.parse(core.readDay(now, env).split('\n')[4]).v, 2, 'raw day reads remain unchanged');
  const expected = summarizeStored(valid);
  assert.deepEqual(summarizeStored(loaded.events), expected);
  assert.deepEqual(summarizeStored(all), expected, 'the summary also validates arrays assembled by callers');
  const [parent, pi] = ['owner', 'child'].map(id => expected.find(row => row.session === id));
  assert.deepEqual([parent.compactions, parent.blockedMs, parent.tools, parent.ended], [0, 4000, 1, false]);
  assert.equal(Object.hasOwn(pi, 'turns'), false);
  assert.equal(Object.hasOwn(pi, 'unconfirmedSpawnFrom'), false);
  const { v: _version, ...synthetic } = valid[0];
  assert.deepEqual(summarizeStored([synthetic]), []);
  const explicit = [synthetic, ...all.slice(10)];
  assert.deepEqual(summarize(explicit), summarizeStored([valid[0]]), 'opt-in accepts only absent versions, not explicit unsupported ones');
});

test('load applies the exact rolling cutoff within the oldest shard and excludes future events', () => {
  const store = tmpDir('load-cutoff');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.parse('2026-12-06T10:00:00Z');
  const cutoff = Date.parse('2026-11-29T10:00:00Z');
  assert.equal(core.storeFile(cutoff - 1, env), core.storeFile(cutoff + 1, env));
  for (const [time, session] of [[cutoff + 1, 'inside'], [cutoff - 1, 'old'], [cutoff, 'lower-bound'], [now + 1, 'future'], [now, 'upper-bound']]) {
    assert.equal(core.append({ v: 1, event: 'prompt', session }, { env, now: time }), true);
  }
  assert.deepEqual(load({ env, now }).map(event => event.session), ['lower-bound', 'inside', 'upper-bound']);
  assert.deepEqual(load({ env, now, days: 0 }).map(event => event.session), ['upper-bound']);
});

test('registry and telemetry preflight refuse a declared but unsupported hook format without changing settings', () => {
  const target = projectFixture();
  const source = tmpDir('unsupported-hook-registry');
  const config = '.fixture/hooks.json';
  const settings = path.join(target, config);
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, '{ "theme": "leave alone", "foreign": true }\n');
  const bytes = fs.readFileSync(settings);
  const format = 'fixture-hooks';
  const registry = {
    formats: { [format]: 'A fixture declaration is not an installer implementation.' },
    harnesses: { fixture: { ...harnesses.claude, config, format } },
  };
  writeJson(path.join(source, install.SOURCE_PATH, 'harnesses.json'), registry);
  const before = treeSnapshot(target);
  assert.throws(() => install.readRegistry(source), /fixture names an unsupported hook format: fixture-hooks/);
  assert.throws(() => install.planTelemetry(target, { registry }), /fixture names an unsupported hook format: fixture-hooks/);
  assert.deepEqual(fs.readFileSync(settings), bytes);
  assert.deepEqual(treeSnapshot(target), before);
});

test('pull and onboarding preflight refuse malformed event maps before changing settings', () => {
  const brainfab = brainfabFixture({ pull: true }), target = projectFixture();
  const sourceRegistry = path.join(brainfab, install.SOURCE_PATH, 'harnesses.json');
  const installedRegistry = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const stable = install.readRegistry(ROOT).registry;
  const claude = { PostToolUse: 'tool', SessionEnd: 'session.end' };
  const pi = { tool_execution_end: 'tool', session_shutdown: 'session.end' };
  const foreign = { tool: 'fixture', enabled: false };
  writeJson(path.join(target, '.claude/settings.json'), foreign);
  writeJson(path.join(target, '.pi/settings.json'), foreign);
  const unknownCodex = { fixture: 'leave the unrelated key alone' };
  const agyForeign = { Stop: [{ type: 'command', command: 'echo fixture' }] };
  const codexFile = path.join(target, '.codex/hooks.json'), agyFile = path.join(target, '.agents/hooks.json');
  writeJson(codexFile, { hooks: { FixtureShutdown: unknownCodex } });
  writeJson(agyFile, { [install.ANTIGRAVITY_NAME]: { enabled: false }, project: agyForeign });
  for (const [name, eventMap, error] of [
    ['claude', ['tool', 'session.end'], /nonempty event map object/],
    ['claude', {}, /nonempty event map object/],
    ['claude', { ...claude, SessionEnd: { kind: 'session.end' } }, /supported canonical event strings/],
    ['claude', { ...claude, SessionEnd: 'fixture.unsupported' }, /supported canonical event strings/],
    ['codex', { PostToolUse: 'tool', FixtureShutdown: 'session.end' }, /unsupported Codex 0\.172\.0 native event: "FixtureShutdown"/],
    ['codex-like', { PostToolUse: 'tool', FixtureShutdown: 'session.end' }, /unsupported Codex 0\.172\.0 native event: "FixtureShutdown"/],
    ['antigravity', { PostToolUse: 'tool', enabled: 'session.end' }, /Antigravity's reserved settings key "enabled"/],
    ['pi', { ...pi, session_shutdown: 'prompt' }, /invalid Pi event map/],
    ['pi', { tool_execution_end: 'tool' }, /invalid Pi event map/],
    ['pi', { ...pi, fixture_start: 'session.start' }, /invalid Pi event map/],
  ]) {
    const registry = structuredClone(stable);
    if (name === 'codex-like') registry.harnesses[name] = { ...registry.harnesses.codex, config: '.fixture/hooks.json' };
    registry.harnesses[name].events = eventMap;
    writeJson(sourceRegistry, registry);
    writeJson(installedRegistry, registry);
    const before = treeSnapshot(target);
    assert.throws(() => install.planTelemetry(target, { registry, only: name }), error);
    for (const args of [['pull', '--dry-run'], ['pull'], ['onboard', name]]) {
      const out = cli(brainfab, [...args, '--target', target]);
      assert.equal(out.status, 2, `${args}: ${out.stderr}`);
      assert.match(out.stderr, error);
      assert.equal(out.stdout, '', 'no registration report or probe');
      assert.deepEqual(treeSnapshot(target), before);
    }
  }
  writeJson(sourceRegistry, stable);
  const supported = cli(brainfab, ['pull', '--target', target]);
  assert.equal(supported.status, 0, supported.stderr);
  assert.deepEqual(install.readRegistry(target, install.TELEMETRY_PATH).registry, stable);
  assert.deepEqual(readJson(codexFile).hooks.FixtureShutdown, unknownCodex);
  assert.equal(readJson(agyFile)[install.ANTIGRAVITY_NAME].enabled, false);
  assert.deepEqual(readJson(agyFile).project, agyForeign);
  const before = treeSnapshot(target);
  for (const name of ['claude', 'pi']) {
    const out = cli(brainfab, ['onboard', name, '--target', target]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /already registered/);
    assert.match(out.stdout, /skipped.*--allow-target-code/);
    assert.deepEqual(treeSnapshot(target), before);
  }
});

test('pull and onboard reject incomplete sessionStart contracts before any target writes', () => {
  const brainfab = brainfabFixture({ pull: true }), target = projectFixture();
  const sourceRegistry = path.join(brainfab, install.SOURCE_PATH, 'harnesses.json');
  const installedRegistry = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const original = readJson(sourceRegistry);
  const initialized = cli(brainfab, ['pull', '--target', target]);
  assert.equal(initialized.status, 0, initialized.stderr);
  const originalInstalled = fs.readFileSync(installedRegistry);
  const error = /sessionStart must define a native field name and fresh and reopen arrays of strings/;
  for (const [name, sessionStart] of [
    ['claude', null], ['claude', ['source', 'startup', 'resume']],
    ['claude', { field: 'source', fresh: ['startup'] }], ['claude', { field: 'source', reopen: [] }],
    ['claude', { field: 'source', fresh: 'startup', reopen: [] }],
    ['claude', { field: 'meta..source', fresh: ['startup'], reopen: [] }],
    ['claude', { field: 123, fresh: ['startup'], reopen: [] }],
    ['pi', { field: 'reason', fresh: ['new'], reopen: ['resume', 2] }],
  ]) {
    const registry = structuredClone(original);
    registry.harnesses[name].sessionStart = sessionStart;
    writeJson(sourceRegistry, registry);
    writeJson(installedRegistry, registry);
    const before = treeSnapshot(target);
    assert.throws(() => install.planTelemetry(target, { registry, only: name }), error);
    for (const args of [['pull', '--dry-run'], ['pull'], ['onboard', name]]) {
      const out = cli(brainfab, [...args, '--target', target]);
      assert.equal(out.status, 2, out.stderr);
      assert.match(out.stderr, error);
      assert.equal(out.stdout, '');
      assert.deepEqual(treeSnapshot(target), before, 'leave installed runtime, install state, and all settings untouched');
    }
  }
  fs.writeFileSync(installedRegistry, originalInstalled); // Repair the recorded predecessor before the valid update.
  const omission = structuredClone(original);
  delete omission.harnesses.claude.sessionStart;
  writeJson(sourceRegistry, omission);
  const update = cli(brainfab, ['pull', '--target', target]);
  assert.equal(update.status, 0, update.stderr);
  const onboard = cli(brainfab, ['onboard', 'claude', '--target', target]);
  assert.equal(onboard.status, 0, onboard.stderr);
  assert.match(onboard.stdout, /hooks: .* already registered/);
  const payload = { hook_event_name: 'SessionStart', session_id: 'valid-start', meta: { source: 'startup' } };
  const normalized = core.normalize('claude', payload, omission.harnesses.claude);
  assert.equal(normalized.event, 'session.start');
  assert.equal(Object.hasOwn(normalized, 'sessionOrigin'), false);
  omission.harnesses.claude.sessionStart = { field: 'meta.source', fresh: ['startup'], reopen: [] };
  assert.doesNotThrow(() => install.planTelemetry(target, { registry: omission, only: 'claude' }));
  assert.equal(core.normalize('claude', payload, omission.harnesses.claude).sessionOrigin, 'fresh');
});

test('pull and onboard require the native Pi path and validate optional notes before writing', () => {
  const brainfab = brainfabFixture({ pull: true }), target = projectFixture();
  const sourceRegistry = path.join(brainfab, install.SOURCE_PATH, 'harnesses.json');
  const installedRegistry = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const original = readJson(sourceRegistry);
  const initialized = cli(brainfab, ['pull', '--target', target]);
  assert.equal(initialized.status, 0, initialized.stderr);
  const originalInstalled = fs.readFileSync(installedRegistry);
  for (const [name, field, value, error] of [
    ['pi', 'config', '.custom-pi/settings.json', /built-in Pi adapter must use \.pi\/settings\.json/],
    ['pi', 'config', '.pi/alternative.json', /built-in Pi adapter must use \.pi\/settings\.json/],
    ['claude', 'notes', { text: 'fixture' }, /notes must be an array of strings/],
    ['claude', 'notes', 'fixture', /notes must be an array of strings/],
    ['claude', 'notes', null, /notes must be an array of strings/],
    ['pi', 'notes', ['first', { text: 'second' }], /notes must be an array of strings/],
  ]) {
    const registry = structuredClone(original);
    registry.harnesses[name][field] = value;
    writeJson(sourceRegistry, registry);
    writeJson(installedRegistry, registry);
    const before = treeSnapshot(target);
    assert.throws(() => install.planTelemetry(target, { registry, only: name }), error);
    for (const args of [['pull', '--dry-run'], ['pull'], ['onboard', name]]) {
      const out = cli(brainfab, [...args, '--target', target]);
      assert.equal(out.status, 2, out.stderr);
      assert.match(out.stderr, error);
      assert.equal(out.stdout, '');
      assert.deepEqual(treeSnapshot(target), before, 'leave runtime, native settings and install state untouched');
    }
  }
  fs.writeFileSync(installedRegistry, originalInstalled);
  for (const notes of [undefined, [], ['first fixture note', 'second fixture note']]) {
    const registry = structuredClone(original);
    const config = '.other/command-hooks.json';
    registry.harnesses['claude-like'] = { ...registry.harnesses.claude, config };
    if (notes === undefined) delete registry.harnesses['claude-like'].notes;
    else registry.harnesses['claude-like'].notes = notes;
    writeJson(sourceRegistry, registry);
    const installed = cli(brainfab, ['pull', '--target', target]);
    assert.equal(installed.status, 0, installed.stderr);
    assert.ok(readJson(path.join(target, config)).hooks.PostToolUse.length);
    assert.ok(readJson(path.join(target, '.pi/settings.json')).extensions.includes('../.brainfab/telemetry/pi.cjs'));
    const onboard = cli(brainfab, ['onboard', 'claude-like', '--target', target]);
    assert.equal(onboard.status, 0, onboard.stderr);
    assert.match(onboard.stdout, /hooks: \.other\/command-hooks\.json already registered/);
    assert.deepEqual(onboard.stdout.split('\n').filter(line => line.startsWith('  note: ')), (notes || []).map(note => `  note: ${note}`));
  }
});

test('registration adds only its own entries, keeps everything else, and is stable when repeated', () => {
  const target = projectFixture();
  const theirs = { type: 'command', command: 'node their-hook.js', timeout: 3 };
  writeJson(path.join(target, '.claude/settings.json'), { model: 'x', hooks: { Stop: [{ hooks: [theirs] }], PreToolUse: [{ matcher: 'Bash', hooks: [theirs] }] } });
  writeJson(path.join(target, '.codex/hooks.json'), { hooks: { Stop: [{ hooks: [theirs] }] } });
  writeJson(path.join(target, '.agents/hooks.json'), { theirs: { Stop: [theirs] } });
  const custom = '../custom/telemetry/pi.cjs';
  writeJson(path.join(target, '.pi/settings.json'), { extensions: ['../.brainfab/guard/pi.cjs', '../runtime/telemetry/pi.cjs', custom], theme: 'dark' });

  const plan = install.planTelemetry(target, { sourceRoot: ROOT });
  assert.deepEqual(plan.map(item => [item.harness, item.changed]), [['claude', true], ['codex', true], ['antigravity', true], ['pi', true]]);
  assert.equal(fs.existsSync(path.join(target, '.agents/hooks.json')) && readJson(path.join(target, '.agents/hooks.json'))[install.ANTIGRAVITY_NAME], undefined, 'a plan writes nothing');
  assert.match(install.applyTelemetry(plan), /registered for claude, codex, antigravity, pi; updated \.claude\/settings\.json, \.codex\/hooks\.json, \.agents\/hooks\.json, \.pi\/settings\.json\.$/);

  const claude = readJson(path.join(target, '.claude/settings.json'));
  assert.equal(claude.model, 'x');
  assert.deepEqual(claude.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [theirs] }]);
  assert.deepEqual(claude.hooks.Stop[0], { hooks: [theirs] });
  const registry = install.readRegistry(ROOT).registry.harnesses;
  for (const event of Object.keys(registry.claude.events)) {
    const expected = install.hookCommand('claude', registry.claude, install.TELEMETRY_PATH, target);
    const ours = claude.hooks[event].flatMap(group => group.hooks).filter(hook => hook.command === expected);
    assert.equal(ours.length, 1, event);
  }
  const codex = readJson(path.join(target, '.codex/hooks.json'));
  assert.deepEqual(Object.keys(codex.hooks).sort(), Object.keys(registry.codex.events).sort());
  assert.equal(codex.hooks.Stop.length, 2);
  const agy = readJson(path.join(target, '.agents/hooks.json'));
  assert.deepEqual(agy.theirs, { Stop: [theirs] });
  assert.equal(agy[install.ANTIGRAVITY_NAME].Stop[0].command, install.hookCommand('antigravity', registry.antigravity, install.TELEMETRY_PATH, target));
  assert.equal(agy[install.ANTIGRAVITY_NAME].PostToolUse[0].matcher, '*');
  const pi = { extensions: ['../.brainfab/guard/pi.cjs', '../.brainfab/telemetry/pi.cjs', custom], theme: 'dark' };
  assert.deepEqual(readJson(path.join(target, '.pi/settings.json')), pi);

  const again = install.planTelemetry(target, { sourceRoot: ROOT });
  assert.deepEqual(again.map(item => item.changed), [false, false, false, false]);
  assert.match(install.applyTelemetry(again), /already registered\.$/);
  assert.deepEqual(readJson(path.join(target, '.pi/settings.json')), pi);

  // An entry for an event the registry no longer maps, and a second copy, are removed; a look-alike is kept.
  const lookalike = { type: 'command', command: 'node .brainfab/telemetry/collect.cjs claude' };
  claude.hooks.PreToolUse.push({ hooks: [claude.hooks.Stop[1].hooks[0], lookalike] });
  claude.hooks.Stop.push(claude.hooks.Stop[1]);
  writeJson(path.join(target, '.claude/settings.json'), claude);
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT }));
  const cleaned = readJson(path.join(target, '.claude/settings.json'));
  assert.deepEqual(cleaned.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [theirs] }, { hooks: [lookalike] }]);
  assert.equal(cleaned.hooks.Stop.length, 2);
});

test('Claude and Codex preserve launcher look-alikes, empty lists/groups, and the managed slot', () => {
  const target = projectFixture();
  for (const name of ['claude', 'codex']) {
    const entry = harnesses[name];
    const file = path.join(target, entry.config);
    const root = name === 'claude' ? '"$CLAUDE_PROJECT_DIR"' : '"$(git rev-parse --show-toplevel 2>/dev/null)"';
    const similar = (location, cli) => ({ type: 'command', command: `f=${root}/${location}/collect.cjs; if [ -f "$f" ]; then node "$f" ${cli}; else printf '%s' '${entry.stdout}'; fi`, timeout: 5 });
    const legacy = similar(install.SOURCE_PATH, name);
    const theirs = similar('custom/telemetry', 'audit');
    const anotherHarness = similar(install.TELEMETRY_PATH, name === 'claude' ? 'codex' : 'claude');
    const trailing = { matcher: 'ProjectMatcher', hooks: [anotherHarness], custom: true };
    const hostBound = { ...legacy, command: `: brainfab-telemetry:codex; r='/old host/device'; f="$r"/.brainfab/telemetry/collect.cjs; case "$(pwd -P 2>/dev/null)" in "$r"|"$r"/*) if [ -f "$f" ]; then node "$f" codex >/dev/null 2>&1 || :; fi;; esac; printf '%s' '{}'` };
    const duplicate = name === 'codex' ? hostBound : legacy;
    const key = name === 'codex' ? 'description' : 'tag';
    writeJson(file, { [key]: 'unrelated', hooks: { PreToolUse: [], Stop: [{ hooks: [] }, { hooks: [theirs, duplicate, anotherHarness] }, trailing, { hooks: [legacy] }] } });
    install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT, only: name }));
    const settings = readJson(file);
    assert.deepEqual(settings.hooks.PreToolUse, []);
    assert.deepEqual(settings.hooks.Stop, [{ hooks: [] }, { hooks: [theirs, {
      type: 'command', command: install.hookCommand(name, entry, install.TELEMETRY_PATH, target), timeout: 5,
    }, anotherHarness] }, trailing]);
    assert.equal(settings[key], 'unrelated');
    assert.equal(install.planTelemetry(target, { sourceRoot: ROOT, only: name })[0].changed, false);
  }
});

test('only the owned Claude telemetry PermissionRequest handler continues the native permission process on failure', () => {
  const { CLAUDE_GUARD_MATCHER, CLAUDE_GUARD_COMMAND } = require('./lib/guard-install');
  const target = projectFixture();
  const claudeFile = path.join(target, harnesses.claude.config);
  const codexFile = path.join(target, harnesses.codex.config);
  const guard = { matcher: CLAUDE_GUARD_MATCHER, hooks: [{ type: 'command', command: CLAUDE_GUARD_COMMAND, timeout: 10 }] };
  const blocking = { type: 'command', command: './project-policy.sh', onFailure: 'block' };
  const foreignDefault = { type: 'command', command: './project-audit.sh' };
  const foreign = { hooks: [blocking, foreignDefault] };
  const assertPolicy = (settings, name, dir, root) => {
    const command = install.hookCommand(name, harnesses[name], dir, root);
    for (const event of Object.keys(harnesses[name].events)) {
      const owned = settings.hooks[event].flatMap(group => group.hooks).filter(hook => hook.command === command);
      assert.equal(owned.length, 1, `${name} ${event}`);
      if (name === 'claude' && event === 'PermissionRequest') assert.equal(owned[0].onFailure, 'continue');
      else assert.equal(Object.hasOwn(owned[0], 'onFailure'), false, `${name} ${event}`);
    }
  };
  for (const name of ['claude', 'codex']) assertPolicy(readJson(path.join(ROOT, harnesses[name].config)), name, install.SOURCE_PATH, ROOT);
  const plan = () => install.planTelemetry(target, { sourceRoot: ROOT });
  writeJson(claudeFile, { hooks: { PreToolUse: [guard], PermissionRequest: [foreign] } });
  install.applyTelemetry(plan());
  const fresh = readJson(claudeFile);
  assertPolicy(fresh, 'claude', install.TELEMETRY_PATH, target);
  assertPolicy(readJson(codexFile), 'codex', install.TELEMETRY_PATH, target);
  assert.deepEqual(fresh.hooks.PreToolUse, [guard]);
  assert.deepEqual(fresh.hooks.PermissionRequest[0], foreign);

  // Inert declaration for an earlier managed command sharing a slot with a project's hooks.
  const [managed] = fresh.hooks.PermissionRequest[1].hooks;
  const { onFailure: _oldPolicy, ...legacy } = managed;
  fresh.hooks.PermissionRequest = [{ hooks: [blocking, legacy, foreignDefault] }];
  writeJson(claudeFile, fresh);
  install.applyTelemetry(plan());
  const upgraded = readJson(claudeFile);
  assert.deepEqual(upgraded.hooks.PermissionRequest, [{ hooks: [blocking, managed, foreignDefault] }]);
  assert.deepEqual(upgraded.hooks.PreToolUse, [guard]);
  const freeze = new Date('2001-01-01T00:00:00Z');
  const files = [claudeFile, codexFile];
  const bytes = files.map(file => fs.readFileSync(file));
  for (const file of files) fs.utimesSync(file, freeze, freeze);
  const repeat = plan();
  assert.ok(repeat.every(item => !item.changed));
  install.applyTelemetry(repeat);
  assert.deepEqual(files.map(file => fs.readFileSync(file)), bytes);
  for (const file of files) assert.equal(fs.statSync(file).mtimeMs, freeze.getTime(), file);
});

test('an invalid or unsafe settings file is refused before anything is written', () => {
  for (const [rel, body, message] of [
    ['.claude/settings.json', '{"hooks": []}', /hooks must be an object/],
    ['.claude/settings.json', '{"hooks": {"Stop": {}}}', /hooks\.Stop must be an array/],
    ['.claude/settings.json', '{"hooks": {"Stop": [{"hooks": "x"}]}}', /array of \{ hooks/],
    ['.codex/hooks.json', 'not json', /valid JSON/],
    ['.agents/hooks.json', '{"brainfab-telemetry": []}', /brainfab-telemetry must be an object/],
    ['.pi/settings.json', '{"extensions": {}}', /extensions must be an array/],
  ]) {
    const target = projectFixture();
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.writeFileSync(path.join(target, rel), body);
    assert.throws(() => install.planTelemetry(target, { sourceRoot: ROOT }), message, `${rel}: ${body}`);
    assert.equal(fs.readFileSync(path.join(target, rel), 'utf8'), body);
    assert.equal(fs.existsSync(path.join(target, '.agents')), rel === '.agents/hooks.json');
  }
  const target = projectFixture();
  fs.symlinkSync(tmpDir('elsewhere'), path.join(target, '.codex'));
  assert.throws(() => install.planTelemetry(target, { sourceRoot: ROOT }), /Unsafe harness settings path: \.codex/);
  assert.throws(() => install.planTelemetry(projectFixture(), { sourceRoot: ROOT, only: 'nope' }), /Unknown harness: nope\. Known: claude, codex, antigravity, pi/);
});

test('Codex source and installed commands carry the pinned runtime and no unverified collector invocation', () => {
  const pins = ['collect.cjs', 'core.cjs'].map(file => createHash('sha256')
    .update(fs.readFileSync(path.join(ROOT, install.SOURCE_PATH, file))).digest('hex'));
  const source = install.hookCommand('codex', harnesses.codex, install.SOURCE_PATH, ROOT);
  const project = projectFixture();
  const installed = install.hookCommand('codex', harnesses.codex, install.TELEMETRY_PATH, project);
  const plain = install.hookCommand('codex', harnesses.codex, install.TELEMETRY_PATH, tmpDir('non-git-pin'));
  for (const command of [source, installed, plain]) {
    assert.ok(command.startsWith('q=${PATH-}; while :; do case "${q%%:*}" in /*)'));
    assert.ok(command.includes('NODE_OPTIONS= NODE_PATH= command node -e '));
    assert.ok(command.includes('</dev/null 2>/dev/null'));
    assert.ok(command.includes(`-- "$f" 'codex' '${pins[0]}' '${pins[1]}'`));
    assert.ok(command.includes('if (!sources) return;'));
    assert.ok(command.includes('compileFunction(bytes.'));
    assert.ok(!command.includes('node "$f" codex'));
  }
  const settings = readJson(path.join(ROOT, '.codex/hooks.json'));
  for (const event of Object.keys(harnesses.codex.events)) {
    assert.ok(settings.hooks[event].some(group => group.hooks.some(hook => hook.command === source)), event);
  }
  assert.equal(install.planTelemetry(ROOT, { sourceRoot: ROOT, dir: install.SOURCE_PATH, only: 'codex' })[0].changed, false);
  const foreign = { type: 'command', command: 'printf project-hook' };
  const old = { type: 'command', command: installed.replace(pins[0], '0'.repeat(64)), timeout: 5 };
  writeJson(path.join(project, '.codex/hooks.json'), { hooks: { Stop: [{ hooks: [foreign, old, foreign] }] } });
  const [update] = install.planTelemetry(project, { sourceRoot: ROOT, only: 'codex' });
  assert.deepEqual(update.next.hooks.Stop, [{ hooks: [foreign, { ...old, command: installed }, foreign] }]);
});

test('Codex verifier selects only bytes matching both approved pins, without executing fixture code', () => {
  const collector = path.join('/inert-runtime', 'collect.cjs');
  const coreFile = path.join('/inert-runtime', 'core.cjs');
  const collect = Buffer.from('fixture collector bytes');
  const core = Buffer.from('fixture dependency bytes');
  const pins = [collect, core].map(bytes => createHash('sha256').update(bytes).digest('hex'));
  const fixture = ({ available = new Map([[collector, collect], [coreFile, core]]), replaced = false } = {}) => {
    const paths = [collector, coreFile];
    const stat = file => {
      if (!available.has(file)) throw new Error('mock unavailable file');
      return { dev: 1, ino: paths.indexOf(file), size: available.get(file).length, isFile: () => true };
    };
    return {
      constants: fs.constants,
      lstatSync: stat,
      openSync(file, flags) {
        assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
        return paths.indexOf(file);
      },
      fstatSync(fd) {
        const metadata = stat(paths[fd]);
        return { ...metadata, ino: replaced ? metadata.ino + 1 : metadata.ino };
      },
      readSync(fd, buffer) { return available.get(paths[fd]).copy(buffer); },
      closeSync() {},
    };
  };
  const verify = options => install.verifiedCodexSources(collector, ...pins, fixture(options));
  assert.deepEqual(verify(), { collect, core });
  assert.equal(verify({ available: new Map() }), null);
  assert.equal(verify({ available: new Map([[collector, collect]]) }), null);
  assert.equal(verify({ available: new Map([[collector, Buffer.from('different bytes')], [coreFile, core]]) }), null);
  assert.equal(verify({ available: new Map([[collector, collect], [coreFile, Buffer.from('different bytes')]]) }), null);
  assert.equal(verify({ replaced: true }), null);
});

test('a probe runs each registered hook and proves an event arrives with nothing on the agent channel', () => {
  const target = projectFixture();
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT }));
  for (const name of ['claude', 'codex', 'antigravity', 'pi']) {
    const result = install.probe(target, name, { allowTargetCode: true });
    assert.equal(result.ok, true, `${name}: ${result.reason}`);
    assert.deepEqual([result.event.harness, result.event.acts], [name, ['test']]);
    if (name === 'codex') assert.equal(Object.hasOwn(result.event, 'ok'), false);
    else assert.equal(result.event.ok, true, name);
  }
});

test('probe privacy accepts the real checkout path but rejects retained command text', () => {
  const target = path.join(tmpDir('probe-path-fixture'), 'directory with npm test in its name');
  fs.mkdirSync(target);
  gitAt(target, 'init', '-q', '-b', 'main');
  fs.cpSync(path.join(ROOT, 'runtime/telemetry'), path.join(target, install.TELEMETRY_PATH), { recursive: true });
  const entry = harnesses.codex;
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT, only: 'codex' }));
  const probe = extras => install.probe(target, 'codex', { run(_program, _args, opts) {
    const input = JSON.parse(opts.input);
    assert.equal(input.tool_input.command, 'npm test');
    const event = { ...core.normalize('codex', input, entry), sessionCwd: opts.cwd, physicalCwd: opts.cwd };
    Object.assign(event, core.derive(event, { entry, env: opts.env }), extras);
    fs.writeFileSync(path.join(opts.env.BRAINFAB_TELEMETRY_DIR, 'fixture.jsonl'), JSON.stringify(event) + '\n');
    return { status: 0, stdout: '{}', stderr: '' };
  } });
  const valid = probe({});
  assert.equal(valid.ok, true, valid.reason);
  for (const key of ['root', 'project', 'cwd', 'physicalCwd', 'sessionCwd']) assert.equal(valid.event[key], target, key);
  for (const retained of [
    { command: 'npm test' }, { tool_input: { command: 'npm test' } },
    { cwd: `${target}/invented npm test` }, { nested: { cwd: target } },
  ]) assert.deepEqual(probe(retained), { ok: false, reason: 'the event kept the command text' });
});

test('default pinned probes bind the interpreter and helpers before spawning, without inheriting startup environment', t => {
  const target = projectFixture();
  const [item] = install.planTelemetry(target, { sourceRoot: ROOT, only: 'codex' });
  install.applyTelemetry([item]);
  const before = fs.readFileSync(item.file, 'utf8');
  const injected = { PATH: '.:/inert-path', BASH_ENV: '/inert-startup', ENV: '/inert-profile', NODE_OPTIONS: '--inert',
    NODE_PATH: '/inert-modules', GIT_DIR: '/inert-git', DYLD_INSERT_LIBRARIES: '/inert-dyld', LD_PRELOAD: '/inert-ld', TMPDIR: '/inert-tmp' };
  const saved = Object.fromEntries(Object.keys(injected).map(key => [key, process.env[key]]));
  const calls = [];
  const run = (...args) => { calls.push(args); return { status: 0, stdout: '{}', stderr: '' }; };
  Object.assign(process.env, injected);
  try {
    assert.deepEqual(install.probe(target, 'codex', { run }), { ok: false, reason: 'expected one event, found 0' });
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  assert.equal(calls.length, 1);
  const [[program, args, opts]] = calls;
  assert.equal(program, '/bin/sh');
  assert.equal(args[0], '-c');
  const node = fs.realpathSync.native(process.execPath).replaceAll("'", "'\\''");
  assert.ok(args[1].includes(`command '${node}' -e `));
  assert.equal(opts.cwd, target);
  assert.deepEqual(Object.keys(opts.env).sort(), [
    'BRAINFAB_TELEMETRY', 'BRAINFAB_TELEMETRY_DIR', 'CLAUDE_PROJECT_DIR', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'HERDR_ENV', 'LC_ALL', 'PATH',
  ]);
  assert.equal(opts.env.PATH, '/usr/bin:/bin');
  assert.ok(opts.env.BRAINFAB_TELEMETRY_DIR.startsWith('/tmp/brainfab-telemetry-probe-'));
  assert.ok(!fs.existsSync(opts.env.BRAINFAB_TELEMETRY_DIR));
  assert.equal(fs.readFileSync(item.file, 'utf8'), before, 'probe-only helper binding cannot rewrite the native command');

  const access = fs.accessSync;
  for (const unavailable of ['sh', 'git']) {
    const stub = t.mock.method(fs, 'accessSync', (file, mode) => {
      if (typeof file === 'string' && path.basename(file) === unavailable && mode === fs.constants.X_OK) {
        throw Object.assign(new Error('mock helper unavailable'), { code: 'EACCES' });
      }
      return access(file, mode);
    });
    try {
      assert.deepEqual(install.probe(target, 'codex', { run, allowTargetCode: true }),
        { ok: false, reason: 'trusted system shell or helpers unavailable; no probe started' });
      assert.equal(calls.length, 1, 'no subprocess may start on refusal');
    } finally { stub.mock.restore(); }
  }
});

test('onboarding skips incompatible fixtures but still fails a broken supported probe', () => {
  const target = projectFixture();
  const registryFile = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const original = readJson(registryFile);
  const spy = path.join(tmpDir('fixture-selection-spy'), 'preload.cjs');
  const ledger = path.join(path.dirname(spy), 'calls');
  fs.writeFileSync(spy, `const fs = require('node:fs');
const cp = require('node:child_process');
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (!options?.env?.BRAINFAB_TELEMETRY_DIR?.includes('brainfab-telemetry-probe-')) return spawn(command, args, options);
  fs.appendFileSync(process.env.FIXTURE_LEDGER, 'stub probe\\n');
  return { status: 0, stdout: '', stderr: '' }; // A quiet but broken supported hook: it records nothing.
};\n`);
  const onboard = name => cli(ROOT, ['onboard', name, '--target', target, '--allow-target-code'], {
    NODE_OPTIONS: `--require=${spy}`, FIXTURE_LEDGER: ledger,
  });
  for (const [name, entry] of [
    ['claude', { ...original.harnesses.claude, events: { SessionEnd: 'session.end' } }],
    ['codex', { ...original.harnesses.codex, events: { Stop: 'tool' } }],
    ['pi', { ...original.harnesses.pi, events: { session_shutdown: 'session.end' } }],
    ['claude', { ...original.harnesses.claude, shell: { ...original.harnesses.claude.shell, tools: ['OtherShell'] } }],
  ]) {
    writeJson(registryFile, { ...original, harnesses: { ...original.harnesses, [name]: entry } });
    const result = onboard(name);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /hooks: .* updated/);
    assert.match(result.stdout, /skipped \(no compatible probe fixture\); delivery unverified/);
    assert.doesNotMatch(result.stdout, /FAILED|one normalized event recorded/);
    assert.equal(fs.existsSync(ledger), false);
    assert.deepEqual(install.probe(target, name, { allowTargetCode: true, run: () => assert.fail('no fixture to run') }),
      { ok: false, noCompatibleFixture: true, reason: 'no compatible probe fixture' });
    const settings = readJson(path.join(target, entry.config));
    if (name === 'pi') assert.ok(settings.extensions.includes('../.brainfab/telemetry/pi.cjs'));
    else assert.ok(settings.hooks[name === 'codex' ? 'Stop' : 'SessionEnd'].length, 'lifecycle hook remains registered');
  }
  writeJson(registryFile, original);
  const failed = onboard('claude');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /FAILED: expected one event, found 0/);
  assert.doesNotMatch(failed.stdout, /no compatible probe fixture|one normalized event recorded/);
  assert.equal(fs.readFileSync(ledger, 'utf8'), 'stub probe\n');
});

test('onboarding probes an authorized failure-only map and fails if that probe records nothing', () => {
  const target = projectFixture();
  const registryFile = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const registry = readJson(registryFile);
  const entry = { ...registry.harnesses.claude, events: { PostToolUseFailure: 'tool.fail' } };
  registry.harnesses.claude = entry;
  writeJson(registryFile, registry);
  const spy = path.join(tmpDir('failure-probe-spy'), 'preload.cjs'), ledger = path.join(path.dirname(spy), 'calls');
  fs.writeFileSync(spy, `const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const { normalize } = require(${JSON.stringify(path.join(ROOT, 'runtime/telemetry/core.cjs'))});
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  const store = options?.env?.BRAINFAB_TELEMETRY_DIR;
  if (!store?.includes('brainfab-telemetry-probe-')) return spawn(command, args, options);
  const input = JSON.parse(options.input);
  assert.equal(input.hook_event_name, 'PostToolUseFailure');
  const event = normalize('claude', input, ${JSON.stringify(entry)});
  assert.deepEqual([event.event, event.acts, event.ok], ['tool', ['test'], false]);
  fs.appendFileSync(process.env.FIXTURE_LEDGER, JSON.stringify(event) + '\\n');
  if (!process.env.FIXTURE_QUIET) fs.writeFileSync(path.join(store, 'fixture.jsonl'), JSON.stringify(event) + '\\n');
  return { status: 0, stdout: '', stderr: '' };
};\n`);
  const onboard = (flags, quiet = '') => cli(ROOT, ['onboard', 'claude', '--target', target, ...flags], {
    NODE_OPTIONS: `--require=${spy}`, FIXTURE_LEDGER: ledger, FIXTURE_QUIET: quiet,
  });
  const skipped = onboard([]);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /skipped.*--allow-target-code/);
  assert.equal(fs.existsSync(ledger), false, 'no probing without consent');
  const working = onboard(['--allow-target-code']);
  assert.equal(working.status, 0, working.stderr);
  assert.match(working.stdout, /probe \(sh-only\): one normalized event recorded/);
  assert.match(working.stdout, /not the harness's native session shell/);
  assert.ok(fs.existsSync(ledger));
  const quiet = onboard(['--allow-target-code'], '1');
  assert.equal(quiet.status, 1, quiet.stderr);
  assert.match(quiet.stdout, /FAILED: expected one event, found 0/);
  assert.doesNotMatch(quiet.stdout, /no compatible probe fixture/);
  const recorded = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(recorded.map(e => [e.event, e.acts, e.ok]), [['tool', ['test'], false], ['tool', ['test'], false]]);
});

test('unverified collector and Pi probes require explicit consent, and unsupported Pi aliases are refused', () => {
  const target = projectFixture();
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT }));
  let shells = 0, extensions = 0;
  const spies = { run: program => {
    if (program === process.execPath) extensions++; else shells++;
    return { status: 0, stdout: '', stderr: '' };
  } };
  for (const name of ['claude', 'antigravity', 'pi']) {
    const skipped = install.probe(target, name, spies);
    assert.equal(skipped.consentRequired, true, name);
    assert.equal(skipped.ok, false, name);
  }
  assert.deepEqual([shells, extensions], [0, 0]);
  for (const name of ['claude', 'antigravity', 'pi']) {
    assert.deepEqual(install.probe(target, name, { ...spies, allowTargetCode: true }), { ok: false, reason: 'expected one event, found 0' });
  }
  assert.deepEqual([shells, extensions], [2, 1]);
  const registryFile = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const registry = readJson(registryFile);
  registry.harnesses.impostor = { ...registry.harnesses.pi, config: '.impostor/settings.json', layout: 'installation', hookSchema: 'codex-0.172.0' };
  writeJson(registryFile, registry);
  for (const allowTargetCode of [false, true]) {
    assert.throws(() => install.probe(target, 'impostor', { ...spies, allowTargetCode }), /pi-extension format and the built-in pi registry role must be used together/);
  }
  assert.deepEqual([shells, extensions], [2, 1], 'neither consent nor pin-like metadata establishes an adapter for an alias');
});

test('launchers return exactly one quiet no-op even when Node or the collector fails to start', () => {
  const target = projectFixture();
  const store = tmpDir('broken-launcher');
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT }));
  const payload = { hook_event_name: 'PostToolUse', hookEventName: 'PostToolUse', cwd: target };
  function expectQuiet(env) {
    for (const name of ['claude', 'codex', 'antigravity']) {
      const quiet = launch(target, name, payload, store, { env });
      assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, harnesses[name].stdout, ''], name);
    }
  }
  expectQuiet({ PATH: '' });
  fs.rmSync(path.join(target, install.TELEMETRY_PATH, 'core.cjs')); // Collector exists, but loading fails.
  expectQuiet();
  for (const name of ['claude', 'codex', 'antigravity', 'pi']) {
    assert.deepEqual(install.probe(target, name, { allowTargetCode: true }), { ok: false, reason: 'expected one event, found 0' });
  }
  fs.rmSync(path.join(target, install.TELEMETRY_PATH, 'collect.cjs'));
  expectQuiet();
  assert.deepEqual(lines(store), []);
});

// A copy of brainfab small enough to run the CLI against, so a test never edits the real registry.
function brainfabFixture({ pull = false } = {}) {
  const root = tmpDir('brainfab');
  // brainfab.js reads the CI setting through the git-workflow skill's ci-mode.js (FAC-140).
  const files = ['runtime', 'scripts/brainfab.js', 'scripts/lib', 'package.json', pull ? 'skills' : 'skills/git-workflow-and-versioning/scripts'];
  if (pull) files.push('manifest.json', 'CHANGELOG.md', 'project', 'agents', 'references', 'templates', '.claude/commands', '.codex/prompts', '.pi/prompts', '.gemini/commands', 'commands');
  for (const rel of files) fs.cpSync(path.join(ROOT, rel), path.join(root, rel), { recursive: true, filter: src => path.basename(src) !== 'node_modules' });
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', root]).status, 0);
  return root;
}
// FAC-102: a pinned release before the rename ships the command as scripts/agent-brain.js.
const cliScript = brainfab => [path.join(brainfab, 'scripts/brainfab.js'), path.join(brainfab, 'scripts/agent-brain.js')].find(file => fs.existsSync(file));
const cli = (brainfab, args, env = {}) => spawnSync(process.execPath, [cliScript(brainfab), ...args], { encoding: 'utf8', env: { ...process.env, HERDR_ENV: '0', ...env } });
const treeSnapshot = target => fs.readdirSync(target, { recursive: true }).sort().map(rel => {
  const entry = path.join(target, rel), stat = fs.statSync(entry);
  return [rel, stat.mtimeMs, stat.isFile() ? fs.readFileSync(entry) : null];
});

const settingsCap = 1024 * 1024;
const prettySettings = value => `${JSON.stringify(value, null, 2)}\n`;
function padSettings(value, key, bytes, format = prettySettings) {
  const empty = { ...value, [key]: '' };
  const budget = bytes - Buffer.byteLength(format(empty));
  assert.ok(budget >= 0);
  return { ...empty, [key]: 'é'.repeat(Math.floor(budget / 2)) };
}

function assertSettingsOverflow(target, args, env) {
  const before = treeSnapshot(target);
  const out = cli(ROOT, [...args, '--target', target], env);
  assert.equal(out.status, 2, `${args.join(' ')}: ${out.stderr}`);
  assert.match(out.stderr, /planned native settings exceed 1048576 bytes \(\d+ UTF-8 bytes\)/);
  assert.deepEqual(treeSnapshot(target), before);
}

test('dry-run, pull and onboarding reject oversized Codex output and preserve unchanged compact settings', () => {
  const target = projectFixture(), file = path.join(target, '.codex/hooks.json');
  const commands = [['pull', '--dry-run'], ['pull'], ['onboard', 'codex']];
  const seed = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'inert project hook' }] }] } };
  writeJson(file, padSettings(seed, 'description', settingsCap - 2));
  assert.ok(fs.statSync(file).size <= settingsCap);
  for (const args of commands) assertSettingsOverflow(target, args);
  const noDir = path.join(target, 'unwritten');
  assert.throws(() => atomicJSON(path.join(noDir, 'oversized.json'), { text: 'é'.repeat(settingsCap / 2) }), /planned native settings exceed/);
  assert.equal(fs.existsSync(noDir), false, 'the writer rejects before creating even the parent directory');

  writeJson(file, padSettings(seed, 'description', settingsCap - 80 * 1024));
  for (const args of commands) {
    const out = cli(ROOT, [...args, '--target', target]);
    assert.equal(out.status, 0, `${args.join(' ')}: ${out.stderr}`);
  }
  const accepted = readSettings(file);
  assert.ok(accepted.hooks.SessionStart.length > 0);
  const compact = padSettings(accepted, 'description', settingsCap, JSON.stringify);
  const raw = JSON.stringify(compact);
  assert.ok(Buffer.byteLength(raw) <= settingsCap && Buffer.byteLength(prettySettings(compact)) > settingsCap);
  fs.writeFileSync(file, raw);
  const oldTime = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(file, oldTime, oldTime);
  for (const args of commands) {
    const out = cli(ROOT, [...args, '--target', target]);
    assert.equal(out.status, 0, `${args.join(' ')}: ${out.stderr}`);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
    assert.equal(fs.statSync(file).mtimeMs, oldTime.getTime());
  }
});

test('pull sizes the successive artifact-sync, guard and telemetry writes as a single preflight', () => {
  const target = projectFixture(), file = path.join(target, '.claude/settings.json');
  const seed = { fixture: '', hooks: {} };
  writeJson(file, padSettings(seed, 'fixture', settingsCap - 2));
  for (const args of [['pull', '--dry-run'], ['pull']]) assertSettingsOverflow(target, args);
  writeJson(file, seed);
  const projected = new Map(planArtifactSyncSettings(target).map(write => [write.file, write]));
  for (const write of planGuardSettings(target, projected)) projected.set(write.file, write);
  const [telemetry] = install.planTelemetry(target, { sourceRoot: ROOT, projected, only: 'claude' });
  const finalSize = Buffer.byteLength(prettySettings(telemetry.next));
  writeJson(file, { ...seed, fixture: 'é'.repeat(Math.floor((settingsCap - finalSize + 4) / 2)) });
  const actualProjection = new Map(planArtifactSyncSettings(target).map(write => [write.file, write]));
  for (const write of planGuardSettings(target, actualProjection)) actualProjection.set(write.file, write);
  assert.ok(install.planTelemetry(target, { sourceRoot: ROOT, only: 'claude' })[0].changed,
    'the same telemetry write would fit if the preceding stages were ignored');
  for (const args of [['pull', '--dry-run'], ['pull']]) assertSettingsOverflow(target, args);
});

test('optional tracing settings are also bounded in dry-run and before a real pull mutates the target', () => {
  const target = projectFixture(), home = tmpDir('native-settings-tracing-home');
  const env = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, '.pi'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: '' };
  const base = cli(ROOT, ['pull', '--target', target]);
  assert.equal(base.status, 0, base.stderr);
  const file = path.join(target, '.pi/settings.json');
  const seed = { ...readSettings(file), fixture: '' };
  writeJson(file, seed);
  const candidate = planLangfuseSettings(target, { home, agentDir: env.PI_CODING_AGENT_DIR, claudeDir: env.CLAUDE_CONFIG_DIR })
    .writes.find(item => item.file === file).value;
  const finalSize = Buffer.byteLength(prettySettings(candidate));
  writeJson(file, { ...seed, fixture: 'é'.repeat(Math.floor((settingsCap - finalSize + 4) / 2)) });
  assert.ok(fs.statSync(file).size <= settingsCap);
  const without = cli(ROOT, ['pull', '--dry-run', '--target', target], env);
  assert.equal(without.status, 0, without.stderr);
  for (const args of [['pull', '--langfuse', '--dry-run'], ['pull', '--langfuse']]) assertSettingsOverflow(target, args, env);
});

function bootstrapPullFixture(brainfab, target, home, aliasModel) {
  const stub = path.join(tmpDir('bootstrap-custom-role-stub'), 'preload.cjs');
  const ledger = path.join(home, 'commands.jsonl');
  fs.writeFileSync(stub, `const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const alias = ${JSON.stringify(aliasModel ?? null)};
if (alias?.kind === 'realpath') {
  const realpath = fs.realpathSync.native;
  fs.realpathSync.native = (file, ...args) => file === alias.path ? alias.target : realpath(file, ...args);
}
if (alias?.kind === 'identity') {
  const lstat = fs.lstatSync;
  fs.lstatSync = (file, options) => lstat(file === alias.path && options?.bigint ? alias.target : file, options);
}
// pull asks gh for the repository's visibility (the CI setting, FAC-140); gh writes a device id under HOME, so the fixture never runs it.
const execFile = cp.execFileSync;
cp.execFileSync = (command, args, options) => {
  if (command === 'gh') throw new Error('gh is not run in this fixture');
  return execFile(command, args, options);
};
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  if (!['pi', 'claude', 'npm', 'npm.cmd'].includes(command)) return spawn(command, args, options);
  fs.appendFileSync(process.env.FIXTURE_LEDGER, JSON.stringify([command, args[0]]) + '\\n');
  if (!process.env.FIXTURE_ALLOW_STUBS) throw new Error('unexpected native command during conflicting pull');
  if (command === 'pi' && args[0] === 'install') {
    const dir = options.env.PI_CODING_AGENT_DIR;
    if (dir !== process.env.FIXTURE_PROFILE) throw new Error('unexpected fixture profile');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ packages: [path.relative(dir, args[1])] }));
  }
  return { status: 0, stdout: command === 'pi' ? '1.10.0' : '2.1.304' };
};\n`);
  const pull = (profile, flags, allow = '', bootstrap = true) => cli(brainfab, [
    'pull', '--langfuse', ...(bootstrap ? ['--worktree-bootstrap'] : []), '--target', target, ...flags,
  ], {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    PI_CODING_AGENT_DIR: profile, NODE_OPTIONS: `--require=${stub}`, FIXTURE_LEDGER: ledger,
    FIXTURE_PROFILE: path.resolve(target, profile), FIXTURE_ALLOW_STUBS: allow,
  });
  return { pull, ledger };
}

test('bootstrap refuses an overlapping unchanged custom hook path before native commands or target writes', () => {
  const brainfab = brainfabFixture({ pull: true }), target = projectFixture(), home = tmpDir('bootstrap-custom-role-home');
  const config = '.extra/settings.json', name = 'codex-like';
  const { file, registry } = install.planHarnessDefinition(brainfab, name, { like: 'codex', config });
  writeJson(file, registry);
  const installed = cli(brainfab, ['pull', '--target', target], { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') });
  assert.equal(installed.status, 0, installed.stderr);
  const [unchanged] = install.planTelemetry(target, { registry, only: name });
  assert.equal(unchanged.changed, false, 'the shared custom file must be absent from the projected write set');
  const nativeSettings = path.join(target, config);
  const bytes = fs.readFileSync(nativeSettings), mtime = fs.statSync(nativeSettings).mtimeMs;
  const distinct = path.join(home, 'profile'), alias = path.join(home, 'aliased-profile');
  fs.mkdirSync(alias);
  fs.linkSync(nativeSettings, path.join(alias, 'settings.json'));
  const { pull, ledger } = bootstrapPullFixture(brainfab, target, home);
  const before = treeSnapshot(target);
  for (const profile of ['.extra', alias]) {
    for (const flags of [['--dry-run'], []]) {
      const out = pull(profile, flags);
      assert.equal(out.status, 2, out.stderr);
      assert.match(out.stderr, /Pi bootstrap profile settings overlap/);
      assert.doesNotMatch(out.stdout, /register|installed/);
      assert.equal(fs.existsSync(ledger), false);
      assert.deepEqual(treeSnapshot(target), before);
    }
  }
  const safePlan = pull(distinct, ['--dry-run']);
  assert.equal(safePlan.status, 0, safePlan.stderr);
  assert.match(safePlan.stdout, /would explicitly register a project-gated Pi user bootstrap/);
  assert.equal(fs.existsSync(ledger), false);
  assert.deepEqual(treeSnapshot(target), before);
  const safeApply = pull(distinct, [], '1');
  assert.equal(safeApply.status, 0, safeApply.stderr);
  assert.match(safeApply.stdout, /Pi bootstrap: personal registration verified; project selection was not verified/);
  const calls = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(([, verb]) => verb), ['--version', '--version', 'ci', 'install']);
  assert.ok(readJson(path.join(distinct, 'settings.json')).packages.length);
  assert.deepEqual(fs.readFileSync(nativeSettings), bytes);
  assert.equal(fs.statSync(nativeSettings).mtimeMs, mtime);
});

test('bootstrap preflight rejects absent settings-file ancestors in either direction without rejecting prefix siblings', async t => {
  for (const [label, config, profileDir] of [
    ['Pi settings is the ancestor', '.extra/settings.json/nested/settings.json', '.extra'],
    ['custom settings is the ancestor', '.extra/settings.json', '.extra/settings.json/nested'],
    ['sibling components share a prefix', '.extra/settings.json', '.extra/settings.json-backup'],
  ]) await t.test(label, () => {
    const brainfab = brainfabFixture({ pull: true }), target = projectFixture(), home = tmpDir('bootstrap-absent-role-home');
    const { file, registry } = install.planHarnessDefinition(brainfab, 'codex-like', { like: 'codex', config });
    writeJson(file, registry);
    const siblings = label.startsWith('sibling');
    const alias = path.join(home, 'target-alias');
    if (!siblings) fs.symlinkSync(target, alias, 'junction');
    const profile = siblings ? path.join(target, profileDir) : path.join(alias, profileDir);
    const nativeSettings = path.join(target, config), piSettings = path.join(profile, 'settings.json');
    const { pull, ledger } = bootstrapPullFixture(brainfab, target, home);
    const beforeTarget = treeSnapshot(target), beforeHome = treeSnapshot(home);
    assert.equal(fs.existsSync(nativeSettings), false);
    assert.equal(fs.existsSync(piSettings), false);
    const dryRun = pull(profile, ['--dry-run']);
    assert.equal(dryRun.status, siblings ? 0 : 2, dryRun.stderr);
    if (siblings) assert.match(dryRun.stdout, /would explicitly register a project-gated Pi user bootstrap/);
    else assert.match(dryRun.stderr, /Pi bootstrap profile settings overlap/);
    assert.equal(fs.existsSync(ledger), false);
    assert.deepEqual(treeSnapshot(target), beforeTarget);
    assert.deepEqual(treeSnapshot(home), beforeHome);

    const real = pull(profile, [], siblings ? '1' : '');
    assert.equal(real.status, siblings ? 0 : 2, real.stderr);
    if (siblings) {
      assert.match(real.stdout, /Pi bootstrap: personal registration verified; project selection was not verified/);
      assert.ok(readJson(nativeSettings).hooks);
      assert.ok(readJson(piSettings).packages.length);
    } else {
      assert.match(real.stderr, /Pi bootstrap profile settings overlap/);
      assert.doesNotMatch(real.stdout, /register|installed/);
      assert.equal(fs.existsSync(ledger), false);
      assert.deepEqual(treeSnapshot(target), beforeTarget);
      assert.deepEqual(treeSnapshot(home), beforeHome);
    }
  });
});

test('pull rejects managed files that a target-local Pi profile needs as directories before writing', async t => {
  const brainfab = brainfabFixture({ pull: true });
  for (const [managed, profile] of [
    ['AGENTS.md', 'AGENTS.md'],
    ['AGENTS.md', 'agents.MD/deeper'],
    ['.brainfab/install-state.json', '.brainfab/install-state.json/profile'],
  ]) await t.test(profile, () => {
    const target = tmpDir('fresh-managed-file-role'), home = tmpDir('managed-file-role-home');
    const { pull, ledger } = bootstrapPullFixture(brainfab, target, home);
    const mtime = fs.statSync(target, { bigint: true }).mtimeNs;
    for (const flags of [['--dry-run'], []]) {
      const out = pull(profile, flags, flags.length ? '' : '1');
      assert.equal(out.status, 2, out.stderr);
      assert.match(out.stderr, /Managed file .* conflicts with bound settings directory/);
      assert.ok(out.stderr.includes(path.join(target, managed)), 'identify the managed file');
      assert.equal(out.stdout, '');
      assert.deepEqual(fs.readdirSync(target), [], 'no managed files, install state, or settings were written');
      assert.equal(fs.statSync(target, { bigint: true }).mtimeNs, mtime);
      if (flags.length) assert.equal(fs.existsSync(ledger), false);
      else assert.deepEqual(fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
        [['pi', '--version'], ['claude', '--version']], 'inert version checks only; no cache or profile mutations');
    }
  });
  for (const [kind, suffix] of [
    ['realpath', 'AGENTS.md'],
    ['realpath', '.brainfab/install-state.json/absent/profile'],
    ['identity', 'agents.MD/absent/profile'],
  ]) await t.test(`modeled ${kind} alias with absent ${suffix}`, () => {
    const target = tmpDir('fresh-modeled-role'), home = tmpDir('modeled-role-home');
    const alias = path.join(home, 'external-spelling');
    fs.mkdirSync(alias);
    fs.writeFileSync(path.join(alias, 'untouched.txt'), 'Inert profile area\n');
    const profile = path.join(alias, suffix);
    const { pull, ledger } = bootstrapPullFixture(brainfab, target, home, { kind, path: alias, target });
    const beforeTarget = treeSnapshot(target), beforeHome = treeSnapshot(home);
    const targetMtime = fs.statSync(target, { bigint: true }).mtimeNs;
    // Only the resolution observations are modeled. There is no real alias into the target.
    assert.ok(!fs.existsSync(profile) && !fs.existsSync(path.join(target, suffix)));
    for (const bootstrap of [true, false]) for (const flags of [['--dry-run'], []]) {
      const out = pull(profile, flags, '', bootstrap);
      assert.equal(out.status, 2, out.stderr);
      assert.match(out.stderr, /PI_CODING_AGENT_DIR reaches the target checkout through an alias/);
      assert.equal(out.stdout, '');
      assert.equal(fs.existsSync(ledger), false, 'refused before version, cache, or profile commands');
      assert.equal(fs.statSync(target, { bigint: true }).mtimeNs, targetMtime);
      assert.deepEqual(treeSnapshot(target), beforeTarget);
      assert.deepEqual(treeSnapshot(home), beforeHome);
    }
  });
  for (const external of [false, true]) await t.test(`noncolliding ${external ? 'external' : 'target-local'} profile`, () => {
    const target = tmpDir('safe-target-local-profile'), home = tmpDir('safe-local-profile-home');
    const profile = external ? path.join(home, '.brainfab/install-state.json/profile') : '.brainfab/local-pi-profile';
    const file = path.resolve(target, profile, 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ "theme": "fixture" }\n');
    const before = treeSnapshot(target), profileBytes = fs.readFileSync(file), stamp = fs.statSync(file).mtimeMs;
    const { pull, ledger } = bootstrapPullFixture(brainfab, target, home);
    for (const bootstrap of [true, false]) {
      const dryRun = pull(profile, ['--dry-run'], '', bootstrap);
      assert.equal(dryRun.status, 0, dryRun.stderr);
      assert.deepEqual(treeSnapshot(target), before);
      assert.equal(fs.existsSync(ledger), false);
    }
    const plain = pull(profile, [], '1', false);
    assert.equal(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /Brainfab tracing: first-party Pi extension/);
    assert.deepEqual(fs.readFileSync(file), profileBytes);
    assert.equal(fs.statSync(file).mtimeMs, stamp);
    const calls = fs.readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(([, verb]) => verb), ['--version', '--version', 'ci']);
    const real = pull(profile, [], '1');
    assert.equal(real.status, 0, real.stderr);
    assert.match(real.stdout, /Pi bootstrap: personal registration verified/);
    assert.ok(readJson(file).packages.length);
    assert.ok(fs.existsSync(path.join(target, '.brainfab/install-state.json')));
    assert.ok(readJson(path.join(target, '.pi/settings.json')).extensions.includes('../.brainfab/telemetry/pi.cjs'));
  });
});

test('protected tracing rechecks every input after version checks and cache preparation', () => {
  const stub = path.join(tmpDir('tracing-settings-drift-stub'), 'preload.cjs');
  fs.writeFileSync(stub, `const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const spawn = cp.spawnSync;
cp.spawnSync = (command, args, options) => {
  const version = ['pi', 'claude'].includes(command) && args[0] === '--version';
  const cache = ['npm', 'npm.cmd'].includes(command) && args[0] === 'ci';
  if (!version && !cache) return spawn(command, args, options);
  if ((process.env.FIXTURE_PHASE === 'version' && command === 'pi') || (process.env.FIXTURE_PHASE === 'cache' && cache)) {
    for (const [file, data] of Object.entries(JSON.parse(process.env.FIXTURE_EDITS))) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    }
  }
  if (cache) {
    const sdk = path.join(options.cwd, 'node_modules/@langfuse/otel/package.json');
    fs.mkdirSync(path.dirname(sdk), { recursive: true });
    fs.writeFileSync(sdk, '{}');
  }
  return { status: 0, stdout: command === 'pi' ? '1.10.0' : '2.1.304' };
};\n`);
  const enabled = { schema: 1, enabled: true, captureMode: 'metadata-only', runtime: RUNTIME_PATH };
  for (const phase of ['version', 'cache']) {
    for (const change of ['marker', 'native', 'local', 'user-pi', 'user-claude', 'noop-pi', 'noop-claude']) {
      const target = projectFixture(), home = tmpDir('tracing-settings-drift-home');
      const agentDir = path.join(home, '.pi'), claudeDir = path.join(home, '.claude');
      const marker = path.join(target, '.brainfab/tracing.json');
      const pi = path.join(target, '.pi/settings.json'), claude = path.join(target, '.claude/settings.json');
      const userPi = path.join(agentDir, 'settings.json'), userClaude = path.join(claudeDir, 'settings.json');
      const local = path.join(target, '.claude/settings.local.json');
      const env = {
        HOME: home, PI_CODING_AGENT_DIR: agentDir, CLAUDE_CONFIG_DIR: claudeDir,
        NODE_OPTIONS: `--require=${stub}`, FIXTURE_PHASE: '', FIXTURE_EDITS: '{}',
      };
      const run = extra => cli(ROOT, ['pull', '--langfuse', '--target', target], { ...env, ...extra });
      if (change.startsWith('noop')) {
        const first = run();
        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /Brainfab tracing:.*metadata-only/);
        assert.deepEqual(planLangfuseSettings(target, { home, agentDir, claudeDir }).writes, []);
        const ready = path.join(dependencyCacheDir({ home }), 'brainfab-ready.json');
        const snapshot = () => [pi, claude, marker, ready].map(file => [fs.statSync(file).mtimeMs, fs.readFileSync(file, 'utf8')]);
        const before = snapshot();
        const repeat = run();
        assert.equal(repeat.status, 0, repeat.stderr);
        assert.deepEqual(snapshot(), before, 'stable native settings, marker and cached readiness are not rewritten');
        fs.unlinkSync(ready);
      } else if (phase === 'cache') {
        writeJson(marker, enabled); // No marker write is planned for the existing normalized value.
      }
      writeJson(userPi, { theme: 'fixture' });
      writeJson(userClaude, { enabledPlugins: {} });
      assert.equal(fs.existsSync(local), false);
      const unrelated = file => ({ ...readSettings(file), fixture: 'a concurrent unrelated edit' });
      const [editedFile, value] = {
        marker: [marker, { ...enabled, enabled: false }],
        native: [pi, unrelated(pi)],
        local: [local, { enabledPlugins: { [LEGACY_CLAUDE_PLUGIN]: true } }],
        'user-pi': [userPi, { theme: 'fixture', packages: [LEGACY_PI_PACKAGE] }],
        'user-claude': [userClaude, { enabledPlugins: { [`${LEGACY_CLAUDE_PLUGIN}-fixture`]: true } }],
        'noop-pi': [pi, unrelated(pi)],
        'noop-claude': [claude, unrelated(claude)],
      }[change];
      const bytes = prettySettings(value);
      const initialState = fs.existsSync(path.join(target, '.brainfab/install-state.json'));
      const out = run({ FIXTURE_PHASE: phase, FIXTURE_EDITS: JSON.stringify({ [editedFile]: bytes }) });
      assert.equal(out.status, 1, `${phase} / ${change}: ${out.stderr}`);
      assert.match(out.stderr, /native settings(?: directory)? changed since planning/);
      const conflicted = out.stderr.includes('settings directory') ? path.dirname(editedFile) : editedFile;
      assert.ok(out.stderr.includes(`${conflicted}:`));
      assert.equal(fs.readFileSync(editedFile, 'utf8'), bytes);
      assert.doesNotMatch(out.stdout, /Brainfab tracing:|Known legacy project exporter declarations were reconciled/);
      assert.equal(fs.existsSync(path.join(target, '.brainfab/install-state.json')), initialState || phase === 'cache');
      if (change !== 'marker' && phase === 'cache') assert.deepEqual(readJson(marker), enabled);
    }
  }
});

test('a settings edit during staging is not replaced even if its parsed value is unchanged', t => {
  const target = projectFixture(), file = path.join(target, 'settings.json');
  writeJson(file, { fixture: true });
  const plan = planSettingsWrite(file, readProjectedSettings(projectSettingsScope(target), null, file), { fixture: true, add: 'planned' });
  const edited = '{"fixture":true}\n';
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (dest, ...args) => {
    write(dest, ...args);
    if (typeof dest === 'string' && dest.startsWith(`${file}.`) && dest.endsWith('.tmp')) write(file, edited);
  });
  assert.throws(() => applySettingsWrite(plan), { code: 'NATIVE_SETTINGS_CONFLICT' });
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
  assert.equal(fs.readdirSync(target).some(name => name.endsWith('.tmp')), false);
});

test('settings directory identity drift refuses before staging and again before replacement', async t => {
  for (const scenario of ['root-replaced', 'parent-replaced', 'unexpected-directory', 'parent-became-link', 'after-staging', 'before-rename']) {
    await t.test(scenario, sub => {
      const root = tmpDir('settings-directory-binding');
      const parent = path.join(root, 'native'), file = path.join(parent, 'settings.json');
      if (scenario !== 'unexpected-directory') writeJson(file, { fixture: 'same predecessor bytes' });
      const scope = projectSettingsScope(root);
      const plan = planSettingsWrite(file, readProjectedSettings(scope, null, file), { fixture: 'new value' });
      const originalStat = fs.lstatSync;
      const changedPath = scenario === 'root-replaced' ? root : parent;
      const observed = fs.lstatSync(scenario === 'unexpected-directory' ? root : changedPath, { bigint: true });
      const mutation = { 'after-staging': 'writeFileSync', 'before-rename': 'chmodSync' }[scenario];
      let drift = !mutation;
      const operations = [];
      sub.mock.method(fs, 'lstatSync', (p, ...args) => {
        if (!drift || p !== changedPath) return originalStat(p, ...args);
        return {
          dev: observed.dev, ino: observed.ino + 1n,
          isDirectory: () => scenario !== 'parent-became-link',
        };
      });
      for (const method of ['mkdirSync', 'writeFileSync', 'chmodSync', 'renameSync', 'unlinkSync']) {
        sub.mock.method(fs, method, () => {
          operations.push(method);
          if (method === mutation) drift = true;
        });
      }
      assert.throws(() => applySettingsWrite(plan), error => error.code === 'NATIVE_SETTINGS_CONFLICT' &&
        error.message.includes(changedPath) && /directory changed/.test(error.message));
      const allowed = mutation ? ['writeFileSync', ...(mutation === 'chmodSync' ? ['chmodSync'] : [])] : [];
      assert.deepEqual(operations, allowed, 'no mutation through the changed path, including cleanup');
    });
  }
});

test('pull preserves the artifact no-op snapshot across stages and refuses a changed predecessor', () => {
  const { pullInstall } = require('./lib/pull-install');
  const target = projectFixture();
  pullInstall({ target }); // Establish artifact hooks without any CLI-stage guard changes.
  const file = path.join(target, '.pi/settings.json');
  const initial = fs.readFileSync(file);
  const content = JSON.parse(initial);
  const edited = Buffer.from(JSON.stringify({ ...content, extensions: [], theme: 'kept fixture edit' }));
  const beforeNoOp = fs.statSync(file, { bigint: true });
  pullInstall({ target });
  const afterNoOp = fs.statSync(file, { bigint: true });
  assert.deepEqual([afterNoOp.ino, afterNoOp.mtimeNs], [beforeNoOp.ino, beforeNoOp.mtimeNs]);
  assert.deepEqual(fs.readFileSync(file), initial);

  for (const dryRun of [true, false]) {
    fs.writeFileSync(file, initial);
    let afterEdit;
    assert.throws(() => pullInstall({ target, dryRun, planAdditionalSettings(root, artifacts, scope) {
      assert.deepEqual(artifacts, [], 'artifact stage observes existing registrations and has no writes');
      const captured = scope.settingsInputs().find(input => input.file === file);
      fs.writeFileSync(file, edited); // Inert fixture save after the first stage; later stages must not adopt it.
      afterEdit = treeSnapshot(target);
      const guard = planGuardSettings(root, new Map(), scope).find(write => write.file === file);
      assert.ok(guard, 'the later stage would write this file');
      assert.equal(guard.expected, createHash('sha256').update(initial).digest('hex'));
      assert.equal(guard.binding, captured.binding);
      assert.deepEqual(guard.value.extensions.slice(0, content.extensions.length), content.extensions);
    } }), error => error.code === 'NATIVE_SETTINGS_CONFLICT' && /native settings changed since planning/.test(error.message));
    assert.deepEqual(treeSnapshot(target), afterEdit, 'only the fixture edit remains');
    assert.deepEqual(fs.readFileSync(file), edited);
  }
});

test('pull does not overwrite an edit made between two writes to the same settings file', () => {
  const target = projectFixture(), file = path.join(target, '.claude/settings.json');
  const spy = path.join(tmpDir('settings-predecessor-spy'), 'preload.cjs');
  fs.writeFileSync(spy, `const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (temp, dest) => {
  rename(temp, dest);
  if (dest === process.env.FIXTURE_SETTINGS) {
    const written = JSON.parse(fs.readFileSync(dest, 'utf8'));
    fs.writeFileSync(dest, JSON.stringify({ ...written, fixture: 'kept after first stage' }));
  }
};\n`);
  const out = cli(ROOT, ['pull', '--target', target], { NODE_OPTIONS: `--require=${spy}`, FIXTURE_SETTINGS: file });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stderr, /native settings changed since planning/);
  const actual = readJson(file);
  assert.equal(actual.fixture, 'kept after first stage');
  assert.match(JSON.stringify(actual), /artifact-sync/);
  assert.doesNotMatch(JSON.stringify(actual), /guard|telemetry/);
});

test('CLI help and status are registry-independent, and source registry validation precedes pins or loading', () => {
  const brainfab = brainfabFixture({ pull: true }), target = projectFixture();
  const sourceRegistry = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const sourceCollect = path.join(brainfab, 'runtime/telemetry/collect.cjs');
  const ledger = tmpDir('lazy-cli-history');
  fs.writeFileSync(sourceRegistry, 'inert malformed registry\n');
  const spy = path.join(tmpDir('lazy-cli-spy'), 'preload.cjs');
  fs.writeFileSync(spy, `const Module = require('node:module');
const fs = require('node:fs');
const { openSync, fstatSync, readFileSync } = fs;
const load = Module._load;
const sourceRegistry = ${JSON.stringify(sourceRegistry)};
const sourceCollect = ${JSON.stringify(sourceCollect)};
let registryFd;
Module._load = function (request, ...args) {
  if (request.endsWith('harnesses.json')) throw new Error('unexpected CommonJS registry load');
  if (process.env.NO_TELEMETRY && (request.includes('/runtime/telemetry/') || request.endsWith('/telemetry-install'))) throw new Error('unexpected telemetry module initialization');
  return load.call(this, request, ...args);
};
fs.readFileSync = (file, ...args) => {
  if (file === sourceRegistry || file === sourceCollect) throw new Error('unexpected eager registry or pin read');
  return readFileSync(file, ...args);
};
fs.openSync = (file, ...args) => {
  const fd = openSync(file, ...args);
  if (file === sourceRegistry) registryFd = fd;
  return fd;
};
fs.fstatSync = (fd, ...args) => process.env.BAD_REGISTRY_DESCRIPTOR && fd === registryFd ? { isFile: () => false } : fstatSync(fd, ...args);\n`);
  const run = (args, env = {}) => spawnSync(process.execPath, ['--require', spy, path.join(brainfab, 'scripts/brainfab.js'), ...args], {
    encoding: 'utf8', env: { ...process.env, BRAINFAB_TELEMETRY_DIR: ledger, ...env },
  });
  for (const args of [['--help'], ['status', '--target', target]]) {
    const out = run(args, { NO_TELEMETRY: '1' });
    assert.equal(out.status, 0, out.stderr);
  }
  for (const [env, error] of [[{}, /Invalid telemetry registry JSON/], [{ BAD_REGISTRY_DESCRIPTOR: '1' }, /Telemetry registry must be a regular file/]]) {
    const before = treeSnapshot(target);
    const out = run(['pull', '--dry-run', '--target', target], env);
    assert.equal(out.status, 2, out.stderr);
    assert.match(out.stderr, error);
    assert.deepEqual(treeSnapshot(target), before);
  }
  assert.ok(core.record('pi', { event: 'session_start', cwd: target, sessionId: 'historical-evidence' }, { env: { BRAINFAB_TELEMETRY_DIR: ledger } }));
  const checked = run(['onboard', 'pi', '--check', '--target', target]);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^pi: 1 events from 1 sessions/);
});

test('pull refuses staged telemetry mismatches before writing and accepts a coherent snapshot', async t => {
  const brainfab = brainfabFixture({ pull: true });
  const sourceDir = path.join(brainfab, install.SOURCE_PATH);
  const filenames = ['harnesses.json', 'collect.cjs', 'core.cjs'];
  const original = new Map(filenames.map(file => [file, fs.readFileSync(path.join(sourceDir, file))]));
  const spy = path.join(tmpDir('staged-runtime-spy'), 'preload.cjs');
  fs.writeFileSync(spy, `const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const load = Module._load;
Module._load = function(request, parent, ...args) {
  const resolved = Module._resolveFilename(request, parent);
  if (resolved.startsWith(process.env.FIXTURE_TARGET + path.sep) || resolved.includes('brainfab-build-')) {
    throw new Error('unexpected execution of target or staged code: ' + resolved);
  }
  return load.call(this, request, parent, ...args);
};
const build = require(${JSON.stringify(path.join(brainfab, 'scripts/lib/build-brainfab.js'))});
const buildBrainfab = build.buildBrainfab;
const registry = ${JSON.stringify(path.join(sourceDir, 'harnesses.json'))};
const changeMap = () => {
  const data = JSON.parse(fs.readFileSync(registry, 'utf8'));
  delete data.harnesses.codex.events.SessionEnd;
  fs.writeFileSync(registry, JSON.stringify(data));
};
build.buildBrainfab = options => {
  const drift = process.env.FIXTURE_DRIFT;
  if (drift === 'harnesses.json') changeMap(); // Settings planned from the pre-build declaration.
  const result = buildBrainfab(options);
  if (drift === 'registry-after-build') changeMap(); // Both settings and stage retain the old declaration.
  if (drift === 'collect.cjs' || drift === 'core.cjs') fs.appendFileSync(path.join(path.dirname(registry), drift), '\\n// inert source edit\\n');
  return result;
};\n`);
  const pull = (target, drift, flags) => {
    for (const [file, bytes] of original) fs.writeFileSync(path.join(sourceDir, file), bytes);
    return cli(brainfab, ['pull', '--target', target, ...flags], {
      NODE_OPTIONS: `--require=${spy}`, FIXTURE_TARGET: target, FIXTURE_DRIFT: drift,
    });
  };
  for (const file of filenames) await t.test(file, () => {
    const target = tmpDir('staged-runtime-refused');
    const before = fs.statSync(target, { bigint: true }).mtimeNs;
    for (const flags of [['--dry-run'], []]) {
      const out = pull(target, file, flags);
      assert.equal(out.status, 1, out.stderr);
      assert.match(out.stderr, /Staged telemetry runtime does not match planned registration/);
      assert.ok(out.stderr.includes(`(${file})`), out.stderr);
      assert.equal(out.stdout, '');
      assert.deepEqual(fs.readdirSync(target), []);
      assert.equal(fs.statSync(target, { bigint: true }).mtimeNs, before);
    }
  });
  const target = tmpDir('staged-runtime-coherent');
  const out = pull(target, 'registry-after-build', []);
  assert.equal(out.status, 0, out.stderr);
  const runtime = path.join(target, install.TELEMETRY_PATH);
  const manifest = readJson(path.join(runtime, 'harnesses.json'));
  assert.equal(Object.hasOwn(readJson(path.join(sourceDir, 'harnesses.json')).harnesses.codex.events, 'SessionEnd'), false);
  assert.equal(manifest.harnesses.codex.events.SessionEnd, 'session.end');
  const command = registered(target, 'codex', 'SessionEnd').command;
  for (const file of filenames) assert.deepEqual(fs.readFileSync(path.join(runtime, file)), original.get(file));
  for (const file of ['collect.cjs', 'core.cjs']) {
    const pin = createHash('sha256').update(original.get(file)).digest('hex');
    assert.ok(command.includes(`'${pin}'`), file);
  }
  assert.ok(command.includes(`'${Buffer.from(JSON.stringify(manifest.harnesses.codex)).toString('base64url')}'`));
});

test('registry reads verify nonblocking regular descriptors and bound actual byte reads', async t => {
  const root = projectFixture();
  const file = path.join(root, install.TELEMETRY_PATH, 'harnesses.json');
  const data = fs.readFileSync(file);
  const original = fs.lstatSync(file);
  const max = 128 * 1024;
  const fd = 123456;
  for (const scenario of ['normal', 'nonregular', 'oversized', 'growth', 'replaced', 'invalid UTF-8']) await t.test(scenario, st => {
    const calls = [];
    const api = { ...fs };
    st.mock.method(fs, 'openSync', (candidate, flags, ...args) => {
      if (candidate !== file) return api.openSync(candidate, flags, ...args);
      calls.push(['open', flags]);
      return fd;
    });
    st.mock.method(fs, 'fstatSync', (candidate, ...args) => {
      if (candidate !== fd) return api.fstatSync(candidate, ...args);
      calls.push(['fstat']);
      return { ...original, isFile: () => scenario !== 'nonregular', ino: original.ino + (scenario === 'replaced' ? 1 : 0),
        size: scenario === 'oversized' ? max + 1 : scenario === 'growth' ? max : original.size };
    });
    st.mock.method(fs, 'readSync', (candidate, buffer, offset, length, position) => {
      if (candidate !== fd) return api.readSync(candidate, buffer, offset, length, position);
      calls.push(['read', buffer.length, offset, length, position]);
      if (scenario === 'growth') return length;
      const size = data.copy(buffer);
      if (scenario === 'invalid UTF-8') buffer[0] = 0xff;
      return size;
    });
    st.mock.method(fs, 'closeSync', candidate => {
      if (candidate !== fd) return api.closeSync(candidate);
      calls.push(['close']);
    });
    if (scenario === 'normal') assert.deepEqual(install.readRegistry(root, install.TELEMETRY_PATH).registry, core.REGISTRY);
    else assert.throws(() => install.readRegistry(root, install.TELEMETRY_PATH), /registry must be a regular file|changed telemetry registry|Invalid telemetry registry JSON/);
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const expected = [['open', O_RDONLY | O_NONBLOCK | O_NOFOLLOW], ['fstat']];
    if (['normal', 'growth', 'invalid UTF-8'].includes(scenario)) {
      const bound = (scenario === 'growth' ? max : original.size) + 1;
      expected.push(['read', bound, 0, bound, 0]);
    }
    assert.deepEqual(calls, [...expected, ['close']]);
  });
});

test('native settings parse only bounded bytes from the verified descriptor', async t => {
  const target = projectFixture();
  const file = path.join(target, '.claude/settings.json');
  assert.equal(readSettings(file, null), null);
  const data = Buffer.from('{"inert":true}\n');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, data);
  const observed = fs.lstatSync(file, { bigint: true }), max = 1024n * 1024n, fd = 987654;
  for (const mode of ['normal', 'identity mismatch', 'nonregular', 'large', 'changed size', 'growth', 'parser error']) await t.test(mode, st => {
    const api = { ...fs }, trace = [];
    st.mock.method(fs, 'openSync', (path, flags, ...args) => {
      if (path !== file) return api.openSync(path, flags, ...args);
      trace.push(['open', flags]);
      return fd;
    });
    st.mock.method(fs, 'fstatSync', (candidate, ...args) => {
      if (candidate !== fd) return api.fstatSync(candidate, ...args);
      trace.push(['fstat']);
      return { ...observed, ino: observed.ino + (mode === 'identity mismatch' ? 1n : 0n), isFile: () => mode !== 'nonregular',
        size: mode === 'large' ? max + 1n : observed.size + (mode === 'changed size' ? 1n : 0n) };
    });
    st.mock.method(fs, 'readSync', (candidate, buffer, offset, length, position) => {
      if (candidate !== fd) return api.readSync(candidate, buffer, offset, length, position);
      trace.push(['read', buffer.length, offset, length, position]);
      return mode === 'growth' ? length : data.copy(buffer);
    });
    st.mock.method(fs, 'closeSync', candidate => {
      if (candidate !== fd) return api.closeSync(candidate);
      trace.push(['close']);
    });
    const parse = contents => {
      trace.push(['parse']);
      assert.deepEqual(contents, data);
      if (mode === 'parser error') throw new Error('inert parser refusal');
      return { inert: true };
    };
    if (mode === 'normal') assert.deepEqual(readSettings(file, {}, parse), { inert: true });
    else assert.throws(() => readSettings(file, {}, parse), /Unsafe native settings descriptor|settings exceed|settings changed|inert parser refusal/);
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const expected = [['open', O_RDONLY | O_NONBLOCK | O_NOFOLLOW], ['fstat']];
    if (['normal', 'growth', 'parser error'].includes(mode)) expected.push(['read', data.length + 1, 0, data.length + 1, 0]);
    expected.push(['close']);
    if (['normal', 'parser error'].includes(mode)) expected.push(['parse']);
    assert.deepEqual(trace, expected);
  });
});

test('pull and dry-run retain the base installer when safe telemetry open flags are unavailable', () => {
  const target = tmpDir('no-safe-telemetry-open-flags');
  gitAt(target, 'init', '-qb', 'main');
  const claude = path.join(target, '.claude/settings.json');
  writeJson(claude, { theme: 'dark' });
  const preload = path.join(tmpDir('telemetry-platform-simulation'), 'missing-flags.cjs');
  fs.writeFileSync(preload, `const Module = require('node:module');
const fs = require('node:fs');
const { O_NONBLOCK, O_NOFOLLOW, ...constants } = fs.constants;
const shim = { ...fs, constants };
const load = Module._load;
Module._load = function(name, ...args) { return name === 'fs' || name === 'node:fs' ? shim : load.call(this, name, ...args); };\n`);
  const run = args => spawnSync(process.execPath, ['--require', preload, path.join(ROOT, 'scripts/brainfab.js'), ...args, '--target', target], { encoding: 'utf8' });
  const before = treeSnapshot(target);
  const dry = run(['pull', '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Factory telemetry: would skip registration/);
  assert.deepEqual(treeSnapshot(target), before);
  for (const label of ['fresh', 'repeat']) {
    const pulled = run(['pull']);
    assert.equal(pulled.status, 0, `${label}: ${pulled.stderr}`);
    assert.match(pulled.stdout, /Factory telemetry: skipped registration/);
    assert.equal(readJson(claude).theme, 'dark');
    assert.ok(readJson(claude).hooks.PreToolUse.some(group => group.hooks.some(hook => /guard\/claude-hook\.cjs/.test(hook.command))));
    assert.equal(readJson(claude).hooks.PermissionRequest, undefined);
    assert.ok(fs.existsSync(path.join(target, '.brainfab/install-state.json')));
    assert.ok(!fs.existsSync(path.join(target, '.codex/hooks.json')));
  }
  for (const args of [['onboard'], ['onboard', '--check']]) {
    const state = treeSnapshot(target);
    const refused = run(args);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /Factory telemetry unavailable: this platform lacks/);
    assert.deepEqual(treeSnapshot(target), state);
  }
});

test('onboard and its read-only check reject an unsupported installed registry before writes or target execution', () => {
  const target = projectFixture();
  const registry = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const preload = path.join(tmpDir('registry-preflight-spy'), 'registry.cjs');
  fs.writeFileSync(preload, `const fs = require('node:fs');
const { openSync, fstatSync, readSync, closeSync } = fs;
let registryFd;
fs.openSync = (file, ...args) => {
  const fd = openSync(file, ...args);
  if (file === ${JSON.stringify(registry)}) registryFd = fd;
  return fd;
};
fs.fstatSync = (fd, ...args) => fd === registryFd ? { isFile: () => false } : fstatSync(fd, ...args);
fs.readSync = (fd, ...args) => {
  if (fd === registryFd) throw new Error('unexpected registry read');
  return readSync(fd, ...args);
};
fs.closeSync = fd => {
  if (fd === registryFd) registryFd = undefined;
  return closeSync(fd);
};\n`);
  const before = treeSnapshot(target);
  const env = { ...process.env, BRAINFAB_TELEMETRY_DIR: tmpDir('registry-refusal-store') };
  for (const opts of [[], ['--check']]) {
    const result = spawnSync(process.execPath, ['--require', preload, path.join(ROOT, 'scripts/brainfab.js'),
      'onboard', '--target', target, ...opts], { encoding: 'utf8', env });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Telemetry registry must be a regular file/);
    assert.doesNotMatch(result.stderr, /unexpected registry read/);
    assert.equal(result.stdout, '');
    assert.deepEqual(treeSnapshot(target), before);
  }
});

test('target aliases share physical registration, source detection and delivery without rewriting hooks', t => {
  const parent = tmpDir('directory-identity');
  const target = path.join(parent, 'CaseFixture');
  const caseAlias = path.join(parent, 'casefixture');
  fs.mkdirSync(target);
  gitAt(target, 'init', '-q', '-b', 'main');
  const storage = path.join(target, install.TELEMETRY_PATH);
  fs.cpSync(path.join(ROOT, 'runtime/telemetry'), storage, { recursive: true });
  const store = tmpDir('identity-store');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on' };
  const onboard = (dir, harness, ...extra) => cli(ROOT, ['onboard', harness, '--target', dir, ...extra], env);

  let alias = caseAlias;
  if (!fs.existsSync(caseAlias)) {
    t.diagnostic('case-sensitive volume: verify distinct case spellings and use a symlink for the same-directory control');
    fs.mkdirSync(caseAlias);
    gitAt(caseAlias, 'init', '-q', '-b', 'main');
    assert.notEqual(install.resolveTargetDirectory(target), install.resolveTargetDirectory(caseAlias));
    alias = path.join(parent, 'LinkedFixture');
    fs.symlinkSync(target, alias);
  }
  const physical = fs.realpathSync.native(target);
  assert.equal(install.resolveTargetDirectory(alias), physical);
  const initial = onboard(target, 'codex');
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  const file = path.join(target, '.codex/hooks.json');
  const contents = fs.readFileSync(file, 'utf8');
  assert.match(contents, /brainfab-telemetry:codex:git; p='\.'/);
  const stamp = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(file, stamp, stamp);
  const repeated = onboard(alias, 'codex');
  assert.equal(repeated.status, 0, repeated.stderr || repeated.stdout);
  assert.match(repeated.stdout, /hooks: \.codex\/hooks\.json already registered/);
  assert.equal(fs.readFileSync(file, 'utf8'), contents);
  assert.equal(fs.statSync(file).mtimeMs, stamp.getTime());
  assert.equal(install.planTelemetry(alias, { sourceRoot: ROOT, only: 'codex' })[0].changed, false);
  assert.equal(install.probe(alias, 'codex').ok, true);

  const event = core.record('pi', { event: 'session_start', sessionId: 'case-session', cwd: alias }, { env });
  assert.deepEqual([event.root, event.physicalCwd], [physical, physical]);
  for (const spelling of [target, alias]) {
    const result = onboard(spelling, 'pi', '--check');
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /pi: 1 events from 1 sessions/);
  }
  if (alias !== caseAlias) assert.equal(onboard(caseAlias, 'pi', '--check').status, 1);

  const brainfab = brainfabFixture();
  let sourceAlias = path.join(path.dirname(brainfab), path.basename(brainfab).toUpperCase());
  if (!fs.existsSync(sourceAlias)) {
    sourceAlias = path.join(parent, 'LinkedBrainfab');
    fs.symlinkSync(brainfab, sourceAlias);
  }
  const source = cli(brainfab, ['onboard', 'codex', '--target', sourceAlias]);
  assert.equal(source.status, 0, source.stderr || source.stdout);
  assert.match(registered(brainfab, 'codex', 'PostToolUse').command, /\/runtime\/telemetry\/collect\.cjs/);
  assert.equal(fs.existsSync(path.join(brainfab, install.TELEMETRY_PATH)), false, 'the alias is the authoring source, not a consumer');
});

for (const [pin, base] of [
  ['2.0.0', '1e51a0d46082fd8424dbdfae48b458f8e5da1722'],
  ['2.1.0', 'b028456f3a170a9ab2ec6fd39405ff7acb688b6d'],
  ['2.1.1', 'd315137b7fc9e7cccde3a4a1380b07bbd34e7a30'],
  ['2.2.0', 'a7007c65bf92787206168783545a8c26f673ba05'],
  ['2.3.0', '82136e11494cf3a32d8c7a49ec78458ac37871e9'],
  ['2.3.1', '5468efb33cf5e26c34634d06b0f88962892424d2'],
  ['2.4.0', '4cbd37e566930c8eabccfb9544ba2faa34f1185b'],
  ['2.4.1', '77dd0be0fda637577cbcc0c7b5b737a183a41563'],
  ['2.5.0', '86becf9e7ed6dd24ecd4ce787eb9f4b491acdfe2'],
  ['3.0.0', '73d22b3ade697d7c026504e37ff80f9fd7e286cb'],
]) test(`Git revert restores the separately committed telemetry upgrade for the pinned ${pin} CLI`, t => {
  if (spawnSync('git', ['cat-file', '-e', `${base}^{commit}`], { cwd: ROOT }).status !== 0) {
    return t.skip(`requires the pinned ${pin} Git object; run in a full checkout`);
  }
  const source = tmpDir('rollback-base'), archive = path.join(source, 'base.tar');
  gitAt(ROOT, 'archive', `--output=${archive}`, base);
  const extracted = spawnSync('tar', ['-xf', archive, '-C', source], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  assert.equal(readJson(path.join(source, 'package.json')).version, pin);

  const target = tmpDir('rollback-consumer');
  gitAt(target, 'init', '-q', '-b', 'main');
  const ownHook = name => ({ type: 'command', command: `echo project-owned-${name}` });
  const settings = {
    '.claude/settings.json': { hooks: { PostToolUse: [{ matcher: 'Read', hooks: [ownHook('claude')] }] } },
    '.codex/hooks.json': { hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [ownHook('codex')] }] } },
    '.agents/hooks.json': { project: { Stop: [ownHook('antigravity')] } },
    '.pi/settings.json': { extensions: ['../project/own-extension.cjs'] },
  };
  for (const [rel, value] of Object.entries(settings)) writeJson(path.join(target, rel), value);
  // FAC-102: the pinned releases keep their state in .agent-brain/; the upgrade moves it to .brainfab/ and a revert
  // brings it back.
  const state = '.agent-brain/install-state.json', newState = '.brainfab/install-state.json';
  const home = tmpDir('rollback-home');
  const cliIn = (brainfab, ...args) => cli(brainfab, [...args, '--target', target], { HOME: home, BRAINFAB_TELEMETRY: 'off' });
  const ok = (brainfab, ...args) => {
    const result = cliIn(brainfab, ...args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    return result.stdout;
  };
  const commit = message => {
    gitAt(target, 'add', '-f', '-A');
    gitAt(target, 'commit', '-qm', message);
    return gitAt(target, 'rev-parse', 'HEAD').trim();
  };
  const clean = () => assert.equal(gitAt(target, 'status', '--porcelain', '--untracked-files=all'), '');

  ok(source, 'pull');
  const before = commit(`Pin consumer at ${pin} with its own hooks`);
  assert.ok(ok(source, 'status', '--check').includes(`installed: ${pin}\n`));
  const stateBefore = readJson(path.join(target, state));
  assert.equal(stateBefore.brain.version, pin); // FAC-102: schema 1 named the product brain
  assert.ok(!stateBefore.files.some(file => file.path.startsWith(`${install.TELEMETRY_PATH}/`)), '2.x release did not record telemetry');
  const tracked = new Set(gitAt(target, 'ls-files').trim().split('\n'));
  for (const file of [...stateBefore.files.map(file => file.path), state, ...Object.keys(settings)]) assert.ok(tracked.has(file), file);
  const snapshot = () => [state, ...Object.keys(settings)].map(rel => fs.readFileSync(path.join(target, rel)));
  const bytesBefore = snapshot();

  const upgradeVersion = readJson(path.join(ROOT, 'package.json')).version;
  const upgradeOutput = ok(ROOT, 'pull');
  assert.ok(upgradeOutput.includes(`brainfab: ${pin} → ${upgradeVersion} (major)`), upgradeOutput);
  // FAC-102: the upgrade moved the pinned release's folder.
  assert.match(upgradeOutput, /moved \.agent-brain\/ to \.brainfab\//);
  assert.equal(fs.existsSync(path.join(target, '.agent-brain')), false);
  assert.equal(readJson(path.join(target, newState)).brainfab.version, upgradeVersion);
  assert.ok(fs.existsSync(path.join(target, install.TELEMETRY_PATH, 'collect.cjs')));
  const settingsAfter = Object.keys(settings).map(rel => fs.readFileSync(path.join(target, rel)));
  for (const [i, bytes] of settingsAfter.entries()) assert.notDeepEqual(bytes, bytesBefore[i + 1], 'upgrade should change each settings file');
  const upgrade = commit(`Upgrade brainfab to ${upgradeVersion}`);
  assert.ok(ok(ROOT, 'status', '--check').includes(`installed: ${upgradeVersion}\n`));
  clean();
  // FAC-102: the pinned CLI looks for its state in .agent-brain/, which the upgrade moved, so it reports no install
  // (a pull from it would install its own layout afresh); going back is a Git revert.
  const pinnedStatus = cliIn(source, 'status', '--check');
  assert.equal(pinnedStatus.status, 1, pinnedStatus.stderr || pinnedStatus.stdout);
  assert.match(pinnedStatus.stdout + pinnedStatus.stderr, /not installed/);
  clean();

  gitAt(target, 'revert', '--no-edit', upgrade);
  const restored = () => {
    assert.equal(gitAt(target, 'diff', '--name-only', before, 'HEAD'), '', 'revert restores every tracked managed and project file');
    assert.deepEqual(snapshot(), bytesBefore, 'state and all four settings must match byte-for-byte');
    assert.equal(fs.existsSync(path.join(target, install.TELEMETRY_PATH)), false);
    clean();
  };
  restored();
  assert.ok(ok(source, 'status', '--check').includes(`installed: ${pin}\n`));
  for (const args of [['pull', '--dry-run'], ['pull']]) assert.match(ok(source, ...args), /already up to date/);
  restored();
});

test('Codex preflight rejects invalid registry SessionEnd timeouts without writing settings or install state', () => {
  const brainfab = brainfabFixture({ pull: true }), target = projectFixture();
  const config = path.join(target, '.codex/hooks.json');
  const state = path.join(target, '.brainfab/install-state.json');
  const sourceRegistry = path.join(brainfab, install.SOURCE_PATH, 'harnesses.json');
  const installedRegistry = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const foreign = { type: 'command', command: 'echo inert fixture', timeout: 7 };
  writeJson(config, { hooks: { SessionEnd: [{ hooks: [foreign] }] } });
  const initial = cli(brainfab, ['pull', '--target', target]);
  assert.equal(initial.status, 0, initial.stderr);
  const stable = install.readRegistry(brainfab).registry;
  const stateBytes = fs.readFileSync(state), settingsBytes = fs.readFileSync(config);
  const error = /sessionEndTimeout must be a nonnegative safe integer/;
  for (const [name, timeout] of [
    ['codex', -1], ['codex', '3'], ['codex', 1.5], ['codex', null], ['codex', 9007199254740992], ['codex-like', -1],
  ]) {
    const registry = structuredClone(stable);
    if (name === 'codex-like') registry.harnesses[name] = { ...registry.harnesses.codex, config: '.fixture/hooks.json' };
    registry.harnesses[name].sessionEndTimeout = timeout;
    writeJson(sourceRegistry, registry);
    writeJson(installedRegistry, registry);
    const before = treeSnapshot(target);
    assert.throws(() => install.planTelemetry(target, { registry, only: name }), error);
    for (const args of [['pull', '--dry-run'], ['pull'], ['onboard', name]]) {
      const out = cli(brainfab, [...args, '--target', target]);
      assert.equal(out.status, 2, `${args} with ${timeout}: ${out.stderr}`);
      assert.match(out.stderr, error);
      assert.equal(out.stdout, '');
      assert.deepEqual(fs.readFileSync(config), settingsBytes);
      assert.deepEqual(fs.readFileSync(state), stateBytes);
      assert.deepEqual(treeSnapshot(target), before);
    }
  }
  for (const [override, expected] of [[undefined, 5], [0, 0], [3, 3]]) {
    const registry = structuredClone(stable);
    if (override === undefined) delete registry.harnesses.codex.sessionEndTimeout;
    else registry.harnesses.codex.sessionEndTimeout = override;
    writeJson(sourceRegistry, registry);
    const [plan] = install.planTelemetry(target, { sourceRoot: brainfab, only: 'codex' });
    const handlers = plan.next.hooks.SessionEnd.flatMap(group => group.hooks);
    assert.deepEqual(handlers[0], foreign, 'preserve the project handler and its slot');
    assert.equal(handlers.length, 2);
    assert.equal(handlers[1].type, 'command');
    assert.equal(handlers[1].timeout, expected);
  }
});

test('Codex preflight rejects malformed native handlers before pull or onboard writes anything', () => {
  const target = projectFixture();
  const registryFile = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const legacy = readJson(registryFile);
  delete legacy.harnesses.codex.hookSchema;
  writeJson(registryFile, legacy); // Onboard can read an install made before the schema marker was added.
  const file = path.join(target, '.codex/hooks.json');
  const invalid = { hooks: { PostToolUse: [{ hooks: [null] }] } };
  writeJson(file, invalid);
  writeJson(path.join(target, '.claude/settings.json'), { model: 'keep me' });
  const before = treeSnapshot(target);
  for (const args of [['pull'], ['onboard'], ['onboard', 'codex']]) {
    const result = cli(ROOT, [...args, '--target', target]);
    assert.equal(result.status, 2, `${args}: ${result.stderr}`);
    assert.match(result.stderr, /hooks\.PostToolUse\[0\]\.hooks\[0\] is not a valid Codex handler/);
    assert.deepEqual(treeSnapshot(target), before, `${args} must not create, rewrite, or touch any file`);
  }
  assert.equal(fs.existsSync(path.join(target, '.brainfab/install-state.json')), false);

  // Validate an unmanaged native event too: any invalid handler would invalidate the whole file.
  for (const handler of ['[]', '"command"', '{}', '{"type":"unknown"}', '{"type":"command"}',
    '{"type":"command","command":42}', '{"type":"command","command":"echo ok","timeout":5.0}',
    '{"type":"command","command":"echo ok","timeout":1e0}', '{"type":"command","command":"echo ok","timeout":-1}',
    '{"type":"command","command":"echo ok","timeout":18446744073709551616}',
    '{"type":"command","command":"echo ok","async":null}',
    '{"type":"command","command":"echo ok","commandWindows":"first","command_windows":"second"}',
    '{"type":"mcp_tool","server":"audit"}', '{"type":"mcp_tool","server":"audit","tool":"scan","input":[]}',
    '{"type":"mcp_tool","server":"audit","tool":"scan","input":{"nested":[null]}}',
    '{"type":"mcp_tool","server":"audit","tool":"scan","input":{"unhashable":9223372036854775808}}']) {
    fs.writeFileSync(file, `{"hooks":{"PreToolUse":[{"hooks":[${handler}]}]}}`);
    assert.throws(() => install.planTelemetry(target, { sourceRoot: ROOT }), /hooks\.PreToolUse\[0\]\.hooks\[0\] is not a valid Codex handler/, handler);
  }
});

test('Codex preserves native project approval keys in a shared matcher group or when appending a separate group', () => {
  const project = name => ({ type: 'command', command: `echo project-${name}` });
  const first = project('before'), after = project('after'), following = project('following');
  for (const [label, matcher, separate] of [['null', { matcher: null }, false], ['omitted', {}, false],
    ['wildcard', { matcher: '*' }, false], ['empty', { matcher: '' }, false], ['tool-specific', { matcher: 'Bash' }, true]]) {
    const target = projectFixture();
    const entry = harnesses.codex;
    const file = path.join(target, entry.config);
    const old = { type: 'command', command: install.hookCommand('codex', entry, install.SOURCE_PATH, target), timeout: 2 };
    const managed = { type: 'command', command: install.hookCommand('codex', entry, install.TELEMETRY_PATH, target), timeout: 5 };
    // The reported counterexample has the already-current telemetry handler immediately before a foreign one.
    const currentMatchAll = matcher.matcher === '*' || matcher.matcher === '';
    const groups = separate
      ? [{ ...matcher, hooks: [first, old] }, { ...matcher, hooks: [old] }, { matcher: 'Read', hooks: [following] }]
      : [{ ...matcher, hooks: currentMatchAll ? [managed, after] : [first, old, after] }, { matcher: 'Read', hooks: [following] }];
    writeJson(file, { hooks: { PostToolUse: groups } });
    // Native Codex keys approval by config source + event + group index + handler index.
    const approvals = list => list.flatMap((group, i) => group.hooks.flatMap((hook, j) =>
      hook.command.startsWith('echo project-') ? [[`${file}:post_tool_use:${i}:${j}`, group.matcher, hook]] : []));
    const before = approvals(groups);
    const pull = () => cli(ROOT, ['pull', '--target', target]);
    const onboard = () => cli(ROOT, ['onboard', 'codex', '--target', target]);
    const result = currentMatchAll ? onboard() : pull();
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const next = readJson(file).hooks.PostToolUse;
    assert.deepEqual(approvals(next), before, label);
    assert.deepEqual(next, separate
      ? [{ ...matcher, hooks: [first] }, { ...matcher, hooks: [] }, groups[2], { hooks: [managed] }]
      : [{ ...matcher, hooks: currentMatchAll ? [managed, after] : [first, managed, after] }, groups[1]], label);
    const stamp = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(file, stamp, stamp);
    const bytes = fs.readFileSync(file);
    for (const run of [pull, onboard, pull]) {
      const repeated = run();
      assert.equal(repeated.status, 0, `${label}: ${repeated.stderr}`);
      assert.deepEqual(approvals(readJson(file).hooks.PostToolUse), before);
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.equal(fs.statSync(file).mtimeMs, stamp.getTime());
    }
  }
});

test('pull requires the recorded telemetry registry before replacing it, and accepts a genuine first install', () => {
  const target = checkoutFixture('fixture-registry-recovery');
  const file = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const codex = path.join(target, '.codex/hooks.json');
  const foreign = { type: 'command', command: 'echo project-hook' };
  writeJson(codex, { hooks: { PostToolUse: [{ matcher: 'Read', hooks: [foreign] }] } });
  const pull = (...flags) => cli(ROOT, ['pull', '--target', target, ...flags]);
  assert.equal(fs.existsSync(file), false);
  const initialPlan = pull('--dry-run');
  assert.equal(initialPlan.status, 0, initialPlan.stderr);
  assert.equal(fs.existsSync(file), false);
  const initial = pull();
  assert.equal(initial.status, 0, initial.stderr);
  const good = fs.readFileSync(file), settings = fs.readFileSync(codex);
  const altered = readJson(file);
  delete altered.harnesses.codex;
  for (const [label, bad] of [
    ['malformed JSON', '{'], ['empty file', ''], ['missing structure', '{ "formats": {} }'],
    ['valid JSON with an unrecorded registry', JSON.stringify(altered)], ['missing', null], ['nonregular', 'directory'],
  ]) {
    fs.unlinkSync(file);
    if (bad === 'directory') fs.mkdirSync(file);
    else if (bad !== null) fs.writeFileSync(file, bad);
    const before = treeSnapshot(target);
    const status = cli(ROOT, ['status', '--check', '--target', target]);
    assert.equal(status.status, 1, label);
    assert.match(status.stdout, /The telemetry registry does not match recorded install state/);
    assert.match(status.stdout, /Restore the matching \.brainfab\/telemetry\/harnesses\.json from the project's last good install/);
    assert.doesNotMatch(status.stdout, /a pull (replaces|restores) these|^up to date$/m);
    for (const flags of [['--dry-run'], []]) {
      const out = pull(...flags);
      assert.equal(out.status, 2, `${label}: ${out.stderr}`);
      assert.match(out.stderr, /Cannot verify the installed telemetry registry/);
      assert.match(out.stderr, /Restore the matching \.brainfab\/telemetry\/harnesses\.json from the project's last good install/);
      assert.equal(out.stdout, '');
      assert.deepEqual(treeSnapshot(target), before, label);
    }
    if (bad === 'directory') fs.rmdirSync(file);
    fs.writeFileSync(file, good);
  }
  for (const flags of [['--dry-run'], []]) {
    const out = pull(...flags);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(fs.readFileSync(file), good);
    assert.deepEqual(fs.readFileSync(codex), settings, 'restoration and retry preserve the project hook slot');
  }
});

test('an interrupted upgrade tells the operator to restore the registry before retrying pull', t => {
  const { pullInstall } = require('./lib/pull-install');
  const brainfab = brainfabFixture({ pull: true }), target = checkoutFixture('fixture-interrupted-upgrade');
  const registry = path.join(target, install.TELEMETRY_PATH, 'harnesses.json');
  const state = path.join(target, '.brainfab/install-state.json');
  const initial = cli(brainfab, ['pull', '--target', target]);
  assert.equal(initial.status, 0, initial.stderr);
  const lastGoodRegistry = fs.readFileSync(registry), lastGoodState = fs.readFileSync(state);
  const sourceRegistry = path.join(brainfab, install.SOURCE_PATH, 'harnesses.json');
  const next = readJson(sourceRegistry);
  next.harnesses.pi.notes = ['Fixture differs from the previously installed registry.'];
  writeJson(sourceRegistry, next);
  const packageFile = path.join(brainfab, 'package.json');
  const current = readJson(packageFile).version;
  const patch = current.replace(/\d+$/, n => String(Number(n) + 1));
  writeJson(packageFile, { ...readJson(packageFile), version: patch });
  const changelog = path.join(brainfab, 'CHANGELOG.md');
  const oldChangelog = fs.readFileSync(changelog, 'utf8');
  const top = new RegExp(`^## ${current.replace(/\./g, '\\.')} - (.+)$`, 'm');
  assert.match(oldChangelog, top);
  fs.writeFileSync(changelog, oldChangelog.replace(top, `## ${patch} - $1\n\n### Fixed\n- FAC-57 — Fixture registry notes changed.\n\n$&`));
  const incoming = fs.readFileSync(sourceRegistry), read = fs.readFileSync;
  let inject = true;
  let simulated = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    // Inert pre-state-write verification result for a different managed file. Do not modify it.
    if (inject && file === path.join(target, 'SOUL.md') && read(registry).equals(incoming)) {
      simulated = true;
      return Buffer.from('fixture: managed bytes could not be attested');
    }
    return read(file, ...args);
  });
  const recovery = /Restore the matching \.brainfab\/telemetry\/harnesses\.json from the project's last good install/;
  assert.throws(() => pullInstall({ sourceRoot: brainfab, target }), error =>
    error.code === 'PULL_CONFLICT' && /SOUL\.md: .*before writing install state/.test(error.message) &&
    /Install state was not updated; earlier managed writes may remain/.test(error.message) && recovery.test(error.message));
  inject = false;
  assert.equal(simulated, true);
  assert.deepEqual(fs.readFileSync(state), lastGoodState);
  assert.deepEqual(fs.readFileSync(registry), incoming, 'new registry is on disk, but the recorded state is still old');
  const beforeRetry = treeSnapshot(target);
  const status = cli(brainfab, ['status', '--check', '--target', target]);
  assert.equal(status.status, 1, status.stderr);
  assert.match(status.stdout, /behind: a patch update/);
  assert.match(status.stdout, recovery);
  assert.doesNotMatch(status.stdout, /run brainfab pull to update|a pull (replaces|restores) these/);
  for (const flags of [['--dry-run'], []]) {
    const retry = cli(brainfab, ['pull', '--target', target, ...flags]);
    assert.equal(retry.status, 2, retry.stderr);
    assert.match(retry.stderr, recovery);
    assert.deepEqual(treeSnapshot(target), beforeRetry);
  }
  fs.writeFileSync(registry, lastGoodRegistry);
  const retry = cli(brainfab, ['pull', '--target', target]);
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(fs.readFileSync(registry), incoming);
  assert.equal(cli(brainfab, ['status', '--check', '--target', target]).status, 0);
});

test('pull refuses a registry-only retirement while a pinned adapter still has a declaration', () => {
  const brainfab = brainfabFixture({ pull: true }), target = checkoutFixture('fixture-retirement');
  const name = 'retired-codex', config = '.retired/hooks.json';
  const definition = install.planHarnessDefinition(brainfab, name, { like: 'codex', config });
  definition.registry.harnesses[name].events = { PostToolUse: 'tool' };
  writeJson(definition.file, definition.registry);
  const file = path.join(target, config);
  const foreign = command => ({ type: 'command', command });
  const beforeHook = foreign('echo project-before');
  const afterHook = foreign('echo project-after');
  const followingHook = foreign('echo project-next-group');
  writeJson(file, { description: 'Owned by the fixture project', hooks: { PostToolUse: [{ hooks: [beforeHook] }] } });
  const pull = (...flags) => cli(brainfab, ['pull', '--target', target, ...flags]);
  const first = pull();
  assert.equal(first.status, 0, first.stderr);
  const settings = readJson(file);
  const groups = settings.hooks.PostToolUse;
  const stale = groups.at(-1).hooks[0];
  assert.equal(stale.command, install.hookCommand(name, definition.registry.harnesses[name], install.TELEMETRY_PATH, target));
  groups.splice(0, groups.length, { hooks: [beforeHook, stale, afterHook] }, { matcher: 'Read', hooks: [followingHook] });
  writeJson(file, settings);

  const runtime = path.join(target, install.TELEMETRY_PATH);
  const oldRegistry = fs.readFileSync(path.join(runtime, 'harnesses.json'));
  for (const asset of ['collect.cjs', 'core.cjs']) {
    assert.deepEqual(fs.readFileSync(path.join(runtime, asset)), fs.readFileSync(path.join(brainfab, install.SOURCE_PATH, asset)),
      'registry-only retirement leaves the launcher pins valid');
  }
  const before = treeSnapshot(target);
  const retired = structuredClone(definition.registry);
  delete retired.harnesses[name];
  for (const incoming of [retired, { ...retired, harnesses: { ...retired.harnesses,
    [name]: { ...definition.registry.harnesses[name], config: '.relocated/hooks.json' },
  } }]) {
    writeJson(definition.file, incoming);
    for (const flags of [['--dry-run'], []]) {
      const result = pull(...flags);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Retired pinned telemetry declaration for retired-codex in \.retired\/hooks\.json at hooks\["PostToolUse"\]\[0\]\.hooks\[1\]/);
      assert.match(result.stderr, /Reconcile it manually.*preserve project hook approval positions/);
      assert.deepEqual(treeSnapshot(target), before, 'settings, approval slots, runtime and install state are untouched');
    }
  }
  writeJson(definition.file, retired);
  groups[0].hooks[1] = foreign('echo project-owned replacement'); // Model a manual edit retaining both adjacent indices.
  writeJson(file, settings);
  const reconciledBytes = fs.readFileSync(file);
  for (const flags of [['--dry-run'], []]) {
    const result = pull(...flags);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(fs.readFileSync(file), reconciledBytes);
  }
  assert.ok(Object.hasOwn(JSON.parse(oldRegistry).harnesses, name));
  assert.ok(!Object.hasOwn(readJson(path.join(runtime, 'harnesses.json')).harnesses, name));
});

test('Codex refuses to remove an owned handler if it would shift a foreign approval slot', () => {
  const target = projectFixture();
  const entry = harnesses.codex;
  const file = path.join(target, entry.config);
  const old = { type: 'command', command: install.hookCommand('codex', entry, install.SOURCE_PATH, target), timeout: 2 };
  const project = { type: 'command', command: 'echo project' };
  for (const group of [{ matcher: 'Bash', hooks: [old, project] }, { matcher: null, hooks: [old, old, project] }]) {
    writeJson(file, { hooks: { PostToolUse: [group] } });
    const before = treeSnapshot(target);
    for (const args of [['pull'], ['onboard', 'codex']]) {
      const result = cli(ROOT, [...args, '--target', target]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /cannot update telemetry without moving a Codex project hook approval slot/);
      assert.deepEqual(treeSnapshot(target), before);
    }
  }
});

test('Codex refuses ambiguous telemetry ownership without changing either Windows command spelling or approval slots', () => {
  const target = projectFixture(), entry = harnesses.codex;
  const file = path.join(target, entry.config);
  const beforeHook = { type: 'command', command: 'inert project handler before' };
  const afterHook = { type: 'command', command: 'inert project handler after' };
  for (const [field, dir] of [['commandWindows', install.SOURCE_PATH], ['command_windows', install.TELEMETRY_PATH]]) {
    const ambiguous = { type: 'command', command: install.hookCommand('codex', entry, dir, target), [field]: 'inert project Windows command' };
    writeJson(file, { hooks: { PostToolUse: [{ matcher: '*', hooks: [beforeHook, ambiguous, afterHook] }] } });
    const before = treeSnapshot(target);
    for (const args of [['pull', '--dry-run'], ['pull'], ['onboard'], ['onboard', 'codex']]) {
      const result = cli(ROOT, [...args, '--target', target]);
      assert.equal(result.status, 2, `${field} ${args}: ${result.stderr}`);
      assert.match(result.stderr, /PostToolUse\[0\]\.hooks\[1\]: ambiguous Codex telemetry ownership/);
      assert.equal(result.stdout, '');
      assert.deepEqual(treeSnapshot(target), before);
    }
  }
});

test('duplicate Codex JSON fields fail pull and onboard before rewriting settings or install state', () => {
  const originalHandlers = '[{"hooks":[{"type":"command","command":"echo first project hook"}]}]';
  const otherHandlers = '[{"hooks":[{"type":"command","command":"echo second project hook"}]}]';
  for (const installed of [false, true]) {
    const target = projectFixture(), file = path.join(target, '.codex/hooks.json');
    const statePath = path.join(target, '.brainfab/install-state.json');
    if (installed) {
      const setup = cli(ROOT, ['pull', '--target', target]);
      assert.equal(setup.status, 0, setup.stderr);
    }
    const stateBefore = installed ? fs.readFileSync(statePath) : undefined;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const body of [
      `{"hooks":{"PreToolUse":${originalHandlers},"${String.raw`\u0050reToolUse`}":${otherHandlers}}}\n`,
      `{"hooks":{"PreToolUse":${originalHandlers}},"hooks":{"PreToolUse":${otherHandlers}}}\n`,
      '{"hooks":{"PostToolUse":[{"matcher":null,"matcher":"Bash","hooks":[]}]}}\n',
      '{"hooks":{"PostToolUse":[{"hooks":[],"hooks":[]}]}}\n',
      '{"hooks":{"PostToolUse":[{"hooks":[{"type":"command","command":"echo first","command":"echo second"}]}]}}\n',
    ]) {
      fs.writeFileSync(file, body);
      const before = treeSnapshot(target);
      for (const args of [['pull'], ['onboard'], ['onboard', 'codex']]) {
        const result = cli(ROOT, [...args, '--target', target]);
        assert.equal(result.status, 2, `${args}: ${result.stderr}`);
        assert.match(result.stderr, /duplicate JSON fields/);
        assert.equal(fs.readFileSync(file, 'utf8'), body);
        assert.deepEqual(fs.existsSync(statePath) ? fs.readFileSync(statePath) : undefined, stateBefore);
        assert.deepEqual(treeSnapshot(target), before);
      }
    }
  }
});

test('Codex preflight rejects unpaired surrogates and preserves valid decoded Unicode pairs', () => {
  const target = projectFixture(), file = path.join(target, '.codex/hooks.json');
  const preload = path.join(tmpDir('codex-unicode-spy'), 'preload.cjs');
  fs.writeFileSync(preload, `const install = require(${JSON.stringify(path.join(ROOT, 'scripts/lib/telemetry-install.js'))});
install.probe = () => ({ consentRequired: true, reason: 'inert fixture; no execution' });\n`);
  const env = { NODE_OPTIONS: `--require=${preload}` };
  assert.equal(cli(ROOT, ['pull', '--target', target], env).status, 0);
  const declaration = description => `{"description":"${description}","hooks":{"Stop":[{"hooks":[{"type":"command","command":"inert project hook","timeout":18446744073709551615}]}]}}`;
  const commands = [['pull', '--dry-run'], ['pull'], ['onboard', 'codex']];
  for (const invalid of [String.raw`inert \uD800`, String.raw`inert \uDC00`, String.raw`inert \uD83D\u0041`]) {
    fs.writeFileSync(file, declaration(invalid));
    const snapshot = treeSnapshot(target);
    for (const args of commands) {
      const out = cli(ROOT, [...args, '--target', target], env);
      assert.equal(out.status, 2, `${args}: ${out.stderr}`);
      assert.match(out.stderr, /unpaired Unicode surrogates \(contents omitted\)/);
      assert.doesNotMatch(out.stdout, /registered|updated/);
      assert.deepEqual(treeSnapshot(target), snapshot);
    }
  }
  const paired = declaration(String.raw`inert \uD83D\uDE80 and literal 🚀; escaped slash \\uD800`);
  for (const args of commands) {
    fs.writeFileSync(file, paired);
    const snapshot = treeSnapshot(target);
    const out = cli(ROOT, [...args, '--target', target], env);
    assert.equal(out.status, 0, `${args}: ${out.stderr}`);
    if (args.includes('--dry-run')) assert.deepEqual(treeSnapshot(target), snapshot);
    else {
      assert.equal(readJson(file).description, 'inert 🚀 and literal 🚀; escaped slash \\uD800');
      assert.match(fs.readFileSync(file, 'utf8'), /"timeout": 18446744073709551615/);
      assert.equal(install.planTelemetry(target, { sourceRoot: ROOT, only: 'codex' })[0].changed, false);
    }
  }
});

test('Codex preflight preserves native foreign variants, matcher groups, and exact integer settings', () => {
  const target = projectFixture();
  const file = path.join(target, '.codex/hooks.json');
  const foreign = String.raw`{"description":"project hooks, not JSON: {\"hooks\":1, \"hooks\":2}","hooks":{"PostToolUse":[{"matcher":"Bash","hooks":[
    {"type":"mcp_tool","server":"audit","tool":"scan","input":{"checks":[true,{"large":9007199254740993}],"weight":1.0}},
    {"type":"command","command":"echo audit","command_windows":"echo windows","timeout":18446744073709551615,"async":false,"statusMessage":null,"additionalContextLimit":0},
    {"type":"command","command":"echo another project hook","commandWindows":"echo another Windows hook"},
    {"type":"prompt","prompt":"project-owned"},{"type":"agent"}]},{"matcher":null}],"PreToolUse":[]}}`;
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, foreign); // JSON.parse alone would round the native 64-bit integers.
  const pull = () => cli(ROOT, ['pull', '--target', target]);
  const first = pull();
  assert.equal(first.status, 0, first.stderr);
  const updated = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(updated);
  const original = JSON.parse(foreign);
  assert.equal(parsed.description, original.description);
  assert.deepEqual(parsed.hooks.PreToolUse, []);
  assert.deepEqual(parsed.hooks.PostToolUse.slice(0, 2), original.hooks.PostToolUse);
  assert.match(parsed.hooks.PostToolUse[2].hooks[0].command, /brainfab-telemetry:codex/);
  assert.match(updated, /"large": 9007199254740993\b/);
  assert.match(updated, /"weight": 1\.0\b/);
  assert.match(updated, /"timeout": 18446744073709551615\b/);
  const mtime = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(file, mtime, mtime);
  const repeated = pull();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), updated);
  assert.equal(fs.statSync(file).mtimeMs, mtime.getTime());
});

test('Pi delivery resolves an aliased native session cwd, not the launch checkout or a sibling worktree', () => {
  const launchCwd = projectFixture(), sessionRoot = projectFixture(), store = tmpDir('pi-session-cwd');
  const sibling = path.join(tmpDir('pi-sibling'), 'worktree');
  const alias = path.join(tmpDir('pi-alias'), 'checkout');
  gitAt(launchCwd, 'symbolic-ref', 'HEAD', 'refs/heads/FAC-1-launch');
  gitAt(sessionRoot, 'symbolic-ref', 'HEAD', 'refs/heads/FAC-2-session');
  commitWorktreeWitness(sessionRoot, 'Create Pi session worktree fixture');
  gitAt(sessionRoot, 'worktree', 'add', '-qb', 'sibling', sibling);
  assert.equal(core.checkout(sibling).project, sessionRoot, 'sibling shares the project, not the checkout');
  const sessionCwd = path.join(sessionRoot, 'pkg'), siblingCwd = path.join(sibling, 'pkg');
  fs.mkdirSync(sessionCwd);
  fs.mkdirSync(siblingCwd);
  fs.symlinkSync(sessionRoot, alias);
  const nativeCwd = path.join(alias, 'pkg');
  const entry = path.join(launchCwd, install.TELEMETRY_PATH, 'pi.cjs');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' };
  const invoked = spawnSync(process.execPath, ['-e', `
    const handlers = {};
    require(process.argv[1])({ on: (name, handler) => { handlers[name] = handler; } });
    const sessionManager = { getSessionId: () => 'restored-pi-session' };
    handlers.session_start({ reason: 'resume' }, { cwd: process.argv[2], sessionManager });
    handlers.session_start({ reason: 'resume' }, { sessionManager });
    handlers.session_start({ reason: 'resume' }, { cwd: 'not-absolute', sessionManager });
    handlers.session_shutdown({}, {}); // Drain the valid startup event without adding another event.
  `, entry, nativeCwd], { cwd: launchCwd, encoding: 'utf8', env: { ...process.env, ...env } });
  assert.deepEqual([invoked.status, invoked.stdout, invoked.stderr], [0, '', '']);
  const events = lines(store);
  assert.equal(events.length, 1, 'invalid native cwd must not fall back to the launch checkout');
  const [event] = events;
  assert.deepEqual([event.session, event.cwd, event.physicalCwd, event.root, event.project, event.ticket],
    ['restored-pi-session', nativeCwd, sessionCwd, sessionRoot, sessionRoot, 'FAC-2']);
  const check = target => cli(ROOT, ['onboard', 'pi', '--check', '--target', target], env);
  for (const target of [launchCwd, sibling, siblingCwd]) {
    const wrong = check(target);
    assert.equal(wrong.status, 1, target);
    assert.match(wrong.stdout, /no event from a real session/);
  }
  for (const target of [sessionRoot, sessionCwd, nativeCwd]) {
    const right = check(target);
    assert.equal(right.status, 0, right.stderr);
    assert.match(right.stdout, /^pi: 1 events from 1 sessions in the last 7 days \(session\.start 1\)/);
  }
  fs.unlinkSync(alias);
  fs.symlinkSync(sibling, alias);
  assert.equal(check(sessionCwd).status, 0, 'uses the physical cwd captured at collection');
  assert.equal(check(nativeCwd).status, 1, 'retargeting the alias cannot move earlier delivery');
});

test('Git-root delivery requires attributable session location, not the process checkout fallback', () => {
  const target = checkoutFixture('FAC-57-session'), other = checkoutFixture('FAC-58-other');
  const descendant = path.join(target, 'src'), alias = path.join(other, 'workspace-alias');
  fs.mkdirSync(descendant);
  fs.symlinkSync(descendant, alias);
  const store = tmpDir('missing-workspace-store');
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0' };
  const agy = (id, fields = {}) => core.record('antigravity', { hookEventName: 'SessionStart', conversationId: id, ...fields }, { env });
  const before = process.cwd();
  try {
    process.chdir(target);
    const missing = agy('missing');
    const multiple = agy('multiple', { workspacePaths: [descendant, other] });
    const claude = core.record('claude', { hook_event_name: 'SessionStart', session_id: 'no-native-cwd', workspacePaths: [descendant] }, { env });
    for (const event of [missing, multiple, claude]) {
      assert.ok(event, 'unattributable activity is still recorded');
      for (const field of ['cwd', 'sessionCwd', 'physicalCwd', 'root', 'project', 'branch', 'gitState', 'ticket']) {
        assert.equal(Object.hasOwn(event, field), false, field);
      }
    }
    const codex = core.record('codex', { hook_event_name: 'SessionStart', session_id: 'native-codex', cwd: other }, { env });
    assert.deepEqual([codex.cwd, codex.sessionCwd, codex.physicalCwd, codex.root], [other, target, target, target]);
  } finally { process.chdir(before); }

  const append = (session, fields = {}) => assert.ok(core.append({ v: 1, event: 'session.start', harness: 'antigravity', session, root: target, ...fields }, { env }));
  append('root-only');
  append('out-of-scope', { cwd: other, physicalCwd: other });
  append('legacy-alias', { cwd: alias });
  const check = (name, dir = target) => cli(ROOT, ['onboard', name, '--check', '--target', dir], env);
  const silent = check('antigravity');
  assert.equal(silent.status, 1);
  assert.match(silent.stdout, /no event from a real session/);
  assert.equal(check('claude').status, 1);
  assert.equal(check('codex', other).status, 1, 'tool cwd is not session location');
  assert.match(check('codex').stdout, /^codex: 1 events from 1 sessions/);

  const workspace = agy('native-workspace', { workspacePaths: [descendant] });
  assert.deepEqual([workspace.cwd, workspace.physicalCwd, workspace.root], [descendant, descendant, target]);
  append('legacy-native-cwd', { cwd: descendant });
  for (const dir of [target, descendant]) {
    const result = check('antigravity', dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^antigravity: 2 events from 2 sessions/);
  }
});

test('non-Git delivery requires recorded checkout absence and a captured physical directory', () => {
  const parent = tmpDir('physical-non-git'), store = tmpDir('physical-store');
  const target = path.join(parent, 'pkg'), sibling = path.join(parent, 'pkg-other'), alias = path.join(parent, 'alias');
  fs.mkdirSync(target);
  fs.mkdirSync(sibling);
  fs.symlinkSync(target, alias);
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const event = core.record('pi', { event: 'session_start', sessionId: 'recorded', cwd: alias }, { env });
  assert.deepEqual([event.cwd, event.physicalCwd, event.root, event.gitState], [alias, target, undefined, 'outside-checkout']);
  assert.ok(core.append({ v: 1, event: 'session.start', harness: 'pi', session: 'legacy-direct', cwd: target }, { env }));
  assert.ok(core.append({ v: 1, event: 'session.start', harness: 'pi', session: 'legacy-physical', cwd: target, physicalCwd: target }, { env }));
  assert.ok(core.append({ v: 1, event: 'session.start', harness: 'pi', session: 'missing-physical', cwd: target, gitState: 'outside-checkout' }, { env }));
  assert.ok(core.append({ v: 1, event: 'session.start', harness: 'pi', session: 'legacy-alias', cwd: alias }, { env }));
  const check = dir => cli(ROOT, ['onboard', 'pi', '--check', '--target', dir], env);
  for (const dir of [target, alias]) {
    const right = check(dir);
    assert.equal(right.status, 0, right.stderr);
    assert.match(right.stdout, /^pi: 1 events from 1 sessions/);
  }
  assert.equal(check(sibling).status, 1);
  fs.unlinkSync(alias);
  fs.symlinkSync(sibling, alias);
  assert.equal(check(alias).status, 1, 'a legacy alias cannot prove delivery to its new target');
  assert.match(check(target).stdout, /^pi: 1 events from 1 sessions/);
});

test('a nested Git checkout cannot satisfy delivery for an independently installed non-Git ancestor', () => {
  const outer = tmpDir('non-git-outer'), store = tmpDir('checkout-boundary-store');
  const inner = path.join(outer, 'inner'), outsideGit = path.join(outer, 'subdir');
  fs.mkdirSync(path.join(inner, 'src'), { recursive: true });
  fs.mkdirSync(outsideGit);
  gitAt(inner, 'init', '-qb', 'main');
  for (const target of [outer, inner]) {
    const pull = cli(ROOT, ['pull', '--target', target]);
    assert.equal(pull.status, 0, pull.stderr);
  }
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const emit = (cwd, sessionId) => core.record('pi', { event: 'session_start', cwd, sessionId }, { env });
  assert.equal(emit(path.join(inner, 'src'), 'inside-git').root, inner);
  assert.ok(core.append({ v: 1, event: 'session.start', harness: 'pi', session: 'unresolved-cwd', cwd: outsideGit, physicalCwd: outsideGit }, { env }));
  const check = target => cli(ROOT, ['onboard', 'pi', '--check', '--target', target], env);
  const wrong = check(outer);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stdout, /no event from a real session/);
  const nested = check(inner);
  assert.equal(nested.status, 0, nested.stderr);
  assert.match(nested.stdout, /^pi: 1 events from 1 sessions/);
  const local = emit(outsideGit, 'non-git-subdir');
  assert.ok(local);
  assert.equal(local.root, undefined);
  assert.equal(local.gitState, 'outside-checkout');
  for (const target of [outer, outsideGit, inner]) {
    const result = check(target);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^pi: 1 events from 1 sessions/, target);
  }

  const spy = path.join(tmpDir('check-unresolved-root'), 'deny-lstat.cjs');
  fs.writeFileSync(spy, `const fs = require('node:fs');
const lstat = fs.lstatSync;
fs.lstatSync = (file, ...args) => {
  if (file === ${JSON.stringify(path.join(outer, '.git'))}) throw Object.assign(new Error('inert scan error'), { code: 'EACCES' });
  return lstat(file, ...args);
};\n`);
  const unknown = spawnSync(process.execPath, ['--require', spy, path.join(ROOT, 'scripts/brainfab.js'),
    'onboard', 'pi', '--check', '--target', outer], { encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Checkout inspection was inconclusive/);
  assert.match(unknown.stdout, /no event from a real session/);
});

test('historical onboarding uses the bounded installed custom registry without a collector', () => {
  const target = checkoutFixture(), store = tmpDir('registry-only-history');
  const runtime = path.join(target, install.TELEMETRY_PATH);
  const registryFile = path.join(runtime, 'harnesses.json');
  const customName = 'target-only';
  const registry = readJson(path.join(ROOT, 'runtime/telemetry/harnesses.json'));
  const custom = { ...registry.harnesses.claude, label: 'Target-only fixture', config: '.custom/hooks.json', layout: 'installation' };
  registry.harnesses[customName] = custom;
  writeJson(registryFile, registry);
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on' };
  assert.ok(core.record(customName, { hook_event_name: 'SessionStart', session_id: 'synthetic-custom', cwd: target }, { env, entry: custom }));
  assert.ok(core.record('pi', { event: 'session_start', sessionId: 'synthetic-pi', cwd: target }, { env }));

  const guard = path.join(tmpDir('registry-only-spy'), 'preload.cjs');
  fs.writeFileSync(guard, `const Module = require('node:module');
const load = Module._load;
const target = ${JSON.stringify(target)};
Module._load = function (request, parent, ...args) {
  if (request.startsWith(target + '/') || parent?.filename?.startsWith(target + '/')) throw new Error('unexpected target module execution');
  return load.call(this, request, parent, ...args);
};
const telemetry = require(${JSON.stringify(path.join(ROOT, 'scripts/lib/telemetry-install.js'))});
telemetry.probe = () => { throw new Error('unexpected probe'); };\n`);
  const run = (name, ...flags) => cli(ROOT, ['onboard', name, '--target', target, ...flags], { ...env, NODE_OPTIONS: `--require=${guard}` });
  const before = treeSnapshot(target);
  const check = run(customName, '--check');
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /^target-only: 1 events from 1 sessions/);
  assert.deepEqual(treeSnapshot(target), before);
  const noRegistration = run(customName);
  assert.equal(noRegistration.status, 2);
  assert.match(noRegistration.stderr, /No telemetry runtime/);
  assert.deepEqual(treeSnapshot(target), before);

  for (const malformed of ['not JSON', '{"formats":{},"harnesses":null}', ' '.repeat(128 * 1024 + 1)]) {
    fs.writeFileSync(registryFile, malformed);
    const refused = run('pi', '--check');
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /Invalid telemetry registry|Telemetry registry must be a regular file/);
    assert.equal(refused.stdout, '', 'an invalid present registry does not fall back to the release registry');
    assert.equal(fs.readFileSync(registryFile, 'utf8'), malformed);
  }
  fs.unlinkSync(registryFile);
  assert.equal(run('pi', '--check').status, 0, 'an absent registry falls back to the release registry');
});

test('historical onboarding reports unattributed activity but requires an in-scope valid ID for each selected harness', () => {
  const target = checkoutFixture(), elsewhere = checkoutFixture(), store = tmpDir('identified-session-history');
  const registry = readJson(path.join(ROOT, 'runtime/telemetry/harnesses.json'));
  registry.harnesses = { pi: registry.harnesses.pi, claude: registry.harnesses.claude };
  writeJson(path.join(target, install.TELEMETRY_PATH, 'harnesses.json'), registry);
  const env = { BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on' };
  const check = (...names) => cli(ROOT, ['onboard', ...names, '--check', '--target', target], env);
  const pi = (cwd, sessionId) => core.record('pi', { event: 'session_start', cwd, sessionId }, { env });
  const claude = session_id => core.record('claude', { hook_event_name: 'SessionStart', cwd: target, session_id }, { env });
  const idless = pi(target);
  assert.ok(idless);
  assert.equal(Object.hasOwn(idless, 'session'), false);
  assert.ok(core.append({ ...idless, session: 123 }, { env }), 'malformed historical ID is not a session');
  assert.ok(pi(elsewhere, 'different-checkout'));
  assert.ok(claude());
  const missing = check('pi');
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /pi: no event from a real session.*2 unattributed events/);

  assert.ok(pi(target, 'pi-identified'));
  const mixed = check('pi');
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.match(mixed.stdout, /^pi: 1 events from 1 sessions.*2 unattributed events/);
  const incomplete = check();
  assert.equal(incomplete.status, 1, 'one harness with an ID cannot satisfy the other harness');
  assert.match(incomplete.stdout, /claude: no event from a real session.*1 unattributed events/);
  assert.ok(claude('claude-identified'));
  const complete = check();
  assert.equal(complete.status, 0, complete.stderr);
  assert.match(complete.stdout, /claude: 1 events from 1 sessions.*1 unattributed events/);
  assert.doesNotMatch(complete.stdout, /probe|different-checkout/);
});

test('store override is independent of hook and CLI cwd, including Pi writer handoff', () => {
  const target = checkoutFixture(), cliCwd = tmpDir('store-check-cwd'), writerCwd = tmpDir('store-writer-cwd');
  const home = tmpDir('store-default-home'), store = tmpDir('store-absolute');
  const env = { ...process.env, HOME: home, HERDR_ENV: '0', BRAINFAB_TELEMETRY: 'on' };
  const collector = path.join(ROOT, 'runtime/telemetry/collect.cjs');
  const cliEntry = path.join(ROOT, 'scripts/brainfab.js');
  const pi = path.join(ROOT, 'runtime/telemetry/pi.cjs'), worker = path.join(ROOT, 'runtime/telemetry/pi-writer.cjs');
  const fixture = `
    const assert = require('node:assert/strict');
    const [extension, worker, target, writerCwd, expectedStore] = process.argv.slice(1);
    const { writeJob } = require(worker);
    const handlers = {};
    const jobs = [];
    let creates = 0;
    require(extension)({ on: (name, fn) => { handlers[name] = fn; } }, { createWriter: () => {
      creates++;
      return { enqueue: job => jobs.push(job) };
    } });
    if (!expectedStore) {
      assert.deepEqual([creates, Object.keys(handlers)], [0, []]);
      assert.equal(writeJob({store: 'relative-store'}, () => assert.fail('attempted append')), false);
      assert.equal(writeJob({}, () => assert.fail('attempted default append')), false);
    } else {
      handlers.session_start({}, { cwd: target, sessionManager: { getSessionId: () => 'inert-pi' } });
      assert.deepEqual([creates, jobs.length, jobs[0]?.store], [1, 1, expectedStore]);
      process.chdir(writerCwd);
      assert.equal(writeJob(jobs[0]), true);
    }
  `;
  const defaultStore = path.join(home, '.local/state/brainfab/telemetry');
  for (const [override, expectedStore] of [['relative-store', ''], [store, store], ['', defaultStore]]) {
    const runEnv = { ...env, BRAINFAB_TELEMETRY_DIR: override };
    const hook = spawnSync(process.execPath, [collector, 'claude'], {
      cwd: target, env: runEnv, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: target, session_id: 'inert-claude' }),
    });
    assert.deepEqual([hook.status, hook.stdout, hook.stderr], [0, '', '']);
    const handoff = spawnSync(process.execPath, ['-e', fixture, pi, worker, target, writerCwd, expectedStore], {
      cwd: target, env: runEnv, encoding: 'utf8',
    });
    assert.deepEqual([handoff.status, handoff.stdout, handoff.stderr], [0, '', '']);
    for (const harness of ['claude', 'pi']) {
      const check = spawnSync(process.execPath, [cliEntry, 'onboard', harness, '--check', '--target', target], {
        cwd: cliCwd, env: runEnv, encoding: 'utf8',
      });
      if (expectedStore) {
        assert.equal(check.status, 0, check.stderr);
        assert.match(check.stdout, new RegExp(`^${harness}: 1 events from 1 sessions.*session\\.start 1`));
      } else {
        assert.equal(check.status, 2);
        assert.equal(check.stdout, '');
        assert.match(check.stderr, /BRAINFAB_TELEMETRY_DIR must be an absolute path/);
      }
    }
    if (expectedStore) assert.deepEqual(lines(expectedStore).map(row => row.harness), ['claude', 'pi']);
    else assert.deepEqual(fs.readdirSync(home), [], 'invalid overrides do not fall back to HOME');
  }
  for (const dir of [target, cliCwd, writerCwd]) assert.equal(fs.existsSync(path.join(dir, 'relative-store')), false);
});

test('onboard --check counts supported stored records, including historical kinds, not arbitrary rows', () => {
  const target = checkoutFixture(), store = tmpDir('stored-delivery-records');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.now() - 5000, at = offset => new Date(now + offset).toISOString();
  const base = { v: 1, event: 'prompt', harness: 'claude', cwd: target, physicalCwd: target, root: target };
  const unrecognized = [
    { event: 'fixture.unknown' }, { event: '' }, { event: 'tool.fail' }, // Mapping-only alias, stored as tool.
    { v: 2 }, { v: '1' }, { v: 0 }, { v: null }, { v: undefined },
  ].map((patch, i) => ({ ...base, ...patch, session: `invalid-${i}`, t: at(i + 1) }));
  const file = core.storeFile(now, env);
  const writeHistory = events => fs.writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 });
  const check = () => cli(ROOT, ['onboard', 'claude', '--check', '--target', target], env);
  for (const row of unrecognized) {
    writeHistory([row]);
    const result = check();
    assert.equal(result.status, 1, JSON.stringify(row));
    assert.equal(result.stderr, '', 'not an unreadable shard');
    assert.equal(result.stdout, 'claude: no event from a real session in the last 7 days\n');
  }

  const prompt = { ...base, session: 'valid', t: at(0) };
  writeHistory([...unrecognized, prompt]);
  const positive = check();
  assert.equal(positive.status, 0, positive.stderr);
  assert.equal(positive.stdout, `claude: 1 events from 1 sessions in the last 7 days (prompt 1); last at ${at(0)}\n`);

  assert.ok(!Object.values(harnesses.claude.events).includes('compact'), 'no current Claude hook maps to the old kind');
  const legacy = { ...base, event: 'compact', session: 'legacy-compaction', t: at(0) };
  writeHistory([...unrecognized, legacy]);
  const old = check();
  assert.equal(old.status, 0, old.stderr);
  assert.equal(old.stdout, `claude: 1 events from 1 sessions in the last 7 days (compact 1); last at ${at(0)}\n`);
  assert.equal(summarize(load({ env, now })).find(row => row.session === legacy.session).compactions, 0,
    'delivery of a legacy attempt does not prove successful compaction');
});

test('onboard --check streams bounded lines and aggregates only in-scope selected evidence', () => {
  const root = checkoutFixture(), target = path.join(root, 'quiet-🧪'), busy = path.join(root, 'busy');
  for (const dir of [target, busy]) fs.mkdirSync(dir);
  const store = tmpDir('chunked-history'), env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.now() - 3000;
  const at = ms => new Date(now + ms).toISOString();
  const file = core.storeFile(now, env);
  const event = { v: 1, harness: 'pi', session: 'in-scope', root, physicalCwd: target, cwd: target };
  const newest = JSON.stringify({ ...event, event: 'prompt', t: at(0) });
  const cut = Buffer.byteLength(newest.split('🧪')[0]) + 1; // Inside the first UTF-8 character in the path.
  const lines = [
    newest,
    JSON.stringify({ ...event, physicalCwd: busy, session: 'other-checkout-path', event: 'tool', t: at(1000) }),
    JSON.stringify({ ...event, harness: 'claude', session: 'unselected', event: 'tool', t: at(1500) }),
    JSON.stringify({ ...event, padding: 'x'.repeat(3500), session: 'oversized', event: 'tool', t: at(2000) }),
    JSON.stringify({ ...event, session: undefined, event: 'session.start', t: at(-500) }),
    JSON.stringify({ ...event, event: 'session.start', t: at(-2000) }), // Valid final line without a newline.
  ];
  fs.writeFileSync(file, lines.join('\n'), { mode: 0o600 });
  const stub = path.join(tmpDir('bounded-shard-reader'), 'preload.cjs');
  fs.writeFileSync(stub, `const fs = require('node:fs');
const { openSync, readSync, readFileSync, closeSync } = fs;
let shard, offsetRead = 0;
const boundary = ${Buffer.byteLength(newest) + 1};
fs.openSync = (file, ...args) => {
  const fd = openSync(file, ...args);
  if (file === ${JSON.stringify(file)}) shard = fd;
  return fd;
};
fs.readSync = (fd, buffer, offset, length, position) => {
  if (fd !== shard) return readSync(fd, buffer, offset, length, position);
  const fault = process.env.FIXTURE_READ_ERROR;
  if (fault && offsetRead >= boundary) throw Object.assign(new Error('inert read error after first line'), { code: 'EIO' });
  const count = Math.min(length, offsetRead === 0 ? ${cut} : 23, fault ? boundary - offsetRead : length);
  const read = readSync(fd, buffer, offset, count, position);
  offsetRead += read;
  return read;
};
fs.readFileSync = (file, ...args) => {
  if (file === shard || file === ${JSON.stringify(file)}) throw new Error('fixture requires descriptor chunk reads');
  return readFileSync(file, ...args);
};
fs.closeSync = fd => { if (fd === shard) shard = undefined; return closeSync(fd); };\n`);
  const checked = cli(ROOT, ['onboard', 'pi', '--check', '--target', target], { ...env, NODE_OPTIONS: `--require=${stub}` });
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(checked.stderr, '');
  assert.equal(checked.stdout, `pi: 2 events from 1 sessions in the last 7 days (prompt 1, session.start 1); last at ${at(0)}; 1 unattributed events without a valid session ID\n`);
  const partial = cli(ROOT, ['onboard', 'pi', '--check', '--target', target], {
    ...env, NODE_OPTIONS: `--require=${stub}`, FIXTURE_READ_ERROR: '1',
  });
  assert.equal(partial.status, 0, 'the complete record before the read error remains evidence');
  assert.match(partial.stderr, /Incomplete telemetry history: 1 day shard/);
  assert.equal(partial.stdout, `pi: 1 events from 1 sessions in readable history from the last 7 days (prompt 1); last at ${at(0)}\n`);
});

test('onboard --check distinguishes unreadable history from absence and qualifies observed counts', () => {
  const target = checkoutFixture(), store = tmpDir('partial-history');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const check = () => cli(ROOT, ['onboard', 'pi', '--check', '--target', target], env);
  const now = Date.now() - 2000, older = now - 86_400_000;
  const event = { v: 1, event: 'session.start', harness: 'pi', cwd: target, physicalCwd: target, root: target };
  const before = treeSnapshot(target);
  const empty = check();
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /no event from a real session in the last 7 days/);
  assert.doesNotMatch(empty.stderr, /Incomplete telemetry history/);

  const withheld = path.join(tmpDir('unreadable-history-referent'), 'inert.jsonl');
  fs.writeFileSync(withheld, JSON.stringify({ ...event, t: new Date(older).toISOString(), session: 'must-not-read' }) + '\n', { mode: 0o600 });
  const unsafe = core.storeFile(older, env);
  fs.symlinkSync(withheld, unsafe);
  const partial = check();
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /Incomplete telemetry history: 1 day shard/);
  assert.match(partial.stdout, /delivery unverified; no identified event in readable history/);
  assert.doesNotMatch(partial.stdout, /no event from a real session|must-not-read/);

  fs.writeFileSync(core.storeFile(now, env), JSON.stringify({ ...event, t: new Date(now).toISOString(), session: 'observed' }) + '\n', { mode: 0o600 });
  const observed = check();
  assert.equal(observed.status, 0, 'an in-scope event is still positive evidence');
  assert.match(observed.stderr, /Incomplete telemetry history: 1 day shard/);
  assert.match(observed.stdout, /^pi: 1 events from 1 sessions in readable history from the last 7 days/);
  assert.equal(fs.readlinkSync(unsafe), withheld);
  assert.deepEqual(treeSnapshot(target), before);
});

test('onboard --check rejects a stale event even in the oldest selected day shard', () => {
  const target = projectFixture(), store = tmpDir('check-cutoff');
  const env = { BRAINFAB_TELEMETRY_DIR: store };
  const now = Date.parse('2026-12-06T10:00:00Z');
  const cutoff = Date.parse('2026-11-29T10:00:00Z');
  const clock = path.join(tmpDir('check-clock'), 'freeze.cjs');
  fs.writeFileSync(clock, `Date.now = () => ${now};\n`);
  const check = () => spawnSync(process.execPath, ['--require', clock, path.join(ROOT, 'scripts/brainfab.js'), 'onboard', 'pi', '--check', '--target', target], {
    encoding: 'utf8', env: { ...process.env, HERDR_ENV: '0', ...env },
  });
  const record = (sessionId, time) => core.record('pi', { event: 'session_start', sessionId, cwd: target }, { env, now: time });
  assert.equal(core.storeFile(cutoff - 60_000, env), core.storeFile(cutoff + 60_000, env));
  assert.ok(record('stale', cutoff - 60_000));
  const stale = check();
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /no event from a real session in the last 7 days/);
  assert.ok(record('recent', cutoff + 60_000));
  const recent = check();
  assert.equal(recent.status, 0, recent.stderr);
  assert.match(recent.stdout, /^pi: 1 events from 1 sessions in the last 7 days/);
});

test('brainfab onboard registers, probes and reports a harness, and checks for real sessions', () => {
  const brainfab = brainfabFixture();
  const target = projectFixture();
  const one = cli(brainfab, ['onboard', 'codex', '--target', target]);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /^codex \(Codex CLI\)\n {2}hooks: \.codex\/hooks\.json updated\n {2}probe \(sh-only\): one normalized event recorded, no command text kept, nothing sent to the agent\n {2}reports: session start; prompts; tool calls; permission prompts; child session starts; root and child turn ends; compactions; root session shutdown\n {2}not recorded by this adapter: native tool outcomes; failed turns; child session shutdown; per-parent subagent totals\n {2}note: Codex runs a project's hooks only after a person trusts them/);
  assert.match(one.stdout, /POSIX-compatible session shell; PowerShell session shells are unsupported/);
  assert.match(one.stdout, /Command hook probes use sh, not the harness's native session shell/);
  assert.equal(fs.existsSync(path.join(target, '.claude/settings.json')), false, 'only the named harness is registered');

  const all = cli(brainfab, ['onboard', '--target', target]);
  assert.equal(all.status, 0, all.stderr);
  for (const rel of ['.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json', '.pi/settings.json']) assert.ok(fs.existsSync(path.join(target, rel)), rel);
  assert.match(all.stdout, /hooks: \.codex\/hooks\.json already registered/);
  assert.match(all.stdout, /Pi input source labels distinguish transports, not whether a person entered a prompt/);
  assert.match(all.stdout, /probe \(Node writer only\): skipped/);
  assert.match(all.stdout, /Standalone\/Bun Pi does not record; the Node writer probe is not a native Pi delivery check/);
  assert.equal([...all.stdout.matchAll(/skipped \(target code is not release-verified;.*no delivery verified/g)].length, 3);
  assert.match(cli(brainfab, ['onboard', '--help']).stdout, /--allow-target-code[\s\S]*The test store is not a code sandbox/);
  const illegal = cli(brainfab, ['onboard', '--check', '--allow-target-code', '--target', target]);
  assert.equal(illegal.status, 2);
  assert.match(illegal.stderr, /--allow-target-code cannot be combined with --check/);

  const store = tmpDir('check');
  const silent = cli(brainfab, ['onboard', 'pi', '--check', '--target', target], { BRAINFAB_TELEMETRY_DIR: store });
  assert.deepEqual([silent.status, silent.stdout], [1, 'pi: no event from a real session in the last 7 days\n']);
  core.record('pi', { event: 'session_start', sessionId: 'real-1', cwd: target }, { env: { BRAINFAB_TELEMETRY_DIR: store } });
  core.record('pi', { event: 'session_start', sessionId: 'elsewhere', cwd: checkoutFixture() }, { env: { BRAINFAB_TELEMETRY_DIR: store } });
  const heard = cli(brainfab, ['onboard', 'pi', '--check', '--target', target], { BRAINFAB_TELEMETRY_DIR: store });
  assert.equal(heard.status, 0);
  assert.match(heard.stdout, /^pi: 1 events from 1 sessions in the last 7 days \(session\.start 1\); last at /);

  const bare = cli(brainfab, ['onboard', '--target', checkoutFixture()]);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /No telemetry runtime in .*: run `brainfab pull/);
  for (const [args, message] of [[['onboard', 'a', 'b'], /name one harness/], [['onboard', 'x', '--like', 'codex'], /--like and --config go together/], [['onboard', '--like', 'codex', '--config', 'a.json'], /--like needs the new harness name/], [['onboard', 'nope', '--target', target], /Unknown harness: nope/]]) {
    const result = cli(brainfab, args);
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, message);
  }
});

test('all-harness onboarding refuses a runtime pin mismatch without rewriting any target settings', () => {
  const target = projectFixture();
  const paths = ['.codex/hooks.json', '.claude/settings.json', '.agents/hooks.json', '.pi/settings.json'];
  install.applyTelemetry(install.planTelemetry(target, { sourceRoot: ROOT, only: 'codex' }));
  for (const rel of paths.slice(1)) writeJson(path.join(target, rel), {});
  const file = path.join(target, install.TELEMETRY_PATH, 'core.cjs');
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.concat([original, Buffer.from('\n// benign fixture from a different revision\n')]));
  const before = treeSnapshot(target);
  const refused = cli(ROOT, ['onboard', '--target', target]);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /does not match this CLI's release pins; use the matching CLI or .*pull/);
  assert.equal(refused.stdout, '');
  assert.deepEqual(treeSnapshot(target), before);
});

test('worktree onboarding distinguishes the local Codex probe from the effective main declaration without writing it', () => {
  const { main, tree } = linkedWorktreeFixture();
  const target = path.join(tree, 'nested');
  const mainSettings = path.join(main, 'nested', '.codex/hooks.json');
  const localSettings = path.join(target, '.codex/hooks.json');
  fs.mkdirSync(target);
  fs.cpSync(path.join(ROOT, install.SOURCE_PATH), path.join(target, install.TELEMETRY_PATH), { recursive: true });
  const spy = path.join(tmpDir('inert-onboard-probe'), 'probe.cjs');
  fs.writeFileSync(spy, `require(${JSON.stringify(path.join(ROOT, 'scripts/lib/telemetry-install.js'))}).probe = (_, name) => {
  if (name !== 'codex') throw new Error('unexpected probe');
  return { ok: true };
};\n`);
  const store = tmpDir('history-only-codex');
  const onboard = (...args) => spawnSync(process.execPath, ['--require', spy, path.join(ROOT, 'scripts/brainfab.js'),
    'onboard', 'codex', '--target', target, ...args], { encoding: 'utf8', env: { ...process.env, BRAINFAB_TELEMETRY_DIR: store } });
  const beforeMain = treeSnapshot(main);
  const missing = onboard();
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stdout, /probe \(sh-only\): one normalized event recorded/);
  assert.match(missing.stderr, /Main-checkout Codex declaration is missing/);
  assert.ok(missing.stderr.includes(mainSettings));
  assert.match(missing.stderr, /native discovery and trust are not verified/);
  assert.ok(fs.existsSync(localSettings));
  assert.deepEqual(treeSnapshot(main), beforeMain);

  writeJson(mainSettings, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'inert foreign handler' }] }] } });
  const stale = fs.readFileSync(mainSettings);
  const mismatched = onboard();
  assert.equal(mismatched.status, 0, mismatched.stderr);
  assert.match(mismatched.stderr, /Main-checkout Codex declaration does not match/);
  assert.deepEqual(fs.readFileSync(mainSettings), stale);
  fs.writeFileSync(mainSettings, 'invalid inert settings\n');
  const invalid = onboard();
  assert.equal(invalid.status, 0, invalid.stderr);
  assert.match(invalid.stderr, /Cannot check the main-checkout Codex declaration/);
  assert.equal(fs.readFileSync(mainSettings, 'utf8'), 'invalid inert settings\n');

  fs.copyFileSync(localSettings, mainSettings);
  const beforeMatch = treeSnapshot(main);
  const matching = onboard();
  assert.equal(matching.status, 0, matching.stderr);
  assert.equal(matching.stderr, '');
  assert.match(matching.stdout, /Main-checkout Codex declaration matches.*the sh probe uses the local settings only/);
  assert.deepEqual(treeSnapshot(main), beforeMatch);
  const readOnly = onboard('--check');
  assert.equal(readOnly.status, 1);
  assert.match(readOnly.stdout, /no event from a real session/);
  assert.doesNotMatch(readOnly.stdout, /probe|declaration/);
});

test('onboard preflights every selected file before writing settings or a staged registry', () => {
  const brainfab = brainfabFixture();
  const registry = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const initial = fs.readFileSync(registry, 'utf8');
  const earlier = path.join(brainfab, '.claude/settings.json');
  const later = path.join(brainfab, '.pi/settings.json');
  writeJson(earlier, { theme: 'dark' });
  writeJson(later, { extensions: {} });
  const untouched = fs.readFileSync(earlier, 'utf8');
  const refused = cli(brainfab, ['onboard', '--target', brainfab]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /extensions must be an array/);
  assert.equal(fs.readFileSync(earlier, 'utf8'), untouched);
  assert.equal(fs.existsSync(path.join(brainfab, '.codex/hooks.json')), false);
  assert.equal(fs.existsSync(path.join(brainfab, '.agents/hooks.json')), false);
  assert.equal(fs.readFileSync(registry, 'utf8'), initial);

  const invalid = path.join(brainfab, '.newcli/hooks.json');
  writeJson(invalid, { hooks: [] });
  const definition = cli(brainfab, ['onboard', 'newcli', '--like', 'codex', '--config', '.newcli/hooks.json', '--target', brainfab]);
  assert.equal(definition.status, 2);
  assert.match(definition.stderr, /hooks must be an object/);
  assert.equal(fs.readFileSync(registry, 'utf8'), initial);
  assert.deepEqual(readJson(invalid), { hooks: [] });
});

test('--like binds the registry to its read bytes and checks settings before reserving the name', () => {
  const home = tmpDir('onboard-registry-drift-home');
  const stub = path.join(tmpDir('onboard-registry-drift-stub'), 'preload.cjs');
  fs.writeFileSync(stub, `const fs = require('node:fs');
const path = require('node:path');
const { BRAINFAB, REGISTRY, SETTINGS, EDITED, PHASE } = process.env;
const telemetry = require(path.join(BRAINFAB, 'scripts/lib/telemetry-install.js'));
telemetry.probe = () => ({ consentRequired: true, reason: 'inert fixture; no execution' });
const editSettings = () => {
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  fs.writeFileSync(SETTINGS, EDITED);
};
if (PHASE === 'registry') {
  const { openSync, closeSync } = fs;
  let fd;
  fs.openSync = (file, ...args) => {
    const opened = openSync(file, ...args);
    if (file === REGISTRY && fd === undefined) fd = opened;
    return opened;
  };
  fs.closeSync = closed => {
    closeSync(closed);
    if (closed !== fd) return;
    fd = -1;
    fs.writeFileSync(REGISTRY, EDITED); // Immediately after planning's verified descriptor read.
  };
} else if (PHASE === 'preflight' || PHASE === 'noop') {
  const preflight = telemetry.preflightOnboardRuntime;
  telemetry.preflightOnboardRuntime = (...args) => { preflight(...args); editSettings(); };
} else if (PHASE === 'staging') {
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, ...args) => {
    write(file, ...args);
    if (typeof file === 'string' && file.startsWith(REGISTRY + '.') && file.endsWith('.tmp')) editSettings();
  };
} else if (PHASE === 'between-files') {
  const rename = fs.renameSync;
  fs.renameSync = (file, dest) => { rename(file, dest); if (dest === REGISTRY) editSettings(); };
}\n`);
  for (const phase of ['registry', 'preflight', 'staging', 'between-files', 'noop']) {
    const brainfab = brainfabFixture(), registry = path.join(brainfab, 'runtime/telemetry/harnesses.json');
    const config = '.newcli/hooks.json', settings = path.join(brainfab, config);
    const onboard = ['onboard', 'newcli', '--target', brainfab];
    const define = [...onboard, '--like', 'codex', '--config', config];
    const initial = fs.readFileSync(registry, 'utf8');
    const changedRegistry = JSON.parse(initial);
    changedRegistry.harnesses.pi.label = 'Another maintainer’s Pi label';
    const edited = phase === 'registry' ? JSON.stringify(changedRegistry) : '{"description":"keep concurrent edit"}\n';
    if (phase === 'noop') {
      const { registry } = install.planHarnessDefinition(brainfab, 'newcli', { like: 'codex', config });
      const plan = () => install.planTelemetry(brainfab, { registry, only: 'newcli', dir: install.SOURCE_PATH });
      install.applyTelemetry(plan());
      assert.equal(plan()[0].changed, false, 'the configured hooks would not need rewriting');
    }
    const env = {
      HOME: home, PI_CODING_AGENT_DIR: path.join(home, '.pi'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      NODE_OPTIONS: `--require=${stub}`, BRAINFAB: brainfab, REGISTRY: registry, SETTINGS: settings, EDITED: edited, PHASE: phase,
    };
    const result = cli(brainfab, define, env);
    assert.equal(result.status, 1, `${phase}: ${result.stderr}`);
    assert.match(result.stderr, /native settings(?: directory)? changed since planning/);
    const conflicted = phase === 'registry' ? registry : result.stderr.includes('settings directory') ? path.dirname(settings) : settings;
    assert.ok(result.stderr.includes(`${conflicted}:`));
    if (phase === 'registry') {
      assert.equal(fs.readFileSync(registry, 'utf8'), edited);
      assert.equal(fs.existsSync(settings), false);
    } else {
      assert.equal(fs.readFileSync(settings, 'utf8'), edited);
    }
    const reserved = phase === 'between-files';
    assert.equal(Object.hasOwn(readJson(registry).harnesses, 'newcli'), reserved, phase);
    if (!reserved && phase !== 'registry') assert.equal(fs.readFileSync(registry, 'utf8'), initial);
    assert.equal(fs.readdirSync(path.dirname(registry)).some(file => file.endsWith('.tmp')), false);

    const retry = cli(brainfab, reserved ? onboard : define, { ...env, PHASE: '' });
    assert.equal(retry.status, 0, retry.stderr);
    assert.ok(Object.hasOwn(readJson(registry).harnesses, 'newcli'));
    if (phase === 'registry') assert.equal(readJson(registry).harnesses.pi.label, changedRegistry.harnesses.pi.label);
    else assert.equal(readJson(settings).description, 'keep concurrent edit');
    const stable = treeSnapshot(brainfab);
    const repeat = cli(brainfab, onboard, { ...env, PHASE: '' });
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.match(repeat.stdout, /already registered/);
    assert.deepEqual(treeSnapshot(brainfab), stable);
  }
});

test('reserved and managed paths are rejected in authored and hand-edited definitions before any writes', () => {
  const brainfab = brainfabFixture();
  const originalFile = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const original = fs.readFileSync(originalFile, 'utf8');
  const local = path.join(brainfab, '.claude/settings.local.json');
  writeJson(local, { fixture: 'project local override' });
  const localBytes = fs.readFileSync(local);
  const configs = ['.brainfab/install-state.json', '.brainfab/tracing.json', 'models.json', 'package.json', 'manifest.json', '.agents/skills/example/config.json',
    'models.json/hooks.json', 'PACKAGE.json/child.json', 'agents.md/hooks.json', 'SOUL.md/hooks.json', '.brainfab/install-state.json/child.json', '.claude/settings.json/child.json',
    '.claude/settings.local.json', '.CLAUDE/Settings.Local.json', '.claude/settings.local.json/hooks.json', '.Claude/Settings.Local.JSON/nested/hooks.json'];
  for (const config of configs) {
    const authored = cli(brainfab, ['onboard', 'newcli', '--like', 'codex', '--config', config, '--target', brainfab]);
    assert.equal(authored.status, 2, config);
    assert.match(authored.stderr, /reserved or managed path/);
    assert.equal(fs.readFileSync(originalFile, 'utf8'), original);
    assert.deepEqual(fs.readFileSync(local), localBytes);
    const registry = JSON.parse(original);
    if (config.startsWith('.claude/')) delete registry.harnesses.claude; // The guard still writes this file.
    registry.harnesses.newcli = { ...registry.harnesses.codex, config };
    writeJson(originalFile, registry);
    const target = tmpDir('no-managed-collision-writes');
    for (const args of [['--dry-run'], []]) {
      const refused = cli(brainfab, ['pull', '--target', target, ...args]);
      assert.equal(refused.status, 2, config);
      assert.match(refused.stderr, /reserved or managed path/);
      assert.deepEqual(fs.readdirSync(target), [], 'preflight before writing any file');
      assert.deepEqual(readJson(originalFile), registry);
    }
    fs.writeFileSync(originalFile, original);
  }
});

test('shared settings remain reserved even when their built-in telemetry entry is missing', () => {
  const brainfab = brainfabFixture({ pull: true });
  const file = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const original = readJson(file);
  for (const [owner, config] of [['claude', '.claude/settings.json'], ['antigravity', '.agents/hooks.json'], ['pi', '.pi/settings.json'], ['pi', '.PI/settings.json']]) {
    const registry = structuredClone(original);
    delete registry.harnesses[owner];
    writeJson(file, registry);
    const before = treeSnapshot(brainfab);
    const authored = cli(brainfab, ['onboard', 'newcli', '--like', 'codex', '--config', config, '--target', brainfab]);
    assert.equal(authored.status, 2, config);
    assert.match(authored.stderr, /reserved or managed path/);
    assert.deepEqual(treeSnapshot(brainfab), before, 'authoring must not change the registry or create settings');

    registry.harnesses.codex.config = config;
    writeJson(file, registry);
    assert.throws(() => install.readRegistry(brainfab), /reserved or managed path/);
    const target = tmpDir('no-shared-settings-writes');
    const empty = fs.statSync(target).mtimeMs;
    for (const flags of [['--dry-run'], []]) {
      const refused = cli(brainfab, ['pull', '--target', target, ...flags]);
      assert.equal(refused.status, 2, `${config}: ${refused.stderr}`);
      assert.match(refused.stderr, /reserved or managed path/);
      assert.deepEqual(fs.readdirSync(target), [], 'refuse before writing managed files, state or native settings');
      assert.equal(fs.statSync(target).mtimeMs, empty);
    }
    // The built-in name is not sufficient: the declaration must also use the intended format/layout.
    registry.harnesses[owner] = { ...registry.harnesses.codex, config: original.harnesses[owner].config };
    registry.harnesses.codex = original.harnesses.codex;
    writeJson(file, registry);
    assert.throws(() => install.readRegistry(brainfab), /reserved or managed path/);
  }
});

test('a harness settings file cannot also be another setting’s directory', () => {
  const brainfab = brainfabFixture();
  const registryFile = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const original = readJson(registryFile);
  for (const [existing, candidate] of [['.extra/settings.json', '.extra/SETTINGS.json/hooks.json'], ['.extra/settings.json/hooks.json', '.extra/settings.json']]) {
    const registry = structuredClone(original);
    registry.harnesses.first = { ...registry.harnesses.codex, config: existing };
    writeJson(registryFile, registry);
    const authored = cli(brainfab, ['onboard', 'second', '--like', 'codex', '--config', candidate, '--target', brainfab]);
    assert.equal(authored.status, 2);
    assert.match(authored.stderr, /settings file\/directory conflict/);
    assert.deepEqual(readJson(registryFile), registry);
    assert.equal(fs.existsSync(path.join(brainfab, '.extra')), false);
    registry.harnesses.second = { ...registry.harnesses.codex, config: candidate };
    writeJson(registryFile, registry);
    const target = tmpDir('no-cross-setting-writes');
    for (const args of [['--dry-run'], []]) {
      const refused = cli(brainfab, ['pull', '--target', target, ...args]);
      assert.equal(refused.status, 2);
      assert.match(refused.stderr, /settings file\/directory conflict/);
      assert.deepEqual(fs.readdirSync(target), []);
    }
  }
});

test('pull refuses inconsistent parent spellings on a fresh target and accepts exact shared parents', t => {
  const witness = tmpDir('settings-parent-case-witness');
  fs.mkdirSync(path.join(witness, 'CaseWitness'));
  const ignoresCase = fs.existsSync(path.join(witness, 'casewitness'));
  t.diagnostic(`fixture volume is case-${ignoresCase ? 'insensitive' : 'sensitive'}; rejection is deterministic on both`);
  const brainfab = brainfabFixture({ pull: true });
  const registryFile = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const original = readJson(registryFile);
  const inconsistent = /Inconsistent casing for shared settings directory/i;
  const refusedPull = () => {
    const target = tmpDir('fresh-case-settings-target');
    const mtime = fs.statSync(target, { bigint: true }).mtimeNs;
    for (const flags of [['--dry-run'], []]) {
      const out = cli(brainfab, ['pull', '--target', target, ...flags]);
      assert.equal(out.status, 2, out.stderr);
      assert.match(out.stderr, inconsistent);
      assert.equal(out.stdout, '');
      assert.deepEqual(fs.readdirSync(target), [], 'no managed files, install state, settings, or directories');
      assert.equal(fs.statSync(target, { bigint: true }).mtimeNs, mtime);
    }
  };
  for (const [first, second] of [['.Foo/one.json', '.foo/two.json'], ['.Foo/Nested/one.json', '.Foo/nested/two.json']]) {
    const registry = structuredClone(original);
    registry.harnesses.first = { ...original.harnesses.claude, config: first };
    writeJson(registryFile, registry);
    const input = fs.readFileSync(registryFile);
    const authored = cli(brainfab, ['onboard', 'second', '--like', 'claude', '--config', second, '--target', brainfab]);
    assert.equal(authored.status, 2, authored.stderr);
    assert.match(authored.stderr, inconsistent);
    assert.deepEqual(fs.readFileSync(registryFile), input);
    assert.equal(fs.existsSync(path.join(brainfab, '.Foo')), false);
    registry.harnesses.second = { ...original.harnesses.claude, config: second };
    writeJson(registryFile, registry);
    refusedPull();
  }
  // W12/guard settings and managed-file destinations can also create the parent first.
  for (const config of ['.PI/other.json', '.Gemini/other.json']) {
    const registry = structuredClone(original);
    delete registry.harnesses.pi;
    registry.harnesses.first = { ...original.harnesses.claude, config };
    writeJson(registryFile, registry);
    refusedPull();
  }
  const registry = structuredClone(original);
  for (const name of ['first', 'second']) registry.harnesses[name] = { ...original.harnesses.claude, config: `.Foo/Nested/${name}.json` };
  writeJson(registryFile, registry);
  const target = tmpDir('same-spelling-settings-parents');
  const out = cli(brainfab, ['pull', '--target', target]);
  assert.equal(out.status, 0, out.stderr);
  for (const name of ['first', 'second']) assert.ok(readJson(path.join(target, registry.harnesses[name].config)).hooks.SessionEnd.length);
  assert.ok(fs.existsSync(path.join(target, '.brainfab/install-state.json')));
});

test('Claude-derived installation launchers pin their runtime in source and consumer plans', () => {
  const brainfab = brainfabFixture();
  const project = projectFixture();
  const name = 'claude-like';
  const { registry } = install.planHarnessDefinition(brainfab, name, { like: 'claude', config: '.other/hooks.json' });
  assert.equal(registry.harnesses[name].layout, 'installation');
  assert.equal(registry.harnesses[name].hookSchema, undefined, 'a runtime pin is independent of Codex settings validation');
  for (const [target, dir] of [[brainfab, install.SOURCE_PATH], [project, install.TELEMETRY_PATH]]) {
    const [planned] = install.planTelemetry(target, { registry, only: name, dir });
    const command = planned.next.hooks.PostToolUse[0].hooks[0].command;
    assert.match(command, /-- "\$f" 'claude-like' '[a-f0-9]{64}' '[a-f0-9]{64}'/);
    assert.match(command, /if \(!sources\) return;/);
    assert.doesNotMatch(command, /node "\$f" claude-like/);
    assert.equal(fs.existsSync(planned.file), false);
  }
});

test('onboard --like only authors in the brainfab source; normal pulls distribute the new definition and hook together', () => {
  const brainfab = brainfabFixture({ pull: true });
  const target = projectFixture();
  const sourceRegistry = path.join(brainfab, 'runtime/telemetry/harnesses.json');
  const installedRegistry = path.join(target, '.brainfab/telemetry/harnesses.json');
  const initial = fs.readFileSync(sourceRegistry, 'utf8');
  const args = ['onboard', 'newcli', '--like', 'codex', '--config', '.newcli/hooks.json', '--label', 'New CLI'];
  const refused = cli(brainfab, [...args, '--target', target]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--like is only supported in the brainfab source checkout/);
  assert.equal(fs.readFileSync(sourceRegistry, 'utf8'), initial);
  assert.equal(fs.readFileSync(installedRegistry, 'utf8'), initial);
  const pull = () => cli(brainfab, ['pull', '--target', target]);
  const without = pull();
  assert.equal(without.status, 0, without.stderr);
  assert.equal(fs.existsSync(path.join(target, '.newcli/hooks.json')), false, 'no orphan hook after a pull without the definition');

  const result = cli(brainfab, [...args, '--target', brainfab]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^defined newcli from codex's hook format in runtime\/telemetry\/harnesses\.json; commit that file in brainfab\nnewcli \(New CLI\)\n {2}hooks: \.newcli\/hooks\.json updated\n {2}probe \(sh-only\): one normalized event recorded/);
  const entry = readJson(path.join(brainfab, 'runtime/telemetry/harnesses.json')).harnesses.newcli;
  assert.deepEqual([entry.format, entry.config, entry.stdout, entry.events], ['claude-hooks', '.newcli/hooks.json', '{}', readJson(path.join(ROOT, 'runtime/telemetry/harnesses.json')).harnesses.codex.events]);
  assert.match(entry.notes[0], /not yet seen running/);
  const launcher = readJson(path.join(brainfab, '.newcli/hooks.json')).hooks.Stop[0].hooks[0].command;
  assert.match(launcher, /\/runtime\/telemetry\/collect\.cjs;/);
  assert.match(launcher, /-- "\$f" 'newcli' '[a-f0-9]{64}' '[a-f0-9]{64}'/);
  assert.deepEqual(Object.keys(readJson(path.join(ROOT, 'runtime/telemetry/harnesses.json')).harnesses), ['claude', 'codex', 'antigravity', 'pi'], 'the real registry is untouched');
  const beforePull = cli(brainfab, ['onboard', 'newcli', '--target', target]);
  assert.equal(beforePull.status, 2);
  assert.match(beforePull.stderr, /Unknown harness: newcli/);
  assert.equal(fs.existsSync(path.join(target, '.newcli/hooks.json')), false);

  const nested = cli(brainfab, ['onboard', 'deepcli', '--like', 'antigravity', '--config', '.deep/config/hooks.json', '--target', brainfab]);
  assert.equal(nested.status, 0, nested.stderr + nested.stdout);
  const withDefinition = pull();
  assert.equal(withDefinition.status, 0, withDefinition.stderr);
  assert.deepEqual(readJson(installedRegistry), readJson(sourceRegistry));
  assert.match(readJson(path.join(target, '.deep/config/hooks.json'))[install.ANTIGRAVITY_NAME].Stop[0].command, /^f=\.\.\/\.\.\/\.brainfab\/telemetry\/collect\.cjs;/);
  const second = pull();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Factory telemetry: registered for .*newcli, deepcli; already registered/);
  const olderCli = cli(ROOT, ['onboard', 'newcli', '--target', target]);
  assert.equal(olderCli.status, 0, olderCli.stderr);
  assert.match(olderCli.stdout, /already registered\n  probe \(sh-only\): one normalized event recorded/);

  for (const [args, message] of [
    [['newcli', '--like', 'codex', '--config', '.x/hooks.json'], /already in the registry/],
    [['other', '--like', 'nope', '--config', '.x/hooks.json'], /--like must name a known harness/],
    [['other', '--like', 'pi', '--config', '.x/hooks.json'], /Pi-style harness needs its own extension/],
    [['other', '--like', 'codex', '--config', '../x/hooks.json'], /--config must be a JSON file path inside the project/],
    [['other', '--like', 'codex', '--config', '.codex/hooks.json'], /already belongs to another harness/],
    [['Bad_Name', '--like', 'codex', '--config', '.x/hooks.json'], /lowercase letters, digits and hyphens/],
    [['other', '--like', 'codex', '--config', 'runtime/telemetry/harnesses.json'], /reserved or managed path/],
    [['other', '--like', 'codex', '--config', '.x/hooks.json', '--check'], /cannot be combined with --check/],
  ]) {
    const refused = cli(brainfab, ['onboard', ...args, '--target', brainfab]);
    assert.equal(refused.status, 2, args.join(' '));
    assert.match(refused.stderr, message);
  }
});

test('brainfab registers its own harness settings from the registry, and ships the runtime', () => {
  // The repository's tracked settings are what the installer would write for the source layout.
  const plan = install.planTelemetry(ROOT, { sourceRoot: ROOT, dir: install.SOURCE_PATH });
  assert.deepEqual(plan.filter(item => item.changed).map(item => item.rel), []);
  const files = readJson(path.join(ROOT, 'package.json')).files;
  for (const rel of ['runtime/telemetry/*.cjs', 'runtime/telemetry/harnesses.json', 'scripts/lib/telemetry-install.js']) assert.ok(files.includes(rel), rel);
  // No instruction an agent reads mentions the collector.
  for (const rel of ['project/AGENTS.md', 'skills', 'agents', '.claude/commands', '.pi/prompts', '.codex/prompts', '.gemini/commands', 'commands', 'references']) {
    const walk = file => fs.statSync(file).isDirectory() ? fs.readdirSync(file).flatMap(name => walk(path.join(file, name))) : [file];
    for (const file of walk(path.join(ROOT, rel))) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /runtime\/telemetry|brainfab\/telemetry|factory telemetry/i, path.relative(ROOT, file));
  }
});

test('Codex keeps a tool’s cwd as context, not session attribution or delivery', () => {
  const a = projectFixture(), b = projectFixture(), store = tmpDir('codex-session-cwd');
  gitAt(b, 'symbolic-ref', 'HEAD', 'refs/heads/FAC-987-other');
  install.applyTelemetry(install.planTelemetry(a, { sourceRoot: ROOT, only: 'codex' }));
  for (const [hook_event_name, cwd] of [['SessionStart', a], ['PostToolUse', b], ['SessionEnd', a]]) {
    const shell = hook_event_name === 'PostToolUse' ? { tool_name: 'Bash', tool_input: { command: 'npm test' } } : {};
    const result = launch(a, 'codex', { hook_event_name, session_id: 'from-a', cwd, ...shell }, store);
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '{}', '']);
  }
  const events = lines(store);
  const tool = events.find(event => event.event === 'tool');
  assert.deepEqual([tool.cwd, tool.sessionCwd, tool.physicalCwd, tool.project, tool.root, tool.branch], [b, a, a, a, a, 'main']);
  assert.equal(Object.hasOwn(tool, 'ticket'), false);
  const legacy = { ...tool, sessionCwd: undefined, root: b, project: b, branch: 'FAC-987-other', ticket: 'FAC-987', ticketFrom: 'branch' };
  assert.equal(core.append(legacy, { env: { BRAINFAB_TELEMETRY_DIR: store } }), true);
  const [summary] = summarize([...events, { ...legacy, t: tool.t }]);
  assert.deepEqual([summary.root, summary.project, summary.branch, summary.tools], [a, a, 'main', 2]);
  assert.equal(Object.hasOwn(summary, 'ticket'), false);
  const checked = target => cli(ROOT, ['onboard', 'codex', '--check', '--target', target], { BRAINFAB_TELEMETRY_DIR: store });
  const there = checked(b);
  assert.equal(there.status, 1);
  assert.match(there.stdout, /no event from a real session/);
  const here = checked(a);
  assert.equal(here.status, 0, here.stderr);
  assert.match(here.stdout, /3 events from 1 sessions.*tool 1/);
});

test('the same committed Codex hooks run from a real sibling worktree and clone without pull or settings drift', () => {
  const parent = tmpDir('codex-checkouts');
  const root = path.join(parent, 'original'), sibling = path.join(parent, 'sibling'), clone = path.join(parent, 'clone');
  const pkg = "pkg with a 'quote' and $literal";
  const store = tmpDir('installed-codex');
  fs.mkdirSync(path.join(root, pkg), { recursive: true });
  gitAt(root, 'init', '-q', '-b', 'main');
  for (const target of [root, path.join(root, pkg)]) {
    const pull = cli(ROOT, ['pull', '--target', target]);
    assert.equal(pull.status, 0, pull.stderr);
    const result = install.probe(target, 'codex');
    assert.equal(result.ok, true, result.reason);
  }
  const settings = ['.codex/hooks.json', `${pkg}/.codex/hooks.json`];
  const expected = settings.map(rel => fs.readFileSync(path.join(root, rel), 'utf8'));
  assert.notEqual(expected[0], expected[1], 'Git root and nested placements have different launchers');
  for (const text of expected) assert.equal(text.includes(root), false, 'no host path in shared settings');
  gitAt(root, 'add', '-f', '--', ...settings, install.TELEMETRY_PATH, `${pkg}/${install.TELEMETRY_PATH}`);
  gitAt(root, 'commit', '-qm', 'Track the exact installed Codex settings and collector');
  gitAt(root, 'worktree', 'add', '-qb', 'worktree-test', sibling);
  gitAt(parent, 'clone', '-q', root, clone);

  const nested = path.join(root, pkg);
  const start = (target, cwd, session_id) => {
    const result = launch(target, 'codex', { hook_event_name: 'SessionStart', cwd, session_id }, store, { cwd });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '{}', '']);
  };
  start(nested, nested, 'original-nested');
  assert.equal(lines(store).length, 1);
  const check = (target, harness = 'codex', dir = store) => cli(ROOT, ['onboard', harness, '--check', '--target', target], { BRAINFAB_TELEMETRY_DIR: dir });
  assert.match(check(root).stdout, /^codex: 1 events from 1 sessions/);
  const silent = check(sibling);
  assert.equal(silent.status, 1, 'the main checkout does not prove sibling delivery');
  assert.match(silent.stdout, /no event from a real session/);
  for (const checkout of [sibling, clone]) {
    const label = path.basename(checkout), pkgCwd = path.join(checkout, pkg);
    assert.equal(gitAt(checkout, 'status', '--porcelain'), '');
    assert.deepEqual(settings.map(rel => fs.readFileSync(path.join(checkout, rel), 'utf8')), expected);
    start(checkout, pkgCwd, `${label}-root`);
    start(pkgCwd, pkgCwd, `${label}-nested`);
    assert.deepEqual(settings.map(rel => fs.readFileSync(path.join(checkout, rel), 'utf8')), expected);
    assert.equal(gitAt(checkout, 'status', '--porcelain'), '', 'no pull or tracked diff');
  }
  assert.deepEqual(lines(store).map(event => [event.session, event.root]), [
    ['original-nested', root], ['sibling-root', sibling], ['sibling-nested', sibling], ['clone-root', clone], ['clone-nested', clone],
  ]);
  const [mainDelivery, siblingDelivery] = [check(root), check(sibling)];
  assert.deepEqual([mainDelivery.status, siblingDelivery.status], [0, 0]);
  assert.match(mainDelivery.stdout, /^codex: 1 events from 1 sessions/);
  assert.match(siblingDelivery.stdout, /^codex: 2 events from 2 sessions/);
  const nestedDelivery = check(nested);
  assert.equal(nestedDelivery.status, 0);
  assert.match(nestedDelivery.stdout, /^codex: 1 events from 1 sessions/);

  const piStore = tmpDir('pi-worktree-check');
  const env = { BRAINFAB_TELEMETRY_DIR: piStore };
  assert.ok(core.record('pi', { event: 'session_start', sessionId: 'from-main', cwd: root }, { env }));
  assert.equal(check(root, 'pi', piStore).status, 0);
  assert.equal(check(sibling, 'pi', piStore).status, 1);
  assert.ok(core.record('pi', { event: 'session_start', sessionId: 'from-sibling', cwd: sibling }, { env }));
  assert.deepEqual(lines(piStore).map(event => [event.root, event.project]), [[root, root], [sibling, root]]);
  for (const target of [root, sibling]) {
    const own = check(target, 'pi', piStore);
    assert.equal(own.status, 0, own.stderr);
    assert.match(own.stdout, /^pi: 1 events from 1 sessions/);
  }
});

test('a non-Git Codex launcher is portable from descendants and refuses ambiguous installs', () => {
  const plain = tmpDir('non-git'), moved = tmpDir('non-git-copy'), store = tmpDir('non-git-codex');
  const pull = cli(ROOT, ['pull', '--target', plain]);
  assert.equal(pull.status, 0, pull.stderr);
  fs.cpSync(plain, moved, { recursive: true });
  const settings = '.codex/hooks.json';
  const before = fs.readFileSync(path.join(plain, settings), 'utf8');
  assert.equal(before.includes(plain), false);
  for (const [target, session_id] of [[plain, 'plain'], [moved, 'copied']]) {
    const cwd = path.join(target, 'inside');
    fs.mkdirSync(cwd);
    const result = launch(target, 'codex', { hook_event_name: 'SessionStart', cwd, session_id }, store, { cwd });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '{}', '']);
    assert.equal(lines(store).at(-1).sessionCwd, cwd);
    assert.equal(fs.readFileSync(path.join(target, settings), 'utf8'), before);
    const checked = cli(ROOT, ['onboard', 'codex', '--check', '--target', target], { BRAINFAB_TELEMETRY_DIR: store });
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, /1 events from 1 sessions/);
  }
  const ambiguous = path.join(moved, 'inside');
  // A second managed config without a runtime still conflicts; never run the ancestor collector on its behalf.
  writeJson(path.join(ambiguous, settings), JSON.parse(before));
  const refused = launch(ambiguous, 'codex', { hook_event_name: 'SessionStart', cwd: ambiguous, session_id: 'ambiguous' }, store);
  assert.deepEqual([refused.status, refused.stdout, refused.stderr], [0, '{}', '']);
  assert.deepEqual(lines(store).map(event => event.session), ['plain', 'copied']);
  const stillAmbiguous = cli(ROOT, ['pull', '--target', ambiguous]);
  assert.equal(stillAmbiguous.status, 0, stillAmbiguous.stderr);
  assert.deepEqual(install.probe(ambiguous, 'codex'), { ok: false, reason: 'expected one event, found 0' });
});

test('real pulls preserve Antigravity project handlers and matcher groups within the telemetry group', () => {
  const target = projectFixture();
  const file = path.join(target, '.agents/hooks.json');
  const key = install.ANTIGRAVITY_NAME;
  const hook = (command, timeout = 8) => ({ type: 'command', command, timeout });
  const foreignBefore = hook('node project-before.cjs');
  const foreignAfter = hook('node project-after.cjs');
  const lookalike = hook(`f=../custom/telemetry/collect.cjs; if [ -f "$f" ]; then node "$f" antigravity; else printf '%s' '{}'; fi`);
  const oldManaged = hook(`f=../runtime/telemetry/collect.cjs; if [ -f "$f" ]; then node "$f" antigravity; else printf '%s' '{}'; fi`, 5);
  const sourceManaged = hook(install.hookCommand('antigravity', harnesses.antigravity, install.SOURCE_PATH), 5);
  const installed = hook(install.hookCommand('antigravity', harnesses.antigravity, install.TELEMETRY_PATH), 5);
  const beforeGroup = { matcher: '^run_command$', hooks: [lookalike] };
  const afterGroup = { matcher: '^read_file$', hooks: [foreignAfter] };
  const unmapped = { matcher: 'manage_task', hooks: [foreignBefore] };
  const foreignNamespace = { Stop: [lookalike] };
  writeJson(file, {
    project: foreignNamespace,
    [key]: {
      Stop: [foreignBefore, oldManaged, lookalike, sourceManaged, foreignAfter],
      PostToolUse: [beforeGroup, { matcher: '*', hooks: [foreignBefore, oldManaged, lookalike, sourceManaged] }, afterGroup],
      PreToolUse: [unmapped],
    },
  });
  const pull = () => cli(ROOT, ['pull', '--target', target]);
  const first = pull();
  assert.equal(first.status, 0, first.stderr);
  const settings = readJson(file);
  assert.deepEqual(settings.project, foreignNamespace);
  assert.deepEqual(settings[key].Stop, [foreignBefore, installed, lookalike, foreignAfter]);
  assert.deepEqual(settings[key].PostToolUse, [beforeGroup, { matcher: '*', hooks: [foreignBefore, installed, lookalike] }, afterGroup]);
  assert.deepEqual(settings[key].PreToolUse, [unmapped]);
  const before = fs.readFileSync(file, 'utf8');
  const freeze = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(file, freeze, freeze);
  const second = pull();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Factory telemetry:.*already registered/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.statSync(file).mtimeMs, freeze.getTime(), 'repeated pull does not rewrite Antigravity settings');
});

test('Antigravity dry-run, pull and onboarding preserve the optional enabled setting', async t => {
  const key = install.ANTIGRAVITY_NAME;
  const owned = { type: 'command', command: install.hookCommand('antigravity', harnesses.antigravity, install.TELEMETRY_PATH), timeout: 5 };
  const project = { type: 'command', command: 'node project-hook.cjs' };
  const beforeGroup = { matcher: '^read_file$', hooks: [project] };
  const afterGroup = { matcher: '^write_file$', hooks: [project] };
  const foreign = { enabled: false, Stop: [project] };
  for (const [label, enabled] of [['disabled flag only', false], ['disabled with project hooks', false], ['explicitly enabled', true], ['enabled by default', undefined]]) {
    await t.test(label, () => {
      const target = projectFixture(), file = path.join(target, '.agents/hooks.json');
      const flag = enabled === undefined ? {} : { enabled };
      const mixed = label !== 'disabled flag only';
      writeJson(file, { project: foreign, [key]: { ...flag, ...(mixed ? { PostToolUse: [beforeGroup, afterGroup] } : {}) } });
      const original = fs.readFileSync(file, 'utf8');
      const pull = (...args) => cli(ROOT, ['pull', '--target', target, ...args]);
      const dry = pull('--dry-run');
      assert.equal(dry.status, 0, dry.stderr);
      assert.match(dry.stdout, /would register factory telemetry/);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      assert.equal(fs.existsSync(path.join(target, '.brainfab/install-state.json')), false);
      const first = pull();
      assert.equal(first.status, 0, first.stderr);
      const settings = readJson(file);
      assert.deepEqual(settings.project, foreign);
      assert.equal(Object.hasOwn(settings[key], 'enabled'), enabled !== undefined);
      assert.equal(settings[key].enabled, enabled);
      const managed = { matcher: '*', hooks: [owned] };
      assert.deepEqual(settings[key].PostToolUse, mixed ? [beforeGroup, afterGroup, managed] : [managed]);

      const registered = fs.readFileSync(file, 'utf8');
      const freeze = new Date('2001-01-01T00:00:00Z');
      fs.utimesSync(file, freeze, freeze);
      const repeated = pull();
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.match(repeated.stdout, /Factory telemetry:.*already registered/);
      const onboard = cli(ROOT, ['onboard', 'antigravity', '--target', target, ...(enabled === false ? [] : ['--allow-target-code'])]);
      assert.equal(onboard.status, 0, onboard.stderr);
      if (enabled === false) {
        let ran = false;
        const result = install.probe(target, 'antigravity', { allowTargetCode: true, run: () => { ran = true; } });
        assert.equal(ran, false, 'a disabled definition must not launch a synthetic hook');
        assert.deepEqual(result, { ok: false, disabled: true, reason: '.agents/hooks.json sets brainfab-telemetry.enabled to false' });
        assert.match(onboard.stdout, /probe \(sh-only\): skipped \(disabled: .*enabled to false\); no delivery verified/);
        assert.match(onboard.stdout, /when enabled, reports:/);
        assert.doesNotMatch(onboard.stdout, /one normalized event recorded|FAILED:/);
      } else {
        assert.match(onboard.stdout, /probe \(sh-only\): one normalized event recorded/);
      }
      assert.equal(fs.readFileSync(file, 'utf8'), registered);
      assert.equal(fs.statSync(file).mtimeMs, freeze.getTime(), 'neither repeat pull nor onboard rewrites settings');
    });
  }
});

test('invalid Antigravity enabled types fail preflight before pull or onboarding writes', () => {
  const target = projectFixture(), file = path.join(target, '.agents/hooks.json');
  for (const enabled of [null, 'false', 0, [], {}]) {
    writeJson(file, { [install.ANTIGRAVITY_NAME]: { enabled } });
    const original = fs.readFileSync(file, 'utf8');
    for (const args of [['pull', '--dry-run'], ['pull'], ['onboard']]) {
      const result = cli(ROOT, [...args, '--target', target]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /brainfab-telemetry\.enabled must be a boolean/);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
      for (const unwritten of ['.brainfab/install-state.json', '.claude/settings.json', '.codex/hooks.json', '.pi/settings.json']) {
        assert.equal(fs.existsSync(path.join(target, unwritten)), false, unwritten);
      }
    }
  }
});

test('pull preflight refuses an invalid Antigravity tool group without writing', () => {
  const target = projectFixture(), file = path.join(target, '.agents/hooks.json');
  const invalid = { [install.ANTIGRAVITY_NAME]: { PostToolUse: [{ type: 'command', command: 'keep this' }] } };
  writeJson(file, invalid);
  const result = cli(ROOT, ['pull', '--target', target]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /PostToolUse must use matcher groups/);
  assert.deepEqual(readJson(file), invalid);
  assert.equal(fs.existsSync(path.join(target, '.brainfab/install-state.json')), false);
  assert.equal(fs.existsSync(path.join(target, '.claude/settings.json')), false);
});

test('repeat pull with tracing preserves the native hook/extension order without rewriting settings', () => {
  const target = projectFixture();
  const home = tmpDir('tracing-home');
  const bin = tmpDir('tracing-bin');
  for (const [name, command] of [
    ['pi', "printf '1.3.0\\n'"], ['claude', "printf '2.1.348\\n'"],
    ['npm', 'test "$1" = ci || exit 1\nmkdir -p node_modules/@langfuse/otel\nprintf \'{}\' > node_modules/@langfuse/otel/package.json'],
  ]) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${command}\n`, { mode: 0o700 });
  const env = { HOME: home, PI_CODING_AGENT_DIR: path.join(home, '.pi/agent'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const pull = () => cli(ROOT, ['pull', '--langfuse', '--target', target], env);
  const first = pull();
  assert.equal(first.status, 0, first.stderr);
  const claudeFile = path.join(target, '.claude/settings.json'), piFile = path.join(target, '.pi/settings.json');
  const claude = readJson(claudeFile), pi = readJson(piFile);
  const tracing = `node "$HOME/.cache/brainfab/bootstrap/bootstrap-claude.cjs"`;
  const piTracing = '../.brainfab/observability/pi.js';
  const tracingGroup = claude.hooks.Stop.find(group => group.hooks.some(hook => hook.command === tracing));
  claude.hooks.Stop = [tracingGroup, { hooks: [] }, ...claude.hooks.Stop.filter(group => group !== tracingGroup)];
  pi.extensions = [piTracing, ...pi.extensions.filter(value => value !== piTracing)];
  writeJson(claudeFile, claude);
  writeJson(piFile, pi);
  const freeze = new Date('2001-01-01T00:00:00Z');
  for (const file of [claudeFile, piFile]) fs.utimesSync(file, freeze, freeze);
  const repeated = pull();
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stdout, /Factory telemetry:.*already registered/);
  assert.deepEqual(readJson(claudeFile), claude);
  assert.deepEqual(readJson(piFile), pi);
  for (const file of [claudeFile, piFile]) assert.equal(fs.statSync(file).mtimeMs, freeze.getTime(), `${file} was not rewritten`);
});

test('a pull installs the runtime, registers every harness, and a second pull changes nothing', () => {
  const target = tmpDir('pulled');
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', target]).status, 0);
  const pull = () => spawnSync(process.execPath, [path.join(ROOT, 'scripts/brainfab.js'), 'pull', '--target', target], { encoding: 'utf8' });
  const dry = spawnSync(process.execPath, [path.join(ROOT, 'scripts/brainfab.js'), 'pull', '--target', target, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would register the branch guard .* in \.claude\/settings\.json, \.pi\/settings\.json, and \.agents\/hooks\.json/);
  assert.match(dry.stdout, /would register factory telemetry from \.brainfab\/telemetry for claude, codex, antigravity, pi\n/);
  assert.equal(fs.existsSync(path.join(target, '.codex')), false, 'a dry run writes nothing');

  const custom = '../custom/telemetry/pi.cjs';
  writeJson(path.join(target, '.pi/settings.json'), { extensions: [custom] });
  const managedCompact = { type: 'command', command: install.hookCommand('claude', harnesses.claude, install.TELEMETRY_PATH, target), timeout: 5 };
  const projectPre = { matcher: 'manual', hooks: [{ type: 'command', command: './project/check-compact.sh' }] };
  const projectPost = { matcher: 'auto', hooks: [{ type: 'command', command: './project/after-compact.sh' }] };
  writeJson(path.join(target, '.claude/settings.json'), { hooks: {
    PreCompact: [{ ...projectPre, hooks: [managedCompact, ...projectPre.hooks] }, { hooks: [managedCompact] }],
    PostCompact: [projectPost],
  } });
  const first = pull();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Factory telemetry: registered for claude, codex, antigravity, pi; updated \.claude\/settings\.json, \.codex\/hooks\.json, \.agents\/hooks\.json, \.pi\/settings\.json\.\n/);
  assert.deepEqual(fs.readdirSync(path.join(target, install.TELEMETRY_PATH)).sort(), ['README.md', 'collect.cjs', 'core.cjs', 'harnesses.json', 'pi-writer.cjs', 'pi.cjs', 'read.cjs']);
  assert.deepEqual(fs.readFileSync(path.join(target, install.TELEMETRY_PATH, 'README.md')),
    fs.readFileSync(path.join(ROOT, 'runtime/telemetry/README.md')), 'pull installs the versioned guide as-is');
  for (const name of ['claude', 'codex', 'antigravity', 'pi']) assert.equal(install.probe(target, name, { allowTargetCode: true }).ok, true, name);
  // Telemetry shares PostToolUse with W12's Read hook, and the other registrations still coexist.
  const claude = readJson(path.join(target, '.claude/settings.json'));
  assert.deepEqual(claude.hooks.PreCompact, [projectPre], 'pull removes only old managed PreCompact hooks');
  assert.deepEqual(claude.hooks.PostCompact, [projectPost, { hooks: [managedCompact] }]);
  const source = readJson(path.join(ROOT, '.claude/settings.json')).hooks;
  const sourceCommand = install.hookCommand('claude', harnesses.claude, 'runtime/telemetry', ROOT);
  assert.ok(source.PostCompact.some(group => group.hooks.some(hook => hook.command === sourceCommand)));
  assert.ok(!(source.PreCompact || []).some(group => group.hooks.some(hook => hook.command === sourceCommand)));
  const store = tmpDir('post-compact-launcher');
  const completion = spawnSync('/bin/sh', ['-c', claude.hooks.PostCompact[1].hooks[0].command], { cwd: target, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', HERDR_ENV: '0', CLAUDE_PROJECT_DIR: target },
    input: JSON.stringify({ hook_event_name: 'PostCompact', session_id: 'completed', cwd: target, compact_summary: 'PRIVATE_SUMMARY' }),
  });
  assert.deepEqual([completion.status, completion.stdout, completion.stderr], [0, '', '']);
  assert.equal(summarize(lines(store))[0].compactions, 1);
  assert.doesNotMatch(JSON.stringify(lines(store)), /PRIVATE_SUMMARY/);
  assert.ok(claude.hooks.PreToolUse.some(group => group.hooks.some(hook => /guard\/claude-hook\.cjs/.test(hook.command))));
  assert.ok(claude.hooks.Stop.some(group => group.hooks.some(hook => /artifact-sync\.js/.test(hook.command))));
  const { CLAUDE_READ_COMMAND, PI_EXTENSION } = require('./lib/artifact-sync-settings');
  const read = { matcher: 'Read', hooks: [{ type: 'command', command: CLAUDE_READ_COMMAND, timeout: 5 }] };
  assert.equal(claude.hooks.PostToolUse.filter(group => group.matcher === 'Read').length, 1);
  assert.deepEqual(claude.hooks.PostToolUse.find(group => group.matcher === 'Read'), read);
  assert.ok(fs.existsSync(path.join(target, '.claude/skills/documentation/scripts/artifact-context.cjs')));
  const agy = readJson(path.join(target, '.agents/hooks.json'));
  assert.ok(agy['brainfab-branch-guard']);
  assert.ok(agy['brainfab-artifact-sync']);
  assert.ok(agy[install.ANTIGRAVITY_NAME]);
  for (const bin of ['git', 'gh']) fs.accessSync(path.join(target, '.brainfab/guard/bin', bin), fs.constants.X_OK);
  const extensions = readJson(path.join(target, '.pi/settings.json')).extensions;
  assert.equal(extensions.length, 4);
  assert.equal(extensions.filter(value => value === custom).length, 1);
  assert.equal(extensions.filter(value => value === PI_EXTENSION).length, 1);

  const before = ['.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json', '.pi/settings.json'].map(rel => fs.readFileSync(path.join(target, rel), 'utf8'));
  const second = pull();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Factory telemetry: registered for claude, codex, antigravity, pi; already registered\.\n/);
  assert.deepEqual(['.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json', '.pi/settings.json'].map(rel => fs.readFileSync(path.join(target, rel), 'utf8')), before);

  // An invalid harness file stops the pull before it writes a brainfab file.
  const broken = tmpDir('broken');
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'main', broken]).status, 0);
  fs.mkdirSync(path.join(broken, '.codex'));
  fs.writeFileSync(path.join(broken, '.codex/hooks.json'), 'not json');
  const refused = spawnSync(process.execPath, [path.join(ROOT, 'scripts/brainfab.js'), 'pull', '--target', broken], { encoding: 'utf8' });
  assert.equal(refused.status, 2);
  assert.equal(fs.existsSync(path.join(broken, '.brainfab')), false);
});
