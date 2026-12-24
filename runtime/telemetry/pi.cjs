'use strict';

// Pi extension for factory telemetry. Normalize inline, then pass only metadata to a bounded writer
// child. Native ACL checks must not hold input or tool-completion callbacks open.

const path = require('node:path');

// The registry selects events, but this adapter only knows how to interpret these native signals.
const supportedEvents = new Map([
  ['session_start', 'session.start'], ['input', 'prompt'], ['tool_execution_end', 'tool'],
  ['agent_start', 'run.start'], ['agent_settled', 'run.settled'], ['session_compact', 'compact'],
  ['session_compact_failed', 'compact.failed'], ['session_shutdown', 'session.end'],
]);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const ownObject = (object, key) => isObject(object) && Object.hasOwn(object, key) && isObject(object[key]) ? object[key] : undefined;

function validPiEventMap(mapping) {
  return !!isObject(mapping) && Object.hasOwn(mapping, 'session_shutdown') &&
    Object.entries(mapping).every(([native, kind]) => supportedEvents.has(native) && supportedEvents.get(native) === kind);
}

module.exports = function factoryTelemetry(pi, { createWriter } = {}) {
  let prepareRecord, store, entry, events, writer;
  try {
    const core = require('./core.cjs');
    entry = ownObject(ownObject(core.REGISTRY, 'harnesses'), 'pi');
    const mapping = ownObject(entry, 'events');
    if (entry?.format !== 'pi-extension' || !validPiEventMap(mapping)) return;
    events = Object.keys(mapping);
    ({ prepareRecord } = core);
    store = core.storeDir(); // Validate before attaching handlers or creating the writer.
    writer = (createWriter || require('./pi-writer.cjs').createPiWriter)();
    if (!writer) return; // A standalone or otherwise unsupported host must not launch another Pi.
  } catch { return; }
  // Hold input from tool_call until tool_execution_end. That event reports the final agent-visible status,
  // after tool_result overrides, not the shell's original outcome.
  const inputs = new Map();
  if (events.includes('tool_execution_end')) pi.on('tool_call', event => {
    try {
      if (typeof event?.toolCallId !== 'string') return undefined;
      if (inputs.size >= 256) inputs.delete(inputs.keys().next().value);
      inputs.set(event.toolCallId, event.input);
    } catch { /* telemetry never fails a Pi event */ }
    return undefined;
  });
  for (const native of events) {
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
        const payload = { event: native, sessionId: typeof session === 'string' ? session : undefined, cwd, model: ctx?.model?.id };
        // Failure and abort are the same timing boundary. Do not inspect the compaction payload.
        if (native !== 'session_compact_failed') Object.assign(payload, {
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
        const metadata = prepareRecord('pi', payload, { entry });
        if (metadata) writer.enqueue({ event: metadata, now, store });
      } catch { /* telemetry never fails a Pi event */ }
      return undefined;
    };
    pi.on(native, native === 'session_shutdown' ? (event, ctx) => {
      capture(event, ctx);
      return writer.close();
    } : capture);
  }
};

// Installer preflight uses the release adapter's contract without initializing telemetry.
module.exports.validPiEventMap = validPiEventMap;
