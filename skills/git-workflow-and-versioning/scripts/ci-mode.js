'use strict';

// Whether a project's PR checks run on GitHub CI or locally (git-workflow-and-versioning P18), and the record that
// local checks leave on a PR. Shared by merge-pr.js, local-checks.js, and `brainfab pull`.
//
// The setting is .brainfab/ci.json, committed, and the project's own: a pull writes it once, when it is absent, and
// never changes it after. {"ci": "on" | "off", "reason": "<why>", "checks": [{"name": "...", "run": "<shell command>"}]}.
// No file means "on": GitHub CI is required, as before this setting existed.

const fs = require('fs');
const path = require('path');
const { GLOBAL_CHANGELOGS } = require('./brainfab-git-check');

const SETTING_PATH = '.brainfab/ci.json';
const MODES = ['on', 'off'];
// GitHub's own annotation on a job it refused to start because the account's Actions billing failed.
const BILLING_TEXT = 'The job was not started because recent account payments have failed or your spending limit needs to be increased';
const RECORD_MARKER = 'brainfab-local-checks';

// Reads and validates the setting. A file that exists but is malformed throws: it never silently means "on" or "off".
function readCiSetting(root) {
  const file = path.join(root, SETTING_PATH);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return { mode: 'on', checks: [], recorded: false, reason: `no ${SETTING_PATH}` };
    throw err;
  }
  return parseCiSetting(text);
}

function parseCiSetting(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`${SETTING_PATH} is not valid JSON`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${SETTING_PATH} is not an object`);
  if (!MODES.includes(data.ci)) throw new Error(`${SETTING_PATH}: "ci" must be "on" or "off"`);
  const checks = data.checks === undefined ? [] : data.checks;
  if (!Array.isArray(checks) || !checks.every(c => c && typeof c.name === 'string' && c.name.trim() && typeof c.run === 'string' && c.run.trim())) {
    throw new Error(`${SETTING_PATH}: "checks" must be a list of {"name", "run"} with non-empty strings`);
  }
  const names = checks.map(c => c.name.trim());
  if (new Set(names).size !== names.length) throw new Error(`${SETTING_PATH}: check names must be unique`);
  return { mode: data.ci, checks, recorded: true, reason: typeof data.reason === 'string' ? data.reason : '' };
}

// The default a pull records: a private repository's Actions minutes are billed, a public one's are not.
function defaultSetting(visibility, today) {
  if (visibility === 'PUBLIC') return null;
  if (visibility !== 'PRIVATE' && visibility !== 'INTERNAL') return null;
  return {
    ci: 'off',
    reason: `${visibility.toLowerCase()} repository: GitHub Actions is billed, so PR checks run locally (local-checks.js) until CI is switched on; recorded by brainfab pull on ${today}`,
    checks: [],
  };
}

// What a pull does about the setting: nothing when it is recorded; otherwise record the default for a private
// repository, and report (without writing) when the visibility is unknown or public. visibility() returns
// "PUBLIC" | "PRIVATE" | "INTERNAL", or throws when it cannot tell.
function planCiSetting(root, visibility, today = new Date().toISOString().slice(0, 10)) {
  const file = path.join(root, SETTING_PATH);
  if (fs.existsSync(file)) {
    const setting = readCiSetting(root);
    return { write: null, message: `CI: ${setting.mode} (recorded in ${SETTING_PATH}; pull never changes it)` };
  }
  let seen;
  try { seen = visibility(); } catch (err) {
    return { write: null, message: `CI: on (could not read the repository's visibility: ${err.message}; to run checks locally, record "ci": "off" in ${SETTING_PATH})` };
  }
  const setting = defaultSetting(seen, today);
  if (!setting) return { write: null, message: `CI: on (${String(seen).toLowerCase()} repository; no ${SETTING_PATH} recorded)` };
  return { write: { file, content: `${JSON.stringify(setting, null, 2)}\n` }, message: `CI: off (${String(seen).toLowerCase()} repository); recorded in ${SETTING_PATH}: add the commands your workflows run to its "checks" (until then only the pr-rules checks run locally), commit it in a PR that changes only that file and the changelog, and set "ci": "on" there to switch GitHub CI back on` };
}

// A failed check run GitHub never started for billing: its annotation says so and the job ran no step. Both are
// required, so a step that prints the same words is still a failure.
function isBillingNotStarted(annotations, steps) {
  return Array.isArray(steps) && steps.length === 0
    && Array.isArray(annotations) && annotations.some(a => String(a && a.message || '').includes(BILLING_TEXT));
}

