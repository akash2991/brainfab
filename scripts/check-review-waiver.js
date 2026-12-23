#!/usr/bin/env node
/**
 * check-review-waiver.js
 *
 * Reads a brain PR's owner waiver of one independent review pass (AGENTS.md, "Exception: owner waiver of one
 * independent pass"). There is no waiver unless the repository owner posts one, so the default is both passes.
 * A waiver is a PR comment whose opening lines are exactly:
 *
 *   Review-Waiver: <label of one `independent` entry in the base branch's models.json>
 *   PR: <this PR's number>
 *   Head: <the PR's full 40-character head commit>
 *   Reason: <why the pass is skipped>
 *   Authorized-At: <UTC time, YYYY-MM-DDTHH:MM:SSZ>
 *
 * It counts only when every one of these holds: the repository belongs to a user (not an organization) and the
 * comment's author is that user with GitHub's OWNER association; the comment was never edited; the slot names one
 * independent entry; PR and Head match the PR as it is now, so any new commit voids it; Reason is not empty;
 * Authorized-At is no later than GitHub's own time for the comment; no other slot is waived on the same head, so one
 * independent pass always remains; and the PR changes none of the files that define the gate.
 *
 * It never reports a pass. It prints the slot as "SKIPPED BY OWNER", with the comment, head, reason and time, for the
 * synthesis and the merge record to quote. The other independent pass and the synthesis are still required.
 *
 * Usage: node scripts/check-review-waiver.js --pr <number> [--repo owner/name]
 * Exit codes: 0 = one valid waiver for this head, 1 = none (both passes required), 2 = usage or GitHub error
 */

'use strict';

const { execFileSync } = require('child_process');

// The files that define the gate. A PR that changes any of them is never waived: the rule cannot adopt or widen itself.
const GATE_FILES = ['AGENTS.md', 'models.json', 'scripts/check-review-waiver.js', 'scripts/check-review-waiver-test.js'];
const KEYS = ['review-waiver', 'pr', 'head', 'reason', 'authorized-at'];
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

// The opening block of "Key: value" lines, in order, or null when the comment does not start with exactly that block.
function parseWaiver(body) {
  const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
  if (!/^review-waiver\s*:/i.test(lines[0] || '')) return null;
  const fields = {};
  for (let i = 0; i < KEYS.length; i++) {
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(lines[i] || '');
    if (!m || m[1].toLowerCase() !== KEYS[i]) return { error: `line ${i + 1} must be "${KEYS[i]}:" (the five lines, in order)` };
    fields[KEYS[i]] = m[2].trim();
  }
  if (lines[KEYS.length] !== undefined && lines[KEYS.length].trim() !== '' ) return { error: 'the five lines must be followed by a blank line or the end' };
  return { slot: fields['review-waiver'], pr: fields.pr, head: fields.head, reason: fields.reason, at: fields['authorized-at'] };
}

