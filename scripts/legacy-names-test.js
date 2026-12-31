'use strict';

// Tests for the FAC-102 migration from the pre-7.0.0 agent-brain names to brainfab.

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const {
  upgradeState, upgradeTracing, migrateProjectState, userPath, envValue, legacyEnvWarnings, LEGACY_COMMAND_FILES,
  legacyGuardOnPath, guardPathNotice,
} = require('./lib/legacy-names');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'brainfab-legacy-'));
}

function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content));
}

const read = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

const SCHEMA_1 = {
  schema: 1,
  brain: { version: '2.4.0' },
  files: [
    { path: '.agent-brain/CHANGELOG.md', sha256: 'a'.repeat(64), mode: '644' },
    { path: '.agent-brain/guard/pi.cjs', sha256: 'b'.repeat(64), mode: '644' },
    { path: 'AGENTS.md', sha256: 'c'.repeat(64), mode: '644', owned: 'd'.repeat(64) },
    { path: '.agent-brainy/kept.md', sha256: 'e'.repeat(64), mode: '644' },
  ],
};

test('upgradeState moves schema 1 paths and version under the new names', () => {
  const next = upgradeState(SCHEMA_1);
  assert.equal(next.schema, 2);
  assert.deepEqual(next.brainfab, { version: '2.4.0' });
  assert.equal(next.brain, undefined);
  assert.deepEqual(next.files.map(f => f.path), ['.brainfab/CHANGELOG.md', '.brainfab/guard/pi.cjs', 'AGENTS.md', '.agent-brainy/kept.md']);
  assert.equal(next.files[2].owned, 'd'.repeat(64));
  assert.equal(upgradeState(next), next, 'schema 2 is returned unchanged');
  assert.throws(() => upgradeState({ schema: 3, files: [] }), /unsupported schema 3/);
});

test('upgradeTracing rewrites only the runtime path', () => {
  assert.deepEqual(upgradeTracing({ runtime: '.agent-brain/observability', captureMode: 'metadata-only' }),
    { runtime: '.brainfab/observability', captureMode: 'metadata-only' });
  assert.deepEqual(upgradeTracing({ runtime: 'runtime/langfuse' }), { runtime: 'runtime/langfuse' });
  assert.deepEqual(upgradeTracing({ enabled: false }), { enabled: false });
});

test('migrateProjectState does nothing without the old folder', () => {
  assert.equal(migrateProjectState(tmp()).action, 'none');
});

test('migrateProjectState renames the folder and rewrites what it records', () => {
  const root = tmp();
  write(root, '.agent-brain/install-state.json', SCHEMA_1);
  write(root, '.agent-brain/tracing.json', { runtime: '.agent-brain/observability' });
  write(root, '.agent-brain/guard/pi.cjs', '// guard');
  const result = migrateProjectState(root);
  assert.equal(result.action, 'moved');
  assert.deepEqual(result.kept, []);
  assert.equal(fs.existsSync(path.join(root, '.agent-brain')), false);
  assert.equal(read(root, '.brainfab/install-state.json').files[1].path, '.brainfab/guard/pi.cjs');
  assert.equal(read(root, '.brainfab/tracing.json').runtime, '.brainfab/observability');
  assert.equal(fs.readFileSync(path.join(root, '.brainfab/guard/pi.cjs'), 'utf8'), '// guard');
  assert.equal(migrateProjectState(root).action, 'none', 'a second run finds nothing to do');
});

test('migrateProjectState refuses state that does not parse, with the folder where it was', () => {
  const root = tmp();
  write(root, '.agent-brain/install-state.json', '{ not json');
  write(root, '.agent-brain/guard/pi.cjs', '// guard');
  assert.throws(() => migrateProjectState(root), SyntaxError);
  assert.equal(fs.readFileSync(path.join(root, '.agent-brain/install-state.json'), 'utf8'), '{ not json');
  assert.equal(fs.existsSync(path.join(root, '.brainfab')), false);
});

test('migrateProjectState leaves the orchestrator record behind and says how to move it', () => {
  const root = tmp();
  write(root, '.agent-brain/install-state.json', SCHEMA_1);
  for (const name of ['orchestrator.db', 'orchestrator.db-wal', 'orchestrator.db-shm', 'orchestrator.db.claude-settings.json',
    'orchestrator.db.watch.json', 'orchestrator.db.hook.log', 'orchestrator.db.probe-0f1e', 'orchestrator.db.probe-0f1e-journal']) {
    write(root, `.agent-brain/${name}`, name);
  }
  const result = migrateProjectState(root);
  assert.equal(result.action, 'moved');
  assert.deepEqual(result.kept, ['orchestrator.db', 'orchestrator.db-shm', 'orchestrator.db-wal', 'orchestrator.db.claude-settings.json',
    'orchestrator.db.hook.log', 'orchestrator.db.probe-0f1e', 'orchestrator.db.probe-0f1e-journal', 'orchestrator.db.watch.json'].sort());
  assert.match(result.message, /migrate-db/);
  assert.deepEqual(fs.readdirSync(path.join(root, '.agent-brain')).sort(), result.kept);
  assert.equal(read(root, '.brainfab/install-state.json').schema, 2);
  const again = migrateProjectState(root);
  assert.equal(again.action, 'db-pending');
  assert.deepEqual(again.kept, result.kept);
});

