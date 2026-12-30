#!/usr/bin/env node
'use strict';

// The orchestrator's mechanics: the session record, the one-orchestrator
// ownership, and launching, resuming, messaging, and reconciling workers in
// Herdr tabs. The orchestrator agent makes the judgment (which session a
// request belongs to); this script does everything that can be exact. See
// ../SKILL.md.
//
// Invariants:
// - Only `relaunch` deliberately replaces the recorded conversation. After a
//   failed start, roll back only if Herdr confirms the pane is gone and the
//   staged record is unchanged. Leave uncertain placements recorded.
// - Resume opens the conversation by what is certain: Pi's recorded file, or
//   Claude's id. It starts the same id fresh only when the recorded transcript
//   is known to be gone.
// - Each routed prompt is claimed on the open route by the current owner
//   before submission. Its result settles only that claim. An interrupted
//   submission is `unknown`: it is neither resent nor dropped automatically.
// - Resolution records completion; it never closes or schedules a close.
//   A resolved placement is retained until Herdr confirms its pane is gone
//   (or its exact tab, for a legacy record with no pane).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const store = require('./store.js');
const watch = require('./watch.js');

const CLI = __filename;
const WORKER_REPORT = '"$ORCHESTRATOR_NODE" "$ORCHESTRATOR_CLI" report';
const PI_EXTENSION = path.join(__dirname, 'pi-extension.js');
const DEFAULT_HARNESS = 'claude';
const DEFAULTS = {
  claude: { model: 'claude-opus-5-5', effort: 'medium' },
  pi: { model: null, effort: 'medium' },
};
// Harnesses whose sessions can be named at launch, resumed by id, and recorded
// by a hook. Any other Herdr agent kind can be launched, untracked.
const TRACKED = new Set(['claude', 'pi']);
// Herdr's wait errors after which work must not be replayed. They do not
// confirm a worker observation for a status probe.
const ACCEPTED = new Set(['timeout', 'agent_prompt_stalled']);
const PROMPT_WAIT_MS = 300000;
// Herdr's answers before which the prompt was certainly not submitted.
const NOT_SENT = new Set(['agent_blocked', 'agent_not_found', 'pane_not_found', 'agent_not_ready']);
const DEFAULT_HERDR_TIMEOUT_MS = 330000;
const HERDR_TIMEOUT_MS = Number(process.env.ORCHESTRATOR_HERDR_TIMEOUT_MS ?? DEFAULT_HERDR_TIMEOUT_MS);
const STATUS_TRANSPORT_MARGIN_MS = 1000;
const HOOK_BUSY_MS = { claude: 1500, pi: 5000 };
const EXIT = { error: 1, usage: 2, lock: 3, released: 4, replaced: 5 };

// Set only inside a handoff runner (run-handoff): the route's parsed options,
// and its result, kept for the handoff's outcome instead of being printed.
let dispatch = null;

class CliError extends Error {
  constructor(message, code = EXIT.error) { super(message); this.exitCode = code; }
}
const usageError = message => new CliError(message, EXIT.usage);

// ─── Arguments ────────────────────────────────────────────────────────────────

function parseArgs(argv, booleans = []) {
  // A handoff runner hands the route the options parsed when it was queued.
  if (dispatch?.opts) { const preset = dispatch.opts; dispatch.opts = null; return preset; }
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const key = arg.slice(2);
    if (booleans.includes(key)) { out[key] = true; continue; }
    const value = argv[i + 1];
    if (value === undefined || (value.startsWith('--') && value !== '--')) throw usageError(`missing value for ${arg}`);
    out[key] = value === '-' ? fs.readFileSync(0, 'utf8').trim() : value;
    i++;
  }
  return out;
}

function required(opts, key) {
  const value = opts[key];
  if (typeof value !== 'string' || !value.trim()) throw usageError(`--${key} is required`);
  return value.trim();
}

function sessionArg(opts, { fromEnv = false } = {}) {
  const raw = opts._[0] || opts.session || (fromEnv ? process.env.ORCHESTRATOR_SESSION : undefined);
  const match = /^S?(\d+)$/i.exec(String(raw || ''));
  if (!match) throw usageError('a session id is required, such as S12');
  return Number(match[1]);
}

// ─── Paths ────────────────────────────────────────────────────────────────────

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

const realPath = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// The git working tree that holds `dir`: its top level (a real path), and
// whether it is a main working tree rather than a linked worktree. A
// submodule is climbed out of, to the working tree that holds it. Null when
// `dir` is in none, or is gone.
function workingTree(dir) {
  try {
    const classify = top => {
      const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir'], top);
      const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], top);
      return { top: realPath(top), main: realPath(gitDir) === realPath(common) };
    };
    // A submodule checkout is never a linked worktree, so climbing stops at one
    // (a worktree an outer repository happens to track is still a worktree).
    let tree = classify(git(['rev-parse', '--show-toplevel'], dir));
    for (;;) {
      if (!tree.main) return tree;
      const up = git(['rev-parse', '--show-superproject-working-tree'], tree.top);
      if (!up) return tree;
      tree = classify(up);
    }
  } catch {
    return null;
  }
}

// The project's main working tree: shared by its linked worktrees, and right
// for submodules and separate git directories, where the git directory is not
// inside the working tree.
function projectRoot(cwd = process.cwd()) {
  let top;
  try { top = git(['rev-parse', '--show-toplevel'], cwd); } catch { return cwd; }
  try {
    const gitDir = git(['rev-parse', '--path-format=absolute', '--git-dir'], cwd);
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
    if (gitDir === common) return top; // the main working tree itself
    // A linked worktree: its main working tree is listed first.
    const first = git(['worktree', 'list', '--porcelain'], cwd).split(/\n\n/)[0].split('\n');
    const line = first.find(l => l.startsWith('worktree '));
    if (line && !first.includes('bare')) return line.slice('worktree '.length);
  } catch { /* an old git */ }
  return top;
}

// migration (FAC-102): before 7.0.0 the record lived in .agent-brain/. A pull leaves it there, because live sessions
// may hold it open, until `migrate-db` moves it; until then it is read where it is. Removed in a major release after 7.x (FAC-128).
const LEGACY_RECORD_DIR = '.agent-brain';

function defaultDbPaths(root = projectRoot()) {
  return { current: path.join(root, '.brainfab', 'orchestrator.db'), legacy: path.join(root, LEGACY_RECORD_DIR, 'orchestrator.db') };
}

function dbPath(opts = {}) {
  const explicit = opts.db || process.env.ORCHESTRATOR_DB;
  if (explicit) return path.resolve(explicit);
  const { current, legacy } = defaultDbPaths();
  return fs.existsSync(current) || !fs.existsSync(legacy) ? current : legacy;
}

// Files that belong to a record are named after it, so one exclude covers them.
const companion = (db, suffix) => `${db}${suffix}`;

const escapeGlob = s => s.replace(/[*?[\]\\]/g, '\\$&');

// Keep the record, its SQLite sidecars, and its companions out of git without
// editing the project's .gitignore.
function excludeFromGit(root, db) {
  const rel = path.relative(root, db);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  let exclude;
  try { exclude = git(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], root); } catch { return; }
  const pattern = `/${rel.split(path.sep).map(escapeGlob).join('/')}*`;
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
  if (current.split(/\r?\n/).includes(pattern)) return;
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  fs.appendFileSync(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

// ─── Herdr ────────────────────────────────────────────────────────────────────

function herdr(args, { replyId } = {}) {
  const bin = process.env.ORCHESTRATOR_HERDR || 'herdr';
  let out;
  try {
    // Keep the legacy fallback for commands other than status --ask, which validates before I/O.
    out = execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: HERDR_TIMEOUT_MS || DEFAULT_HERDR_TIMEOUT_MS });
  } catch (err) {
    const detail = String(err.stdout || '').trim() || String(err.stderr || '').trim() || err.message;
    let parsed;
    try { parsed = JSON.parse(detail); } catch { /* not JSON */ }
    const localTimeout = err.code === 'ETIMEDOUT';
    const matchingError = replyId && err.status === 1 && parsed?.id === replyId && !Object.hasOwn(parsed, 'result') &&
      typeof parsed.error?.code === 'string' && typeof parsed.error.message === 'string';
    const error = !replyId || matchingError ? parsed?.error : null;
    const message = replyId && localTimeout ? 'local Herdr transport deadline expired' : (error ? error.message : detail);
    const failure = new CliError(`herdr ${args.slice(0, 2).join(' ')} failed: ${message}`);
    // A local timeout is not Herdr's: nothing says whether the request landed.
    failure.herdrCode = localTimeout ? 'local_timeout' : (error?.code || 'failed');
    failure.herdrMessage = error?.message;
    throw failure;
  }
  let json;
  try { json = JSON.parse(out); } catch { return replyId ? null : { text: out }; }
  if (replyId) return json?.id === replyId && !Object.hasOwn(json, 'error') ? json.result : null;
  if (json && json.error) {
    const failure = new CliError(`herdr ${args.slice(0, 2).join(' ')}: ${json.error.message}`);
    failure.herdrCode = json.error.code;
    throw failure;
  }
  return json && json.result !== undefined ? json.result : json;
}

function requireHerdr() {
  if (process.env.HERDR_ENV !== '1' || !process.env.HERDR_PANE_ID || !process.env.HERDR_WORKSPACE_ID) {
    throw new CliError('not inside Herdr (HERDR_ENV=1 with a pane and workspace); the orchestrator launches workers as Herdr tabs');
  }
}

const missingPane = (err, pane) => err.herdrCode === 'pane_not_found' && err.herdrMessage === `pane ${pane} not found`;

function paneInfo(paneId) {
  if (!paneId) return null;
  try {
    const reply = herdr(['pane', 'get', paneId], { replyId: 'cli:pane:get' });
    if (reply?.type !== 'pane_info' || reply.pane?.pane_id !== paneId) throw new CliError(`herdr did not verify pane ${paneId}`);
    return reply.pane;
  } catch (err) {
    // Herdr v0.9.5 identifies the missing target in the matched error message.
    if (missingPane(err, paneId)) return null;
    throw err;
  }
}

// A process with that pid exists (EPERM: it exists, owned by someone else).
function runnerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function liveAgents() {
  try {
    const result = herdr(['agent', 'list']);
    return Array.isArray(result?.agents) ? result.agents : null;
  } catch {
    return null;
  }
}

function piTranscriptNamesSession(session, id) {
  if (!id || session?.kind !== 'path' || typeof session.value !== 'string') return false;
  const base = path.basename(session.value).toLowerCase();
  const name = `${id.toLowerCase()}.jsonl`;
  return base === name || base.endsWith(`_${name}`);
}

// Missing identity need not contradict a recorded pane or its wait reply,
// but only a positive conversation match can identify the worker elsewhere.
function workerIdentity(row, agent) {
  if (typeof agent?.agent === 'string' && agent.agent && agent.agent !== row.harness) return { mismatch: 'harness' };
  const session = agent?.agent_session;
  const reported = session?.value;
  const id = row.native_session_id;
  const piPath = row.harness === 'pi' ? row.transcript_path : null;
  if (reported == null || reported === '' || (!id && !piPath)) return {};
  if (reported === id || (row.harness === 'pi' &&
      ((session.kind === 'path' && reported === piPath) || piTranscriptNamesSession(session, id)))) return { matches: true };
  return { mismatch: 'conversation' };
}

function isLive(row, pane) {
  return !!pane?.agent && !workerIdentity(row, pane).mismatch;
}

// ─── Ownership: one orchestrator per project ─────────────────────────────────

function holderAlive(held) {
  const pane = paneInfo(held.pane_id);
  if (!pane || !pane.agent) return false;
  const native = pane.agent_session && pane.agent_session.value;
  return !held.agent_session || !native || String(native).toLowerCase().includes(String(held.agent_session).toLowerCase());
}

function claimOwnership(db) {
  requireHerdr();
  const pane = paneInfo(process.env.HERDR_PANE_ID);
  const me = {
    pane_id: process.env.HERDR_PANE_ID,
    tab_id: process.env.HERDR_TAB_ID || (pane && pane.tab_id) || null,
    workspace_id: process.env.HERDR_WORKSPACE_ID,
    agent_session: pane && pane.agent_session ? pane.agent_session.value : null,
  };
  let result = store.claimOwner(db, me, holderAlive);
  for (let i = 0; i < 5 && result.changed; i++) result = store.claimOwner(db, me, holderAlive);
  if (!result.claimed) {
    throw new CliError(`another orchestrator holds this project: pane ${result.held.pane_id} (tab ${result.held.tab_id}), since ` +
      `${result.held.at}. Use that one, or close it first. This session stays read-only.`, EXIT.lock);
  }
  return { owner: result.owner, tookOver: result.tookOver };
}

// Git decides: the path's working tree is recorded by its top level, and a
// main working tree, or the project checkout the orchestrator started in, is
// never a worker's worktree (DS1, DS2).
function workerWorktree(db, given, hint = 'report your own worktree, and create one beside the checkout only if you have none') {
  const dir = String(given).trim();
  const tree = dir ? workingTree(path.resolve(dir)) : null;
  if (!tree) throw usageError(`--worktree needs the path of your git worktree${dir ? `; ${path.resolve(dir)} is in none` : ''}`);
  const root = store.getProjectRoot(db);
  const shown = tree.top === realPath(path.resolve(dir)) ? tree.top : `${path.resolve(dir)} (in ${tree.top})`;
  if (tree.main || (root && tree.top === realPath(root))) {
    throw usageError(`${shown} is the project checkout, not a worktree: ${hint}`);
  }
  return tree.top;
}

// An assignment's checkout belongs to the project's repository and to no other
// open session: two workers must not edit one tree at once.
function assignedWorktree(db, given, parent) {
  const top = workerWorktree(db, given, 'assign a linked worktree, or omit --worktree and let the worker create its own');
  const root = store.getProjectRoot(db);
  const commonDir = dir => { try { return realPath(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir)); } catch { return null; } };
  const project = root ? commonDir(root) : null;
  if (project && commonDir(top) !== project) throw usageError(`${top} is a worktree of another repository, not of ${root}`);
  const holder = store.listSessions(db).find(r => r.status === 'open' && r.worktree === top && r.id !== parent?.id);
  if (holder) throw usageError(`${top} is already assigned to open session S${holder.id}`);
  return top;
}

function requireReportingLaunch(row) {
  const token = process.env.ORCHESTRATOR_LAUNCH;
  if (!token || Number(process.env.ORCHESTRATOR_SESSION) !== row.id || token !== row.launch_token ||
      !row.pane_id || row.pane_id !== row.launch_pane_id || process.env.HERDR_PANE_ID !== row.launch_pane_id) {
    throw new CliError(`only S${row.id}'s current worker launch can report a status change; the orchestrator can use resolve or reopen`, EXIT.lock);
  }
}

