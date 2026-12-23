#!/usr/bin/env node

'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { evaluate, parseWaiver } = require('./check-review-waiver');

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const SLOTS = ['GPT-6.2 Sol', 'Opus 5.5'];

function body({ slot = 'GPT-6.2 Sol', pr = '71', head = HEAD, reason = 'Sol paused by the owner', at = '2026-12-24T12:00:00Z', tail = '' } = {}) {
  return `Review-Waiver: ${slot}\nPR: ${pr}\nHead: ${head}\nReason: ${reason}\nAuthorized-At: ${at}\n${tail}`;
}

function comment(over = {}) {
  return { id: 1, author: 'owner', association: 'OWNER', body: body(), createdAt: '2026-12-24T12:01:00Z', updatedAt: '2026-12-24T12:01:00Z', ...over };
}

function state(over = {}) {
  return { repoOwner: { login: 'owner', type: 'User' }, pr: { number: 71, headRefOid: HEAD }, slots: SLOTS, files: ['skills/x/SKILL.md'], comments: [comment()], ...over };
}

const why = s => evaluate(s).rejected.flatMap(r => r.why).join(' | ');

test('a waiver by the owner, for this PR, slot and head, with reason and time, skips that slot', () => {
  const { waiver, rejected } = evaluate(state());
  assert.equal(rejected.length, 0);
  assert.equal(waiver.slot, 'GPT-6.2 Sol');
  assert.equal(waiver.reason, 'Sol paused by the owner');
  assert.equal(waiver.at, '2026-12-24T12:00:00Z');
});

test('default off: no waiver comment means no waiver', () => {
  const s = state({ comments: [{ ...comment(), body: 'Looks fine to me. Waiver later maybe.' }] });
  assert.deepEqual(evaluate(s), { waiver: null, rejected: [] });
});

test('unauthorized: another account, or the owner login without the OWNER association', () => {
  assert.equal(evaluate(state({ comments: [comment({ author: 'mallory', association: 'COLLABORATOR' })] })).waiver, null);
  assert.equal(evaluate(state({ comments: [comment({ association: 'MEMBER' })] })).waiver, null);
  assert.match(why(state({ comments: [comment({ author: 'mallory' })] })), /not the repository owner owner/);
});

test('an organization-owned repository has no single owner to authorize a waiver', () => {
  assert.equal(evaluate(state({ repoOwner: { login: 'owner', type: 'Organization' } })).waiver, null);
});

test('stale: a new commit on the PR voids the waiver', () => {
  const s = state({ pr: { number: 71, headRefOid: OTHER } });
  assert.equal(evaluate(s).waiver, null);
  assert.match(why(s), /stale/);
});

test('bound to the PR: a waiver naming another PR does not count', () => {
  assert.match(why(state({ comments: [comment({ body: body({ pr: '70' }) })] })), /PR 70 is not #71/);
});

test('bound to a named slot: an unknown, the synthesis, or an abbreviated label does not count', () => {
  for (const slot of ['Sol', 'GPT-6.2 Astra', 'gpt-6.2 sol', '']) {
    assert.equal(evaluate(state({ comments: [comment({ body: body({ slot }) })] })).waiver, null, slot);
  }
});

test('a short or malformed head, an empty reason, and a missing or future time are refused', () => {
  for (const b of [body({ head: HEAD.slice(0, 12) }), body({ reason: '' }), body({ at: '' }), body({ at: '2026-12-24 12:00' }), body({ at: '2026-12-25T00:00:00Z' })]) {
    assert.equal(evaluate(state({ comments: [comment({ body: b })] })).waiver, null, b);
  }
});

test('the five lines must open the comment, in order, followed by a blank line', () => {
  assert.equal(parseWaiver('Note\n' + body()), null);
  assert.match(parseWaiver('Review-Waiver: GPT-6.2 Sol\nHead: x\nPR: 71\nReason: r\nAuthorized-At: t').error, /line 2/);
  assert.match(parseWaiver(body({ tail: 'Extra: line' })).error, /blank line/);
  assert.equal(parseWaiver(body({ tail: '\nWhy in prose.' })).reason, 'Sol paused by the owner');
});

test('an edited waiver comment does not count', () => {
  assert.match(why(state({ comments: [comment({ updatedAt: '2026-12-24T13:00:00Z' })] })), /edited/);
});

test('waiving both independent slots on one head voids every waiver: one pass always remains', () => {
  const s = state({ comments: [comment(), comment({ id: 2, body: body({ slot: 'Opus 5.5' }) })] });
  assert.equal(evaluate(s).waiver, null);
  assert.match(why(s), /more than one slot/);
});

test('a PR that changes the gate is never waived, including the one that adopts this rule', () => {
  for (const f of ['AGENTS.md', 'models.json', 'scripts/check-review-waiver.js']) {
    const s = state({ files: ['docs/x.md', f] });
    assert.equal(evaluate(s).waiver, null, f);
    assert.match(why(s), /changes the gate/);
  }
});

test('an invalid waiver alongside a valid one does not block it; the newest valid one is quoted', () => {
  const s = state({ comments: [comment({ id: 1, author: 'mallory', association: 'NONE' }), comment({ id: 2 }), comment({ id: 3, body: body({ reason: 'newer' }), createdAt: '2026-12-24T12:05:00Z', updatedAt: '2026-12-24T12:05:00Z' })] });
  const { waiver, rejected } = evaluate(s);
  assert.equal(waiver.reason, 'newer');
  assert.equal(rejected.length, 1);
});
