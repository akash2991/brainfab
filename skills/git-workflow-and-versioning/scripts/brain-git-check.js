#!/usr/bin/env node
'use strict';

// Checks the mechanical git-workflow-and-versioning rules so no agent has to remember them:
//   commit-msg <file>            P3, P4   message anatomy: type(scope), ticket id, Model / Thinking-effort / Harness trailers
//   branch [<name>]              P5       branch is <ticket>-<slug>
//   commits --base <ref>         P3, P4   every commit in <base>..<head> passes commit-msg
//   push                         P5       stdin from git's pre-push hook: each pushed refs/heads/* branch is <ticket>-<slug>
//   pr --base <ref>              P10, P11, P13, P17   title starts with the ticket id, size within limits, changelog touched, blast radius graded
// Exit 0 when every check passes, 1 with one line per failure, 2 on bad usage.
// Environment: LINEAR_TEAM narrows the ticket pattern to one team key; BRAIN_PR_MAX_LINES and BRAIN_PR_MAX_FILES
// override 400 and 10; PR_TITLE and PR_BODY supply the title and body (CI passes them without shell quoting).
// The protected branches are main plus the repository's default branch (origin/HEAD), when one is known.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const TYPES = 'feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert';
// git's own merge subjects: "Merge pull request #n ..." and "Merge branch ...". Anything else starting "Merge " is a commit.
const GIT_MERGE = /^Merge (pull request #\d+|branch |remote-tracking branch )/;
const LOCKFILES = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|composer\.lock|Gemfile\.lock)$/;
const CHANGELOG = /(^|\/)CHANGELOG\.md$/;
const SIZE_EXCEPTION = /^Size-exception:[ \t]*\S/m;

function ticketSource(env = process.env) {
  return env.LINEAR_TEAM ? `${env.LINEAR_TEAM.replace(/[^A-Za-z0-9]/g, '')}-\\d+` : '[A-Z][A-Z0-9]*-\\d+';
}

// allowFixup is for the local commit-msg hook only: autosquash folds fixup!/squash! commits before a PR merges, and CI
// (which runs without it) rejects any that are left unsquashed.
function checkCommitMessage(raw, env = process.env, { allowFixup = false, mergeCommit = false } = {}) {
  const message = raw.split(/\r?\n/).filter(l => !l.startsWith('#')).join('\n').trim();
  const ticket = ticketSource(env);
  const subject = message.split('\n')[0] || '';
  // A git revert keeps the subject shape of git's own "Revert \"…\"", but still needs its ticket and trailers (P2, P3).
  // fixup!/squash! are not exempt: they must be autosquashed before the PR is merged, so the commit that lands is checked.
  const revert = /^Revert ".*"/.test(subject);
  const errors = [];
  if (revert && !new RegExp(`\\b${ticket}\\b`).test(message)) errors.push('revert commit: name the ticket id it belongs to (P2)');
  if (allowFixup && /^(fixup! |squash! )/.test(subject)) return [];
  if (mergeCommit && GIT_MERGE.test(subject)) {
    if (!new RegExp(`\\b${ticket}\\b`).test(message)) errors.push('merge commit: put the ticket id in the message (P15)');
    return errors;
  }
  if (!revert && !new RegExp(`^(${TYPES})(\\([a-z0-9._/,-]+\\))?!?: \\S.* \\[${ticket}\\]$`).test(subject)) {
    errors.push(`subject must be "<type>(<scope>): <what changed> [<TICKET-ID>]", type one of ${TYPES.split('|').join(', ')} (P2, P3): got "${subject}"`);
  }
  for (const trailer of ['Model', 'Thinking-effort', 'Harness']) {
    if (!new RegExp(`^${trailer}:[ \\t]*\\S`, 'm').test(message)) errors.push(`missing trailer "${trailer}: <value>" (P3)`);
  }
  return errors;
}

function checkBranchName(name, env = process.env) {
  if (name === 'main' || name.startsWith('release/')) return [];
  if (!new RegExp(`^${ticketSource(env)}-[a-z0-9]+(-[a-z0-9]+)*$`).test(name)) {
    return [`branch "${name}" is not <ticket>-<slug>, for example ENG-123-login-form (P5)`];
  }
  return [];
}

function checkPrTitle(title, env = process.env) {
  if (!new RegExp(`^${ticketSource(env)}: \\S`).test(title || '')) {
    return [`PR title must be "<ticket>: <goal>": got "${title || ''}" (P10)`];
  }
  return [];
}

