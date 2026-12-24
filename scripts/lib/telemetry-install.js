'use strict';

// Registers factory telemetry (runtime/telemetry, installed at .brainfab/telemetry) in a project's native harness
// settings, for every harness in runtime/telemetry/harnesses.json: command hooks for Claude Code, Codex and
// Antigravity, an extension entry for Pi. `brainfab pull` registers all of them; `brainfab onboard` registers
// one, probes it if enabled, and can add a harness that uses one of the known hook formats.
//
// Only the entries this installer writes are added or replaced. Every other key, hook and extension is kept, and a
// file whose content would not change is not written. An invalid settings file is refused before anything is written.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readSettings, readProjectedSettings, planSettingsWrite, applySettingsWrite, assertInitialSettings, atomicJSON, projectSettingsScope,
  checkSettingsDirectorySpelling, mergeOwnedEntries, mergeOwnedHookGroups } = require('./native-settings');
const { validateManagedRelPath, TELEMETRY_PATH, TELEMETRY_REGISTRY_PATH, telemetryRegistryRecovery } = require('./install-paths');
const { LEGACY, upgradeTelemetryCommand } = require('./legacy-names');
const { checkout, hasToolOutcomeSignal, normalize, physicalDirectory, sessionLocation, usesPinnedLauncher } = require('../../runtime/telemetry/core.cjs');
const { validPiEventMap } = require('../../runtime/telemetry/pi.cjs');
const { hasContinuationStop, promptSignal } = require('../../runtime/telemetry/read.cjs');

const SOURCE_PATH = 'runtime/telemetry';
const ANTIGRAVITY_NAME = 'brainfab-telemetry';
const HARNESS_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const HOOK_TIMEOUT = 5;
const MAX_REGISTRY_BYTES = 128 * 1024;
const PI_SETTINGS_PATH = '.pi/settings.json';
const PINNED_RUNTIME_FILES = ['collect.cjs', 'core.cjs'];
// Antigravity runs tool events under a matcher and the rest as a flat list.
const ANTIGRAVITY_TOOL_EVENTS = ['PreToolUse', 'PostToolUse'];
// FAC-102: and the extension a pre-@@RENAME@@ pull registered.
const OWNED_EXTENSIONS = new Set([`../${SOURCE_PATH}/pi.cjs`, `../${TELEMETRY_PATH}/pi.cjs`, LEGACY.piTelemetryExtension]);
const LAYOUTS = new Set(['claude-project', 'config-dir', 'installation']);
const SOURCE_GIT_ROOT = '"$(git rev-parse --show-toplevel 2>/dev/null)"';
// Include the case-folded names of managed root files whose canonical install paths use uppercase.
const RESERVED_CONFIG_PATHS = new Set(['agents.md', 'soul.md', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json',
  'manifest.json', 'plugin.json', '.claude/settings.local.json']);
// Pull's guard and artifact sync write these files even if the matching telemetry entry is absent.
const SHARED_SETTINGS_FILES = new Map([
  ['.claude/settings.json', ['claude', 'claude-hooks', 'claude-project']],
  [PI_SETTINGS_PATH, ['pi', 'pi-extension']],
  ['.agents/hooks.json', ['antigravity', 'antigravity-hooks', 'config-dir']],
]);
const RESERVED_DIR = /^(?:\.brainfab|\.git|\.hg|\.svn|node_modules|\.claude-plugin)$/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const CODEX_HOOK_VERSION = '0.172.0';
const usesCodexSchema = (name, entry) => name === 'codex' || entry.hookSchema === `codex-${CODEX_HOOK_VERSION}`;
const CODEX_HOOK_EVENTS = new Set(['PreModelRequest', 'PostModelRequest', 'PreToolUse', 'PermissionRequest', 'PostToolUse',
  'PreCompact', 'PostCompact', 'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'SubagentStart', 'SubagentStop', 'Stop', 'Interrupt']);
const COMMAND_EVENT_KINDS = new Set(['session.start', 'session.end', 'prompt', 'invoke', 'tool', 'tool.fail', 'permission',
  'notify', 'subagent.start', 'subagent.stop', 'turn.end', 'turn.fail', 'compact', 'compact.completed']);
const U64_MAX = (1n << 64n) - 1n;
const I64_MAX = (1n << 63n) - 1n;
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`;

function validateConfigPath(config, label, name, entry) {
  if (typeof config !== 'string' || !config.endsWith('.json') || !config.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && !part.endsWith('.') && !WINDOWS_DEVICE.test(part))) {
    throw new Error(`${label} must be a JSON file path inside the project, such as .foo/hooks.json`);
  }
  const rel = config.toLowerCase();
  const parts = rel.split('/');
  if (parts.some(part => RESERVED_DIR.test(part)) || ['runtime', 'project'].includes(parts[0])) {
    throw new Error(`${label} cannot use reserved or managed path ${config}`);
  }
  // Every prefix must be a directory in the final install, not just in the pre-pull filesystem.
  for (let i = 1; i <= parts.length; i += 1) {
    const prefix = parts.slice(0, i).join('/');
    let managed = false;
    try { validateManagedRelPath(prefix, 'state path'); managed = true; } catch { /* outside the install allowlist */ }
    const shared = SHARED_SETTINGS_FILES.get(prefix);
    const compatible = shared && i === parts.length && config === prefix && name === shared[0] &&
      entry.format === shared[1] && (!shared[2] || entry.layout === shared[2]) && !usesCodexSchema(name, entry);
    if (managed || RESERVED_CONFIG_PATHS.has(prefix) || (shared && !compatible)) {
      throw new Error(`${label} cannot use reserved or managed path ${prefix} (in ${config})`);
    }
  }
}

function recordSettingsParentSpellings(config, spellings) {
  for (let dir = path.posix.dirname(config); dir !== '.'; dir = path.posix.dirname(dir)) {
    checkSettingsDirectorySpelling(spellings, dir);
    spellings.set(dir.toLowerCase(), dir);
  }
}

function settingsParentSpellings(configs = []) {
  const spellings = new Map();
  // W12 and the branch guard use these paths even when a telemetry entry is absent.
  for (const config of [...SHARED_SETTINGS_FILES.keys(), ...configs]) recordSettingsParentSpellings(config, spellings);
  return spellings;
}

function assertDistinctConfig(config, others, spellings) {
  const rel = config.toLowerCase();
  for (const other of others) {
    const existing = other.toLowerCase();
    if (rel === existing) throw new Error(`${config} already belongs to another harness`);
    if (rel.startsWith(`${existing}/`) || existing.startsWith(`${rel}/`)) {
      throw new Error(`Harness settings file/directory conflict: ${config} and ${other}`);
    }
  }
  recordSettingsParentSpellings(config, spellings);
}

function unsupportedReason() {
  const { O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  return O_NONBLOCK && O_NOFOLLOW && typeof process.geteuid === 'function' ? null
    : 'this platform lacks the safe file-open flags or POSIX ownership checks required by telemetry';
}

function readRegistryBytes(file, { allowMissing = false } = {}) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  if (!O_NONBLOCK || !O_NOFOLLOW) throw new Error(`Cannot safely open telemetry registry: ${file}`);
  const unsupported = () => new Error(`Telemetry registry must be a regular file of at most ${MAX_REGISTRY_BYTES} bytes: ${file}`);
  let observed;
  try { observed = fs.lstatSync(file); }
  catch (error) { if (allowMissing && error.code === 'ENOENT') return null; throw error; }
  const supported = stat => stat.isFile() && stat.size > 0 && stat.size <= MAX_REGISTRY_BYTES;
  if (!supported(observed)) throw unsupported();
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!supported(stat) || stat.dev !== observed.dev || stat.ino !== observed.ino) throw unsupported();
    // Read one sentinel byte beyond the verified size, never beyond the registry cap plus one.
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw new Error(`Incomplete or changed telemetry registry: ${file}`);
    return bytes.subarray(0, stat.size);
  } finally { fs.closeSync(fd); }
}

function validateEventMap(name, entry) {
  const mapping = Object.hasOwn(entry, 'events') ? entry.events : undefined;
  // The extension reads only harnesses.pi; there is no native adapter for an alias.
  if ((name === 'pi') !== (entry.format === 'pi-extension')) {
    throw new Error(`Harness ${name}: the pi-extension format and the built-in pi registry role must be used together`);
  }
  if (name === 'pi') {
    // Pi discovers project extensions here; the direct Node writer probe does not test discovery.
    if (entry.config !== PI_SETTINGS_PATH) throw new Error(`The built-in Pi adapter must use ${PI_SETTINGS_PATH}`);
    if (!isObject(mapping) || !validPiEventMap(mapping)) {
      throw new Error(`Harness ${name} has an invalid Pi event map; only supported native/canonical pairs with session_shutdown are accepted`);
    }
    return;
  }
  if (!isObject(mapping)) throw new Error(`Harness ${name} must define a nonempty event map object`);
  const pairs = Object.entries(mapping);
  if (!pairs.length) throw new Error(`Harness ${name} must define a nonempty event map object`);
  for (const [native, kind] of pairs) {
    if (!native.trim() || !COMMAND_EVENT_KINDS.has(kind)) {
      throw new Error(`Harness ${name} event map must use native event names and supported canonical event strings`);
    }
    if (usesCodexSchema(name, entry) && !CODEX_HOOK_EVENTS.has(native)) {
      throw new Error(`Harness ${name} event map uses an unsupported Codex ${CODEX_HOOK_VERSION} native event: ${JSON.stringify(native)}`);
    }
    if (entry.format === 'antigravity-hooks' && native === 'enabled') {
      throw new Error(`Harness ${name} event map uses Antigravity's reserved settings key "enabled"`);
    }
  }
}

