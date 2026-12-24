#!/usr/bin/env node
'use strict';

// The command every command-hook harness runs: `collect.cjs <harness>`, native hook payload on stdin.
// It writes one event (core.cjs). When run directly it prints the harness's empty response; the installed shell
// launcher suppresses this process's output and owns the no-op reply even if Node or this file cannot load.

const { REGISTRY, record } = require('./core.cjs');

const harness = process.argv[2];
const entry = REGISTRY.harnesses[harness];
let done = false;

function finish(input) {
  if (done) return;
  done = true;
  if (entry && input) {
    let payload;
    try { payload = JSON.parse(input); } catch { payload = null; }
    if (payload) record(harness, payload);
  }
  process.stdout.write(entry?.stdout || '', () => process.exit(0));
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { if (input.length < 4_000_000) input += chunk; });
process.stdin.on('end', () => finish(input));
process.stdin.on('error', () => finish(''));
setTimeout(() => finish(input), 1500).unref();
