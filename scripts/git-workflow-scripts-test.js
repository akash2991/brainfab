'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { execFileSync, spawnSync } = require('child_process');
const os = require('os');
const path = require('path');
const check = require('../skills/git-workflow-and-versioning/scripts/brainfab-git-check');
const { mergeBlockers } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
const { install, MARKER } = require('../skills/git-workflow-and-versioning/scripts/install-hooks');
const { checkCommitMessage } = check;
const pn = text => check.parseNumstat(text.replace(/\n/g, '\0'));

const GOOD = [
  'feat(login): add the login form [ENG-123]',
  '',
  'why: users need to sign in',
  '',
  'Model: claude-opus-5-5',
  'Thinking-effort: high',
  'Harness: claude-code',
].join('\n');

test('a complete commit message passes', () => {
  assert.deepStrictEqual(check.checkCommitMessage(GOOD, {}), []);
});

test('a commit message without ticket id or trailers fails with one error per gap', () => {
  const errors = check.checkCommitMessage('fix: stuff', {});
  assert.strictEqual(errors.length, 4);
  assert.match(errors[0], /subject must be/);
  assert.ok(errors.some(e => /Thinking-effort/.test(e)));
});

test('comment lines from git are ignored', () => {
  assert.deepStrictEqual(check.checkCommitMessage(`${GOOD}\n# Please enter the commit message`, {}), []);
});

test('LINEAR_TEAM narrows the ticket pattern', () => {
  assert.strictEqual(check.checkCommitMessage(GOOD, { LINEAR_TEAM: 'ENG' }).length, 0);
  assert.strictEqual(check.checkCommitMessage(GOOD, { LINEAR_TEAM: 'OPS' }).length, 1);
});

test('a merge commit needs only the ticket id', () => {
  assert.deepStrictEqual(check.checkCommitMessage('Merge pull request #4 [ENG-123]', {}, { mergeCommit: true }), []);
  assert.strictEqual(check.checkCommitMessage('Merge pull request #4', {}, { mergeCommit: true }).length, 1);
});

test('branch names are <ticket>-<slug>', () => {
  assert.deepStrictEqual(check.checkBranchName('ENG-123-login-form', {}), []);
  for (const bad of ['feature/x', 'eng-123-login', 'ENG-123', 'ENG-123-Login', 'feature/login']) {
    assert.strictEqual(check.checkBranchName(bad, {}).length, 1, bad);
  }
});

test('PR titles start with the ticket id', () => {
  assert.deepStrictEqual(check.checkPrTitle('ENG-123: add login', {}), []);
  assert.strictEqual(check.checkPrTitle('add login', {}).length, 1);
  assert.strictEqual(check.checkPrTitle(undefined, {}).length, 1);
});

test('size skips lockfiles, but the changelog check still sees them', () => {
  const files = pn('300\t50\tsrc/a.ts\n5\t5\tpackage-lock.json\n-\t-\tlogo.png');
  assert.deepStrictEqual(files.map(f => f.path), ['src/a.ts', 'package-lock.json', 'logo.png']);
  assert.deepStrictEqual(check.checkSize(files, '', {}), []);
  // A huge lockfile and an eleventh file that is a lockfile must not count toward the size limits.
  assert.deepStrictEqual(check.checkSize(pn('10\t0\tsrc/a.ts\n5000\t0\tpackage-lock.json'), '', {}), []);
  const tenSources = Array.from({ length: 10 }, (_, i) => `1\t0\tsrc/f${i}.ts`).join('\n');
  assert.deepStrictEqual(check.checkSize(pn(`${tenSources}\n9000\t0\tbun.lock`), '', {}), []);
});

test('a lockfile change in a service still requires that service changelog', () => {
  const files = pn('3\t0\tservices/api/package-lock.json\n1\t0\tdocs/CHANGELOG.md');
  const errors = check.checkChangelog(files, ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md']);
  assert.match(errors[0], /services\/api\/CHANGELOG\.md/);
});

test('an oversized PR fails unless the body records an exception', () => {
  const big = pn('401\t0\tsrc/a.ts');
  assert.strictEqual(check.checkSize(big, '', {}).length, 1);
  assert.deepStrictEqual(check.checkSize(big, 'Size-exception: one generated migration', {}), []);
  assert.strictEqual(check.checkSize(big, 'Size-exception:', {}).length, 1);
  assert.strictEqual(check.checkSize(pn(Array(11).fill('1\t0\tx').map((l, i) => l + i).join('\n')), '', {}).length, 1);
  assert.deepStrictEqual(check.checkSize(big, '', { BRAINFAB_PR_MAX_LINES: '500' }), []);
});

test('a changelog line is required in the global file and in the service it touches', () => {
  const all = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md'];
  assert.strictEqual(check.checkChangelog(pn('1\t0\tsrc/a.ts'), all).length, 1);
  assert.strictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), all).length, 1);
  assert.deepStrictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n1\t0\tservices/api/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), all), []);
});