function validateSessionStart(name, entry) {
  if (!Object.hasOwn(entry, 'sessionStart')) return;
  const start = entry.sessionStart;
  const strings = key => Object.hasOwn(start, key) && isStringArray(start[key]);
  if (!isObject(start) || !Object.hasOwn(start, 'field') || typeof start.field !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/.test(start.field) || !strings('fresh') || !strings('reopen')) {
    throw new Error(`Harness ${name} sessionStart must define a native field name and fresh and reopen arrays of strings`);
  }
}

function validateNotes(name, entry) {
  if (Object.hasOwn(entry, 'notes') && !isStringArray(entry.notes)) throw new Error(`Harness ${name} notes must be an array of strings`);
}

function validateCodexSessionEndTimeout(name, entry) {
  if (!usesCodexSchema(name, entry) || !Object.hasOwn(entry, 'sessionEndTimeout')) return;
  if (!Number.isSafeInteger(entry.sessionEndTimeout) || entry.sessionEndTimeout < 0) {
    throw new Error(`Harness ${name} sessionEndTimeout must be a nonnegative safe integer`);
  }
}

function readRegistryDocument(root, dir, options) {
  const file = path.join(root, dir, 'harnesses.json');
  const bytes = readRegistryBytes(file, options);
  if (bytes === null) return null;
  let registry;
  try { registry = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new Error(`Invalid telemetry registry JSON: ${file}`); }
  if (!isObject(registry) || !isObject(registry.harnesses) || !isObject(registry.formats)) {
    throw new Error(`Invalid telemetry registry structure: ${file}`);
  }
  return { file, registry, fingerprint: digest(bytes) };
}

function readRegistry(root, dir = SOURCE_PATH, options) {
  const document = readRegistryDocument(root, dir, options);
  if (!document) return null;
  const { file, registry } = document;
  const configs = new Set();
  const spellings = settingsParentSpellings();
  for (const [name, entry] of Object.entries(registry.harnesses)) {
    if (!isObject(entry)) throw new Error(`Invalid telemetry registry structure: ${file}`);
    if (!HARNESS_NAME.test(name)) throw new Error(`Invalid harness name in the registry: ${name}`);
    mergeFor(name, entry.format);
    if (!Object.hasOwn(registry.formats, entry.format)) throw new Error(`Harness ${name} names an unknown hook format: ${entry.format}`);
    validateConfigPath(entry.config, `Harness ${name} config`, name, entry);
    if (entry.format !== 'pi-extension' && (!LAYOUTS.has(entry.layout) || !['', '{}'].includes(entry.stdout)
      || (entry.format === 'antigravity-hooks') !== (entry.layout === 'config-dir'))) throw new Error(`Invalid launcher layout for ${name}`);
    assertDistinctConfig(entry.config, configs, spellings);
    configs.add(entry.config);
    validateEventMap(name, entry);
    validateSessionStart(name, entry);
    validateNotes(name, entry);
    validateCodexSessionEndTimeout(name, entry);
  }
  return document;
}

// Use the same filesystem identity as the collector, including native case and symlink resolution.
function resolveTargetDirectory(target) {
  const resolved = physicalDirectory(path.resolve(target));
  if (!resolved) throw new Error(`Cannot resolve telemetry target directory: ${target}`);
  return resolved;
}

// Registration and probes need the collector; historical checks only need the registry.
function telemetryDir(target, { source = false } = {}) {
  const dir = source ? SOURCE_PATH : TELEMETRY_PATH;
  try { return fs.statSync(path.join(target, dir, 'collect.cjs')).isFile() ? dir : null; }
  catch { return null; }
}

const configRoot = entry => path.posix.relative(path.posix.dirname(entry.config), '.') || '.';
const noOp = entry => `printf '%s' ${shellQuote(entry.stdout)}`;
// The launcher alone owns stdout. Missing collectors, failed imports, and missing Node all produce the same no-op.
const runCollector = name => `if [ -f "$f" ]; then node "$f" ${name} >/dev/null 2>&1 || :; fi`;
// Keep the exact earlier path-bound form only for migration during pull.
const anchoredPrefix = name => `: brainfab-telemetry:${name}; r=`;
const anchoredSuffix = (name, entry) => `; f="$r"/${TELEMETRY_PATH}/collect.cjs; case "$(pwd -P 2>/dev/null)" in "$r"|"$r"/*) ${runCollector(name)};; esac; ${noOp(entry)}`;
const gitPrefix = name => `: brainfab-telemetry:${name}:git; p=`;
const gitSuffix = (name, entry) => `; s=$(pwd -P 2>/dev/null); r=${SOURCE_GIT_ROOT}; ` +
  `if [ -n "$r" ]; then if [ "$p" != . ]; then r="\${r%/}/$p"; fi; f="$r"/${TELEMETRY_PATH}/collect.cjs; ` +
  `case "$s" in "$r"|"\${r%/}"/*) if [ -f "$r"/${shellQuote(entry.config)} ]; then ${runCollector(name)}; fi;; esac; fi; ${noOp(entry)}`;