// The body's opening block: its lines from the first non-blank line to the next blank line, each an unindented
// "Key: value" (the key may be bold: "**Key:**" or "**Key**:"). The blast radius and verdicts live only here, so nothing in
// the Markdown that follows (code, quotes, lists, tables, HTML) can supply or hide one. Size-exception is still read anywhere:
// it only relaxes a size warning and grants no merge. A block with any other line is no
// header at all: null.
const HEADER_LINE = /^(?:\*\*)?([A-Za-z][A-Za-z -]*?)(?:\*\*)?[ \t]*:(?:\*\*)?[ \t]*(.*?)[ \t]*$/;

function headerFields(body) {
  const lines = String(body || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const fields = [];
  for (; i < lines.length && lines[i].trim(); i++) {
    const m = HEADER_LINE.exec(lines[i]);
    if (!m) return null;
    fields.push({ key: m[1].trim().toLowerCase(), value: m[2] });
  }
  return fields;
}

// P17: the PR body's opening block holds exactly one "Blast-radius: <low|medium|high> — <reason>". A missing,
// duplicated, or malformed grade is an error, never a lower grade: "medium-high" is not "medium". A line elsewhere in
// the body is not a declaration.
// The separator is a colon, or a dash with whitespace before it: "medium–high" or "medium-high" is a range, refused.
const BLAST_RADIUS = /^(low|medium|high)(?:[ \t]*:|[ \t]+[—–-])[ \t]*(\S.*)$/i;
// The reason may not name a grade other than the declared one, anywhere and in any form ("medium-to-high", "(high)",
// "high-traffic", "could be high"): one grade, no ranges or hedges. Repeating the declared grade is fine.
const GRADE_WORD = /(?<![A-Za-z])(low|medium|high)(?![A-Za-z])/gi;
const FORM = '"Blast-radius: <low|medium|high> — <reason>" in the PR body\'s opening block of "Key: value" lines, before its first blank line (P17)';

function parseBlastRadius(body) {
  const fields = headerFields(body);
  if (!fields) return { level: null, error: `PR body must open with a block of "Key: value" lines holding ${FORM}` };
  const declared = fields.filter(f => f.key === 'blast-radius');
  if (!declared.length) {
    const near = fields.find(f => /^blast[ _]?radius$/.test(f.key));
    return { level: null, error: near ? `found "${near.key}:"; the key is "Blast-radius:": ${FORM}` : `PR body needs ${FORM}` };
  }
  if (declared.length > 1) return { level: null, error: `PR body declares the blast radius ${declared.length} times; keep exactly one ${FORM}` };
  const m = BLAST_RADIUS.exec(declared[0].value);
  if (!m || /^<.*>$/.test(m[2].trim())) return { level: null, error: `"Blast-radius: ${declared[0].value}" is not ${FORM} with a real reason` };
  const level = m[1].toLowerCase();
  const other = [...m[2].matchAll(GRADE_WORD)].map(g => g[1].toLowerCase()).find(g => g !== level);
  if (other) return { level: null, error: `Blast-radius names a second grade (${other}); declare exactly one and describe the change without another grade word (P17)` };
  return { level, error: null };
}

function blastRadius(body) {
  return parseBlastRadius(body).level;
}

function checkBlastRadius(body) {
  const { error } = parseBlastRadius(body);
  return error ? [error] : [];
}

// numstat is the output of `git diff --numstat -z`: "<added>\t<deleted>\t<path>\0" per file, binary files "-\t-".
// NUL-delimited output is never quoted, so a non-ASCII path arrives as the name it has.
function parseNumstat(numstat) {
  return numstat.split('\0').filter(Boolean).map(record => {
    const [added, deleted, ...rest] = record.split('\t');
    return { path: rest.join('\t'), added: Number(added) || 0, deleted: Number(deleted) || 0, lines: (Number(added) || 0) + (Number(deleted) || 0) };
  });
}

// W6/W7/W10/W11: within a docs/ tree, use the full path of a recognized design Markdown as the identity.
// Only verified regular files in the PR head can pair. Deleted files still count separately.
const DESIGN_DOC = /(?:^|\/)docs\/(?:[^/]+\/)*(ARCHITECTURE|PRD|HLD|LLD)(-[^/]+)?\.md$/;

function designFileDiscount(changed, head, tracked) {
  const changedSet = new Set(changed);
  let discount = 0;
  for (const md of tracked) {
    const design = DESIGN_DOC.exec(md);
    if (!design) continue;
    const [, kind, topic] = design;
    const stem = md.slice(0, -3);
    const dir = md.slice(0, md.lastIndexOf('/') + 1);
    let html = `${stem}.html`;
    // Some services use e.g. HLD.md + remix-hld.html. Require a direct sibling link in that
    // canonical Markdown and just one matching target; do not infer pairs from a suffix alone.
    if (!topic && !tracked.has(html)) {
      const suffix = `-${kind.toLowerCase()}.html`;
      const candidates = changed.filter(f => f.startsWith(dir) && !f.slice(dir.length).includes('/')
        && f.endsWith(suffix) && tracked.has(f));
      if (candidates.length && Number(git(['cat-file', '-s', `${head}:${md}`])) <= 1024 * 1024) {
        const links = new Set(Array.from(git(['show', `${head}:${md}`]).matchAll(/\]\((?:\.\/)?([^\s/()]+\.html)\)/g), m => dir + m[1]));
        const siblings = [...links].filter(f => f.endsWith(suffix) && tracked.has(f));
        if (siblings.length === 1) [html] = siblings;
      }
    }
    const drawing = `${stem}.drawio`;
    const members = [md, html];
    if (kind === 'HLD') {
      // Lowercase hld.drawio is the template's alternate spelling for canonical HLD.md only.
      members.push(!topic && !tracked.has(drawing) ? `${dir}hld.drawio` : drawing);
    }
    discount += Math.max(0, members.filter(f => changedSet.has(f) && tracked.has(f)).length - 1);
  }
  return discount;
}