test('merge is blocked unless open, ready, ticketed, graded, green, and approved when high', () => {
  const approval = { author: { login: 'teammate' }, state: 'APPROVED', commit: { oid: 'h1' }, authorAssociation: 'MEMBER' };
  const ok = { state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: high — touches auth', headRefOid: 'h1', author: { login: 'agent' }, reviews: [approval], statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] };
  assert.deepStrictEqual(mergeBlockers(ok).blockers, []);
  assert.strictEqual(mergeBlockers(ok).ticket, 'ENG-1');
  assert.strictEqual(mergeBlockers(ok).radius, 'high');
  // approval comes from the reviews on this head, not from the repository's decision field
  assert.strictEqual(mergeBlockers({ ...ok, reviews: [] }).blockers.length, 1);
  assert.match(mergeBlockers({ ...ok, statusCheckRollup: [{ name: 'ci', conclusion: 'FAILURE' }] }).blockers[0], /CI is not green: ci/);
  assert.strictEqual(mergeBlockers({ ...ok, title: 'x', state: 'MERGED' }).blockers.length, 2);
  assert.match(mergeBlockers({ ...ok, isDraft: true }).blockers.join(), /draft/);
});

test('review follows the blast radius: low and medium merge on green CI, unless the ticket requires review', () => {
  const low = { state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low - docs only', headRefOid: 'h1', author: { login: 'agent' }, reviews: [], statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] };
  assert.deepStrictEqual(mergeBlockers(low).blockers, []);
  assert.deepStrictEqual(mergeBlockers({ ...low, body: 'Blast-radius: medium: one service, one revert' }).blockers, []);
  assert.match(mergeBlockers(low, { requireReview: true }).blockers.join(), /review required \(--require-review\)/);
  assert.match(mergeBlockers({ ...low, body: 'Blast-radius: high — payments' }).blockers.join(), /review required \(blast radius high\)/);
  assert.match(mergeBlockers({ ...low, body: '' }).blockers.join(), /Blast-radius/);
  assert.match(mergeBlockers({ ...low, body: 'Blast-radius: high' }).blockers.join(), /Blast-radius/, 'a level without a reason');
  assert.match(mergeBlockers({ ...low, body: 'Blast-radius: huge — everything' }).blockers.join(), /Blast-radius/, 'an unknown level');
});

const { reviewState, parseVerdict } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
const R = 'Reviewer: FAC-1 review (code-reviewer)';
const said = (body, oid = 'h2', extra = {}) => ({ id: `r${Math.random()}`, author: { login: 'agent' }, state: 'COMMENTED', body, commit: { oid }, authorAssociation: 'OWNER', ...extra });
const shared = reviews => ({ author: { login: 'agent' }, headRefOid: 'h2', reviews });

test('a header verdict counts when reviewer and author share an account', () => {
  assert.strictEqual(isApproved(shared([said(`${R}\n**Verdict:** APPROVE\n\n## Review Summary\nLooks right.`)])), true);
  assert.strictEqual(isApproved(shared([said(`${R}\nVerdict: approve`)])), true, 'plain, lowercase');
  assert.strictEqual(isApproved(shared([said(`**Reviewer:** FAC-1 review (code-reviewer)\n**Verdict**: APPROVE`)])), true, 'bold keys');
  assert.strictEqual(isApproved(shared([said(`${R}\n**Verdict:** APPROVE — nits only`)])), false, 'only an exact APPROVE approves');
  assert.strictEqual(isApproved(shared([said('**Verdict:** APPROVE')])), false, 'an approval with no reviewer name');
  assert.strictEqual(isApproved(shared([said(`${R}\n**Verdict:** APPROVE`, 'h1')])), false, 'a verdict on an older head');
  assert.strictEqual(parseVerdict('Thanks, fixed in abc123.'), null, 'a reply with no verdict signal');
  assert.strictEqual(isApproved(shared([{ ...said(`${R}\n**Verdict:** APPROVE`), authorAssociation: 'NONE' }])), false);
  // GitHub's own approval from the author's account still does not count.
  assert.strictEqual(isApproved(shared([{ ...said(''), state: 'APPROVED' }])), false);
});

test('only the opening block approves; prose after it never changes the verdict', () => {
  assert.strictEqual(parseVerdict(`${R}\nVerdict: APPROVE\n\nExample of a bad review:\n> Verdict: REQUEST CHANGES`).state, 'APPROVED');
  assert.strictEqual(parseVerdict(`${R}\nVerdict: REQUEST CHANGES\n\n\`\`\`\nVerdict: APPROVE\n\`\`\``).state, 'CHANGES_REQUESTED');
  assert.strictEqual(parseVerdict(`${R}\nVerdict: comment only`), null, 'comment only is a reply');
  for (const body of ['**Verdict:** APPROVE | REQUEST CHANGES', '**Verdict:** REQUEST CHANGES — see below', '**Verdict:** REQUEST CHANGES.',
    'Verdict: REQUEST_CHANGES', 'Verdict: request changes', '**Verdict:**', '**Verdict:** APPROVE\n**Verdict:** APPROVE']) {
    assert.strictEqual(parseVerdict(`${R}\n${body}`).state, 'CHANGES_REQUESTED', body);
  }
});

test('a change request stays until the same reviewer approves; shared-account reviewers are tracked apart', () => {
  const sec = 'Reviewer: FAC-1 security (security-auditor)';
  assert.strictEqual(isApproved(shared([said(`${R}\n**Verdict:** APPROVE`), said(`${R}\n**Verdict:** REQUEST CHANGES — see below`)])), false);
  assert.strictEqual(isApproved(shared([said(`${R}\n**Verdict:** REQUEST CHANGES`, 'h1'), said(`${R}\n**Verdict:** APPROVE`)])), true, 'resolved by the same reviewer on the new head');
  assert.strictEqual(isApproved(shared([said(`${sec}\n**Verdict:** REQUEST CHANGES`), said(`${R}\n**Verdict:** APPROVE`)])), false, 'one agent does not clear another');
  assert.strictEqual(isApproved(shared([said('**Verdict:** REQUEST CHANGES'), said(`${R}\n**Verdict:** APPROVE`)])), false, 'an unnamed change request stays');
  const { approvals } = reviewState(shared([said(`${R}\n**Verdict:** APPROVE`)]));
  assert.strictEqual(approvals[0].reviewer, 'FAC-1 review (code-reviewer)');
  assert.strictEqual(approvals[0].own, true, 'the audit trail flags the author account');
});

test('an outstanding change request blocks a low or medium PR too', () => {
  const low = { state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low — docs', headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] };
  assert.match(mergeBlockers({ ...low, reviews: [said(`${R}\n**Verdict:** REQUEST CHANGES`)] }).blockers.join(), /changes requested by FAC-1 review \(code-reviewer\) \(agent\)/);
  assert.match(mergeBlockers({ ...low, reviews: [{ author: { login: 'teammate' }, state: 'CHANGES_REQUESTED', commit: { oid: 'h2' }, authorAssociation: 'MEMBER' }] }).blockers.join(), /changes requested by teammate/);
  assert.deepStrictEqual(mergeBlockers({ ...low, reviews: [said(`${R}\n**Verdict:** APPROVE`)] }, { requireReview: true }).blockers, []);
});

test('the blast radius is exactly one opening-block declaration with a real reason, never a silent lower grade', () => {
  assert.strictEqual(check.blastRadius('Ticket: ENG-1\nBlast-radius: Medium — one service\n\n## Summary'), 'medium');
  assert.strictEqual(check.blastRadius('**Blast-radius:** high: auth'), 'high');
  assert.strictEqual(check.blastRadius('\nBlast-radius: low - docs'), 'low', 'leading blank lines');
  assert.deepStrictEqual(check.checkBlastRadius('Blast-radius: low — tests only'), []);
  assert.strictEqual(check.blastRadius('Ticket: ENG-1\n\nBlast-radius: high — auth'), null, 'after the first blank line');
  assert.strictEqual(check.blastRadius('Blast-radius: low — docs\nBlast-radius: high — auth'), null, 'two declarations');
  assert.strictEqual(check.blastRadius('## Summary\nBlast-radius: high — auth'), null, 'a heading is not a header line');
  for (const bad of ['Blast-radius: medium-high — x', 'Blast-radius: high — <reason>', 'Blast-radius: high', 'Blast-radius: huge — x', '']) {
    assert.strictEqual(check.checkBlastRadius(bad).length, 1, bad);
  }
  assert.match(check.checkBlastRadius('Blast-radius: low — a\nBlast-radius: high — b')[0], /2 times/);
  assert.strictEqual(check.checkBlastRadius('Blast radius: low — tests only').length, 1);
});

test('hooks install once and never overwrite a foreign hook', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-'));
  fs.writeFileSync(path.join(dir, 'pre-push'), '#!/bin/sh\necho mine\n');
  const first = install(dir, 'skills/x/brainfab-git-check.js');
  assert.match(first[0], /commit-msg: installed/);
  assert.match(first[1], /pre-push: skipped/);
  assert.ok(fs.readFileSync(path.join(dir, 'commit-msg'), 'utf8').includes(MARKER));
  assert.match(install(dir, 'skills/x/brainfab-git-check.js')[0], /installed/);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'pre-push'), 'utf8'), '#!/bin/sh\necho mine\n');
  fs.rmSync(dir, { recursive: true });
});

// FAC-102: hooks and workflows from before the rename run brain-git-check.js.
test('a hook written before the rename is replaced, and the old script name still runs the check', () => {
  const OLD = 'brain-git-check.js'; // FAC-102: the pre-rename name
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-legacy-'));
  fs.writeFileSync(path.join(dir, 'commit-msg'), '#!/bin/sh\n# brain-git-check hook\nexit 0\n');
  assert.match(install(dir, 'skills/x/brainfab-git-check.js')[0], /commit-msg: installed/);
  assert.ok(fs.readFileSync(path.join(dir, 'commit-msg'), 'utf8').includes(MARKER));
  fs.rmSync(dir, { recursive: true });

  const scripts = path.join(__dirname, '..', 'skills', 'git-workflow-and-versioning', 'scripts');
  const run = (script, args, options = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...options });
  const direct = run(path.join(scripts, 'brainfab-git-check.js'), ['branch', 'FAC-1/ok-name']);
  const viaOld = run(path.join(scripts, OLD), ['branch', 'FAC-1/ok-name']);
  assert.strictEqual(viaOld.status, direct.status);
  assert.match(viaOld.stderr, /now brainfab-git-check\.js/);
  assert.notStrictEqual(run(path.join(scripts, OLD), ['branch', 'not a branch name']).status, 0);

  // The old workflow copies the script alone into a temp folder and runs it in a checkout of the base branch.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-legacy-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  const rel = '.agents/skills/git-workflow-and-versioning/scripts';
  fs.mkdirSync(path.join(repo, rel), { recursive: true });
  fs.copyFileSync(path.join(scripts, 'brainfab-git-check.js'), path.join(repo, rel, 'brainfab-git-check.js'));
  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-temp-'));
  fs.copyFileSync(path.join(scripts, OLD), path.join(temp, OLD));
  const copied = run(path.join(temp, OLD), ['branch', 'FAC-1/ok-name'], { cwd: repo, env: { ...process.env, BASE_REF: 'main' } });
  assert.strictEqual(copied.status, direct.status, copied.stderr);
  assert.ok(fs.existsSync(path.join(temp, 'brainfab-git-check.js')));
  fs.rmSync(repo, { recursive: true }); fs.rmSync(temp, { recursive: true });
});

