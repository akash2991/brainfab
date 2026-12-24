#!/usr/bin/env node
'use strict';

// Antigravity (agy) PreToolUse hook for the branch guard (guard.cjs).
// Configured in .agents/hooks.json under "agent-brain-branch-guard" (matcher: "run_command|manage_task").
// Workspace PreToolUse hooks in Antigravity fail open on non-zero exit or malformed JSON, so
// every refusal — including unreadable input, missing guard module, missing command on a
// matched run_command/send_input call, or an internal check failure — emits a valid protojson
// deny response and exits 0. Allowed calls emit an explicit {"decision":"allow"} for compatibility
// across Antigravity CLI versions (including releases prior to 1.5.30 that denied missing decisions).

function respond(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

function deny(reason) {
  respond({ decision: 'deny', reason });
}

let checkCommand;
try {
  ({ checkCommand } = require('./guard.cjs'));
  if (typeof checkCommand !== 'function') throw new Error('checkCommand export missing');
} catch (error) {
  deny(`Blocked by the branch guard (FAC-47): guard module failed to load (${error.message}).`);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let event;
  try {
    event = JSON.parse(input);
  } catch (error) {
    deny(`Blocked by the branch guard (FAC-47): it could not read this tool call (${error.message}).`);
  }
  const toolCall = event && typeof event === 'object' ? event.toolCall : null;
  const toolName = toolCall && typeof toolCall.name === 'string' ? toolCall.name : null;
  const args = toolCall && toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : null;
  if (toolName === 'manage_task') {
    const action = args && typeof args.Action === 'string' ? args.Action : null;
    if (action !== 'send_input') respond({ decision: 'allow' });
    // Terminal input can be split across multiple send_input calls before a newline submits the
    // command, so per-chunk inspection cannot reliably validate the assembled command. Fail closed
    // and direct agents to run_command (or the verified cleanup scripts).
    deny('Blocked by the branch guard (FAC-47): sending raw terminal input via `manage_task` (`send_input`) cannot be safely inspected across chunks. Run shell commands with `run_command` instead.');
  }
  // Explicitly unrelated tool calls pass through; missing/malformed tool calls or `run_command`
  // calls without a string command are denied fail-closed.
  if (toolName && toolName !== 'run_command') respond({ decision: 'allow' });
  const command = args
    ? (args.CommandLine !== undefined ? args.CommandLine
      : (args.commandLine !== undefined ? args.commandLine : args.command))
    : undefined;
  if (typeof command !== 'string') {
    deny('Blocked by the branch guard (FAC-47): run_command tool call is missing a readable command string.');
  }
  let refusal;
  try { refusal = checkCommand(command); } catch (error) {
    deny(`Blocked by the branch guard (FAC-47): it failed while checking this command (${error.message}).`);
  }
  if (refusal) deny(refusal);
  respond({ decision: 'allow' });
});
