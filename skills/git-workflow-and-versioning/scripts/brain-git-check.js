#!/usr/bin/env node
'use strict';

// Migration code (FAC-102): brainfab-git-check.js was named brain-git-check.js before 7.0.0. Git hooks written
// by install-hooks.js then, and the pr-rules workflow copied from templates/pr-rules.yml then, still run this name:
// the hooks from the installed skill, the workflow from a copy in $RUNNER_TEMP taken from the base branch. This runs
// the real check either way, and is removed in a major release after 7.x; rerun install-hooks.js and recopy the workflow before then.

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const NAME = 'brainfab-git-check.js';

// Beside the installed skill, or, in the workflow's temp copy, taken from the base branch like the old workflow does,
// so a pull request cannot supply its own checker.
function checker() {
  const sibling = path.join(__dirname, NAME);
  if (fs.existsSync(sibling)) return sibling;
  const base = process.env.BASE_REF;
  if (!base) return null;
  const listed = execFileSync('git', ['ls-tree', '-r', '--name-only', `origin/${base}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
    .split('\n').find(file => file.endsWith(`/skills/git-workflow-and-versioning/scripts/${NAME}`));
  if (!listed) return null;
  fs.writeFileSync(sibling, execFileSync('git', ['show', `origin/${base}:${listed}`]));
  return sibling;
}

const real = checker();
if (!real) {
  console.error(`${NAME} not found beside ${__filename} or on the base branch; pull brainfab first`);
  process.exit(1);
}
process.stderr.write('brain-git-check.js is now brainfab-git-check.js: rerun install-hooks.js and recopy templates/pr-rules.yml\n');
const result = spawnSync(process.execPath, [real, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
