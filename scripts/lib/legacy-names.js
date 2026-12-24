'use strict';

// Migration code (FAC-102): the product was called agent-brain before 7.0.0 and is now brainfab.
// This is the only module that may spell the old names. Every old name below exists to find and move what an
// earlier install left behind, never to write it again. The whole module is removed in a major release after 7.x.

const fs = require('fs');
const path = require('path');

const STATE_DIR = '.brainfab';
const LEGACY_STATE_DIR = '.agent-brain'; // migration: the pre-7.0.0 project state folder
// The orchestrator's record can be open in live sessions. A pull never moves it; `orchestrator.js migrate-db` does,
// when no session is live. These are the record's files: the database, its WAL and shared-memory files, and the
// Claude settings the orchestrator writes beside it.
// Every file the orchestrator keeps beside its record (SQLite sidecars, launch settings, watch state, hook log, probe
// locks) is named after it, and stays with it: `orch migrate-db` moves them together.
const ORCHESTRATOR_RECORD = /^orchestrator\.db(?:[-.].*)?$/;

// Exact strings an earlier pull registered in native settings. A pull removes an entry only when it is exactly one of
// these, the same rule the installers use for their own current entries.
const LEGACY = Object.freeze({
  claudeGuardCommand: 'node "$CLAUDE_PROJECT_DIR/.agent-brain/guard/claude-hook.cjs" || exit 2',
  piGuardExtension: '../.agent-brain/guard/pi.cjs',
  agyGuardHook: 'agent-brain-branch-guard',
  agyArtifactSyncHook: 'agent-brain-artifact-sync',
  piObservabilityPackages: ['../.agent-brain/observability', './.agent-brain/observability'],
  piObservabilityExtensions: ['../.agent-brain/observability/pi.js', './.agent-brain/observability/pi.js'],
  claudeTracingHook: 'node "$HOME/.cache/agent-brain/bootstrap/bootstrap-claude.cjs"',
  guardBin: '.agent-brain/guard/bin',
  shimMarker: '# agent-brain-guard-shim',
  telemetryMarker: ': agent-brain-telemetry:', telemetryPath: '.agent-brain/telemetry/', agyTelemetryHook: 'agent-brain-telemetry',
  piTelemetryExtension: '../.agent-brain/telemetry/pi.cjs',
  bin: 'agent-brain',
});

// The /brain and /brain-status commands became /brainfab and /brainfab-status. The pull prunes these when a state
// lists them; they are accepted as state paths for that reason only.
const LEGACY_COMMAND_FILES = Object.freeze([
  '.claude/commands/brain.md', '.claude/commands/brain-status.md',
  '.pi/prompts/brain.md', '.pi/prompts/brain-status.md',
  '.codex/prompts/brain.md', '.codex/prompts/brain-status.md',
  '.gemini/commands/brain.toml', '.gemini/commands/brain-status.toml',
  'commands/brain.toml', 'commands/brain-status.toml',
]);

// Installed files whose names changed: a pre-7.0.0 state lists them (under the moved folder), and a pull prunes them.
const LEGACY_INSTALLED_FILES = Object.freeze(['.brainfab/observability/brain-trace.cjs']);

function lstatIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  const mode = fs.statSync(file).mode & 0o777;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

const renamePrefix = rel => (rel === LEGACY_STATE_DIR || rel.startsWith(`${LEGACY_STATE_DIR}/`))
  ? STATE_DIR + rel.slice(LEGACY_STATE_DIR.length) : rel;

// Schema 1 (`brain.version`, paths under .agent-brain/) to schema 2 (`brainfab.version`, paths under .brainfab/).
// A schema 2 state is returned as it is.
function upgradeState(state) {
  if (!state || typeof state !== 'object') throw new Error('install state: expected an object');
  if (state.schema === 2) return state;
  if (state.schema !== 1 || !Array.isArray(state.files)) throw new Error(`install state: unsupported schema ${state.schema}`);
  const { brain, ...rest } = state;
  return {
    ...rest,
    schema: 2,
    ...(brain ? { brainfab: brain } : {}),
    files: state.files.map(entry => (entry && typeof entry.path === 'string' ? { ...entry, path: renamePrefix(entry.path) } : entry)),
  };
}

// A telemetry hook command a pre-7.0.0 pull wrote, spelled as this release writes it, so that the installer
// recognizes it as its own and replaces it in place (Codex keys its approvals by position).
function upgradeTelemetryCommand(command) {
  if (typeof command !== 'string') return command;
  return command.replaceAll(LEGACY.telemetryMarker, ': brainfab-telemetry:').replaceAll(LEGACY.telemetryPath, `${STATE_DIR}/telemetry/`);
}

