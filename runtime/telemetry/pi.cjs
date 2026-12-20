'use strict';

// Pi extension for factory telemetry. Normalize inline, then pass only metadata to a bounded writer
// child. Native ACL checks must not hold input or tool-completion callbacks open.

const path = require('node:path');

module.exports = function factoryTelemetry(pi, { createWriter } = {}) {
  let core, writer;
  try {
    writer = (createWriter || require('./pi-writer.cjs').createPiWriter)();
    if (!writer) return; // A standalone or otherwise unsupported host must not launch another Pi.
    core = require('./core.cjs');
  } catch { return; }
  const { REGISTRY, prepareRecord, storeDir } = core;
  // Hold input from tool_call until tool_execution_end. That event reports the final agent-visible status,
  // after tool_result overrides, not the shell's original outcome.
  const inputs = new Map();
  pi.on('tool_call', event => {
    try {
      if (typeof event?.toolCallId !== 'string') return undefined;
      if (inputs.size >= 256) inputs.delete(inputs.keys().next().value);
      inputs.set(event.toolCallId, event.input);
    } catch { /* telemetry never fails a Pi event */ }
    return undefined;
  });
  for (const native of Object.keys(REGISTRY.harnesses.pi.events)) {
    const capture = (event, ctx) => {
      try {
        const now = Date.now();
        const input = native === 'tool_execution_end' ? inputs.get(event?.toolCallId) : undefined;
        if (native === 'tool_execution_end') inputs.delete(event?.toolCallId);
        // Pi can open a session in another checkout. Missing context must not fall back to the launch cwd.
        const cwd = ctx?.cwd;
        if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
        let session;
        try { session = ctx?.sessionManager?.getSessionId?.(); } catch { session = undefined; }
        const metadata = prepareRecord('pi', {
          event: native,
          sessionId: typeof session === 'string' ? session.toLowerCase() : undefined,
          cwd,
          model: ctx?.model?.id,
          text: typeof event?.text === 'string' ? event.text : undefined,
          source: event?.source,
          inputIdle: native === 'input' ? ctx.isIdle?.() : undefined,
          aborted: native === 'agent_settled' ? event?.aborted : undefined,
          toolName: event?.toolName,
          toolCallId: event?.toolCallId,
          input,
          isError: event?.isError,
          reason: event?.reason,
        });
        if (metadata) writer.enqueue({ event: metadata, now, store: path.resolve(storeDir()) });
      } catch { /* telemetry never fails a Pi event */ }
      return undefined;
    };
    pi.on(native, native === 'session_shutdown' ? (event, ctx) => {
      capture(event, ctx);
      return writer.close();
    } : capture);
  }
};