// The id of the Actions job behind a check run, from its details URL; null for anything else.
function jobId(check) {
  const m = String(check && check.detailsUrl || '').match(/\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/);
  return m ? m[1] : null;
}

// The record local-checks.js posts. projectChecks is how many of the setting's own checks ran; with none, the record
// says plainly what ran nowhere, so a pr-rules-only pass is never read as the project's own checks passing.
// The local pr-rules checks stand in for a pr-rules job; any other job GitHub did not start is replaced only by checks.
function uncovered(notStarted) {
  return notStarted.filter(name => name !== 'pr-rules');
}

function renderRecord({ head, passed, mode, notStarted = [], results, projectChecks = 0, bootstrap = false }) {
  const status = passed ? 'pass' : 'fail';
  const why = mode === 'off'
    ? `GitHub CI is off (${SETTING_PATH}${bootstrap ? ', added by this PR to a base branch that has none' : ''})`
    : `GitHub did not start: ${notStarted.join(', ')} (Actions billing)`;
  const missed = mode === 'off' ? 'any workflow of the project\'s own beyond pr-rules' : uncovered(notStarted).join(', ');
  const gap = projectChecks || !missed ? [] : ['', `**Not replaced:** no \`checks\` recorded in ${SETTING_PATH}, so only the pr-rules checks ran; ${missed} ran nowhere.`];
  const rows = results.map(r => `| ${r.name} | \`${r.run.replace(/[|`]/g, ' ')}\` | ${r.code === 0 ? 'pass' : `fail (exit ${r.code})`} |`);
  const tails = results.filter(r => r.code !== 0 && r.output).map(r => `<details><summary>${r.name} output (tail)</summary>\n\n\`\`\`\n${r.output.replace(/```/g, "'''")}\n\`\`\`\n</details>`);
  return [
    `<!-- ${RECORD_MARKER} head=${head} result=${status} checks=${projectChecks} -->`,
    `**Local checks: ${status.toUpperCase()}** on \`${head}\``,
    '',
    `${why}; these ran locally instead (git-workflow-and-versioning P18).`,
    ...gap,
    '',
    '| check | command | result |',
    '|---|---|---|',
    ...rows,
    ...(tails.length ? ['', ...tails] : []),
  ].join('\n');
}

// The newest local-checks record for this head, from the PR author or anyone with a role in the repository.
// Returns { passed, projectChecks, id } or null. A later record replaces an earlier one, so a re-run after a fix counts.
function localRecord(comments, head, author) {
  const re = new RegExp(`^<!-- ${RECORD_MARKER} head=([0-9a-f]{40}) result=(pass|fail) checks=(\\d+) -->`);
  let found = null;
  for (const c of comments || []) {
    const login = c.author && c.author.login;
    if (!login || !(login === author || ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(c.authorAssociation))) continue;
    const m = re.exec(String(c.body || ''));
    if (!m || m[1] !== head) continue;
    found = { passed: m[2] === 'pass', projectChecks: Number(m[3]), id: c.id || c.url || null, login };
  }
  return found;
}

// The setting that judges a PR: the base branch's, so a PR cannot change it for itself. One exception: when the base
// branch has none, a PR that changes that file and, at most, the global changelog P13 requires (nothing else) is judged
// by it, so the PR recording "off" can merge in a repository whose workflows are already disabled, and no code can ride
// on it. A check that ran and failed still blocks it. view needs changedFiles and files (gh pr view --json); readFile(ref)
// returns the text or null.
function isSettingOnly(view) {
  const paths = Array.isArray(view.files) ? view.files.map(f => f.path) : [];
  return paths.includes(SETTING_PATH) && view.changedFiles === paths.length && paths.length <= 2
    && paths.every(p => p === SETTING_PATH || GLOBAL_CHANGELOGS.includes(p)) && new Set(paths).size === paths.length;
}

function effectiveSetting(view, readFile) {
  const base = readFile(view.baseRefName);
  if (base !== null) return { ...parseCiSetting(base), bootstrap: false };
  if (!isSettingOnly(view)) return { mode: 'on', checks: [], recorded: false, reason: `no ${SETTING_PATH}`, bootstrap: false };
  const head = readFile(view.headRefOid);
  if (head !== null) return { ...parseCiSetting(head), bootstrap: true };
  return { mode: 'on', checks: [], recorded: false, reason: `no ${SETTING_PATH}`, bootstrap: false };
}

module.exports = { uncovered, isSettingOnly, effectiveSetting, SETTING_PATH, BILLING_TEXT, RECORD_MARKER, readCiSetting, parseCiSetting, defaultSetting, planCiSetting, isBillingNotStarted, jobId, renderRecord, localRecord };
