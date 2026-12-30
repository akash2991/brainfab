'use strict';

// git-workflow-and-versioning P18: GitHub CI on or off, the billing bypass, and the local-checks record.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ciMode = require('../skills/git-workflow-and-versioning/scripts/ci-mode');
const { mergeBlockers, ciState } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
const { findChecker, refusal } = require('../skills/git-workflow-and-versioning/scripts/local-checks');
const { spawnSync, execFileSync } = require('child_process');
const check = require('../skills/git-workflow-and-versioning/scripts/brainfab-git-check');
const pn = text => check.parseNumstat(text.replace(/\n/g, '\0'));
// Captured from a private repository whose Actions billing failed (FAC-140): GitHub's own job and annotations.
const REAL_JOB = require('./fixtures/billing-job.json');
const REAL_ANNOTATIONS = require('./fixtures/billing-annotations.json');

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const JOB = id => `https://github.com/o/r/actions/runs/1/job/${id}`;
const BILLING = REAL_ANNOTATIONS;
const pr = (over = {}) => ({
  state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low - docs only', headRefOid: HEAD, baseRefName: 'main',
  author: { login: 'agent' }, reviews: [], comments: [], statusCheckRollup: [], ...over,
});
const record = (passed, head = HEAD, login = 'agent', projectChecks = 1) => ({
  author: { login }, authorAssociation: 'NONE', id: `c-${passed}-${head}`,
  body: ciMode.renderRecord({ head, passed, mode: 'off', projectChecks, results: [{ name: 'pr-rules: pr', run: 'brainfab-git-check.js pr', code: passed ? 0 : 1, output: 'x' }] }),
});
// The CI facts for a PR whose base branch holds `setting` (null: no file), with GitHub's job data per job id.
const state = (view, setting, jobs = {}, headSetting = null) => ciState(view, 'o/r', ref => {
  if (ref === view.baseRefName) return setting === null ? null : JSON.stringify(setting);
  assert.strictEqual(ref, view.headRefOid, 'the PR\'s own setting is read at its head commit');
  return headSetting === null ? null : JSON.stringify(headSetting);
}, route => {
  const id = route.match(/\/(\d+)(?:\/annotations)?$/)[1];
  return route.endsWith('/annotations') ? jobs[id].annotations : { steps: jobs[id].steps };
});
const blockers = (view, setting, jobs) => mergeBlockers(view, { ci: state(view, setting, jobs) }).blockers;

test('CI off: no GitHub checks needed; a passing local record for the head is', () => {
  const off = { ci: 'off', reason: 'private repo' };
  assert.match(blockers(pr(), off).join(), /CI is off.*no local-checks record/);
  assert.deepStrictEqual(blockers(pr({ comments: [record(true)] }), off), []);
  assert.match(blockers(pr({ comments: [record(false)] }), off).join(), /local checks failed/);
  assert.match(blockers(pr({ comments: [record(true, OTHER)] }), off).join(), /no local-checks record/, 'a record for another head does not count');
  assert.deepStrictEqual(blockers(pr({ comments: [record(false), record(true)] }), off), [], 'the newest record wins');
  assert.match(blockers(pr({ comments: [record(true, HEAD, 'stranger')] }), off).join(), /no local-checks record/, 'only the author or a repository role');
});

test('CI off: a check that really ran and failed still blocks', () => {
  const view = pr({ comments: [record(true)], statusCheckRollup: [{ name: 'pr-rules', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: JOB(7) }] });
  assert.match(blockers(view, { ci: 'off' }, { 7: { annotations: [], steps: [{ name: 'run', conclusion: 'failure' }] } }).join(), /CI is not green: pr-rules/);
});

test('CI on and green: merges as before, no local record needed', () => {
  const view = pr({ statusCheckRollup: [{ name: 'pr-rules', conclusion: 'SUCCESS', status: 'COMPLETED', detailsUrl: JOB(7) }] });
  assert.deepStrictEqual(blockers(view, null), []);
  assert.deepStrictEqual(blockers(view, { ci: 'on' }), []);
  assert.match(blockers(pr(), null).join(), /no CI checks have reported/, 'CI on with nothing reported still waits');
});

