'use strict';

const assert = require('assert/strict');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
// FAC-102: a dead .agent-brain/guard/bin entry on the developer's own PATH would make status --check fail here.
process.env.PATH = (process.env.PATH || '').split(path.delimiter).filter(e => !/[\\/]\.agent-brain[\\/]guard[\\/]bin[\\/]?$/.test(e)).join(path.delimiter);
const test = require('node:test');

const { buildBrainfab, assertSafeOutput, splitFrontmatter } = require('./lib/build-brainfab');
const { stripFencedCodeBlocks, frontmatterYamlErrors, parseFrontmatter } = require('./lib/skill-lint');
const { pullInstall, planInstall, validateRelPath, mergeProjectAgents, STATE_PATH } = require('./lib/pull-install');
const { CLAUDE_COMMAND, CLAUDE_READ_COMMAND, PI_EXTENSION, AGY_HOOK_NAME, AGY_COMMAND } = require('./lib/artifact-sync-settings');
const { labelErrors, nativeTools, nativePersona } = require('./lib/persona-tools');

const ROOT = path.resolve(__dirname, '..');

const temporaryDirs = [];
test.after(() => {
  for (const dir of temporaryDirs.reverse()) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(name) {
  // Resolve the temp root: on macOS os.tmpdir() can be the /tmp symlink, which buildBrainfab
  // rightly refuses as an output before the overlap check these tests exercise.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `brainfab-${name}-`));
  temporaryDirs.push(dir);
  return dir;
}

function sourceFixture() {
  const root = tmpDir('source');
  for (const entry of ['manifest.json', 'package.json', 'CHANGELOG.md', 'project', 'skills', 'agents', 'references', 'templates', 'runtime', 'docs', 'infra', '.claude', '.gemini', '.pi', '.codex', 'commands']) {
    // Local dependencies and Terraform cache/variables/plans are not source.
    fs.cpSync(path.join(ROOT, entry), path.join(root, entry), { recursive: true, filter: src => !/(^|[\\/])(node_modules|\.terraform|terraform\.tfvars|[^/\\]*\.tfplan)$/.test(src) });
  }
  return root;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function state(target) {
  return readJson(path.join(target, STATE_PATH));
}

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'brainfab.js'), ...args], {
    cwd: opts.cwd || ROOT,
    env: { ...process.env, HOME: opts.home || tmpDir('home') },
    encoding: 'utf8'
  });
}

test('fresh install uses full tool-local copies, state, idempotence, and no global writes', () => {
  const target = tmpDir('fresh');
  const home = tmpDir('home');
  const res = runCli(['pull', '--target', target], { home });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(target, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(target, 'SOUL.md')));
  assert.deepEqual(fs.readFileSync(path.join(target, 'models.json')), fs.readFileSync(path.join(ROOT, 'project/models.json')));
  assert.ok(fs.existsSync(path.join(target, '.agents/skills/coding-standards/SKILL.md')));
  assert.ok(!fs.existsSync(path.join(target, 'skills')));
  assert.ok(!fs.existsSync(path.join(target, 'agents')));
  for (const host of ['.pi', '.hermes', '.gemini']) {
    for (const dir of ['skills', 'references', 'templates']) assert.ok(!fs.existsSync(path.join(target, host, dir)), `unnecessary copy: ${host}/${dir}`);
  }
  assert.ok(fs.existsSync(path.join(target, '.claude', 'commands', 'brainfab.md')));
  assert.ok(fs.existsSync(path.join(target, '.gemini', 'commands', 'brainfab.toml')));
  assert.ok(fs.existsSync(path.join(target, '.pi', 'prompts', 'brainfab.md')));
  assert.ok(fs.existsSync(path.join(target, '.codex', 'prompts', 'brainfab.md')));
  assert.ok(!fs.existsSync(path.join(target, 'README.md')), 'consumer README must not be installed');
  assert.ok(!fs.existsSync(path.join(home, '.codex')), 'installer must not write global codex prompts');

  for (const host of ['.agents', '.claude']) {
    assert.deepEqual(fs.readFileSync(path.join(target, host, 'skills/coding-standards/SKILL.md')), fs.readFileSync(path.join(ROOT, 'skills/coding-standards/SKILL.md')));
    assert.ok(!fs.existsSync(path.join(target, host, 'references')));
    assert.ok(!fs.existsSync(path.join(target, host, 'templates')));
  }
  const sourceBackend = fs.readFileSync(path.join(ROOT, 'agents/backend-engineer.md'), 'utf8');
  assert.equal(fs.readFileSync(path.join(target, '.agents/agents/backend-engineer.md'), 'utf8'), sourceBackend);
  for (const [host, harness] of [['.claude', 'claude'], ['.gemini', 'gemini'], ['.pi', 'pi']]) {
    assert.equal(fs.readFileSync(path.join(target, host, 'agents/backend-engineer.md'), 'utf8'), nativePersona(sourceBackend, harness));
  }
  const personaFiles = fs.readdirSync(path.join(ROOT, 'agents')).filter(file => file.endsWith('.md'));
  assert.equal(personaFiles.length, 10, 'the pull fixture covers every shipped persona');
  for (const file of personaFiles) {
    const installed = fs.readFileSync(path.join(target, '.pi', 'agents', file), 'utf8');
    const toolsLine = installed.match(/^tools: (.*)$/m);
    const declared = parseFrontmatter(fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8')).tools;
    if (declared === undefined) assert.equal(toolsLine, null, `${file}: preserve the native default loadout, not a context-only restriction`);
    else {
      assert.ok(toolsLine, `${file}: installed Pi persona has a native tool allowlist`);
      assert.equal(toolsLine[1].split(',').map(tool => tool.trim()).filter(tool => tool === 'brainfab_context').length, 1, `${file}: brainfab_context appears exactly once`);
    }
  }
  assert.match(fs.readFileSync(path.join(target, '.claude/commands/brainfab.md'), 'utf8'), /\.claude\/skills\//);
  assert.match(fs.readFileSync(path.join(target, '.pi/prompts/brainfab.md'), 'utf8'), /\.pi\/agents\//);
  for (const file of ['.pi/prompts/brainfab.md', '.codex/prompts/brainfab.md', '.gemini/commands/brainfab.toml']) {
    const command = fs.readFileSync(path.join(target, file), 'utf8');
    assert.match(command, /\.agents\/skills\//);
    assert.doesNotMatch(command, /\.(pi|hermes|gemini)\/skills\//);
  }
  assert.match(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), /\.agents\/skills\//);

  const firstState = state(target);
  assert.equal(firstState.schema, 2);
  assert.ok(firstState.files.length > 50);
  assert.ok(firstState.files.every(f => /^[a-f0-9]{64}$/.test(f.sha256) && ['0644', '0755'].includes(f.mode)));
  const executableScript = firstState.files.find(f => f.path === '.agents/skills/development-setup/scripts/ios-eas-build.sh');
  assert.equal(executableScript && executableScript.mode, '0755');
  assert.notEqual(fs.statSync(path.join(target, executableScript.path)).mode & 0o111, 0);

  const second = runCli(['pull', '--target', target], { home });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already up to date/);
  assert.deepEqual(state(target), firstState);
});

test('fixed executable-bit semantics are refused before managed files or settings change', { skip: process.platform === 'win32' }, async t => {
  for (const fixed of [0, 0o111]) await t.test(fixed ? 'always executable' : 'never executable', sub => {
    const target = tmpDir('fixed-modes');
    const retired = path.join(target, 'review-models.json');
    const legacy = '{"fixture":true}\n';
    fs.writeFileSync(retired, legacy);
    const stateFile = path.join(target, STATE_PATH);
    fs.mkdirSync(path.dirname(stateFile));
    const oldState = JSON.stringify({ schema: 1, files: [{ path: 'review-models.json', sha256: crypto.createHash('sha256').update(legacy).digest('hex'), mode: '0644' }] });
    fs.writeFileSync(stateFile, oldState);
    const names = fs.readdirSync(target, { recursive: true }).sort();
    const open = fs.openSync, close = fs.closeSync, fstat = fs.fstatSync, fchmod = fs.fchmodSync;
    const probes = new Set();
    let probeCount = 0;
    sub.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (typeof file === 'string' && path.basename(file).startsWith('.brainfab-mode-probe-')) { probes.add(fd); probeCount += 1; }
      return fd;
    });
    sub.mock.method(fs, 'closeSync', fd => { probes.delete(fd); return close(fd); });
    sub.mock.method(fs, 'fchmodSync', (fd, mode) => { if (!probes.has(fd)) fchmod(fd, mode); });
    sub.mock.method(fs, 'fstatSync', (fd, ...args) => {
      const stat = fstat(fd, ...args);
      if (probes.has(fd)) stat.mode = (stat.mode & ~0o111) | fixed;
      return stat;
    });
    pullInstall({ sourceRoot: ROOT, target, dryRun: true });
    assert.equal(probeCount, 0, 'dry-run stays read-only');
    assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), error => error.code === 'PULL_CONFLICT' && /filesystem that preserves executable bits/.test(error.message));
    assert.equal(probeCount, 1);
    assert.deepEqual(fs.readdirSync(target, { recursive: true }).sort(), names, 'probe is cleaned up and no project files or directories are added');
    assert.equal(fs.readFileSync(retired, 'utf8'), legacy, 'prune did not start');
    assert.equal(fs.readFileSync(stateFile, 'utf8'), oldState);
  });
});

