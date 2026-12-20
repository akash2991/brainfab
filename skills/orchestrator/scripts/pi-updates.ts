import { watch, type FSWatcher } from 'node:fs';
import { createRequire } from 'node:module';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';

const require = createRequire(import.meta.url);
const updates = require('./updates.js');
const { dbPath } = require('./orchestrator.js');

export default function (pi: ExtensionAPI) {
  let receiver: { file: string; binding: ReturnType<typeof updates.bind>; watcher?: FSWatcher } | undefined;
  function close() {
    const previous = receiver;
    receiver = undefined;
    if (!previous) return;
    previous.watcher?.close();
    try { updates.unbind(previous.file, previous.binding); } catch { /* stale bindings cannot dispatch without a receiver */ }
  }

  function drain(ctx: ExtensionContext) {
    if (!receiver || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    const { file, binding } = receiver;
    const entry = updates.consume(file, binding, process.env.HERDR_PANE_ID, ctx.sessionManager.getSessionFile());
    if (!entry) return;
    // Durable TUI chat only: not editor input, not model context, not a turn.
    pi.appendEntry(updates.ENTRY, entry);
    updates.delivered(file, binding, entry.pulse);
  }

  function tryDrain(ctx: ExtensionContext) {
    try { drain(ctx); } catch (err) { ctx.ui.notify(`Orchestrator update could not be posted: ${String(err)}`, 'warning'); }
  }

  pi.registerEntryRenderer<{ text: string }>(updates.ENTRY, entry => new Text(entry.data?.text || '', 0, 0));
  pi.registerCommand('orchestrator-updates-bind', {
    description: 'Bind scheduled updates to this exact Pi orchestrator conversation (optional record path)',
    handler: async (args, ctx) => {
      if (ctx.mode !== 'tui' || process.env.ORCHESTRATOR_SESSION) throw new Error('bind from the Pi TUI orchestrator, not a worker');
      const file = dbPath({ db: args.trim() || undefined });
      close();
      const binding = updates.bind(file, process.env.HERDR_PANE_ID, ctx.sessionManager.getSessionFile());
      receiver = { file, binding };
      try {
        const watcher = watch(updates.signal(file), () => tryDrain(ctx));
        receiver.watcher = watcher;
        watcher.on('error', () => { close(); ctx.ui.notify('Orchestrator update receiver stopped.', 'warning'); });
      } catch (err) { close(); throw err; }
      tryDrain(ctx);
      ctx.ui.notify('Orchestrator chat bound. Check orch updates status; scheduling requires separate approval and resume.', 'info');
    },
  });
  pi.on('agent_settled', (_event, ctx) => tryDrain(ctx));
  pi.on('session_shutdown', close);
}
