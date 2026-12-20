'use strict';

// Default `agent-brain pull` registers documentation W12 sync hooks and read annotations in the native settings.
// Claude Code gets Stop/SubagentStop and PostToolUse Read; the Pi extension handles both roles; Antigravity only
// gets Stop. Only entries owned by this installer are added or replaced.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CLAUDE_COMMAND = 'f="$CLAUDE_PROJECT_DIR/.claude/skills/documentation/scripts/artifact-sync.js"; [ ! -f "$f" ] || node "$f" hook';
const CLAUDE_READ_COMMAND = 'f="$CLAUDE_PROJECT_DIR/.claude/skills/documentation/scripts/artifact-context.cjs"; [ ! -f "$f" ] || node "$f" || true';
const claudeSync = { hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 10 }] };
const claudeRead = { matcher: 'Read', hooks: [{ type: 'command', command: CLAUDE_READ_COMMAND, timeout: 5 }] };
const PI_EXTENSION = '../.agents/skills/documentation/scripts/artifact-sync-pi.js';
const AGY_HOOK_NAME = 'agent-brain-artifact-sync';
// Antigravity runs commands in .agents/hooks.json with cwd set to .agents/, and expects JSON on stdout.
const AGY_COMMAND = 'f="./skills/documentation/scripts/artifact-sync.js"; if [ -f "$f" ]; then node "$f" hook --json; else printf \'{}\\n\'; fi';

function readJson(file) {
  let st;
  try { st = fs.lstatSync(file); } catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`${file} is not a regular file`);
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); }
  catch { throw new Error(`${file} is not valid JSON`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} must be an object`);
  return value;
}

function mergeClaude(settings) {
  if (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks))) {
    throw new Error('.claude/settings.json hooks must be an object');
  }
  const hooks = structuredClone(settings.hooks || {});
  // Ours is only the exact group this installer writes. Project groups with a different matcher, timeout, etc. stay.
  for (const [event, canonical] of [['Stop', claudeSync], ['SubagentStop', claudeSync], ['PostToolUse', claudeRead]]) {
    const serialized = JSON.stringify(canonical);
    const isOurs = entry => JSON.stringify(entry) === serialized;
    if (Object.hasOwn(hooks, event) && !Array.isArray(hooks[event])) throw new Error(`.claude/settings.json hooks.${event} must be an array`);
    const entries = hooks[event] || [];
    if (entries.some(e => !e || typeof e !== 'object' || Array.isArray(e) || !Array.isArray(e.hooks))) {
      throw new Error(`.claude/settings.json hooks.${event} must be an array of { hooks: [...] } entries`);
    }
    if (entries.filter(isOurs).length === 1) continue;
    hooks[event] = [...entries.filter(e => !isOurs(e)), structuredClone(canonical)];
  }
  return { ...settings, hooks };
}

function mergePi(settings) {
  if (settings.extensions !== undefined && !Array.isArray(settings.extensions)) throw new Error('.pi/settings.json extensions must be an array');
  const current = settings.extensions || [];
  if (current.filter(e => e === PI_EXTENSION).length === 1) return settings;
  const extensions = current.filter(e => e !== PI_EXTENSION);
  extensions.push(PI_EXTENSION);
  return { ...settings, extensions };
}

function mergeAgy(settings) {
  if (settings[AGY_HOOK_NAME] !== undefined && (!settings[AGY_HOOK_NAME] || typeof settings[AGY_HOOK_NAME] !== 'object' || Array.isArray(settings[AGY_HOOK_NAME]))) {
    throw new Error(`.agents/hooks.json ${AGY_HOOK_NAME} must be an object`);
  }
  const own = structuredClone(settings[AGY_HOOK_NAME] || {});
  if (own.Stop !== undefined && !Array.isArray(own.Stop)) {
    throw new Error(`.agents/hooks.json ${AGY_HOOK_NAME}.Stop must be an array`);
  }
  const entries = own.Stop || [];
  if (entries.some(e => !e || typeof e !== 'object' || Array.isArray(e))) {
    throw new Error(`.agents/hooks.json ${AGY_HOOK_NAME}.Stop must be an array of handler objects`);
  }
  const isOurs = e => Object.keys(e).length === 3
    && e.type === 'command'
    && e.command === AGY_COMMAND
    && e.timeout === 10;
  const canonical = { type: 'command', command: AGY_COMMAND, timeout: 10 };
  const ours = entries.filter(isOurs);
  if (ours.length === 1 && JSON.stringify(ours[0]) === JSON.stringify(canonical)) return settings;
  const next = [];
  let placed = false;
  for (const e of entries) {
    if (!isOurs(e)) { next.push(e); continue; }
    if (!placed) { next.push(canonical); placed = true; }
  }
  if (!placed) next.push(canonical);
  own.Stop = next;
  return { ...settings, [AGY_HOOK_NAME]: own };
}

// Reads and merges without writing, so a pull can refuse before it changes anything.
function planArtifactSyncSettings(targetRoot) {
  for (const rel of ['.claude', '.pi', '.agents']) {
    try {
      const st = fs.lstatSync(path.join(targetRoot, rel));
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${rel} is not a directory`);
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  const claudeFile = path.join(targetRoot, '.claude', 'settings.json');
  const piFile = path.join(targetRoot, '.pi', 'settings.json');
  const agyFile = path.join(targetRoot, '.agents', 'hooks.json');
  const claudeBefore = readJson(claudeFile);
  const piBefore = readJson(piFile);
  const agyBefore = readJson(agyFile);
  const writes = [];
  const claude = mergeClaude(claudeBefore);
  const pi = mergePi(piBefore);
  const agy = mergeAgy(agyBefore);
  if (JSON.stringify(claude) !== JSON.stringify(claudeBefore)) writes.push({ rel: '.claude/settings.json', file: claudeFile, value: claude });
  if (JSON.stringify(pi) !== JSON.stringify(piBefore)) writes.push({ rel: '.pi/settings.json', file: piFile, value: pi });
  if (JSON.stringify(agy) !== JSON.stringify(agyBefore)) writes.push({ rel: '.agents/hooks.json', file: agyFile, value: agy });
  return writes;
}

function applyArtifactSyncSettings(writes) {
  for (const { file, value } of writes) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Keep the file's mode; a new file is readable by its owner and group only.
    let mode = 0o640;
    try { mode = fs.statSync(file).mode & 0o777; } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  }
}

module.exports = { CLAUDE_COMMAND, CLAUDE_READ_COMMAND, PI_EXTENSION, AGY_HOOK_NAME, AGY_COMMAND, mergeClaude, mergePi, mergeAgy, planArtifactSyncSettings, applyArtifactSyncSettings };
