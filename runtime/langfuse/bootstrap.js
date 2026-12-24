'use strict';

// Optional, explicit user-level bootstrap for old Git worktree bases. It never
// traces unrelated projects or loads project code before native project trust.
const fs = require('node:fs');
const path = require('node:path');
const GUARD = Symbol.for('brainfab.observability.controller');
const METADATA_CAPTURE_POLICY = Object.freeze({ schema: 1, enabled: true, captureMode: 'metadata-only' });
const FULL_CAPTURE_POLICY = Object.freeze({ schema: 2, enabled: true, captureMode: 'full-content',
  capturePolicyVersion: 1, redactionPolicyVersion: 1, pii: 'retain', durableRetry: true });

// Dynamic discovery metadata must never block on a FIFO, including one swapped
// in after lstat. Keep this inline: the cached bootstrap is a standalone file.
function readMetadata(file, cap) {
  let before;
  try { before = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  const regular = stat => stat.isFile() && !stat.isSymbolicLink() && stat.size <= cap;
  const same = stat => regular(stat) && stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs;
  if (!regular(before) || !Number.isInteger(fs.constants.O_NONBLOCK) || !Number.isInteger(fs.constants.O_NOFOLLOW)) throw new Error('Unsafe discovery metadata');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    if (!same(fs.fstatSync(fd))) throw new Error('Replaced discovery metadata');
    const bytes = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = fs.readSync(fd, bytes, used, bytes.length - used, used);
      if (!count) break;
      used += count;
    }
    if (used !== before.size || !same(fs.fstatSync(fd)) || !same(fs.lstatSync(file))) throw new Error('Changed discovery metadata');
    return bytes.subarray(0, used).toString('utf8');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

// undefined means no declaration; null means an explicit refusal (including
// unreadable/invalid declarations). Only absence permits principal fallback.
function declarationAt(root) {
  const marker = path.join(root, '.brainfab', 'tracing.json');
  try {
    const metadata = readMetadata(marker, 4096);
    if (metadata === undefined) return undefined;
    const config = JSON.parse(metadata);
    const policy = capturePolicy(config);
    if (!policy) return null;
    if (config.runtime !== undefined && !['.brainfab/observability', 'runtime/langfuse'].includes(config.runtime)) return null;
    const entry = path.join(root, config.runtime || '.brainfab/observability', 'pi.js');
    return fs.statSync(entry).isFile() ? { entry, policy } : null;
  } catch { return null; }
}

// Read-only lookup before project factories run: no subprocess, timer or
// project-code execution. Git worktree files identify the principal .git dir.
// Schema 1 is unchanged. Schema 2 requires EVERY consent fact below; neither
// a mode label nor --brainfab-tracing is a grant. durableRetry covers already
// captured records after marker removal/downgrade, NOT historical backfill.
function capturePolicy(config) {
  if (!config || config.enabled !== true) return null;
  if (config.schema === 1 && config.captureMode === 'metadata-only') {
    return METADATA_CAPTURE_POLICY;
  }
  if (config.schema === 2 && config.captureMode === 'full-content'
    && config.capturePolicyVersion === 1 && config.redactionPolicyVersion === 1
    && config.pii === 'retain' && config.durableRetry === true) {
    return FULL_CAPTURE_POLICY;
  }
  return null;
}

function findDeclarationSync(cwd) {
  let root;
  try { root = fs.realpathSync(cwd); } catch { return null; }
  while (true) {
    const direct = declarationAt(root);
    if (direct !== undefined) return direct;
    let stat;
    const git = path.join(root, '.git');
    try { stat = fs.lstatSync(git); }
    catch (error) { if (error.code !== 'ENOENT') return null; }
    if (stat) {
      if (stat.isDirectory() && !stat.isSymbolicLink()) return undefined;
      try {
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size >= 4096) return null;
        const match = /^gitdir: ([^\r\n]+)\s*$/.exec(readMetadata(git, 4095));
        if (!match) return null;
        const gitdir = path.resolve(root, match[1]);
        const metadata = readMetadata(path.join(gitdir, 'commondir'), 4096);
        // Submodules/separate Git dirs need not have a principal checkout.
        // Only pre-open absence permits fallback; a disappearance is refusal.
        if (metadata === undefined) return undefined;
        const commonDir = metadata.trim();
        if (!commonDir) return null;
        const common = path.resolve(gitdir, commonDir);
        return path.basename(common) === '.git' ? declarationAt(path.dirname(common)) : undefined;
      } catch { return null; } // Never cross an unreadable/invalid Git boundary.
    }
    const parent = path.dirname(root);
    if (parent === root) return undefined;
    root = parent;
  }
}

