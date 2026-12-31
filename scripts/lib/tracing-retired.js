'use strict';

// FAC-143: Langfuse tracing of agent sessions is retired. Every pull removes what an earlier `pull --langfuse`
// registered in the project: the Claude hook entries, the Pi extension or package entry, and the
// .brainfab/tracing.json marker that switched the user-level bootstraps on for this project. An entry is
// removed only when it is exactly one brainfab wrote, the rule the other installers use for their own entries.
// Nothing outside the project is changed.

const fs = require('node:fs');
const path = require('node:path');
const { readProjectedSettings, planSettingsWrite, applySettingsWrite } = require('./native-settings');
const { LEGACY, LEGACY_STATE_DIR } = require('./legacy-names');

const CLAUDE_HOOKS = new Set(['node "$HOME/.cache/brainfab/bootstrap/bootstrap-claude.cjs"', LEGACY.claudeTracingHook]);
const PI_EXTENSIONS = new Set(['../.brainfab/observability/pi.js', './.brainfab/observability/pi.js', ...LEGACY.piObservabilityExtensions]);
const PI_PACKAGES = new Set(['../.brainfab/observability', './.brainfab/observability', ...LEGACY.piObservabilityPackages]);
const MARKER = '.brainfab/tracing.json';
const SETTINGS = { claude: '.claude/settings.json', pi: '.pi/settings.json' };

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const sourceOf = entry => typeof entry === 'string' ? entry : entry?.source;

function withoutTracing(key, settings) {
  if (key === 'claude') {
    if (!isObject(settings.hooks)) return settings;
    const hooks = {};
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (!Array.isArray(groups)) { hooks[event] = groups; continue; }
      const kept = [];
      for (const group of groups) {
        if (!isObject(group) || !Array.isArray(group.hooks)) { kept.push(group); continue; }
        const others = group.hooks.filter(hook => !(isObject(hook) && CLAUDE_HOOKS.has(hook.command)));
        if (others.length === group.hooks.length) kept.push(group);
        else if (others.length) kept.push({ ...group, hooks: others });
      }
      // An event brainfab's tracing alone filled goes with it; an event the project left empty stays.
      if (kept.length || !groups.length) hooks[event] = kept;
    }
    return { ...settings, hooks };
  }
  const next = { ...settings };
  if (Array.isArray(settings.extensions)) next.extensions = settings.extensions.filter(value => !PI_EXTENSIONS.has(value));
  if (Array.isArray(settings.packages)) next.packages = settings.packages.filter(entry => !PI_PACKAGES.has(sourceOf(entry)));
  return next;
}

// Plans the settings writes and the marker removal. Writes are null-free and carry `rel`, like the guard's.
function planTracingRemoval(target, projected, scope) {
  const writes = [];
  for (const [key, rel] of Object.entries(SETTINGS)) {
    const file = path.resolve(target, rel);
    const before = readProjectedSettings(scope, projected, file, {});
    const write = planSettingsWrite(file, before, withoutTracing(key, before.value));
    if (write) writes.push({ ...write, rel });
  }
  // A dry run on a pre-7.0.0 install runs before the state folder moves: its marker is still under the old name.
  const at = fs.existsSync(path.join(target, path.dirname(MARKER))) ? MARKER : path.join(LEGACY_STATE_DIR, path.basename(MARKER));
  let marker = null;
  try { marker = fs.lstatSync(path.join(target, at)); } catch (err) {
    if (err.code === 'ENOTDIR') throw new Error(`${path.dirname(at)} is not a folder, so the retired tracing marker cannot be checked; move it aside and pull again`);
    if (err.code !== 'ENOENT') throw err;
  }
  return { writes, marker: marker ? (marker.isFile() ? 'remove' : 'keep') : null };
}

function removeTracing(target, plan) {
  for (const write of plan.writes) applySettingsWrite(write);
  if (plan.marker === 'remove') fs.rmSync(path.join(target, MARKER), { force: true });
  return report(plan);
}

function report({ writes, marker }, dryRun = false) {
  const done = [...writes.map(({ rel }) => rel), ...(marker === 'remove' ? [MARKER] : [])];
  const kept = marker === 'keep' ? ` ${MARKER} is not a regular file and was left in place; remove it by hand.` : '';
  if (!done.length) return kept ? `Langfuse tracing (retired):${kept}` : null;
  return `Langfuse tracing of agent sessions is retired: ${dryRun ? 'would remove' : 'removed'} its registration from ${done.join(', ')}.${kept}`;
}

// Whether a project still carries a registration a pull would remove; `brainfab status` reports it.
function tracingRegistered(target) {
  // A marker that is not a regular file is left by pull and named there; it is not reported as removable.
  try { if (fs.lstatSync(path.join(target, MARKER)).isFile()) return true; } catch {}
  return Object.entries(SETTINGS).some(([key, rel]) => {
    let settings;
    try { settings = readProjectedSettings(null, null, path.resolve(target, rel), {}).value; } catch { return false; }
    return JSON.stringify(withoutTracing(key, settings)) !== JSON.stringify(settings);
  });
}

const TRACING_NOTICE = 'Langfuse tracing of agent sessions is retired and is still registered here: run `brainfab pull` to remove it.';

module.exports = { TRACING_NOTICE, planTracingRemoval, removeTracing, report, tracingRegistered, withoutTracing, MARKER };