test('CI on and really failing: blocks, and a local record does not clear it', () => {
  const view = pr({ comments: [record(true)], statusCheckRollup: [{ name: 'pr-rules', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: JOB(7) }] });
  const jobs = { 7: { annotations: [{ message: 'Process completed with exit code 1.' }], steps: [{ name: 'check' }] } };
  assert.match(blockers(view, null, jobs).join(), /CI is not green: pr-rules/);
  // A step that prints GitHub's billing words is still a job that ran.
  assert.match(blockers(view, null, { 7: { annotations: BILLING, steps: [{ name: 'check' }] } }).join(), /CI is not green: pr-rules/);
});

test('CI on, the job never started because of billing: bypassed only with a passing local record', () => {
  const rollup = [{ name: 'pr-rules', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: JOB(7) }];
  const jobs = { 7: { annotations: BILLING, steps: [] } };
  assert.match(blockers(pr({ statusCheckRollup: rollup }), null, jobs).join(), /GitHub did not start pr-rules \(Actions billing\).*no local-checks record/);
  assert.deepStrictEqual(blockers(pr({ statusCheckRollup: rollup, comments: [record(true)] }), null, jobs), []);
  assert.match(blockers(pr({ statusCheckRollup: rollup, comments: [record(false)] }), null, jobs).join(), /local checks failed/);
  // One job blocked by billing does not excuse another that ran and failed.
  const both = [...rollup, { name: 'web', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: JOB(8) }];
  assert.match(blockers(pr({ statusCheckRollup: both, comments: [record(true)] }), null, { ...jobs, 8: { annotations: [], steps: [{}] } }).join(), /CI is not green: web/);
});

test('the setting is validated; a malformed file never silently decides', () => {
  assert.strictEqual(ciMode.parseCiSetting('{"ci":"off"}').mode, 'off');
  assert.deepStrictEqual(ciMode.parseCiSetting('{"ci":"on","checks":[{"name":"t","run":"npm test"}]}').checks, [{ name: 't', run: 'npm test' }]);
  for (const bad of ['', '[]', '{"ci":"maybe"}', '{"ci":"off","checks":[{"name":"t"}]}', '{"ci":"off","checks":[{"name":"t","run":"a"},{"name":"t","run":"b"}]}']) {
    assert.throws(() => ciMode.parseCiSetting(bad), /ci\.json/, bad);
  }
  assert.throws(() => ciState(pr(), 'o/r', () => 'not json', () => ({})), /ci\.json/);
  assert.strictEqual(ciMode.jobId({ detailsUrl: JOB(42) }), '42');
  assert.strictEqual(ciMode.jobId({ detailsUrl: 'https://ci.example/build/42' }), null);
});