// FAC-102: a worktree or base branch that has not merged the 7.0.0 pull has only the old checker.
test('a new hook and the new workflow run the old checker where only that exists', () => {
  const OLD_DIR = '.agents/skills/git-workflow-and-versioning/scripts'; // FAC-102
  const OLD_FILE = 'brain-git-check.js'; // FAC-102
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-checker-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(repo, OLD_DIR), { recursive: true });
  fs.writeFileSync(path.join(repo, OLD_DIR, OLD_FILE), 'console.log("old checker", process.argv[2]);\n');
  const hook = path.join(repo, 'pre-push');
  fs.writeFileSync(hook, hookBody('pre-push', `${OLD_DIR}/brainfab-git-check.js`), { mode: 0o755 });
  const ran = spawnSync('sh', [hook], { cwd: repo, encoding: 'utf8' });
  assert.strictEqual(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /old checker push/);

  git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const yml = fs.readFileSync(path.join(__dirname, '..', 'skills', 'git-workflow-and-versioning', 'templates', 'pr-rules.yml'), 'utf8');
  const lines = yml.split('\n');
  const start = lines.findIndex(l => l.trim() === 'run: |') + 1;
  const find = lines.slice(start, lines.findIndex((l, i) => i >= start && l.includes('CHECK="$RUNNER_TEMP'))).map(l => l.trim()).join('\n');
  const found = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', `${find}\necho "$CHECK_PATH"`], { cwd: repo, encoding: 'utf8', env: { ...process.env, BASE_REF: 'main' } });
  assert.strictEqual(found.status, 0, found.stdout + found.stderr);
  assert.strictEqual(found.stdout.trim(), `${OLD_DIR}/${OLD_FILE}`);
  fs.rmSync(repo, { recursive: true });
});

const { checkPushedRefs, checkChangelog, parseNumstat: numstat, ticketSource } = require('../skills/git-workflow-and-versioning/scripts/brainfab-git-check');
const { hookBody } = require('../skills/git-workflow-and-versioning/scripts/install-hooks');
const { originRepo, isApproved } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');

test('a deleted changelog does not satisfy P13; an added line does', () => {
  assert.strictEqual(checkChangelog(pn('0\t100\tdocs/CHANGELOG.md')).length, 1);
  assert.deepStrictEqual(checkChangelog(pn('2\t0\tdocs/CHANGELOG.md')), []);
});

test('pre-push judges the remote ref being updated, not the local name', () => {
  const line = (local, remote, sha = 'abc1234') => `${local} ${sha} ${remote} 0000000`;
  assert.deepStrictEqual(checkPushedRefs(line('refs/heads/ENG-1-ok', 'refs/heads/ENG-1-ok'), {}), []);
  // git push -u origin HEAD: the local name is HEAD, the remote name is what is judged
  assert.strictEqual(checkPushedRefs(line('HEAD', 'refs/heads/badbranch'), {}).length, 1);
  // git push origin HEAD:bad-name
  assert.strictEqual(checkPushedRefs(line('HEAD', 'refs/heads/bad-name'), {}).length, 1);
  // a direct push to main is refused, whatever the local name
  assert.match(checkPushedRefs(line('refs/heads/ENG-1-ok', 'refs/heads/main'), {})[0], /direct push to main/);
  assert.deepStrictEqual(checkPushedRefs(line('refs/tags/v1.0.0', 'refs/tags/v1.0.0'), {}), []);
  assert.deepStrictEqual(checkPushedRefs(line('refs/heads/release/1.2', 'refs/heads/release/1.2'), {}), []);
  assert.deepStrictEqual(checkPushedRefs('(delete) 0000000000 refs/heads/gone abc1234', {}), []);
});

test('a dependency bot is exempt by login only; a GitHub App that opens agent PRs is not', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', 'skills', 'git-workflow-and-versioning', 'templates', 'pr-rules.yml'), 'utf8');
  assert.match(yml, /dependabot\[bot\]/);
  assert.doesNotMatch(yml, /user\.type != 'Bot'/);
});

test('a revert keeps the ticket and trailers; fixup and squash commits are checked before they can land', () => {
  const trailers = '\n\nModel: m\nThinking-effort: h\nHarness: c';
  assert.deepStrictEqual(checkCommitMessage('Revert "feat(x): y [ENG-1]"' + trailers, {}), []);
  assert.ok(checkCommitMessage('Revert "feat(x): y"', {}).length >= 4);
  assert.ok(checkCommitMessage('fixup! feat(x): y [ENG-1]', {}).length > 0);
  assert.ok(checkCommitMessage('squash! does not exist', {}).length > 0);
});

test('a changelog is required in the global file and in each service the change touches', () => {
  const { requiredChangelogs } = check;
  const all = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md', 'services/web/CHANGELOG.md'];
  assert.deepStrictEqual(requiredChangelogs(['services/api/src/a.ts'], all).sort(), ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md']);
  assert.deepStrictEqual(requiredChangelogs(['README.md'], all), ['docs/CHANGELOG.md']);
  const onlyService = check.checkChangelog(pn('3\t0\tservices/api/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), all);
  assert.match(onlyService[0], /CHANGELOG\.md/);
  assert.deepStrictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n2\t0\tservices/api/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), all), []);
});

test('a release branch and main are not held to the branch name', () => {
  assert.deepStrictEqual(check.checkBranchName('release/1.2', {}), []);
  assert.deepStrictEqual(check.checkBranchName('main', {}), []);
});

test('the hook quotes its check path, so a path that holds a command substitution runs nothing', () => {
  const body = hookBody('commit-msg', 'a/$(touch x)/c.js');
  assert.match(body, /CHECK="\$ROOT"\/'a\/\$\(touch x\)\/c\.js'/);
});

test('the ticket check in merge and in the commit check share one pattern', () => {
  assert.strictEqual(ticketSource({ LINEAR_TEAM: 'ENG' }), 'ENG-\\d+');
  assert.ok(ticketSource({}).startsWith('[A-Z]'));
});

test('the hook skips with a warning when the check script is missing from the checkout', () => {
  const body = hookBody('pre-push', 'skills/x/brainfab-git-check.js');
  assert.match(body, /if \[ ! -f "\$CHECK" \]; then .* exit 0; fi/);
  assert.match(body, /node "\$CHECK" push$/m);
});

test('the script folders are CommonJS even inside an ESM project', () => {
  for (const d of ['git-workflow-and-versioning']) {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'skills', d, 'scripts', 'package.json'), 'utf8'));
    assert.strictEqual(pkg.type, 'commonjs', d);
  }
});