test('migrateProjectState refuses when both folders hold state, and changes nothing', () => {
  const root = tmp();
  write(root, '.agent-brain/install-state.json', SCHEMA_1);
  write(root, '.brainfab/install-state.json', { schema: 2, files: [] });
  const result = migrateProjectState(root);
  assert.equal(result.action, 'conflict');
  assert.match(result.message, /install-state\.json/);
  assert.equal(read(root, '.agent-brain/install-state.json').schema, 1);
  assert.equal(read(root, '.brainfab/install-state.json').schema, 2);
});

test('migrateProjectState with dryRun reports the move and writes nothing', () => {
  const root = tmp();
  write(root, '.agent-brain/install-state.json', SCHEMA_1);
  const result = migrateProjectState(root, { dryRun: true });
  assert.equal(result.action, 'moved');
  assert.deepEqual(result.moved, ['.agent-brain/install-state.json -> .brainfab/install-state.json']);
  assert.equal(fs.existsSync(path.join(root, '.brainfab')), false);
  assert.equal(read(root, '.agent-brain/install-state.json').schema, 1);
});

test('migrateProjectState refuses an old folder that is a symlink', () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, '.agent-brain'));
  assert.throws(() => migrateProjectState(root), /not a directory/);
});

test('userPath prefers the new location, then an existing old one', () => {
  const home = tmp();
  const current = path.join(home, '.brainfab', 'port-claims.json');
  const legacy = path.join(home, '.agent-brain', 'port-claims.json');
  assert.equal(userPath(current, legacy), current, 'neither exists: the new one');
  write(home, '.agent-brain/port-claims.json', '{}');
  assert.equal(userPath(current, legacy), legacy, 'only the old one exists: keep sharing it with earlier versions');
  write(home, '.brainfab/port-claims.json', '{}');
  assert.equal(userPath(current, legacy), current, 'both exist: the new one');
});

test('legacyEnvWarnings names each old variable that is set', () => {
  assert.deepEqual(legacyEnvWarnings({ BRAIN_PR_MAX_FILES: '9', AGENT_BRAIN_TELEMETRY: 'off', BRAINFAB_PR_MAX_LINES: '1' }), [
    'BRAIN_PR_MAX_FILES is now BRAINFAB_PR_MAX_FILES; the old name stops working in a major release after 7.x',
    'AGENT_BRAIN_TELEMETRY is now BRAINFAB_TELEMETRY; the old name stops working in a major release after 7.x',
  ]);
});

test('the retired tracing variables are not named: nothing reads them (FAC-145)', () => {
  assert.deepEqual(legacyEnvWarnings({ BRAIN_TRACING_ENABLED: 'false', BRAIN_TRACE_STATE_DIR: '/x' }), []);
});

test('envValue prefers the new name and warns once for the old one', () => {
  const warnings = [];
  const warn = message => warnings.push(message);
  assert.equal(envValue('PR_MAX_LINES', { BRAINFAB_PR_MAX_LINES: '400', BRAIN_PR_MAX_LINES: '9' }, warn), '400');
  assert.equal(envValue('PR_MAX_FILES', { BRAIN_PR_MAX_FILES: '12' }, warn), '12');
  assert.equal(envValue('PR_MAX_FILES', { BRAIN_PR_MAX_FILES: '12' }, warn), '12');
  assert.equal(envValue('WIP_ROOTS', {}, warn), undefined);
  assert.deepEqual(warnings, ['BRAIN_PR_MAX_FILES is now BRAINFAB_PR_MAX_FILES; the old name stops working in a major release after 7.x']);
});

test('every legacy command file is a /brain or /brain-status command in a harness folder', () => {
  for (const rel of LEGACY_COMMAND_FILES) assert.match(rel, /^(\.claude\/commands|\.pi\/prompts|\.codex\/prompts|\.gemini\/commands|commands)\/brain(-status)?\.(md|toml)$/);
  assert.equal(new Set(LEGACY_COMMAND_FILES).size, 10);
});

test('an old guard folder on PATH is noticed once it is gone, wherever it points', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-guard-')));
  try {
    const gone = path.join(dir, 'moved', '.agent-brain', 'guard', 'bin');
    const kept = path.join(dir, 'kept', '.agent-brain', 'guard', 'bin');
    fs.mkdirSync(kept, { recursive: true });
    const at = (...entries) => legacyGuardOnPath({ PATH: entries.join(path.delimiter) }).length > 0;
    assert.equal(at('/usr/bin', gone, '/bin'), true, 'any checkout, not only this one');
    assert.equal(at(`${gone}/`), true);
    assert.equal(at(kept), false, 'a folder not yet moved still guards');
    assert.equal(at(path.join(dir, 'moved', '.brainfab', 'guard', 'bin')), false);
    assert.deepEqual(legacyGuardOnPath({}), []);
    assert.deepEqual(legacyGuardOnPath({ PATH: ['/usr/bin', gone, kept].join(path.delimiter) }), [gone]);
    assert.match(guardPathNotice([gone]), new RegExp(`PATH lists ${gone.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, which no longer exists.*\\.brainfab/guard/bin`));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