// Lines the template seeded into a project's "## This project" section that name the old commands. The project owns
// that section, so only these exact lines change, each to its successor.
const LEGACY_PROJECT_LINES = Object.freeze([
  ['- `/brain [persona] [request]` starts a session in a persona; `/brain-status` shows who is running what; `/orchestrator [request]` makes the session the project\'s orchestrator.',
    '- `/brainfab [persona] [request]` starts a session in a persona; `/brainfab-status` shows who is running what; `/orchestrator [request]` makes the session the project\'s orchestrator.'],
  ['- `/brain [persona] [request]` starts a session in a persona; `/brain-status` shows who is running what.',
    '- `/brainfab [persona] [request]` starts a session in a persona; `/brainfab-status` shows who is running what.'],
]);

function upgradeProjectSection(text) {
  return text.split(/(?<=\n)/).map(line => {
    const body = line.replace(/\r?\n$/, '');
    const hit = LEGACY_PROJECT_LINES.find(([old]) => old === body);
    return hit ? hit[1] + line.slice(body.length) : line;
  }).join('');
}

// Langfuse tracing registered before 7.0.0 points at the old folder and the old user-level bootstrap. Only a pull
// with --langfuse rewrites those registrations; until then nothing is traced.
function legacyTracingRegistered(targetRoot) {
  const needles = [LEGACY.claudeTracingHook, ...LEGACY.piObservabilityPackages, ...LEGACY.piObservabilityExtensions];
  return ['.claude/settings.json', '.pi/settings.json'].some(rel => {
    let text;
    try { text = fs.readFileSync(path.join(targetRoot, rel), 'utf8'); } catch { return false; }
    return needles.some(needle => text.includes(JSON.stringify(needle).slice(1, -1)));
  });
}

// Harnesses without native hooks reach the guard through `<project>/.agent-brain/guard/bin` first on PATH, set in a shell
// profile or harness config that a pull cannot see. After the move that folder is gone and git runs unguarded. Any
// such entry that no longer exists is the failure itself, whichever checkout it names or however it is spelled (a
// symlink, /tmp for /private/tmp); one that still exists (a dry run, a project not yet moved) is still guarded.
// Returns those entries, so the notice can say which checkout each one names.
function legacyGuardOnPath(env = process.env) {
  const tail = path.join(path.sep, LEGACY.guardBin);
  return String(env.PATH || '').split(path.delimiter).filter(entry => {
    if (!entry) return false;
    const full = path.resolve(entry);
    if (!full.endsWith(tail)) return false;
    try { return !fs.statSync(full).isDirectory(); } catch { return true; }
  });
}

const guardPathNotice = entries => `PATH lists ${entries.join(', ')}, which no longer exists: a pull moved ${LEGACY_STATE_DIR}/ to ${STATE_DIR}/, so change it to ${STATE_DIR}/guard/bin wherever it is set (shell profile, .envrc, harness config), or git and gh run there without the branch guard.`;

const TRACING_NOTICE = 'Langfuse tracing was registered before the rename and traces nothing until it is registered again: run `brainfab pull --langfuse` once on each machine that works on the project (it keeps the capture policy).';

function upgradeTracing(marker) {
  if (!marker || typeof marker !== 'object' || marker.runtime === undefined) return marker;
  return { ...marker, runtime: renamePrefix(marker.runtime) };
}

