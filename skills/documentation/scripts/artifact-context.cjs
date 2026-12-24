'use strict';

// Shared W12 read annotation; also the Claude Code PostToolUse command. The CLI remains the authority on freshness.
const { execFile } = require('node:child_process');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const SCRIPT = path.join(__dirname, 'artifact-sync.js');

// Fast path: locate the worktree and inspect its map, with no Git/Node subprocess for unmapped reads.
async function worktreeRoot(cwd) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    try {
      const marker = await fs.lstat(path.join(dir, '.git'));
      return marker.isDirectory() || marker.isFile() ? dir : undefined; // linked worktrees have a .git file
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (dir === path.dirname(dir)) return undefined;
  }
}

async function isMapped(root, file) {
  const map = await fs.open(path.join(root, 'models.json'), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await map.stat();
    if (!st.isFile() || st.size > 1024 * 1024) return false;
    const entries = JSON.parse(await map.readFile('utf8'))?.artifacts;
    return Array.isArray(entries) && entries.some(entry => entry?.path === file
      || (Array.isArray(entry?.outputs) && entry.outputs.includes(file)));
  } finally { await map.close(); }
}

function relativeFile(root, absolute) {
  const file = path.relative(root, absolute).split(path.sep).join('/');
  if (!file || file === '..' || file.startsWith('../') || path.isAbsolute(file)) return undefined;
  return file;
}

function quoted(value) {
  const clipped = value.length > 180 ? `${value.slice(0, 180)}…` : value;
  return JSON.stringify(clipped).replace(/[<>\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function formatNote(result) {
  if (!['stale', 'unknown'].includes(result?.status) || typeof result.artifact !== 'string' || !result.artifact) return undefined;
  const lines = [`W12 artifact freshness: ${result.status} for ${quoted(result.artifact)}.`];
  if (typeof result.inspectedSourceCommit === 'string') lines.push(`Inspected source commit: ${quoted(result.inspectedSourceCommit)}.`);
  for (const [field, label] of [['sources', 'Mapped sources'], ['changedSources', 'Changed sources'], ['changedArtifacts', 'Changed artifacts']]) {
    const values = Array.isArray(result[field]) ? result[field].filter(v => typeof v === 'string') : [];
    if (values.length) lines.push(`${label}: ${values.slice(0, 3).map(quoted).join(', ')}${values.length > 3 ? ` (+${values.length - 3} more)` : ''}.`);
  }
  if (typeof result.reason === 'string' && result.reason) lines.push(`Reason: ${quoted(result.reason)}.`);
  lines.push('Verify the relevant current code before relying on this artifact as evidence of implementation.');
  return lines.join('\n');
}

async function freshnessNote(cwd, file, signal) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || typeof file !== 'string' || !file || file.includes('\0') || signal?.aborted) return undefined;
  let mappedFile;
  const unavailable = () => mappedFile && !signal?.aborted ? formatNote({ status: 'unknown', artifact: mappedFile, reason: 'inspection unavailable or ambiguous' }) : undefined;
  try {
    const root = await worktreeRoot(path.resolve(cwd));
    if (!root) return undefined;
    const absolute = path.resolve(cwd, file);
    const relative = relativeFile(root, absolute) || relativeFile(await fs.realpath(root), absolute);
    if (!relative || !await isMapped(root, relative)) return undefined;
    mappedFile = relative;
    // Warn about the requested mapping, never apply its receipt to a symlink's target.
    if (await fs.realpath(absolute) !== path.join(await fs.realpath(root), relative)) {
      return formatNote({ status: 'unknown', artifact: relative, reason: 'requested mapped path resolves to another file' });
    }
    const { stdout } = await exec(process.execPath, [SCRIPT, 'context', '--path', relative.startsWith('--') ? `./${relative}` : relative, '--cwd', root], {
      cwd: root, signal, timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      // No automatic object fetches in a partial clone (including old Git), nor optional index writes.
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' },
    });
    const report = JSON.parse(stdout);
    return report?.status === 'current' ? undefined : formatNote(report) || unavailable();
  } catch { return unavailable(); } // a failed check on a known mapped read is not a freshness guarantee
}

async function claudeHook() {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const event = JSON.parse(input);
    if (event?.hook_event_name !== 'PostToolUse' || event.tool_name !== 'Read') return;
    const note = await freshnessNote(event.cwd, event.tool_input?.file_path);
    if (note) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: note } })}\n`);
  } catch { /* advisory only */ }
}

if (require.main === module) void claudeHook();
module.exports = { freshnessNote };