test('pull repairs real executable-bit drift on a capable filesystem', { skip: process.platform === 'win32' }, () => {
  const target = tmpDir('mode-drift');
  pullInstall({ sourceRoot: ROOT, target });
  const executable = '.brainfab/guard/bin/git';
  const file = path.join(target, executable);
  const bytes = fs.readFileSync(file);
  fs.chmodSync(file, 0o644);
  const stale = runCli(['status', '--check', '--target', target]);
  assert.equal(stale.status, 1);
  assert.ok(stale.stdout.includes(executable));
  const repaired = pullInstall({ sourceRoot: ROOT, target });
  assert.ok(repaired.plan.writes.includes(executable));
  assert.notEqual(fs.statSync(file).mode & 0o111, 0);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(runCli(['status', '--check', '--target', target]).status, 0);
});

test('migration replaces wrappers and removes only previously managed root copies', () => {
  const target = tmpDir('old-layout');
  const oldFiles = ['skills/coding-standards/SKILL.md', 'agents/backend-engineer.md'];
  const entries = oldFiles.map(rel => {
    const content = fs.readFileSync(path.join(ROOT, rel));
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.writeFileSync(path.join(target, rel), content);
    return { path: rel, sha256: crypto.createHash('sha256').update(content).digest('hex'), mode: '0644' };
  });
  fs.mkdirSync(path.join(target, '.brainfab'));
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: entries }));
  fs.mkdirSync(path.join(target, '.claude/skills/coding-standards'), { recursive: true });
  fs.writeFileSync(path.join(target, '.claude/skills/coding-standards/SKILL.md'), 'Read ../../../skills/coding-standards/SKILL.md');
  pullInstall({ sourceRoot: ROOT, target });
  assert.ok(!fs.existsSync(path.join(target, 'skills')));
  assert.ok(!fs.existsSync(path.join(target, 'agents')));
  assert.deepEqual(fs.readFileSync(path.join(target, '.claude/skills/coding-standards/SKILL.md')), fs.readFileSync(path.join(ROOT, 'skills/coding-standards/SKILL.md')));
  assert.equal(pullInstall({ sourceRoot: ROOT, target }).plan.writes.length, 0);
});

test('existing harness folders do not trigger extra copies; managed duplicates are retired', () => {
  const target = tmpDir('shared-discovery');
  const entries = [];
  for (const host of ['.pi', '.hermes', '.gemini']) {
    for (const file of ['skills/adrs/SKILL.md', 'references/security-checklist.md', 'templates/ADR.md']) {
      const rel = `${host}/${file}`;
      const content = fs.readFileSync(path.join(ROOT, file));
      fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
      fs.writeFileSync(path.join(target, rel), content);
      entries.push({ path: rel, sha256: crypto.createHash('sha256').update(content).digest('hex'), mode: '0644' });
    }
    fs.mkdirSync(path.join(target, host, 'skills/custom'), { recursive: true });
    fs.writeFileSync(path.join(target, host, 'skills/custom/SKILL.md'), 'unrelated third-party skill');
    fs.writeFileSync(path.join(target, host, 'settings.json'), '{"keep":"unchanged"}\n');
  }
  fs.mkdirSync(path.join(target, '.brainfab'));
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: entries }));
  const result = pullInstall({ sourceRoot: ROOT, target });
  assert.equal(result.plan.prunes.length, 9);
  for (const host of ['.pi', '.hermes', '.gemini']) {
    assert.ok(!fs.existsSync(path.join(target, host, 'skills/adrs')));
    assert.ok(!fs.existsSync(path.join(target, host, 'references')));
    assert.equal(fs.readFileSync(path.join(target, host, 'skills/custom/SKILL.md'), 'utf8'), 'unrelated third-party skill');
    // Pi's settings gain only the artifact sync extension; the others are not touched.
    const expected = host === '.pi' ? { keep: 'unchanged', extensions: [PI_EXTENSION] } : null;
    if (expected) assert.deepEqual(readJson(path.join(target, host, 'settings.json')), expected);
    else assert.equal(fs.readFileSync(path.join(target, host, 'settings.json'), 'utf8'), '{"keep":"unchanged"}\n');
  }
  assert.ok(fs.existsSync(path.join(target, '.agents/skills/adrs/SKILL.md')));
  assert.equal(pullInstall({ sourceRoot: ROOT, target }).plan.writes.length, 0);
});

test('shared documents stay at root; installed links are rebased without changing source or skill-local links', () => {
  const source = sourceFixture();
  const target = tmpDir('root-references');
  const skillFile = path.join(source, 'skills/adrs/SKILL.md');
  fs.appendFileSync(skillFile, '\nRoot: [ADR](../../templates/ADR.md). Local: [detail](references/detail.md).\n');
  fs.mkdirSync(path.join(source, 'skills/adrs/references'), { recursive: true });
  const nested = 'Root: [security](../../../references/security-checklist.md#authentication). Local: [detail](../references/detail.md).\n';
  fs.writeFileSync(path.join(source, 'skills/adrs/references/detail.md'), nested);
  const sourceSkill = fs.readFileSync(skillFile, 'utf8');
  const personaFile = path.join(source, 'agents/code-reviewer.md');
  fs.appendFileSync(personaFile, '\n[Shared checklist](../references/security-checklist.md)\n');
  const sourcePersona = fs.readFileSync(personaFile, 'utf8');
  const entries = [];
  for (const host of ['.agents', '.claude']) {
    for (const rel of ['references/security-checklist.md', 'templates/ADR.md']) {
      const data = fs.readFileSync(path.join(source, rel));
      const installed = `${host}/${rel}`;
      fs.mkdirSync(path.dirname(path.join(target, installed)), { recursive: true });
      fs.writeFileSync(path.join(target, installed), data);
      entries.push({ path: installed, sha256: crypto.createHash('sha256').update(data).digest('hex'), mode: '0644' });
    }
  }
  fs.mkdirSync(path.join(target, '.brainfab'));
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: entries }));
  const result = pullInstall({ sourceRoot: source, target });
  assert.equal(result.plan.prunes.length, 4);
  for (const host of ['.agents', '.claude']) {
    assert.ok(!fs.existsSync(path.join(target, host, 'references')));
    assert.ok(!fs.existsSync(path.join(target, host, 'templates')));
    assert.equal(fs.readFileSync(path.join(target, host, 'skills/adrs/SKILL.md'), 'utf8'), sourceSkill.replaceAll('../../templates/', '../../../templates/'));
    assert.equal(fs.readFileSync(path.join(target, host, 'skills/adrs/references/detail.md'), 'utf8'), nested.replace('../../../references/', '../../../../references/'));
    assert.deepEqual(fs.readFileSync(path.resolve(target, host, 'skills/adrs', '../../../templates/ADR.md')), fs.readFileSync(path.join(source, 'templates/ADR.md')));
  }
  for (const [host, harness] of [['.agents', null], ['.claude', 'claude'], ['.gemini', 'gemini'], ['.pi', 'pi']]) {
    const relocated = sourcePersona.replaceAll('../references/', '../../references/');
    assert.equal(fs.readFileSync(path.join(target, host, 'agents/code-reviewer.md'), 'utf8'), harness ? nativePersona(relocated, harness) : relocated);
  }
  assert.equal(fs.readFileSync(personaFile, 'utf8'), sourcePersona);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), sourceSkill);
  assert.equal(fs.readFileSync(path.join(source, 'skills/adrs/references/detail.md'), 'utf8'), nested);
  assert.equal(pullInstall({ sourceRoot: source, target }).plan.writes.length, 0);
});

test('all installed skill reference links resolve without harness-local shared directories', () => {
  const target = tmpDir('installed-links');
  pullInstall({ sourceRoot: ROOT, target });
  let checked = 0;
  for (const entry of state(target).files) {
    if (!/^\.(agents|claude)\/skills\/.+\.md$/.test(entry.path)) continue;
    const file = path.join(target, entry.path);
    const markdown = stripFencedCodeBlocks(fs.readFileSync(file, 'utf8'));
    const links = markdown.matchAll(/(?<![A-Za-z0-9._/-])((?:\.\.\/)*references\/[A-Za-z0-9._-]+\.md)/g);
    for (const [, link] of links) {
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), link)), `${entry.path}: unresolved ${link}`);
      checked++;
    }
  }
  assert.ok(checked > 20, `expected real reference coverage, checked ${checked}`);
});

test('build and fresh pull exclude authoring docs and dev-machine provisioning but retain runtime scripts', () => {
  const source = sourceFixture();
  const dir = path.join(source, 'infra/dev-machines/terraform');
  const originalTerraform = fs.readFileSync(path.join(dir, 'main.tf'));
  fs.mkdirSync(path.join(dir, '.terraform'), { recursive: true });
  for (const file of ['terraform.tfvars', 'terraform.tfstate', 'terraform.tfstate.backup', '.terraform/private']) fs.writeFileSync(path.join(dir, file), 'do not distribute');
  const build = tmpDir('runtime-build');
  buildBrainfab({ root: source, out: build });
  const target = tmpDir('runtime-target');
  pullInstall({ sourceRoot: source, target });
  for (const output of [build, target]) {
    for (const file of ['docs/skill-anatomy.md', 'docs/persona-anatomy.md']) assert.ok(!fs.existsSync(path.join(output, file)));
  }
  for (const skill of [path.join(build, 'skills/development-setup'), ...['.agents', '.claude'].map(host => path.join(target, host, 'skills/development-setup'))]) {
    assert.ok(!fs.existsSync(path.join(skill, 'terraform')));
    assert.ok(!fs.existsSync(path.join(skill, 'cloud.md')));
    for (const script of ['cloud-up.sh', 'cloud-down.sh', 'cloud-lib.sh', 'android-ec2-build.sh']) assert.ok(!fs.existsSync(path.join(skill, 'scripts', script)));
    assert.deepEqual(fs.readFileSync(path.join(skill, 'scripts', 'ios-eas-build.sh')), fs.readFileSync(path.join(source, 'skills/development-setup/scripts', 'ios-eas-build.sh')));
  }
  for (const output of [build, target]) assert.ok(!fs.existsSync(path.join(output, 'infra')));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'main.tf')), originalTerraform);
  for (const file of ['docs/skill-anatomy.md', 'docs/persona-anatomy.md']) assert.deepEqual(fs.readFileSync(path.join(source, file)), fs.readFileSync(path.join(ROOT, file)));
});

