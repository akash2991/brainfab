'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildBrainfab } = require('./build-brainfab');
const { lstatIfPresent, isWithin, canonicalPath, validateManagedRelPath,
  TELEMETRY_REGISTRY_PATH, telemetryRegistryRecovery } = require('./install-paths');
const { nativePersona } = require('./persona-tools');
const { planArtifactSyncSettings, applyArtifactSyncSettings } = require('./artifact-sync-settings');
const { assertInitialSettings, projectSettingsScope } = require('./native-settings');
const { tracingRegistered, TRACING_NOTICE } = require('./tracing-retired');
const { migrateProjectState, upgradeState, LEGACY_STATE_DIR, upgradeProjectSection, legacyGuardOnPath, guardPathNotice } = require('./legacy-names');
const { parseVersion, readBrainfabVersion, sectionsBetween, formatSections, describeDrift } = require('./brainfab-version');

const STATE_DIR = '.brainfab';
const STATE_PATH = '.brainfab/install-state.json';
const STATE_SCHEMA = 2; // 1 was the pre-7.0.0 agent-brain layout; legacy-names upgrades it on read (FAC-102).
const CHANGELOG_PATH = '.brainfab/CHANGELOG.md';
const HASH_RE = /^[a-f0-9]{64}$/;
const VALID_MODES = new Set(['0644', '0755']);

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

const validateRelPath = validateManagedRelPath;

function modeOf(stat) {
  return (stat.mode & 0o111) ? '0755' : '0644';
}

function fileInfo(abs) {
  const st = fs.lstatSync(abs);
  if (!st.isFile()) throw new Error(`not a regular file: ${abs}`);
  const content = fs.readFileSync(abs);
  return { sha256: sha256Buffer(content), mode: modeOf(st), content };
}

function sameInfo(a, b) {
  return a && b && a.sha256 === b.sha256 && a.mode === b.mode;
}

function checkPathComponents(targetRoot, rel) {
  const parts = rel.split('/');
  let cur = targetRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    const st = lstatIfPresent(cur);
    if (!st) continue;
    if (!st.isDirectory()) throw new Error(`path component is not a directory: ${cur}`);
  }
}

function checkStateLocation(targetRoot) {
  const dir = path.join(targetRoot, STATE_DIR);
  const st = lstatIfPresent(dir);
  if (st) {
    if (!st.isDirectory()) throw new Error(`state directory is not a directory: ${dir}`);
  }
}

// `stateDir` is the old folder only while a pull plans the move out of it (FAC-102); the result always uses the new paths.
function readState(targetRoot, stateDir = STATE_DIR) {
  checkStateLocation(targetRoot);
  const statePath = `${stateDir}/install-state.json`;
  const stateAbs = path.join(targetRoot, statePath);
  const st = lstatIfPresent(stateAbs);
  if (!st) return { files: new Map(), present: false, version: null };
  checkPathComponents(targetRoot, statePath);
  if (!st.isFile()) throw new Error(`state file is not a regular file: ${stateAbs}`);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(stateAbs, 'utf8'));
    if (parsed && parsed.schema === 1) parsed = upgradeState(parsed); // migration: pre-7.0.0 state
  } catch (err) {
    throw new Error(`invalid ${statePath}: ${err.message}`);
  }
  if (!parsed || parsed.schema !== STATE_SCHEMA || !Array.isArray(parsed.files)) {
    throw new Error(`invalid ${STATE_PATH}: expected schema ${STATE_SCHEMA} with files array`);
  }
  const files = new Map();
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== 'object') throw new Error(`invalid ${STATE_PATH}: malformed file entry`);
    const rel = validateRelPath(entry.path, 'state path');
    if (files.has(rel)) throw new Error(`invalid ${STATE_PATH}: duplicate path ${rel}`);
    if (typeof entry.sha256 !== 'string' || !HASH_RE.test(entry.sha256)) throw new Error(`invalid ${STATE_PATH}: malformed hash for ${rel}`);
    if (!VALID_MODES.has(entry.mode)) throw new Error(`invalid ${STATE_PATH}: malformed mode for ${rel}`);
    if (entry.owned !== undefined && (typeof entry.owned !== 'string' || !HASH_RE.test(entry.owned))) throw new Error(`invalid ${STATE_PATH}: malformed owned hash for ${rel}`);
    files.set(rel, { sha256: entry.sha256, mode: entry.mode, ...(entry.owned ? { owned: entry.owned } : {}) });
  }
  // Installs made before brainfab was versioned carry no `brainfab`; that is not an error.
  let version = null;
  if (parsed.brainfab !== undefined) {
    version = parsed.brainfab && parsed.brainfab.version;
    if (!parseVersion(version)) throw new Error(`invalid ${STATE_PATH}: brainfab.version is not semver X.Y.Z`);
  }
  return { files, present: true, version };
}

