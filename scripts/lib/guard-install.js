'use strict';

// Registers the branch guard (runtime/guard, installed at .brainfab/guard) in a project's native settings on every
// `brainfab pull`: one Claude PreToolUse hook on Bash and Monitor, one Pi extension entry, and one Antigravity (agy)
// PreToolUse hook on run_command in .agents/hooks.json. Every other setting and hook is kept, an existing guard entry
// is replaced in place, and a file whose content would not change is not written.
// An unsafe or invalid settings file is refused before any brainfab file is written (checkGuardSettings).

const fs = require('node:fs');
const path = require('node:path');
const { LEGACY } = require('./legacy-names');
const { readProjectedSettings, planSettingsWrite, applySettingsWrite, projectSettingsScope } = require('./native-settings');

const GUARD_PATH = '.brainfab/guard';
const CLAUDE_GUARD_MATCHER = '^(?:Bash|Monitor)$';
// `|| exit 2` makes a missing or crashing hook block the call: Claude treats exit 2 as a refusal.
const CLAUDE_GUARD_COMMAND = 'node "$CLAUDE_PROJECT_DIR/.brainfab/guard/claude-hook.cjs" || exit 2';
const PI_GUARD_EXTENSION = '../.brainfab/guard/pi.cjs';
const AGY_HOOK_NAME = 'brainfab-branch-guard';
const AGY_GUARD_MATCHER = 'run_command|manage_task';
// Antigravity runs commands in .agents/hooks.json with cwd set to .agents/. Workspace PreToolUse hooks fail open on
// non-zero exit, so a missing or crashing hook emits a valid deny JSON payload and exits 0.
const AGY_GUARD_FALLBACK = `printf '{"decision":"deny","reason":"Blocked by the branch guard (FAC-47): guard hook failed to run."}\\n'`;
const AGY_GUARD_COMMAND = `node ../.brainfab/guard/agy-hook.cjs || ${AGY_GUARD_FALLBACK}`;
// An earlier registration is only what this installer writes: exactly its command, and exactly its extension path.
// Anything else, even a command that also runs the guard or a file with the same name elsewhere, is the project's.
// A pre-@@RENAME@@ registration (paths under .agent-brain/, FAC-102) is the installer's own too and is replaced.
const LEGACY_AGY_GUARD_COMMAND = `node ../.agent-brain/guard/agy-hook.cjs || ${AGY_GUARD_FALLBACK}`; // migration
const isGuardHook = hook => hook && (hook.command === CLAUDE_GUARD_COMMAND || hook.command === LEGACY.claudeGuardCommand);
const isGuardExtension = value => value === PI_GUARD_EXTENSION || value === LEGACY.piGuardExtension;
const isAgyGuardHook = hook => hook && (hook.command === AGY_GUARD_COMMAND || hook.command === LEGACY_AGY_GUARD_COMMAND);

function checkGuardSettings(target, projected, scope = projectSettingsScope(target)) {
  const snapshots = {
    claude: readProjectedSettings(scope, projected, path.resolve(target, '.claude/settings.json')),
    pi: readProjectedSettings(scope, projected, path.resolve(target, '.pi/settings.json')),
    agy: readProjectedSettings(scope, projected, path.resolve(target, '.agents/hooks.json')),
  };
  const { claude: { value: claude }, pi: { value: pi }, agy: { value: agy } } = snapshots;
  if (claude.hooks !== undefined && (!claude.hooks || typeof claude.hooks !== 'object' || Array.isArray(claude.hooks))) throw new Error('Invalid Claude hook settings: hooks must be an object');
  const pre = claude.hooks && claude.hooks.PreToolUse;
  if (pre !== undefined && !Array.isArray(pre)) throw new Error('Invalid Claude hook settings: PreToolUse must be an array');
  for (const entry of pre || []) if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) throw new Error('Invalid Claude hook settings: each PreToolUse entry needs a hooks array');
  if (pi.extensions !== undefined && !Array.isArray(pi.extensions)) throw new Error('Invalid Pi settings: extensions must be an array');
  for (const name of [AGY_HOOK_NAME, LEGACY.agyGuardHook]) {
    if (agy[name] === undefined) continue;
    const own = agy[name];
    if (!own || typeof own !== 'object' || Array.isArray(own)) throw new Error(`Invalid Antigravity hook settings: ${name} must be an object`);
    if (own.PreToolUse !== undefined) {
      if (!Array.isArray(own.PreToolUse)) throw new Error(`Invalid Antigravity hook settings: ${name}.PreToolUse must be an array`);
      for (const entry of own.PreToolUse) if (!entry || typeof entry !== 'object' || !Array.isArray(entry.hooks)) throw new Error(`Invalid Antigravity hook settings: each ${name}.PreToolUse entry needs a hooks array`);
    }
  }
  return { claude, pi, agy, snapshots };
}