test('update prunes managed authoring docs and provisioning without deleting unmanaged state or docs', () => {
  const target = tmpDir('retired-provisioning');
  pullInstall({ sourceRoot: ROOT, target });
  const previous = state(target);
  const retired = ['docs/skill-anatomy.md', 'docs/persona-anatomy.md'];
  for (const host of ['.agents', '.claude', '.pi', '.hermes', '.gemini']) {
    for (const file of ['main.tf', 'init.sh', '.terraform.lock.hcl', 'terraform.tfvars.example']) retired.push(`${host}/skills/development-setup/terraform/${file}`);
    for (const file of ['cloud.md', 'scripts/cloud-up.sh', 'scripts/cloud-lib.sh', 'scripts/android-ec2-build.sh']) retired.push(`${host}/skills/development-setup/${file}`);
  }
  for (const rel of retired) {
    const content = Buffer.from('previously installed brainfab file');
    fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
    fs.writeFileSync(path.join(target, rel), content);
    previous.files.push({ path: rel, sha256: crypto.createHash('sha256').update(content).digest('hex'), mode: '0644' });
  }
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify(previous));
  const untouched = ['docs/DEVELOPMENT.md', '.agents/skills/development-setup/terraform/terraform.tfstate', '.agents/skills/development-setup/terraform/terraform.tfvars'];
  for (const rel of untouched) fs.writeFileSync(path.join(target, rel), 'project-owned');
  const preview = pullInstall({ sourceRoot: ROOT, target, dryRun: true });
  assert.deepEqual([...preview.plan.prunes].sort(), [...retired].sort());
  for (const rel of retired) assert.ok(fs.existsSync(path.join(target, rel)));
  pullInstall({ sourceRoot: ROOT, target });
  for (const rel of retired) assert.ok(!fs.existsSync(path.join(target, rel)));
  for (const rel of untouched) assert.equal(fs.readFileSync(path.join(target, rel), 'utf8'), 'project-owned');
  assert.ok(fs.existsSync(path.join(target, '.agents/skills/development-setup/scripts/ios-eas-build.sh')));
  const repeat = pullInstall({ sourceRoot: ROOT, target });
  assert.equal(repeat.plan.writes.length, 0);
  assert.equal(repeat.plan.prunes.length, 0);
});

test('dry-run is nonmutating', () => {
  const target = tmpDir('dryrun');
  const res = runCli(['pull', '--target', target, '--dry-run']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /would install/);
  assert.ok(!fs.existsSync(path.join(target, 'AGENTS.md')));
  assert.ok(!fs.existsSync(path.join(target, '.brainfab')));
});

// FAC-143: Langfuse tracing of agent sessions is retired. A pull removes exactly what `pull --langfuse` wrote.
test('pull removes registered Langfuse tracing and keeps everything else; dry-run and the old flags change nothing', () => {
  const home = tmpDir('home');
  const target = tmpDir('tracing-retired');
  assert.equal(runCli(['pull', '--target', target], { home }).status, 0);
  const claudeFile = path.join(target, '.claude', 'settings.json');
  const piFile = path.join(target, '.pi', 'settings.json');
  const tracing = 'node "$HOME/.cache/brainfab/bootstrap/bootstrap-claude.cjs"';
  const own = { type: 'command', command: 'echo project-own' };
  const claude = readJson(claudeFile);
  claude.hooks.Stop = [...(claude.hooks.Stop || []), { hooks: [{ type: 'command', command: tracing, timeout: 8 }, own] }];
  claude.hooks.PreToolUse = [{ matcher: '^(?:Agent|Task|Skill)$', hooks: [{ type: 'command', command: tracing, timeout: 8 }] }, ...claude.hooks.PreToolUse];
  claude.hooks.PostModelSwitch = [{ hooks: [{ type: 'command', command: tracing, timeout: 8 }] }];
  claude.hooks.Notification = [{ hooks: [{ type: 'command', command: tracing.replace('bootstrap-claude', 'bootstrap-claude-copy') }] }];
  claude.enabledPlugins = { 'langfuse-observability@langfuse-observability': false };
  fs.writeFileSync(claudeFile, JSON.stringify(claude, null, 2));
  const pi = readJson(piFile);
  pi.extensions = ['../.brainfab/observability/pi.js', ...pi.extensions, './my-extension.js'];
  pi.packages = ['../.brainfab/observability', 'npm:other'];
  fs.writeFileSync(piFile, JSON.stringify(pi, null, 2));
  fs.writeFileSync(path.join(target, '.brainfab', 'tracing.json'), JSON.stringify({ schema: 1, enabled: true, captureMode: 'metadata-only', runtime: '.brainfab/observability' }));
  const snapshot = () => [claudeFile, piFile, path.join(target, '.brainfab', 'tracing.json')].map(file => fs.readFileSync(file, 'utf8'));
  const before = snapshot();

  const status = runCli(['status', '--target', target, '--check'], { home });
  assert.equal(status.status, 1, status.stdout);
  assert.match(status.stdout, /Langfuse tracing of agent sessions is retired and is still registered here: run `brainfab pull`/);
  for (const flag of ['--langfuse', '--capture-mode', '--worktree-bootstrap']) {
    const refused = runCli(['pull', '--target', target, flag], { home });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, new RegExp(`${flag} was removed: Langfuse tracing of agent sessions is retired`));
  }
  const dry = runCli(['pull', '--target', target, '--dry-run'], { home });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would remove its registration from \.claude\/settings\.json, \.pi\/settings\.json, \.brainfab\/tracing\.json/);
  assert.deepEqual(snapshot(), before, 'neither the refused flags nor dry-run change a file');

  const pulled = runCli(['pull', '--target', target], { home });
  assert.equal(pulled.status, 0, pulled.stderr);
  assert.match(pulled.stdout, /retired: removed its registration from \.claude\/settings\.json, \.pi\/settings\.json, \.brainfab\/tracing\.json/);
  const after = readJson(claudeFile);
  assert.doesNotMatch(JSON.stringify(after), /bootstrap-claude\.cjs/);
  assert.deepEqual(after.hooks.Stop.at(-1), { hooks: [own] }, 'a project hook sharing the group stays');
  assert.equal(after.hooks.PostModelSwitch, undefined, 'an event only tracing filled goes with it');
  assert.match(JSON.stringify(after.hooks.Notification), /bootstrap-claude-copy/, 'only the exact command brainfab wrote is removed');
  assert.deepEqual(after.enabledPlugins, claude.enabledPlugins, 'the official plugin stays off');
  assert.ok(after.hooks.PreToolUse.some(group => group.hooks.some(hook => /guard/.test(hook.command))), 'the branch guard stays');
  const afterPi = readJson(piFile);
  assert.ok(!afterPi.extensions.includes('../.brainfab/observability/pi.js'));
  assert.ok(afterPi.extensions.includes('./my-extension.js'));
  assert.deepEqual(afterPi.packages, ['npm:other']);
  assert.ok(!fs.existsSync(path.join(target, '.brainfab', 'tracing.json')));
  const again = runCli(['pull', '--target', target], { home });
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /Langfuse tracing/, 'nothing left to remove');
  assert.doesNotMatch(runCli(['status', '--target', target, '--check'], { home }).stdout, /Langfuse tracing/);
});

test('a .brainfab that is a file is refused in words before anything is written (FAC-143)', () => {
  const target = tmpDir('brainfab-file');
  fs.writeFileSync(path.join(target, '.brainfab'), 'not a folder\n');
  for (const args of [['pull', '--target', target, '--dry-run'], ['pull', '--target', target]]) {
    const res = runCli(args, { home: tmpDir('home') });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /^\.brainfab is not a folder, so the retired tracing marker cannot be checked; move it aside and pull again\n$/);
  }
  assert.deepEqual(fs.readdirSync(target), ['.brainfab']);
});