function writeStateAtomic(targetRoot, files, version) {
  const entries = [...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([rel, info]) => ({ path: rel, sha256: info.sha256, mode: info.mode, ...(info.owned ? { owned: info.owned } : {}) }));
  const state = { schema: STATE_SCHEMA, brainfab: { version }, files: entries };
  const content = `${JSON.stringify(state, null, 2)}\n`;
  checkStateLocation(targetRoot);
  const dir = path.join(targetRoot, STATE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = path.join(targetRoot, STATE_PATH);
  const tmp = path.join(dir, `.install-state.json.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmp, content, { mode: 0o644 });
  fs.renameSync(tmp, finalPath);
}

// What going back from the installed version to `toVersion` takes away, read from the
// installed changelog. Only a copy that still matches its recorded hash is evidence;
// an edited or missing one is reported as such, never quoted.
function downgradeRange(targetRoot, state, toVersion) {
  const recorded = state.files.get(CHANGELOG_PATH);
  let current = null;
  try {
    checkPathComponents(targetRoot, CHANGELOG_PATH);
    if (lstatIfPresent(path.join(targetRoot, CHANGELOG_PATH))) current = fileInfo(path.join(targetRoot, CHANGELOG_PATH));
  } catch { /* not a regular file: unverified */ }
  if (!recorded || !current || current.sha256 !== recorded.sha256) {
    return { sections: [], note: `cannot list what this downgrade removes: ${CHANGELOG_PATH} is missing or was edited since the install` };
  }
  return { sections: sectionsBetween(current.content.toString('utf8'), toVersion, state.version), note: null };
}

function walkFiles(root) {
  const out = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(abs);
      else throw new Error(`build output contains nonregular file: ${abs}`);
    }
  }
  walk(root);
  return out;
}

function collectBuildFiles(buildRoot) {
  const files = new Map();
  // Native discovery, not folder presence, decides where a copy is needed.
  // Pi, Codex, Gemini and Hermes share .agents/skills. Claude uses its own
  // skill directory. Personas have separate discovery rules; see
  // docs/harness-layout.md before changing either list.
  const skillHosts = ['.agents', '.claude'];
  const personaHosts = ['.agents', '.claude', '.gemini', '.pi'];
  function add(rel, info) {
    validateRelPath(rel, 'install path');
    if (files.has(rel)) throw new Error(`duplicate install path: ${rel}`);
    files.set(rel, { ...info });
  }
  function relocateSharedLinks(relative, info) {
    if (!relative.endsWith('.md')) return info;
    const content = Buffer.from(info.content.toString('utf8').replace(
      /(?<![\w./-])((?:\.\.\/)+)(references|templates)\//g,
      (link, parents, folder) => {
        // Add the tool-directory level only for links to repo-root assets.
        // A skill's own references/ and templates/ remain next to that skill.
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relative), parents, folder));
        return resolved === folder ? `../${link}` : link;
      }
    ));
    return { ...info, content, sha256: sha256Buffer(content) };
  }
  // A harness that reads `tools:` as its own allowlist gets native tool names.
  function nativeCopy(host, info) {
    const harness = { '.claude': 'claude', '.gemini': 'gemini', '.pi': 'pi' }[host];
    if (!harness) return info;
    const content = Buffer.from(nativePersona(info.content.toString('utf8'), harness));
    return { ...info, content, sha256: sha256Buffer(content) };
  }
  function route(text, host) {
    const skillHost = host === '.claude' ? '.claude' : '.agents';
    return text.replace(/(?<![\w./-])skills\//g, `${skillHost}/skills/`)
      .replace(/(?<![\w./-])agents\//g, `${host}/agents/`);
  }
  for (const abs of walkFiles(buildRoot)) {
    const relative = toPosix(path.relative(buildRoot, abs));
    if (relative === 'README.md') continue;
    validateRelPath(relative, 'build path');
    const info = { ...fileInfo(abs), abs };
    // A project's root CHANGELOG.md is its own; brainfab's sits with the install state.
    if (relative === 'CHANGELOG.md') {
      add(CHANGELOG_PATH, info);
      continue;
    }
    if (relative.startsWith('runtime/langfuse/')) {
      add(`.brainfab/observability/${relative.slice('runtime/langfuse/'.length)}`, info);
      continue;
    }
    if (relative.startsWith('runtime/guard/')) {
      add(`.brainfab/guard/${relative.slice('runtime/guard/'.length)}`, info);
      continue;
    }
    if (relative.startsWith('runtime/telemetry/')) {
      add(`.brainfab/telemetry/${relative.slice('runtime/telemetry/'.length)}`, info);
      continue;
    }
    if (relative.startsWith('skills/')) {
      for (const host of skillHosts) add(`${host}/${relative}`, relocateSharedLinks(relative, info));
      continue;
    }
    if (relative.startsWith('agents/')) {
      for (const host of personaHosts) add(`${host}/${relative}`, nativeCopy(host, relocateSharedLinks(relative, info)));
      continue;
    }
    let host;
    if (relative === 'AGENTS.md' || relative.startsWith('commands/')) host = '.agents';
    else if (/^\.(claude|gemini|pi|codex)\/(commands|prompts)\//.test(relative)) {
      host = relative.split('/')[0];
      if (host === '.codex') host = '.agents';
    }
    if (host) {
      info.content = Buffer.from(route(info.content.toString('utf8'), host));
      info.sha256 = sha256Buffer(info.content);
    }
    add(relative, info);
  }
  return files;
}

function assertExistingTarget(targetRoot) {
  const st = lstatIfPresent(targetRoot);
  if (!st) throw new Error(`target does not exist: ${targetRoot}`);
  if (!st.isDirectory()) throw new Error(`target is not a directory: ${targetRoot}`);
}

function assertSafeSourceTarget(source, target, isBundledSource) {
  // A normal npm install nests this package in the consumer. Managed paths
  // (including paths read from state) cannot enter node_modules, and writes
  // reject symlink path components. Only allow the exact canonical npm layout.
  if (isBundledSource && source === path.join(target, 'node_modules', 'brainfab')) return;
  if (isWithin(source, target) || isWithin(target, source)) {
    throw new Error(`refusing to install with overlapping source and target: source=${source} target=${target}`);
  }
}

// Only this section belongs to the consuming project. All other instructions
// come from brainfab. Refuse an ambiguous document rather than guessing.
function projectSection(text) {
  const headings = [...text.matchAll(/^## This project[ \t]*\r?$/gm)];
  if (headings.length !== 1) throw new Error('AGENTS.md must contain exactly one "## This project" heading');
  const start = headings[0].index;
  const remainder = text.slice(start + headings[0][0].length);
  const next = remainder.search(/^## /m);
  return { start, end: next === -1 ? text.length : start + headings[0][0].length + next };
}

// The part of a merged file that is brainfab's, by the same boundaries the merge uses:
// AGENTS.md without its "## This project" section, models.json without its artifacts list.
// Its hash is recorded at install, so status can tell a project's own edit from one a pull overwrites.
const PROJECT_PARTS = { 'AGENTS.md': 'its "## This project" section', 'models.json': 'its artifacts' };
function brainfabOwnedHash(rel, content) {
  const text = content.toString('utf8');
  if (rel === 'AGENTS.md') {
    const own = projectSection(text);
    return sha256Buffer(Buffer.from(`${text.slice(0, own.start)}\0${text.slice(own.end)}`));
  }
  const models = JSON.parse(text);
  if (!models || typeof models !== 'object' || Array.isArray(models)) throw new Error('models.json is not an object');
  // A pull keeps artifacts only when it is a list; missing or anything else, the pull replaces it,
  // so "is a list" is itself part of what brainfab installed.
  const kept = Array.isArray(models.artifacts);
  if (kept) delete models.artifacts;
  return sha256Buffer(Buffer.from(JSON.stringify([kept, models])));
}

function mergeProjectAgents(incoming, existing) {
  const section = projectSection;
  const source = section(incoming);
  const project = section(existing);
  // FAC-102: the template's own lines naming the pre-7.0.0 commands become the new ones; nothing else changes.
  return incoming.slice(0, source.start) + upgradeProjectSection(existing.slice(project.start, project.end)) + incoming.slice(source.end);
}

// models.json comes from brainfab, except its artifacts: those are the project's own map (documentation W12).
function mergeProjectModels(incoming, existing) {
  let mine;
  try { mine = JSON.parse(existing); } catch { throw new Error('models.json is not valid JSON; fix it or remove it'); }
  const models = JSON.parse(incoming);
  if (!mine || !Array.isArray(mine.artifacts) || JSON.stringify(mine.artifacts) === JSON.stringify(models.artifacts)) return incoming;
  models.artifacts = mine.artifacts;
  return `${JSON.stringify(models, null, 2)}\n`;
}

function planInstall(sourceRoot, targetRoot, buildRoot, installed, isBundledSource = false) {
  assertExistingTarget(targetRoot);
  assertSafeSourceTarget(canonicalPath(sourceRoot), canonicalPath(targetRoot), isBundledSource);
  const desired = collectBuildFiles(buildRoot);
  const state = installed ?? readState(targetRoot);
  const conflicts = [];
  const writes = [];
  const adopts = [];
  const prunes = [];
  const unchanged = [];
  const nextState = new Map();

  for (const [rel, desiredInfo] of desired) {
    nextState.set(rel, { sha256: desiredInfo.sha256, mode: desiredInfo.mode });
    let existing = null;
    const destAbs = path.join(targetRoot, rel);
    try {
      checkPathComponents(targetRoot, rel);
      if (lstatIfPresent(destAbs)) existing = fileInfo(destAbs);
    } catch (err) {
      conflicts.push(`${rel}: ${err.message}`);
      continue;
    }
    if (rel === 'AGENTS.md' && existing) {
      try {
        let merged = mergeProjectAgents(desiredInfo.content.toString('utf8'), existing.content.toString('utf8'));
        // Keep project instructions, but repair exact references to brainfab files
        // whose old root copies are no longer installed. Do not rewrite custom
        // project paths or arbitrary uses of the words skills/agents.
        for (const installed of desired.keys()) {
          if (!/^\.agents\/(skills|agents)\//.test(installed)) continue;
          const previous = installed.slice('.agents/'.length);
          const escaped = previous.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          merged = merged.replace(new RegExp(`(?<![\\w./-])${escaped}(?![\\w.-])`, 'g'), installed);
        }
        desiredInfo.content = Buffer.from(merged);
        desiredInfo.sha256 = sha256Buffer(desiredInfo.content);
        nextState.set(rel, { sha256: desiredInfo.sha256, mode: desiredInfo.mode });
      } catch (err) {
        conflicts.push(`${rel}: ${err.message}`);
        continue;
      }
    }
    // A models.json brainfab never installed is the project's own file: never parse it as brainfab config.
    if (rel === 'models.json' && existing && !state.files.has(rel) && !sameInfo(existing, desiredInfo)) {
      conflicts.push(`${rel}: an existing file brainfab did not install; move it aside, then pull`);
      continue;
    }
    if (rel === 'models.json' && existing) {
      try {
        desiredInfo.content = Buffer.from(mergeProjectModels(desiredInfo.content.toString('utf8'), existing.content.toString('utf8')));
        desiredInfo.sha256 = sha256Buffer(desiredInfo.content);
        nextState.set(rel, { sha256: desiredInfo.sha256, mode: desiredInfo.mode });
      } catch (err) {
        conflicts.push(`${rel}: ${err.message}`);
        continue;
      }
    }
    if (PROJECT_PARTS[rel]) nextState.get(rel).owned = brainfabOwnedHash(rel, desiredInfo.content);
    if (!sameInfo(existing, desiredInfo)) writes.push(rel);
    else if (!state.files.has(rel)) {
      // Adoption chmods in place; do not change an inode shared with another path.
      if (fs.lstatSync(destAbs).nlink > 1) conflicts.push(`${rel}: cannot adopt a hard-linked file`);
      else adopts.push(rel);
    }
    else unchanged.push(rel);
  }

  for (const rel of state.files.keys()) {
    if (desired.has(rel)) continue;
    const destAbs = path.join(targetRoot, rel);
    try {
      checkPathComponents(targetRoot, rel);
      if (!lstatIfPresent(destAbs)) continue;
      const current = fileInfo(destAbs); // Still refuse symlinks and nonregular paths.
      // The renamed review-models.json is pruned only as installed; an edited copy holds settings to carry over.
      if (rel === 'review-models.json' && !sameInfo(current, state.files.get(rel))) {
        conflicts.push(`${rel}: edited since it was installed; models.json replaces it and keeps only a project's own artifacts across pulls (the models come from brainfab). Delete it, then pull`);
        continue;
      }
      prunes.push(rel);
    } catch (err) {
      conflicts.push(`${rel}: ${err.message}`);
    }
  }

  const version = readBrainfabVersion(sourceRoot);
  const drift = describeDrift(state.version, version);
  // What an update brings, or what a downgrade takes away. A first or unversioned install has no baseline to compare.
  const changelog = desired.get(CHANGELOG_PATH).content.toString('utf8');
  const changes = drift.kind === 'downgrade' ? [] : state.version ? sectionsBetween(changelog, state.version, version) : [];
  const dropped = drift.kind === 'downgrade' ? downgradeRange(targetRoot, state, version) : { sections: [], note: null };
  return { desired, nextState, conflicts, writes, adopts, prunes, unchanged, version, installedVersion: state.version, drift, changes, dropped };
}