function nonGitCommand(name, entry) {
  const marker = `: brainfab-telemetry:${name}:non-git;`;
  // No checkout-relative path exists here. Only use a single ancestor config marked for this launcher.
  // Count a marked config even without its runtime: otherwise a missing inner collector could fall back to an outer one.
  return `${marker} r=$(pwd -P 2>/dev/null); a=; while [ -n "$r" ]; do ` +
    `if [ -e "$r"/.git ]; then a=; break; fi; c="$r"/${shellQuote(entry.config)}; ` +
    `if [ -f "$c" ]; then grep -Fq ${shellQuote(marker)} "$c" 2>/dev/null; case $? in ` +
    `0) if [ -n "$a" ]; then a=; break; fi; a=$r;; 1) :;; *) a=; break;; esac; fi; ` +
    `[ "$r" = / ] && break; r=\${r%/*}; r=\${r:-/}; done; ` +
    `if [ -n "$a" ]; then f="$a"/${TELEMETRY_PATH}/collect.cjs; ${runCollector(name)}; fi; ${noOp(entry)}`;
}

// Included literally in the approved command. Location scanners nominate a candidate, but only
// the release digests in the command authorize its bytes. No candidate module resolves dependencies.
function verifiedCodexSources(file, collectHash, coreHash, fs = require('node:fs')) {
  const { dirname, join } = require('node:path');
  const { createHash } = require('node:crypto');
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  if (!O_NONBLOCK || !O_NOFOLLOW) return null;
  const limit = 512 * 1024;
  const read = (path, hash) => {
    const before = fs.lstatSync(path);
    if (!before.isFile() || before.size < 1 || before.size > limit) return null;
    const fd = fs.openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size < 1 || stat.size > limit) return null;
      const buffer = Buffer.alloc(stat.size + 1);
      if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== stat.size) return null;
      const bytes = buffer.subarray(0, stat.size);
      return createHash('sha256').update(bytes).digest('hex') === hash ? bytes : null;
    } finally { fs.closeSync(fd); }
  };
  try {
    const collect = read(file, collectHash);
    const core = collect && read(join(dirname(file), 'core.cjs'), coreHash);
    return core ? { collect, core } : null;
  } catch { return null; }
}

function startVerifiedCodex(verify) {
  const [file, name, collectHash, coreHash, adapter] = process.argv.slice(1);
  const sources = verify(file, collectHash, coreHash);
  if (!sources) return; // No candidate code or stdin reader has run.
  const { compileFunction } = require('node:vm');
  const registry = { harnesses: { [name]: JSON.parse(Buffer.from(adapter, 'base64url').toString('utf8')) } };
  const load = (bytes, imports) => {
    const module = { exports: {} };
    compileFunction(bytes.toString('utf8').replace(/^#![^\n]*/, ''), ['require', 'module'])(imports, module);
    return module.exports;
  };
  const core = load(sources.core, id => {
    if (id === './harnesses.json') return registry;
    if (['node:fs', 'node:os', 'node:path', 'node:child_process'].includes(id)) return require(id);
    throw new Error('Unexpected Codex runtime import');
  });
  load(sources.collect, id => {
    if (id === './core.cjs') return core;
    throw new Error('Unexpected Codex collector import');
  });
}

const codexVerifier = `(${startVerifiedCodex})(${verifiedCodexSources});`;
const verifiedPrefix = (name, node = 'node') => `NODE_OPTIONS= NODE_PATH= command ${node} -e ${shellQuote(codexVerifier)} -- "$f" ${shellQuote(name)} `;
// Empty and relative PATH entries make the turn directory an executable lookup location.
const codexPathGuard = entry => 'q=${PATH-}; while :; do case "${q%%:*}" in /*) ;; *) ' + noOp(entry) +
  '; exit 0;; esac; case "$q" in *:*) q=${q#*:};; *) break;; esac; done; ';
const isolatedLocators = [
  [SOURCE_GIT_ROOT, '"$(command git rev-parse --show-toplevel </dev/null 2>/dev/null)"'],
  ['then grep -Fq ', 'then command grep -Fq '],
  [' "$c" 2>/dev/null; case $? in ', ' "$c" </dev/null 2>/dev/null; case $? in '],
];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let builtInPins;
function releasePins() {
  return builtInPins ??= PINNED_RUNTIME_FILES.map(file => digest(fs.readFileSync(path.join(__dirname, '../../runtime/telemetry', file))));
}

// Verify against the exact managed plan that will be applied, not a second read of a
// live checkout file or an installed target module. Onboarding still uses releasePins().
function assertStagedRuntime(desired, registryRead, telemetryPlan) {
  const { registry, fingerprint } = registryRead;
  const expected = [['harnesses.json', fingerprint]];
  if (telemetryPlan.some(({ harness }) => usesPinnedLauncher(harness, registry.harnesses[harness]))) {
    const pins = releasePins(); // Same memoized digests as the commands in this settings plan.
    PINNED_RUNTIME_FILES.forEach((file, i) => expected.push([file, pins[i]]));
  }
  for (const [file, hash] of expected) {
    if (desired.get(`${TELEMETRY_PATH}/${file}`)?.sha256 !== hash) {
      throw Object.assign(new Error(`Staged telemetry runtime does not match planned registration (${file}); retry with a stable brainfab release. No project files were changed.`), { code: 'PULL_CONFLICT' });
    }
  }
}

// The locator itself follows the quoted placement. Never rewrite a look-alike inside a path.
function rewriteCodexLocators(location, name, reverse = false) {
  const pairs = location.startsWith(`: brainfab-telemetry:${name}:non-git;`) ? isolatedLocators.slice(1) : isolatedLocators.slice(0, 1);
  for (const pair of pairs) {
    const [from, to] = reverse ? [...pair].reverse() : pair;
    const i = location.lastIndexOf(from);
    if (i >= 0) location = location.slice(0, i) + to + location.slice(i + from.length);
  }
  return location;
}

function pinCodexCommand(command, name, entry) {
  const args = [...releasePins(), Buffer.from(JSON.stringify(entry)).toString('base64url')].map(shellQuote).join(' ');
  const unpinned = `node "$f" ${name} >/dev/null`;
  const i = command.lastIndexOf(unpinned);
  if (i < 0) throw new Error('Cannot pin the Codex telemetry launcher');
  const location = rewriteCodexLocators(command.slice(0, i), name);
  return `${codexPathGuard(entry)}${location}${verifiedPrefix(name)}${args} >/dev/null${command.slice(i + unpinned.length)}`;
}

function stripCodexPin(command, name, entry) {
  const prefix = verifiedPrefix(name), guard = codexPathGuard(entry);
  const i = command.lastIndexOf(prefix);
  if (i < 0 || !command.startsWith(guard)) return command;
  const rest = command.slice(i + prefix.length);
  const args = /^'[a-f0-9]{64}' '[a-f0-9]{64}' '[A-Za-z0-9_-]+'(?= >\/dev\/null)/.exec(rest);
  if (!args) return command;
  const location = rewriteCodexLocators(command.slice(guard.length, i), name, true);
  return `${location}node "$f" ${name}${rest.slice(args[0].length)}`;
}

function unpinnedHookCommand(name, entry, dir, target) {
  if (entry.layout === 'installation' && dir === TELEMETRY_PATH) {
    // Codex launches from the session cwd, not the hook file. Bind to a checkout-relative placement so
    // root and nested installs use different commands but a clone or linked worktree uses identical settings.
    const installRoot = resolveTargetDirectory(target);
    const gitRoot = checkout(installRoot).root;
    const relative = gitRoot && (path.relative(gitRoot, installRoot).split(path.sep).join('/') || '.');
    return relative ? gitPrefix(name) + shellQuote(relative) + gitSuffix(name, entry) : nonGitCommand(name, entry);
  }
  if (entry.layout === 'config-dir') return `f=${configRoot(entry)}/${dir}/collect.cjs; ${runCollector(name)}; ${noOp(entry)}`;
  // Portable declarations in the authoring repository only: its source runtime is at the Git root.
  const root = entry.layout === 'claude-project' ? '"$CLAUDE_PROJECT_DIR"' : SOURCE_GIT_ROOT;
  return `r=${root}; f="$r"/${dir}/collect.cjs; if [ -n "$r" ]; then ${runCollector(name)}; fi; ${noOp(entry)}`;
}

function hookCommand(name, entry, dir, target) {
  const command = unpinnedHookCommand(name, entry, dir, target);
  return usesPinnedLauncher(name, entry) ? pinCodexCommand(command, name, entry) : command;
}

function ownsHook(hook, name, entry, target) {
  if (hook?.type !== 'command' || typeof hook.command !== 'string') return false;
  // FAC-102: a launcher a pre-@@RENAME@@ pull wrote is owned too, and replaced where it stands.
  const current = upgradeTelemetryCommand(hook.command);
  const command = usesPinnedLauncher(name, entry) ? stripCodexPin(current, name, entry) : current;
  for (const dir of [SOURCE_PATH, TELEMETRY_PATH]) {
    if (command === unpinnedHookCommand(name, entry, dir, target)) return true;
    // Recognize only the exact old launchers for this harness, not other commands of a similar shape.
    const root = entry.layout === 'config-dir' ? configRoot(entry) : name === 'claude' ? '"$CLAUDE_PROJECT_DIR"' : SOURCE_GIT_ROOT;
    if (command === `f=${root}/${dir}/collect.cjs; if [ -f "$f" ]; then node "$f" ${name}; else ${noOp(entry)}; fi`) return true;
  }
  if (entry.layout !== 'installation') return false;
  if (command === nonGitCommand(name, entry)) return true;
  // Accept only a complete generated launcher around one canonical quoted path. This also allows an
  // older host-bound launcher or an install moved within a checkout to be replaced in place.
  for (const [prefix, suffix, validPath] of [
    [anchoredPrefix(name), anchoredSuffix(name, entry), path.isAbsolute],
    [gitPrefix(name), gitSuffix(name, entry), value => value === '.' || (!path.posix.isAbsolute(value) && value.split('/').every(part => part && part !== '.' && part !== '..'))],
  ]) {
    if (!command.startsWith(prefix) || !command.endsWith(suffix)) continue;
    const quoted = command.slice(prefix.length, -suffix.length);
    const placement = quoted.slice(1, -1).replaceAll("'\\''", "'");
    if (validPath(placement) && shellQuote(placement) === quoted) return true;
  }
  return false;
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value);
const isStringArray = value => Array.isArray(value) && [...value].every(item => typeof item === 'string');
const optionalString = value => value == null || typeof value === 'string';
const numberSource = value => JSON.isRawJSON(value) ? value.rawJSON : typeof value === 'number' ? JSON.stringify(value) : undefined;
const unsigned = source => typeof source === 'string' && /^[0-9]+$/.test(source);
const optionalU64 = value => {
  if (value == null) return true;
  const source = numberSource(value);
  return unsigned(source) && BigInt(source) <= U64_MAX;
};

// Check decoded strings (including keys) before JSON.parse can collapse duplicate members.
// Valid UTF-8 bytes can still encode a JSON escape for a surrogate without its pair.
function codexStringIssue(input) {
  const stack = [];
  const colon = /[ \t\r\n]*:/y;
  for (const match of input.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]]/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else {
      const text = JSON.parse(token);
      if (!text.isWellFormed()) return 'unpaired Unicode surrogates';
      const members = stack.at(-1);
      if (!members) continue;
      colon.lastIndex = match.index + token.length;
      if (!colon.test(input)) continue;
      if (members.has(text)) return 'duplicate JSON fields';
      members.add(text);
    }
  }
  return null;
}