function requireOwner(db) {
  requireHerdr();
  const owner = store.getOwner(db);
  // A handoff runs only under the claim it was queued with.
  if (dispatch && owner && owner.claim_id !== dispatch.claim) throw new CliError('the orchestrator changed after this handoff was queued; nothing was routed', EXIT.lock);
  if (!owner || owner.pane_id !== process.env.HERDR_PANE_ID) {
    throw new CliError(owner
      ? `this pane is not the orchestrator; pane ${owner.pane_id} is. Only the orchestrator launches, resumes, messages, or reconciles workers.`
      : 'no orchestrator is running in this project; start one with /orchestrator', EXIT.lock);
  }
  return owner;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const slug = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'task';
const oneLine = (text, max = 160) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

// The native name still follows DS2. The worker's Herdr tab is a separate,
// creation-only display surface, not a harness or child-agent name.
function runtimeName(row) {
  const persona = row.persona ? ` (${row.persona})` : '';
  if (row.worktree) return `${path.basename(row.worktree)}${persona}`;
  return `${row.ticket ? `${row.ticket} ` : ''}S${row.id} ${slug(row.title)}${persona}`;
}

const TAB_ROLES = new Map([
  ['backend-engineer', 'Build'], ['mobile-engineer', 'Build'], ['web-engineer', 'Build'],
  ['code-reviewer', 'Review'], ['product-manager', 'Plan'], ['scout', 'Scout'], ['researcher', 'Research'],
  ['test-engineer', 'Test'], ['security-auditor', 'Audit'], ['web-performance-auditor', 'Audit'],
]);

function tabLabel(row, assignedTicket) {
  const ticket = String(assignedTicket || '').trim();
  const ticketId = /^[a-z][a-z0-9]{1,15}-[1-9][0-9]{0,11}$/i.test(ticket) ? ticket.toUpperCase() : null;
  // Keep the title readable, but single-line, bounded, and not able to add
  // another display field or reorder the surrounding label with bidi controls.
  const title = String(row.title || '').replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069·]+/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  const chars = [...title];
  const assignment = chars.length > 36 ? `${chars.slice(0, 35).join('').trimEnd()}…` : title;
  return [ticketId, assignment, TAB_ROLES.get(row.persona)].filter(Boolean).join(' · ') || `S${row.id}`;
}

// ─── Matching ─────────────────────────────────────────────────────────────────

const STOPWORDS = new Set(('the and for with that this from into onto when then than have has had was were are not but you your our its ' +
  'can will should would could just also some any all fix add make please need want get use new old same similar again').split(' '));

function tokens(text) {
  return new Set((String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) || []).filter(t => !STOPWORDS.has(t)));
}

function score(query, doc) {
  const q = tokens(query);
  if (!q.size) return 0;
  const d = tokens(doc);
  let hits = 0;
  for (const t of q) if (d.has(t)) hits++;
  return hits;
}

const STATUS_ORDER = { open: 0, superseded: 1, resolved: 2 };

// A durable resolved row with a recorded placement is the entire cleanup state.
// Herdr 0.9.5 cannot check conversation and settlement atomically with close.
const manualClose = 'verify the conversation in Herdr and, if wanted, close only its pane manually; then run reconcile';
const tabOnly = row => !row.pane_id && !!row.tab_id;
const tabOnlyNote = row => `legacy tab ${row.tab_id} has no recorded pane; run reconcile to clear its placement once Herdr confirms that tab is gone`;
const cleanupDeferred = row => row.status === 'resolved' && !!(row.pane_id || row.tab_id);
const cleanupNote = (row, gone = false) => tabOnly(row) ? tabOnlyNote(row) : gone
  ? `Herdr confirms pane ${row.pane_id} is gone; run reconcile to clear its record`
  : `recorded pane ${row.pane_id} left as is; ` +
    'after reading the answer, verify the conversation and close only its pane in Herdr if wanted; if already gone, run reconcile';
const cleanupStatus = row => cleanupDeferred(row) ? { cleanup: 'deferred' } : {};
const cleanupResult = row => cleanupDeferred(row) ? { ...cleanupStatus(row), note: cleanupNote(row) } : {};

function placementNote({ row, live, paneState }) {
  if (cleanupDeferred(row)) return cleanupNote(row, paneState === 'gone');
  if (tabOnly(row)) return tabOnlyNote(row);
  if (paneState === 'gone') return `Herdr confirms pane ${row.pane_id} is gone; run reconcile to clear its placement`;
  if (paneState === 'present' && live === 'unknown') return `recorded pane ${row.pane_id}: ${manualClose}`;
  if (paneState === 'unverified') return `recorded pane ${row.pane_id} is unverified; check status S${row.id} without --ask in Herdr`;
  return null;
}

function placementResult(c) {
  const note = placementNote(c);
  return { ...cleanupStatus(c.row), live: c.live, ...(c.paneState ? { pane_state: c.paneState } : {}), ...(note ? { note } : {}) };
}

function candidates(db, opts) {
  const byPane = new Map((liveAgents() || []).map(a => [a.pane_id, a]));
  const rows = store.listSessions(db).filter(r => opts.all || r.status === 'open');
  const scored = rows.map(row => {
    const prompts = store.recentPrompts(db, row.id, 10);
    const doc = [row.title, row.intent, row.summary, row.ticket, row.persona, ...prompts.map(p => p.text)].join(' ');
    const pane = row.pane_id ? byPane.get(row.pane_id) : null;
    const live = isLive(row, pane) ? (pane.agent_status || 'live') : (row.pane_id || tabOnly(row) ? 'unknown' : 'closed');
    // An agent list can show a worker, but omission cannot prove its pane is gone.
    const paneState = row.pane_id ? (pane ? 'present' : 'unverified') : null;
    return { row, prompts, live, paneState, score: opts.query ? score(opts.query, doc) : null, promptCount: store.promptCount(db, row.id) };
  });
  scored.sort((a, b) => (b.score || 0) - (a.score || 0)
    || STATUS_ORDER[a.row.status] - STATUS_ORDER[b.row.status]
    || String(b.row.last_active_at).localeCompare(String(a.row.last_active_at)));
  return scored.slice(0, Number(opts.limit || 10));
}

function describe(c, file) {
  const r = c.row;
  const runtime = [r.harness, r.model, r.effort].filter(Boolean).join(' ');
  const placement = c.paneState === 'gone' ? 'recorded pane gone'
    : c.live === 'closed' ? 'tab closed'
      : c.live !== 'unknown' ? `tab live (${c.live})`
        : c.paneState === 'present' ? 'pane present, no verified worker' : 'live state unverified';
  const head = [`S${r.id}`, r.status, placement, runtime, r.ticket, r.persona]
    .filter(Boolean).join(' · ');
  const last = c.prompts[c.prompts.length - 1];
  const lines = [
    head,
    `  title: ${oneLine(r.title)}`,
    `  worker: ${r.fixed_name ?? 'unnamed'} (W${r.worker_id})${r.parent_id ? ` · follows S${r.parent_id}` : ''}${r.delegated_by ? ` · delegated by S${r.delegated_by}` : ''}`,
    `  started ${ago(r.started_at)} · active ${ago(r.last_active_at)} · ${c.promptCount} prompts · compacted ${r.compactions}×` +
      `${r.last_compacted_at ? ` (last ${ago(r.last_compacted_at)})` : ''}${c.score === null ? '' : ` · match ${c.score}`}`,
    `  intent: ${oneLine(r.intent)}`,
  ];
  if (r.worktree) lines.push(`  worktree: ${r.worktree}`);
  if (r.summary) lines.push(`  summary: ${oneLine(r.summary, 400)}`);
  if (last) lines.push(`  last prompt (${last.source}, ${ago(last.at)}): ${oneLine(last.text)}`);
  if (r.status === 'resolved') lines.push(`  resolved ${ago(r.resolved_at)}: do not resume; start new with --from S${r.id} if related`);
  const note = placementNote(c);
  if (note) lines.push(`  ${cleanupDeferred(r) ? 'cleanup: deferred — ' : ''}${note}`);
  if (r.status === 'superseded') lines.push('  superseded by a newer session');
  const probe = store.probeOf(r);
  if (probe) lines.push(`  ${probeNote(file, r, probe)}`);
  const held = store.pendingOf(r);
  const unknown = held.filter(e => e.state === 'unknown').length;
  if (unknown) lines.push(`  ${unknown} prompt(s) of unknown delivery${probe ? '' : `: check the worker, then settle S${r.id} --resend or --drop`}`);
  if (held.length > unknown) lines.push(`  ${held.length - unknown} prompt(s) held${r.status === 'open' && !probe ? `: run deliver S${r.id} once its tab is ready` : ''}`);
  return lines.join('\n');
}

// ─── Launching ────────────────────────────────────────────────────────────────

const shellQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function claudeSettings() {
  const command = `${shellQuote(process.execPath)} ${shellQuote(CLI)} hook claude`;
  const entry = [{ hooks: [{ type: 'command', command, timeout: 10 }] }];
  return {
    hooks: {
      SessionStart: entry, UserPromptSubmit: entry, PreCompact: entry, Stop: entry, SessionEnd: entry,
    },
  };
}

// Herdr types the launch command into the tab's shell, whose line limit is
// 1024 bytes, so the hook settings go in a file beside the record.
function claudeSettingsFile(dbFile) {
  const file = companion(dbFile, '.claude-settings.json');
  const content = `${JSON.stringify(claudeSettings(), null, 2)}\n`;
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) fs.writeFileSync(file, content);
  return file;
}

// `resume` reopens the recorded conversation; otherwise it starts under the
// session's id.
function harnessArgs(row, resume, { settingsFile } = {}) {
  const name = runtimeName(row);
  if (row.harness === 'claude') {
    if (!settingsFile) throw new Error('a Claude worker needs its hook settings file');
    return [
      resume ? '--resume' : '--session-id', row.native_session_id,
      '--settings', settingsFile,
      '--name', name,
      ...(row.model ? ['--model', row.model] : []),
      ...(row.effort ? ['--effort', row.effort] : []),
    ];
  }
  if (row.harness === 'pi') {
    // Resume names the exact recorded file: --session-id looks only in the
    // current session directory and creates a conversation when it is not there.
    return [
      ...(resume ? ['--session', row.transcript_path] : ['--session-id', row.native_session_id]),
      '-e', PI_EXTENSION,
      '--name', name,
      ...(row.model ? ['--model', row.model] : []),
      ...(row.effort ? ['--thinking', row.effort] : []),
    ];
  }
  return [];
}

const BRIEF_HEADER = '\n\nThe orchestrator started you as the worker for session S';
const briefHeader = id => `${BRIEF_HEADER}${id}: "`;
const reportGuidance = (command, completion) =>
  `Keep its record current: run \`${command} --summary "<what this session is for, what is done, what remains>"\` ` +
  'when that changes and before you stop for the user. Add `--ticket <id>` once you verify it is this assignment’s ticket, ' +
  '`--worktree <path>` once you have created your worktree (or when it changes), and `--resolved` when ' +
  `${completion} A ticket or title report can affect the next tab created, not this one. Never close this tab yourself.`;
const COMPLETE = 'its ticket is Done, its PR is merged, or a ticketless assignment is fully answered with no follow-up pending. ' +
  'Idle, blocked, or waiting for review is not finished.';
const CURRENT_GUIDANCE = reportGuidance(WORKER_REPORT, COMPLETE);
// Kept apart from CURRENT_GUIDANCE so held briefs still match it exactly.
const WAIT_GUIDANCE = 'Before you go idle waiting on a background review, another PR, or the merge of the PR you bound with `--finish-on-merge`, add `--waiting "<on what>"` to a report; ' +
  'when you need the owner, add `--needs-owner "<the question>"`.';
const V3_GUIDANCE = reportGuidance('node "$ORCHESTRATOR_CLI" report', 'its ticket is Done or its PR is merged.');

function brief(row, request, { context } = {}) {
  const lines = [
    `[orchestrator S${row.id}] ${request}${briefHeader(row.id)}${row.title}".`,
    CURRENT_GUIDANCE,
    WAIT_GUIDANCE,
    `You are worker ${row.fixed_name} (W${row.worker_id})${row.delegated_by ? `, delegated by S${row.delegated_by}` : ''}.`,
  ];
  // Only a hint: the record cannot know whether that worktree still exists or
  // whether another session uses it now.
  if (row.worktree) {
    lines.push('', `This session last reported its worktree at ${row.worktree}. Check that it still exists and is this ` +
      "session's before working there; if it is gone, create it again for the same branch.");
  }
  if (context) lines.push('', context);
  // Keep the exact user request with the brief: neither its first line nor
  // anything in the appended context proves that another request is held.
  const assignment = { text: lines.join('\n'), request, state: 'pending' };
  // A multi-line prompt arrives as pasted text, and a slash command inside a
  // paste is not run. So the persona is adopted with its own one-line
  // /brainfab prompt, and the brief follows once that turn settles.
  if (!row.persona || !['claude', 'pi'].includes(row.harness)) return [assignment];
  return [{ text: `/brainfab ${row.persona} [orchestrator S${row.id}] Adopt this persona and declare; the brief follows in the next message.`, state: 'pending' }, assignment];
}

// A v3 first brief has no separate request field. Pair the guidance with its
// own session header. For new --from, the guidance was directly followed by
// the recorded parent's context, not by anything inside that quotation.
function upgradeFirstBrief(entry, { id, parent_id }) {
  const prefix = `[orchestrator S${id}] `;
  const { text } = entry;
  if (entry.request !== undefined || !text.startsWith(prefix)) return entry;
  const marker = `".\n${V3_GUIDANCE}`;
  const context = parent_id ? `\n\nRelated earlier session S${parent_id} ("` : null;
  for (let end = text.lastIndexOf(marker); end >= prefix.length; end = text.lastIndexOf(marker, end - 1)) {
    const header = text.lastIndexOf(BRIEF_HEADER, end);
    if (header < prefix.length || !text.startsWith(briefHeader(id), header)) continue;
    const rest = text.slice(end + marker.length);
    if (context ? !rest.startsWith(context) : rest && !rest.startsWith('\n\n')) continue;
    const guidance = end + marker.length - V3_GUIDANCE.length;
    return { ...entry, request: text.slice(prefix.length, header), text: text.slice(0, guidance) + CURRENT_GUIDANCE + `\n${WAIT_GUIDANCE}` + rest };
  }
  return entry;
}

// Embed this attempt's ID in the work turn. Never infer that an arbitrary
// in-flight prompt is the one the worker finished answering. Keep persona
// setup a one-line slash command, and do not brief an unbound adopted worker
// about a launch environment it may not have. Held user text is unchanged.
function claimedPromptText(claim) {
  const { text, request, queue } = claim;
  // FAC-102: a launch queued before the rename is sent under the command's current name; the old one is gone.
  if (store.isLaunchCommand(text)) return text.replace(/^\/brain /, '/brainfab ');
  if (queue.pane_id !== queue.launch_pane_id) return text;
  const command = `${WORKER_REPORT} --prompt-claim ${claim.id}`;
  if (request !== undefined) {
    const prefix = `[orchestrator S${queue.id}] ${request}${briefHeader(queue.id)}`;
    const guidance = text.startsWith(prefix) ? text.indexOf(`\n${CURRENT_GUIDANCE}`, prefix.length) + 1 : 0;
    if (guidance) return text.slice(0, guidance) + reportGuidance(command, COMPLETE) + text.slice(guidance + CURRENT_GUIDANCE.length);
  }
  return `${text}\n\nIf this completes the assignment, run \`${command} --summary "<what was done>"\` with \`--resolved\`.`;
}

