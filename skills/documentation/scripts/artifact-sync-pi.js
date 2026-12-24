'use strict';

// Pi extension for documentation W12: annotate scoped reads and hand off sync when an agent finishes.

const { spawn } = require('child_process');
const os = require('os');
const { fileURLToPath } = require('node:url');
const path = require('path');
const { freshnessNote } = require('./artifact-context.cjs');

const SCRIPT = path.join(__dirname, 'artifact-sync.js');

module.exports = function artifactSync(pi) {
  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'read' || event.isError || !Array.isArray(event.content) || typeof event.input?.path !== 'string') return undefined;
    // Pi's read accepts an @ prefix and home-relative paths as well as ordinary paths.
    let file = event.input.path.replace(/^@/, '');
    if (file.startsWith('file://')) {
      try { file = fileURLToPath(file); } catch { return undefined; }
    }
    if (file.startsWith('~/') || file.startsWith(`~${path.sep}`)) file = path.join(os.homedir(), file.slice(2));
    const note = await freshnessNote(ctx?.cwd, file, ctx?.signal);
    if (!note) return undefined;
    return { content: [...event.content, { type: 'text', text: note }], structuredContent: event.structuredContent };
  });

  pi.on('agent_end', async (_event, ctx) => {
    if (process.env.BRAINFAB_ARTIFACT_SYNC || process.env.BRAIN_ARTIFACT_SYNC /* migration (FAC-102) */) return undefined;
    try {
      spawn(process.execPath, [SCRIPT, 'hook', '--cwd', (ctx && ctx.cwd) || process.cwd()], { detached: true, stdio: 'ignore' }).unref();
    } catch { /* a hook never fails the agent */ }
    return undefined;
  });
};