test('merge-pr derives the repository from origin, not the default repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:akash2991/brainfab.git'], { cwd: dir });
  const cwd = process.cwd();
  process.chdir(dir);
  try { assert.strictEqual(originRepo(), 'akash2991/brainfab'); }
  finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true }); }
});

test('an approval counts from a reviewer other than the author, on the current head only', () => {
  const author = { login: 'agent' };
  const head = 'h2';
  const rev = (login, state, oid = head) => ({ author: { login }, state, commit: { oid }, authorAssociation: 'MEMBER' });
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('agent', 'APPROVED')] }), false);
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('r', 'APPROVED')] }), true);
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('r', 'APPROVED', 'h1')] }), false, 'approval of an older commit');
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('r', 'APPROVED'), rev('r', 'CHANGES_REQUESTED')] }), false);
});

test('a repository with no changelog fails P13 rather than passing silently', () => {
  assert.strictEqual(check.checkChangelog(pn('1\t0\tsrc/a.ts'), []).length, 1);
});

const { isPending } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
const { requiredChangelogs: reqChangelogs } = require('../skills/git-workflow-and-versioning/scripts/brainfab-git-check');

test('a run still in progress blocks the merge, even when an older run of the same check passed', () => {
  const view = { state: 'OPEN', title: 'ENG-1: x', reviewDecision: 'APPROVED', statusCheckRollup: [
    { workflowName: 'ci', name: 'pr-rules', conclusion: 'SUCCESS', status: 'COMPLETED', startedAt: '2026-10-26T10:00:00Z' },
    { workflowName: 'ci', name: 'pr-rules', conclusion: '', status: 'IN_PROGRESS', startedAt: '2026-10-26T10:05:00Z', completedAt: '0001-01-01T00:00:00Z' },
  ] };
  assert.match(mergeBlockers(view).blockers.join(), /still running: pr-rules/);
  assert.ok(isPending({ status: 'QUEUED' }));
});

test('two workflows with a job of the same name are separate checks: a failing test is not hidden', () => {
  const runs = [
    { workflowName: 'ci', name: 'test', conclusion: 'FAILURE', status: 'COMPLETED', startedAt: '2026-10-26T10:00:00Z' },
    { workflowName: 'e2e', name: 'test', conclusion: 'SUCCESS', status: 'COMPLETED', startedAt: '2026-10-26T10:01:00Z' },
  ];
  const view = { state: 'OPEN', title: 'ENG-1: x', reviewDecision: 'APPROVED', statusCheckRollup: runs };
  assert.match(mergeBlockers(view).blockers.join(), /CI is not green: test/);
});

test('a COMMENTED review is a reply, not a verdict: it neither approves nor overrides a request for changes', () => {
  const author = { login: 'agent' };
  const head = 'h2';
  const rev = (login, state) => ({ author: { login }, state, commit: { oid: head }, authorAssociation: 'MEMBER' });
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('r1', 'APPROVED'), rev('r1', 'COMMENTED')] }), true);
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('r1', 'APPROVED'), rev('r2', 'CHANGES_REQUESTED'), rev('r2', 'COMMENTED')] }), false);
});

test('an SSH host alias is read as GitHub; a non-GitHub host is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-'));
  const cwd = process.cwd();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  process.chdir(dir);
  try {
    execFileSync('git', ['remote', 'add', 'origin', 'git@github-work:org/app.git']);
    assert.strictEqual(originRepo(), 'org/app');
    execFileSync('git', ['remote', 'set-url', 'origin', 'ssh://git@ssh.github.com:443/org/app.git']);
    assert.strictEqual(originRepo(), 'org/app');
    execFileSync('git', ['remote', 'set-url', 'origin', 'git@gitlab.com:org/app.git']);
    assert.throws(() => originRepo(), /not a GitHub remote/);
  } finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the hook accepts a local fixup or squash commit; CI does not, and an unsquashed one must not land', () => {
  assert.deepStrictEqual(checkCommitMessage('fixup! feat(x): y [ENG-1]', {}, { allowFixup: true }), []);
  assert.ok(checkCommitMessage('fixup! feat(x): y [ENG-1]', {}).length > 0);
});

test('a comma-separated scope is accepted, and git merge subjects need no trailers but a ticket', () => {
  assert.deepStrictEqual(checkCommitMessage('fix(git-workflow,dev-setup,linear): x [ENG-1]\n\nModel: m\nThinking-effort: h\nHarness: c', {}), []);
  assert.deepStrictEqual(checkCommitMessage('Merge pull request #4 from o/ENG-1 [ENG-1]', {}, { mergeCommit: true }), []);
  assert.strictEqual(checkCommitMessage('Merge sort for reports [ENG-1]', {}).length, 4);
});

test('a direct push to the default branch is refused whatever it is called', () => {
  const line = 'refs/heads/ENG-1-ok aaaa refs/heads/master 0000000';
  assert.match(checkPushedRefs(line, {}, ['main', 'master'])[0], /direct push to master/);
});

test('the global changelog is docs/CHANGELOG.md when that is where the project keeps it; the template is not a changelog', () => {
  assert.deepStrictEqual(reqChangelogs(['backend/src/a.ts'], ['docs/CHANGELOG.md']), ['docs/CHANGELOG.md']);
  assert.deepStrictEqual(reqChangelogs(['templates/PRD.md'], ['templates/CHANGELOG.md']), []);
});

test('the commit-msg hook is exempt for fixup only, not for a merge subject without trailers', () => {
  assert.strictEqual(checkCommitMessage('Merge sort for reports [ENG-1]', {}, { allowFixup: true }).length, 4);
});

test('a queued run is newer than any finished one, so the finished pass cannot hide it', () => {
  const view = { state: 'OPEN', title: 'ENG-1: x', reviewDecision: 'APPROVED', statusCheckRollup: [
    { workflowName: 'ci', name: 'pr-rules', conclusion: 'SUCCESS', status: 'COMPLETED', startedAt: '2026-10-26T10:00:00Z' },
    { workflowName: 'ci', name: 'pr-rules', conclusion: '', status: 'QUEUED', startedAt: '0001-01-01T00:00:00Z' },
  ] };
  assert.match(mergeBlockers(view).blockers.join(), /still running: pr-rules/);
});

test('a merge into the branch from the remote default branch needs no trailers, only the ticket', () => {
  assert.deepStrictEqual(checkCommitMessage("Merge remote-tracking branch 'origin/main' into ENG-1-login", {}, { mergeCommit: true }), []);
  assert.ok(checkCommitMessage("Merge remote-tracking branch 'origin/main'", {}, { mergeCommit: true }).length > 0);
});

test('a repository with only service changelogs fails P13, and a service changelog does not stand in for the global one', () => {
  assert.match(check.checkChangelog(pn('1\t0\tservices/api/CHANGELOG.md\n1\t0\tREADME.md'), ['services/api/CHANGELOG.md'])[0], /no global changelog/);
});

test('a branch default with a trailing newline from git is still protected', () => {
  assert.match(checkPushedRefs('refs/heads/release/stable aaaa refs/heads/release/stable 0000000', {}, ['main', 'release/stable'])[0], /direct push to release\/stable/);
});

test('a change request stays in force after a new push until its reviewer approves or dismisses it', () => {
  const author = { login: 'agent' };
  const h2 = 'h2';
  const rev = (login, state, oid) => ({ author: { login }, state, commit: { oid }, authorAssociation: 'MEMBER' });
  assert.strictEqual(isApproved({ author, headRefOid: h2, reviewDecision: '', reviews: [
    rev('r1', 'CHANGES_REQUESTED', 'h1'), rev('r2', 'APPROVED', h2)] }), false);
  assert.strictEqual(isApproved({ author, headRefOid: h2, reviewDecision: '', reviews: [
    rev('r1', 'CHANGES_REQUESTED', 'h1'), rev('r1', 'APPROVED', h2), rev('r2', 'APPROVED', h2)] }), true);
});

