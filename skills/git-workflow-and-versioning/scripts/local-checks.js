#!/usr/bin/env node
'use strict';

// Runs a PR's checks locally when GitHub CI does not (git-workflow-and-versioning P18): CI is off in .brainfab/ci.json
// on the base branch, or GitHub did not start a check job for Actions billing. Runs on a clean checkout of the PR's
// head: first the pr-rules checks with the checker taken from the base branch, as pr-rules.yml does, then each of the
// setting's "checks" in order. Posts the result on the PR as a record merge-pr.js reads; exits 1 when any check fails.
// Usage: local-checks.js <pr-number> [--repo owner/name]

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SETTING_PATH, renderRecord, jobId, uncovered } = require('./ci-mode');
const { ciState, baseFile, originRepo, remoteFor, unwrappedEnv, isPending } = require('./merge-pr');

const TAIL = 60;
// The checker on the base branch, as pr-rules.yml finds it; a base branch not yet on brainfab 7.0.0 has it under its old
// name (FAC-102), so the upgrade PR still runs it. A checker at the repository root (brainfab itself) counts too.
const CHECKERS = [/(^|\/)skills\/git-workflow-and-versioning\/scripts\/brainfab-git-check\.js$/, /(^|\/)skills\/git-workflow-and-versioning\/scripts\/brain-git-check\.js$/];
function findChecker(paths) {
  for (const re of CHECKERS) {
    const found = paths.find(p => re.test(p));
    if (found) return found;
  }
  return null;
}

// Why local checks would stand in for nothing, or null when they are needed: CI is off, or a job never started.
function refusal(view, ci) {
  if (ci.mode === 'off' || ci.notStarted.size) return null;
  if (!(view.statusCheckRollup || []).length) {
    return `no GitHub check has reported on this head and CI is on (no "ci": "off" in ${SETTING_PATH} on ${view.baseRefName}). Wait for CI; if the workflows are disabled on GitHub, record "ci": "off" in ${SETTING_PATH} first, in a PR that changes only that file and the changelog; a base branch not yet on this brainfab version needs the pull PR merged first, with the workflows re-enabled and the PR's body edited or the PR reopened, so GitHub requests the jobs and refuses them for billing (P18)`;
  }
  return 'GitHub CI is on and its checks started; merge on green CI (P12)';
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', env: unwrappedEnv(), maxBuffer: 64 * 1024 * 1024, ...opts });
}

// One check: its exit code and the tail of its combined output.
function exec(name, display, cmd, args, opts) {
  console.log(`local-checks: ${name}: ${display}`);
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  const output = `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}`;
  process.stdout.write(output);
  const code = r.status === null ? 1 : r.status;
  return { name, run: display, code, output: output.trimEnd().split('\n').slice(-TAIL).join('\n') };
}

function main(argv) {
  const usage = 'usage: local-checks.js <pr-number> [--repo owner/name]';
  const flag = argv.indexOf('--repo');
  const rest = flag === -1 ? argv : argv.filter((_, i) => i !== flag && i !== flag + 1);
  if (rest.length !== 1 || !/^\d+$/.test(rest[0])) { console.error(`local-checks: ${usage}`); process.exit(2); }
  const pr = rest[0];
  const repo = flag === -1 ? originRepo() : argv[flag + 1];
  const view = JSON.parse(run('gh', ['pr', 'view', pr, '--repo', repo, '--json', 'title,body,headRefName,headRefOid,baseRefName,statusCheckRollup,author,comments,state,changedFiles,files']));
  if (view.state !== 'OPEN') { console.error(`local-checks: PR #${pr} is ${view.state}, not OPEN`); process.exit(2); }

  const root = run('git', ['rev-parse', '--show-toplevel']).trim();
  const head = run('git', ['rev-parse', 'HEAD']).trim();
  if (head !== view.headRefOid) { console.error(`local-checks: this checkout is at ${head}, the PR head is ${view.headRefOid}; check out the head and run again`); process.exit(2); }
  if (run('git', ['status', '--porcelain'], { cwd: root }).trim()) { console.error('local-checks: the working tree has uncommitted changes; the checks must run on the PR head as pushed'); process.exit(2); }

  // The setting and the checker come from the base branch: a PR cannot weaken the checks that judge it (the setting
  // comes from the PR only when the base branch has none: effectiveSetting).
  const ci = ciState(view, repo, ref => baseFile(repo, ref));
  const notStarted = (view.statusCheckRollup || []).filter(c => !isPending(c) && ci.notStarted.has(jobId(c)));
  const refused = refusal(view, ci);
  if (refused) { console.error(`local-checks: ${refused}. Nothing was run or posted`); process.exit(2); }

  const remote = remoteFor(repo);
  run('git', ['fetch', '--quiet', remote, `refs/heads/${view.baseRefName}:refs/remotes/${remote}/${view.baseRefName}`], { cwd: root });
  const base = `refs/remotes/${remote}/${view.baseRefName}`;
  const checkerPath = findChecker(run('git', ['ls-tree', '-r', '--name-only', base], { cwd: root }).split('\n'));
  const results = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brainfab-local-checks-'));
  try {
    if (!checkerPath) {
      results.push({ name: 'pr-rules', run: 'brainfab-git-check.js', code: 1, output: `brainfab-git-check.js is not on ${view.baseRefName}; pull brainfab first` });
    } else {
      const checker = path.join(tmp, 'brainfab-git-check.js');
      fs.writeFileSync(checker, run('git', ['show', `${base}:${checkerPath}`], { cwd: root }));
      const env = { ...unwrappedEnv(), PR_TITLE: view.title || '', PR_BODY: view.body || '' };
      const opts = { cwd: root, env };
      results.push(exec('pr-rules: branch', `brainfab-git-check.js branch ${view.headRefName}`, process.execPath, [checker, 'branch', view.headRefName], opts));
      results.push(exec('pr-rules: commits', 'brainfab-git-check.js commits', process.execPath, [checker, 'commits', '--base', base, '--head', head], opts));
      results.push(exec('pr-rules: pr', 'brainfab-git-check.js pr', process.execPath, [checker, 'pr', '--base', base, '--head', head], opts));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  for (const c of ci.checks) results.push(exec(c.name, c.run, '/bin/sh', ['-c', c.run], { cwd: root, env: process.env }));

  const passed = results.every(r => r.code === 0);
  const body = renderRecord({ head, passed, mode: ci.mode, bootstrap: ci.bootstrap, notStarted: notStarted.map(c => c.name || c.context), results, projectChecks: ci.checks.length });
  const missed = ci.mode === 'off' ? 'any workflow of the project\'s own beyond pr-rules' : uncovered(notStarted.map(c => c.name || c.context)).join(', ');
  if (!ci.checks.length && missed) console.error(`local-checks: warning: no checks recorded in ${SETTING_PATH}, so only the pr-rules checks ran; ${missed} ran nowhere`);
  run('gh', ['pr', 'comment', pr, '--repo', repo, '--body-file', '-'], { input: body });
  console.log(`local-checks: ${passed ? 'PASS' : 'FAIL'} on ${head}; recorded on PR #${pr}`);
  process.exit(passed ? 0 : 1);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { findChecker, refusal };