// `related`: the row is an earlier session, not the one being briefed, so its
// worktree is shown as its own rather than stated again.
function priorContext(db, row, heading, { related = false } = {}) {
  const prompts = store.recentPrompts(db, row.id, 5);
  const held = store.pendingOf(row).filter(e => e.state === 'pending').map(e => e.text).filter(t => !store.isLaunchCommand(t));
  return [
    `${heading} S${row.id} ("${row.title}")${row.ticket ? `, ticket ${row.ticket}` : ''}:`,
    `- intent: ${oneLine(row.intent, 400)}`,
    ...(related ? [`- its status: ${row.status}${row.completion_pr ? `; its final PR: ${row.completion_pr}` : ''}`] : []),
    row.summary ? `- where it stood: ${oneLine(row.summary, 800)}` : '- no summary was recorded',
    ...(related && row.worktree ? [`- worktree: ${row.worktree} (the earlier session's; create your own unless the user said to continue it)`] : []),
    ...prompts.map(p => `- asked ${ago(p.at)}: ${oneLine(p.text, 300)}`),
    ...(held.length ? ['Messages that were held for this session and never reached a worker:', ...held.map(t => `---\n${t}\n---`)] : []),
    'Read the ticket, its PR, and the code for the current state before acting; this summary may be stale.',
  ].join('\n');
}

const NO_PLACEMENT = { pane_id: null, tab_id: null, agent_name: null };
const adoptedPlacement = agent => ({ ...NO_PLACEMENT, pane_id: agent.pane_id, tab_id: agent.tab_id || null });
const matchingAgent = (agents, row, excludedPane) => agents.find(a =>
  a.pane_id && a.pane_id !== excludedPane && workerIdentity(row, a).matches);

const placementChanged = row => `S${row.id} changed while checking its worker placement; check status S${row.id} and retry if appropriate`;
const ownerChanged = 'the orchestrator owner claim changed; only the current owner can route work';
const routingConflict = (db, row, owner) => store.sameOwner(store.getOwner(db), owner) ? placementChanged(row) : ownerChanged;

// A detach and adoption based on the same observation are one routing change.
// The original launch's binding survives a detach; adoption cannot set it.
function applyPlacement(db, row, fields, events, site, options) {
  const updated = store.withRoutingSnapshot(db, row, site, current => {
    if (!fields) return current;
    store.updateSession(db, row.id, fields);
    return store.getSession(db, row.id);
  }, options);
  if (updated) for (const [kind, detail] of events) logEvent(db, row.id, kind, detail);
  return updated;
}

// The prompt RPC ID identifies the operation, not its target. Match Herdr
// 0.9.5's target-specific refusal before discarding a durable probe.
function probeRefused(err, pane) {
  const message = err.herdrMessage;
  switch (err.herdrCode) {
    case 'pane_not_found': return missingPane(err, pane);
    case 'agent_not_found': return message === `agent target ${pane} not found`;
    case 'agent_blocked': return message === `agent ${pane} is blocked and requires interactive input`;
    case 'agent_not_ready': return message === `agent ${pane} is not an active named agent` ||
      message === `agent ${pane} is no longer the pane foreground process`;
    default: return false;
  }
}

// The claim has committed before this call. Even if completion or release now
// wins, only this submission is authorized; never hold a lock around Herdr.
function submitClaim(db, claim, { wait, statusProbe = false } = {}) {
  const pane = claim.queue.pane_id;
  let error;
  let state;
  let observed;
  let verificationHold;
  try {
    const text = statusProbe ? claim.text : claimedPromptText(claim);
    const reply = herdr(['agent', 'prompt', pane, text, ...(wait ? ['--wait', '--timeout', String(wait)] : [])],
      statusProbe ? { replyId: 'cli:agent:prompt' } : undefined);
    if (wait) {
      const reported = reply?.type === 'agent_prompted' ? reply.agent : null;
      const target = reported?.pane_id;
      const agent = target === pane ? reported : null;
      const { mismatch } = workerIdentity(claim.queue, agent);
      const contradiction = mismatch ? `reply names a different ${mismatch}` : null;
      if (statusProbe) {
        // Herdr 0.9.5's default wait settles at idle, done, or blocked.
        const status = agent?.agent_status;
        if (['idle', 'done', 'blocked'].includes(status) && !mismatch) {
          observed = status;
        } else {
          state = 'unknown';
          error = `no valid Herdr wait reply for pane ${pane}${contradiction ? `: ${contradiction}` : ''}`;
        }
      } else {
        // A successful work submission settles its own claim, but an
        // explicit contradiction stops the batch before its next claim.
        if (typeof target === 'string' && target && target !== pane) {
          verificationHold = `Herdr wait reply names a different pane ${target} (expected ${pane})`;
        } else if (contradiction) {
          verificationHold = `Herdr wait ${contradiction} in pane ${pane}`;
        }
      }
    }
  } catch (err) {
    error = err.message;
    // A matched timeout/stall avoids replaying accepted work, but still leaves
    // the status check unconfirmed and blocks another ask until owner recovery.
    if (statusProbe || !ACCEPTED.has(err.herdrCode)) {
      const refused = statusProbe ? probeRefused(err, pane) : NOT_SENT.has(err.herdrCode);
      state = refused ? 'pending' : 'unknown';
    }
  }
  let settlement;
  try {
    settlement = store.finishPrompt(db, claim, statusProbe && state === 'pending' ? undefined : state);
  } catch (err) {
    throw Object.assign(new CliError(`could not record the result of the prompt submission (${err.message}); check status S${claim.queue.id} before routing again`),
      { outcome: 'unknown' });
  }
  return { ...settlement, state, error, observed, verificationHold };
}

// Keep the original route and advance only the expected queue, one claim at
// a time. Never pick up work enqueued by another command during an RPC.
function deliverPending(db, seen, owner, { text, startup } = {}) {
  for (;;) {
    const claim = store.claimPrompt(db, seen, owner, { text, startup });
    if (!claim) {
      const current = store.getSession(db, seen.id);
      const error = !store.sameOwner(store.getOwner(db), owner) ? ownerChanged
        : current && current.status !== 'open' ? `S${seen.id} is ${current.status}`
          : current && !store.queueMatches(current, seen) ? 'the held queue changed before the prompt claim'
            : placementChanged(seen);
      return { blocked: true, error };
    }
    const sent = submitClaim(db, claim, { wait: claim.more ? PROMPT_WAIT_MS : null });
    if (!sent.settled || (claim.more && !sent.next)) return { blocked: true, submitted: true, error: 'the held queue changed during submission' };
    if (sent.verificationHold) return { verificationHold: sent.verificationHold };
    if (sent.state || (sent.error && claim.more)) return { unknown: sent.state === 'unknown', error: sent.error };
    if (!claim.more) return { ok: true };
    seen = { ...seen, ...sent.next };
  }
}

// What an unconfirmed launch failure left behind, for the orchestrator to check.
function uncertainNote(err, what = 'the agent') {
  if (err.beforeStaging || err.routeChanged || err.tabClosed) return err.recovery;
  if (err.tabRecorded) return `Its pane stays recorded, because ${what} may have started; check it before anything else. ${err.recovery}`;
  return `Nothing changed in the launch record, but ${emptyTabCause(err)}. ${unrecordedPaneNote(err)}`;
}

const emptyTabCause = err => (err.emptyTab ? 'its new pane was left open after recording it failed' : 'Herdr did not confirm creating the tab');
const verifyUnrecordedPane = err => `Verify ${err.emptyTab ? `pane ${err.emptyTab}` : 'any pane left by the attempt'} in Herdr and close only that pane manually if wanted`;
const unrecordedPaneNote = err => `No agent was started by this command. ${verifyUnrecordedPane(err)}`;
const tabCreateNote = (id, err) => `No agent was started by this command. The current owner should check status S${id} without --ask ` +
  `and inspect the recorded conversation, even if its pane is gone, before resubmitting anything. ` +
  `Another launch may already have delivered work. ${verifyUnrecordedPane(err)}.`;
const holdsExactRequest = (held, id, request) => held.some(e =>
  e.request !== undefined ? e.request === request : e.text === `[orchestrator S${id}] ${request}`);

function probeState(file, entry) {
  if (entry.state !== 'sending') return 'ended';
  if (Object.hasOwn(entry.probe, 'caller')) return store.probeCallerState(file, entry.probe.caller);
  // Legacy probes have only a PID. Do not infer abandonment on upgrade.
  const pid = entry.probe.pid;
  if (!Number.isInteger(pid) || pid <= 0) return 'unverified';
  try { process.kill(pid, 0); return 'active'; } catch (err) { return err.code === 'ESRCH' ? 'ended' : 'unverified'; }
}

function probeNote(file, row, entry, state = probeState(file, entry)) {
  if (state === 'active') return `status probe in progress (caller PID ${entry.probe.pid}); use status S${row.id} without --ask and wait for the existing call, do not settle or repeat it`;
  if (state === 'unverified') return `cannot verify the status probe caller has ended; use status S${row.id} without --ask, do not settle or repeat it`;
  return `status probe interrupted or unconfirmed; do not repeat --ask. Once the previous Herdr prompt call for pane ${entry.probe.pane} has ended ` +
    `and you have checked the worker, run settle S${row.id} --drop-probe (only discards the status check)`;
}

function requireNoProbe(file, row) {
  const probe = store.probeOf(row);
  if (probe) throw new CliError(`S${row.id}: ${probeNote(file, row, probe)}`);
}

function requireSettled(file, row) {
  requireNoProbe(file, row);
  const unknown = store.pendingOf(row).filter(e => e.state === 'unknown');
  if (unknown.length) {
    throw new CliError(`S${row.id} holds ${unknown.length} prompt(s) whose delivery is unknown (an interrupted send): ` +
      `"${oneLine(unknown[0].text, 120)}". Check the worker's conversation (status S${row.id}, or its tab), ` +
      `then run settle S${row.id} --resend if it never arrived or --drop if it did`);
  }
}

const RESTORE = ['native_session_id', 'transcript_path', 'launches', 'identity_seq', 'launch_token', 'launch_pane_id', 'pending', 'parent_generation'];

function parentDisposition(db, before) {
  const parent = before.launches === 0 && before.parent_id ? store.getSession(db, before.parent_id) : null;
  return parent ? ` Parent S${parent.id} ${parent.status === 'superseded' ? 'stays superseded' : `is ${parent.status}`}.` : '';
}