test('a root CHANGELOG.md is not the global changelog: a generated root file never satisfies P13', () => {
  assert.match(check.checkChangelog(pn('2\t0\tCHANGELOG.md\n1\t0\tsrc/a.ts'), ['CHANGELOG.md'])[0], /no global changelog \(docs\/CHANGELOG\.md\)/);
  assert.strictEqual(check.checkChangelog(pn('2\t0\tdocs/CHANGELOG.md\n1\t0\tsrc/a.ts'), ['CHANGELOG.md', 'docs/CHANGELOG.md']).length, 0);
});

test('a service changelog the PR deletes is still required, from the base branch list', () => {
  const base = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md'];
  const head = ['docs/CHANGELOG.md'];
  const req = check.requiredChangelogs(['services/api/src/a.ts'], [...new Set([...head, ...base])]);
  assert.deepStrictEqual(req.sort(), ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md']);
});

const { listChangelogs } = check;

test('a service removed by the PR is not required; a service that stays is, with its docs/ changelog too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-'));
  const run = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  run(['init', '-q', '-b', 'main']);
  const put = (f, body = 'x') => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); };
  put('docs/CHANGELOG.md'); put('CHANGELOG.md'); put('services/old/CHANGELOG.md'); put('services/old/a.ts'); put('services/api/docs/CHANGELOG.md'); put('services/api/a.ts');
  run(['add', '-A']); run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  run(['rm', '-q', '-r', 'services/old']); run(['add', '-A']);
  run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'head']);
  const cwd = process.cwd(); process.chdir(dir);
  try {
    const found = listChangelogs('HEAD~1', 'HEAD').sort();
    assert.deepStrictEqual(found, ['docs/CHANGELOG.md', 'services/api/docs/CHANGELOG.md']);
  } finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a changelog in a service docs/ folder is the one required for that service', () => {
  assert.deepStrictEqual(check.requiredChangelogs(['services/api/src/a.ts'], ['docs/CHANGELOG.md', 'services/api/docs/CHANGELOG.md']).sort(),
    ['docs/CHANGELOG.md', 'services/api/docs/CHANGELOG.md']);
});

test('a non-ASCII path is read as its real name from NUL-delimited output', () => {
  const files = check.parseNumstat('2\t0\tservices/caf\u00e9/a.ts\0');
  assert.strictEqual(files[0].path, 'services/caf\u00e9/a.ts');
});

test('a single-parent commit titled like a merge is held to the anatomy', () => {
  const errors = checkCommitMessage("Merge branch 'ENG-1-work' into main", {}, { mergeCommit: false });
  assert.ok(errors.length >= 4, errors.join('; '));
});

test('an approval counts only from a reviewer with a standing role in the repository', () => {
  const author = { login: 'agent' };
  const head = 'h2';
  const rev = (login, state, association) => ({ author: { login }, state, commit: { oid: head }, authorAssociation: association });
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('stranger', 'APPROVED', 'NONE')] }), false);
  assert.strictEqual(isApproved({ author, headRefOid: head, reviewDecision: '', reviews: [rev('teammate', 'APPROVED', 'COLLABORATOR')] }), true);
});

test('any failed run on the head blocks the merge, even one a later run superseded', () => {
  const view = { state: 'OPEN', title: 'ENG-1: x', reviewDecision: 'APPROVED', statusCheckRollup: [
    { workflowName: 'ci', name: 'pr-rules', conclusion: 'FAILURE', status: 'COMPLETED', startedAt: '2026-10-26T10:00:00Z' },
    { workflowName: 'ci', name: 'pr-rules', conclusion: 'SUCCESS', status: 'COMPLETED', startedAt: '2026-10-26T10:05:00Z' },
  ] };
  assert.match(mergeBlockers(view).blockers.join(), /CI is not green: pr-rules/);
});

test('pruning a live service changelog fails P13 even when a sibling in the same service gains more lines', () => {
  const moved = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md', 'services/api/docs/CHANGELOG.md'];
  // services/api/CHANGELOG.md still exists at head, so the sibling's gain does not excuse the shrink
  const pruned = pn('1\t0\tdocs/CHANGELOG.md\n0\t5\tservices/api/CHANGELOG.md\n6\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts');
  const errors = check.checkChangelog(pruned, moved, []);
  assert.strictEqual(errors.length, 1);
  assert.match(errors[0], /services\/api\/CHANGELOG\.md/);
  // the same numstat passes once the old file is absent at head (a real move)
  assert.deepStrictEqual(check.checkChangelog(pruned, moved, ['services/api/CHANGELOG.md'], ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md']), []);
});

test('deleting a live service changelog fails P13; a removed service changelog is not required', () => {
  const live = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md'];
  const deletedLive = check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md'), live);
  assert.match(deletedLive[0], /services\/api\/CHANGELOG\.md/);
  // Moving a service changelog to docs/ (or a root one to docs/) passes when the new file is new and gains the line.
  const moved = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md', 'services/api/docs/CHANGELOG.md'];
  const baseHas = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md'];
  assert.deepStrictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n10\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved, ['services/api/CHANGELOG.md'], baseHas), []);
  // a new destination that keeps every line of the removed file passes
  const movedFrom = ['services/api/CHANGELOG.md'];
  assert.deepStrictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n9\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved, movedFrom, baseHas), []);
  // a new destination that keeps fewer lines than the removed file lost is a shrink and fails
  assert.strictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n8\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved, movedFrom, baseHas).length, 1);
  assert.strictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n1\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved, movedFrom, baseHas).length, 1);
  // a new destination that gains no line fails
  assert.strictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n0\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved, movedFrom, baseHas).length, 1);
  // the same numstat without the removed set is not a move: the old changelog still exists at head
  assert.strictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n10\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved).length, 1);
  // without the base list no changelog is known to be new, so no move passes
  assert.strictEqual(check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n10\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts'), moved, movedFrom).length, 1);
  // a root changelog never stands in for the global one
  assert.strictEqual(check.checkChangelog(pn('2\t0\tCHANGELOG.md\n1\t0\tsrc/a.ts'), ['CHANGELOG.md', 'docs/CHANGELOG.md']).length, 1);
  const removed = check.checkChangelog(pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/old/CHANGELOG.md\n0\t4\tservices/old/a.ts'), ['docs/CHANGELOG.md']);
  assert.deepStrictEqual(removed, []);
});

test('a removed service changelog moves only into a new file; a rewritten existing sibling fails', () => {
  const moved = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md', 'services/api/docs/CHANGELOG.md'];
  const movedFrom = ['services/api/CHANGELOG.md'];
  const baseWithDocs = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md', 'services/api/docs/CHANGELOG.md'];
  const baseNoDocs = ['docs/CHANGELOG.md', 'services/api/CHANGELOG.md'];
  // the destination existed at the merge base and was rewritten (10 added, 10 deleted): fails
  const rewritten = pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n10\t10\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts');
  assert.strictEqual(check.checkChangelog(rewritten, moved, movedFrom, baseWithDocs).length, 1);
  // the destination is new in this PR (10 added, 0 deleted): passes
  const newFile = pn('1\t0\tdocs/CHANGELOG.md\n0\t9\tservices/api/CHANGELOG.md\n10\t0\tservices/api/docs/CHANGELOG.md\n1\t0\tservices/api/src/a.ts');
  assert.deepStrictEqual(check.checkChangelog(newFile, moved, movedFrom, baseNoDocs), []);
});

