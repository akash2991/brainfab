'use strict';

// Reading and writing a project's native harness settings (.claude/settings.json, .pi/settings.json), shared by the
// retired-tracing removal, branch guard, and factory telemetry. A settings file must be a regular file containing a JSON
// object; it is replaced atomically, keeping its mode.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isWithin } = require('./install-paths');
const MAX_SETTINGS_BYTES = 1024 * 1024;

function settingsConflict(file, reason, cause) {
  return Object.assign(new Error(`${file}: ${reason}`, { cause }), { code: 'NATIVE_SETTINGS_CONFLICT' });
}

function checkSettingsDirectorySpelling(spellings, dir) {
  const observed = spellings.get(dir.toLowerCase());
  if (observed !== undefined && observed !== dir) {
    throw new Error(`Inconsistent casing for shared settings directory: ${observed} and ${dir}`);
  }
}

function directoryIdentity(dir, root) {
  let stat;
  try { stat = fs.lstatSync(dir, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory()) throw new Error(`Unsafe harness settings path: ${path.relative(root, dir) || dir}`);
  return `${stat.dev}:${stat.ino}`;
}

// A pull shares this ledger across asset and settings stages. Only mkdir performed by this
// scope can advance an absent directory to a verified identity; an unexpected directory conflicts.
function projectSettingsScope(root) {
  root = path.resolve(root);
  const identity = directoryIdentity(root, root);
  if (identity === null) throw new Error(`Missing native settings project root: ${root}`);
  const expected = new Map([[root, identity]]);
  const spellings = new Map([[root.toLowerCase(), root]]);
  // An initial read participates even when its stage plans no write. Keep raw bytes so a
  // later stage can apply its own parser to the same input, not adopt an intervening save.
  const initial = new Map();
  function parents(file) {
    if (path.resolve(file) !== file || !isWithin(root, file) || file === root) throw new Error(`Native settings path must be inside the project: ${file}`);
    const chain = [root];
    let dir = root;
    for (const name of path.relative(root, path.dirname(file)).split(path.sep).filter(Boolean)) {
      dir = path.join(dir, name);
      chain.push(dir);
    }
    return chain;
  }
  function conflict(dir, cause) {
    return settingsConflict(dir, 'native settings directory changed since planning or could not be verified', cause);
  }
  function check(dir) {
    let actual;
    try { actual = directoryIdentity(dir, root); }
    catch (error) { throw conflict(dir, error); }
    if (actual !== expected.get(dir)) throw conflict(dir);
  }
  function ensure(chain) {
    chain.forEach(check);
    for (const [index, dir] of chain.entries()) {
      if (expected.get(dir) !== null) continue;
      chain.slice(0, index + 1).forEach(check);
      try {
        fs.mkdirSync(dir); // Nonrecursive: EEXIST must not adopt an intervening creation.
        const created = directoryIdentity(dir, root);
        if (created === null) throw new Error('Created directory is missing');
        expected.set(dir, created);
      } catch (error) { throw conflict(dir, error); }
    }
  }
  function bind(file) {
    const chain = parents(file);
    for (const dir of chain) checkSettingsDirectorySpelling(spellings, dir);
    for (const dir of chain) {
      spellings.set(dir.toLowerCase(), dir);
      if (expected.has(dir)) check(dir);
      else expected.set(dir, directoryIdentity(dir, root));
    }
    return { check: () => chain.forEach(check), ensure: () => ensure(chain) };
  }
  return {
    bind,
    readInitial(file) {
      let snapshot = initial.get(file);
      if (!snapshot) {
        const binding = bind(file);
        const bytes = readSettingsBytes(file);
        snapshot = { bytes, fingerprint: fingerprint(bytes), binding };
        binding.check();
        initial.set(file, snapshot);
      } else snapshot.binding.check();
      return snapshot;
    },
    settingsInputs(projected) {
      return Array.from(initial, ([file, snapshot]) => ({
        file, expected: projected?.has(file) ? projected.get(file).fingerprint : snapshot.fingerprint,
        binding: snapshot.binding,
      }));
    },
    checkManagedFile(file) {
      // A bound settings parent is a directory role even if it is absent during preflight.
      const dir = spellings.get(file.toLowerCase());
      if (dir !== undefined) throw new Error(`Managed file ${file} conflicts with bound settings directory ${dir}`);
      // Managed writes and prunes must not mutate a bound parent under a different spelling.
      parents(file).forEach(parent => checkSettingsDirectorySpelling(spellings, parent));
    },
    // Managed files may need a directory that settings have already observed as absent.
    ensureManagedParents(file) { ensure(parents(file).filter(dir => expected.has(dir))); },
    tracksDirectory(dir) { return expected.has(dir); },
  };
}

function parseSettings(bytes) {
  try { return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('Native settings must contain valid JSON (contents omitted)'); }
}

function readSettingsBytes(file) {
  let observed;
  try { observed = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!observed.isFile()) throw new Error('Unsafe native settings');
  if (observed.size > MAX_SETTINGS_BYTES) throw new Error(`Native settings exceed ${MAX_SETTINGS_BYTES} bytes`);
  // The base installer also uses this helper on Windows, where the POSIX flags are unavailable.
  // Verify the open descriptor in either case; telemetry itself requires both flags.
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | (O_NONBLOCK || 0) | (O_NOFOLLOW || 0));
  let bytes;
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.dev !== observed.dev || stat.ino !== observed.ino) throw new Error('Unsafe native settings descriptor');
    if (stat.size > MAX_SETTINGS_BYTES) throw new Error(`Native settings exceed ${MAX_SETTINGS_BYTES} bytes`);
    if (stat.size !== observed.size) throw new Error('Native settings changed before reading');
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size + 1);
    if (fs.readSync(fd, buffer, 0, buffer.length, 0) !== size) throw new Error('Native settings changed while reading');
    bytes = buffer.subarray(0, size);
  } finally { fs.closeSync(fd); }
  return bytes;
}

