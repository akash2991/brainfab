'use strict';

// Loaded with `pi -e` only into workers the orchestrator launched. It records
// prompts, compactions, and session changes on the worker's row. Outside such a
// worker (no ORCHESTRATOR_DB / ORCHESTRATOR_SESSION in the environment) it does
// nothing.
//
// Recording events goes to a detached writer (`orchestrator.js hook pi`),
// without waiting or printing. On a natural user turn, the separate check-in
// mailbox has a short lock budget and fails open so the worker can continue.

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const updates = require('./updates.js');

module.exports = function orchestratorRecorder(pi) {
  const env = process.env;
  if (!env.ORCHESTRATOR_DB || !env.ORCHESTRATOR_SESSION) return;
  const cli = env.ORCHESTRATOR_CLI || path.join(__dirname, 'orchestrator.js');
  const node = env.ORCHESTRATOR_NODE || 'node';
  // The writers race, so each event carries this launch, its order, and when it
  // happened: the record ignores a session start older than one it already
  // applied, and shows prompts in the order they were typed. Pi runs
  // this factory again for /new, /resume, and /fork, so the order lives on the
  // process, not on one factory.
  const launch = env.ORCHESTRATOR_LAUNCH;
  const SEQ = Symbol.for('orchestrator.recorder.seq');
  // Names this process's sequence, which starts again in another Pi process.
  const RECORDER = Symbol.for('orchestrator.recorder.id');
  globalThis[RECORDER] = globalThis[RECORDER] || randomUUID();

  const record = (fields) => {
    globalThis[SEQ] = (globalThis[SEQ] || 0) + 1;
    const event = { ...fields, launch, recorder: globalThis[RECORDER], seq: globalThis[SEQ], at: new Date().toISOString() };
    try {
      const child = spawn(node, [cli, 'hook', 'pi'], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, env });
      child.on('error', () => {});
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(event));
      child.unref();
    } catch { /* recording is best effort; the session is not */ }
  };

  pi.on('session_start', (_event, ctx) => {
    let nativeSessionId;
    let transcriptPath;
    try { nativeSessionId = ctx.sessionManager.getSessionId(); } catch { /* older Pi */ }
    try { transcriptPath = ctx.sessionManager.getSessionFile(); } catch { /* older Pi */ }
    record({ kind: 'start', nativeSessionId, transcriptPath, detail: 'pi' });
  });
  pi.on('input', (event) => {
    if (event && event.source !== 'extension' && typeof event.text === 'string' && event.text.trim()) {
      record({ kind: 'prompt', text: event.text });
    }
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (event.messageType !== 'user') return;
    try {
      const content = updates.worker(env.ORCHESTRATOR_DB, {
        id: env.ORCHESTRATOR_SESSION, launch, native: ctx.sessionManager.getSessionId(),
      });
      // A custom message (even display:false) would be replayed on later turns.
      if (content) return { systemPrompt: `${event.systemPrompt}\n\n${content}` };
    } catch { /* an optional check-in must not block a worker turn */ }
  });
  pi.on('session_compact', (event) => record({ kind: 'compact', detail: event && event.reason }));
  pi.on('agent_settled', () => record({ kind: 'stop' }));
  pi.on('session_shutdown', () => record({ kind: 'end' }));
};
