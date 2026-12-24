'use strict';

// Pi's recorder child. IPC carries one already-normalized event at a time so slow native ACL
// checks cannot hold the agent's callbacks or put unbounded data in the process channel.
const { fork } = require('node:child_process');
const path = require('node:path');

const MAX_PENDING = 64; // Includes the in-flight append.
const SHUTDOWN_MS = 750;

function writeJob({ event, now, store }, append = require('./core.cjs').append) {
  if (typeof store !== 'string' || !path.isAbsolute(store)) return false; // Never fall back to the child's default.
  return append(event, { now, env: { AGENT_BRAIN_TELEMETRY_DIR: store } });
}

// Only a plain Node executable is known to interpret the module passed to fork. Pi's
// Bun standalone executable runs its embedded CLI instead. Never guess a Node from PATH.
function piWriterExecPath(host = process, isSea = () => require('node:sea').isSea()) {
  const { node, bun, deno, electron, nw } = host.versions || {};
  if (host.release?.name !== 'node' || bun || deno || electron || nw ||
      typeof node !== 'string' || !/^\d+\.\d+\.\d+$/.test(node) || Number(node.split('.')[0]) < 22 ||
      typeof host.execPath !== 'string' || !path.isAbsolute(host.execPath)) return null;
  try { return isSea() ? null : host.execPath; } catch { return null; }
}

function piWriterLauncher(host = process, forkWorker = fork, isSea) {
  const execPath = piWriterExecPath(host, isSea);
  if (!execPath) return null;
  return () => forkWorker(__filename, [], {
    execPath, execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  });
}

function createPiWriter({ launch = piWriterLauncher(), schedule = setImmediate, deadline = setTimeout,
  cancel = clearTimeout, capacity = MAX_PENDING, shutdownMs = SHUTDOWN_MS } = {}) {
  if (!launch) return null;
  const queue = [];
  let child, busy = false, scheduled = false, closing;

  function reset(force) {
    const worker = child;
    child = undefined;
    busy = false;
    queue.length = 0;
    if (worker) {
      try { if (worker.connected) worker.disconnect(); } catch { /* Best effort; never wait for exit. */ }
      try { if (force) worker.kill('SIGKILL'); } catch { /* The worker may already have exited. */ }
    }
    if (closing) {
      const { timer, resolve } = closing;
      closing = undefined;
      cancel(timer);
      resolve();
    }
  }

  function pump() {
    scheduled = false;
    if (busy) return;
    if (!queue.length) { if (closing) reset(false); return; }
    try {
      if (!child) {
        const worker = launch();
        child = worker;
        worker.on('message', message => {
          if (worker !== child || !busy || message !== 'done') return;
          busy = false;
          kick();
        });
        for (const event of ['error', 'exit', 'disconnect']) worker.on(event, () => {
          if (worker === child) reset(event !== 'exit');
        });
        worker.unref();
        worker.channel?.unref();
      }
      const worker = child;
      busy = true;
      worker.send(queue.shift(), error => { if (error && worker === child) reset(true); });
    } catch { reset(true); }
  }

  function kick() {
    if (!scheduled) { scheduled = true; schedule(pump); }
  }

  return {
    enqueue(job) {
      if (closing || queue.length + Number(busy) >= capacity) return false;
      queue.push(job);
      kick();
      return true;
    },
    close() {
      if (closing) return closing.promise;
      if (!busy && !queue.length) { reset(false); return; }
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      closing = { promise, resolve, timer: deadline(() => reset(true), shutdownMs) };
      kick();
      return promise;
    },
  };
}

if (require.main === module && process.connected && piWriterExecPath()) {
  const { append } = require('./core.cjs');
  process.on('disconnect', () => process.exit(0));
  process.on('message', job => {
    // append rechecks the directory chain before open and actual shard before each write.
    try { writeJob(job, append); } finally { if (process.connected) process.send('done', () => {}); }
  });
}

module.exports = { createPiWriter, piWriterExecPath, piWriterLauncher, writeJob };