// Moves a project's .agent-brain/ to .brainfab/ and rewrites the paths recorded inside it.
// Returns { action, moved, kept, message }:
//   none        nothing to migrate
//   moved       migrated; `kept` lists orchestrator record files left in .agent-brain/ for `migrate-db`
//   db-pending  already migrated; only the orchestrator record is still in .agent-brain/
//   conflict    both folders hold state; nothing was changed
// With dryRun, reports what it would do and changes nothing.
function migrateProjectState(targetRoot, { dryRun = false } = {}) {
  const legacy = path.join(targetRoot, LEGACY_STATE_DIR);
  const current = path.join(targetRoot, STATE_DIR);
  const legacyStat = lstatIfPresent(legacy);
  if (!legacyStat) return { action: 'none', moved: [], kept: [] };
  if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
    throw new Error(`${LEGACY_STATE_DIR} is not a directory; move it aside, then pull`);
  }
  const entries = fs.readdirSync(legacy).sort();
  const kept = entries.filter(name => ORCHESTRATOR_RECORD.test(name));
  const moving = entries.filter(name => !ORCHESTRATOR_RECORD.test(name));
  const currentStat = lstatIfPresent(current);
  if (currentStat) {
    if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) throw new Error(`${STATE_DIR} is not a directory; move it aside, then pull`);
    if (moving.length === 0) {
      return { action: 'db-pending', moved: [], kept, message: orchestratorNote(kept) };
    }
    return {
      action: 'conflict', moved: [], kept,
      message: `both ${LEGACY_STATE_DIR}/ and ${STATE_DIR}/ exist; ${LEGACY_STATE_DIR}/ still holds ${moving.join(', ')}. `
        + `Keep the one that is current, move the other aside, then pull.`,
    };
  }
  const moved = moving.map(name => `${LEGACY_STATE_DIR}/${name} -> ${STATE_DIR}/${name}`);
  if (dryRun) return { action: 'moved', moved, kept, dryRun: true, message: kept.length ? orchestratorNote(kept) : undefined };

  // Read and upgrade the state before anything moves, so a file that does not parse refuses with the folder in place.
  const upgrades = [];
  for (const [name, upgrade] of [['install-state.json', upgradeState], ['tracing.json', upgradeTracing]]) {
    const file = path.join(legacy, name);
    if (!lstatIfPresent(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    upgrades.push([name, text, upgrade(JSON.parse(text))]);
  }
  const whole = kept.length === 0;
  if (whole) {
    fs.renameSync(legacy, current); // One atomic step when there is no live record to leave behind.
  } else {
    fs.mkdirSync(current, { mode: legacyStat.mode & 0o777 });
    for (const name of moving) fs.renameSync(path.join(legacy, name), path.join(current, name));
  }
  const originals = new Map();
  for (const [name, text, upgraded] of upgrades) {
    const file = path.join(current, name);
    originals.set(file, text);
    writeJsonAtomic(file, upgraded);
  }
  // Puts everything back as it was, for a pull that refuses after the move and before it writes a file.
  const undo = () => {
    for (const [file, text] of originals) fs.writeFileSync(file, text);
    if (whole) fs.renameSync(current, legacy);
    else {
      for (const name of moving) fs.renameSync(path.join(current, name), path.join(legacy, name));
      fs.rmdirSync(current);
    }
  };
  return { action: 'moved', moved, kept, undo, message: kept.length ? orchestratorNote(kept) : undefined };
}

function orchestratorNote(kept) {
  return `the orchestrator record (${kept.join(', ')}) stays in ${LEGACY_STATE_DIR}/ until no session is live; `
    + `then run: node .agents/skills/orchestrator/scripts/orchestrator.js migrate-db`;
}

// User-level paths (~/.cache, ~/.config, ~/.local/state, ~/.brainfab, <git common dir>/brainfab) are shared with
// projects still on an earlier version, so they are never moved. Each reader resolves its own path: the new one when it exists,
// otherwise the old one when that exists, otherwise the new one. That rule is inlined where installed code needs
// it, because runtime/ and skills/ files run without scripts/lib. This is the shared form for scripts/.
function userPath(current, legacy) {
  if (lstatIfPresent(current)) return current;
  if (legacy && lstatIfPresent(legacy)) return legacy; // migration: pre-7.0.0 location
  return current;
}

// The BRAIN_* variables became BRAINFAB_*. The new name wins; the old one is read, with one warning per name, until
// a major release after 7.x (FAC-128). `suffix` is the part after the prefix, e.g. 'TRACING_ENABLED'.
// User-settable variables whose old names still work through 7.x. AGENT_BRAIN_TELEMETRY* were the telemetry names.
const LEGACY_ENV_NAMES = Object.freeze({
  BRAIN_TRACING_ENABLED: 'BRAINFAB_TRACING_ENABLED', BRAIN_TRACE_STATE_DIR: 'BRAINFAB_TRACE_STATE_DIR',
  BRAIN_TRACE_HOOK_INLINE_MS: 'BRAINFAB_TRACE_HOOK_INLINE_MS', BRAIN_TRACE_HOOK_LIFETIME_MS: 'BRAINFAB_TRACE_HOOK_LIFETIME_MS',
  BRAIN_PR_MAX_LINES: 'BRAINFAB_PR_MAX_LINES', BRAIN_PR_MAX_FILES: 'BRAINFAB_PR_MAX_FILES',
  AGENT_BRAIN_TELEMETRY: 'BRAINFAB_TELEMETRY', AGENT_BRAIN_TELEMETRY_DIR: 'BRAINFAB_TELEMETRY_DIR',
});

// One line per old name that is set, for the CLI to print.
function legacyEnvWarnings(env = process.env) {
  return Object.entries(LEGACY_ENV_NAMES).filter(([old]) => env[old] !== undefined)
    .map(([old, now]) => `${old} is now ${now}; the old name stops working in a major release after 7.x`);
}

const warned = new Set();
function envValue(suffix, env = process.env, warn = message => process.stderr.write(`${message}\n`)) {
  const current = env[`BRAINFAB_${suffix}`];
  if (current !== undefined) return current;
  const legacy = env[`BRAIN_${suffix}`]; // migration: the pre-7.0.0 name
  if (legacy !== undefined && !warned.has(suffix)) {
    warned.add(suffix);
    warn(`BRAIN_${suffix} is now BRAINFAB_${suffix}; the old name stops working in a major release after 7.x`);
  }
  return legacy;
}

module.exports = {
  upgradeTelemetryCommand, upgradeProjectSection, LEGACY_PROJECT_LINES, legacyTracingRegistered, TRACING_NOTICE, legacyGuardOnPath, guardPathNotice,
  STATE_DIR, LEGACY_STATE_DIR, LEGACY, LEGACY_COMMAND_FILES, LEGACY_INSTALLED_FILES, ORCHESTRATOR_RECORD,
  upgradeState, upgradeTracing, migrateProjectState, userPath, envValue, LEGACY_ENV_NAMES, legacyEnvWarnings,
};