test('brainfab pull records "off" once for a private repository and never changes a recorded setting', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-mode-'));
  try {
    const priv = ciMode.planCiSetting(root, () => 'PRIVATE', '2026-12-31');
    assert.strictEqual(JSON.parse(priv.write.content).ci, 'off');
    assert.match(JSON.parse(priv.write.content).reason, /private repository.*2026-12-31/);
    assert.strictEqual(priv.write.file, path.join(root, ciMode.SETTING_PATH));
    assert.strictEqual(ciMode.planCiSetting(root, () => 'PUBLIC').write, null, 'public stays on, nothing written');
    const unknown = ciMode.planCiSetting(root, () => { throw new Error('not a GitHub repository'); });
    assert.strictEqual(unknown.write, null);
    assert.match(unknown.message, /CI: on.*not a GitHub repository/);
    fs.mkdirSync(path.join(root, '.brainfab'));
    fs.writeFileSync(path.join(root, ciMode.SETTING_PATH), '{"ci":"on"}\n');
    const kept = ciMode.planCiSetting(root, () => 'PRIVATE');
    assert.strictEqual(kept.write, null, 'a recorded setting is the project\'s own');
    assert.match(kept.message, /CI: on \(recorded/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the billing case matches what GitHub really returns for a job it never started', () => {
  assert.deepStrictEqual(REAL_JOB.steps, []);
  assert.strictEqual(REAL_JOB.conclusion, 'failure');
  assert.ok(ciMode.isBillingNotStarted(REAL_ANNOTATIONS, REAL_JOB.steps));
  // Other billing wording is not matched: it fails safe, as a failed check that blocks.
  assert.ok(!ciMode.isBillingNotStarted([{ message: 'The account is locked due to a billing issue.' }], []));
  const rollup = [{ name: REAL_JOB.name, conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: JOB(REAL_JOB.id) }];
  const jobs = { [REAL_JOB.id]: { annotations: REAL_ANNOTATIONS, steps: REAL_JOB.steps } };
  assert.deepStrictEqual(blockers(pr({ statusCheckRollup: rollup, comments: [record(true)] }), null, jobs), []);
});

test('a PR that adds only the setting to a base branch without one is judged by it; otherwise the base branch decides', () => {
  const only = { changedFiles: 1, files: [{ path: ciMode.SETTING_PATH }] };
  const view = pr({ comments: [record(true)], ...only });
  const bootstrap = state(view, null, {}, { ci: 'off' });
  assert.strictEqual(bootstrap.mode, 'off');
  assert.strictEqual(bootstrap.bootstrap, true);
  assert.deepStrictEqual(mergeBlockers(view, { ci: bootstrap }).blockers, [], 'workflows already disabled: nothing reported, the local record gates');
  const onBase = state(view, { ci: 'on' }, {}, { ci: 'off' });
  assert.strictEqual(onBase.mode, 'on', 'a PR cannot switch off a recorded setting for itself');
  assert.match(mergeBlockers(view, { ci: onBase }).blockers.join(), /no CI checks have reported/);
  // Any other change in the same PR: the exception does not apply, so nothing can ride on it.
  // The changelog line P13 requires may come with it: the PR the rules document must be able to pass its own checks.
  const withLog = pr({ comments: [record(true)], changedFiles: 2, files: [{ path: ciMode.SETTING_PATH }, { path: 'docs/CHANGELOG.md' }] });
  assert.strictEqual(state(withLog, null, {}, { ci: 'off' }).bootstrap, true);
  // The inventory of an installed project, which tracks brainfab's own .brainfab/CHANGELOG.md.
  const { live } = check.changelogInventory(null, 'HEAD', ['docs/CHANGELOG.md', '.brainfab/CHANGELOG.md', '.brainfab/install-state.json', ciMode.SETTING_PATH, 'src/app.js']);
  assert.deepStrictEqual(live, ['docs/CHANGELOG.md'], 'brainfab\'s installed changelog is not a P13 changelog');
  assert.deepStrictEqual(check.checkChangelog(pn(`1\t0\t${ciMode.SETTING_PATH}\n1\t0\tdocs/CHANGELOG.md`), live), [], 'that PR passes P13');
  assert.notDeepStrictEqual(check.checkChangelog(pn(`1\t0\t${ciMode.SETTING_PATH}`), live), [], 'without the line it fails P13');
  for (const other of [{ changedFiles: 2, files: [{ path: ciMode.SETTING_PATH }, { path: 'src/app.js' }] }, { changedFiles: 3, files: [{ path: ciMode.SETTING_PATH }, { path: 'docs/CHANGELOG.md' }, { path: 'src/x.js' }] }, { changedFiles: 1, files: [{ path: 'docs/CHANGELOG.md' }] }, { changedFiles: 101, files: [{ path: ciMode.SETTING_PATH }] }, {}]) {
    const v = pr({ comments: [record(true)], ...other });
    assert.strictEqual(state(v, null, {}, { ci: 'off' }).mode, 'on', JSON.stringify(other));
    assert.match(mergeBlockers(v, { ci: state(v, null, {}, { ci: 'off' }) }).blockers.join(), /no CI checks have reported/);
  }
  // A real failure still blocks the bootstrap PR.
  const failing = pr({ comments: [record(true)], ...only, statusCheckRollup: [{ name: 'web', conclusion: 'FAILURE', status: 'COMPLETED', detailsUrl: JOB(9) }] });
  assert.match(mergeBlockers(failing, { ci: state(failing, null, { 9: { annotations: [], steps: [{}] } }, { ci: 'off' }) }).blockers.join(), /CI is not green: web/);
});

test('a record with no project checks says what ran nowhere', () => {
  const none = ciMode.renderRecord({ head: HEAD, passed: true, mode: 'on', notStarted: ['test'], projectChecks: 0, results: [] });
  assert.match(none, /checks=0 -->/);
  assert.match(none, /\*\*Not replaced:\*\*.*test ran nowhere/);
  assert.doesNotMatch(ciMode.renderRecord({ head: HEAD, passed: true, mode: 'on', notStarted: ['pr-rules'], projectChecks: 0, results: [] }), /Not replaced/, 'the local pr-rules checks replace a pr-rules job');
  assert.match(ciMode.renderRecord({ head: HEAD, passed: true, mode: 'on', notStarted: ['pr-rules', 'web'], projectChecks: 0, results: [] }), /; web ran nowhere/);
  assert.doesNotMatch(ciMode.renderRecord({ head: HEAD, passed: true, mode: 'off', projectChecks: 2, results: [] }), /Not replaced/);
  assert.strictEqual(ciMode.localRecord([record(true, HEAD, 'agent', 0)], HEAD, 'agent').projectChecks, 0);
  // A record that ran fewer checks than the setting now lists does not count.
  const two = { ci: 'off', checks: [{ name: 'a', run: 'true' }, { name: 'b', run: 'true' }] };
  assert.match(blockers(pr({ comments: [record(true, HEAD, 'agent', 1)] }), two).join(), /ran 1 of the 2 checks/);
  assert.deepStrictEqual(blockers(pr({ comments: [record(true, HEAD, 'agent', 2)] }), two), []);
});

test('local-checks refuses when nothing would be replaced, and says why', () => {
  const on = { mode: 'on', notStarted: new Set() };
  assert.match(refusal(pr(), on), /no GitHub check has reported.*record "ci": "off"/);
  assert.match(refusal(pr({ statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] }), on), /checks started/);
  assert.strictEqual(refusal(pr(), { mode: 'off', notStarted: new Set() }), null);
  assert.strictEqual(refusal(pr(), { mode: 'on', notStarted: new Set(['7']) }), null);
});

test('local-checks finds the checker on the base branch, under its pre-7.0.0 name too', () => {
  const now = '.agents/skills/git-workflow-and-versioning/scripts/brainfab-git-check.js';
  const old = '.agents/skills/git-workflow-and-versioning/scripts/brain-git-check.js'; // migration (FAC-102)
  assert.strictEqual(findChecker(['a', old, now]), now);
  assert.strictEqual(findChecker(['a', old]), old);
  assert.strictEqual(findChecker(['a']), null);
});

test('brainfab pull reports the setting, never writes on a dry run, and survives a malformed file', () => {
  const cli = path.join(__dirname, 'brainfab.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-pull-'));
  const env = { ...process.env };
  delete env.GH_REPO; // with it, gh would resolve a real repository instead of the temp one
  const pull = () => spawnSync(process.execPath, [cli, 'pull', '--target', root, '--dry-run'], { encoding: 'utf8', env });
  try {
    execFileSync('git', ['init', '-q', root]);
    let r = pull();
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /CI: on \(could not read the repository's visibility/);
    assert.ok(!fs.existsSync(path.join(root, ciMode.SETTING_PATH)), 'a dry run writes nothing');
    fs.mkdirSync(path.join(root, '.brainfab'));
    fs.writeFileSync(path.join(root, ciMode.SETTING_PATH), '{"ci":');
    r = pull();
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /CI: not decided: .*ci\.json is not valid JSON/);
    fs.writeFileSync(path.join(root, ciMode.SETTING_PATH), '{"ci":"off"}\n');
    assert.match(pull().stdout, /CI: off \(recorded in \.brainfab\/ci\.json; pull never changes it\)/);
    assert.strictEqual(fs.readFileSync(path.join(root, ciMode.SETTING_PATH), 'utf8'), '{"ci":"off"}\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