test('ambiguous AGENTS.md refuses before partial writes', () => {
  const target = tmpDir('conflict');
  fs.writeFileSync(path.join(target, 'AGENTS.md'), 'local file\n');
  const res = runCli(['pull', '--target', target]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /exactly one "## This project" heading/);
  assert.equal(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8'), 'local file\n');
  assert.ok(!fs.existsSync(path.join(target, 'SOUL.md')));
  assert.ok(!fs.existsSync(path.join(target, '.brainfab')));
});

test('brainfab files are replaced on first install and subsequent pulls without backups', () => {
  const target = tmpDir('replace');
  const rel = '.agents/skills/test-driven-development/SKILL.md';
  fs.mkdirSync(path.dirname(path.join(target, rel)), { recursive: true });
  fs.writeFileSync(path.join(target, rel), 'old copied skill\n');
  fs.writeFileSync(path.join(target, '.env.example'), 'OLD_EXAMPLE=old\n');
  fs.writeFileSync(path.join(target, '.env'), 'PROJECT_PRIVATE=untouched\n');
  pullInstall({ sourceRoot: ROOT, target });
  const expected = fs.readFileSync(path.join(ROOT, 'skills/test-driven-development/SKILL.md'), 'utf8').replaceAll('../../references/', '../../../references/');
  assert.equal(fs.readFileSync(path.join(target, rel), 'utf8'), expected);
  fs.writeFileSync(path.join(target, rel), 'local edit discarded\n');
  pullInstall({ sourceRoot: ROOT, target });
  assert.equal(fs.readFileSync(path.join(target, rel), 'utf8'), expected);
  assert.deepEqual(fs.readFileSync(path.join(target, '.env.example')), fs.readFileSync(path.join(ROOT, 'project/.env.example')));
  assert.equal(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'PROJECT_PRIVATE=untouched\n');
  assert.deepEqual(fs.readdirSync(path.join(target, '.brainfab')).sort(), ['CHANGELOG.md', 'guard', 'install-state.json', 'observability', 'telemetry']);
});

test('updates and retired file pruning ignore local edits to brainfab-owned files', () => {
  const target = tmpDir('update-prune');
  pullInstall({ sourceRoot: ROOT, target });
  const tmp = tmpDir('build');
  const buildDir = path.join(tmp, 'build');
  buildBrainfab({ root: ROOT, out: buildDir });
  fs.writeFileSync(path.join(buildDir, 'AGENTS.md'), '# New shared instructions\n' + fs.readFileSync(path.join(buildDir, 'AGENTS.md'), 'utf8'));
  fs.rmSync(path.join(buildDir, '.codex', 'prompts', 'brainfab.md'));
  const plan = planInstall(ROOT, target, buildDir);
  assert.deepEqual(plan.conflicts, []);
  assert.ok(plan.writes.includes('AGENTS.md'));
  assert.ok(plan.prunes.includes('.codex/prompts/brainfab.md'));

  fs.appendFileSync(path.join(target, '.codex', 'prompts', 'brainfab.md'), '\nlocal edit\n');
  const editedRetired = planInstall(ROOT, target, buildDir);
  assert.deepEqual(editedRetired.conflicts, []);
  assert.ok(editedRetired.prunes.includes('.codex/prompts/brainfab.md'));
});

test('pullInstall applies updates and prunes unmodified retired files', () => {
  const target = tmpDir('apply-update-prune');
  pullInstall({ sourceRoot: ROOT, target });
  const source = sourceFixture();
  const manifest = readJson(path.join(source, 'manifest.json'));
  manifest.skills = manifest.skills.filter(s => s !== 'test-driven-development');
  fs.writeFileSync(path.join(source, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(source, 'project', 'SOUL.md'), '# Changed soul\n');

  const result = pullInstall({ sourceRoot: source, target });
  assert.match(result.message, /prune retired/);
  assert.equal(fs.readFileSync(path.join(target, 'SOUL.md'), 'utf8'), '# Changed soul\n');
  assert.ok(!fs.existsSync(path.join(target, '.agents/skills/test-driven-development/SKILL.md')));
  assert.ok(!fs.existsSync(path.join(target, '.claude', 'skills', 'test-driven-development', 'SKILL.md')));
  assert.ok(!state(target).files.some(f => f.path.includes('test-driven-development')));
});

test('first install adopts preexisting identical files', () => {
  const target = tmpDir('adopt');
  fs.copyFileSync(path.join(ROOT, 'project', 'SOUL.md'), path.join(target, 'SOUL.md'));
  const result = pullInstall({ sourceRoot: ROOT, target });
  assert.match(result.message, /adopt identical:\n  SOUL\.md/);
  assert.ok(state(target).files.some(f => f.path === 'SOUL.md'));
});

test('symlink path components are refused', () => {
  const target = tmpDir('symlink');
  const outside = tmpDir('outside');
  fs.mkdirSync(path.join(target, '.agents'));
  fs.symlinkSync(outside, path.join(target, '.agents/skills'), 'dir');
  const res = runCli(['pull', '--target', target]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /path component is not a directory/);
  assert.ok(!fs.existsSync(path.join(target, '.brainfab')));

  const stateTarget = tmpDir('state-symlink');
  fs.symlinkSync(outside, path.join(stateTarget, '.brainfab'), 'dir');
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target: stateTarget }), /state directory is not a directory/);
  assert.ok(!fs.existsSync(path.join(outside, 'install-state.json')));
});

test('tampered state is rejected as untrusted input', () => {
  const target = tmpDir('tamper');
  pullInstall({ sourceRoot: ROOT, target });
  const stateFile = path.join(target, STATE_PATH);
  const cleanState = state(target);
  const s = structuredClone(cleanState);
  s.files[0].sha256 = 'not-a-hash';
  fs.writeFileSync(stateFile, JSON.stringify(s));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /malformed hash/);

  s.files[0].sha256 = 'a'.repeat(64);
  s.files[0].path = '..\\escape';
  fs.writeFileSync(stateFile, JSON.stringify(s));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /backslash/);

  s.files[0].path = 'C:/escape';
  fs.writeFileSync(stateFile, JSON.stringify(s));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /absolute paths/);

  const duplicate = structuredClone(cleanState);
  duplicate.files.push({ ...duplicate.files[0] });
  fs.writeFileSync(stateFile, JSON.stringify(duplicate));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /duplicate path/);

  const reserved = structuredClone(cleanState);
  reserved.files[0].path = '.brainfab/install-state.json';
  fs.writeFileSync(stateFile, JSON.stringify(reserved));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /reserved state path/);
});

test('state cannot manage or prune VCS and outside-layout paths', () => {
  const target = tmpDir('state-layout');
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  const gitHead = path.join(target, '.git', 'HEAD');
  fs.writeFileSync(gitHead, 'ref: refs/heads/main\n');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(gitHead)).digest('hex');
  fs.mkdirSync(path.join(target, '.brainfab'), { recursive: true });
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: [{ path: '.git/HEAD', sha256: hash, mode: '0644' }] }));

  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /reserved or unsafe path|outside managed brainfab layout/);
  assert.equal(fs.readFileSync(gitHead, 'utf8'), 'ref: refs/heads/main\n');
});

test('dangling symlinks at managed paths and state paths are refused without writes', () => {
  const finalTarget = tmpDir('dangling-final');
  fs.symlinkSync(path.join(finalTarget, 'missing'), path.join(finalTarget, 'AGENTS.md'));
  const finalRes = runCli(['pull', '--target', finalTarget]);
  assert.notEqual(finalRes.status, 0);
  assert.match(finalRes.stderr, /not a regular file/);
  assert.ok(!fs.existsSync(path.join(finalTarget, 'SOUL.md')));
  assert.ok(!fs.existsSync(path.join(finalTarget, '.brainfab')));

  const parentTarget = tmpDir('dangling-parent');
  fs.mkdirSync(path.join(parentTarget, '.agents'));
  fs.symlinkSync(path.join(parentTarget, 'missing-dir'), path.join(parentTarget, '.agents/skills'));
  const parentRes = runCli(['pull', '--target', parentTarget]);
  assert.notEqual(parentRes.status, 0);
  assert.match(parentRes.stderr, /path component is not a directory/);
  assert.ok(!fs.existsSync(path.join(parentTarget, 'SOUL.md')));

  const stateDirTarget = tmpDir('dangling-state-dir');
  fs.symlinkSync(path.join(stateDirTarget, 'missing-state-dir'), path.join(stateDirTarget, '.brainfab'));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target: stateDirTarget }), /state directory is not a directory/);

  const stateFileTarget = tmpDir('dangling-state-file');
  fs.mkdirSync(path.join(stateFileTarget, '.brainfab'));
  fs.symlinkSync(path.join(stateFileTarget, 'missing-state-file'), path.join(stateFileTarget, STATE_PATH));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target: stateFileTarget }), /state file is not a regular file/);
  assert.ok(!fs.existsSync(path.join(stateFileTarget, 'AGENTS.md')));
});

test('source and target overlap is refused before mutation', () => {
  const source = sourceFixture();
  const child = path.join(source, 'tmp-overlap-target');
  fs.mkdirSync(child, { recursive: true });
  assert.throws(() => pullInstall({ sourceRoot: source, target: child }), /overlapping source and target/);
  assert.ok(!fs.existsSync(path.join(child, '.brainfab')));

  const aliasParent = tmpDir('alias-parent');
  const alias = path.join(aliasParent, 'source-link');
  fs.symlinkSync(source, alias, 'dir');
  assert.throws(() => pullInstall({ sourceRoot: source, target: path.join(alias, 'tmp-overlap-target') }), /overlapping source and target/);
});

test('source frontmatter preserves CRLF exactly and invalid frontmatter fails', () => {
  const crlf = '---\r\nname: sample\r\ndescription: Use when testing.\r\n---\r\n# Body\r\n';
  assert.equal(splitFrontmatter(crlf).frontmatter, '---\r\nname: sample\r\ndescription: Use when testing.\r\n---\r\n');
  assert.throws(() => splitFrontmatter('---\nname: missing-description\n---\n# Body\n'), /requires name and description frontmatter/);
});

test('builder output protections reject source descendants, aliases, symlinks, and nonempty external dirs before deletion', () => {
  const source = sourceFixture();
  const sentinel = path.join(source, 'skills', 'sentinel.txt');
  fs.writeFileSync(sentinel, 'keep');
  assert.throws(() => buildBrainfab({ root: source, out: path.join(source, 'skills') }), /overlapping source/);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');

  const aliasParent = tmpDir('build-alias');
  const alias = path.join(aliasParent, 'source-link');
  fs.symlinkSync(source, alias, 'dir');
  assert.throws(() => buildBrainfab({ root: source, out: path.join(alias, 'docs') }), /overlapping source/);
  assert.ok(fs.existsSync(path.join(source, 'docs', 'skill-anatomy.md')));

  const external = tmpDir('external-out');
  fs.writeFileSync(path.join(external, 'keep.txt'), 'keep');
  assert.throws(() => buildBrainfab({ root: source, out: external }), /external output must be empty/);
  assert.equal(fs.readFileSync(path.join(external, 'keep.txt'), 'utf8'), 'keep');

  const symlinkOut = path.join(tmpDir('symlink-out'), 'out');
  fs.symlinkSync(tmpDir('symlink-out-real'), symlinkOut, 'dir');
  assert.throws(() => buildBrainfab({ root: source, out: symlinkOut }), /output must be a directory/);
});