test('the branch is deleted from the remote that points at the merged repository, never a guessed origin', () => {
  const { remoteFor } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-'));
  const g = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  g(['init', '-q', '-b', 'main']);
  g(['remote', 'add', 'origin', 'git@github.com:fork-owner/app.git']);
  g(['remote', 'add', 'upstream', 'https://github.com/org/app.git']);
  // a mirror on another host with the same repository path is never the one deleted from
  g(['remote', 'add', 'backup', 'https://github.backup.example/org/app.git']);
  const cwd = process.cwd(); process.chdir(dir);
  try {
    assert.strictEqual(remoteFor('org/app'), 'upstream');
    assert.strictEqual(remoteFor('fork-owner/app'), 'origin');
    // a remote that fetches from org/app but pushes to someone else's repository is not the one to delete from
    g(['remote', 'add', 'split', 'https://github.com/org/app.git']);
    g(['remote', 'set-url', '--push', 'split', 'https://github.com/someone/fork.git']);
    assert.strictEqual(remoteFor('org/app'), 'upstream');
    assert.strictEqual(remoteFor('ORG/App'), 'upstream');
    assert.throws(() => remoteFor('someone/else'), /no git remote fetches and pushes someone\/else; nothing was merged/);
  } finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a remote branch is deleted only at the merged commit; a branch that moved is kept; a gone one counts as done', () => {
  const { deleteRemoteBranch } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-'));
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  const g = (args, cwd = work) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['clone', '-q', bare, work]);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  g(['push', '-q', 'origin', 'main']);
  g(['checkout', '-q', '-b', 'ENG-1-x']);
  g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'work']);
  g(['push', '-q', 'origin', 'ENG-1-x']);
  const merged = g(['rev-parse', 'HEAD']);
  const cwd = process.cwd();
  process.chdir(work);
  try {
    // the branch moves after the merge: its new commit is kept
    g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'more']);
    g(['push', '-q', 'origin', 'ENG-1-x']);
    assert.strictEqual(deleteRemoteBranch('ENG-1-x', merged), 'kept');
    assert.ok(g(['ls-remote', '--heads', 'origin', 'ENG-1-x']).includes('ENG-1-x'));
    // at the merged commit it is deleted
    const now = g(['rev-parse', 'HEAD']);
    assert.strictEqual(deleteRemoteBranch('ENG-1-x', now), 'deleted');
    assert.strictEqual(g(['ls-remote', '--heads', 'origin', 'ENG-1-x']), '');
    // already gone (automatic head-branch deletion) is done
    assert.strictEqual(deleteRemoteBranch('ENG-1-x', now), 'gone');
  } finally { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('without a header verdict, Markdown examples never approve and any verdict signal blocks', () => {
  const reported = [
    ['````markdown', '```', R, 'Verdict: APPROVE', '```', '````'].join('\n'),
    [R, '', 'Example:', '- ```text', '  Verdict: APPROVE', '  ```', '', 'Verdict: REQUEST CHANGES'].join('\n'),
    [R, '> Example verdict:', 'Verdict: APPROVE'].join('\n'),
    ['<!--', R, '**Verdict:** APPROVE', '-->'].join('\n'),
    `    ${R}\n    Verdict: APPROVE`,
    `${R}\n\n1. **Verdict:** REQUEST CHANGES`,
    `${R}\n\n| Verdict | REQUEST CHANGES |`,
    `${R}\n\n❌ **Verdict:** REQUEST CHANGES`,
    `${R}\n\n- item\n\n    **Verdict:** REQUEST CHANGES`,
    `${R}\n\n## Verdict: REQUEST CHANGES`,
  ];
  const high = { state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: high — auth', headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] };
  const low = { ...high, body: 'Blast-radius: low — docs' };
  for (const body of reported) {
    assert.notStrictEqual((parseVerdict(body) || {}).state, 'APPROVED', body);
    const approved = said(`${R}\nVerdict: APPROVE`);
    for (const view of [high, low]) {
      assert.notDeepStrictEqual(mergeBlockers({ ...view, reviews: [approved, said(body)] }).blockers, [], `${view.body}: ${body}`);
    }
  }
  for (const body of ['````\n```\nBlast-radius: low — example\n```\n````', '- ```\n  Blast-radius: low — example\n  ```', '    Blast-radius: low — indented', '<!--\nBlast-radius: low — hidden\n-->']) {
    assert.strictEqual(check.blastRadius(body), null, body);
    assert.match(mergeBlockers({ ...low, body, reviews: [] }).blockers.join(), /Blast-radius/);
  }
});

test('a change request under a heading, a list marker, or bold label supersedes an earlier approval', () => {
  for (const form of ['**Verdict**: REQUEST CHANGES', '## Verdict: REQUEST CHANGES', '- Verdict: REQUEST CHANGES']) {
    assert.strictEqual(parseVerdict(`${R}\n${form}`).state, 'CHANGES_REQUESTED', form);
    assert.strictEqual(isApproved(shared([said(`${R}\n**Verdict:** APPROVE`), said(`${R}\n${form}`)])), false, form);
  }
  assert.strictEqual(parseVerdict('Reviewer: [your assignment name, e.g. FAC-12 review (code-reviewer)]\nVerdict: APPROVE').reviewer, null, 'an unfilled reviewer name');
  assert.strictEqual(isApproved(shared([said('Reviewer: <name>\nVerdict: APPROVE')])), false);
});

test('one reviewer on its own account may switch between native and comment verdicts; others cannot clear it', () => {
  const view = reviews => ({ author: { login: 'agent' }, headRefOid: 'h2', reviews });
  const tm = (state, body = '', oid = 'h2', login = 'tm') => ({ id: `x${Math.random()}`, author: { login }, state, body, commit: { oid }, authorAssociation: 'MEMBER' });
  const named = v => `Reviewer: FAC-1 review (code-reviewer)\nVerdict: ${v}`;
  assert.strictEqual(isApproved(view([tm('COMMENTED', named('REQUEST CHANGES'), 'h1'), tm('APPROVED')])), true, 'comment request, then native approval');
  assert.strictEqual(isApproved(view([tm('CHANGES_REQUESTED', '', 'h1'), tm('COMMENTED', named('APPROVE'))])), true, 'native request, then named comment approval');
  assert.strictEqual(isApproved(view([tm('CHANGES_REQUESTED', '', 'h1'), tm('APPROVED', '', 'h2', 'other')])), false, 'another login');
  const two = [tm('COMMENTED', named('APPROVE')), tm('COMMENTED', 'Reviewer: FAC-1 security (security-auditor)\nVerdict: REQUEST CHANGES')];
  assert.strictEqual(isApproved(view([...two, tm('APPROVED')])), false, 'a native approval clears none of several named reviewers on one account');
  assert.strictEqual(isApproved(view([tm('CHANGES_REQUESTED', '', 'h1'), tm('COMMENTED', 'Verdict: APPROVE')])), false, 'an unnamed comment approval');
  assert.match(mergeBlockers({ state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low — docs', headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }],
    reviews: [{ ...said('Verdict: REQUEST CHANGES'), id: 'PRR_9' }] }).blockers.join(), /unnamed review PRR_9: REQUEST CHANGES without a Reviewer: name.*only the agent that posted it repairs/);
});

test('an approval of another commit never clears the same reviewer\'s change request', () => {
  const view = (reviews, body = 'Blast-radius: low — docs') => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }], reviews });
  const tm = (state, body = '', oid = 'h2', login = 'tm') => ({ id: `PRR_${login}${oid}${state}`, author: { login }, state, body, commit: oid ? { oid } : null, authorAssociation: 'MEMBER' });
  const named = v => `Reviewer: FAC-1 review (code-reviewer)\nVerdict: ${v}`;
  const transitions = [
    ['native, native', tm('CHANGES_REQUESTED'), tm('APPROVED', '', 'h1')],
    ['comment, comment', tm('COMMENTED', named('REQUEST CHANGES')), tm('COMMENTED', named('APPROVE'), 'h1')],
    ['native, comment', tm('CHANGES_REQUESTED'), tm('COMMENTED', named('APPROVE'), 'h1')],
    ['comment, native', tm('COMMENTED', named('REQUEST CHANGES')), tm('APPROVED', '', 'h1')],
    ['shared account', said(`${R}\nVerdict: REQUEST CHANGES`), said(`${R}\nVerdict: APPROVE`, 'h1')],
    ['no commit on the approval', tm('CHANGES_REQUESTED'), tm('APPROVED', '', null)],
  ];
  for (const [name, request, stale] of transitions) {
    assert.match(mergeBlockers(view([request, stale])).blockers.join(), /changes requested/, `low: ${name}`);
    const other = tm('APPROVED', '', 'h2', 'other');
    assert.match(mergeBlockers(view([request, stale, other], 'Blast-radius: high — auth')).blockers.join(), /changes requested/, `high: ${name}`);
  }
  // Resolved by the same reviewer approving the current head.
  assert.deepStrictEqual(mergeBlockers(view([tm('CHANGES_REQUESTED', '', 'h1'), tm('APPROVED')])).blockers, []);
  assert.deepStrictEqual(mergeBlockers(view([said(`${R}\nVerdict: REQUEST CHANGES`, 'h1'), said(`${R}\nVerdict: APPROVE`)], 'Blast-radius: high — auth')).blockers, []);
});