// Preserve numeric spelling: Serde distinguishes `5` from `5.0`, and JavaScript numbers round some u64/i64 fields.
function parseCodexHookSettings(bytes) {
  let issue;
  try {
    const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    issue = codexStringIssue(input);
    if (!issue) return JSON.parse(input, (_key, value, context) =>
      typeof value === 'number' && context.source !== JSON.stringify(value) ? JSON.rawJSON(context.source) : value);
  } catch { throw new Error('Native settings must contain valid JSON (contents omitted)'); }
  throw new Error(`Codex settings must not contain ${issue} (contents omitted)`);
}

// Matches the representable-in-TOML check on the pinned Codex MCP hook input (including nested values).
function codexMcpValue(value) {
  if (isObject(value)) return Object.values(value).every(codexMcpValue);
  if (Array.isArray(value)) return value.every(codexMcpValue);
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  const source = numberSource(value);
  if (source === undefined || !Number.isFinite(Number(source))) return false;
  return !unsigned(source) || BigInt(source) <= I64_MAX || BigInt(source) > U64_MAX;
}

// Codex 0.172.0 protocol/src/hooks.rs, HookHandlerConfig. Preserve foreign variants and extra
// fields accepted by Serde. Runtime support/trust of a parsed handler is Codex's decision.
function validCodexHandler(hook) {
  if (!isObject(hook)) return false;
  if (hook.type === 'prompt' || hook.type === 'agent') return true;
  if (!optionalU64(hook.timeout) || !optionalString(hook.statusMessage)) return false;
  if (hook.type === 'command') return typeof hook.command === 'string' &&
    optionalString(hook.commandWindows) && optionalString(hook.command_windows) &&
    !(Object.hasOwn(hook, 'commandWindows') && Object.hasOwn(hook, 'command_windows')) &&
    (hook.async === undefined || typeof hook.async === 'boolean') && optionalU64(hook.additionalContextLimit);
  if (hook.type === 'mcp_tool') return typeof hook.server === 'string' && typeof hook.tool === 'string' &&
    (hook.input === undefined || (isObject(hook.input) && codexMcpValue(hook.input)));
  return false;
}

function assertObject(value, what) {
  if (value !== undefined && !isObject(value)) throw new Error(`${what} must be an object`);
}

// Codex approval keys include event, group index, and handler index. Do not move a foreign slot,
// even if the command text and matcher would remain identical. No trust records are read or edited.
function mergeCodexHookGroups(groups, isOwned, wanted, label) {
  let pending = wanted;
  let lastGroupToKeep = -1;
  const next = groups.map((group, groupIndex) => {
    let changed = false;
    const hooks = [];
    for (const [index, hook] of (group.hooks ?? []).entries()) {
      if (!isOwned(hook)) {
        if (hooks.length !== index) throw new Error(`${label}[${groupIndex}].hooks[${index}]: cannot update telemetry without moving a Codex project hook approval slot`);
        hooks.push(hook);
      } else {
        changed = true;
        // Codex 0.172.0 treats all these spellings as match-all but keeps their original identity.
        if (pending && (group.matcher == null || group.matcher === '*' || group.matcher === '')) {
          hooks.push(pending.hooks[0]);
          pending = undefined;
        }
      }
    }
    if (!changed || hooks.length) lastGroupToKeep = groupIndex;
    return changed ? { ...group, hooks } : group;
  });
  // Keep emptied groups before surviving groups as placeholders; only trim owned-only tail groups.
  next.length = lastGroupToKeep + 1;
  if (pending) next.push(pending);
  return next;
}