test('case-alias source output is rejected when filesystem resolves it', (t) => {
  const source = sourceFixture();
  const variant = source.replace(/brainfab-source-/, 'AGENT-BRAINFAB-SOURCE-');
  if (variant === source || !fs.existsSync(variant)) t.skip('filesystem is case-sensitive for the temp path');
  assert.equal(fs.realpathSync.native(variant), fs.realpathSync.native(source));
  assert.throws(() => buildBrainfab({ root: source, out: path.join(variant, 'skills') }), /overlapping source/);
});

test('package tarball includes dot assets and CLI works from extracted package', () => {
  const packDir = tmpDir('pack');
  const out = execFileSync('npm', ['pack', '--json', '--pack-destination', packDir], { cwd: ROOT, encoding: 'utf8' });
  const packed = JSON.parse(out)[0];
  const tarball = path.join(packDir, packed.filename);
  const list = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' });
  assert.match(list, /package\/\.claude\/commands\/brainfab\.md/);
  assert.match(list, /package\/\.gemini\/commands\/brainfab\.toml/);
  assert.match(list, /package\/\.pi\/prompts\/brainfab\.md/);
  assert.match(list, /package\/\.codex\/prompts\/brainfab\.md/);
  assert.match(list, /package\/project\/\.env\.example/);
  assert.match(list, /package\/scripts\/brainfab\.js/);
  assert.doesNotMatch(list, /package\/docs\/(?:skill|persona)-anatomy\.md/);
  assert.doesNotMatch(list, /package\/skills\/development-setup\/terraform\//);
  assert.doesNotMatch(list, /package\/infra\//);
  assert.doesNotMatch(list, /package\/skills\/development-setup\/scripts\/cloud-up\.sh/);
  assert.match(list, /package\/skills\/development-setup\/scripts\/ios-eas-build\.sh/);

  const extract = tmpDir('extract');
  execFileSync('tar', ['-xzf', tarball, '-C', extract]);
  const target = tmpDir('package-target');
  const res = spawnSync(process.execPath, [path.join(extract, 'package', 'scripts', 'brainfab.js'), 'pull', '--target', target], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(fs.existsSync(path.join(target, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(target, '.agents', 'skills', 'coding-standards', 'SKILL.md')));

  const manifest = JSON.parse(fs.readFileSync(path.join(extract, 'package', 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'brainfab');
  assert.equal(manifest.bin.brainfab, manifest.bin['brainfab']);
  const binTarget = tmpDir('npm-bin-target');
  const cache = tmpDir('npm-cache');
  const npx = args => execFileSync('npx', ['--yes', '--offline', '--cache', cache, ...args], { cwd: binTarget, encoding: 'utf8' });
  assert.match(npx(['--package', tarball, 'brainfab', 'pull']), /installed \d+ managed file\(s\)/);
  assert.match(npx(['--package', tarball, 'brainfab', 'status', '--check']), /up to date/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(binTarget, STATE_PATH), 'utf8')).brainfab.version, manifest.version);

  const localTarget = tmpDir('npm-local-target');
  const npm = args => execFileSync('npm', ['--offline', '--cache', cache, ...args], { cwd: localTarget, encoding: 'utf8' });
  fs.writeFileSync(path.join(localTarget, 'package.json'), '{"name":"test-consumer","private":true}\n');
  npm(['install', '--save-dev', '--no-audit', '--no-fund', tarball]);
  assert.ok(!fs.existsSync(path.join(localTarget, STATE_PATH)), 'npm install does not pull');
  const sourceSoul = path.join(localTarget, 'node_modules', 'brainfab', 'project', 'SOUL.md');
  const localSoul = path.join(localTarget, 'SOUL.md');
  fs.linkSync(sourceSoul, localSoul);
  const hardLink = spawnSync('npm', ['exec', '--offline', '--', 'brainfab', 'pull'], { cwd: localTarget, encoding: 'utf8' });
  assert.equal(hardLink.status, 1, hardLink.stderr);
  assert.match(hardLink.stderr, /cannot adopt a hard-linked file/);
  assert.ok(!fs.existsSync(path.join(localTarget, STATE_PATH)), 'conflict does not write state');
  fs.unlinkSync(localSoul);
  const sourceBefore = fs.readFileSync(sourceSoul);
  assert.match(npm(['exec', '--', 'brainfab', 'pull']), /installed \d+ managed file\(s\)/);
  assert.match(npm(['exec', '--', 'brainfab', 'status', '--check']), /up to date/);
  assert.deepEqual(fs.readFileSync(sourceSoul), sourceBefore);
  assert.deepEqual(fs.readFileSync(localSoul), sourceBefore);
});

test('foreign state cannot claim Git internals or arbitrary project files', () => {
  const target = tmpDir('foreign-state');
  fs.mkdirSync(path.join(target, '.git'));
  const head = 'ref: refs/heads/main\n';
  fs.writeFileSync(path.join(target, '.git/HEAD'), head);
  fs.mkdirSync(path.join(target, '.brainfab'));
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: [{ path: '.git/HEAD', sha256: crypto.createHash('sha256').update(head).digest('hex'), mode: '0644' }] }));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /reserved or unsafe path/);
  assert.equal(fs.readFileSync(path.join(target, '.git/HEAD'), 'utf8'), head);
  assert.ok(!fs.existsSync(path.join(target, 'AGENTS.md')));
  for (const name of ['README.md', 'package.json', 'src/app.js', '.hg/store', 'skills/foo/.git/config', 'references/C:secret', 'references/NUL', 'references/file.']) {
    assert.throws(() => validateRelPath(name), /invalid/);
  }
});

test('dangling symlinks at files, parents, and state are refused before writes', () => {
  for (const rel of ['AGENTS.md', '.agents/skills', '.brainfab', STATE_PATH]) {
    const target = tmpDir('dangling');
    const dest = path.join(target, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.join(target, 'missing'), dest);
    assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /not a (regular file|directory)/);
    assert.ok(fs.lstatSync(dest).isSymbolicLink());
    assert.ok(!fs.existsSync(path.join(target, 'SOUL.md')));
  }
});

test('realpath aliases cannot bypass source overlap or erase source via build output', () => {
  const source = sourceFixture();
  const aliases = tmpDir('aliases');
  const alias = path.join(aliases, 'source');
  fs.symlinkSync(source, alias, 'dir');
  fs.mkdirSync(path.join(source, 'consumer'));
  assert.throws(() => pullInstall({ sourceRoot: source, target: path.join(alias, 'consumer') }), /overlapping/);
  assert.ok(!fs.existsSync(path.join(source, 'consumer', STATE_PATH)));
  const before = fs.readFileSync(path.join(source, 'docs/skill-anatomy.md'));
  for (const out of [source, path.dirname(source), path.join(source, 'skills'), path.join(alias, 'docs')]) {
    assert.throws(() => buildBrainfab({ root: source, out }), /refusing output overlapping/);
  }
  assert.deepEqual(fs.readFileSync(path.join(source, 'docs/skill-anatomy.md')), before);
  const external = tmpDir('nonempty-output');
  fs.writeFileSync(path.join(external, 'keep'), 'local');
  assert.throws(() => assertSafeOutput(source, external), /must be empty/);
  assert.equal(fs.readFileSync(path.join(external, 'keep'), 'utf8'), 'local');
  const caseVariant = path.join(path.dirname(source), path.basename(source).toUpperCase());
  if (fs.existsSync(caseVariant) && fs.statSync(caseVariant).ino === fs.statSync(source).ino) {
    assert.throws(() => pullInstall({ sourceRoot: source, target: caseVariant }), /overlapping/);
  }
});

test('updates, identical adoption and pruning work end to end', () => {
  const source = sourceFixture();
  const target = tmpDir('end-to-end');
  fs.writeFileSync(path.join(source, 'references/retired.md'), 'old reference\n');
  fs.copyFileSync(path.join(source, 'project/SOUL.md'), path.join(target, 'SOUL.md'));
  const first = pullInstall({ sourceRoot: source, target });
  assert.ok(first.plan.adopts.includes('SOUL.md'));
  fs.appendFileSync(path.join(source, 'project/SOUL.md'), '\nupdated\n');
  fs.unlinkSync(path.join(source, 'references/retired.md'));
  const second = pullInstall({ sourceRoot: source, target });
  assert.ok(second.plan.writes.includes('SOUL.md'));
  assert.ok(second.plan.prunes.includes('references/retired.md'));
  assert.match(fs.readFileSync(path.join(target, 'SOUL.md'), 'utf8'), /updated/);
  assert.ok(!fs.existsSync(path.join(target, 'references/retired.md')));
  // A retired file replaced with a broken symlink must also block the update.
  fs.writeFileSync(path.join(source, 'references/retired.md'), 'old reference\n');
  pullInstall({ sourceRoot: source, target });
  fs.unlinkSync(path.join(source, 'references/retired.md'));
  fs.unlinkSync(path.join(target, 'references/retired.md'));
  fs.symlinkSync(path.join(target, 'missing'), path.join(target, 'references/retired.md'));
  assert.throws(() => pullInstall({ sourceRoot: source, target }), /not a regular file/);
});

