import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

// Loaded with `pi -e` into a Pi orchestrator only. The orchestrator_watch tool
// runs `orchestrator.js watch` in the background; each event it prints becomes
// one message that starts a turn when Pi is idle (or follows the current one).
// No event, no message, no model call. The watcher stops on its own when the
// project is released; this session ending stops it too.
const require = createRequire(import.meta.url);
const CLI = require.resolve('./orchestrator.js');

export default function (pi: ExtensionAPI) {
  let child: ChildProcess | undefined;
  const stop = () => { child?.kill(); child = undefined; };

  pi.registerTool({
    name: 'orchestrator_watch',
    label: 'Orchestrator watch',
    description: 'Start (or restart) the quiet orchestrator watcher for this project. It wakes you with a short message only when a PR opens, merges or closes, a worker resolves, is blocked, needs the owner, holds an undelivered prompt, or stalls.',
    promptGuidelines: ['Call orchestrator_watch once after `orchestrator.js start` succeeds in a Pi orchestrator, with the same db if start had --db; never poll workers on a timer.'],
    parameters: Type.Object({ db: Type.Optional(Type.String({ description: 'The record path, only when start was given --db' })) }),
    async execute(_id, params: { db?: string }) {
      if (process.env.ORCHESTRATOR_SESSION) throw new Error('orchestrator_watch runs in the orchestrator, not in a worker');
      stop();
      const proc = spawn(process.env.ORCHESTRATOR_NODE || 'node', [CLI, 'watch', ...(params.db ? ['--db', params.db] : [])], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      child = proc;
      let err = '';
      proc.stderr?.on('data', d => { err = (err + d).slice(-500); });
      proc.stdout?.setEncoding('utf8');
      proc.stdout?.on('data', (text: string) => {
        if (child !== proc || !text.trim()) return;
        pi.sendMessage({ customType: 'orchestrator-watch', content: `[orchestrator watch]\n${text.trim()}`, display: true },
          { triggerTurn: true, deliverAs: 'followUp' });
      });
      proc.on('exit', code => {
        if (child !== proc) return;
        child = undefined;
        // 4: released or taken over, 5: replaced. Neither is news.
        if (code && code !== 4 && code !== 5) pi.sendMessage({ customType: 'orchestrator-watch', content: `[orchestrator watch] stopped: ${err.trim() || `exit ${code}`}`, display: true },
          { triggerTurn: true, deliverAs: 'followUp' });
      });
      return { content: [{ type: 'text', text: 'Watching. You will get a message only when something changes.' }], details: {} };
    },
  });
  pi.on('session_shutdown', stop);
}
