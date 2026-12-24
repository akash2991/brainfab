'use strict';

// Tests for validate-names.js (FAC-102): brainfab is the only name outside the listed exceptions.

const assert = require('assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { findings } = require('./validate-names');

function repo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brainfab-validate-names-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  return root;
}

test('flags each other name for the product', () => {
  const root = repo({
    'a.md': ['Run agent-brain pull.', 'See .agent-brain/state.', 'Set BRAIN_PR_MAX_LINES.', 'Set AGENT_BRAIN_TELEMETRY=off.',
      'Install agent-skills.', 'Type /brain backend-engineer.', 'Type /brain-status.', 'The brain installs it.', 'buildBrain(x)', 'brain_context', 'brainVersion', 'class BrainStore {}', 'const DEFAULT_BRAIN_DIR = 1;', 'Brainfab is fine; buildBrainfab and brainfab_context too.'].join('\n'),
  });
  assert.deepEqual(findings(root).map(f => f.line), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
});

test('allows the exceptions: upstream credit, Langfuse names, past tags, cited migration code, exempt files', () => {
  const root = repo({
    'a.md': ['From [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills).', "tracer 'agent-brain.metadata'",
      'tagged brain-v2.3.0', 'the Agent Skills specification', '/brainfab and /brainfab-status'].join('\n'),
    'b.js': ['// migration (FAC-102): the old folder', "const legacy = '.agent-brain';"].join('\n'),
    'CHANGELOG.md': '- agent-brain pull',
    'orginal/Goal.md': 'get rid of agent brain folder',
    'docs/report-2026-10-20.md': 'the brain then',
  });
  assert.deepEqual(findings(root), []);
});

test('a citation more than five lines above does not cover a line', () => {
  const root = repo({ 'c.js': ['// FAC-102', '', '', '', '', '', "const x = 'agent-brain';"].join('\n') });
  assert.deepEqual(findings(root).map(f => f.line), [7]);
});

test('in Markdown a citation covers its own paragraph, or the next one when it stands alone', () => {
  const root = repo({ 'd.md': ['## Moving', '', '<!-- FAC-102 -->', '', '', 'old agent-brain folder', 'and its agent-brain command', '', 'agent-brain again',
    '', 'a paragraph (FAC-102)', 'with agent-brain'].join('\n') });
  assert.deepEqual(findings(root).map(f => f.line), [9]);
});

test('the repository itself passes', () => {
  assert.deepEqual(findings(path.join(__dirname, '..')), []);
});
