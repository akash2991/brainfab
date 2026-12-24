#!/usr/bin/env node
'use strict';

// brainfab is this product's only name (FAC-102). This fails on any other name for it in a tracked file, outside the
// exceptions below. Usage: node scripts/validate-names.js [--root <dir>]

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// Other names for the product. `brain` alone is the product too, except inside `brainfab`.
const OLD_NAMES = [
  /agent[-_ ]?brain/i,
  /AGENT_BRAIN/,
  /(?<![A-Za-z0-9_])BRAIN_[A-Z]/,
  /(?<!addyosmani\/)agent-skills/i,
  /\bAgent Skills\b(?! spec)/,
  /(?<![\w.-])\/brain(?:-status)?(?![\w-])/,
  /\bbrain\b/i,
  /brain(?=[A-Z_])/,                           // brainVersion, brain_context
  /[a-z]Brain/,                                // buildBrain, readBrainVersion
  /Brain(?=[A-Z0-9_])/,                         // BrainStore, BrainVersion
  /_BRAIN(?![a-z])/,                           // DEFAULT_BRAIN_DIR
];

// Whole files that keep other names on purpose.
const EXEMPT_FILES = [
  /^CHANGELOG\.md$/,                          // released sections are never rewritten
  /^LICENSE$/,                                 // the original copyright
  /^orginal\//,                                // the owner's source notes, Goal.md and User.md among them
  /^docs\/comparison\.md$/,                    // describes the original project under its own name
  /^docs\/[^/]*-20\d\d-\d\d-\d\d[^/]*\.md$/,   // dated reports: records of their day
  /^evals\/lab\/results-20\d\d-\d\d-\d\d/,     // dated results
  /^infra\//,                                  // live AWS tags and names; renamed with their own migration (FAC-127)
  /^scripts\/lib\/legacy-names\.js$/,          // the migration itself
  /^scripts\/legacy-names-test\.js$/,
  /^scripts\/brainfab-migration-test\.js$/,    // installs the old releases and checks the move
  /^skills\/git-workflow-and-versioning\/scripts\/brain-git-check\.js$/, // the old checker name, kept until the major after 7.x
  /^scripts\/legacy-agent-brain\.js$/,         // the old command, kept until the major after 7.x
  /^scripts\/validate-names(-test)?\.js$/,     // this check
];

// Text that may contain an old name wherever it appears.
const EXEMPT_TEXT = [
  /addyosmani\/agent-skills/g,                   // the original project, credited and linked
  /agent-brain\.(?:metadata|observations)/g,     // Langfuse tracer names, on the owner's hold
  /`brain:(?:pi:|claude:)?\$\{/g,                 // Langfuse launch identities, on the same hold
  /\bbrain-v[0-6]\.\d+\.\d+/g,                   // past release tags
  /list_agent_skills/g,                          // a Linear tool name
  /"agent-brain": "scripts\/legacy-agent-brain\.js"|scripts\/legacy-agent-brain\.js/g, // the old command's shim (FAC-102)
  /code\.visualstudio\.com\/docs\/[\w/-]*agent-skills/g, // a VS Code docs URL
  /agentskills\.io/g, /Agent Skills spec(?:ification)?/g, // the open standard, not this product
];

// A line naming an old name is migration code when it, or one of the five lines above it, cites FAC-102. In Markdown, a
// citation covers its own paragraph or list, or the one right after it when it stands alone (an HTML comment).
const CONTEXT_LINES = 5;

function trackedFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

function findings(root, files = trackedFiles(root)) {
  const out = [];
  for (const rel of files) {
    if (EXEMPT_FILES.some(rx => rx.test(rel))) continue;
    const abs = path.join(root, rel);
    let text;
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile()) continue;
      text = fs.readFileSync(abs, 'utf8');
    } catch { continue; }
    if (text.includes('\0')) continue; // binary
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      let scrubbed = line;
      for (const rx of EXEMPT_TEXT) scrubbed = scrubbed.replace(rx, '');
      scrubbed = scrubbed.replace(/brainfab/gi, '');
      const hit = OLD_NAMES.find(rx => rx.test(scrubbed));
      if (!hit) return;
      const context = lines.slice(Math.max(0, i - CONTEXT_LINES), i + 1).join('\n');
      if (/FAC-102/.test(context)) return;
      if (rel.endsWith('.md')) {
        const blank = n => !lines[n].trim();
        let start = i;
        while (start > 0 && !blank(start - 1)) start -= 1;
        if (lines.slice(start, i + 1).some(l => /FAC-102/.test(l))) return;
        let prev = start - 1;
        while (prev >= 0 && blank(prev)) prev -= 1;
        if (prev >= 0 && /^\s*<!--.*FAC-102.*-->\s*$/.test(lines[prev]) && (prev === 0 || blank(prev - 1))) return;
      }
      out.push({ file: rel, line: i + 1, text: line.trim().slice(0, 160) });
    });
  }
  return out;
}

function main(argv) {
  const at = argv.indexOf('--root');
  const root = path.resolve(at >= 0 ? argv[at + 1] : path.join(__dirname, '..'));
  const found = findings(root);
  if (!found.length) {
    console.log('names: brainfab only');
    return 0;
  }
  for (const f of found) console.error(`${f.file}:${f.line}: ${f.text}`);
  console.error(`\n${found.length} line(s) use another name for brainfab. Rename them, or, for migration code, cite FAC-102 on the line or just above it.`);
  return 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { findings, OLD_NAMES, EXEMPT_FILES };