function chmodFromMode(abs, mode) {
  fs.chmodSync(abs, mode === '0755' ? 0o755 : 0o644);
}

// Mixed executable and non-executable assets cannot be installed on a fixed-mode mount.
// Sample each destination filesystem before writes or prunes, without creating managed dirs.
function preflightManagedModes(targetRoot, plan) {
  if (process.platform === 'win32') return; // Preserve the existing bytes-only verification on Windows.
  const checked = new Set();
  for (const rel of [...plan.writes, ...plan.adopts]) {
    let dir = path.dirname(path.join(targetRoot, rel));
    let stat = lstatIfPresent(dir);
    while (!stat && dir !== targetRoot) { dir = path.dirname(dir); stat = lstatIfPresent(dir); }
    if (!stat?.isDirectory()) throw Object.assign(new Error(`Cannot verify the managed destination directory: ${dir}`), { code: 'PULL_CONFLICT' });
    if (checked.has(stat.dev)) continue;
    const probe = path.join(dir, `.brainfab-mode-probe-${crypto.randomUUID()}.tmp`);
    let fd;
    try {
      fd = fs.openSync(probe, 'wx', 0o600);
      try {
        for (const [bits, expected] of [[0o755, '0755'], [0o644, '0644']]) {
          fs.fchmodSync(fd, bits);
          if (modeOf(fs.fstatSync(fd)) !== expected) throw new Error('Executable-bit class did not round-trip');
        }
      } finally {
        try { fs.closeSync(fd); } finally { fs.unlinkSync(probe); }
      }
      checked.add(stat.dev);
    } catch (cause) {
      throw Object.assign(new Error(`Cannot verify executable-bit support at ${dir}; use a checkout on a filesystem that preserves executable bits before retrying pull`, { cause }), { code: 'PULL_CONFLICT' });
    }
  }
}