const fingerprint = bytes => bytes === null ? null : crypto.createHash('sha256').update(bytes).digest('hex');

function settingsValue(bytes, missingValue = {}, parse = parseSettings) {
  if (bytes === null) return missingValue;
  const value = parse(bytes);
  if (!value || typeof value !== 'object' || Array.isArray(value) || JSON.isRawJSON(value)) throw new Error('Native settings must be an object');
  return value;
}

function readSettings(file, missingValue, parse) {
  return settingsValue(readSettingsBytes(file), missingValue, parse);
}

function settingsBytes(file, value) {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
  if (bytes.length > MAX_SETTINGS_BYTES) {
    const error = new Error(`${file}: planned native settings exceed ${MAX_SETTINGS_BYTES} bytes (${bytes.length} UTF-8 bytes)`);
    error.code = 'NATIVE_SETTINGS_SIZE';
    throw error;
  }
  return bytes;
}

// Only actual writes are constrained by pretty-printed size. Bind both sides of each write
// to exact bytes, including `null` for an absent predecessor and projections of earlier writes.
function planSettingsWrite(file, before, value) {
  if (JSON.stringify(before.value) === JSON.stringify(value)) return null;
  if (!before.binding) throw new Error(`Missing directory binding for native settings: ${file}`);
  return { file, value, expected: before.fingerprint, fingerprint: fingerprint(settingsBytes(file, value)), binding: before.binding };
}

function readProjectedSettings(scope, projected, file, missingValue, parse) {
  if (projected?.has(file)) {
    const predecessor = projected.get(file);
    predecessor.binding?.check();
    return predecessor;
  }
  if (scope) {
    const { bytes, fingerprint: digest, binding } = scope.readInitial(file);
    return { value: settingsValue(bytes, missingValue, parse), fingerprint: digest, binding };
  }
  const bytes = readSettingsBytes(file);
  return { value: settingsValue(bytes, missingValue, parse), fingerprint: fingerprint(bytes) };
}