test('AGENTS.md updates shared content while preserving only the project section', () => {
  const target = tmpDir('project-section');
  const projectSection = '## This project\n\nFreedo is a brownfield project.\n';
  fs.writeFileSync(path.join(target, 'AGENTS.md'), '# Old shared rules\n\n' + projectSection);
  fs.writeFileSync(path.join(target, '.env.example'), 'OLD_EXAMPLE=old\n');
  fs.mkdirSync(path.join(target, '.brainfab'));
  // Upgrade from the earlier preservation-based installer without manual edits.
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: [], localFiles: ['AGENTS.md', '.env.example'] }));
  pullInstall({ sourceRoot: ROOT, target });
  const installed = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8');
  assert.ok(installed.startsWith('# Agent Organization'));
  assert.ok(installed.endsWith(projectSection));
  assert.ok(!installed.includes('Old shared rules'));
  assert.equal(state(target).localFiles, undefined);
  assert.deepEqual(fs.readFileSync(path.join(target, '.env.example')), fs.readFileSync(path.join(ROOT, 'project/.env.example')));
  assert.equal(pullInstall({ sourceRoot: ROOT, target }).plan.writes.length, 0);
  fs.appendFileSync(path.join(target, 'AGENTS.md'), 'Project-only edit\n');
  pullInstall({ sourceRoot: ROOT, target });
  assert.ok(fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8').endsWith('Project-only edit\n'));
});

test('AGENTS migration repairs only exact installed brainfab paths in project notes', () => {
  const target = tmpDir('project-paths');
  fs.writeFileSync(path.join(target, 'AGENTS.md'), '# Old shared\n\n## This project\nBrownfield note. Run `skills/linear/scripts/create-workflow.sh`. Keep `skills/custom/tool.sh`.\n');
  pullInstall({ sourceRoot: ROOT, target });
  const installed = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8');
  assert.match(installed, /Brownfield note\. Run `\.agents\/skills\/linear\/scripts\/create-workflow\.sh`\. Keep `skills\/custom\/tool\.sh`/);
});

test('project section merging keeps source sections after it and rejects duplicates', () => {
  const source = '# Shared\n\n## This project\nDefault\n\n## More shared rules\nNew\n';
  const current = '# Old\n\n## This project\nLocal\n\n## More shared rules\nOld\n';
  assert.equal(mergeProjectAgents(source, current), '# Shared\n\n## This project\nLocal\n\n## More shared rules\nNew\n');
  assert.throws(() => mergeProjectAgents(source, current + '\n## This project\nDuplicate\n'), /exactly one/);
});

test('source frontmatter accepts CRLF and rejects missing metadata', () => {
  const frontmatter = '---\r\nname: example\r\ndescription: Example skill\r\n---\r\n';
  assert.equal(splitFrontmatter(`${frontmatter}body`).frontmatter, frontmatter);
  assert.throws(() => splitFrontmatter('# No metadata'), /requires name and description/);
});