test('an approval header without exactly one real reviewer name blocks, even after a valid approval', () => {
  const view = (reviews, body) => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }], reviews });
  const valid = said(`${R}\nVerdict: APPROVE`);
  for (const header of ['Verdict: APPROVE', 'Reviewer:\nVerdict: APPROVE', 'Reviewer: <name>\nVerdict: APPROVE', `${R}\n${R}\nVerdict: APPROVE`]) {
    for (const body of ['Blast-radius: low — docs', 'Blast-radius: high — auth']) {
      assert.match(mergeBlockers(view([valid, said(header)], body)).blockers.join(), /APPROVE without exactly one real Reviewer: name/, `${body}: ${header}`);
    }
  }
  assert.match(mergeBlockers(view([said(`${R}\nVerdict: APPROVED`)], 'Blast-radius: low — docs')).blockers.join(), /Verdict "APPROVED" is not APPROVE or REQUEST CHANGES/);
  assert.deepStrictEqual(mergeBlockers(view([valid, said(`${R}\nVerdict: comment only`)], 'Blast-radius: high — auth')).blockers, [], 'comment only clears nothing and blocks nothing');
});

test('a native change request names the GitHub review, not a header repair', () => {
  const view = { state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low — docs', headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }],
    reviews: [{ id: 'PRR_kwDOabc', author: { login: 'teammate' }, state: 'CHANGES_REQUESTED', body: 'needs work', commit: { oid: 'h2' }, authorAssociation: 'MEMBER' }] };
  const text = mergeBlockers(view).blockers.join();
  assert.match(text, /changes requested by teammate \(GitHub review PRR_kwDOabc\)/);
  assert.doesNotMatch(text, /opening Reviewer/);
});

test('a malformed review is repaired only by the agent that posted it', () => {
  const view = { state: 'OPEN', title: 'ENG-1: x', body: 'Blast-radius: low — docs', headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }],
    reviews: [{ ...said(`${R}\nVerdict: APPROVED`), id: 'PRR_x' }] };
  const text = mergeBlockers(view).blockers.join();
  assert.match(text, /only the agent that posted it repairs its opening Reviewer: and Verdict: lines, keeping its verdict; the author never edits another agent's review/);
});

test('a combined grade with a Unicode dash is refused, not read as the lower level', () => {
  const low = { state: 'OPEN', title: 'ENG-1: x', headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }], reviews: [] };
  for (const body of ['Blast-radius: medium–high — auth changes', 'Blast-radius: medium—high — auth changes', 'Blast-radius: low–medium: x']) {
    assert.strictEqual(check.checkBlastRadius(body).length, 1, body);
    assert.match(mergeBlockers({ ...low, body }).blockers.join(), /Blast-radius/, body);
  }
  for (const body of ['Blast-radius: high — auth', 'Blast-radius: high – auth', 'Blast-radius: high - auth', 'Blast-radius: high: auth']) {
    assert.strictEqual(check.blastRadius(body), 'high', body);
  }
  assert.match(check.checkBlastRadius('Blast radius: low — x')[0], /found "blast radius:"; the key is "Blast-radius:"/);
});

test('a verdict heading without a colon, or an emphasized change request, blocks after an approval', () => {
  const view = body => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] });
  const late = said(`${R}\n\n## Verdict\n\nREQUEST **CHANGES**`);
  for (const grade of ['low', 'medium', 'high']) {
    const v = { ...view(`Blast-radius: ${grade} — x`), reviews: [said(`${R}\nVerdict: APPROVE`), late] };
    assert.match(mergeBlockers(v).blockers.join(), /changes requested by FAC-1 review/, grade);
    // The same assignment resolves it by approving the head again.
    assert.deepStrictEqual(mergeBlockers({ ...v, reviews: [...v.reviews, said(`${R}\nVerdict: APPROVE`)] }).blockers, [], grade);
  }
  assert.strictEqual(parseVerdict(`${R}\nVerdict: APPROVE\n\n## Verdict\nREQUEST **CHANGES** in an example`).state, 'APPROVED', 'prose after a valid header is commentary');
});

test('underscore change requests and underscore-emphasized verdicts block after an approval', () => {
  const view = body => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }] });
  for (const signal of ['REQUEST_CHANGES: tests fail', 'CHANGES_REQUESTED', 'REQUESTED_CHANGES', '## _Verdict_\n\nfix the tests', '__Verdict__ fix the tests', 'REQUEST **CHANGES**']) {
    for (const grade of ['low', 'medium', 'high']) {
      const reviews = [said(`${R}\nVerdict: APPROVE`), said(`${R}\n\n${signal}`)];
      assert.match(mergeBlockers({ ...view(`Blast-radius: ${grade} — x`), reviews }).blockers.join(), /changes requested by FAC-1 review/, `${grade}: ${signal}`);
      assert.deepStrictEqual(mergeBlockers({ ...view(`Blast-radius: ${grade} — x`), reviews: [...reviews, said(`${R}\nVerdict: APPROVE`)] }).blockers, [], `resolved: ${grade}: ${signal}`);
    }
  }
  assert.strictEqual(parseVerdict('Thanks, the verdicts pending elsewhere are fine.'), null, 'a different word is not a verdict signal');
});

test('a spaced grade range is refused; a reason that starts with a grade word is fine', () => {
  const view = body => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }], reviews: [] });
  for (const body of ['Blast-radius: medium - high — touches auth', 'Blast-radius: medium – high — touches auth', 'Blast-radius: medium — high — touches auth',
    'Blast-radius: medium – high', 'Blast-radius: low — medium — x', 'Blast-radius: low - medium: x', 'Blast-radius: low: high: x']) {
    assert.strictEqual(check.checkBlastRadius(body).length, 1, body);
    assert.match(mergeBlockers(view(body)).blockers.join(), /Blast-radius/, body);
  }
  assert.strictEqual(check.blastRadius('Blast-radius: medium: busy path, one service'), 'medium');
  assert.strictEqual(check.blastRadius('Blast-radius: low — highly isolated docs change'), 'low');
});