function mergeClaudeHooks(settings, name, entry, dir, target) {
  const codex = usesCodexSchema(name, entry);
  if (codex && (!optionalString(settings.description) || Object.keys(settings).some(key => key !== 'hooks' && key !== 'description'))) {
    throw new Error(`${entry.config} must be a Codex hooks file with hooks and an optional description`);
  }
  assertObject(settings.hooks, `${entry.config} hooks`);
  const hooks = { ...settings.hooks };
  const command = hookCommand(name, entry, dir, target);
  const owned = hook => ownsHook(hook, name, entry, target);
  for (const event of new Set([...Object.keys(hooks), ...Object.keys(entry.events)])) {
    if (codex && !CODEX_HOOK_EVENTS.has(event)) continue; // Leave unknown pre-existing settings untouched.
    const groups = Object.hasOwn(hooks, event) ? hooks[event] : [];
    if (!Array.isArray(groups)) throw new Error(`${entry.config} hooks.${event} must be an array`);
    for (const [index, group] of groups.entries()) {
      const label = `${entry.config} hooks.${event}[${index}]`;
      if (!isObject(group) || (!Array.isArray(group.hooks) && !(codex && group.hooks === undefined))) {
        throw new Error(`${entry.config} hooks.${event} must be an array of { hooks: [...] } entries`);
      }
      if (codex) {
        if (!optionalString(group.matcher)) throw new Error(`${label}.matcher must be a string or null`);
        for (const [i, hook] of (group.hooks || []).entries()) {
          if (!validCodexHandler(hook)) throw new Error(`${label}.hooks[${i}] is not a valid Codex handler`);
          if ((Object.hasOwn(hook, 'commandWindows') || Object.hasOwn(hook, 'command_windows')) && owned(hook)) {
            throw new Error(`${label}.hooks[${i}]: ambiguous Codex telemetry ownership; the matching POSIX command has a project Windows command field`);
          }
        }
      }
    }
    const handler = Object.hasOwn(entry.events, event) ? { type: 'command', command,
      timeout: event === 'SessionEnd' ? entry.sessionEndTimeout ?? HOOK_TIMEOUT : HOOK_TIMEOUT,
      ...(name === 'claude' && !codex && event === 'PermissionRequest' ? { onFailure: 'continue' } : {}) } : undefined;
    if (codex && handler && !validCodexHandler(handler)) throw new Error(`${entry.config} hooks.${event}: generated telemetry handler is not a valid Codex handler`);
    const wanted = handler ? { hooks: [handler] } : undefined;
    const merged = codex ? mergeCodexHookGroups(groups, owned, wanted, `${entry.config} hooks.${event}`) : mergeOwnedHookGroups(groups, owned, wanted);
    if (!merged.length && groups.length) delete hooks[event]; else hooks[event] = merged;
  }
  return { ...settings, hooks };
}

function antigravityDefinition(settings, entry) {
  const label = `${entry.config} ${ANTIGRAVITY_NAME}`;
  const definition = settings[ANTIGRAVITY_NAME];
  assertObject(definition, label);
  if (definition && Object.hasOwn(definition, 'enabled') && typeof definition.enabled !== 'boolean') {
    throw new Error(`${label}.enabled must be a boolean`);
  }
  return definition || {};
}

// FAC-102: a pre-@@RENAME@@ pull registered Antigravity telemetry under another key. Its hooks join this key's, where
// the installer finds its own and replaces them; an enabled setting carries over unless this key has one.
function adoptLegacyAntigravity(settings, entry) {
  const legacy = settings[LEGACY.agyTelemetryHook];
  if (legacy === undefined) return settings;
  const label = `${entry.config} ${LEGACY.agyTelemetryHook}`;
  assertObject(legacy, label);
  const { [LEGACY.agyTelemetryHook]: _old, ...rest } = settings;
  const current = { ...antigravityDefinition(rest, entry) };
  for (const [event, value] of Object.entries(legacy)) {
    if (event === 'enabled') { if (!Object.hasOwn(current, 'enabled')) current.enabled = value; continue; }
    if (!Array.isArray(value)) throw new Error(`${label}.${event} must be an array of hook objects`);
    current[event] = [...(Array.isArray(current[event]) ? current[event] : []), ...value];
  }
  return { ...rest, [ANTIGRAVITY_NAME]: current };
}