// state: { repoOwner: { login, type }, pr: { number, headRefOid }, slots: [labels], files: [paths], comments: [
//   { id, url, author, association, body, createdAt, updatedAt } ] }
// Returns { waiver, rejected } where waiver is the one valid waiver or null and rejected lists why each candidate failed.
function evaluate(state) {
  const rejected = [];
  const valid = [];
  const touched = (state.files || []).filter(f => GATE_FILES.includes(f));
  for (const c of state.comments || []) {
    const w = parseWaiver(c.body);
    if (!w) continue;
    const why = [];
    if (w.error) why.push(w.error);
    if (!state.repoOwner || state.repoOwner.type !== 'User') why.push('the repository is not owned by a single user, so there is no owner to authorize a waiver');
    else if (c.author !== state.repoOwner.login || c.association !== 'OWNER') why.push(`posted by ${c.author || 'unknown'} (${c.association || 'no association'}), not the repository owner ${state.repoOwner.login}`);
    if (c.updatedAt && c.updatedAt !== c.createdAt) why.push('the comment was edited; post a new one');
    if (!w.error) {
      const hits = (state.slots || []).filter(s => s === w.slot);
      if (hits.length !== 1) why.push(`"${w.slot}" is not the label of exactly one independent entry (${(state.slots || []).join(', ')})`);
      if (w.pr !== String(state.pr.number)) why.push(`PR ${w.pr || '(empty)'} is not #${state.pr.number}`);
      if (!/^[0-9a-f]{40}$/.test(w.head)) why.push('Head is not a full 40-character commit');
      else if (w.head !== state.pr.headRefOid) why.push(`stale: Head ${w.head.slice(0, 12)} is not the PR head ${String(state.pr.headRefOid).slice(0, 12)}`);
      if (!w.reason) why.push('Reason is empty');
      if (!TIME.test(w.at) || Number.isNaN(Date.parse(w.at))) why.push('Authorized-At is not a UTC time like 2026-12-24T12:00:00Z');
      else if (Date.parse(w.at) > Date.parse(c.createdAt)) why.push('Authorized-At is later than the comment itself');
    }
    if (touched.length) why.push(`the PR changes the gate (${touched.join(', ')}), which is never waived`);
    if (why.length) rejected.push({ comment: c, why });
    else valid.push({ comment: c, ...w });
  }
  const slots = [...new Set(valid.map(v => v.slot))];
  if (slots.length > 1) {
    for (const v of valid) rejected.push({ comment: v.comment, why: [`waivers name more than one slot on this head (${slots.join(', ')}); one independent pass must remain`] });
    return { waiver: null, rejected };
  }
  // Several valid waivers of the same slot: the newest one is quoted.
  const waiver = valid.sort((a, b) => Date.parse(b.comment.createdAt) - Date.parse(a.comment.createdAt))[0] || null;
  return { waiver, rejected };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function load(repo, number) {
  const meta = JSON.parse(gh(['api', `repos/${repo}`]));
  const pr = JSON.parse(gh(['api', `repos/${repo}/pulls/${number}`]));
  const base = JSON.parse(gh(['api', `repos/${repo}/contents/models.json?ref=${pr.base.sha}`]));
  const models = JSON.parse(Buffer.from(base.content, 'base64').toString('utf8'));
  const files = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/files?per_page=100`])).flat().map(f => f.filename);
  const comments = JSON.parse(gh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${number}/comments?per_page=100`])).flat();
  return {
    repoOwner: { login: meta.owner.login, type: meta.owner.type },
    pr: { number: pr.number, headRefOid: pr.head.sha, state: pr.state },
    slots: (models.independent || []).map(e => e.label),
    files,
    comments: comments.map(c => ({ id: c.id, url: c.html_url, author: c.user && c.user.login, association: c.author_association, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at })),
  };
}

function main(argv) {
  const usage = 'usage: check-review-waiver.js --pr <number> [--repo owner/name]';
  const at = k => { const i = argv.indexOf(k); return i === -1 ? undefined : argv[i + 1]; };
  const number = at('--pr');
  const repo = at('--repo') || 'akash2991/brainfab';
  if (!/^\d+$/.test(number || '') || !/^[^/\s]+\/[^/\s]+$/.test(repo)) { console.error(usage); return 2; }
  let state;
  try { state = load(repo, number); } catch (err) { console.error(`check-review-waiver: ${String(err.stderr || err.message).trim()}`); return 2; }
  const { waiver, rejected } = evaluate(state);
  for (const r of rejected) console.error(`check-review-waiver: not a waiver: ${r.comment.url || r.comment.id}: ${r.why.join('; ')}`);
  if (!waiver) {
    console.log(`#${number} at ${state.pr.headRefOid}: no owner waiver for this head; both independent passes are required`);
    return 1;
  }
  console.log(`#${number} at ${state.pr.headRefOid}: ${waiver.slot}: SKIPPED BY OWNER (not passed)`);
  console.log(`  waiver: ${waiver.comment.url || waiver.comment.id} by ${waiver.comment.author}, authorized ${waiver.at}`);
  console.log(`  reason: ${waiver.reason}`);
  console.log(`  still required: the other independent pass and the synthesis, on this head`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { parseWaiver, evaluate, GATE_FILES };
