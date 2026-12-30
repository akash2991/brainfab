#!/usr/bin/env node

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');
const { validate } = require('./validate-models');

const ROOT = path.resolve(__dirname, '..');
const sandboxes = [];

const GATE = {
  independent: [
    { label: 'GPT-6.2 Sol', harness: 'pi', model: 'openai-codex/gpt-6.2-sol', effort: 'high' },
    { label: 'Opus 5.5', harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  ],
  synthesis: { label: 'GPT-6.2 Astra', harness: 'pi', model: 'openai-codex/gpt-6.2-astra', effort: 'high' },
  'artifact-sync': { label: 'Sonnet 5.5', harness: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
  artifacts: [{ path: 'docs/map.json', sources: ['scripts/**/*.js'], then: 'node build.js', outputs: ['docs/map.html'] }],
};
const SYNC = GATE['artifact-sync'];
const PROJECT = { 'code-reviewer': { label: 'GPT-6.2 Sol', harness: 'pi', model: 'openai-codex/gpt-6.2-sol', effort: 'medium' }, design: { label: 'Fable 5.2', harness: 'claude', model: 'claude-fable-5-2', effort: 'high' }, 'artifact-sync': SYNC, artifacts: [] };
const GATE_PROSE = '2. **Two independent review passes.** One per entry in `models.json`.\n3. **Third-agent synthesis.** The `synthesis` entry in `models.json`.\n';
const PROJECT_PROSE = 'Start it, except for a `code-reviewer`, on its entry in `models.json`.\n**Design work runs on a frontier model.** The `design` entry in `models.json`.\n';

function sandbox({ gate = GATE, project = PROJECT, agents = GATE_PROSE, projectAgents = PROJECT_PROSE } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-models-test-'));
  sandboxes.push(root);
  fs.mkdirSync(path.join(root, 'project'));
  const write = (rel, v) => fs.writeFileSync(path.join(root, rel), typeof v === 'string' ? v : JSON.stringify(v));
  write('models.json', gate);
  write('project/models.json', project);
  write('AGENTS.md', agents);
  write('project/AGENTS.md', projectAgents);
  fs.mkdirSync(path.join(root, 'docs'));
  write('docs/map.json', '{}');
  write('docs/map.html', '');
  return root;
}

afterEach(() => { while (sandboxes.length) fs.rmSync(sandboxes.pop(), { recursive: true, force: true }); });

test('the repository passes', () => {
  assert.deepEqual(validate(ROOT), []);
});

test('a valid sandbox passes', () => {
  assert.deepEqual(validate(sandbox()), []);
});

test('a configured label or id in prose fails, with its line', () => {
  const errors = validate(sandbox({ agents: `${GATE_PROSE}one using **GPT-6.2 Sol**\n` }));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^AGENTS\.md:3: names a model \(.*"gpt-6\.2-sol"/);
  assert.match(validate(sandbox({ projectAgents: `${PROJECT_PROSE}run openai-codex/gpt-6.2-astra\n` })).join('\n'), /project\/AGENTS\.md:3/);
});

test('a model-like name not in the config still fails', () => {
  for (const text of ['on **GPT-6.1 Sol**', 'using Opus 5.5', 'model claude-sonnet-5-5', 'gpt-7-nova', 'Fable 5.2',
    'Use GPT 6.1 Sol.', 'Use Claude Opus.', 'opus5.5', 'Opus-5.5', 'GPT\u20116.1', 'gpt\u00a06.2 sol']) {
    assert.equal(validate(sandbox({ agents: `${GATE_PROSE}${text}\n` })).length, 1, text);
  }
});

test('the reviewer-selection lines must point to the config', () => {
  assert.match(validate(sandbox({ agents: 'no pointer\n' })).join('\n'), /AGENTS\.md: cannot find the reviewer-selection instruction containing \*\*Two independent/);
  const elsewhere = GATE_PROSE.replace('One per entry in `models.json`.', 'Two of them.') + 'See models.json.\n';
  assert.match(validate(sandbox({ agents: elsewhere })).join('\n'), /^AGENTS\.md:1: the reviewer-selection instruction must point/m);
  assert.match(validate(sandbox({ projectAgents: 'except for a `code-reviewer` on the defaults.\nmodels.json\n' })).join('\n'), /project\/AGENTS\.md:1: the reviewer-selection/);
});

test('config shape errors are reported', () => {
  const cases = [
    [{ ...GATE, independent: [GATE.independent[0]] }, /exactly two/],
    [{ ...GATE, independent: [...GATE.independent, GATE.synthesis] }, /exactly two/],
    [{ ...GATE, independent: [GATE.independent[0], { ...GATE.independent[1], effort: 'minimal' }] }, /independent\[1\]\.effort: "minimal" is not one of claude's/],
    [{ ...GATE, synthesis: { ...GATE.synthesis, harness: 'constructor' } }, /harness: "constructor" is not one of pi, claude, agy$/m],
    [null, /^models\.json: must be an object$/m],
    [{ ...GATE, independent: [GATE.independent[0], GATE.independent[0]] }, /different models/],
    [{ ...GATE, synthesis: { ...GATE.synthesis, harness: 'codex' } }, /harness: "codex"/],
    [{ ...GATE, synthesis: { ...GATE.synthesis, model: 'gpt-6.2-astra' } }, /not an exact pi model id/],
    [{ ...GATE, synthesis: { ...GATE.synthesis, effort: 'huge' } }, /effort: "huge"/],
    [{ ...GATE, synthesis: { ...GATE.synthesis, label: '' } }, /synthesis\.label: required/],
    [{ ...GATE, extra: 1 }, /unknown field\(s\) extra/],
    ['{not json', /invalid JSON/],
  ];
  for (const [gate, re] of cases) assert.match(validate(sandbox({ gate })).join('\n'), re);
  assert.match(validate(sandbox({ project: { 'code-reviewer': { ...PROJECT['code-reviewer'], model: 'opus' } } })).join('\n'), /code-reviewer\.model/);
  assert.match(validate(sandbox({ project: {} })).join('\n'), /code-reviewer: must be an object/);
  assert.match(validate(sandbox({ project: null })).join('\n'), /^project\/models\.json: must be an object$/m);
  assert.match(validate(sandbox({ project: '{not json' })).join('\n'), /project\/models\.json: invalid JSON/);
  assert.match(validate(sandbox({ project: { 'code-reviewer': { ...PROJECT['code-reviewer'], harness: 'claude', model: 'claude-opus-5-5', effort: 'minimal' } } })).join('\n'), /code-reviewer\.effort: "minimal" is not one of claude's/);
});

test('the owner may skip one independent pass, standing, with the date and their words', () => {
  const skipped = { by: 'owner', on: '2026-12-24', quote: 'now I am making it skippable' };
  const sol = { ...GATE.independent[0], skipped };
  assert.deepEqual(validate(sandbox({ gate: { ...GATE, independent: [sol, GATE.independent[1]] } })), []);
  const cases = [
    [[sol, { ...GATE.independent[1], skipped }], /at most one reviewer can be skipped/],
    [[{ ...sol, skipped: { ...skipped, by: 'agent' } }, GATE.independent[1]], /skipped\.by: must be "owner"/],
    [[{ ...sol, skipped: { ...skipped, on: '2026-02-30' } }, GATE.independent[1]], /skipped\.on: must be the date/],
    [[{ ...sol, skipped: { ...skipped, on: '2026-13-01' } }, GATE.independent[1]], /skipped\.on: must be the date/],
    [[{ ...sol, skipped: { ...skipped, on: '2026-00-10' } }, GATE.independent[1]], /skipped\.on: must be the date/],
    [[{ ...sol, skipped: null }, GATE.independent[1]], /skipped: must be an object/],
    [[{ ...sol, skipped: { ...skipped, quote: ' ' } }, GATE.independent[1]], /skipped\.quote: required/],
    [[{ ...sol, skipped: { ...skipped, until: 'x' } }, GATE.independent[1]], /skipped: unknown field\(s\) until/],
    [[{ ...sol, skipped: true }, GATE.independent[1]], /skipped: must be an object/],
  ];
  for (const [independent, re] of cases) assert.match(validate(sandbox({ gate: { ...GATE, independent } })).join('\n'), re);
  assert.match(validate(sandbox({ gate: { ...GATE, synthesis: { ...GATE.synthesis, skipped } } })).join('\n'), /synthesis\.skipped: only an independent reviewer/);
  assert.match(validate(sandbox({ gate: { ...GATE, 'artifact-sync': { ...SYNC, skipped } } })).join('\n'), /artifact-sync\.skipped: only an independent reviewer/);
  assert.match(validate(sandbox({ project: { ...PROJECT, 'code-reviewer': { ...PROJECT['code-reviewer'], skipped } } })).join('\n'), /code-reviewer\.skipped: only an independent reviewer/);
});

test('an effort one harness accepts and another refuses is judged per harness', () => {
  assert.deepEqual(validate(sandbox({ project: { ...PROJECT, 'code-reviewer': { ...PROJECT['code-reviewer'], effort: 'minimal' } } })), []);
});

test('the artifact-sync entry is required and checked like a reviewer', () => {
  const { 'artifact-sync': _gone, ...gate } = GATE;
  assert.match(validate(sandbox({ gate })).join('\n'), /^models\.json\.artifact-sync: must be an object/m);
  assert.match(validate(sandbox({ project: { ...PROJECT, 'artifact-sync': { ...SYNC, effort: 'minimal' } } })).join('\n'), /project\/models\.json\.artifact-sync\.effort/);
  assert.match(validate(sandbox({ agents: `${GATE_PROSE}docs are kept by Sonnet 5.5\n` })).join('\n'), /AGENTS\.md:3: names a model/);
});

test('artifacts are checked: shape, paths, and existence in this repository only', () => {
  const art = GATE.artifacts[0];
  const cases = [
    [undefined, /artifacts: must be an array/],
    [[{ ...art, path: '../x' }], /artifacts\[0\]\.path: required repository-relative/],
    [[{ ...art, path: 'models.json' }], /models\.json is config, never an artifact/],
    [[art, art], /mapped twice/],
    [[{ ...art, sources: [] }], /sources: required non-empty array/],
    [[{ ...art, then: '' }], /then: must be a non-empty command/],
    [[{ ...art, outputs: ['/abs'] }], /outputs: must be an array of repository-relative paths/],
    [[{ path: 'docs/map.json', sources: ['x'], outputs: ['docs/map.html'] }], /only a then command writes outputs/],
    [[{ ...art, extra: 1 }], /unknown field\(s\) extra/],
    [[{ ...art, outputs: ['models.json'] }], /outputs: models\.json is config/],
    [[{ ...art, path: 'docs/missing.md' }], /docs\/missing\.md does not exist/],
  ];
  for (const [artifacts, re] of cases) assert.match(validate(sandbox({ gate: { ...GATE, artifacts } })).join('\n'), re, String(re));
  // A project's artifacts are its own files, so brainfab does not check that they exist.
  assert.deepEqual(validate(sandbox({ project: { ...PROJECT, artifacts: [{ path: 'docs/HLD.md', sources: ['src/**'] }] } })), []);
});

const asReviewer = entry => ({ ...PROJECT, 'code-reviewer': entry });

test('Gemini models are declared through agy (Antigravity)', () => {
  const hydrogen = { label: 'Gemini 4 Hydrogen', harness: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high' };
  assert.deepEqual(validate(sandbox({ project: asReviewer(hydrogen) })), []);
  assert.deepEqual(validate(sandbox({ gate: { ...GATE, independent: [GATE.independent[0], hydrogen] } })), []);
  assert.deepEqual(validate(sandbox({ gate: { ...GATE, synthesis: hydrogen } })), []);
});

test('the artifact sync runs on every harness its runner can start (claude, pi, agy)', () => {
  const hydrogen = { label: 'Gemini 4 Hydrogen', harness: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high' };
  assert.deepEqual(validate(sandbox({ gate: { ...GATE, 'artifact-sync': hydrogen } })), []);
  assert.deepEqual(validate(sandbox({ project: { ...PROJECT, 'artifact-sync': hydrogen } })), []);
  // Every harness the runner starts is one the config accepts.
  const entries = {
    claude: { ...GATE.independent.find(e => e.harness === 'claude'), effort: 'medium' },
    pi: { ...GATE.independent.find(e => e.harness === 'pi'), effort: 'medium' },
    agy: hydrogen,
  };
  for (const h of Object.keys(require('../skills/documentation/scripts/artifact-sync').HARNESSES)) {
    assert.ok(entries[h], `missing test fixture for sync harness ${h}`);
    assert.deepEqual(validate(sandbox({ gate: { ...GATE, 'artifact-sync': entries[h] } })), [], h);
  }
});

test('each model family runs on one harness: Codex on pi, Claude on claude, Gemini on agy', () => {
  const errs = entry => validate(sandbox({ project: asReviewer({ label: 'Zz', effort: 'high', ...entry }) })).join('\n');
  const cases = [
    ['pi', 'opencode-go/gemini-4-argon', /is not an exact pi model id; pi runs openai-codex\/<id> \(Codex models\)/],
    ['pi', 'anthropic/claude-opus-5-5', /pi runs openai-codex\/<id>/],
    ['claude', 'gemini-4-hydrogen-high', /claude runs claude-<id> \(Claude models\)/],
    ['claude', 'openai-codex/gpt-6.2-sol', /claude runs claude-<id>/],
    ['agy', 'claude-opus-4-6-thinking', /agy runs gemini-<id> \(Gemini models\)/],
    ['agy', 'claude-sonnet-4-6-high', /agy runs gemini-<id>/],
    ['agy', 'gpt-oss-120b-high', /agy runs gemini-<id>/],
  ];
  for (const [harness, model, re] of cases) assert.match(errs({ harness, model }), re, `${harness} ${model}`);
  // The wrong family is one error, not a second one about the effort suffix.
  assert.equal(validate(sandbox({ project: asReviewer({ label: 'Zz', harness: 'agy', model: 'gpt-oss-120b-medium', effort: 'high' }) })).length, 1);
});

test('agy entries are checked like the others', () => {
  const base = { label: 'Gemini 4 Hydrogen', harness: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high' };
  const errs = entry => validate(sandbox({ project: asReviewer(entry) })).join('\n');
  assert.match(errs({ ...base, effort: 'low' }), /model: "gemini-4-hydrogen-high" must be an agy id that ends in its effort "-low"/);
  // agy refuses --effort for an id without one.
  assert.match(errs({ ...base, model: 'gemini-4-hydrogen' }), /model: "gemini-4-hydrogen" must be an agy id that ends in its effort "-high"/);
  assert.deepEqual(validate(sandbox({ project: asReviewer({ ...base, model: 'gemini-3.8-flash-low', effort: 'low' }) })), []);
  // A label or a bare codename is not an id.
  for (const model of ['Gemini 4 Hydrogen', 'hydrogen', 'google/gemini-4-hydrogen-high']) {
    assert.match(errs({ ...base, model }), /is not an exact agy model id/, model);
  }
  assert.match(errs({ ...base, model: 'gemini-4-hydrogen-xhigh', effort: 'minimal' }), /"minimal" is not one of agy's/);
});

test('Gemini spellings in prose fail, the Gemini CLI does not', () => {
  for (const text of ['on Gemini 4 Hydrogen', 'gemini-4-hydrogen-high', 'Gemini Flash', 'gemini 3.8 flash', 'Gemini Neon']) {
    assert.equal(validate(sandbox({ agents: `${GATE_PROSE}${text}\n` })).length, 1, text);
  }
  for (const text of ['the `.gemini/commands/` directory', 'Gemini CLI', 'Gemini']) {
    assert.deepEqual(validate(sandbox({ agents: `${GATE_PROSE}${text}\n` })), [], text);
  }
});

test('effort variants of one agy model are the same reviewer', () => {
  const hydrogen = effort => ({ label: `Gemini 4 Hydrogen ${effort}`, harness: 'agy', model: `gemini-4-hydrogen-${effort}`, effort });
  assert.match(validate(sandbox({ gate: { ...GATE, independent: [hydrogen('high'), hydrogen('low')] } })).join('\n'), /the reviewers must use different models/);
  const flash = { label: 'Gemini 3.8 Flash', harness: 'agy', model: 'gemini-3.8-flash-low', effort: 'low' };
  assert.deepEqual(validate(sandbox({ gate: { ...GATE, independent: [hydrogen('high'), flash] } })), []);
});

test('the design entry is required, checked like the others, and pointed to from project/AGENTS.md', () => {
  const { design, ...noDesign } = PROJECT;
  assert.match(validate(sandbox({ project: noDesign })).join('\n'), /project\/models\.json\.design: must be an object/);
  assert.match(validate(sandbox({ project: { ...PROJECT, design: { ...design, model: 'fable' } } })).join('\n'), /design\.model/);
  assert.match(validate(sandbox({ projectAgents: 'Start it, except for a `code-reviewer`, on its entry in `models.json`.\n' })).join('\n'), /cannot find the reviewer-selection instruction containing \*\*Design work runs on a frontier model\.\*\*/);
  assert.match(validate(sandbox({ projectAgents: `${PROJECT_PROSE}run claude-fable-5-2\n` })).join('\n'), /project\/AGENTS\.md:3: names a model/);
});
