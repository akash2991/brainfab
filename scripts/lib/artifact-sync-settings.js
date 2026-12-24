'use strict';

// Default `brainfab pull` registers documentation W12 sync hooks and read annotations in the native settings.
// Claude Code gets Stop/SubagentStop and PostToolUse Read; the Pi extension handles both roles; Antigravity only
// gets Stop. Only entries owned by this installer are added or replaced.

const path = require('path');
const { readProjectedSettings, planSettingsWrite, applySettingsWrite, projectSettingsScope } = require('./native-settings');

const CLAUDE_COMMAND = 'f="$CLAUDE_PROJECT_DIR/.claude/skills/documentation/scripts/artifact-sync.js"; [ ! -f "$f" ] || node "$f" hook';
const CLAUDE_READ_COMMAND = 'f="$CLAUDE_PROJECT_DIR/.claude/skills/documentation/scripts/artifact-context.cjs"; [ ! -f "$f" ] || node "$f" || true';
const claudeSync = { hooks: [{ type: 'command', command: CLAUDE_COMMAND, timeout: 10 }] };
const claudeRead = { matcher: 'Read', hooks: [{ type: 'command', command: CLAUDE_READ_COMMAND, timeout: 5 }] };
const PI_EXTENSION = '../.agents/skills/documentation/scripts/artifact-sync-pi.js';
const AGY_HOOK_NAME = 'brainfab-artifact-sync';
const { LEGACY } = require('./legacy-names');
// Antigravity runs commands in .agents/hooks.json with cwd set to .agents/, and expects JSON on stdout.
const AGY_COMMAND = 'f="./skills/documentation/scripts/artifact-sync.js"; if [ -f "$f" ]; then node "$f" hook --json; else printf \'{}\\n\'; fi';

function readJson(scope, file) {
  return readProjectedSettings(scope, null, file, {}, bytes => {
    try { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error(`${file} is not valid JSON`); }
  });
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

function mergeAgy(input) {
  // migration (FAC-102): the pre-@@RENAME@@ hook name. Its Stop entries move under the new name and the old key goes.
  let settings = input;
  const legacy = input[LEGACY.agyArtifactSyncHook];
  if (legacy !== undefined) {
    if (!legacy || typeof legacy !== 'object' || Array.isArray(legacy) || (legacy.Stop !== undefined && !Array.isArray(legacy.Stop))) {
      throw new Error(`.agents/hooks.json ${LEGACY.agyArtifactSyncHook} must be an object with a Stop array`);
    }
    const { [LEGACY.agyArtifactSyncHook]: _, ...rest } = input;
    const current = rest[AGY_HOOK_NAME];
    const merged = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    settings = { ...rest, [AGY_HOOK_NAME]: { ...merged, Stop: [...(legacy.Stop || []), ...(Array.isArray(merged.Stop) ? merged.Stop : [])] } };
    if (current !== undefined && current !== merged) settings[AGY_HOOK_NAME] = current; // let the checks below refuse it
  }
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
  if (ours.length === 1 && JSON.stringify(ours[0]) === JSON.stringify(canonical) && settings === input) return settings;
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
function planArtifactSyncSettings(targetRoot, scope = projectSettingsScope(targetRoot)) {
  const claudeFile = path.resolve(targetRoot, '.claude/settings.json');
  const piFile = path.resolve(targetRoot, '.pi/settings.json');
  const agyFile = path.resolve(targetRoot, '.agents/hooks.json');
  const claudeBefore = readJson(scope, claudeFile);
  const piBefore = readJson(scope, piFile);
  const agyBefore = readJson(scope, agyFile);
  return [
    [claudeFile, claudeBefore, mergeClaude, '.claude/settings.json'],
    [piFile, piBefore, mergePi, '.pi/settings.json'],
    [agyFile, agyBefore, mergeAgy, '.agents/hooks.json'],
  ].flatMap(([file, before, merge, rel]) => {
    const write = planSettingsWrite(file, before, merge(before.value));
    return write ? [{ ...write, rel }] : [];
  });
}

function applyArtifactSyncSettings(writes) {
  for (const write of writes) applySettingsWrite(write, { newMode: 0o640 });
}

module.exports = { CLAUDE_COMMAND, CLAUDE_READ_COMMAND, PI_EXTENSION, AGY_HOOK_NAME, AGY_COMMAND, mergeClaude, mergePi, mergeAgy, planArtifactSyncSettings, applyArtifactSyncSettings };