// Discovery and direct loading share exactly the same cwd-sensitive tri-state
// policy. Resource registration (including -e) is not itself authorization.
function findPolicySync(cwd) {
  const declaration = findDeclarationSync(cwd);
  return declaration ? declaration.entry : declaration;
}
function findCapturePolicySync(cwd) {
  const declaration = findDeclarationSync(cwd);
  return declaration ? declaration.policy : declaration;
}
function findRuntimeSync(cwd) { return findPolicySync(cwd) || null; }
function findRuntime(cwd) { return findRuntimeSync(cwd); }

function isTracingAllowed(ctx, { perRun = false, enabled = true } = {}) {
  try {
    if (!enabled || typeof ctx?.isProjectTrusted !== 'function' || !ctx.isProjectTrusted()) return false;
    const suppression = globalThis[Symbol.for('brainfab.observability.legacy-suppression')];
    const legacy = suppression?.active ? suppression.original : process.env.LANGFUSE_TRACING_ENABLED;
    if ([process.env.BRAINFAB_TRACING_ENABLED, process.env.BRAIN_TRACING_ENABLED /* migration (FAC-102) */, legacy].some(value => ['false', '0'].includes(String(value || '').toLowerCase()))) return false;
    const declaration = findPolicySync(ctx.cwd);
    return declaration !== null && (declaration !== undefined || perRun === true);
  } catch { return false; }
}

module.exports = function brainfabWorktreeBootstrap(pi) {
  // In opted-in projects only, prevent the known legacy Pi plugin from
  // enabling itself during factory loading. Restore the user's actual setting
  // before the first-party adapter starts; unrelated projects are untouched.
  const optedIn = findRuntimeSync(process.cwd());
  const suppressionKey = Symbol.for('brainfab.observability.legacy-suppression');
  const previous = globalThis[suppressionKey];
  const original = previous?.active ? previous.original : process.env.LANGFUSE_TRACING_ENABLED;
  if (optedIn) {
    globalThis[suppressionKey] = { active: true, original };
    process.env.LANGFUSE_TRACING_ENABLED = 'false';
    // Register the narrow tool schema early enough for native --tools
    // validation, but execute no project code until trust/startup completes.
    if (pi.registerTool) {
      const proxyKey = Symbol.for('brainfab.observability.context-tool-proxy');
      const proxyOwner = {};
      globalThis[proxyKey] = proxyOwner;
      pi.on('session_shutdown', () => { if (globalThis[proxyKey] === proxyOwner) delete globalThis[proxyKey]; });
      pi.registerTool({ name: 'brainfab_context', label: 'Brainfab context',
      description: 'Set or query non-secret brainfab persona/ticket context in this opted-in project.',
      parameters: { type: 'object', properties: { persona: { type: 'string' }, ticketId: { type: 'string' } }, additionalProperties: false },
      execute: async (...args) => {
        const ctx = args[4];
        if (!ctx || typeof ctx.isProjectTrusted !== 'function' || !ctx.isProjectTrusted()) return { content: [{ type: 'text', text: 'Brainfab tracing requires project trust.' }], details: undefined };
        const tool = globalThis[GUARD]?.controller?.getContextTool?.();
        return tool ? tool.execute(...args) : { content: [{ type: 'text', text: 'Brainfab tracing is unavailable.' }], details: undefined };
      } });
    }
  }
  pi.on('session_start', async (_event, ctx) => {
    if (optedIn) {
      if (original === undefined) delete process.env.LANGFUSE_TRACING_ENABLED;
      else process.env.LANGFUSE_TRACING_ENABLED = original;
      delete globalThis[suppressionKey];
    }
    try {
      if (globalThis[GUARD] || !isTracingAllowed(ctx)) return;
      const entry = findRuntime(ctx.cwd);
      if (!entry) return;
      // Requiring executable project code is delayed until the trust check.
      const factory = require(entry);
      const controller = (factory.default || factory)(pi);
      await controller?.start?.(ctx);
    } catch {
      if (ctx.hasUI) ctx.ui.setStatus('brainfab-tracing', 'brainfab tracing: bootstrap unavailable; no content exported');
    }
  });
};
module.exports.findRuntime = findRuntime;
module.exports.findRuntimeSync = findRuntimeSync;
module.exports.findPolicySync = findPolicySync;
module.exports.findCapturePolicySync = findCapturePolicySync;
module.exports.METADATA_CAPTURE_POLICY = METADATA_CAPTURE_POLICY;
module.exports.FULL_CAPTURE_POLICY = FULL_CAPTURE_POLICY;
module.exports.isTracingAllowed = isTracingAllowed;
