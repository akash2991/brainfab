'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { METADATA_CAPTURE_POLICY, FULL_CAPTURE_POLICY } = require('../../runtime/langfuse/bootstrap.js');
const { readSettings, readProjectedSettings, planSettingsWrite, applySettingsWrite,
  assertInitialSettings, atomicJSON, projectSettingsScope, mergeOwnedEntries, mergeOwnedHookGroups } = require('./native-settings');
const { canonicalPath, isWithin } = require('./install-paths');

const RUNTIME_PATH = '.brainfab/observability';
const { LEGACY, upgradeTracing } = require('./legacy-names');
const RELEASE_RUNTIME = path.resolve(__dirname, '../../runtime/langfuse');
const LEGACY_PI_PACKAGE = 'npm:@langfuse/pi-observability-plugin@0.1.2';
const LEGACY_CLAUDE_PLUGIN = 'langfuse-observability@langfuse-observability';
const CLAUDE_HOOK_COMMAND = 'node "$HOME/.cache/brainfab/bootstrap/bootstrap-claude.cjs"';
// PreToolUse binds a subagent dispatch to its caller and marks a skill call;
// other tools are timed by PostToolUse and the transcript.
const { HOOK_EVENTS, HOOK_MATCHERS } = require('../../runtime/langfuse/claude.cjs');
const OLD_PI = /^npm:\s*@langfuse\/pi-observability-plugin(?:@|\s*$)/;
const MAX_LEGACY_PI_REMOVALS = 8;
const OLD_CLAUDE = /^langfuse-observability@/;
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const sourceOf = entry => typeof entry === 'string' ? entry : entry?.source;
const legacyPiSources = profile => (profile?.packages || []).map(sourceOf).filter(source => typeof source === 'string' && OLD_PI.test(source));

// Pi expands ~ using its home and opens relative profile paths from the subprocess cwd.
// Refuse spellings that would require implementing Pi's URL or Windows shell-path normalization.
function resolvePiProfile(target, home, override) {
  const ambiguous = () => new Error('Ambiguous PI_CODING_AGENT_DIR; use an absolute native path, ~/path, or a target-relative path');
  if (!path.isAbsolute(home)) throw ambiguous();
  if (!override) return path.join(home, '.pi/agent');
  if (typeof override !== 'string' || override.includes('\0') || /^file:/i.test(override)) throw ambiguous();
  if (override === '~') return path.resolve(home);
  if (override.startsWith('~/') || (process.platform === 'win32' && override.startsWith('~\\'))) {
    return path.resolve(path.join(home, override.slice(2)));
  }
  if (override.startsWith('~') || (process.platform === 'win32' && /^(?:[a-z]:(?![\\/])|[\\/](?![\\/]))/i.test(override))) throw ambiguous();
  return path.resolve(target, override);
}

function piEnvironment(agentDir) {
  const env = { ...process.env };
  if (process.platform === 'win32') for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PI_CODING_AGENT_DIR') delete env[key];
  }
  return { ...env, PI_CODING_AGENT_DIR: agentDir };
}

function validatePiSettings(settings) {
  for (const key of ['packages', 'extensions']) if (settings[key] !== undefined && !Array.isArray(settings[key])) throw new Error('Invalid Pi resource settings');
  if ((settings.packages || []).some(entry => typeof sourceOf(entry) !== 'string')) throw new Error('Invalid Pi package entry');
  if ((settings.extensions || []).some(value => typeof value !== 'string')) throw new Error('Invalid Pi extension entry');
  if ((settings.extensions || []).some(value => !value.startsWith('-') && value.includes('@langfuse/pi-observability-plugin'))) {
    throw new Error('A direct legacy Pi Langfuse extension conflicts with protected tracing. Disable it explicitly first.');
  }
}

function readPersonalPiProfile(target, file) {
  // Pi may create the profile. Use a fresh project binding without following directory symlinks.
  const scope = isWithin(target, file) ? projectSettingsScope(target) : null;
  const snapshot = readProjectedSettings(scope, null, file, null);
  if (snapshot.value) validatePiSettings(snapshot.value);
  return snapshot;
}