function sizeCounts(files, discount = 0) {
  // Keep the existing lockfile exclusion; P13 still sees lockfiles. Changelogs count normally.
  const counted = files.filter(f => !LOCKFILES.test(f.path));
  const lines = counted.reduce((n, f) => n + f.lines, 0);
  const logical = counted.length - discount;
  const locks = files.length - counted.length;
  const description = `${lines} changed lines, ${files.length} physical files, ${logical} logical files`
    + (locks ? ` (${locks} lockfiles excluded from the budget)` : '');
  return { lines, logical, description };
}

function checkSize(files, body = '', env = process.env, counts = sizeCounts(files)) {
  const maxLines = Number(env.BRAIN_PR_MAX_LINES) || 400;
  const maxFiles = Number(env.BRAIN_PR_MAX_FILES) || 10;
  if ((counts.lines <= maxLines && counts.logical <= maxFiles) || SIZE_EXCEPTION.test(body)) return [];
  return [`PR size: ${counts.description}; split it at ${maxLines} lines or ${maxFiles} logical files, or record "Size-exception: <reason>" in the PR body (P11)`];
}

// A changelog must gain a line; deleting or leaving the file untouched does not satisfy P13.
// P13 needs a line in the global changelog and in the changelog of every service the change touches. A service's
// changelog is the nearest CHANGELOG.md above a changed file. `allChangelogs` is the repository's list of them.
// The brain's documentation map keeps the project changelog in docs/ (references/documentation-map.md). A root
// CHANGELOG.md, whatever tool writes it, is not the project's global changelog.
const GLOBAL_CHANGELOGS = ['docs/CHANGELOG.md'];

function requiredChangelogs(changedPaths, allChangelogs) {
  const required = new Set();
  const global = GLOBAL_CHANGELOGS.find(c => allChangelogs.includes(c));
  if (global) required.add(global);
  for (const p of changedPaths) {
    if (CHANGELOG.test(p) || p.startsWith('templates/')) continue;
    const dir = p.split('/').slice(0, -1);
    while (dir.length) {
      const here = [...dir, 'CHANGELOG.md'].join('/');
      const inDocs = [...dir, 'docs', 'CHANGELOG.md'].join('/');
      const found = [here, inDocs].find(c => allChangelogs.includes(c));
      if (found) { required.add(found); break; }
      dir.pop();
    }
  }
  return [...required];
}