// The settings with exactly one guard entry each, at the position of the first existing one, else at the end.
function withGuard({ claude, pi, agy = {} }, { claudeCommand = CLAUDE_GUARD_COMMAND, piExtension = PI_GUARD_EXTENSION, agyCommand = AGY_GUARD_COMMAND } = {}) {
  const guardEntry = { matcher: CLAUDE_GUARD_MATCHER, hooks: [{ type: 'command', command: claudeCommand, timeout: 10 }] };
  const pre = [];
  let placed = false;
  for (const entry of (claude.hooks && claude.hooks.PreToolUse) || []) {
    const others = entry.hooks.filter(hook => !isGuardHook(hook));
    if (others.length !== entry.hooks.length && !placed) { pre.push(guardEntry); placed = true; }
    if (others.length) pre.push({ ...entry, hooks: others });
  }
  if (!placed) pre.push(guardEntry);
  const extensions = [];
  placed = false;
  for (const value of pi.extensions || []) {
    if (!isGuardExtension(value)) { extensions.push(value); continue; }
    if (!placed) { extensions.push(piExtension); placed = true; }
  }
  if (!placed) extensions.push(piExtension);
  const agyEntry = { matcher: AGY_GUARD_MATCHER, hooks: [{ type: 'command', command: agyCommand, timeout: 10 }] };
  const agyOwn = agy[AGY_HOOK_NAME] || {};
  // migration: the pre-@@RENAME@@ hook name; its entries are read once and the old key is dropped.
  const { [LEGACY.agyGuardHook]: legacyAgy, ...agyRest } = agy;
  const agyPre = [];
  placed = false;
  for (const entry of [...((legacyAgy && legacyAgy.PreToolUse) || []), ...(agyOwn.PreToolUse || [])]) {
    const others = entry.hooks.filter(hook => !isAgyGuardHook(hook));
    if (others.length !== entry.hooks.length && !placed) { agyPre.push(agyEntry); placed = true; }
    if (others.length) agyPre.push({ ...entry, hooks: others });
  }
  if (!placed) agyPre.push(agyEntry);
  return {
    claude: { ...claude, hooks: { ...(claude.hooks || {}), PreToolUse: pre } },
    pi: { ...pi, extensions },
    agy: { ...agyRest, [AGY_HOOK_NAME]: { ...agyOwn, PreToolUse: agyPre } },
  };
}

function planGuardSettings(target, projected, scope) {
  const current = checkGuardSettings(target, projected, scope);
  const next = withGuard(current);
  const writes = [];
  for (const [key, rel] of [['claude', '.claude/settings.json'], ['pi', '.pi/settings.json'], ['agy', '.agents/hooks.json']]) {
    const file = path.resolve(target, rel);
    const write = planSettingsWrite(file, current.snapshots[key], next[key]);
    if (write) writes.push({ ...write, rel });
  }
  return writes;
}

function installGuard(target, writes) {
  for (const file of ['guard.cjs', 'claude-hook.cjs', 'pi.cjs', 'agy-hook.cjs', 'exec-guard.cjs', 'bin/git', 'bin/gh']) {
    const stat = fs.lstatSync(path.join(target, GUARD_PATH, file));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Branch guard file is not a regular file: ${GUARD_PATH}/${file}`);
  }
  writes ??= planGuardSettings(target);
  for (const write of writes) applySettingsWrite(write);
  const written = writes.map(({ rel }) => rel);
  return `Branch guard: registered in .claude/settings.json (PreToolUse on Bash, Monitor), .pi/settings.json (extension), and .agents/hooks.json (Antigravity PreToolUse on run_command)${written.length ? `; updated ${written.join(', ')}` : '; already registered'}.`;
}

module.exports = { GUARD_PATH, CLAUDE_GUARD_MATCHER, CLAUDE_GUARD_COMMAND, PI_GUARD_EXTENSION, AGY_HOOK_NAME, AGY_GUARD_MATCHER, AGY_GUARD_COMMAND, checkGuardSettings, withGuard, planGuardSettings, installGuard };