function assertSettingsUnchanged(file, expected, readBytes = readSettingsBytes) {
  let cause;
  try { if (fingerprint(readBytes(file)) === expected) return; }
  catch (error) { cause = error; }
  throw settingsConflict(file, 'native settings changed since planning or could not be verified; retry without overwriting the current file', cause);
}

function assertInitialSettings(inputs) {
  const seen = new Set();
  for (const { file, expected, binding } of inputs) {
    binding?.check();
    if (seen.has(file)) continue; // Later stages expect the previous planned stage, not the initial disk bytes.
    seen.add(file);
    assertSettingsUnchanged(file, expected);
  }
}

function applySettingsWrite({ file, value, expected, binding }, options) {
  atomicJSON(file, value, { ...options, expected, binding });
}

function atomicJSON(file, value, { newMode, expected, readBytes, beforeReplace, binding } = {}) {
  const bytes = settingsBytes(file, value);
  if (expected !== undefined && !binding) throw new Error(`Missing directory binding for native settings: ${file}`);
  binding?.check();
  if (expected !== undefined) assertSettingsUnchanged(file, expected, readBytes);
  if (binding) binding.ensure();
  else fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe native settings path');
    mode = stat.mode & 0o777;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  // A new file gets what the umask allows; an existing file keeps its mode, which creation alone would cut by the umask.
  const exactMode = mode ?? newMode;
  binding?.check();
  fs.writeFileSync(temp, bytes, { mode: exactMode ?? 0o644, flag: 'wx' });
  try {
    binding?.check();
    if (exactMode !== undefined) fs.chmodSync(temp, exactMode);
    // Check after staging too. Portable rename is atomic replacement, not compare-and-swap.
    beforeReplace?.();
    binding?.check();
    if (expected !== undefined) assertSettingsUnchanged(file, expected, readBytes);
    binding?.check();
    fs.renameSync(temp, file);
  } catch (error) {
    // Never clean up by pathname once it no longer names our directory.
    try { binding?.check(); fs.unlinkSync(temp); } catch { /* retain the original refusal */ }
    throw error;
  }
}

// Replace the first managed slot, remove only managed duplicates, and keep unrelated entries in order.
function mergeOwnedEntries(entries, isOwned, replacement) {
  const next = [];
  let placed = false;
  for (const entry of entries) {
    if (!isOwned(entry)) next.push(entry);
    else if (!placed) { next.push(replacement); placed = true; }
  }
  if (!placed) next.push(replacement);
  return next;
}

// A command can share a group with project hooks. Keep those hooks and their group settings. Reuse the slot
// inside the group when its matcher/settings are compatible; otherwise insert a separate canonical group there.
function mergeOwnedHookGroups(groups, isOwned, replacement) {
  const next = [];
  let pending = replacement;
  for (const group of groups) {
    const entries = group.hooks ?? [];
    const kept = entries.filter(hook => !isOwned(hook));
    if (kept.length === entries.length) { next.push(group); continue; }
    if (pending) {
      const { hooks: _, ...options } = group;
      const { hooks: [handler], ...wanted } = pending;
      if (Object.keys(options).length === Object.keys(wanted).length && Object.keys(options).every(key => options[key] === wanted[key] && Object.hasOwn(wanted, key))) {
        next.push({ ...group, hooks: mergeOwnedEntries(entries, isOwned, handler) });
        pending = undefined;
        continue;
      }
      next.push(pending);
      pending = undefined;
    }
    if (kept.length) next.push({ ...group, hooks: kept });
  }
  if (pending) next.push(pending);
  return next;
}

module.exports = { readSettings, readProjectedSettings, planSettingsWrite, applySettingsWrite,
  assertSettingsUnchanged, assertInitialSettings, atomicJSON, projectSettingsScope, checkSettingsDirectorySpelling, mergeOwnedEntries, mergeOwnedHookGroups };
