'use strict';

// git-workflow-and-versioning P18: GitHub CI on or off, the billing bypass, and the local-checks record.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ciMode = require('../skills/git-workflow-and-versioning/scripts/ci-mode');
const { mergeBlockers, ciState } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const JOB = id => `https://github.com/o/r/actions/runs/1/job/${id}`;
const BILLING = [{ message: `${ciMode.BILLING_TEXT}. Please check the 'Billing & plans' section in your settings` }];
const pr = (over = {}) => ({
  state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low - docs only', headRefOid: HEAD, baseRefName: 'main',
  author: { login: 'agent' }, reviews: [], comments: [], statusCheckRollup: [], ...over,
});
const record = (passed, head = HEAD, login = 'agent') => ({
  author: { login }, authorAssociation: 'NONE', id: `c-${passed}-${head}`,
  body: ciMode.renderRecord({ head, passed, mode: 'off', results: [{ name: 'pr-rules: pr', run: 'brainfab-git-check.js pr', code: passed ? 0 : 1, output: 'x' }] }),
});
// The CI facts for a PR whose base branch holds `setting` (null: no file), with GitHub's job data per job id.
const state = (view, setting, jobs = {}) => ciState(view, 'o/r', () => (setting === null ? null : JSON.stringify(setting)), route => {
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
