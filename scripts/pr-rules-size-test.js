'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

function consumerPr(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const skill = path.join(__dirname, '../skills/git-workflow-and-versioning');
  const checker = '.agents/skills/git-workflow-and-versioning/scripts/brainfab-git-check.js';
  const workflow = fs.readFileSync(path.join(skill, 'templates/pr-rules.yml'), 'utf8');
  const run = workflow.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  write(checker, fs.readFileSync(path.join(skill, 'scripts/brainfab-git-check.js')));
  function add(indexEntries) {
    git('add', '.');
    // Use the index for paths the working filesystem cannot represent distinctly.
    for (const [file, text] of indexEntries) {
      const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: `${text}\n` }).toString().trim();
      const input = Buffer.concat([Buffer.from(`100644 ${oid}\t`), Buffer.from(file), Buffer.from('\0')]);
      execFileSync('git', ['-c', 'core.ignoreCase=false', 'update-index', '-z', '--index-info'], { cwd: dir, input });
    }
  }
  return {
    dir, write,
    base(indexEntries = []) {
      add(indexEntries);
      git('commit', '-qm', 'fixture base');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    },
    check(body = '', indexEntries = []) {
      add(indexEntries);
      if (git('diff', '--cached', '--name-only')) {
        git('commit', '-qm', 'docs(design): update wording [ENG-123]\n\nModel: test\nThinking-effort: low\nHarness: test');
      }
      return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', run], {
        cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HEAD_REF: 'ENG-123-docs', BASE_REF: 'main',
          HEAD_SHA: git('rev-parse', 'HEAD'), RUNNER_TEMP: path.join(dir, '.git'), PR_TITLE: 'ENG-123: update docs',
          PR_BODY: `Blast-radius: low — documentation only\n\n${body}` },
      });
    },
  };
}

test('consumer pr-rules: three paired documents pass with both required changelogs counted', t => {
  const pr = consumerPr(t);
  const renderings = ['docs/HLD-insurance-errands.md', 'docs/HLD-insurance-errands.html', 'docs/HLD-insurance-errands.drawio',
    'docs/HLD-sessions-personas.md', 'docs/HLD-sessions-personas.html', 'docs/PRD-insurance-errands.md', 'docs/PRD-insurance-errands.html'];
  const other = ['docs/LEARNINGS.md', 'services/personal_agent/docs/LLD.md', 'tasks/plan-insurance-errands.md'];
  const logs = ['docs/CHANGELOG.md', 'services/personal_agent/docs/CHANGELOG.md'];
  for (const f of [...renderings, ...other, ...logs]) pr.write(f, 'before\n');
  pr.base();
  for (const f of [...renderings, ...other]) pr.write(f, 'after\n');
  for (const f of logs) pr.write(f, 'before\nchanged the model name\n');
  let result = pr.check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /22 changed lines, 12 physical files, 8 logical files/);
  for (let i = 0; i < 3; i++) pr.write(`src/new-${i}.js`, 'new\n');
  result = pr.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /25 changed lines, 15 physical files, 11 logical files.*Size-exception/);
  assert.equal(pr.check('Size-exception: related additions').status, 0);
  fs.rmSync(path.join(pr.dir, 'src'), { recursive: true });
  for (const f of renderings) pr.write(f, 'expanded\n'.repeat(60));
  result = pr.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /435 changed lines, 12 physical files, 8 logical files/);
});

test('consumer pr-rules: only verified design siblings pair; directories and unrelated files stay distinct', t => {
  const pr = consumerPr(t);
  pr.base();
  const changes = {
    'docs/CHANGELOG.md': 'update designs',
    'docs/HLD.md': 'project design [links to a distinct design rendering](HLD-feature-hld.html)',
    'docs/HLD-feature-hld.md': 'distinct feature design',
    'docs/HLD-feature-hld.html': 'feature rendering',
    'docs/PRD.md': 'project requirements',
    'docs/history/PRD.html': 'not beside the project requirements',
    'services/reverse/docs/HLD.md': '`[example, not a rendering](remix-hld.html)`',
    'services/reverse/docs/remix-hld.html': 'non-matching stem',
    'services/reverse/docs/hld.drawio': 'service diagram',
    'services/reverse/docs/other-hld.html': 'unlinked',
    'docs/notes.md': 'notes',
    'docs/notes.html': 'not a design rendering',
    'docs/PRD.drawio': 'not an HLD drawing',
    'src/HLD.md': 'outside docs',
    'src/HLD.html': 'outside docs',
  };
  for (const [file, text] of Object.entries(changes)) pr.write(file, `${text}\n`);
  fs.symlinkSync('HLD.html', path.join(pr.dir, 'docs/PRD.html'));
  const result = pr.check();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /16 changed lines, 16 physical files, 14 logical files/);
});

test('consumer pr-rules: literal tree paths preserve pairing and P13 for non-ASCII service names', t => {
  const pr = consumerPr(t);
  const docs = 'services/café "test"/docs';
  const renderings = ['HLD.md', 'HLD.html', 'hld.drawio'];
  pr.write('docs/CHANGELOG.md', 'global log\n');
  pr.write(`${docs}/CHANGELOG.md`, 'service log\n');
  for (const file of renderings) pr.write(`${docs}/${file}`, 'before\n');
  pr.base();
  for (const file of renderings) pr.write(`${docs}/${file}`, 'after\n');
  pr.write('docs/CHANGELOG.md', 'global log\nupdated designs\n');
  let result = pr.check();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`no added changelog line in ${docs}/CHANGELOG.md (P13`), result.stderr);
  assert.match(result.stdout, /7 changed lines, 4 physical files, 2 logical files/);
  pr.write(`${docs}/CHANGELOG.md`, 'service log\nupdated designs\n');
  result = pr.check();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /8 changed lines, 5 physical files, 3 logical files/);
});

test('consumer pr-rules: distinct raw Git paths cannot pair after lossy UTF-8 decoding', t => {
  const pr = consumerPr(t);
  pr.base();
  pr.write('docs/CHANGELOG.md', 'update designs\n');
  // Incorrectly pairing the two paths would pass the default ten-logical-file cap.
  for (let i = 0; i < 8; i++) pr.write(`src/file-${i}.js`, 'new\n');
  const result = pr.check('', [
    [Buffer.from('service\xff/docs/HLD.md', 'latin1'), 'design'],
    [Buffer.from('service\xfe/docs/HLD.html', 'latin1'), 'rendering'],
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /11 changed lines, 11 physical files, 11 logical files.*\(P11\)/);
});

test('consumer pr-rules: when both HLD drawing spellings exist, only the same stem pairs', t => {
  const pr = consumerPr(t);
  const upper = 'docs/HLD.drawio';
  const lower = 'docs/hld.drawio';
  pr.write('docs/CHANGELOG.md', 'before\n');
  pr.write('docs/HLD.md', 'before\n');
  pr.base([[upper, 'before'], [lower, 'before']]);
  pr.write('docs/CHANGELOG.md', 'before\nupdated designs\n');
  pr.write('docs/HLD.md', 'after\n');
  let result = pr.check('', [[upper, 'before'], [lower, 'after']]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /5 changed lines, 3 physical files, 3 logical files/);
  result = pr.check('', [[upper, 'after'], [lower, 'before']]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /5 changed lines, 3 physical files, 2 logical files/);
});