function writeFileAtomic(destAbs, info) {
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  const tmp = path.join(path.dirname(destAbs), `.${path.basename(destAbs)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(tmp, info.content, { mode: info.mode === '0755' ? 0o755 : 0o644 });
  chmodFromMode(tmp, info.mode);
  fs.renameSync(tmp, destAbs);
  chmodFromMode(destAbs, info.mode);
}

function registryRecoveryBeforeStateWrite(targetRoot, installedFiles) {
  if (!telemetryRegistryRecovery(installedFiles)) return null;
  let observedHash;
  try {
    checkPathComponents(targetRoot, TELEMETRY_REGISTRY_PATH);
    observedHash = fileInfo(path.join(targetRoot, TELEMETRY_REGISTRY_PATH)).sha256;
  } catch { /* The recorded file could not be verified. */ }
  return telemetryRegistryRecovery(installedFiles, observedHash);
}

function applyPlan(targetRoot, plan, settingsScope, installedFiles) {
  for (const rel of plan.prunes) {
    checkPathComponents(targetRoot, rel);
    fs.unlinkSync(path.join(targetRoot, rel));
    // Remove only empty directories left by previously managed files, never
    // recursively remove a consumer directory or sweep up untracked content.
    let dir = path.dirname(path.join(targetRoot, rel));
    while (dir !== targetRoot && !settingsScope.tracksDirectory(dir)) {
      try { fs.rmdirSync(dir); }
      catch (err) { if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(err.code)) break; throw err; }
      dir = path.dirname(dir);
    }
  }
  for (const rel of plan.writes) {
    checkPathComponents(targetRoot, rel);
    const dest = path.join(targetRoot, rel);
    settingsScope.ensureManagedParents(dest);
    writeFileAtomic(dest, plan.desired.get(rel));
  }
  for (const rel of plan.adopts) {
    checkPathComponents(targetRoot, rel);
    const destAbs = path.join(targetRoot, rel);
    const st = fs.lstatSync(destAbs);
    if (!st.isFile() || st.nlink > 1) throw new Error(`cannot adopt a non-regular or hard-linked file: ${rel}`);
    chmodFromMode(destAbs, plan.desired.get(rel).mode);
  }
  settingsScope.ensureManagedParents(path.join(targetRoot, STATE_PATH));
  // Record only bytes observed in the checkout, including files classified as unchanged.
  for (const [rel, expected] of plan.nextState) {
    try {
      checkPathComponents(targetRoot, rel);
      const actual = fileInfo(path.join(targetRoot, rel));
      if (actual.sha256 === expected.sha256 && (process.platform === 'win32' || actual.mode === expected.mode)) continue;
    } catch { /* Missing, unsafe, or unreadable files cannot be attested. */ }
    // Any failed attestation could leave an already-written registry ahead of the old manifest.
    const recovery = registryRecoveryBeforeStateWrite(targetRoot, installedFiles);
    const action = recovery
      ? `Install state was not updated; earlier managed writes may remain. ${recovery}`
      : rel === TELEMETRY_REGISTRY_PATH ? 'Review the registry against the intended release before retrying pull.' : 'Retry pull.';
    throw Object.assign(new Error(`${rel}: managed file changed or could not be verified before writing install state. ${action}`), { code: 'PULL_CONFLICT' });
  }
  writeStateAtomic(targetRoot, plan.nextState, plan.version);
}

function formatPlan(plan, dryRun) {
  const lines = [plan.drift.line];
  if (plan.changes.length) lines.push(`changes since ${plan.installedVersion}:\n\n${formatSections(plan.changes)}\n`);
  if (plan.dropped.sections.length) lines.push(`this downgrade removes:\n\n${formatSections(plan.dropped.sections)}\n`);
  if (plan.dropped.note) lines.push(plan.dropped.note);
  if (plan.drift.kind === 'unversioned') lines.push(`changelog: ${CHANGELOG_PATH}`);
  lines.push(`${dryRun ? 'would install' : 'installed'} ${plan.nextState.size} managed file(s)`);
  if (plan.writes.length) lines.push(`write/update:\n${plan.writes.map(p => `  ${p}`).join('\n')}`);
  if (plan.adopts.length) lines.push(`adopt identical:\n${plan.adopts.map(p => `  ${p}`).join('\n')}`);
  if (plan.prunes.length) lines.push(`prune retired:\n${plan.prunes.map(p => `  ${p}`).join('\n')}`);
  lines.push('AGENTS.md: preserve the existing "## This project" section; replace shared instructions');
  lines.push('models.json: preserve the project\'s artifacts; replace the models');
  if (plan.settings && plan.settings.length) lines.push(`${dryRun ? 'would register' : 'registered'} the artifact sync hook in: ${plan.settings.map(w => w.rel).join(', ')}`);
  if (!plan.writes.length && !plan.adopts.length && !plan.prunes.length) lines.push('already up to date');
  return lines.join('\n');
}

function formatConflicts(conflicts) {
  return [
    'brainfab pull refused because these paths need reconciliation:',
    ...conflicts.map(c => `  - ${c}`),
    '',
    'Fix the unsafe paths or identify the project-specific section in AGENTS.md, then retry the pull. No files were changed.'
  ].join('\n');
}

function pullInstall(options = {}) {
  const sourceRoot = canonicalPath(options.sourceRoot || path.resolve(__dirname, '..', '..'));
  const targetRoot = canonicalPath(options.target || process.cwd());
  const dryRun = !!options.dryRun;
  assertExistingTarget(targetRoot);
  assertSafeSourceTarget(sourceRoot, targetRoot, options.sourceRoot === undefined);
  // The move out of the pre-7.0.0 folder (FAC-102) comes first, so every step below sees the new layout. A pull that
  // refuses before it writes a file puts the old folder back as it was; a dry run only reads it.
  const migration = migrateProjectState(targetRoot, { dryRun: true });
  if (migration.action === 'conflict') {
    const err = new Error(formatConflicts([migration.message]));
    err.code = 'PULL_CONFLICT';
    throw err;
  }
  const moved = !dryRun && migration.action === 'moved' ? migrateProjectState(targetRoot) : null;
  let written = false;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brainfab-build-'));
  try {
    const settingsScope = projectSettingsScope(targetRoot);
    options.checkSettings?.(targetRoot, settingsScope);
    const buildDir = path.join(tmp, 'build');
    buildBrainfab({ root: sourceRoot, out: buildDir });
    let settings, settingsConflict;
    try { settings = planArtifactSyncSettings(targetRoot, settingsScope); }
    catch (err) {
      if (err.code === 'NATIVE_SETTINGS_SIZE') throw err;
      settingsConflict = `artifact sync hook: ${err.message}`;
    }
    // Finish settings preflight (including native version subprocesses) before observing the
    // managed files. Version checks can overlap edits to previously unchanged files.
    const additionalSettings = settingsConflict ? undefined : options.planAdditionalSettings?.(targetRoot, settings, settingsScope);
    // FAC-102: a dry run reads the install where it still is, in the pre-7.0.0 folder.
    const stateDir = dryRun && migration.action === 'moved' ? LEGACY_STATE_DIR : STATE_DIR;
    const installed = readState(targetRoot, stateDir);
    if (!settingsConflict) options.checkPriorInstall?.(targetRoot, installed, settingsScope, { stateDir });
    const plan = planInstall(sourceRoot, targetRoot, buildDir, installed, options.sourceRoot === undefined);
    plan.settings = settings;
    if (settingsConflict) plan.conflicts.push(settingsConflict);
    if (plan.conflicts.length) {
      const err = new Error(formatConflicts(plan.conflicts));
      err.code = 'PULL_CONFLICT';
      throw err;
    }
    options.checkStagedAssets?.(plan.desired, additionalSettings);
    for (const rel of new Set([...plan.desired.keys(), ...plan.prunes, STATE_PATH])) {
      settingsScope.checkManagedFile(path.join(targetRoot, rel));
    }
    const initialSettings = settingsScope.settingsInputs();
    assertInitialSettings(initialSettings);
    if (!dryRun) {
      preflightManagedModes(targetRoot, plan);
      assertInitialSettings(initialSettings);
      written = true;
      applyPlan(targetRoot, plan, settingsScope, installed.files);
      assertInitialSettings(initialSettings);
      applyArtifactSyncSettings(plan.settings);
      const applied = new Map(plan.settings.map(write => [write.file, write]));
      assertInitialSettings(settingsScope.settingsInputs(applied));
    }
    return { targetRoot, dryRun, plan, additionalSettings, settingsScope, migration, message: [formatMigration(migration, dryRun), formatPlan(plan, dryRun)].filter(Boolean).join('\n') };
  } catch (err) {
    if (moved && !written) moved.undo();
    throw err;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// FAC-102: what the move out of the pre-7.0.0 folder did, or would do.
function formatMigration(migration, dryRun) {
  if (migration.action === 'none') return '';
  const lines = [];
  if (migration.action === 'moved') {
    lines.push(`${dryRun ? 'would move' : 'moved'} ${LEGACY_STATE_DIR}/ to ${STATE_DIR}/ (agent-brain is now brainfab):`);
    for (const line of migration.moved) lines.push(`  ${line}`);
    if (!dryRun) lines.push('restart agent sessions running in this project: they may still hold the old hook paths');
  }
  if (migration.message) lines.push(migration.message);
  return lines.join('\n');
}

// Read-only: what is installed, how far it is from brainfab this command came from, and what was edited since.
function installStatus(options = {}) {
  const sourceRoot = canonicalPath(options.sourceRoot || path.resolve(__dirname, '..', '..'));
  const targetRoot = canonicalPath(options.target || process.cwd());
  assertExistingTarget(targetRoot);
  const available = readBrainfabVersion(sourceRoot);
  const migration = migrateProjectState(targetRoot, { dryRun: true });
  if (migration.action === 'moved' || migration.action === 'conflict') {
    const legacy = migration.action === 'moved' ? readState(targetRoot, LEGACY_STATE_DIR) : { version: null };
    return { targetRoot, installed: legacy.version, available, behind: true, modified: [], merged: [], missing: [], migrationPending: true,
      message: `brainfab: ${legacy.version || 'an earlier version'} is installed under ${LEGACY_STATE_DIR}/\navailable: ${available}\n${migration.action === 'moved' ? `run the same CLI with pull to move it to ${STATE_DIR}/` : migration.message}` };
  }
  const state = readState(targetRoot);
  if (!state.present) {
    return { targetRoot, installed: null, available, behind: false, modified: [], merged: [], missing: [], message: `brainfab: not installed in ${targetRoot}\navailable: ${available}\nrun the same CLI with pull instead of status (omit --check)` };
  }
  const modified = [];
  const merged = [];
  const missing = [];
  let observedRegistryHash;
  for (const [rel, recorded] of state.files) {
    const abs = path.join(targetRoot, rel);
    let current = null;
    try {
      checkPathComponents(targetRoot, rel);
      if (lstatIfPresent(abs)) current = fileInfo(abs);
    } catch {
      modified.push(rel);
      continue;
    }
    if (rel === TELEMETRY_REGISTRY_PATH) observedRegistryHash = current?.sha256;
    if (!current) missing.push(rel);
    else if (!sameInfo(current, recorded)) {
      // A merged file passes only when brainfab's part and the mode are exactly as installed.
      let ownOnly = false;
      if (PROJECT_PARTS[rel] && recorded.owned && current.mode === recorded.mode) {
        try { ownOnly = brainfabOwnedHash(rel, current.content) === recorded.owned; } catch { /* a pull would refuse or replace it */ }
      }
      (ownOnly ? merged : modified).push(rel);
    }
  }
  const drift = describeDrift(state.version, available);
  const behind = ['unversioned', 'major', 'minor', 'patch'].includes(drift.kind);
  const changes = behind && state.version ? sectionsBetween(fs.readFileSync(path.join(sourceRoot, 'CHANGELOG.md'), 'utf8'), state.version, available) : [];
  const registryRecovery = telemetryRegistryRecovery(state.files, observedRegistryHash);
  const lines = [
    `installed: ${state.version || 'unversioned (installed before brainfab had versions)'}`,
    `available: ${available}`
  ];
  if (drift.kind === 'same') lines.push(registryRecovery ? 'installed version matches, but telemetry registry needs recovery' : 'up to date');
  else if (drift.kind === 'downgrade') lines.push(`the install is newer than brainfab this command came from${registryRecovery ? '' : '; a pull would downgrade it'}`);
  else lines.push(`behind: ${drift.kind === 'unversioned' ? 'by an unknown amount' : `a ${drift.kind} update`}${registryRecovery ? '' : '; run the same CLI with pull instead of status (omit --check) to update'}`);
  const dropped = drift.kind === 'downgrade' ? downgradeRange(targetRoot, state, available) : { sections: [], note: null };
  if (dropped.sections.length) lines.push(`\nthe downgrade would remove:\n\n${formatSections(dropped.sections)}`);
  if (dropped.note) lines.push(dropped.note);
  if (changes.length) lines.push(`\nchanges since ${state.version}:\n\n${formatSections(changes)}`);
  const automatic = paths => registryRecovery ? paths.filter(rel => rel !== TELEMETRY_REGISTRY_PATH) : paths;
  const replaceable = automatic(modified), restorable = automatic(missing);
  const repairFirst = registryRecovery ? 'restore the telemetry registry before pulling' : null;
  if (replaceable.length) lines.push(`\nedited since install (${repairFirst || 'a pull replaces these'}):\n${replaceable.map(p => `  ${p}`).join('\n')}`);
  if (merged.length) lines.push(`\nthe project's own part changed since install (a pull keeps it):\n${merged.map(p => `  ${p}: ${PROJECT_PARTS[p]}`).join('\n')}`);
  if (restorable.length) lines.push(`\nmissing since install (${repairFirst || 'a pull restores these'}):\n${restorable.map(p => `  ${p}`).join('\n')}`);
  if (registryRecovery) lines.push(`\nThe telemetry registry does not match recorded install state. ${registryRecovery}`);
  if (migration.action === 'db-pending') lines.push(`\n${migration.message}`);
  // FAC-143: Langfuse tracing of agent sessions is retired; --check fails until a pull removes its registration.
  const tracingPending = tracingRegistered(targetRoot);
  if (tracingPending) lines.push(TRACING_NOTICE);
  const staleGuardPath = legacyGuardOnPath();
  const guardPathPending = staleGuardPath.length > 0;
  if (guardPathPending) lines.push(guardPathNotice(staleGuardPath));
  return { targetRoot, installed: state.version, available, drift, behind, changes, dropped, modified, merged, missing, registryRecovery, tracingPending, guardPathPending, message: lines.join('\n') };
}

module.exports = {
  STATE_PATH,
  CHANGELOG_PATH,
  installStatus,
  pullInstall,
  planInstall,
  collectBuildFiles,
  readState,
  validateRelPath,
  formatConflicts,
  formatPlan,
  mergeProjectAgents,
  mergeProjectModels
};