// `removed` lists the changelogs absent at head (the base-only ones from listChangelogs). Only a removed changelog may be
// moved, and only into a sibling in its service that is new in this PR (absent from `baseChangelogs`, the merge base's
// changelogs) and gains at least as many lines as the removed file lost; a rewritten existing sibling does not count. A live changelog that shrinks
// still fails. Without a base list every changelog is treated as existing, so no move passes.
function checkChangelog(files, allChangelogs = ['docs/CHANGELOG.md'], removed = [], baseChangelogs = allChangelogs) {
  // P13 needs a global changelog. A service changelog does not stand in for it, and a repository with none cannot pass.
  if (!GLOBAL_CHANGELOGS.some(c => allChangelogs.includes(c))) {
    return [`no global changelog (${GLOBAL_CHANGELOGS.join(' or ')}) in this repository, so P13 cannot be met: add one (P13)`];
  }
  const changed = files.map(f => f.path);
  // A changelog the PR touches must gain a line, including one it deletes while its service stays (listChangelogs
  // gives only live services' changelogs, so a removed service's deleted changelog is not in the list).
  const touched = allChangelogs.filter(c => changed.includes(c));
  const required = [...new Set([...requiredChangelogs(changed, allChangelogs), ...touched])];
  const missing = required.filter(c => {
    const entry = files.find(f => f.path === c);
    if (entry && entry.added >= 1) return false;
    // A changelog moved within its service: the file that takes its place must be a new changelog (a real move creates
    // it; a rewrite of one that already existed does not) and keep every line the old one had. The global changelog is never moved this way,
    // and a changelog that still exists at head is not moved, so it must gain a line itself.
    const dir = serviceDir(c);
    if (!entry || dir === '' || !removed.includes(c)) return true;
    return !files.some(f => f.path !== c && allChangelogs.includes(f.path) && !baseChangelogs.includes(f.path)
      && serviceDir(f.path) === dir && f.added >= entry.deleted);
  });
  return missing.length ? [`no added changelog line in ${missing.join(', ')} (P13: global and per-service)`] : [];
}