function verifyPersonalPiBootstrap(target, settings, bootstrap) {
  try {
    const snapshot = readPersonalPiProfile(target, settings.snapshots.globalPi.file);
    const current = snapshot.value;
    if (!current) throw new Error('Pi profile is missing');
    if (legacyPiSources(current).length) throw new Error('Legacy Pi package remains');
    // Pi stores local package paths relative to the user agent directory. Accept its usual
    // unfiltered form and an explicit exact inclusion; refuse ambiguous filters/duplicates.
    const matches = (current.packages || []).filter(entry => {
      const source = sourceOf(entry).trim();
      if (!source || /^(?:npm|git|github|https?|ssh|file|builtin):/i.test(source) || source.startsWith('~')) return false;
      return path.relative(bootstrap, path.resolve(settings.agentDir, source)) === '';
    });
    if (matches.length !== 1) throw new Error('Pi bootstrap declaration is missing or ambiguous');
    const [entry] = matches;
    if (typeof entry !== 'string') {
      const { autoload, extensions } = entry;
      const enabled = autoload === undefined || autoload === true;
      const includesBootstrap = extensions === undefined || (Array.isArray(extensions) && extensions.length === 1 &&
        ['bootstrap.js', '+bootstrap.js'].includes(extensions[0]));
      if (!enabled || !includesBootstrap) throw new Error('Enabled Pi bootstrap is not established');
    }
    return snapshot;
  } catch (cause) {
    throw new Error('Pi profile did not verify an enabled tracing bootstrap without the legacy exporter after package setup. Reconcile the profile and retry.', { cause });
  }
}

function assertSeparatePiProfile(profile, others, bootstrap = false) {
  const canonical = canonicalPath(profile).toLowerCase();
  const observe = file => {
    try { return fs.lstatSync(file, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const identity = observe(profile);
  for (const other of new Set(others)) {
    const canonicalOther = canonicalPath(other).toLowerCase();
    const observed = observe(other);
    // Both paths are files by role, even if one or both are absent today.
    // isWithin includes equality and compares whole path components.
    if (isWithin(canonical, canonicalOther) || isWithin(canonicalOther, canonical) ||
        (identity?.isFile() && identity.ino !== 0n && observed?.isFile() && identity.dev === observed.dev && identity.ino === observed.ino)) {
      throw new Error(`Pi ${bootstrap ? 'bootstrap' : 'personal'} profile settings overlap another tracing or project settings role. Choose a separate PI_CODING_AGENT_DIR.`);
    }
  }
}

// Lexically local profiles are bound by projectSettingsScope, which rejects symlink
// parents. An apparently external profile must not bypass that same managed-file
// preflight through an alternate path to the target. Refuse the alias instead of
// silently changing the profile path passed to Pi (which resolves package paths there).
function assertPiProfileScope(target, agentDir) {
  if (isWithin(target, agentDir)) return;
  const physicalTarget = canonicalPath(target);
  const physicalProfile = canonicalPath(agentDir); // Resolve existing ancestors, retaining absent suffixes.
  const refuse = () => {
    throw new Error('PI_CODING_AGENT_DIR reaches the target checkout through an alias. Use a path inside the canonical target or a separate external Pi profile. No files were changed.');
  };
  if (isWithin(physicalTarget, physicalProfile)) refuse();
  // Some filesystems can preserve an alternate spelling in realpath. Check directory
  // identity too, without treating a distinct sibling on a case-sensitive volume as local.
  const root = fs.lstatSync(physicalTarget, { bigint: true });
  for (let dir = physicalProfile; ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory() && root.ino !== 0n && stat.dev === root.dev && stat.ino === root.ino) refuse();
    if (path.dirname(dir) === dir) break;
  }
}

// Bind the resolved directory and its ancestor identities separately from settings
// bytes. A missing suffix is evidence too: only authorized creation can advance it.
function observePiProfilePlacement(agentDir) {
  const resolved = canonicalPath(agentDir);
  const chain = [];
  for (let dir = resolved; ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.ino === 0n)) throw new Error('Could not verify Pi profile directory identity');
    chain.push(stat ? `${stat.dev}:${stat.ino}` : null);
    if (path.dirname(dir) === dir) break;
  }
  return { resolved, chain };
}