test('native persona copies carry harness tool names; the labels stay in the source', () => {
  const scout = fs.readFileSync(path.join(ROOT, 'agents/scout.md'), 'utf8');
  const claude = nativePersona(scout, 'claude');
  assert.match(claude, /^tools: Read, Glob, Grep, Skill, Bash, mcp__linear__extract_images, .*mcp__linear__get_issue, /m);
  assert.doesNotMatch(claude, /^tools:.*\b(Edit|Write|mcp__linear__save_issue)\b/m, 'a read-only persona gets no write tools');
  assert.doesNotMatch(claude, /^skills:/m, 'Claude Code would load every listed skill at start');
  assert.match(claude, /^Skills \(load each as the work needs it with the Skill tool\): brownfield-adoption, /m);
  assert.match(claude, /^# Scout\n\nTools: shell \(read-only\), linear \(read\), grafana\. Reach grafana through the shell\.\nSkills \(load each as the work needs it with the Skill tool\): brownfield-adoption, debugging-and-error-recovery, context-engineering\.\n\n## Role/m);

  const gemini = nativePersona(scout, 'gemini');
  assert.match(gemini, /^tools: \[read_file, .*run_shell_command, .*mcp_linear_get_issue, /m);
  assert.doesNotMatch(gemini, /^skills:/m, "Gemini's agent schema is strict");
  assert.match(gemini, /^Skills \(load each as the work needs it with activate_skill\): brownfield-adoption, /m);
  assert.doesNotMatch(nativePersona(scout, 'pi'), /^skills:/m, 'pi-herdr-agents would send /skill: for each at launch');

  assert.match(nativePersona(scout, 'pi'), /^tools: read, grep, find, ls, bash, mcp, codemode, mcp__linear__extract_images, .*mcp__linear__get_issue, .*brainfab_context$/m);
  assert.doesNotMatch(nativePersona(scout, 'pi'), /mcp__linear__\*|tool_search|save_issue/);
  assert.doesNotMatch(nativePersona(scout, 'pi'), /^tools:.*\b(edit|write)\b/m, 'Pi read-only persona gains no application write permission');
  assert.deepEqual(nativeTools('linear', 'claude'), ['Read', 'Glob', 'Grep', 'Skill', 'Edit', 'Write', 'mcp__linear']);

  const researcher = fs.readFileSync(path.join(ROOT, 'agents/researcher.md'), 'utf8');
  assert.match(nativePersona(researcher, 'claude'), /^tools: Read, Glob, Grep, Skill, WebSearch, WebFetch, mcp__linear__/m);
  assert.doesNotMatch(nativePersona(researcher, 'claude'), /^tools:.*\b(Edit|Write|Bash)\b/m, 'the researcher edits nothing');
  assert.match(nativePersona(researcher, 'gemini'), /^tools: \[.*google_web_search, web_fetch/m);
  assert.doesNotMatch(nativePersona(researcher, 'gemini'), /^tools:.*\b(write_file|replace|run_shell_command)\b/m);
  assert.doesNotMatch(nativePersona(researcher, 'pi'), /^tools:.*\b(edit|write|bash)\b/m);
  assert.match(labelErrors('shell, web (read-only)').join(), /cannot be combined with "shell"/);

  const reviewer = fs.readFileSync(path.join(ROOT, 'agents/code-reviewer.md'), 'utf8');
  for (const harness of ['claude', 'gemini', 'pi']) assert.equal(nativePersona(reviewer, harness), reviewer, 'absence of an allowlist preserves native defaults, including available extension tools');

  const productManager = fs.readFileSync(path.join(ROOT, 'agents/product-manager.md'), 'utf8');
  const claudeProductManager = nativePersona(productManager, 'claude');
  assert.match(claudeProductManager, /^tools:.*\bBash\b/m, 'Claude product-manager has a shell to render and screenshot its mockups (FAC-139)');
  assert.doesNotMatch(claudeProductManager, /brainfab_context/, 'the Pi extension tool is not inserted into Claude');
  for (const file of fs.readdirSync(path.join(ROOT, 'agents')).filter(file => file.endsWith('.md'))) {
    const source = fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8');
    for (const harness of ['claude', 'gemini']) assert.doesNotMatch(nativePersona(source, harness), /brainfab_context/, `${file}: no unknown Pi tool in ${harness}`);
    const pi = nativePersona(source, 'pi');
    const line = pi.match(/^tools: (.*)$/m);
    const declared = parseFrontmatter(source).tools;
    if (declared === undefined) {
      assert.equal(line, null, `${file}: preserve unrestricted native defaults`);
      assert.equal(pi, source);
    } else {
      const tools = line[1].split(',').map(tool => tool.trim());
      assert.equal(tools.filter(tool => tool === 'brainfab_context').length, 1, `${file}: one Pi bookkeeping tool`);
    }
    // Synthetic loadout contract mirrors Pi's registered-name intersection;
    // this is not claimed as execution of the installed native SDK.
    for (const tracingRegistered of [true, false]) {
      const registered = ['read', 'bash', 'edit', 'write', ...(tracingRegistered ? ['brainfab_context'] : [])];
      const requested = line ? line[1].split(',').map(tool => tool.trim()) : registered;
      const active = requested.filter(tool => registered.includes(tool));
      assert.equal(active.includes('brainfab_context'), tracingRegistered, `${file}: bookkeeping follows registration without enabling telemetry`);
      if (!line) assert.deepEqual(active, registered, `${file}: default application tools are not removed`);
    }
  }

  assert.deepEqual(labelErrors('linear, jira'), ['unknown tool label "jira"; add it to scripts/lib/persona-tools.js']);
  assert.deepEqual(labelErrors('linear, docker'), ['tool label "docker" is reached through the shell, which the persona does not list']);
  assert.throws(() => nativeTools('jira', 'claude'), /unknown tool label/);
});

test('the installer reads persona frontmatter the way the validator does', () => {
  const persona = tools => `---\nname: p\ndescription: "P. Use when testing."\nskills: linear\n${tools}\n---\n\n# P\n\n## Role\n`;
  const expected = nativePersona(persona('tools: linear, shell'), 'claude');
  for (const quoted of ['tools: "linear, shell"', "tools: 'linear, shell'"]) assert.equal(nativePersona(persona(quoted), 'claude'), expected);
  // A closing fence with trailing space fails the build's stricter reader, which validate-agents now applies too.
  const fenceSource = sourceFixture();
  const pmFile = path.join(fenceSource, 'agents/product-manager.md');
  fs.writeFileSync(pmFile, fs.readFileSync(pmFile, 'utf8').replace(/\n---\n/, '\n--- \n'));
  assert.throws(() => pullInstall({ sourceRoot: fenceSource, target: tmpDir('fence-target') }), /requires name and description/);
  assert.throws(() => splitFrontmatter(persona('tools: linear, shell').replace('\n---\n\n#', '\n--- \n\n#')), /requires name and description/);
  assert.throws(() => nativePersona(persona('tools:\n  - linear'), 'claude'), /continues a value/);
  assert.deepEqual(labelErrors(''), ['`tools` must be an inline comma-separated list']);

  const crlf = nativePersona(persona('tools: linear, shell').replace(/\n/g, '\r\n'), 'pi');
  assert.ok(!crlf.includes('\r'), 'harness copies are LF: pi-herdr-agents requires /^---\\n/');
  assert.equal(crlf, nativePersona(persona('tools: linear, shell'), 'pi'));
  // pi-herdr-agents' parseAgentDefinition matches /^---\n([\s\S]*?)\n---/ on the raw bytes.
  const reviewerCrlf = fs.readFileSync(path.join(ROOT, 'agents/code-reviewer.md'), 'utf8').replace(/\n/g, '\r\n');
  for (const copy of [crlf, nativePersona(reviewerCrlf, 'pi')]) assert.match(copy, /^---\n[\s\S]*?\n---/);
  assert.throws(() => nativePersona(persona('tools: linear,\n  shell'), 'gemini'), /continues a value/);
  assert.deepEqual(labelErrors('linear, constructor'), ['unknown tool label "constructor"; add it to scripts/lib/persona-tools.js']);
  const fenced = nativePersona('---\nname: p\ndescription: d\ntools: linear\n---\n```bash\n# run this\n```\n\n# P\n\nBody\n', 'pi');
  assert.match(fenced, /```bash\n# run this\n```\n\n# P\n\nTools: linear\.\n/, 'the note goes under the first H1 outside a code block');
  const headless = nativePersona('---\nname: p\ndescription: d\ntools: linear\n---\nBody.\n', 'pi');
  assert.match(headless, /^---\n[\s\S]*\n---\n\nTools: linear\.\nBody\.\n$/);

  for (const file of fs.readdirSync(path.join(ROOT, 'agents'))) {
    const gemini = nativePersona(fs.readFileSync(path.join(ROOT, 'agents', file), 'utf8'), 'gemini');
    assert.deepEqual(frontmatterYamlErrors(gemini), [], file);
  }
});

test('pull registers only the W12 sync and read hooks in project settings, idempotently', () => {
  const target = tmpDir('artifact-sync-settings');
  fs.mkdirSync(path.join(target, '.claude'));
  const theirs = { type: 'command', command: 'echo theirs' };
  const customRead = { matcher: 'Read', hooks: [{ type: 'command', command: CLAUDE_READ_COMMAND, timeout: 42 }] };
  const ourRead = { matcher: 'Read', hooks: [{ type: 'command', command: CLAUDE_READ_COMMAND, timeout: 5 }] };
  fs.writeFileSync(path.join(target, '.claude/settings.json'), JSON.stringify({
    permissions: { allow: ['Bash(ls)'] },
    hooks: { Stop: [{ hooks: [theirs] }], PreToolUse: [{ matcher: 'Bash', hooks: [theirs] }], PostToolUse: [ourRead, customRead, ourRead] },
  }));
  pullInstall({ sourceRoot: ROOT, target });
  const once = readJson(path.join(target, '.claude/settings.json'));
  assert.deepEqual(once.permissions, { allow: ['Bash(ls)'] });
  assert.deepEqual(once.hooks.PreToolUse, [{ matcher: 'Bash', hooks: [theirs] }]);
  for (const event of ['Stop', 'SubagentStop']) {
    const commands = once.hooks[event].flatMap(e => e.hooks.map(h => h.command));
    assert.equal(commands.filter(c => c === CLAUDE_COMMAND).length, 1, event);
  }
  assert.deepEqual(once.hooks.Stop[0], { hooks: [theirs] });
  assert.deepEqual(once.hooks.PostToolUse, [customRead, ourRead]);
  assert.ok(fs.existsSync(path.join(target, '.claude/skills/documentation/scripts/artifact-context.cjs')), 'the Read hook script is installed where the command points');
  assert.ok(fs.existsSync(path.join(target, '.agents/skills/documentation/scripts/artifact-context.cjs')), 'the Pi extension can load its installed sibling');
  assert.ok(fs.existsSync(path.join(target, '.claude/skills/documentation/scripts/artifact-sync.js')), 'the hook script is installed where the command points');
  assert.ok(fs.existsSync(path.join(target, '.pi', PI_EXTENSION)), 'the Pi extension path resolves from .pi/');
  const agyOnce = readJson(path.join(target, '.agents/hooks.json'));
  assert.deepEqual(agyOnce[AGY_HOOK_NAME].Stop, [{ type: 'command', command: AGY_COMMAND, timeout: 10 }]);
  assert.ok(fs.existsSync(path.join(target, '.agents/skills/documentation/scripts/artifact-sync.js')), 'the Antigravity Stop hook script is installed where the command points');
  const again = pullInstall({ sourceRoot: ROOT, target });
  assert.deepEqual(readJson(path.join(target, '.claude/settings.json')), once);
  assert.deepEqual(readJson(path.join(target, '.agents/hooks.json')), agyOnce);
  assert.deepEqual(again.plan.settings, []);
  fs.writeFileSync(path.join(target, '.claude/settings.json'), '{not json');
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /artifact sync hook: .*not valid JSON/);
  fs.writeFileSync(path.join(target, '.claude/settings.json'), JSON.stringify({ hooks: { PostToolUse: {} } }));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /hooks\.PostToolUse must be an array/);
});

for (const layout of ['source', 'installed']) {
  test(`W12 read adapters annotate only mapped stale or unknown reads (${layout})`, async () => {
    const target = fs.realpathSync(tmpDir(`read hook ${layout}`));
    if (layout === 'installed') pullInstall({ sourceRoot: ROOT, target });
    const readSettings = (file) => readJson(path.join(layout === 'source' ? ROOT : target, file));
    const hook = readSettings('.claude/settings.json').hooks.PostToolUse.find(group => group.matcher === 'Read').hooks[0];
    const piPath = readSettings('.pi/settings.json').extensions.find(file => file.endsWith('/artifact-sync-pi.js'));
    const skillPaths = layout === 'source' ? ['skills'] : ['.claude/skills', '.agents/skills'];
    for (const skills of skillPaths) {
      const dir = path.join(target, skills, 'documentation/scripts');
      if (layout === 'source') {
        fs.mkdirSync(dir, { recursive: true });
        for (const file of ['artifact-sync-pi.js', 'artifact-context.cjs']) {
          fs.copyFileSync(path.join(ROOT, skills, 'documentation/scripts', file), path.join(dir, file));
        }
      }
      // Stub only the CLI boundary. The registered Pi handler and configured Claude command run unchanged.
      fs.writeFileSync(path.join(dir, 'artifact-sync.js'), `
        const fs = require('node:fs');
        const args = process.argv.slice(2);
        fs.appendFileSync('calls.jsonl', JSON.stringify({ args, cwd: process.cwd(), offline: process.env.GIT_ALLOW_PROTOCOL }) + '\\n');
        if (args[2] === 'docs/bad.md') { console.log('not JSON'); process.exit(0); }
        const output = args[2] === 'docs/rendered.html';
        console.log(JSON.stringify({
          artifact: args[2] === 'docs/conflict.md' ? null : 'docs/overview.md',
          status: output || args[2] === 'docs/conflict.md' ? 'unknown' : args[2] === 'docs/current.md' ? 'current' : 'stale',
          inspectedSourceCommit: output ? null : 'a'.repeat(40),
          sources: ['src/**'], changedSources: ['src/fix.js'], changedArtifacts: ['docs/overview.md'],
          reason: output ? 'no landed inspection' : null,
        }));
      `);
    }
    execFileSync('git', ['init', '--quiet', target]);
    const cwd = path.join(target, 'docs');
    fs.mkdirSync(cwd, { recursive: true });
    const mapped = ['overview.md', 'current.md', 'conflict.md', 'bad.md', 'escape.md'];
    for (const file of [...mapped, 'rendered.html', 'unmapped.md'].filter(f => f !== 'escape.md')) {
      fs.writeFileSync(path.join(cwd, file), 'read content stays with the tool');
    }
    const outside = path.join(tmpDir('outside-artifact'), 'overview.md');
    fs.writeFileSync(outside, 'outside the checkout');
    fs.symlinkSync(outside, path.join(cwd, 'escape.md'));
    fs.writeFileSync(path.join(target, 'models.json'), JSON.stringify({ artifacts: mapped.map(file => ({
      path: `docs/${file}`, sources: ['src/**'], ...(file === 'overview.md' ? { outputs: ['docs/rendered.html'] } : {}),
    })) }));
    const handlers = {};
    require(path.join(target, '.pi', piPath))({ on: (name, handler) => { handlers[name] = handler; } });
    assert.equal(typeof handlers.agent_end, 'function', 'the existing finish hook is still registered');
    assert.equal(handlers.tool_call, undefined, 'no gate on the read');
    const content = Object.freeze([Object.freeze({ type: 'text', text: 'original tool result' })]);
    const structuredContent = { untouched: true };
    const pi = (file, extra, ctx = { cwd }) => handlers.tool_result({ toolName: 'read', input: { path: file, limit: 1 }, content, structuredContent, ...extra }, ctx);
    const claude = (file, extra) => {
      const result = spawnSync('sh', ['-c', hook.command], {
        cwd: ROOT, env: { ...process.env, CLAUDE_PROJECT_DIR: target }, encoding: 'utf8', timeout: 5000,
        input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: file, limit: 1 }, tool_response: 'not copied into the annotation', cwd, ...extra }),
      });
      assert.equal(result.status, 0, result.stderr || result.error);
      if (!result.stdout) return undefined;
      const note = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
      assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } });
      return note;
    };
    const callsFile = path.join(target, 'calls.jsonl');
    fs.symlinkSync(path.join(cwd, 'current.md'), path.join(cwd, 'unmapped-alias.md'));
    for (const file of ['unmapped.md', 'unmapped-alias.md', outside]) {
      assert.equal(await pi(file), undefined, file);
      assert.equal(claude(file), undefined, file);
    }
    assert.equal(await pi('overview.md', { toolName: 'bash' }), undefined);
    assert.equal(await pi('overview.md', { isError: true }), undefined);
    assert.equal(await pi('overview.md', {}, { cwd, signal: AbortSignal.abort() }), undefined);
    assert.equal(claude('overview.md', { tool_name: 'Bash' }), undefined);
    assert.equal(claude('overview.md', { hook_event_name: 'PostToolUseFailure' }), undefined);
    assert.ok(!fs.existsSync(callsFile), 'irrelevant reads did not run the freshness CLI');

    const patch = await pi('@overview.md');
    const note = claude(path.join(cwd, 'overview.md'));
    assert.match(note, /stale for "docs\/overview\.md"/);
    assert.match(note, /Inspected source commit: "a{40}"/);
    assert.match(note, /Mapped sources: "src\/\*\*"/);
    assert.match(note, /Changed sources: "src\/fix\.js"/);
    assert.match(note, /Changed artifacts: "docs\/overview\.md"/);
    assert.deepEqual(patch, { content: [...content, { type: 'text', text: note }], structuredContent });
    const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(calls, Array(2).fill({ args: ['context', '--path', 'docs/overview.md', '--cwd', target], cwd: target, offline: '' }));
    const asURL = file => require('node:url').pathToFileURL(file).href;
    assert.deepEqual(await pi(asURL(path.join(cwd, 'overview.md'))), patch);
    assert.equal(await pi(asURL(outside)), undefined);
    const escapeNote = claude('escape.md');
    assert.match(escapeNote, /unknown for "docs\/escape\.md"/);
    assert.equal((await pi(asURL(path.join(cwd, 'escape.md')))).content[1].text, escapeNote);
    const unknown = claude('rendered.html');
    assert.match(unknown, /unknown for "docs\/overview\.md"/);
    assert.match(unknown, /Reason: "no landed inspection"/);
    assert.doesNotMatch(unknown, /Inspected source commit/);
    assert.equal((await pi(path.join(cwd, 'rendered.html'))).content[1].text, unknown);
    assert.equal(await pi('current.md'), undefined);
    assert.equal(claude('current.md'), undefined);
    const beforeLinkRead = fs.readFileSync(callsFile, 'utf8');
    fs.unlinkSync(path.join(cwd, 'current.md'));
    fs.symlinkSync(path.join(cwd, 'overview.md'), path.join(cwd, 'current.md'));
    const replacementNote = claude('current.md');
    assert.match(replacementNote, /unknown for "docs\/current\.md"/);
    assert.deepEqual(await pi('current.md'), { content: [...content, { type: 'text', text: replacementNote }], structuredContent });
    assert.equal(fs.readFileSync(callsFile, 'utf8'), beforeLinkRead, 'no inspection is run on the referent');
    for (const file of ['conflict.md', 'bad.md']) {
      assert.match((await pi(file)).content[1].text, /inspection unavailable or ambiguous/);
      assert.match(claude(file), /inspection unavailable or ambiguous/);
    }
  });
}

