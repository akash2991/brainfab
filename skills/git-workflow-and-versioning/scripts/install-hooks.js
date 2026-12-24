#!/usr/bin/env node
'use strict';

// Installs the git hooks that run brainfab-git-check.js: commit-msg (P3, P4) and pre-push (P5).
// Run from inside the project's checkout or any of its worktrees; hooks are shared by all of them.
// An existing hook that this script did not write is left alone and reported, never overwritten.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MARKER = '# brainfab-git-check hook';
// FAC-102: the marker hooks written before 7.0.0 carry; they are this script's own and are replaced.
const LEGACY_MARKER = '# brain-git-check hook';
const CHECK = path.join(__dirname, 'brainfab-git-check.js');

// Single-quote a value for the POSIX shell so nothing in a path is executed.
function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

// A checkout that predates brainfab pull has no check script: warn and let the commit or push through,
// instead of failing every command with MODULE_NOT_FOUND.
function hookBody(name, checkPath) {
  // FAC-102: a worktree that has not merged the 7.0.0 pull has the checker only under its old folder and name.
  const legacy = checkPath.replace(/^\.brainfab\//, '.agent-brain/').replace(/brainfab-git-check\.js$/, 'brain-git-check.js');
  const run = name === 'commit-msg'
    ? `node "$CHECK" commit-msg "$1"`
    : `node "$CHECK" push`;
  return [
    '#!/bin/sh', MARKER,
    'ROOT="$(git rev-parse --show-toplevel)"',
    `CHECK="$ROOT"/${shellQuote(checkPath)}`,
    ...(legacy === checkPath ? [] : [`if [ ! -f "$CHECK" ]; then CHECK="$ROOT"/${shellQuote(legacy)}; fi`]),
    'if [ ! -f "$CHECK" ]; then echo "brainfab-git-check: $CHECK not found; skipping" >&2; exit 0; fi',
    run,
    '',
  ].join('\n');
}

function install(hooksDir, checkPathFromRoot) {
  const results = [];
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const name of ['commit-msg', 'pre-push']) {
    const file = path.join(hooksDir, name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (current !== null && !current.includes(MARKER) && !current.split('\n').includes(LEGACY_MARKER)) {
      results.push(`${name}: skipped, a hook this script did not write is already there (${file})`);
      continue;
    }
    fs.writeFileSync(file, hookBody(name, checkPathFromRoot), { mode: 0o755 });
    results.push(`${name}: installed`);
  }
  return results;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

if (require.main === module) {
  const root = git(['rev-parse', '--show-toplevel']);
  const hooksDir = path.resolve(git(['rev-parse', '--git-path', 'hooks']));
  const rel = path.relative(root, CHECK).split(path.sep).join('/');
  for (const line of install(hooksDir, rel)) console.log(line);
}

module.exports = { hookBody, install, MARKER, shellQuote };