function verifyPiProfilePlacement(agentDir, expected, allowCreation = false) {
  let observed, cause;
  try { observed = observePiProfilePlacement(agentDir); }
  catch (error) { cause = error; }
  if (!observed || !expected || observed.resolved !== expected.resolved || observed.chain.length !== expected.chain.length ||
      observed.chain.some((identity, i) => identity !== expected.chain[i] && !(allowCreation && expected.chain[i] === null))) {
    throw Object.assign(new Error('Pi profile placement changed or could not be verified. Check PI_CODING_AGENT_DIR and retry setup.', { cause }), { code: 'NATIVE_SETTINGS_CONFLICT' });
  }
  return observed;
}

function checkNativeSettings(target, options = {}, projected, scope = projectSettingsScope(target)) {
  const home = options.home || os.homedir();
  const agentDir = resolvePiProfile(target, home, options.agentDir || process.env.PI_CODING_AGENT_DIR);
  const claudeDir = options.claudeDir || process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const byFile = new Map();
  const snapshot = file => {
    if (!byFile.has(file)) byFile.set(file, { ...readProjectedSettings(isWithin(target, file) ? scope : null, projected, file), file });
    return byFile.get(file);
  };
  const { globalPi: profile, globalClaude: userClaudeFile, ...projectRoles } = {
    pi: path.resolve(target, '.pi/settings.json'),
    claude: path.resolve(target, '.claude/settings.json'),
    local: path.resolve(target, '.claude/settings.local.json'),
    globalPi: path.resolve(agentDir, 'settings.json'),
    globalClaude: path.resolve(claudeDir, 'settings.json'),
  };
  // Plain setup must not write the selected personal Pi file through a project role.
  // Bootstrap additionally mutates that profile, so it must not overlap the user Claude input.
  assertSeparatePiProfile(profile, [
    ...Object.values(projectRoles), path.resolve(target, '.agents/hooks.json'), path.resolve(target, '.brainfab/tracing.json'),
    ...(options.settingsRolePaths ?? []), ...(projected?.keys() ?? []), ...(options.worktreeBootstrap ? [userClaudeFile] : []),
  ], options.worktreeBootstrap);
  assertPiProfileScope(target, agentDir);
  const profilePlacement = options.worktreeBootstrap ? observePiProfilePlacement(agentDir) : null;
  const snapshots = Object.fromEntries(Object.entries({ ...projectRoles, globalClaude: userClaudeFile, globalPi: profile }).map(([key, file]) => [key, snapshot(file)]));
  if (profilePlacement) verifyPiProfilePlacement(agentDir, profilePlacement);
  const { pi, claude, local, globalPi, globalClaude } = Object.fromEntries(
    Object.entries(snapshots).map(([key, { value }]) => [key, value]));
  if (pi.packages !== undefined && !Array.isArray(pi.packages)) throw new Error('Pi packages must be an array');
  for (const settings of [claude, local]) {
    for (const key of ['enabledPlugins', 'hooks']) if (settings[key] !== undefined && (!settings[key] || typeof settings[key] !== 'object' || Array.isArray(settings[key]))) throw new Error('Invalid Claude plugin/hook settings');
  }
  if (Object.entries(local.enabledPlugins || {}).some(([key, enabled]) => OLD_CLAUDE.test(key) && enabled === true)) {
    throw new Error('Legacy Claude Langfuse is enabled by a local override. Disable that exporter before tracing setup.');
  }
  for (const settings of [pi, globalPi]) validatePiSettings(settings);
  // Pi retains a personal package alongside an autoload:false project delta. Empty
  // delta lists are no overrides, so a project placeholder cannot prove suppression.
  if (!options.worktreeBootstrap && legacyPiSources(globalPi).length) {
    throw new Error('Cannot verify suppression of the legacy Pi Langfuse exporter from the selected user profile. Disable or remove it explicitly, use a clean profile, or opt into --worktree-bootstrap. No user settings were changed.');
  }
  for (const settings of [claude, local, globalClaude]) {
    for (const entries of Object.values(settings.hooks || {})) {
      if (!Array.isArray(entries)) throw new Error('Invalid native hook collection');
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) throw new Error('Invalid native hook handler');
        for (const hook of entry.hooks) if (typeof hook.command === 'string' && /langfuse_hook\.py/.test(hook.command)) {
          throw new Error('A legacy Python Langfuse hook conflicts with protected tracing. Remove it explicitly first.');
        }
      }
    }
  }
  return { pi, claude, local, globalPi, globalClaude, home, agentDir, profilePlacement, snapshots };
}