test("models.json keeps the project's artifacts and takes brainfab's models", () => {
  const target = tmpDir('models-artifacts');
  pullInstall({ sourceRoot: ROOT, target });
  const mine = [{ path: 'docs/HLD.md', sources: ['src/**'] }];
  const edited = { ...readJson(path.join(target, 'models.json')), artifacts: mine, 'code-reviewer': { label: 'old', harness: 'pi', model: 'x/y', effort: 'low' } };
  fs.writeFileSync(path.join(target, 'models.json'), JSON.stringify(edited));
  pullInstall({ sourceRoot: ROOT, target });
  const after = readJson(path.join(target, 'models.json'));
  assert.deepEqual(after.artifacts, mine);
  assert.deepEqual(after['code-reviewer'], readJson(path.join(ROOT, 'project/models.json'))['code-reviewer']);
  assert.equal(pullInstall({ sourceRoot: ROOT, target }).plan.writes.length, 0);
});

test('an install from before the rename upgrades: review-models.json is pruned and models.json installed', () => {
  const target = tmpDir('legacy-models');
  const legacy = Buffer.from('{"code-reviewer":{}}\n');
  fs.writeFileSync(path.join(target, 'review-models.json'), legacy);
  fs.mkdirSync(path.join(target, '.brainfab'));
  fs.writeFileSync(path.join(target, STATE_PATH), JSON.stringify({ schema: 1, files: [{ path: 'review-models.json', sha256: crypto.createHash('sha256').update(legacy).digest('hex'), mode: '0644' }] }));
  const first = pullInstall({ sourceRoot: ROOT, target });
  assert.deepEqual(first.plan.prunes, ['review-models.json']);
  assert.ok(!fs.existsSync(path.join(target, 'review-models.json')));
  assert.ok(fs.existsSync(path.join(target, 'models.json')));
  assert.ok(!state(target).files.some(f => f.path === 'review-models.json'));
  assert.equal(pullInstall({ sourceRoot: ROOT, target }).plan.writes.length, 0);
});

test("settings: a project's own wrapper is kept, malformed entries are refused, and the file mode is kept", () => {
  const target = tmpDir('settings-ownership');
  fs.mkdirSync(path.join(target, '.claude'));
  const wrapper = { type: 'command', command: 'mywrap node .claude/skills/documentation/scripts/artifact-sync.js hook --verbose' };
  const file = path.join(target, '.claude/settings.json');
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ matcher: 'x', hooks: [wrapper] }] } }), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  pullInstall({ sourceRoot: ROOT, target });
  const after = readJson(file);
  assert.deepEqual(after.hooks.Stop[0], { matcher: 'x', hooks: [wrapper] });
  assert.equal(after.hooks.Stop[1].hooks[0].command, CLAUDE_COMMAND);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, JSON.stringify({ hooks: { SubagentStop: [{ command: 'not wrapped' }] } }));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /hooks\.SubagentStop must be an array of \{ hooks/);
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: null } }));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /hooks\.Stop must be an array/);
  // The exact command inside the project's own matched group is the project's: kept as it is, ours added beside it.
  const theirs = { matcher: 'Explore', hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 42 }] };
  fs.writeFileSync(file, JSON.stringify({ hooks: { SubagentStop: [theirs] } }));
  pullInstall({ sourceRoot: ROOT, target });
  assert.deepEqual(readJson(file).hooks.SubagentStop, [theirs, { hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 10 }] }]);
  const again = pullInstall({ sourceRoot: ROOT, target });
  assert.deepEqual(again.plan.settings, []);
  // An unmatched group with the same command but the project's own options is the project's too.
  const custom = { hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 60, statusMessage: 'docs' }] };
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [custom] } }));
  pullInstall({ sourceRoot: ROOT, target });
  assert.deepEqual(readJson(file).hooks.Stop, [custom, { hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 10 }] }]);
  pullInstall({ sourceRoot: ROOT, target });
  assert.deepEqual(readJson(file).hooks.Stop, [custom, { hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 10 }] }], 'survives a second pull');
  // Antigravity .agents/hooks.json: reordered keys and duplicates normalize once in place; unrelated/custom handlers stay.
  const agyFile = path.join(target, '.agents/hooks.json');
  const userStop = { type: 'command', command: 'echo user-stop', timeout: 5 };
  const customAgy = { type: 'command', command: AGY_COMMAND, timeout: 60 };
  const reordered = { command: AGY_COMMAND, timeout: 10, type: 'command' };
  fs.writeFileSync(agyFile, JSON.stringify({
    'user-hook': { Stop: [userStop] },
    [AGY_HOOK_NAME]: { Stop: [userStop, reordered, customAgy, reordered] },
  }));
  pullInstall({ sourceRoot: ROOT, target });
  const agyAfter = readJson(agyFile);
  assert.deepEqual(agyAfter['user-hook'], { Stop: [userStop] });
  assert.deepEqual(agyAfter[AGY_HOOK_NAME].Stop, [userStop, { type: 'command', command: AGY_COMMAND, timeout: 10 }, customAgy]);
  assert.deepEqual(pullInstall({ sourceRoot: ROOT, target }).plan.settings, [], 'normalized .agents/hooks.json is idempotent');
});

test("an unmanaged models.json, or an edited review-models.json, stops the pull before anything is written", () => {
  const target = tmpDir('models-collision');
  fs.writeFileSync(path.join(target, 'models.json'), '{"gpt-4":{"max_tokens":8192}}');
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target }), /models\.json: an existing file brainfab did not install/);
  assert.equal(fs.readFileSync(path.join(target, 'models.json'), 'utf8'), '{"gpt-4":{"max_tokens":8192}}');
  assert.ok(!fs.existsSync(path.join(target, STATE_PATH)));
  const legacyTarget = tmpDir('legacy-edited');
  const legacy = Buffer.from('{"code-reviewer":{}}\n');
  fs.writeFileSync(path.join(legacyTarget, 'review-models.json'), '{"code-reviewer":{"model":"mine"}}\n');
  fs.mkdirSync(path.join(legacyTarget, '.brainfab'));
  fs.writeFileSync(path.join(legacyTarget, STATE_PATH), JSON.stringify({ schema: 1, files: [{ path: 'review-models.json', sha256: crypto.createHash('sha256').update(legacy).digest('hex'), mode: '0644' }] }));
  assert.throws(() => pullInstall({ sourceRoot: ROOT, target: legacyTarget }), /review-models\.json: edited since it was installed/);
  assert.ok(fs.existsSync(path.join(legacyTarget, 'review-models.json')));
});