// `before` is the checked snapshot for authorization and rollback. `row` can
// propose a replacement conversation or a fresh start with the same id.
function launch(db, dbFile, row, { before = row, owner, resume, prompts, request, commitEvent }) {
  requireOpen(before, 'launching');
  const restore = Object.fromEntries(RESTORE.map(k => [k, before[k]]));
  const generation = before.launches + 1;
  const token = crypto.randomUUID();
  const label = tabLabel(before, store.assignedTabTicket(db, before));
  let pane, tabId;
  try {
    const tab = herdr(['tab', 'create', '--workspace', process.env.HERDR_WORKSPACE_ID, '--cwd', row.cwd,
      '--label', label, '--no-focus',
      '--env', `ORCHESTRATOR_DB=${dbFile}`, '--env', `ORCHESTRATOR_SESSION=${row.id}`, '--env', `ORCHESTRATOR_LAUNCH=${token}`,
      '--env', `ORCHESTRATOR_CLI=${CLI}`, '--env', `ORCHESTRATOR_NODE=${process.execPath}`]);
    pane = tab?.root_pane?.pane_id;
    tabId = tab?.tab?.tab_id || tab?.root_pane?.tab_id;
    if (!pane || !tabId) throw new CliError(`herdr tab create returned no pane or tab id: ${JSON.stringify(tab)}`);
  } catch (err) {
    // This command did not stage a launch or issue agent start, but has not
    // checked its snapshot since tab create; another command may have routed work.
    throw Object.assign(err, { tabCreateFailed: true, startFailed: true, tabRecorded: false, emptyTab: pane });
  }
  const agentName = `orch-s${row.id}-${crypto.randomBytes(2).toString('hex')}`;
  const beforeStagingFailure = (error, routeChanged) => Object.assign(new CliError(error), {
    startFailed: true, confirmed: true, tabRecorded: false, beforeStaging: true, routeChanged,
    recovery: unrecordedPaneNote({ emptyTab: pane }),
  });
  // Prepare settings before committing any placement or supersession. If
  // this fails, no start was attempted and no restore can overwrite a writer.
  let args;
  try {
    args = harnessArgs(row, resume, { settingsFile: row.harness === 'claude' ? claudeSettingsFile(dbFile) : undefined });
  } catch (err) {
    const current = store.getSession(db, row.id);
    const routeChanged = !store.sameOwner(store.getOwner(db), owner) || !store.routingMatches(current, before) || !store.queueMatches(current, before);
    throw beforeStagingFailure(`preparing ${row.harness} launch settings failed: ${err.message}${routeChanged ? `; ${routingConflict(db, row, owner)}` : ''}`, routeChanged);
  }
  // Recorded with the tab, as one routing change: the new placement, and for a
  // session's first worker, its parent's supersession (new --from). A launch
  // rolled back below restores both.
  let superseded = null;
  let staged;
  try {
    staged = store.withRoutingSnapshot(db, before, 'launch', () => {
      store.updateSession(db, row.id, {
        native_session_id: row.native_session_id, transcript_path: row.transcript_path,
        tab_id: tabId, pane_id: pane, agent_name: agentName, launches: generation, identity_seq: 0,
        launch_token: token, launch_pane_id: pane,
        pending: JSON.stringify(prompts), last_active_at: store.now(),
      });
      store.addEvent(db, row.id, 'tab-created', `${pane} launch ${generation}`);
      if (commitEvent) store.addEvent(db, row.id, commitEvent.kind, commitEvent.detail);
      // A parent another new session already superseded records this one
      // too, so a rollback of either leaves the parent with the other.
      const parent = before.launches === 0 && before.parent_id ? store.getSession(db, before.parent_id) : null;
      if (parent && (parent.status === 'open' || parent.status === 'superseded')) {
        if (parent.status === 'open') store.updateSession(db, parent.id, { status: 'superseded' });
        store.updateSession(db, row.id, { parent_generation: parent.succession });
        store.addEvent(db, parent.id, 'superseded', `by S${row.id}`);
        superseded = parent.id;
      }
      return store.getSession(db, row.id);
    }, { owner, pending: true });
  } catch (err) {
    throw Object.assign(new CliError(`recording S${row.id}'s new tab failed: ${err.message}`),
      { startFailed: true, confirmed: false, tabRecorded: false, emptyTab: pane });
  }
  // The empty pane may already be in use. Do not start anything in it or try
  // to close it after a conflict in the placement write.
  if (!staged) throw beforeStagingFailure(routingConflict(db, row, owner), true);
  const placed = { tab_id: tabId, pane_id: pane, label };
  try {
    herdr(['agent', 'start', agentName, '--kind', row.harness, '--pane', pane, '--timeout', '120000', '--', ...args]);
  } catch (err) {
    if (err.herdrCode === 'agent_not_ready') {
      // The agent is up but asking the user something first, such as whether
      // to trust the folder. That answer is the user's, never the orchestrator's.
      logEvent(db, row.id, 'waiting-for-user', err.message);
      const current = store.getSession(db, row.id);
      if (!store.sameOwner(store.getOwner(db), owner) || !store.routingMatches(current, staged, { startup: true }) ||
          !store.queueMatches(current, staged)) return { ...placed, waiting: 'route-changed', error: routingConflict(db, row, owner) };
      return { ...placed, waiting: 'user' };
    }
    let gone = false;
    try { gone = paneInfo(pane) === null; } catch { /* not proof that the pane is gone */ }
    let restored = null;
    let reopened = false;
    if (gone) {
      try {
        restored = store.withRoutingSnapshot(db, staged, 'launch-restore', () => {
          store.updateSession(db, row.id, { ...restore, ...NO_PLACEMENT });
          // A parent may have resolved or entered another succession. Undo
          // only this generation's supersession with no other standing claim.
          const parent = superseded ? store.getSession(db, superseded) : null;
          if (parent?.status === 'superseded' && parent.succession === staged.parent_generation && !store.otherSuccessor(db, parent, row.id)) {
            store.updateSession(db, parent.id, { status: 'open' });
            reopened = true;
          }
          return store.getSession(db, row.id);
        }, { owner, pending: true, startup: true });
      } catch (restoreErr) {
        err.message += `; its pane is gone, but restoring the record failed (${restoreErr.message})`;
      }
    }
    if (restored && reopened) logEvent(db, superseded, 'supersession-undone', `S${row.id} got no worker`);
    logEvent(db, row.id, gone ? 'start-failed' : 'start-uncertain', err.message);
    const current = store.getSession(db, row.id);
    const expected = restored || staged;
    const routeChanged = !store.sameOwner(store.getOwner(db), owner) || !store.routingMatches(current, expected, { startup: true }) ||
      !store.queueMatches(current, expected);
    if (routeChanged) err.message += `; ${routingConflict(db, row, owner)}`;
    const failure = Object.assign(new CliError(`${err.message}${gone ? '' : `; pane ${pane} was not confirmed gone`}`), {
      startFailed: true, startAttempted: true, confirmed: !!restored, tabRecorded: !restored, tabClosed: gone && !restored, routeChanged,
      parentNote: parentDisposition(db, before),
    });
    if (routeChanged) {
      const held = store.pendingOf(current);
      const holdsRequest = request ? holdsExactRequest(held, row.id, request) : held.some(e => e.text === prompts.at(-1).text);
      failure.recovery = `${gone ? `The attempted pane ${pane} is gone.` : `Check the attempted pane ${pane} in Herdr.`} ` +
        `The routing record or its owner changed; check status S${row.id} before routing again. ` +
        (holdsRequest ? 'The record still holds this request; do not send it again.' : 'Do not replay the request without checking its delivery and what is still held.');
    } else if (!restored) {
      const retryHeld = resume && (!current.transcript_path || transcriptExists(current))
        ? `resume S${row.id} without --request: it delivers the held prompts`
        : `relaunch S${row.id} with a --request asking it to continue: its held prompts go into the brief`;
      failure.recovery = (gone
        ? 'The attempted pane is gone, but the record still holds that launch and its prompts, including this request. Do not send the request again; '
        : `If the worker is confirmed running and can take prompts, use deliver S${row.id}. Otherwise, ${manualClose}. ` +
          'Once the pane is confirmed gone, do not send the request again; ') + retryHeld;
    }
    throw failure;
  }
  // The worker is running from here on: a failure now never reads as a start
  // that failed, and the prompts it did not take stay held.
  try {
    logEvent(db, row.id, resume ? 'resumed' : 'launched', `${row.harness} pane ${pane}`);
    let seen = staged;
    if (TRACKED.has(row.harness)) {
      const isPi = row.harness === 'pi';
      const workerKind = isPi ? 'Pi' : 'Claude';
      const unverified = error => ({ ...placed, workerKind, waiting: 'worker-unverified', error });
      let worker;
      try {
        worker = paneInfo(pane);
      } catch (err) {
        if (isPi) logEvent(db, row.id, 'transcript-unknown', err.message);
        return unverified(err.message);
      }
      if (!worker) return unverified('Herdr confirms the pane is gone');
      // An exact pane is not enough: it must report a worker. Its native
      // identity can be absent as long as no reported identity contradicts it.
      if (typeof worker.agent !== 'string' || !worker.agent) return unverified(`the pane does not report a ${workerKind} worker`);
      const session = worker.agent_session;
      if (isPi && session?.value) {
        // The hook may already have filled an exact path with a non-ID name.
        // Check against that snapshot and carry it into the prompt claim.
        seen = store.withRoutingSnapshot(db, staged, 'launch-transcript', current => {
          if (current.transcript_path || !workerIdentity(current, worker).matches ||
              !piTranscriptNamesSession(session, current.native_session_id)) return current;
          store.updateSession(db, row.id, { transcript_path: session.value });
          return store.getSession(db, row.id);
        }, { owner, pending: true, startup: true });
        if (!seen) return { ...placed, waiting: 'route-changed', error: routingConflict(db, row, owner) };
      }
      const { mismatch } = workerIdentity(seen, worker);
      if (mismatch) return { ...placed, workerKind, waiting: `foreign-${mismatch}` };
    }
    const sent = deliverPending(db, seen, owner, { startup: true });
    if (sent.ok) return placed;
    if (sent.verificationHold) return { ...placed, waiting: 'verification', error: sent.verificationHold };
    return { ...placed, waiting: sent.blocked ? 'route-changed' : sent.unknown ? 'unknown' : 'busy', error: sent.error };
  } catch (err) {
    throw Object.assign(new CliError(`S${row.id}'s worker started in pane ${pane}, but recording or delivering to it failed: ${err.message}. ` +
      `Check status S${row.id}; run deliver S${row.id} for any prompt still held, or settle one of unknown delivery`), { workerStarted: true });
  }
}

const verificationNote = (id, error) => `delivery stopped for verification (${error}); delivery of the submitted prompt is unverified. ` +
  `Check status S${id} and verify the worker in Herdr before routing again; do not replay the submitted prompt. Remaining prompts stay held`;

function waitingNote(id, launched) {
  if (launched.waiting === 'user') {
    return `its tab is waiting for the user (a trust or login prompt). Ask the user to answer it in that tab, then run deliver S${id}`;
  }
  if (launched.waiting === 'route-changed') {
    return `prompt routing stopped (${launched.error}). Check status S${id} before routing again; do not replay held prompts`;
  }
  if (launched.waiting === 'worker-unverified') {
    return `${launched.workerKind} startup could not verify the worker in pane ${launched.pane_id} (${launched.error}); no prompts were sent by this launch. ` +
      `Check status S${id} without --ask and verify the ${launched.workerKind} worker in Herdr before running deliver S${id}. ` +
      'If the pane is gone, run reconcile and check the record before resuming held work';
  }
  if (launched.waiting === 'foreign-conversation' || launched.waiting === 'foreign-harness') {
    const mismatch = launched.waiting === 'foreign-harness' ? 'harness' : 'conversation';
    return `${launched.workerKind} startup reported a different ${mismatch} in pane ${launched.pane_id}; no prompts were sent and the queue is still held. ` +
      `Check status S${id} and verify the worker in Herdr before routing again; do not replay held prompts`;
  }
  if (launched.waiting === 'verification') return verificationNote(id, launched.error);
  if (launched.waiting === 'unknown') {
    return `a prompt may or may not have reached the worker (${launched.error}). Check its tab, then run settle S${id} --resend or --drop`;
  }
  return `a prompt is still held (${launched.error}). Run deliver S${id} once the worker settles, if the session is still open`;
}

// Before launching again, check the old pane and whether the conversation is
// running elsewhere. Do not close any pane, including an agentless leftover.
function clearForLaunch(db, row, owner) {
  const apply = (fields, events = []) => {
    const updated = applyPlacement(db, row, fields, events, 'clear-for-launch', { owner, pending: true });
    if (!updated) throw new CliError(routingConflict(db, row, owner));
    return updated;
  };
  const pane = paneInfo(row.pane_id);
  if (isLive(row, pane)) {
    apply(null);
    throw new CliError(`S${row.id} is already running in pane ${row.pane_id}; use send`);
  }
  if (tabOnly(row)) {
    apply(null);
    throw new CliError(`S${row.id}: ${tabOnlyNote(row)}`);
  }
  if (pane && !pane.agent) {
    apply(null);
    throw new CliError(`S${row.id}'s earlier placement (${row.pane_id}) is still recorded without a verified worker; ${manualClose} before trying again`);
  }
  const agents = liveAgents();
  if (agents === null) throw new CliError(`cannot check whether S${row.id} is already running elsewhere (herdr agent list failed); try again`);
  const match = matchingAgent(agents, row);
  const events = row.pane_id && match?.pane_id !== row.pane_id ?
    [[pane ? 'tab-detached' : 'pane-gone', row.pane_id]] : [];
  if (match) {
    apply(adoptedPlacement(match), [...events, ['tab-adopted', match.pane_id]]);
    throw new CliError(`S${row.id} is already running in pane ${match.pane_id}; it is adopted now, so use send`);
  }
  return apply(row.pane_id ? NO_PLACEMENT : null, events);
}

const transcriptExists = row => !!row.transcript_path && fs.existsSync(row.transcript_path);

function print(value, opts) {
  if (dispatch) { if (value && typeof value === 'object') dispatch.result = value; return; }
  if (opts.json) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  else if (typeof value === 'string') process.stdout.write(`${value}\n`);
  else process.stdout.write(`${Object.entries(value).map(([k, v]) => `${k}: ${v}`).join('\n')}\n`);
}

function launchResult(id, action, launched, extra = {}) {
  return {
    session: `S${id}`, action: launched.waiting ? 'waiting' : action, ...(launched.waiting ? { waiting: launched.waiting } : {}), ...extra,
    tab_id: launched.tab_id, pane_id: launched.pane_id, label: launched.label,
    ...(launched.waiting ? { note: waitingNote(id, launched) } : {}),
  };
}

// Record the route, run it, then record what happened: the action it printed,
// or why it failed. A failure that may have left a worker is `uncertain`.
function decided(db, decision, run) {
  const id = store.addDecision(db, decision);
  if (dispatch) {
    db.prepare('UPDATE handoffs SET decision_id = ?, session_id = ?, updated_at = ? WHERE id = ?').run(id, decision.sessionId, store.now(), dispatch.id);
  }
  // The outcome is bookkeeping: failing to write it never replaces the
  // route's result or its error, only adds a warning.
  const note = outcome => {
    try {
      store.setOutcome(db, id, outcome);
    } catch (err) {
      process.stderr.write(`orchestrator: warning: the outcome of decision ${id} was not recorded (${err.message})\n`);
    }
  };
  let result;
  try {
    result = run();
  } catch (err) {
    note(`${outcomeKind(err)}: ${oneLine(err.message, 300)}`);
    throw err;
  }
  note(result.waiting ? `waiting: ${result.waiting}` : result.action);
  return result;
}

// No worker remains in the attempted pane: absence was confirmed, or no
// agent start ran in it.
const noWorker = err => err.confirmed || !err.tabRecorded || !!err.tabClosed;

// The orchestrator's message for a failed launch, keeping what the outcome needs.
const fromLaunch = (err, message) => Object.assign(new CliError(message + (err.parentNote || '')),
  { startFailed: true, confirmed: err.confirmed, tabRecorded: err.tabRecorded, tabClosed: err.tabClosed, emptyTab: err.emptyTab, recovery: err.recovery });

// History is not routing state: an event that cannot be written warns and
// never replaces the result or the error of the step it describes.
function logEvent(db, id, kind, detail) {
  try {
    store.addEvent(db, id, kind, detail);
  } catch (err) {
    process.stderr.write(`orchestrator: warning: S${id}'s ${kind} event was not recorded (${err.message})\n`);
  }
}

// ─── Reconcile ────────────────────────────────────────────────────────────────

// Forget a resolved placement only when pane get confirms that exact pane
// is gone. The observation is outside the lock; don't apply it to a changed row.
function reconcileResolved(db, row, owner) {
  if (paneInfo(row.pane_id)) return false;
  return applyPlacement(db, row, NO_PLACEMENT, [['pane-gone', row.pane_id]], 'reconcile-resolved', { owner });
}

// Older versions could adopt an agent with a tab ID but no pane ID. A list
// cannot distinguish a missing tab from one with no visible agent. Require
// Herdr v0.9.5's exact tab.get error before forgetting just the placement.
function reconcileTabOnly(db, row, owner) {
  try {
    const tab = herdr(['tab', 'get', row.tab_id], { replyId: 'cli:tab:get' })?.tab;
    if (tab?.tab_id !== row.tab_id) throw new CliError(`herdr did not verify tab ${row.tab_id}`);
    return false;
  } catch (err) {
    if (err.herdrCode !== 'tab_not_found' || err.herdrMessage !== `tab ${row.tab_id} not found`) throw err;
  }
  return applyPlacement(db, row, NO_PLACEMENT, [['tab-gone', row.tab_id]], 'reconcile-tab-only', { owner });
}

// The record is the truth about intent; Herdr is the truth about what is
// present. Reconcile placements; never close a resolved pane or replace its
// recorded placement with one the user opened by hand.
// An explicitly bound final deliverable, not a branch name or the latest PR.
// Only reopen and report --open drop it; restoring a parent after a failed launch keeps it.
const NO_BINDING = { completion_pr: null, completion_claim: null, completion_bound_at: null };
// The binding time is this machine's clock, mergedAt is GitHub's (to the
// second): a merge just after binding must not look earlier. The guard is
// against binding some long-merged PR by mistake.
const BIND_CLOCK_SKEW_MS = 10 * 60 * 1000;
const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/;

// When GitHub says that exact PR merged, or null. GitHub's owner and repository
// names are case-insensitive, and gh returns the canonical spelling.
function prMergedAt(url) {
  try {
    const pr = JSON.parse(execFileSync('gh', ['pr', 'view', url, '--json', 'url,state,mergedAt'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    }));
    const at = Date.parse(pr?.mergedAt);
    return typeof pr?.url === 'string' && pr.url.toLowerCase() === url.toLowerCase() && pr.state === 'MERGED' && Number.isFinite(at) ? at : null;
  } catch { return null; } // offline, unauthorized or unknown: keep the binding and check again later
}

// GitHub is asked outside the write lock; the completion fence runs inside it.
// A merge finishes the assignment only if nothing routed since the bound
// receipt is outstanding, as for report --resolved. A merge more than the clock
// tolerance before the first binding is some other work's and never counts.
function verifyCompletion(db, row, owner) {
  if (row.status !== 'open' || !row.completion_pr) return null;
  const mergedAt = prMergedAt(row.completion_pr);
  if (mergedAt === null || !(mergedAt >= Date.parse(row.completion_bound_at) - BIND_CLOCK_SKEW_MS)) return null;
  return store.transaction(db, () => {
    if (!store.sameOwner(store.getOwner(db), owner)) return null;
    const current = store.getSession(db, row.id);
    if (!current || current.status !== 'open' || current.succession !== row.succession ||
        current.completion_pr !== row.completion_pr || current.completion_claim !== row.completion_claim ||
        current.completion_bound_at !== row.completion_bound_at) return null;
    if (store.hasAdditionalWork(current, current.completion_claim ?? undefined)) return 'deferred';
    store.updateSession(db, row.id, { status: 'resolved', resolved_at: store.now() });
    store.addEvent(db, row.id, 'merge-verified', row.completion_pr);
    return 'resolved';
  }, 'merge-verified');
}