// The refs git's pre-push hook receives on stdin: "<local ref> <local sha> <remote ref> <remote sha>".
// The remote ref is the name that is judged: `git push origin HEAD:name` pushes HEAD under another name.
// Deletions (all-zero local sha) and tags are not branch updates. Direct pushes to main are refused (P8).
function checkPushedRefs(stdin, env = process.env, protectedBranches = ['main']) {
  const errors = [];
  for (const line of stdin.split('\n').filter(Boolean)) {
    const [, localSha, remoteRef] = line.split(' ');
    if (/^0+$/.test(localSha) || !remoteRef || !remoteRef.startsWith('refs/heads/')) continue;
    const branch = remoteRef.slice('refs/heads/'.length);
    if (protectedBranches.includes(branch)) { errors.push(`direct push to ${branch} is refused: open a PR (P8)`); continue; }
    if (branch.startsWith('release/')) continue;
    errors.push(...checkBranchName(branch, env));
  }
  return errors;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// Fixed-width Git mode + space + pathname, NUL-delimited and root-relative from any cwd.
function treeFiles(ref) {
  return git(['ls-tree', '-r', '-z', '--full-tree', '--format=%(objectmode) %(path)', ref]).split('\0').filter(Boolean);
}

// Every CHANGELOG.md tracked in the repository; the PR's own checkout is the source of truth.
// Every changelog the PR could require: those in the head tree, plus a changelog that exists only on the base while its
// service still has files at the head. A removed or renamed service has nothing left to log, so its changelog is not
// required. NUL-delimited output keeps non-ASCII names intact.
function changelogInventory(base, head = 'HEAD', headFiles = treeFiles(head).map(entry => entry.slice(7))) {
  // The base is the merge base, so a changelog added to main after the branch forked is not required of the branch.
  const mergeBase = base ? git(['merge-base', base, head]).trim() : null;
  const baseFiles = mergeBase ? git(['ls-tree', '-r', '-z', '--full-tree', '--name-only', mergeBase]).split('\0').filter(Boolean) : [];
  // A root CHANGELOG.md is not a P13 changelog (see GLOBAL_CHANGELOGS); only nested ones and docs/CHANGELOG.md count.
  const isChangelog = f => /(^|\/)CHANGELOG\.md$/.test(f) && f !== 'CHANGELOG.md' && !f.startsWith('templates/');
  const headSet = new Set(headFiles);
  // A folder is live when any file lies beneath it, not only directly in it.
  const liveDirs = new Set();
  for (const f of headFiles) {
    const parts = f.split('/').slice(0, -1);
    for (let i = 0; i <= parts.length; i++) liveDirs.add(parts.slice(0, i).join('/'));
  }
  const removed = baseFiles.filter(f => isChangelog(f) && !headSet.has(f) && liveDirs.has(serviceDir(f)));
  return { live: headFiles.filter(isChangelog), removed, base: baseFiles.filter(isChangelog) };
}

function listChangelogs(base, head = 'HEAD') {
  const { live, removed } = changelogInventory(base, head);
  return [...live, ...removed];
}

// The service directory a changelog belongs to: its folder, or the folder above docs/.
function serviceDir(changelog) {
  const parts = changelog.split('/').slice(0, -1);
  if (parts[parts.length - 1] === 'docs') parts.pop();
  return parts.join('/');
}

// The repository's default branch, as far as this checkout knows it. Pushes to it are refused like pushes to main.
function protectedBranches() {
  const names = new Set(['main']);
  try { names.add(git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim().replace(/^origin\//, '')); } catch { /* no origin/HEAD */ }
  return [...names];
}

function optionValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i === -1 ? undefined : argv[i + 1];
}

function report(errors) {
  for (const e of errors) console.error(`brain-git-check: ${e}`);
  process.exit(errors.length ? 1 : 0);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'commit-msg') {
    if (!rest[0]) { console.error('usage: commit-msg <message-file>'); process.exit(2); }
    // A merge is in progress while MERGE_HEAD exists; only then is git's own merge subject exempt.
    const mergeCommit = fs.existsSync(path.join(git(['rev-parse', '--git-dir']).trim(), 'MERGE_HEAD'));
    return report(checkCommitMessage(fs.readFileSync(rest[0], 'utf8'), process.env, { allowFixup: true, mergeCommit }));
  }
  if (cmd === 'branch') {
    const name = rest[0] || git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    return report(checkBranchName(name));
  }
  if (cmd === 'commits') {
    const base = optionValue(rest, '--base');
    if (!base) { console.error('usage: commits --base <ref> [--head <ref>]'); process.exit(2); }
    const head = optionValue(rest, '--head') || 'HEAD';
    const errors = [];
    for (const line of git(['rev-list', '--parents', `${base}..${head}`]).split('\n').filter(Boolean)) {
      const [sha, ...parents] = line.split(' ');
      const mergeCommit = parents.length > 1;
      for (const e of checkCommitMessage(git(['log', '-1', '--format=%B', sha]), process.env, { mergeCommit })) errors.push(`${sha.slice(0, 8)}: ${e}`);
    }
    return report(errors);
  }
  if (cmd === 'push') {
    return report(checkPushedRefs(fs.readFileSync(0, 'utf8'), process.env, protectedBranches()));
  }
  if (cmd === 'pr') {
    const base = optionValue(rest, '--base');
    if (!base) { console.error('usage: pr --base <ref> [--head <ref>] [--title <t>]'); process.exit(2); }
    const head = optionValue(rest, '--head') || 'HEAD';
    const files = parseNumstat(git(['diff', '--numstat', '-z', '--no-renames', `${base}...${head}`]));
    const body = process.env.PR_BODY || '';
    const entries = treeFiles(head);
    const regular = new Set(entries.filter(e => /^100(?:644|755) /.test(e)).map(e => e.slice(7)));
    const counts = sizeCounts(files, designFileDiscount(files.map(f => f.path), head, regular));
    const sizeErrors = checkSize(files, body, process.env, counts);
    if (!sizeErrors.length) console.log(`brain-git-check: PR size (P11): ${counts.description}`);
    const { live, removed, base: baseChangelogs } = changelogInventory(base, head, entries.map(e => e.slice(7)));
    return report([
      ...checkPrTitle(optionValue(rest, '--title') || process.env.PR_TITLE),
      ...checkBlastRadius(body),
      ...sizeErrors,
      ...checkChangelog(files, [...live, ...removed], removed, baseChangelogs),
    ]);
  }
  console.error('usage: brain-git-check.js commit-msg <file> | branch [<name>] | commits --base <ref> | pr --base <ref>');
  process.exit(2);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { checkCommitMessage, checkBranchName, checkPrTitle, headerFields, parseBlastRadius, blastRadius, checkBlastRadius, parseNumstat, checkSize, checkChangelog, requiredChangelogs, checkPushedRefs, ticketSource, GLOBAL_CHANGELOGS, listChangelogs, changelogInventory };