// Validate before asset pulls, dependency preparation or native registration.
// Existing refusal stays a refusal; choosing a policy never clears enabled:false.
function langfuseMarker(old, options) {
  if (options.captureMode !== undefined && !['metadata-only', 'full-content'].includes(options.captureMode)) {
    throw new Error('Invalid capture mode; expected metadata-only or full-content.');
  }
  if (old) {
    const expected = old.schema === 1 ? METADATA_CAPTURE_POLICY : old.schema === 2 ? FULL_CAPTURE_POLICY : null;
    if (!expected || typeof old.enabled !== 'boolean'
      || Object.entries(expected).some(([key, value]) => key !== 'enabled' && old[key] !== value)
      || Object.keys(old).some(key => !Object.hasOwn(expected, key) && key !== 'runtime')
      || (old.runtime !== undefined && ![RUNTIME_PATH, 'runtime/langfuse'].includes(old.runtime))) {
      throw new Error('Invalid or unsupported tracing marker; reconcile explicitly before setup (contents omitted).');
    }
  }
  const mode = options.captureMode || old?.captureMode || 'metadata-only';
  return { ...(mode === 'full-content' ? FULL_CAPTURE_POLICY : METADATA_CAPTURE_POLICY),
    enabled: old?.enabled !== false, runtime: old?.runtime || RUNTIME_PATH };
}

function planLangfuseMarker(target, options = {}) {
  const current = readSettings(path.join(target, '.brainfab/tracing.json'), null);
  // migration (FAC-102): a dry run sees the marker where an earlier install left it; a real pull has already moved it.
  const legacy = current === null ? readSettings(path.join(target, '.agent-brain/tracing.json'), null) : null;
  return langfuseMarker(current ?? (legacy && upgradeTracing(legacy)), options);
}

function preflightLangfuse(target, run = spawnSync, options = {}, plan = planLangfuseSettings(target, options), initialInputs = []) {
  // Verify original disk snapshots, not projected bytes of writes that have not happened yet.
  const revalidate = () => assertInitialSettings([...initialInputs, ...plan.inputs]);
  revalidate();
  for (const [command, label] of [['pi', 'Pi'], ['claude', 'Claude Code']]) {
    const result = run(command, ['--version'], { cwd: target, encoding: 'utf8', timeout: 10000,
      ...(command === 'pi' ? { env: piEnvironment(plan.settings.agentDir) } : {}) });
    if (result.error || result.status !== 0) throw new Error(`--langfuse requires ${label} on PATH. No brainfab files were changed.`);
    const version = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(result.stdout || '');
    const minimum = command === 'pi' ? [1, 3, 0] : [2, 1, 304];
    const actual = version && version.slice(1).map(Number);
    if (!actual || actual[0] < minimum[0] || (actual[0] === minimum[0] && (actual[1] < minimum[1] || (actual[1] === minimum[1] && actual[2] < minimum[2])))) {
      throw new Error(`Protected tracing requires ${label} ${minimum.join('.')} or newer. No brainfab files were changed.`);
    }
  }
  revalidate(); // Tool version checks may overlap a settings save.
  return plan;
}

function privateDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()) || (process.platform !== 'win32' && stat.mode & 0o077)) throw new Error('Unsafe private tracing cache');
  return dir;
}

function writeCacheBytes(file, bytes) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
  try { fs.chmodSync(temp, 0o600); fs.renameSync(temp, file); }
  catch (error) { fs.unlinkSync(temp); throw error; }
}

function prepareCache(target, settings, run, options) {
  // Only presence is needed here. The invoking release, not any installed project file,
  // supplies the cache location, dependency manifests, and bootstrap executable bytes.
  for (const file of ['package.json', 'package-lock.json', 'pi.js', 'claude.cjs', 'bootstrap.js', 'bootstrap-claude.cjs']) {
    const stat = fs.lstatSync(path.join(target, RUNTIME_PATH, file));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Brainfab tracing runtime is incomplete; pull updated assets before setup.');
  }
  const { dependencyCacheDir, LOCK_FINGERPRINT } = require('../../runtime/langfuse/dependencies.cjs');
  const releaseBytes = file => fs.readFileSync(path.join(RELEASE_RUNTIME, file));
  const manifests = new Map(['package.json', 'package-lock.json'].map(file => [file, releaseBytes(file)]));
  const bootstrapFiles = new Map(['bootstrap.js', 'bootstrap-claude.cjs', 'brainfab-trace.cjs'].map(file => [file, releaseBytes(file)]));
  const fingerprint = hash(manifests.get('package-lock.json'));
  if (fingerprint !== LOCK_FINGERPRINT) throw new Error('Invoking release dependency lock changed; retry with a stable brainfab release.');
  const cache = privateDir(options.dependencyRoot || dependencyCacheDir({ home: settings.home }));
  const readyFile = path.join(cache, 'brainfab-ready.json');
  const matchingManifests = () => {
    try {
      return [...manifests].every(([file, bytes]) => {
        const dest = path.join(cache, file), stat = fs.lstatSync(dest);
        return stat.isFile() && stat.size === bytes.length && fs.readFileSync(dest).equals(bytes);
      });
    } catch { return false; }
  };
  let ready;
  try { ready = JSON.parse(fs.readFileSync(readyFile, 'utf8')).fingerprint === fingerprint
    && matchingManifests() && fs.existsSync(path.join(cache, 'node_modules/@langfuse/otel/package.json')); } catch { ready = false; }
  if (!ready) {
    fs.rmSync(readyFile, { force: true });
    for (const [file, bytes] of manifests) writeCacheBytes(path.join(cache, file), bytes);
    const result = run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--omit=dev', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund'], { cwd: cache, encoding: 'utf8', timeout: 120000 });
    if (result.error || result.status !== 0) throw new Error('Brainfab files installed, but protected tracing dependencies failed. No native tracing registration was changed; retry setup.');
    if (!matchingManifests()) throw new Error('Tracing cache manifests changed during preparation; cache not marked ready.');
    atomicJSON(readyFile, { schema: 1, fingerprint }, { newMode: 0o600 });
  }
  const bootstrap = privateDir(path.join(settings.home, '.cache/brainfab/bootstrap'));
  for (const [file, bytes] of bootstrapFiles) {
    const dest = path.join(bootstrap, file);
    try { if (fs.lstatSync(dest).isSymbolicLink()) throw new Error('Unsafe bootstrap cache'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    writeCacheBytes(dest, bytes);
  }
  atomicJSON(path.join(bootstrap, 'package.json'), { name: 'brainfab-worktree-bootstrap', version: '1.0.0', private: true, pi: { extensions: ['./bootstrap.js'] } }, { newMode: 0o600 });
  return { cache, bootstrap };
}

function planLangfuseSettings(target, options = {}, projected, scope = projectSettingsScope(target)) {
  const settings = checkNativeSettings(target, options, projected, scope);
  const runtimeSource = '../.brainfab/observability';
  const packages = (settings.pi.packages || []).filter(entry => {
    const source = sourceOf(entry);
    return !(typeof source === 'string' && (OLD_PI.test(source) || source === runtimeSource || source === './.brainfab/observability'
      || LEGACY.piObservabilityPackages.includes(source)));
  });
  const extension = '../.brainfab/observability/pi.js';
  const extensions = mergeOwnedEntries(settings.pi.extensions || [], value => value === extension || value === './.brainfab/observability/pi.js'
    || LEGACY.piObservabilityExtensions.includes(value), extension);
  // Register a native extension file, not the SDK package directory: Pi's
  // local-package resolver otherwise installs SDK dependencies at startup.
  const pi = { ...settings.pi, packages, extensions };
  const disabled = { ...settings.claude.enabledPlugins, [LEGACY_CLAUDE_PLUGIN]: false };
  for (const key of [...Object.keys(settings.globalClaude.enabledPlugins || {}), ...Object.keys(disabled)]) if (OLD_CLAUDE.test(key)) disabled[key] = false;
  const hooks = structuredClone(settings.claude.hooks || {});
  for (const event of HOOK_EVENTS) {
    hooks[event] = mergeOwnedHookGroups(hooks[event] || [], hook => hook.command === CLAUDE_HOOK_COMMAND || hook.command === LEGACY.claudeTracingHook, {
      ...(HOOK_MATCHERS[event] ? { matcher: HOOK_MATCHERS[event] } : {}),
      hooks: [{ type: 'command', command: CLAUDE_HOOK_COMMAND, timeout: event === 'SessionEnd' ? 10 : 8 }],
    });
  }
  const claude = { ...settings.claude, enabledPlugins: disabled, hooks };
  const file = path.resolve(target, '.brainfab/tracing.json');
  const before = readProjectedSettings(scope, projected, file, null);
  const markerPolicy = langfuseMarker(before.value, options);
  const inputs = [...scope.settingsInputs(projected), ...Object.values(settings.snapshots)
    .map(({ file, fingerprint, binding }) => ({ file, expected: fingerprint, binding }))];
  const writes = [
    planSettingsWrite(settings.snapshots.pi.file, settings.snapshots.pi, pi),
    planSettingsWrite(settings.snapshots.claude.file, settings.snapshots.claude, claude),
    planSettingsWrite(file, before, markerPolicy),
  ].filter(Boolean);
  return { settings, markerPolicy, inputs, writes };
}

function installLangfuse(target, run = spawnSync, options = {}, plan = planLangfuseSettings(target, options)) {
  const { settings, markerPolicy, inputs, writes } = plan;
  const expected = new Map(inputs.map(input => [input.file, input]));
  let placement = settings.profilePlacement;
  if (options.worktreeBootstrap) {
    const { binding } = settings.snapshots.globalPi;
    // Earlier installer stages can create a shared project parent. The existing
    // project ledger must first prove any such creation; external paths cannot advance here.
    binding?.check();
    placement = verifyPiProfilePlacement(settings.agentDir, placement, !!binding);
  }
  const revalidate = () => {
    assertInitialSettings(expected.values());
    if (placement) verifyPiProfilePlacement(settings.agentDir, placement);
  };
  revalidate(); // Earlier installer stages have now applied their projected settings.
  const { bootstrap } = prepareCache(target, settings, run, options);
  revalidate(); // Cache preparation may overlap a new override, settings edit or refusal.
  // Do not activate new project tracing while the selected personal profile still has a legacy exporter.
  // Verify the explicit bootstrap first as well; a failure must not create an opt-in on a first setup.
  if (options.worktreeBootstrap) {
    const commandOptions = { cwd: target, encoding: 'utf8', timeout: 120000, env: piEnvironment(settings.agentDir) };
    const { globalPi, ...otherRoles } = settings.snapshots;
    const file = globalPi.file;
    const unaffected = [...expected.values()].filter(input => input.file !== file);
    const otherPaths = [...unaffected, ...Object.values(otherRoles)].map(input => input.file);
    const mutateProfile = (args, failure, readResult) => {
      assertSeparatePiProfile(file, otherPaths, true);
      revalidate();
      const result = run('pi', args, commandOptions);
      // Only the separate personal profile is expected to change. Do not adopt a project
      // consent or settings edit, and never restore stale bytes after a native command.
      assertInitialSettings(unaffected);
      if (result.error || result.status !== 0) throw new Error(failure);
      // Pi may create the previously absent suffix but must not replace or redirect
      // any existing ancestor. Check again after reading, before adopting the new bytes.
      const refreshedPlacement = verifyPiProfilePlacement(settings.agentDir, placement, true);
      const snapshot = readResult();
      placement = verifyPiProfilePlacement(settings.agentDir, refreshedPlacement);
      expected.set(file, { file, expected: snapshot.fingerprint, binding: snapshot.binding });
      revalidate();
      return snapshot.value;
    };
    let remaining = legacyPiSources(globalPi.value);
    for (let attempts = 0; remaining.length; attempts += 1) {
      if (attempts === MAX_LEGACY_PI_REMOVALS) throw new Error('Legacy Pi exporter removal reached its limit. Reconcile native Pi packages before retrying bootstrap setup.');
      const profile = mutateProfile(['remove', remaining[0]],
        'Legacy user-level Pi exporter removal failed before project tracing registration. Reconcile native Pi packages, then retry.',
        () => readPersonalPiProfile(target, file));
      // Pi may remove all configured versions of a package in one command. Use the
      // refreshed profile, and stop on a false success instead of repeatedly mutating it.
      const next = legacyPiSources(profile);
      if (next.length >= remaining.length) throw new Error('Legacy Pi exporter removal made no progress. Reconcile native Pi packages before retrying bootstrap setup.');
      remaining = next;
    }
    mutateProfile(['install', bootstrap],
      'The explicit user-level Pi bootstrap failed before project tracing registration. Retry --langfuse --worktree-bootstrap after native Pi reconciliation.',
      () => verifyPersonalPiBootstrap(target, settings, bootstrap));
  }
  for (const write of writes) {
    applySettingsWrite(write, { beforeReplace: revalidate });
    expected.set(write.file, { file: write.file, expected: write.fingerprint, binding: write.binding });
  }
  if (writes.length) revalidate();
  const policyNotice = markerPolicy.captureMode === 'full-content'
    ? 'Full-content consent: available prompt/response/tool JSON includes PII. Credential redaction is best effort, not a guarantee. Private durable content may retry after marker removal/downgrade; kill switches stop delivery. Limits and unavailable native fields apply.'
    : 'Metadata-only policy: new prompt/response/tool bodies are not captured. Previously consented content may still retry; kill switches stop delivery.';
  const bootstrapNotice = options.worktreeBootstrap
    ? 'Pi bootstrap: personal registration verified; project selection was not verified and project package settings can override or disable it. The direct project Pi adapter is separate. Known legacy user package removed if present.'
    : 'For old worktree bases without the adapter, explicitly add --worktree-bootstrap (changes native Pi user package registration).';
  return `Brainfab tracing: first-party Pi extension and Claude hooks registered; ${markerPolicy.enabled ? markerPolicy.captureMode : `disabled (configured ${markerPolicy.captureMode}; existing refusal preserved)`}.\n${policyNotice}\nKnown legacy project exporter declarations were reconciled; no credentials were copied.\n${bootstrapNotice}\nConfigure shared private credentials and restart both harnesses. Registration/transport acceptance is not proof of Langfuse ingestion.\nDisable both adapters for a run with BRAINFAB_TRACING_ENABLED=false.`;
}

module.exports = { RUNTIME_PATH, LEGACY_PI_PACKAGE, LEGACY_CLAUDE_PLUGIN, CLAUDE_HOOK_COMMAND, HOOK_EVENTS, checkNativeSettings, planLangfuseMarker, planLangfuseSettings, preflightLangfuse, installLangfuse };