function reconcile(db, owner) {
  const merged = [];
  const mergeDeferred = [];
  for (const row of store.listSessions(db)) {
    const outcome = verifyCompletion(db, row, owner);
    if (outcome === 'resolved') merged.push(`S${row.id}`);
    else if (outcome === 'deferred') mergeDeferred.push(`S${row.id}`);
  }
  const verified = { ...(merged.length ? { merge_verified: merged } : {}), ...(mergeDeferred.length ? { merge_deferred: mergeDeferred } : {}) };
  const rows = store.listSessions(db);
  const agents = liveAgents();
  if (agents === null) return { skipped: 'herdr agent list failed', closed: [], adopted: [], ...verified };
  const byPane = new Map(agents.map(a => [a.pane_id, a]));
  const closed = [];
  const adopted = [];
  const unchecked = [];
  for (const row of rows) {
    const legacy = tabOnly(row);
    if (legacy || row.status === 'resolved') {
      if (!legacy && (!row.pane_id || byPane.has(row.pane_id))) continue;
      try {
        const cleared = legacy ? reconcileTabOnly(db, row, owner) : reconcileResolved(db, row, owner);
        if (cleared) closed.push(`S${row.id}`);
        else if (cleared === null) unchecked.push(routingConflict(db, row, owner));
      } catch (err) { unchecked.push(`S${row.id}: ${err.message}`); }
      continue;
    }
    if (isLive(row, byPane.get(row.pane_id))) continue;
    let pane;
    try { pane = paneInfo(row.pane_id); } catch (err) { unchecked.push(`S${row.id}: ${err.message}`); continue; }
    if (pane && (!pane.agent || isLive(row, pane))) continue;
    const match = matchingAgent(agents, row, row.pane_id);
    if (!row.pane_id && !match) continue;
    const events = row.pane_id ? [[pane ? 'tab-detached' : 'pane-gone', row.pane_id]] : [];
    if (match) events.push(['tab-adopted', match.pane_id]);
    const updated = applyPlacement(db, row, match ? adoptedPlacement(match) : NO_PLACEMENT, events, 'reconcile-placement', { owner });
    if (!updated) {
      unchecked.push(routingConflict(db, row, owner));
      continue;
    }
    if (row.pane_id) closed.push(`S${row.id}`);
    if (match) adopted.push(`S${row.id}`);
  }
  return { closed, adopted, ...verified, ...(unchecked.length ? { unchecked } : {}) };
}

// ─── Commands ─────────────────────────────────────────────────────────────────

function withDb(opts, fn) {
  const file = dbPath(opts);
  const db = store.open(file);
  try { return fn(db, file); } finally { db.close(); }
}

function getRow(db, id) {
  const row = store.getSession(db, id);
  if (!row) throw new CliError(`no session S${id}`);
  return row;
}

function requireOpen(row, verb) {
  if (row.status !== 'open') throw new CliError(`S${row.id} is ${row.status}; start a new session with --from S${row.id} instead of ${verb} it`);
}

// ─── Handoffs: acknowledge now, route in a detached runner ─────────────────

const HANDOFF_VERBS = new Set(['new', 'resume', 'relaunch', 'send', 'deliver', 'status']);
const WORKER_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u;

// The kind of a failed route: a decision's outcome and a handoff's ending use it.
function outcomeKind(err) {
  return err.outcome || (err.workerStarted ? 'started-then-failed'
    : err.startFailed ? (noWorker(err) ? 'failed' : 'uncertain')
      : err instanceof CliError ? 'refused' : 'error');
}

// A worker delegating a child: the current launch of an open assignment, in
// its original pane, with its own conversation verified live there.
function delegatingWorker(db) {
  const row = getRow(db, sessionArg({ _: [] }, { fromEnv: true }));
  if (row.status !== 'open') throw new CliError(`S${row.id} is ${row.status}: only an open assignment delegates`, EXIT.lock);
  // One level, per worker: a delegated child's successors cannot delegate either.
  if (db.prepare('SELECT 1 FROM sessions WHERE worker_id = ? AND delegated_by IS NOT NULL').get(row.worker_id)) {
    throw new CliError(`S${row.id} is a delegated worker; ask its delegating worker or the orchestrator instead`, EXIT.lock);
  }
  requireReportingLaunch(row);
  const pane = paneInfo(row.pane_id);
  if (!pane || (row.tab_id && pane.tab_id !== row.tab_id) || !pane.agent || !workerIdentity(row, pane).matches) {
    throw new CliError(`S${row.id}'s own conversation is not verified live in its recorded pane, so it cannot delegate`, EXIT.lock);
  }
  return row;
}

// The orchestrator routes anything; a worker only delegates a new child.
// Returns the delegating session's id, or null for the orchestrator.
function handoffCaller(db, verb, opts) {
  if (!process.env.ORCHESTRATOR_SESSION) { requireOwner(db); return null; }
  if (verb !== 'new' || opts.from) throw new CliError('a worker can only delegate a new child (handoff new without --from); ask the orchestrator for anything else', EXIT.lock);
  return delegatingWorker(db).id;
}

// Delegation is bounded: one level, a few open children per worker (its open
// children and the delegations still queued or running, across its successors),
// and a harness whose worker reports back. Called inside a write transaction.
const MAX_OPEN_CHILDREN = 3;
function checkDelegation(db, parentId, opts, { exceptHandoff = null } = {}) {
  const harness = (opts.harness || DEFAULT_HARNESS).toLowerCase();
  if (!TRACKED.has(harness)) throw usageError(`a delegated child runs on ${[...TRACKED].join(' or ')}, whose workers report back`);
  const worker = getRow(db, parentId).worker_id;
  // A child counts while any session of its worker is open, successors included.
  const open = db.prepare(`SELECT
      (SELECT COUNT(DISTINCT c.worker_id) FROM sessions c WHERE c.status = 'open' AND c.worker_id IN
        (SELECT d.worker_id FROM sessions d JOIN sessions p ON p.id = d.delegated_by WHERE p.worker_id = ?)) +
      (SELECT COUNT(*) FROM handoffs h JOIN sessions p ON p.id = h.delegated_by
        WHERE p.worker_id = ? AND h.action = 'new' AND h.state IN ('queued', 'running') AND h.session_id IS NULL AND h.id IS NOT ?) AS n`)
    .get(worker, worker, exceptHandoff).n;
  if (open >= MAX_OPEN_CHILDREN) throw new CliError(`W${worker} already has ${open} open or queued delegated children; finish one or ask the orchestrator`, EXIT.lock);
}

function delegationOwner(db) {
  const owner = store.getOwner(db);
  if (!owner || !holderAlive(owner)) throw new CliError('no orchestrator is running in this project, so a worker cannot delegate', EXIT.lock);
  if (dispatch && owner.claim_id !== dispatch.claim) throw new CliError('the orchestrator changed after this handoff was queued; nothing was routed', EXIT.lock);
  return owner;
}

// How a finished route ended, without the request text. A status ask is
// delivered only when the worker took the probe; a waiting route keeps its note.
function handoffResult(action, result) {
  if (!result) return { state: 'failed', outcome: 'the route printed no result; check history and status' };
  if (action === 'status') {
    const asked = result.asked || 'not asked';
    return { state: /^yes/.test(asked) ? 'delivered' : /^unconfirmed|^check the record|route changed/.test(asked) ? 'uncertain' : 'failed',
      outcome: oneLine(`S${result.id} · asked: ${asked} · summary ${result.summary_at ? `reported ${ago(result.summary_at)}` : 'never reported'}`, 600) };
  }
  const parts = [result.session, result.action, result.waiting, result.label && `tab ${result.label}`, result.note].filter(Boolean);
  return { state: result.action === 'waiting' ? 'waiting' : 'delivered', outcome: oneLine(parts.join(' · '), 1200) };
}

// A failed route keeps its decision's kind: `failed` when nothing happened,
// `uncertain` when a worker or delivery may exist. Its full message keeps the
// recovery it gave.
function failedHandoff(db, id, err) {
  const decision = db.prepare('SELECT d.outcome FROM handoffs h JOIN decisions d ON d.id = h.decision_id WHERE h.id = ?').get(id)?.outcome;
  const kind = decision ? decision.split(':')[0] : outcomeKind(err);
  return { state: ['failed', 'refused', 'error'].includes(kind) ? 'failed' : 'uncertain', outcome: oneLine(err.message, 2000) };
}

function finishHandoff(id, { state, outcome }) {
  withDb({}, db => db.prepare('UPDATE handoffs SET state = ?, outcome = ?, args = NULL, updated_at = ? WHERE id = ? AND state IN (\'queued\', \'running\')')
    .run(state, outcome, store.now(), id));
}

// The options a route needs, checked when it is queued, so a receipt is
// never given for a route that cannot run.
function checkRoute(db, verb, opts) {
  if (verb === 'new') {
    for (const key of ['title', 'request', 'reason']) required(opts, key);
    if (opts.from) getRow(db, sessionArg({ _: [opts.from] }));
    const name = opts['worker-name'];
    if (name !== undefined && (opts.from || !WORKER_NAME.test(String(name).trim()) || /^Worker \d+$/i.test(String(name).trim()))) {
      throw usageError('--worker-name is a new worker\'s fixed name (letters, digits, space . _ -; up to 48), not a successor\'s or an assignment title');
    }
    return null;
  }
  const target = getRow(db, sessionArg(opts)).id;
  if (['send', 'relaunch'].includes(verb)) required(opts, 'request');
  if (['send', 'relaunch', 'resume'].includes(verb)) required(opts, 'reason');
  if (verb === 'status' && !opts.ask) throw usageError('handoff status needs --ask; read status without it directly');
  return target;
}

const handoffRef = arg => {
  const m = /^H?(\d+)$/i.exec(String(arg || ''));
  if (!m) throw usageError('a handoff id is required, such as H3');
  return Number(m[1]);
};