function mergeAntigravityHooks(input, name, entry, dir, target) {
  const settings = adoptLegacyAntigravity(input, entry);
  const label = `${entry.config} ${ANTIGRAVITY_NAME}`;
  const hooks = { ...antigravityDefinition(settings, entry) };
  const handler = { type: 'command', command: hookCommand(name, entry, dir), timeout: HOOK_TIMEOUT };
  const owned = hook => ownsHook(hook, name, entry, target);
  for (const event of new Set([...Object.keys(hooks), ...Object.keys(entry.events)])) {
    if (event === 'enabled') continue; // Native definition setting, not an event or a managed value.
    const current = Object.hasOwn(hooks, event) ? hooks[event] : [];
    const want = Object.hasOwn(entry.events, event);
    if (!Array.isArray(current) || current.some(value => !value || typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(`${label}.${event} must be an array of hook objects`);
    }
    let merged;
    if (ANTIGRAVITY_TOOL_EVENTS.includes(event)) {
      if (current.some(group => !Array.isArray(group.hooks))) throw new Error(`${label}.${event} must use matcher groups with hooks arrays`);
      merged = mergeOwnedHookGroups(current, owned, want ? { matcher: '*', hooks: [handler] } : undefined);
    } else {
      merged = want ? mergeOwnedEntries(current, owned, handler) : current.filter(hook => !owned(hook));
    }
    if (!merged.length && current.length) delete hooks[event]; else hooks[event] = merged;
  }
  return { ...settings, [ANTIGRAVITY_NAME]: hooks };
}

function mergePiExtension(settings, name, entry, dir) {
  if (settings.extensions !== undefined && !Array.isArray(settings.extensions)) throw new Error(`${entry.config} extensions must be an array`);
  const extension = `../${dir}/pi.cjs`;
  const extensions = mergeOwnedEntries(settings.extensions || [], value => OWNED_EXTENSIONS.has(value), extension);
  return { ...settings, extensions };
}

const MERGE = Object.freeze({ 'claude-hooks': mergeClaudeHooks, 'antigravity-hooks': mergeAntigravityHooks, 'pi-extension': mergePiExtension });

function mergeFor(name, format) {
  if (typeof format !== 'string' || !Object.hasOwn(MERGE, format)) {
    throw new Error(`Harness ${name} names an unsupported hook format${typeof format === 'string' ? `: ${format}` : ''}`);
  }
  return MERGE[format];
}

function assertSettingsParents(root, file) {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  for (let parent = path.dirname(file); parent !== root && parent.startsWith(prefix); parent = path.dirname(parent)) {
    try {
      if (!fs.lstatSync(parent).isDirectory()) throw new Error(`Unsafe harness settings path: ${path.relative(root, parent)}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

// The pinned launcher supplies its own registry entry. Replacing the installed registry
// does not retire an old declaration if its runtime pins still match. For a placement the
// incoming plan no longer owns, refuse rather than removing a handler or shifting its neighbors.
// `stateDir` is the pre-@@RENAME@@ folder only for a dry run that has not moved it yet (FAC-102).
function assertNoRetiredPinnedHooks(target, incoming, scope, installedFiles, stateDir) {
  const registryDir = stateDir ? `${stateDir}/telemetry` : TELEMETRY_PATH;
  const file = path.join(target, registryDir, 'harnesses.json');
  const advice = telemetryRegistryRecovery(installedFiles);
  const recovery = cause => new Error(`Cannot verify the installed telemetry registry at ${file}. ${advice} No files were changed.`, { cause });
  let prior;
  try {
    assertSettingsParents(target, file);
    prior = readRegistryDocument(target, registryDir, { allowMissing: !advice });
  } catch (error) {
    if (advice) throw recovery(error);
    throw error;
  }
  if (!prior) return; // A genuine first install or 2.x upgrade need not have a telemetry registry.
  if (telemetryRegistryRecovery(installedFiles, prior.fingerprint)) throw recovery();
  // Only pinned placement evidence matters here; unrelated legacy fields are validated in the incoming registry.
  for (const [name, entry] of Object.entries(prior.registry.harnesses)) {
    if (!usesPinnedLauncher(name, entry)) continue;
    try {
      if (!isObject(entry) || !HARNESS_NAME.test(name) || !LAYOUTS.has(entry.layout) || entry.layout === 'config-dir' || !['', '{}'].includes(entry.stdout)) {
        throw new Error(`Cannot verify a prior pinned telemetry launcher placement in ${prior.file}. Review the registry before pulling.`);
      }
      validateConfigPath(entry.config, `Prior pinned harness ${name} config`, name, entry);
    } catch (error) {
      if (advice) throw recovery(error);
      throw error;
    }
    const next = Object.hasOwn(incoming.harnesses, name) ? incoming.harnesses[name] : undefined;
    if (usesPinnedLauncher(name, next) && next.config === entry.config && next.layout === entry.layout && next.stdout === entry.stdout) continue;
    const file = path.join(target, entry.config);
    const inspect = () => {
      const { value } = readProjectedSettings(scope, null, file, null, usesCodexSchema(name, entry) ? parseCodexHookSettings : undefined);
      assertObject(value?.hooks, 'hooks');
      for (const [event, groups] of Object.entries(value?.hooks || {})) {
        if (!Array.isArray(groups)) throw new Error('Expected hook groups');
        for (const [groupIndex, group] of groups.entries()) {
          if (!isObject(group) || (!Array.isArray(group.hooks) && group.hooks !== undefined)) throw new Error('Expected a hook group');
          const index = (group.hooks || []).findIndex(hook => hook?.type === 'command' && typeof hook.command === 'string' &&
            stripCodexPin(upgradeTelemetryCommand(hook.command), name, entry) !== upgradeTelemetryCommand(hook.command) && ownsHook(hook, name, entry, target));
          if (index >= 0) return `hooks[${JSON.stringify(event)}][${groupIndex}].hooks[${index}]`;
        }
      }
      return null;
    };
    let stale;
    try { stale = inspect(); }
    catch (cause) {
      throw new Error(`Cannot inspect retired pinned telemetry declarations for ${name} in ${entry.config}. Review the file before pulling. No files were changed.`, { cause });
    }
    if (stale) {
      throw new Error(`Retired pinned telemetry declaration for ${name} in ${entry.config} at ${stale}. Reconcile it manually before pulling; preserve project hook approval positions. No files were changed.`);
    }
  }
}

// Reads and merges without writing, so a pull can refuse before it changes anything.
function planTelemetry(target, { sourceRoot, dir = TELEMETRY_PATH, only, registry = readRegistry(sourceRoot).registry, projected, scope } = {}) {
  const plan = [];
  const installRoot = resolveTargetDirectory(target);
  scope ??= projectSettingsScope(installRoot);
  for (const [name, entry] of Object.entries(registry.harnesses)) {
    if (only && name !== only) continue;
    const merge = mergeFor(name, entry.format);
    validateEventMap(name, entry);
    validateSessionStart(name, entry);
    validateNotes(name, entry);
    validateCodexSessionEndTimeout(name, entry);
    const file = path.join(installRoot, entry.config);
    const current = readProjectedSettings(scope, projected, file, {}, usesCodexSchema(name, entry) ? parseCodexHookSettings : undefined);
    const next = merge(current.value, name, entry, dir, installRoot);
    if (!isObject(next)) throw new Error(`Harness ${name} must merge ${entry.config} into a settings object`);
    const write = planSettingsWrite(file, current, next);
    plan.push({ harness: name, label: entry.label, rel: entry.config, file, expected: current.fingerprint, binding: current.binding,
      next, changed: !!write, write });
  }
  if (only && !plan.length) throw new Error(`Unknown harness: ${only}. Known: ${Object.keys(registry.harnesses).join(', ')}`);
  return plan;
}

// Onboard changes settings only, unlike pull which deliberately installs the matching runtime.
function preflightOnboardRuntime(target, dir, plan, registry) {
  if (!plan.some(({ harness }) => usesPinnedLauncher(harness, registry.harnesses[harness]))) return;
  if (!verifiedCodexSources(path.join(target, dir, 'collect.cjs'), ...releasePins())) {
    throw new Error('Installed telemetry runtime does not match this CLI\'s release pins; use the matching CLI or deliberately run brainfab pull before onboarding');
  }
}

// Codex 0.172.0 substitutes the corresponding main-checkout project layer for hook discovery.
// Compare only the JSON declaration, never trust data or other layers, and never plan a write there.
function codexDeclarationNotice(target, dir, entry) {
  const checkoutAtTarget = checkout(target);
  if (checkoutAtTarget.gitState === 'outside-checkout') return null;
  const { root, project } = checkoutAtTarget;
  const main = physicalDirectory(project);
  const local = 'the sh probe uses the local settings only; native discovery and trust are not verified';
  if (root && root === main) return null;
  const cannotCheck = { warning: true, message: `Cannot verify the effective Codex declaration (${local}).` };
  if (!root || !main) return cannotCheck;
  const mainCheckout = checkout(main);
  if (mainCheckout.root !== main || mainCheckout.project !== main) return cannotCheck;
  const file = path.join(main, path.relative(root, target), entry.config);
  const context = `Codex 0.172.0 looks for this worktree's project hook declaration at ${file}; ${local}`;
  try {
    assertSettingsParents(main, file);
    const current = readSettings(file, null, parseCodexHookSettings);
    if (!current) return { warning: true, message: `Main-checkout Codex declaration is missing. ${context}.` };
    const expected = mergeClaudeHooks(current, 'codex', entry, dir, target);
    if (JSON.stringify(current) !== JSON.stringify(expected)) {
      return { warning: true, message: `Main-checkout Codex declaration does not match the managed hooks for this worktree. ${context}.` };
    }
    return { warning: false, message: `Main-checkout Codex declaration matches. ${context}.` };
  } catch {
    return { warning: true, message: `Cannot check the main-checkout Codex declaration. ${context}.` };
  }
}

function applyTelemetry(plan) {
  assertInitialSettings(plan);
  for (const { write } of plan) if (write) applySettingsWrite(write);
  const written = plan.filter(item => item.changed).map(item => item.rel);
  return `Factory telemetry: registered for ${plan.map(item => item.harness).join(', ')}${written.length ? `; updated ${written.join(', ')}` : '; already registered'}.`;
}

const PROBE_TEST_COMMAND = 'npm test';

// Choose a known native payload before normalization. A registry cannot make a Stop
// or other lifecycle event carry shell arguments simply by mapping it to `tool`.
function samplePayload(name, entry, native, cwd) {
  if (entry.format === 'pi-extension') return native === 'tool_execution_end' ? { event: native, sessionId: 'onboard-probe-0001', cwd,
    toolName: 'bash', toolCallId: 'probe-1', input: { command: PROBE_TEST_COMMAND }, isError: false } : null;
  if (entry.format === 'antigravity-hooks') return native === 'PostToolUse' ? {
    hookEventName: native, conversationId: 'onboard-probe-0001', cwd, toolCall: { id: 'probe-1', name: 'run_command', args: { CommandLine: PROBE_TEST_COMMAND } }, error: '',
  } : null;
  if (native !== 'PostToolUse' && (usesCodexSchema(name, entry) || native !== 'PostToolUseFailure')) return null;
  return { hook_event_name: native, session_id: 'onboard-probe-0001', cwd, tool_name: 'Bash', tool_use_id: 'probe-1', tool_input: { command: PROBE_TEST_COMMAND } };
}

const isTestToolEvent = event => event?.event === 'tool' && Array.isArray(event.acts) && event.acts.includes('test');

function selectProbeFixture(name, entry, target) {
  // Use the release normalizer with the declared mapping, not any code from the target.
  // Keep the normal successful-call fixture when available; a tool failure can also
  // provide the same normalized test act, without pretending it was a success.
  for (const kind of ['tool', 'tool.fail']) {
    for (const [native, mapped] of Object.entries(entry.events)) {
      if (mapped !== kind) continue;
      const payload = samplePayload(name, entry, native, target);
      if (payload && isTestToolEvent(normalize(name, payload, entry))) return { native, payload };
    }
  }
  return null;
}

function probeRetainedCommand(event, entry, cwd, runCwd) {
  if (!JSON.stringify(event).includes(PROBE_TEST_COMMAND)) return false;
  // Only exempt exact location metadata established independently from the local fixture.
  // A string in any other field, including a nested path-like field, remains evidence.
  const sessionCwd = physicalDirectory(runCwd);
  const location = sessionLocation({ harness: event.harness, cwd, sessionCwd }, entry);
  const physicalCwd = physicalDirectory(location?.cwd);
  const { root, project } = checkout(physicalCwd);
  const paths = { cwd, sessionCwd, physicalCwd, root, project };
  const content = Object.fromEntries(Object.entries(event).filter(([key, value]) => !Object.hasOwn(paths, key) || value !== paths[key]));
  return JSON.stringify(content).includes(PROBE_TEST_COMMAND);
}

// Default command probes have an earlier boundary than the approved launcher: the CLI must
// select the interpreter and helpers before the launcher can check anything. Do not resolve
// tools through the target cwd or the caller's PATH, or pass shell startup/loader variables.
function trustedProbeTools() {
  const systemDirs = ['/usr/bin', '/bin'];
  const protectedSystemStat = stat => stat.uid === 0 && !(stat.mode & 0o022);
  const executable = file => {
    const real = fs.realpathSync.native(file);
    const stat = fs.statSync(real);
    fs.accessSync(file, fs.constants.X_OK);
    return stat.isFile() ? { real, stat } : null;
  };
  const systemExecutable = file => {
    const candidate = executable(file);
    return candidate && systemDirs.includes(path.dirname(candidate.real)) && protectedSystemStat(candidate.stat);
  };
  try {
    for (const directory of ['/', '/usr', ...systemDirs]) {
      const real = fs.realpathSync.native(directory);
      const stat = fs.statSync(real);
      if (![directory, ...systemDirs].includes(real) || !stat.isDirectory() || !protectedSystemStat(stat)) return null;
    }
    const shell = '/bin/sh';
    if (!systemExecutable(shell)) return null;
    for (const helper of ['git', 'grep']) {
      // Verify the first PATH match. Even a different usable binary later on PATH is not a fallback.
      const match = systemDirs.map(directory => path.join(directory, helper)).find(file => {
        try { fs.lstatSync(file); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      });
      if (!match || !systemExecutable(match)) return null;
    }
    // Reuse the Node running this CLI, not a `node` discovered in the target or helper PATH.
    if (!path.isAbsolute(process.execPath)) return null;
    const node = executable(process.execPath);
    return node && { shell, node: node.real, path: systemDirs.join(path.delimiter) };
  } catch { return null; }
}

const PI_PROBE = `
(async () => {
  const handlers = {};
  require(process.argv[1])({ on: (event, handler) => { handlers[event] = handler; } });
  const { event, sessionId, toolCallId, toolName, input, isError } = JSON.parse(process.argv[2]);
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId } };
  handlers.tool_call?.({ toolCallId, toolName, input }, ctx);
  const result = handlers[event]?.({ toolCallId, toolName, isError }, ctx);
  await handlers.session_shutdown?.({}, {}); // Drain without manufacturing a session-end event.
  if (result !== undefined) process.stdout.write(JSON.stringify(result));
})().catch(() => { process.exitCode = 1; });`;

// Runs a local probe with sample input and a private store. This does not exercise the harness's
// native session shell, discovery, or trust. Unverified probes require explicit target-code consent.
function probe(target, name, { dir = TELEMETRY_PATH, run = spawnSync, allowTargetCode = false } = {}) {
  target = resolveTargetDirectory(target);
  const { registry } = readRegistry(target, dir);
  const entry = registry.harnesses[name];
  const agy = entry.format === 'antigravity-hooks';
  const configFile = path.join(target, entry.config);
  let hooks;
  if (entry.format !== 'pi-extension') {
    const settings = readSettings(configFile, {}, usesCodexSchema(name, entry) ? parseCodexHookSettings : undefined);
    hooks = agy ? antigravityDefinition(settings, entry) : settings.hooks;
    if (agy && hooks.enabled === false) {
      return { ok: false, disabled: true, reason: `${entry.config} sets ${ANTIGRAVITY_NAME}.enabled to false` };
    }
  }
  const fixture = selectProbeFixture(name, entry, target);
  if (!fixture) return { ok: false, noCompatibleFixture: true, reason: 'no compatible probe fixture' };
  const { native, payload } = fixture;
  const pinned = usesPinnedLauncher(name, entry);
  if (!pinned && allowTargetCode !== true) {
    return { ok: false, consentRequired: true, reason: 'target code is not release-verified; use --allow-target-code only for a trusted target' };
  }
  const tools = pinned ? trustedProbeTools() : null;
  if (pinned && !tools) return { ok: false, reason: 'trusted system shell or helpers unavailable; no probe started' };
  const piProbe = entry.format === 'pi-extension';
  const piNode = piProbe ? require('../../runtime/telemetry/pi-writer.cjs').piWriterExecPath() : null;
  if (piProbe && !piNode) return { ok: false, reason: 'the Pi writer probe requires a plain Node.js 22+ host; no probe started' };
  const store = fs.mkdtempSync(path.join(tools ? '/tmp' : os.tmpdir(), 'brainfab-telemetry-probe-'));
  const baseEnv = tools ? { PATH: tools.path, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } : process.env;
  const env = { ...baseEnv, BRAINFAB_TELEMETRY_DIR: store, BRAINFAB_TELEMETRY: 'on', CLAUDE_PROJECT_DIR: target, HERDR_ENV: '0' };
  const cwd = agy ? path.dirname(configFile) : target;
  try {
    let result;
    if (piProbe) {
      result = run(piNode, ['-e', PI_PROBE, path.join(target, dir, 'pi.cjs'), JSON.stringify(payload)],
        { cwd, env, encoding: 'utf8', timeout: 10_000 });
    } else {
      const groups = hooks?.[native] || [];
      const expectedCommand = hookCommand(name, entry, dir, target);
      const launcher = groups.flatMap(group => group.hooks || [group]).find(hook => hook?.command === expectedCommand);
      if (!launcher) return { ok: false, reason: `no registered tool hook in ${entry.config}` };
      let command = launcher.command;
      if (tools) {
        // Bind the local probe only; the exact registered command and its native approval are unchanged.
        const prefix = verifiedPrefix(name);
        const i = command.lastIndexOf(prefix);
        if (i < 0) return { ok: false, reason: 'cannot bind trusted Node to the registered launcher; no probe started' };
        command = command.slice(0, i) + verifiedPrefix(name, shellQuote(tools.node)) + command.slice(i + prefix.length);
      }
      result = run(tools?.shell || 'sh', ['-c', command], { cwd, env, input: JSON.stringify(payload), encoding: 'utf8', timeout: 10_000 });
    }
    if (result.status !== 0) return { ok: false, reason: `the hook probe exited ${result.status === null ? 'on a signal or timeout' : result.status}` };
    if (result.stderr) return { ok: false, reason: 'the hook wrote to stderr' };
    const stdout = result.stdout || '';
    const lines = fs.readdirSync(store).flatMap(file => fs.readFileSync(path.join(store, file), 'utf8').split('\n').filter(Boolean));
    if (lines.length !== 1) return { ok: false, reason: `expected one event, found ${lines.length}` };
    let event;
    try { event = JSON.parse(lines[0]); } catch { return { ok: false, reason: 'the hook did not record valid JSON' }; }
    const expected = entry.stdout || '';
    if (stdout !== expected) return { ok: false, reason: `the hook printed ${JSON.stringify(stdout.slice(0, 80))} where the harness expects ${JSON.stringify(expected)}` };
    if (!isTestToolEvent(event) || event.harness !== name) return { ok: false, reason: 'the event did not come out normalized' };
    if (probeRetainedCommand(event, entry, target, cwd)) return { ok: false, reason: 'the event kept the command text' };
    return { ok: true, event, stdout };
  } finally {
    fs.rmSync(store, { recursive: true, force: true });
  }
}

// Stage a definition in the source registry in memory. The caller commits it only after settings preflight.
function planHarnessDefinition(sourceRoot, name, { like, config, label }, scope = projectSettingsScope(sourceRoot)) {
  if (!HARNESS_NAME.test(name || '')) throw new Error('A harness name is lowercase letters, digits and hyphens, starting with a letter');
  const binding = scope.bind(path.resolve(sourceRoot, SOURCE_PATH, 'harnesses.json'));
  const { file, registry, fingerprint } = readRegistry(path.resolve(sourceRoot));
  binding.check();
  if (Object.hasOwn(registry.harnesses, name)) throw new Error(`Harness ${name} is already in the registry`);
  if (!Object.hasOwn(registry.harnesses, like)) throw new Error(`--like must name a known harness: ${Object.keys(registry.harnesses).join(', ')}`);
  const base = registry.harnesses[like];
  if (base.format === 'pi-extension') throw new Error('A Pi-style harness needs its own extension; add it to runtime/telemetry by hand');
  const layout = base.format === 'antigravity-hooks' ? 'config-dir' : 'installation';
  const entry = { ...structuredClone(base), label: label || name, config, layout,
    notes: [`Defined from ${like}'s hook format and not yet seen running: confirm with a real session and \`brainfab onboard ${name} --check\`.`] };
  validateConfigPath(config, '--config', name, entry);
  const configs = Object.values(registry.harnesses).map(other => other.config);
  assertDistinctConfig(config, configs, settingsParentSpellings(configs));
  registry.harnesses[name] = entry;
  if (Buffer.byteLength(`${JSON.stringify(registry, null, 2)}\n`) > MAX_REGISTRY_BYTES) {
    throw new Error(`Telemetry registry would exceed ${MAX_REGISTRY_BYTES} bytes: ${file}`);
  }
  return { file, registry, expected: fingerprint, binding };
}

function applyHarnessDefinition({ file, registry, expected, binding }, plan) {
  assertInitialSettings(plan);
  atomicJSON(file, registry, { expected, binding, readBytes: readRegistryBytes, beforeReplace: () => assertInitialSettings(plan) });
}

const CANONICAL = {
  'session.start': 'session start', prompt: 'prompts', tool: 'tool calls', toolOutcome: 'native tool outcomes', permission: 'permission prompts',
  'subagent.start': 'subagents', 'turn.end': 'turn end', 'turn.fail': 'failed turns', compact: 'compactions', 'session.end': 'session end',
};

function coverage(entry) {
  const kinds = new Set(Object.values(entry.events));
  const signal = promptSignal(entry, kinds);
  if (signal === 'invoke') kinds.add('prompt');
  if (entry.stopContinuations === true && !hasContinuationStop(entry)) kinds.delete('turn.end');
  if (kinds.has('compact.completed')) kinds.add('compact');
  if (kinds.has('tool.fail')) kinds.add('tool');
  if (kinds.has('tool') && hasToolOutcomeSignal(entry)) kinds.add('toolOutcome');
  const labels = { ...CANONICAL };
  if (entry.format === 'pi-extension') {
    delete labels['turn.end'];
    labels['run.start'] = 'run starts';
    labels['run.settled'] = 'settled runs (Pi 1.10.0+)';
    if (kinds.has('compact.failed')) labels['compact.failed'] = 'failed or aborted compaction boundaries';
  }
  if (entry.toolOutcome === 'isError') labels.toolOutcome = 'final reported tool status';
  if (signal === 'invoke' && entry.stopContinuations === true) labels.prompt = 'prompt proxy (when turn boundaries are known)';
  if (entry.separateSubagentSessions === true) {
    labels['subagent.start'] = 'child session starts';
    labels['session.end'] = 'root session shutdown';
    if (kinds.has('subagent.stop')) {
      labels['turn.end'] = kinds.has('turn.end') ? 'root and child turn ends' : 'child turn ends';
      kinds.add('turn.end');
    } else labels['turn.end'] = 'root turn ends';
  }
  const reports = Object.keys(labels).filter(kind => kinds.has(kind)).map(kind => labels[kind]);
  const missing = Object.keys(labels).filter(kind => !kinds.has(kind)).map(kind => labels[kind]);
  if (entry.separateSubagentSessions === true) missing.push('child session shutdown', 'per-parent subagent totals');
  return { reports, missing };
}

module.exports = { TELEMETRY_PATH, SOURCE_PATH, ANTIGRAVITY_NAME, unsupportedReason, readRegistry, resolveTargetDirectory, telemetryDir, hookCommand, planTelemetry, assertNoRetiredPinnedHooks, assertStagedRuntime, preflightOnboardRuntime, codexDeclarationNotice, applyTelemetry, probe, planHarnessDefinition, applyHarnessDefinition, coverage, verifiedCodexSources };