test('every hedged way to write a grade range is refused through the checker and the merge gate', () => {
  const view = body => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }], reviews: [] });
  for (const reason of ['medium -- high — touches auth', 'medium — high, touches auth', 'medium — high? touches auth', 'medium: - high', 'low — high (auth)', 'low — high\u00A0— touches auth']) {
    const body = `Blast-radius: ${reason}`;
    assert.strictEqual(check.checkBlastRadius(body).length, 1, body);
    assert.match(mergeBlockers(view(body)).blockers.join(), /Blast-radius/, body);
  }
  for (const [reason, level] of [['busy path', 'medium'], ['highest-volume table untouched', 'low'], ['highly isolated', 'low'], ['low risk, docs only', 'low'], ['HIGH traffic auth path', 'high'], ['n/a docs', 'low']]) {
    assert.strictEqual(check.blastRadius(`Blast-radius: ${level} — ${reason}`), level, reason);
  }
});

test('merge-pr refuses unknown flags so a typo cannot drop a requested review', () => {
  const { argvProblem } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  assert.strictEqual(argvProblem(['12']), null);
  assert.strictEqual(argvProblem(['12', '--require-review', '--repo', 'o/r']), null);
  for (const bad of [['12', '--require-reviews'], ['12', '--requireReview'], ['12', '--require_review'], ['12', '13'], [], ['--repo', 'o/r']]) {
    assert.ok(argvProblem(bad), bad.join(' '));
  }
});

test('the reason names no grade but the declared one, in any form', () => {
  const view = body => ({ state: 'OPEN', title: 'ENG-1: x', body, headRefOid: 'h2', author: { login: 'agent' }, statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }], reviews: [] });
  for (const value of ['medium — medium-to-high: touches payments', 'low — medium-to-high risk', 'low — (high) auth', 'low — *high* auth', 'low — "high" auth', 'low — `high` auth',
    'low — high-to-low risk', 'medium — high-to-medium: touches payments', 'low — low-to-high-risk auth', 'low — low risk, maybe HIGH', 'medium: high-traffic path',
    'low — high-risk area', 'low — could be high', 'medium — not high', 'medium — low/high', 'high — not low']) {
    const body = `Blast-radius: ${value}`;
    assert.match(check.checkBlastRadius(body)[0] || '', /names a second grade/, body);
    assert.match(mergeBlockers(view(body)).blockers.join(), /names a second grade/, body);
  }
  assert.strictEqual(check.blastRadius('Blast-radius: high — high traffic checkout path'), 'high', 'the declared grade repeated');
  assert.match(mergeBlockers(view('Blast-radius: high — high traffic checkout path')).blockers.join(), /review required/, 'still routed to review');
});

test('merge-pr deletes only a <ticket>-<slug> head and keeps every other branch', () => {
  const { keptHead } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  for (const name of ['ENG-1-x', 'ENG-12-login-form', 'FAC-27-keep-long-lived-heads']) assert.strictEqual(keptHead(name, {}), false, name);
  for (const name of ['main', 'master', 'develop', 'staging', 'release/1.2', 'ENG-1', 'eng-1-x', 'fix/ENG-1-x', 'ENG-1-Login']) assert.strictEqual(keptHead(name, {}), true, name);
  assert.strictEqual(keptHead('ENG-1-x', { LINEAR_TEAM: 'FAC' }), true, 'another team');
  assert.strictEqual(keptHead('FAC-1-x', { LINEAR_TEAM: 'FAC' }), false);
});

test('merge-pr leaves a branch checked out in a worktree to its teardown, and still flags any other failed delete', () => {
  const { localBranchOutcome } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  assert.strictEqual(localBranchOutcome("error: cannot delete branch 'ENG-1-x' used by worktree at '/w/ENG-1-x'"), 'worktree');
  assert.strictEqual(localBranchOutcome("error: Cannot delete branch 'ENG-1-x' checked out at '/w/ENG-1-x'"), 'worktree');
  assert.strictEqual(localBranchOutcome("error: branch 'ENG-1-x' not found"), 'gone');
  assert.strictEqual(localBranchOutcome("error: the branch 'ENG-1-x' is not fully merged"), 'failed');
});

test('merge-pr leaves a checked-out branch only to a teardown that will delete it', () => {
  const { pendingTeardown } = require('../skills/git-workflow-and-versioning/scripts/merge-pr');
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { execFileSync } = require('child_process');
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p7-')));
  const repo = path.join(parent, 'app');
  fs.mkdirSync(repo);
  const git = args => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['commit', '-q', '--allow-empty', '-m', 'init']);
  const env = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'p7-home-')) };
  const spawn = (name, extra = []) => execFileSync('node', [path.join(__dirname, '..', 'skills', 'development-setup', 'scripts', 'agent-env.js'),
    'spawn', name, '--owner', 'a', '--persona', 'be', '--no-compose', ...extra], { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' });
  // the merged PR head: the branch tip as it was merged (here, the branch itself unless a test says otherwise)
  const head = b => { try { return git(['rev-parse', b]).trim(); } catch { return 'main'; } };
  // a spawned environment that created its branch: pending its teardown
  spawn('ENG-1-mine');
  assert.strictEqual(pendingTeardown('ENG-1-mine', repo, head('ENG-1-mine')), path.join(parent, 'ENG-1-mine'));
  // a branch checked out in a worktree made by hand: P7 stays open
  git(['worktree', 'add', '-q', '-b', 'ENG-2-hand', path.join(parent, 'ENG-2-hand'), 'main']);
  assert.strictEqual(pendingTeardown('ENG-2-hand', repo, head('ENG-2-hand')), null);
  // a spawned environment on a branch that existed before it: teardown keeps the branch, so P7 stays open
  git(['branch', 'ENG-3-old']);
  spawn('ENG-3-old');
  assert.strictEqual(pendingTeardown('ENG-3-old', repo, head('ENG-3-old')), null);
  // spawn's worktree replaced by hand at the same path, on the same branch: the mark is gone, so P7 stays open
  spawn('ENG-4-swap');
  git(['worktree', 'remove', path.join(parent, 'ENG-4-swap')]);
  git(['worktree', 'add', '-q', path.join(parent, 'ENG-4-swap'), 'ENG-4-swap']);
  assert.strictEqual(pendingTeardown('ENG-4-swap', repo, head('ENG-4-swap')), null);
  // ...also when that registration carries some other mark
  const admin = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: path.join(parent, 'ENG-4-swap'), encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(admin, 'brainfab-env-mark'), 'not-spawns');
  assert.strictEqual(pendingTeardown('ENG-4-swap', repo, head('ENG-4-swap')), null);
  // a local-only commit beyond the merged head: P7 is open now, not pending teardown
  spawn('ENG-5-extra');
  const wt5 = path.join(parent, 'ENG-5-extra');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'pr'], { cwd: wt5 });
  const mergedHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt5, encoding: 'utf8' }).trim();
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'local only'], { cwd: wt5 });
  assert.strictEqual(pendingTeardown('ENG-5-extra', repo, mergedHead), null);
  assert.strictEqual(pendingTeardown('ENG-5-extra', repo, head('ENG-5-extra')), wt5);
  // the branch rewritten in place to an unrelated history no longer continues spawn's commit: P7 stays open
  spawn('ENG-6-rewritten');
  const wt6 = path.join(parent, 'ENG-6-rewritten');
  const tree = execFileSync('git', ['write-tree'], { cwd: wt6, encoding: 'utf8' }).trim();
  const orphan = execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-m', 'unrelated'], { cwd: wt6, encoding: 'utf8' }).trim();
  execFileSync('git', ['reset', '-q', '--hard', orphan], { cwd: wt6 });
  assert.strictEqual(pendingTeardown('ENG-6-rewritten', repo, head('ENG-6-rewritten')), null);
  // the branch checked out in the main checkout: P7 stays open
  assert.strictEqual(pendingTeardown('main', repo, head('main')), null);
  fs.rmSync(parent, { recursive: true, force: true });
});
