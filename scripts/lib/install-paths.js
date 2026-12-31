'use strict';

const fs = require('fs');
const path = require('path');
const { LEGACY_COMMAND_FILES, LEGACY_INSTALLED_FILES } = require('./legacy-names');
// The retired Langfuse tracing runtime (FAC-143, deleted in FAC-145): an older install's state lists these under
// .brainfab/observability, so they stay valid state paths for a pull to prune. Nothing installs them any more.
const RETIRED_TRACING_FILES = new Set(['bootstrap-claude.cjs', 'bootstrap.js', 'brainfab-trace.cjs', 'claude-hook.cjs',
  'claude.cjs', 'context-cli.cjs', 'context.cjs', 'dependencies.cjs', 'exec.cjs', 'export.cjs', 'flow.cjs', 'launch.cjs', 'locks.cjs',
  'package-lock.json', 'package.json', 'pi.js', 'privacy.cjs', 'README.md']);
// The branch guard (FAC-47 / FAC-49): runtime/guard in the source, .brainfab/guard in a project.
const GUARD_FILES = new Set(['agy-hook.cjs', 'claude-hook.cjs', 'exec-guard.cjs', 'guard.cjs', 'pi.cjs']);
const GUARD_BIN_FILES = new Set(['git', 'gh']);
// Factory telemetry (FAC-57): runtime/telemetry in the source, .brainfab/telemetry in a project.
const TELEMETRY_FILES = new Set(['collect.cjs', 'core.cjs', 'harnesses.json', 'pi.cjs', 'pi-writer.cjs', 'read.cjs', 'README.md']);
const TELEMETRY_PATH = '.brainfab/telemetry';
const TELEMETRY_REGISTRY_PATH = `${TELEMETRY_PATH}/harnesses.json`;

// Keep the recovery instructions in pull preflight, status, and state publication consistent.
function telemetryRegistryRecovery(files, observedHash) {
  const recorded = files.get(TELEMETRY_REGISTRY_PATH);
  if (recorded ? recorded.sha256 === observedHash : ![...files.keys()].some(rel => rel.startsWith(`${TELEMETRY_PATH}/`))) return null;
  return `Restore the matching ${TELEMETRY_REGISTRY_PATH}${recorded ? '' : ' and its original install state'} from the project's last good install, then retry. Do not delete install state or substitute the incoming registry.`;
}

// Unlike existsSync, this sees dangling symlinks and does not hide access errors.
function lstatIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Resolve existing ancestors as well as the final component, including aliases
// such as /tmp -> /private/tmp. Nonexistent output paths keep their suffix.
function canonicalPath(file) {
  const absolute = path.resolve(file);
  if (lstatIfPresent(absolute)) return fs.realpathSync.native(absolute);
  const parent = path.dirname(absolute);
  if (parent === absolute) throw new Error(`cannot resolve path: ${file}`);
  return path.join(canonicalPath(parent), path.basename(absolute));
}

function validateManagedRelPath(rel, label = 'path') {
  if (typeof rel !== 'string' || rel.length === 0) throw new Error(`invalid ${label}: empty`);
  if (rel.includes('\\')) throw new Error(`invalid ${label}: backslash path separators are not allowed: ${rel}`);
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) throw new Error(`invalid ${label}: absolute paths are not allowed: ${rel}`);
  const parts = rel.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) throw new Error(`invalid ${label}: unsafe relative path: ${rel}`);
  const guardName = (parts.length === 3 && GUARD_FILES.has(parts[2]))
    || (parts.length === 4 && parts[2] === 'bin' && GUARD_BIN_FILES.has(parts[3]));
  const telemetryName = parts.length === 3 && TELEMETRY_FILES.has(parts[2]);
  const runtimeFile = (guardName && parts[0] === '.brainfab' && parts[1] === 'guard')
    || (telemetryName && parts[0] === '.brainfab' && parts[1] === 'telemetry');
  // Brainfab's changelog is installed beside the state; a root CHANGELOG.md is the project's own and is never an install path.
  const changelogFile = rel === '.brainfab/CHANGELOG.md';
  const sourceChangelog = rel === 'CHANGELOG.md' && ['source path', 'build path'].includes(label);
  // FAC-102: a file the rename retired may be listed in the state, so that a pull can prune it.
  const retiredRuntime = label === 'state path' && (LEGACY_INSTALLED_FILES.includes(rel)
    || (parts.length === 3 && parts[0] === '.brainfab' && parts[1] === 'observability' && RETIRED_TRACING_FILES.has(parts[2])));
  if (parts[0] === '.brainfab' && !runtimeFile && !changelogFile && !retiredRuntime) throw new Error(`invalid ${label}: reserved state path: ${rel}`);
  const hasControlOrColon = /[\x00-\x1f\x7f:]/.test(rel);
  if (hasControlOrColon || parts.some((p, index) => /[. ]$/.test(p) || (/^(\.git|\.hg|\.svn|node_modules|\.brainfab)$/i.test(p) && !((runtimeFile || changelogFile || retiredRuntime) && index === 0)) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) {
    throw new Error(`invalid ${label}: reserved or unsafe path: ${rel}`);
  }
  const name = '[a-z0-9]+(?:-[a-z0-9]+)*';
  const allowed = runtimeFile || changelogFile || sourceChangelog || (['source path', 'build path'].includes(label) && parts[0] === 'runtime' && ((guardName && parts[1] === 'guard') || (telemetryName && parts[1] === 'telemetry'))) || ['AGENTS.md', 'SOUL.md', '.env.example', 'models.json', 'docs/persona-anatomy.md', 'docs/skill-anatomy.md'].includes(rel)
    || new RegExp(`^skills/${name}/.+$`).test(rel)
    || new RegExp(`^agents/${name}\\.md$`).test(rel)
    || /^(references|templates)\/.+/.test(rel)
    || new RegExp(`^\\.(agents|claude|gemini|pi|hermes)/skills/${name}/.+$`).test(rel)
    || new RegExp(`^\\.(agents|claude|gemini|pi)/agents/${name}\\.md$`).test(rel)
    || /^\.(agents|claude|gemini|pi|hermes)\/(references|templates)\/.+/.test(rel)
    || /^(\.claude\/commands|\.pi\/prompts|\.codex\/prompts)\/(brainfab|brainfab-status|orchestrator)\.md$/.test(rel)
    || /^(\.gemini\/commands|commands)\/(brainfab|brainfab-status|orchestrator)\.toml$/.test(rel);
  // review-models.json became models.json (FAC-39): an older install's state still lists it, so the pull can prune it.
  // The /brain and /brain-status command files became /brainfab and /brainfab-status (FAC-102): an earlier state lists them.
  const retired = label === 'state path' && (rel === 'review-models.json' || LEGACY_COMMAND_FILES.includes(rel) || retiredRuntime);
  if (!allowed && !retired) throw new Error(`invalid ${label}: outside managed brainfab layout: ${rel}`);
  return rel;
}

module.exports = { lstatIfPresent, isWithin, canonicalPath, validateManagedRelPath, TELEMETRY_PATH, TELEMETRY_REGISTRY_PATH, telemetryRegistryRecovery };