const commands = {
  // Acknowledge a route at once and run it in a detached runner. The result
  // reaches the orchestrator through the watcher, or `history`.
  handoff([verb, ...args]) {
    if (!HANDOFF_VERBS.has(verb)) throw usageError('handoff takes new, resume, relaunch, send, deliver, or status --ask, with that command\'s options');
    // Parsed now, as the route will parse them (a - value reads stdin once).
    const opts = parseArgs(args, ['json', 'ask', 'force']);
    if (opts.db !== undefined) throw usageError('a handoff runs against the project\'s own record; --db is not accepted');
    const json = !!opts.json;
    return withDb({}, (db, file) => {
      const parent = handoffCaller(db, verb, opts);
      const target = checkRoute(db, verb, opts);
      // A worker delegates only while an orchestrator runs to hear the result.
      const owner = parent ? delegationOwner(db) : store.getOwner(db);
      let id;
      try {
        // The delegation count and the insert are one transaction, so delegations queued together are all counted.
        id = store.transaction(db, () => {
          if (parent) checkDelegation(db, parent, opts);
          const at = store.now();
          return Number(db.prepare(`INSERT INTO handoffs (action, state, delegated_by, session_id, caller_pane, owner_claim, created_at, updated_at, args)
            VALUES (?, 'queued', ?, ?, ?, ?, ?, ?, ?)`).run(verb, parent, target, process.env.HERDR_PANE_ID, owner?.claim_id ?? null, at, at,
            JSON.stringify({ ...opts, json: true })).lastInsertRowid);
        }, 'handoff');
      } catch (err) {
        if (/UNIQUE/.test(err.message)) throw new CliError(`S${target} already has a handoff in progress; see history`);
        throw err;
      }
      let runner;
      try {
        runner = spawn(process.execPath, [__filename, 'run-handoff', String(id)], {
          detached: true, stdio: 'ignore', cwd: process.cwd(), env: { ...process.env, ORCHESTRATOR_DB: file },
        });
      } catch (err) {
        finishHandoff(id, { state: 'failed', outcome: `its runner could not start: ${err.message}` });
        throw new CliError(`H${id} was not run: its runner could not start (${err.message})`);
      }
      // A runner that never starts is failed; one that dies is found by its pid.
      runner.on('error', err => finishHandoff(id, { state: 'failed', outcome: `its runner could not start: ${err.message}` }));
      // Best effort: the runner records its own pid, and the watcher fails one that never does.
      try {
        if (runner.pid) db.prepare("UPDATE handoffs SET runner_pid = ? WHERE id = ? AND state = 'queued'").run(runner.pid, id);
      } catch (err) {
        process.stderr.write(`orchestrator: warning: H${id}'s runner pid was not recorded (${err.message})\n`);
      }
      runner.unref();
      print({ handoff: `H${id}`, state: 'queued', ...(target ? { session: `S${target}` } : {}), ...(parent ? { delegated_by: `S${parent}` } : {}),
        note: 'Accepted, not yet launched or delivered. The watcher reports how it ends; history shows it meanwhile.' }, { json });
    });
  },

  'run-handoff'([ref]) {
    const id = handoffRef(ref);
    const job = withDb({}, db => store.transaction(db, () => {
      const j = db.prepare('SELECT * FROM handoffs WHERE id = ?').get(id);
      if (!j || j.state !== 'queued' || j.caller_pane !== process.env.HERDR_PANE_ID) return null;
      db.prepare("UPDATE handoffs SET state = 'running', runner_pid = ?, args = NULL, updated_at = ? WHERE id = ?").run(process.pid, store.now(), id);
      return j;
    }, 'handoff'));
    if (!job) return;
    let ended;
    try {
      const opts = JSON.parse(job.args);
      // The caller and the owner are checked again: either may have changed since it was queued.
      withDb({}, db => {
        const owner = store.getOwner(db);
        if ((owner?.claim_id ?? null) !== job.owner_claim) throw new CliError('the orchestrator changed after this handoff was queued; nothing was routed');
        if (handoffCaller(db, job.action, opts) !== job.delegated_by) throw new CliError('the handoff\'s caller changed before it ran; nothing was routed');
      });
      dispatch = { id, parent: job.delegated_by, opts, claim: job.owner_claim };
      commands[job.action]([]);
      ended = handoffResult(job.action, dispatch.result);
    } catch (err) {
      ended = withDb({}, db => failedHandoff(db, id, err));
    } finally {
      dispatch = null;
    }
    finishHandoff(id, ended);
  },

  // A handoff whose runner is gone stays queued or running until the owner,
  // after checking the session and decision, marks it interrupted. Nothing is
  // retried; route again if the work did not happen.
  'recover-handoff'(argv) {
    const opts = parseArgs(argv, ['json', 'force']);
    const reason = required(opts, 'reason');
    const id = handoffRef(opts._[0]);
    return withDb(opts, db => {
      requireOwner(db);
      const job = db.prepare('SELECT state, runner_pid FROM handoffs WHERE id = ?').get(id);
      if (!job || !['queued', 'running'].includes(job.state)) throw new CliError(`H${id} is not an unfinished handoff`);
      // A pid can be reused: --force, once you have checked that process is not the runner.
      if (!opts.force && runnerAlive(job.runner_pid)) {
        throw new CliError(`H${id}'s runner (pid ${job.runner_pid}) is still running; its handoff is left alone. If that pid is another process, add --force`);
      }
      if (!db.prepare("UPDATE handoffs SET state = 'interrupted', outcome = ?, args = NULL, updated_at = ? WHERE id = ? AND state = ?")
        .run(oneLine(reason, 300), store.now(), id, job.state).changes) throw new CliError(`H${id} changed during recovery; check history`);
      print({ handoff: `H${id}`, state: 'interrupted', note: 'Nothing was retried. Check the session and its decision before routing again.' }, opts);
    });
  },

  // Workers, their assignments, where each ran, and the handoffs, for the
  // record's history after tabs are gone.
  history(argv) {
    const opts = parseArgs(argv, ['json']);
    return withDb(opts, db => {
      const assignments = db.prepare(`SELECT s.id AS session_id, s.worker_id, w.fixed_name, s.title, s.parent_id AS predecessor_id,
        s.delegated_by, s.status, s.ticket, s.started_at, s.resolved_at FROM sessions s LEFT JOIN workers w ON w.id = s.worker_id ORDER BY s.id`).all();
      const placements = db.prepare('SELECT session_id, pane_id, tab_id, recorded_at, released_at FROM placement_history ORDER BY id').all();
      const handoffs = db.prepare(`SELECT id, action, state, delegated_by, session_id, decision_id, created_at, updated_at, outcome
        FROM handoffs ORDER BY id`).all();
      if (opts.json) return print({ assignments, placements, handoffs }, opts);
      const lines = assignments.map(a => `S${a.session_id} · ${a.fixed_name ?? 'unnamed'} (W${a.worker_id}) · ${a.status}${a.ticket ? ` · ${a.ticket}` : ''}` +
        `${a.predecessor_id ? ` · follows S${a.predecessor_id}` : ''}${a.delegated_by ? ` · delegated by S${a.delegated_by}` : ''} · ${oneLine(a.title, 80)}`);
      if (placements.length) lines.push('', ...placements.map(p => `S${p.session_id} · pane ${p.pane_id}${p.tab_id ? ` · tab ${p.tab_id}` : ''}` +
        `${p.recorded_at ? ` · from ${ago(p.recorded_at)}` : ''}${p.released_at ? ` · released ${ago(p.released_at)}` : ' · current'}`));
      if (handoffs.length) lines.push('', ...handoffs.map(h => `H${h.id} · ${h.action}${h.session_id ? ` S${h.session_id}` : ''} · ${h.state}` +
        `${h.delegated_by ? ` · from S${h.delegated_by}` : ''}${h.outcome ? ` · ${oneLine(h.outcome, 2000)}` : ''} · ${ago(h.updated_at)}`));
      print(lines.length ? lines.join('\n') : 'no sessions', opts);
    });
  },

  start(argv) {
    const opts = parseArgs(argv, ['json']);
    return withDb(opts, (db, file) => {
      excludeFromGit(projectRoot(), file);
      const { owner, tookOver } = claimOwnership(db);
      // The orchestrator runs in the project's checkout, which may itself be a
      // linked worktree: that working tree is the one no worker may report.
      const here = workingTree(process.cwd());
      store.setProjectRoot(db, here ? here.top : realPath(process.cwd()));
      const protectedCheckout = here ? here.top : `none: ${realPath(process.cwd())} is in no git working tree, so only main working trees are refused as worktrees`;
      const changes = reconcile(db, owner);
      const open = store.listSessions(db).filter(r => r.status === 'open');
      print({
        orchestrator: `pane ${owner.pane_id}${tookOver ? ' (took over from an orchestrator that is gone)' : ''}`,
        record: file,
        protected_checkout: protectedCheckout,
        open_sessions: open.length,
        live_tabs: open.filter(r => r.pane_id).length,
        reconciled: changes.skipped ? `skipped (${changes.skipped})` : `${changes.closed.length} closed, ${changes.adopted.length} adopted`,
        ...(changes.merge_verified ? { merge_verified: changes.merge_verified.join(', ') } : {}),
        ...(changes.merge_deferred ? { merge_deferred: changes.merge_deferred.join(', ') } : {}),
        ...(changes.unchecked ? { reconcile_unchecked: changes.unchecked.join('; ') } : {}),
      }, opts);
      if (!opts.json && open.length) print(`\n${candidates(db, { limit: 10 }).map(c => describe(c, file)).join('\n\n')}`, opts);
    });
  },

  // FAC-102: moves a record a pre-7.0.0 install left in .agent-brain/ to .brainfab/, only while nothing can use it.
  'migrate-db'(argv) {
    const opts = parseArgs(argv);
    if (opts.db || process.env.ORCHESTRATOR_DB) throw usageError('migrate-db moves the default record only; unset ORCHESTRATOR_DB and omit --db');
    const root = projectRoot();
    const { current, legacy } = defaultDbPaths(root);
    if (!fs.existsSync(legacy)) return print(`nothing to move: no record at ${legacy}`, opts);
    if (fs.existsSync(current)) throw new CliError(`both ${legacy} and ${current} exist; keep the one in use and move the other aside`);
    const db = store.open(legacy, { create: false });
    try {
      const owner = store.getOwner(db);
      if (owner) throw new CliError(`an orchestrator owns this project (pane ${owner.pane_id}); release it first`, EXIT.lock);
      const live = store.listSessions(db).filter(r => r.status === 'open' && r.pane_id);
      if (live.length) throw new CliError(`sessions still have tabs: ${live.map(r => `S${r.id}`).join(', ')}; close or stop them, then run migrate-db again`, EXIT.lock);
      // Probe lock files sit beside the record and must not move while a probe is outstanding.
      const probing = store.listSessions(db).filter(r => store.probeOf(r));
      if (probing.length) throw new CliError(`status probes are outstanding for ${probing.map(r => `S${r.id}`).join(', ')}; settle them, then run migrate-db again`, EXIT.lock);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { db.close(); }
    const from = path.dirname(legacy);
    const to = path.dirname(current);
    fs.mkdirSync(to, { recursive: true });
    const moved = fs.readdirSync(from).filter(name => name.startsWith(path.basename(legacy)));
    for (const name of moved) fs.renameSync(path.join(from, name), path.join(to, name));
    excludeFromGit(root, current);
    if (!fs.readdirSync(from).length) fs.rmdirSync(from);
    print(`moved ${moved.join(', ')} from ${from} to ${to}`, opts);
  },

  release(argv) {
    const opts = parseArgs(argv);
    return withDb(opts, db => {
      if (!store.releaseOwner(db, requireOwner(db))) throw new CliError(ownerChanged, EXIT.lock);
      print('released', opts);
    });
  },

  // Quiet until something changed; see watch.js. Run by the orchestrator in
  // the background (Claude, with --once, re-armed after each wake) or by the
  // Pi watch extension.
  watch(argv) {
    const opts = parseArgs(argv, ['once', 'json']);
    const minutes = key => (opts[key] === undefined ? undefined : Number(opts[key]));
    for (const key of ['interval', 'stall']) {
      if (opts[key] !== undefined && !(minutes(key) > 0)) throw usageError(`--${key} takes a positive number of ${key === 'interval' ? 'seconds' : 'minutes'}`);
    }
    const file = dbPath(opts);
    withDb(opts, requireOwner);
    return watch.run(file, {
      pane: process.env.HERDR_PANE_ID, repo: opts.repo, once: !!opts.once,
      ...(opts.interval ? { intervalMs: minutes('interval') * 1000 } : {}),
      ...(opts.stall ? { stallMs: minutes('stall') * 60_000 } : {}),
    }).then(end => {
      // Printed nothing: the project was released or taken over, or a newer
      // watcher replaced this one. Either way, do not start it again.
      if (end === 'released' || end === 'replaced') process.exitCode = EXIT[end];
    }, err => {
      process.stderr.write(`orchestrator: watch stopped: ${err.message}\n`);
      process.exitCode = EXIT.error;
    });
  },

  find(argv) {
    const opts = parseArgs(argv, ['all', 'json']);
    return withDb(opts, (db, file) => {
      const found = candidates(db, opts);
      if (opts.json) return print(found.map(c => ({ ...c.row, ...placementResult(c), score: c.score, prompts: c.promptCount, last_prompts: c.prompts })), opts);
      print(found.length ? found.map(c => describe(c, file)).join('\n\n') : `no ${opts.all ? '' : 'open '}sessions`, opts);
    });
  },

  new(argv) {
    const opts = parseArgs(argv, ['json']);
    const request = required(opts, 'request');
    const title = required(opts, 'title');
    const reason = required(opts, 'reason');
    const harness = (opts.harness || DEFAULT_HARNESS).toLowerCase();
    const defaults = DEFAULTS[harness] || { model: null, effort: null };
    const name = opts['worker-name'] === undefined ? null : String(opts['worker-name']).trim();
    if (name !== null && (opts.from || !WORKER_NAME.test(name) || /^Worker \d+$/i.test(name))) {
      throw usageError('--worker-name is a new worker\'s fixed name (letters, digits, space . _ -; up to 48), not a successor\'s or an assignment title');
    }
    return withDb(opts, (db, file) => {
      // A worker's delegated child is fenced by the owner it was queued under.
      const owner = dispatch?.parent ? delegationOwner(db) : requireOwner(db);
      if (opts.worktree !== undefined && opts.cwd !== undefined) throw usageError('pass --worktree or --cwd, not both');
      // An assigned checkout is recorded with the ticket before the worker starts.
      const from = opts.from ? getRow(db, sessionArg({ _: [opts.from] })) : null;
      const worktree = opts.worktree !== undefined ? assignedWorktree(db, opts.worktree, from) : null;
      // A delegated child starts in the project the orchestrator recorded, not the worker's shell directory.
      const recorded = dispatch?.parent && store.getProjectRoot(db);
      const cwd = worktree || path.resolve(opts.cwd || (recorded ? projectRoot(recorded) : projectRoot()));
      const { row, prompts } = store.transaction(db, () => {
        if (!store.sameOwner(store.getOwner(db), owner)) throw new CliError(ownerChanged, EXIT.lock);
        const parent = opts.from ? getRow(db, sessionArg({ _: [opts.from] })) : null;
        const holder = worktree && store.listSessions(db).find(r => r.status === 'open' && r.worktree === worktree && r.id !== parent?.id);
        if (holder) throw usageError(`${worktree} is already assigned to open session S${holder.id}`);
        if (name && db.prepare('SELECT 1 FROM workers WHERE fixed_name = ?').get(name)) throw usageError(`a worker is already named ${name}; fixed names are unique`);
        // The delegating worker must still be the same open launch in its pane.
        if (dispatch?.parent) {
          const by = getRow(db, dispatch.parent);
          if (by.status !== 'open' || by.launch_token !== process.env.ORCHESTRATOR_LAUNCH || by.pane_id !== process.env.HERDR_PANE_ID) {
            throw new CliError(`S${by.id}'s launch changed before its child was created; nothing was created`, EXIT.lock);
          }
          checkDelegation(db, by.id, opts, { exceptHandoff: dispatch.id });
        }
        const id = store.createSession(db, {
          title,
          intent: (opts.intent || request).trim(),
          harness,
          model: opts.model || defaults.model,
          effort: opts.effort || defaults.effort,
          persona: opts.persona || null,
          ticket: opts.ticket || (parent && parent.ticket) || null,
          native_session_id: TRACKED.has(harness) ? crypto.randomUUID() : null,
          cwd,
          worktree,
          parent_id: parent ? parent.id : null,
          delegated_by: dispatch?.parent ?? null,
          fixed_name: name,
        });
        if (parent && opts.ticket) store.recordTabTicket(db, id, opts.ticket);
        if (dispatch) db.prepare('UPDATE handoffs SET session_id = ?, updated_at = ? WHERE id = ?').run(id, store.now(), dispatch.id);
        const context = parent ? priorContext(db, parent, 'Related earlier session', { related: true }) : null;
        const prompts = brief(store.getSession(db, id), request, { context });
        // A launch that fails before staging still leaves the brief for resume.
        store.setPending(db, id, prompts);
        return { row: getRow(db, id), prompts };
      }, 'new');
      const id = row.id;
      const result = decided(db, { request, action: 'new', sessionId: id, considered: opts.considered, reason }, () => {
        let launched;
        try {
          launched = launch(db, file, row, { owner, resume: false, prompts });
        } catch (err) {
          const parentNote = err.parentNote ?? parentDisposition(db, row);
          if (!err.startFailed) {
            err.message += parentNote;
            throw err;
          }
          err.parentNote = parentNote;
          if (err.tabCreateFailed) {
            throw fromLaunch(err, `S${id} is recorded, but tab creation for its launch was not confirmed: ${err.message}. ${tabCreateNote(id, err)}`);
          }
          if (err.beforeStaging) {
            const retry = err.routeChanged
              ? `The current owner should check status S${id}. If it is still open with its brief held and no worker, resume S${id} without --request; do not repeat new.`
              : `Retry with resume S${id}, without --request; its brief is still held.`;
            throw fromLaunch(err, `S${id} is recorded, but its launch did not reach agent start: ${err.message}. ${err.recovery}. ${retry}`);
          }
          const retry = `resume S${id}, without --request`;
          const lead = err.routeChanged ? `S${id}'s start was attempted` : `S${id} is recorded with its brief held, but ${noWorker(err)
            ? (err.startAttempted ? 'no worker remains in the attempted pane' : 'no agent started') : 'whether its agent started is uncertain'}`;
          throw fromLaunch(err, `${lead}: ${err.message}. ${err.routeChanged || err.tabRecorded ? uncertainNote(err)
            : err.confirmed ? `Retry with ${retry}.`
              : `${emptyTabCause(err)}. ${unrecordedPaneNote(err)}. Retry with ${retry}.`}`);
        }
        return launchResult(id, 'new', launched, { tracked: TRACKED.has(harness) });
      });
      print(result, opts);
    });
  },

  // Open an open session again in a new tab. With no --request it only
  // delivers what the session holds (the retry of a launch that failed).
  resume(argv) {
    const opts = parseArgs(argv, ['json']);
    const id = sessionArg(opts);
    const request = opts.request ? opts.request.trim() : null;
    const reason = required(opts, 'reason');
    return withDb(opts, (db, file) => {
      const owner = requireOwner(db);
      let row = getRow(db, id);
      requireOpen(row, 'resuming');
      requireSettled(file, row);
      row = clearForLaunch(db, row, owner);
      const pending = store.pendingOf(row);
      const held = row.launches === 0 ? pending.map(entry => upgradeFirstBrief(entry, row)) : pending;
      if (!request && !held.length) throw usageError('--request is required: the session holds nothing to deliver');
      // Refusals come before the decision, so only a route that runs is recorded.
      const fresh = !TRACKED.has(row.harness) || row.launches === 0;
      const needsBrief = !fresh && row.transcript_path && !fs.existsSync(row.transcript_path);
      if (needsBrief && !request) {
        throw usageError(`--request is required: S${id}'s conversation is gone, so it starts again from a new brief`);
      }
      if (!fresh && !row.transcript_path && row.harness === 'pi') {
        throw new CliError(`S${id}'s Pi session file was never recorded, so it cannot be resumed exactly; relaunch S${id} for a new conversation`);
      }
      const decision = { request: request || '(deliver held prompts)', action: 'resume', sessionId: id, considered: opts.considered, reason };
      print(decided(db, decision, () => {
        const ask = request && `[orchestrator S${id}] ${request}`;
        const alreadyHeld = !!ask && holdsExactRequest(held, id, request);
        const asks = [...held, ...(ask && !alreadyHeld ? [{ text: ask, state: 'pending' }] : [])];
        const fail = (err, what) => {
          if (!err.startFailed) return err;
          if (err.tabCreateFailed) return fromLaunch(err, `${what} S${id} failed: ${err.message}. ${tabCreateNote(id, err)}`);
          const retry = alreadyHeld
            ? needsBrief
              ? `Do not send the request again; relaunch S${id} with a continuation request to carry held work`
              : `Do not send the request again; resume S${id} without --request, or relaunch S${id} with a continuation request to carry held work`
            : `Retry resume S${id} ${ask ? 'with the same --request' : 'without --request'}, or relaunch S${id} for a new conversation`;
          return fromLaunch(err, `${what} S${id} failed: ${err.message}. ${err.confirmed && !err.routeChanged
            ? `${err.beforeStaging ? `${err.recovery}. ` : ''}Nothing changed: its conversation and held prompts are as they were. ${retry}.`
            : err.beforeStaging ? `${err.recovery}. Check status S${id} before routing again.` : uncertainNote(err)}`);
        };

        if (fresh) {
          // No conversation can exist yet: it never had a worker. Deliver the
          // held brief, or a new one when there is none.
          const prompts = held.length ? asks : brief(row, request, { context: priorContext(db, row, 'This continues the work of session') });
          let launched;
          try { launched = launch(db, file, row, { owner, resume: false, prompts, request }); } catch (err) { throw fail(err, 'starting'); }
          return launchResult(id, 'started', launched);
        }
        if (needsBrief) {
          // Start the same id fresh with an empty path slot for startup.
          // Keep the deleted path in the original snapshot for fencing and rollback.
          const restart = { ...row, transcript_path: null };
          let launched;
          try {
            launched = launch(db, file, restart, { before: row, owner, resume: false, request, prompts: brief(row, alreadyHeld ? 'Continue from the held messages below.' : request,
              { context: priorContext(db, row, 'This continues the work of session') }) });
          } catch (err) { throw fail(err, 'restarting'); }
          return launchResult(id, 'restarted', launched, { why: `its transcript ${row.transcript_path} is gone` });
        }
        // Reopen the conversation: Pi by its recorded file, Claude by its id
        // (where the transcript lives is Claude's to find).
        let launched;
        try {
          launched = launch(db, file, row, { owner, resume: true, prompts: asks, request });
        } catch (err) {
          const unknownPlace = err.startFailed && !err.tabCreateFailed && !err.tabClosed && !err.routeChanged && !row.transcript_path
            ? ' Its transcript location was never recorded; if Herdr confirms the pane is gone and the conversation was never written, relaunch it.' : '';
          const out = fail(err, 'resuming');
          out.message += unknownPlace;
          throw out;
        }
        return launchResult(id, 'resumed', launched);
      }), opts);
    });
  },

  // A new conversation for an open session, on the orchestrator's decision
  // (after a failed resume, or when the old one is not worth its context).
  relaunch(argv) {
    const opts = parseArgs(argv, ['json']);
    const id = sessionArg(opts);
    const request = required(opts, 'request');
    const reason = required(opts, 'reason');
    return withDb(opts, (db, file) => {
      const owner = requireOwner(db);
      let row = getRow(db, id);
      requireOpen(row, 'relaunching');
      requireSettled(file, row);
      row = clearForLaunch(db, row, owner);
      const previous = { native_session_id: row.native_session_id, transcript_path: row.transcript_path };
      // The new identity is committed with its tab, and only if a worker may have started.
      const replacement = { ...row, native_session_id: TRACKED.has(row.harness) ? crypto.randomUUID() : null, transcript_path: null };
      const previousText = `previous conversation ${previous.native_session_id || 'none'}` +
        `${previous.transcript_path ? ` at ${previous.transcript_path}` : ''}: ${reason}`;
      print(decided(db, { request, action: 'relaunch', sessionId: id, considered: opts.considered, reason }, () => {
        let launched;
        try {
          launched = launch(db, file, replacement, {
            before: row, owner, resume: false,
            prompts: brief(replacement, request, { context: priorContext(db, row, 'This continues the work of the earlier conversation of session') }),
            // Written with the new identity, so the old one is never unrecorded;
            // `relaunched` follows only once the new worker is placed.
            commitEvent: { kind: 'relaunch-staged', detail: previousText },
          });
        } catch (err) {
          if (err.workerStarted) logEvent(db, id, 'relaunched', previousText);
          if (!err.startFailed) throw err;
          if (err.tabCreateFailed) {
            logEvent(db, id, 'relaunch-failed', `did not stage a replacement for ${previousText} (${err.message})`);
            throw fromLaunch(err, `relaunching S${id} failed: ${err.message}. ${tabCreateNote(id, err)}`);
          }
          const kept = !err.confirmed && err.tabRecorded;
          const disposition = err.routeChanged ? 'left the current record unchanged; the' : kept ? 'kept the new conversation; the' : 'restored the';
          logEvent(db, id, 'relaunch-failed', `${disposition} ${previousText} (${err.message})`);
          throw fromLaunch(err, `relaunching S${id} failed: ${err.message}. ${err.confirmed && !err.routeChanged
            ? `${err.beforeStaging ? `${err.recovery}. ` : ''}Its previous conversation is still the recorded one.`
            : `${uncertainNote(err, 'the new agent')}${kept ? ' The previous conversation is in its events.' : ''}`}`);
        }
        logEvent(db, id, 'relaunched', previousText);
        return launchResult(id, 'relaunched', launched, { previous: previous.native_session_id });
      }), opts);
    });
  },

  // Resolve prompts whose delivery is unknown, after checking the worker's
  // conversation: --resend if it never arrived, --drop if it did.
  settle(argv) {
    const opts = parseArgs(argv, ['resend', 'drop', 'drop-probe', 'json']);
    const id = sessionArg(opts);
    if ([opts.resend, opts.drop, opts['drop-probe']].filter(Boolean).length !== 1) {
      throw usageError('pass exactly one of --resend or --drop, or use --drop-probe for an interrupted or unconfirmed status check');
    }
    return withDb(opts, (db, file) => {
      if (opts['drop-probe']) {
        const owner = requireOwner(db);
        const row = getRow(db, id);
        const probe = store.probeOf(row);
        if (!probe) throw new CliError(`S${id} has no status probe to discard`);
        const state = probeState(file, probe);
        if (state !== 'ended') throw new CliError(`S${id}: ${probeNote(file, row, probe, state)}`);
        store.transaction(db, () => {
          if (!store.sameOwner(store.getOwner(db), owner)) throw new CliError(ownerChanged, EXIT.lock);
          if (!store.dropProbe(db, getRow(db, id), probe.claim_id)) throw new CliError(`S${id}'s status probe changed; check status again`);
        }, 'settle-probe');
        store.removeProbeCaller(file, probe.probe.caller);
        logEvent(db, id, 'settled-probe', 'discarded only the status probe');
        return print({ session: `S${id}`, settled: 'status probe discarded; user prompts unchanged' }, opts);
      }
      const { count, status } = store.transaction(db, () => {
        requireOwner(db);
        const row = getRow(db, id);
        requireNoProbe(file, row);
        const count = store.settleUnknown(db, row, opts.resend);
        if (!count) throw new CliError(`S${id} has no prompt of unknown delivery`);
        return { count, status: row.status };
      }, 'settle');
      logEvent(db, id, opts.resend ? 'settled-resend' : 'settled-drop', `${count} prompt(s)`);
      const disposition = !opts.resend ? 'dropped as delivered' : status !== 'open' ? `held; S${id} is ${status}`
        : `held to resend: run deliver S${id}, or resume S${id} if its tab is gone (with --request if a new request is waiting)`;
      print({ session: `S${id}`, settled: `${count} prompt(s) ${disposition}` }, opts);
    });
  },

  // Send the prompts held while a new tab waited for the user or the worker.
  deliver(argv) {
    const opts = parseArgs(argv, ['json']);
    const id = sessionArg(opts);
    return withDb(opts, (db, file) => {
      const owner = requireOwner(db);
      const row = getRow(db, id);
      requireOpen(row, 'delivering to');
      requireSettled(file, row);
      if (!store.pendingOf(row).length) throw new CliError(`S${id} has no held prompt`);
      const pane = paneInfo(row.pane_id);
      if (!isLive(row, pane)) throw new CliError(`S${id} has no live worker; resume it to carry its held prompts. If its earlier pane still exists without a worker, ${manualClose}`);
      if (pane.agent_status !== 'idle' && pane.agent_status !== 'done') {
        throw new CliError(`S${id} is ${pane.agent_status}; the user has not finished answering its tab, or it is still working`);
      }
      const sent = deliverPending(db, row, owner);
      // Past this point a prompt may have arrived, so a failure is not "nothing happened".
      const partly = (message, outcome) => Object.assign(new CliError(message), { outcome });
      if (sent.verificationHold) throw partly(`S${id}: ${verificationNote(id, sent.verificationHold)}`, 'held');
      if (sent.blocked) throw partly(`S${id}: ${sent.error}; check status before routing again, and do not replay held prompts`, 'blocked');
      if (!sent.ok) {
        throw partly(`S${id}: ${sent.error}; ${sent.unknown
          ? `a prompt may or may not have arrived: check its tab, then settle S${id} --resend or --drop`
          : `${store.pendingOf(store.getSession(db, id)).length} prompt(s) still held, run deliver again once it settles`}`, sent.unknown ? 'unknown' : 'held');
      }
      try {
        store.updateSession(db, id, { last_active_at: store.now() });
      } catch (err) {
        process.stderr.write(`orchestrator: warning: S${id}'s activity time was not recorded (${err.message})\n`);
      }
      logEvent(db, id, 'delivered', row.pane_id);
      print({ session: `S${id}`, action: 'delivered', pane_id: row.pane_id }, opts);
    });
  },

  send(argv) {
    const opts = parseArgs(argv, ['json']);
    const id = sessionArg(opts);
    const request = required(opts, 'request');
    const reason = required(opts, 'reason');
    return withDb(opts, (db, file) => {
      const owner = requireOwner(db);
      const row = getRow(db, id);
      requireOpen(row, 'messaging');
      requireNoProbe(file, row);
      if (!isLive(row, paneInfo(row.pane_id))) throw new CliError(`S${id} has no live tab; use resume S${id} --request with this request, which carries it: nothing was kept`);
      requireSettled(file, row);
      if (store.pendingOf(row).length) throw new CliError(`S${id} still holds prompts; run deliver S${id} before sending more`);
      print(decided(db, { request, action: 'send', sessionId: id, considered: opts.considered, reason }, () => {
        const sent = deliverPending(db, row, owner, { text: `[orchestrator S${id}] ${request}` });
        if (sent.blocked) throw Object.assign(new CliError(`S${id}: ${sent.error}; check status before routing this request again`),
          { outcome: sent.submitted ? 'submitted-then-changed' : 'refused' });
        if (!sent.ok) {
          throw Object.assign(new CliError(`S${id}: ${sent.error}; ${sent.unknown
            ? `the request may or may not have arrived: check its tab, then settle S${id} --resend or --drop`
            : `the request is held: run deliver S${id} once the worker can take it, if the session is still open`}`), { outcome: sent.unknown ? 'unknown' : 'held' });
        }
        return { session: `S${id}`, action: 'sent', pane_id: row.pane_id };
      }), opts);
    });
  },

  status(argv) {
    const opts = parseArgs(argv, ['ask', 'json']);
    const id = sessionArg(opts);
    const wait = opts.ask ? Number(opts.timeout ?? PROMPT_WAIT_MS) : null;
    if (opts.ask) {
      if (!Number.isSafeInteger(wait) || wait <= 0) throw usageError('--timeout must be a positive integer in milliseconds');
      if (!Number.isSafeInteger(HERDR_TIMEOUT_MS) || HERDR_TIMEOUT_MS <= 0) {
        throw usageError('the local Herdr deadline (ORCHESTRATOR_HERDR_TIMEOUT_MS) must be a positive integer in milliseconds');
      }
      const maxWait = HERDR_TIMEOUT_MS - STATUS_TRANSPORT_MARGIN_MS;
      if (wait > maxWait) {
        throw usageError(`status --ask wait of ${wait} ms does not fit the local Herdr deadline (${HERDR_TIMEOUT_MS} ms): ` +
          `reserve ${STATUS_TRANSPORT_MARGIN_MS} ms for transport${maxWait > 0 ? `; use --timeout ${maxWait} or less` : ''}`);
      }
    }
    return withDb(opts, (db, file) => {
      let row = getRow(db, id);
      const owner = opts.ask ? requireOwner(db) : null;
      if (opts.ask) {
        requireOpen(row, 'asking for status from');
        requireNoProbe(file, row);
      }
      let pane = null;
      let paneLookupError;
      let paneState = row.pane_id ? 'unverified' : null;
      if (row.pane_id && process.env.HERDR_ENV === '1') {
        try {
          pane = paneInfo(row.pane_id);
          paneState = pane ? 'present' : 'gone';
        } catch (err) {
          if (opts.ask) throw err;
          paneLookupError = err.message;
        }
      }
      const live = isLive(row, pane);
      let liveState = live ? (pane.agent_status || 'live')
        : tabOnly(row) || (paneState && paneState !== 'gone') ? 'unknown' : 'closed';
      // --ask is a best-effort request: the summary below is whatever the record
      // holds afterwards, with its age, never a claim that the worker answered.
      let asked = null;
      if (opts.ask) {
        if (!live) {
          const { mismatch } = workerIdentity(row, pane);
          throw new CliError(`S${id} has no live worker${mismatch ? `: the pane reports a different ${mismatch}` : ''}; ` +
            'read status without --ask or check whether it can be resumed');
        }
        if (store.pendingOf(row).length) throw new CliError(`S${id} still holds prompts; deliver or settle them first`);
        if (pane.agent_status !== 'idle' && pane.agent_status !== 'done') {
          asked = `no: the worker is ${pane.agent_status}`;
        } else {
          const caller = store.startProbeCaller(file);
          let finished = false;
          try {
            const claim = store.claimPrompt(db, row, owner, { probe: { caller: caller.id, pid: process.pid, pane: row.pane_id },
              text: `[orchestrator S${id}] Status check from the user: update the record with ` +
                `\`${WORKER_REPORT} --summary "<what is done, what remains, anything blocking>"\`, then answer in two or three lines.` });
            if (!claim) asked = `no: ${routingConflict(db, row, owner)}`;
            else {
              const sent = submitClaim(db, claim, { wait, statusProbe: true });
              const observed = sent.settled ? sent.observed : undefined;
              // Once the probe was submitted, preflight isn't a wait observation.
              liveState = observed ?? 'unknown';
              paneState = observed ? 'present' : 'unverified';
              asked = !sent.settled ? 'check the record: the status probe claim changed'
                : sent.state === 'pending' ? `no: ${sent.error}`
                  : sent.state === 'unknown' ? `unconfirmed: ${sent.error}`
                    : observed === 'blocked' ? 'yes, but Herdr observed the worker blocked; assignment completion is not confirmed'
                      : `yes, Herdr observed the worker ${observed}`;
            }
            finished = true;
          } finally {
            caller.close();
            // A failed settlement may leave a sending claim. Keep its marker
            // so the next owner command can establish that the caller ended.
            if (finished) store.removeProbeCaller(file, caller.id);
          }
        }
        const current = getRow(db, id);
        // The result may settle its own claim across a route change, but
        // neither the wait nor preflight describes the newly recorded worker.
        if (!store.routingMatches(current, row)) {
          liveState = 'unknown';
          asked = `the recorded route changed while checking the worker; read status S${id} without --ask`;
          paneState = current.pane_id ? 'unverified' : null;
        }
        row = current;
      }
      const prompts = store.recentPrompts(db, id, 5);
      const events = store.recentEvents(db, id, 8);
      const decisions = store.recentDecisions(db, id, 3);
      const probe = store.probeOf(row);
      const c = { row, prompts, paneState, live: liveState, score: null, promptCount: store.promptCount(db, id) };
      if (opts.json) return print({ ...row, ...placementResult(c), asked,
        ...(paneLookupError ? { pane_lookup_error: paneLookupError } : {}),
        ...(probe ? { status_probe: probeNote(file, row, probe) } : {}), prompts, events, decisions }, opts);
      print([
        ...(asked ? [`asked: ${asked}`] : []),
        ...(paneLookupError ? [`pane lookup: ${paneLookupError}`] : []),
        `summary last reported: ${row.summary_at ? ago(row.summary_at) : 'never'}`,
        describe(c, file),
        prompts.length ? `  recent prompts:\n${prompts.map(p => `    ${ago(p.at)} (${p.source}): ${oneLine(p.text)}`).join('\n')}` : '',
        events.length ? `  events: ${events.map(e => `${e.kind} ${ago(e.at)}`).join(', ')}` : '',
        decisions.length ? `  decisions:\n${decisions.map(d => `    ${ago(d.at)} ${d.action} -> ${d.outcome ? oneLine(d.outcome, 160) : 'no outcome recorded'}`).join('\n')}` : '',
      ].filter(Boolean).join('\n'), opts);
    });
  },

  stop(argv) {
    const opts = parseArgs(argv, ['force', 'json']);
    const id = sessionArg(opts);
    return withDb(opts, db => {
      const owner = requireOwner(db);
      const row = getRow(db, id);
      if (row.status === 'resolved') {
        if (cleanupDeferred(row)) throw new CliError(`S${id}: cleanup deferred; ${cleanupNote(row)}`);
        return print({ session: `S${id}`, action: 'already closed' }, opts);
      }
      if (tabOnly(row)) throw new CliError(`S${id}: ${tabOnlyNote(row)}`);
      const pane = paneInfo(row.pane_id);
      const detached = !!pane?.agent && !isLive(row, pane);
      const gone = !!row.pane_id && !pane;
      const events = detached || gone ? [[detached ? 'tab-detached' : 'pane-gone', row.pane_id]] : [];
      if (!applyPlacement(db, row, events.length ? NO_PLACEMENT : null, events, 'stop-placement', { owner })) {
        throw new CliError(routingConflict(db, row, owner));
      }
      if (detached) return print({ session: `S${id}`, action: 'detached', note: 'its pane now runs another conversation and was left open' }, opts);
      if (!pane && (gone || !row.tab_id)) return print({ session: `S${id}`, action: 'already closed' }, opts);
      // Herdr 0.9.5 has no identity- and settlement-conditional close. --force
      // stays accepted for existing callers but cannot bypass that limitation.
      throw new CliError(`S${id}'s recorded pane ${row.pane_id} was not closed (even with --force); ${manualClose}`);
    });
  },

  resolve(argv) {
    const opts = parseArgs(argv, ['json']);
    const id = sessionArg(opts);
    return withDb(opts, db => {
      const row = store.transaction(db, () => {
        requireOwner(db);
        getRow(db, id);
        store.updateSession(db, id, { status: 'resolved', resolved_at: store.now() });
        return store.getSession(db, id);
      }, 'resolve');
      logEvent(db, id, 'resolved', opts.reason || 'orchestrator');
      print({ session: `S${id}`, status: 'resolved', ...cleanupResult(row) }, opts);
    });
  },

  reopen(argv) {
    const opts = parseArgs(argv, ['json']);
    const id = sessionArg(opts);
    return withDb(opts, db => {
      store.transaction(db, () => {
        requireOwner(db);
        getRow(db, id);
        store.updateSession(db, id, { status: 'open', resolved_at: null, ...NO_BINDING });
      }, 'reopen');
      logEvent(db, id, 'reopened', opts.reason || 'orchestrator');
      print({ session: `S${id}`, status: 'open' }, opts);
    });
  },

  // Called by the worker itself (ORCHESTRATOR_SESSION is set in its tab).
  report(argv) {
    const opts = parseArgs(argv, ['resolved', 'open', 'json']);
    const id = sessionArg(opts, { fromEnv: true });
    if (opts.resolved && opts.open) throw usageError('--resolved and --open are exclusive');
    return withDb(opts, (db, file) => {
      const row = getRow(db, id);
      const fields = {};
      if (opts.summary) Object.assign(fields, { summary: opts.summary.trim(), summary_at: store.now() });
      // What the worker waits on, for the watcher: a background review or
      // another PR (not a stall), or the owner (an event of its own).
      const waits = ['waiting', 'needs-owner'].filter(k => opts[k] !== undefined);
      for (const k of waits) if (!String(opts[k]).trim()) throw usageError(`--${k} needs a short reason`);
      if (opts.title) fields.title = opts.title.trim();
      if (opts.ticket) fields.ticket = opts.ticket.trim();
      if (opts.worktree !== undefined) fields.worktree = workerWorktree(db, opts.worktree);
      const finish = opts['finish-on-merge'];
      if (finish !== undefined) {
        if (opts.resolved || opts.open) throw usageError('--finish-on-merge, --resolved and --open are exclusive');
        if (!PR_URL.test(finish)) throw usageError('--finish-on-merge needs the final https://github.com/OWNER/REPO/pull/NUMBER');
        // The receipt names the work the merge finishes; later routed work keeps it open.
        Object.assign(fields, { completion_pr: finish, completion_claim: opts['prompt-claim'] ?? null, completion_bound_at: store.now() });
      }
      if (!Object.keys(fields).length && !opts.resolved && !opts.open && !waits.length) {
        throw usageError('nothing to report: pass --summary, --title, --ticket, --worktree, --finish-on-merge, --waiting, --needs-owner, --resolved, or --open');
      }
      // Check launch, held queue, and latest routed turn under the completion
      // lock. Save useful metadata even if the worker cannot complete yet.
      const { updated, deferred } = store.transaction(db, () => {
        const row = getRow(db, id);
        if (opts.resolved || opts.open || finish !== undefined) requireReportingLaunch(row);
        if (finish !== undefined && row.status !== 'open') throw new CliError(`S${id} is ${row.status}: only an open assignment binds a final PR`);
        // Binding the same PR again (with a newer receipt) keeps the original
        // binding time, so a merge in between still counts.
        if (finish !== undefined && row.completion_bound_at && row.completion_pr?.toLowerCase() === finish.toLowerCase()) {
          fields.completion_bound_at = row.completion_bound_at;
        }
        const deferred = (!!opts.resolved || finish !== undefined) && store.hasAdditionalWork(row, opts['prompt-claim']);
        if (opts.resolved && !deferred) Object.assign(fields, { status: 'resolved', resolved_at: store.now() });
        if (opts.open) Object.assign(fields, { status: 'open', resolved_at: null, ...NO_BINDING });
        store.updateSession(db, id, { ...fields, last_active_at: store.now() });
        if (row.parent_id && fields.ticket) store.recordTabTicket(db, id, fields.ticket);
        return { updated: store.getSession(db, id), deferred };
      }, 'report');
      const recorded = Object.keys(fields).filter(k => k !== 'summary_at');
      // The report event comes first: a later report without --waiting ends the wait.
      if (recorded.length || opts.resolved || opts.open) logEvent(db, id, 'report', recorded.join(','));
      for (const k of waits) logEvent(db, id, k, oneLine(opts[k], 300));
      recorded.push(...waits);
      print({ session: `S${id}`, status: updated.status, ...cleanupResult(updated), recorded: recorded.join(', '),
        ...(deferred ? { completion: 'deferred', note: `${finish !== undefined ? 'The binding is saved, but its merge would not resolve the session yet: ' : ''}` +
          'Work is held, delivery is unconfirmed, or the report does not cover the latest routed work. ' +
          'Do not replay it. After all work is accounted for and answered, report with the latest work receipt, or, if the receipt is unavailable, add `--needs-owner` to ask the orchestrator to verify and resolve.' } : {}),
      }, opts);
    });
  },

  reconcile(argv) {
    const opts = parseArgs(argv, ['json']);
    return withDb(opts, db => {
      const owner = requireOwner(db);
      print(reconcile(db, owner), opts);
    });
  },

  // A worker's recorder: the Claude hook (registered only through the settings
  // file the orchestrator passes its workers) and the Pi extension's detached
  // writer. Only opens an existing record and waits a bounded time; failures
  // never stop a worker.
  hook(argv) {
    const harness = argv[0];
    const file = process.env.ORCHESTRATOR_DB;
    const sessionId = process.env.ORCHESTRATOR_SESSION;
    if (!file || !sessionId || !HOOK_BUSY_MS[harness]) return;
    let event;
    try {
      const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
      if (harness === 'claude') {
        const kinds = { SessionStart: 'start', UserPromptSubmit: 'prompt', PreCompact: 'compact', Stop: 'stop', SessionEnd: 'end' };
        if (!kinds[payload.hook_event_name]) return;
        event = {
          launch: process.env.ORCHESTRATOR_LAUNCH,
          kind: kinds[payload.hook_event_name],
          nativeSessionId: payload.session_id,
          transcriptPath: payload.transcript_path,
          text: payload.prompt,
          detail: payload.source || payload.trigger || payload.reason || null,
        };
      } else {
        event = payload;
      }
    } catch { return; }
    try {
      const db = store.open(file, { create: false, busyTimeout: HOOK_BUSY_MS[harness] });
      if (!db) return;
      try { store.recordHookEvent(db, sessionId, event); } finally { db.close(); }
    } catch (err) {
      try {
        if (fs.statSync(path.dirname(file)).isDirectory()) {
          fs.appendFileSync(companion(file, '.hook.log'), `${store.now()} ${harness} ${event.kind}: ${err.message}\n`);
        }
      } catch { /* nowhere to note it; the session goes on */ }
    }
  },
};

const HELP = `Usage: orchestrator.js <command> [options]

Orchestrator (needs ownership; run inside Herdr):
  start                      own this project's orchestration, reconcile, list open sessions
  release                    give ownership up
  migrate-db                 move the record an install before 7.0.0 left behind to .brainfab/ (no live session)
  new --title T --request R --reason W [--intent I] [--persona P] [--ticket T] [--worker-name NAME]
      [--harness claude|pi|<herdr kind>] [--model M] [--effort E] [--cwd DIR|--worktree DIR] [--from S<id>] [--considered S1,S2]
  handoff new|resume|relaunch|send|deliver|status --ask ...   the same route, acknowledged at once (H<id>) and run
                             in a detached runner; the watcher reports how it ends
  recover-handoff H<id> --reason W [--force]   mark a handoff whose runner is gone interrupted; nothing is retried
  resume S<id> [--request R] --reason W [--considered ...]  reopen an open session's conversation in a new tab
  relaunch S<id> --request R --reason W [--considered ...]  give an open session a new conversation, seeded from the record
      An earlier pane without a verified worker may need manual cleanup before either command.
      For a legacy placement with a tab ID but no pane ID, run reconcile first.
  send S<id> --request R --reason W [--considered ...]      message a live session
  deliver S<id>              send prompts held while a tab waited for the user or the worker
  settle S<id> --resend|--drop   resolve work prompts whose delivery is unknown, after checking the worker
  settle S<id> --drop-probe     discard only an interrupted or unconfirmed status check after its Herdr call ends and you check the worker; never resend it
  stop S<id> [--force]       forget a missing or detached unresolved placement; never close a pane (even with --force)
      Verify the conversation and close only its pane manually in Herdr if wanted, then run reconcile.
  resolve S<id>              record completion without closing anything
  reopen S<id>               mark a session open again
  status S<id> [--ask [--timeout MS]]  show the record; --ask asks an idle worker for an update and waits for its turn (best effort)
  reconcile                  update recorded placements from Herdr without closing anything
      Clear a legacy tab-only placement only when Herdr confirms the exact recorded tab is gone.
  watch [--once] [--interval SECONDS] [--stall MINUTES] [--repo OWNER/NAME]
                             print a few lines only when a PR, worker, or held prompt changes; silent otherwise.
                             Exit 0 after an event (--once), 4 released or taken over, 5 replaced by a newer watcher

Anyone:
  find [--query TEXT] [--all] [--limit N]   rank sessions against a request
  history                    workers, their assignments (successors and delegated children), placements, handoffs
  report [S<id>] [--summary S] [--title T] [--ticket T] [--worktree DIR] [--waiting WHY] [--needs-owner WHAT]

Current worker launch in its original recorded pane only:
  handoff new --title T --request R --reason W [...]   delegate a child assignment, a worker of its own
  report [S<id>] --resolved|--open   record a status change; does not close anything
                                     completion defers while other work is held or unconfirmed
                                     keep --prompt-claim from the latest answered work message when reporting completion
  report [S<id>] --finish-on-merge URL [--prompt-claim C]   bind the GitHub PR whose merge finishes the assignment;
                                     start and reconcile resolve it once GitHub reports it merged and no later work is outstanding

Requires ${store.NODE_REQUIREMENT}.
Defaults: ${Object.entries(DEFAULTS).map(([h, d]) => `${h} ${[d.model || 'its own model', d.effort].join(' ')}`).join('; ')}; harness ${DEFAULT_HARNESS}.
new, resume, relaunch, deliver, and status --ask can wait minutes; give them a ten-minute tool timeout.
status --ask defaults to a ${PROMPT_WAIT_MS} ms Herdr wait. The wait must be a positive integer and leave ${STATUS_TRANSPORT_MARGIN_MS} ms for\ntransport within the local deadline (${DEFAULT_HERDR_TIMEOUT_MS} ms if ORCHESTRATOR_HERDR_TIMEOUT_MS is unset).
While a probe is running, read status without --ask; don't settle or repeat the probe.
A value of - reads it from stdin. --json prints JSON. --db overrides the record path.`;

function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const handler = commands[command];
  if (!handler) {
    process.stderr.write(`unknown command: ${command}\n\n${HELP}\n`);
    return EXIT.usage;
  }
  try {
    store.assertSupportedNode();
    handler(rest);
    return 0;
  } catch (err) {
    if (command === 'hook') return 0; // A hook never fails the worker's session.
    process.stderr.write(`orchestrator: ${err.message}\n`);
    return err.exitCode || EXIT.error;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main, parseArgs, score, tokens, tabLabel, harnessArgs, brief, claudeSettings, projectRoot, dbPath, claimedPromptText, EXIT };
