'use strict';

// The orchestrator's session record: one SQLite file per project, shared by the
// orchestrator CLI and the recorders in its workers (the Claude hook and the
// Pi extension's writer). Every writer goes through this module so the schema,
// the ownership rule, and the hook semantics live in one place.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');

const SCHEMA_VERSION = 8;
const PROMPT_LIMIT = 4000;
const ORCHESTRATOR_MARK = /\[orchestrator S\d+\]/;
const NODE_REQUIREMENT = 'Node 22.15+ on 22.x, 23.10+ on 23.x, or 24+ with node:sqlite enabled';

function assertSupportedNode() {
  // These are the first releases on each line that open SQLite URI filenames.
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 15) || (major === 23 && minor < 10)) {
    throw new Error(`${process.version} is unsupported; the orchestrator needs ${NODE_REQUIREMENT}`);
  }
}

function loadSqlite() {
  assertSupportedNode();
  // node:sqlite prints an ExperimentalWarning on load; it is noise in a hook.
  const emit = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
    if (type === 'ExperimentalWarning' && /sqlite/i.test(String((warning && warning.message) || warning))) return;
    return emit.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } catch {
    throw new Error(`node:sqlite is unavailable in ${process.version}; the orchestrator needs ${NODE_REQUIREMENT}`);
  } finally {
    process.emitWarning = emit;
  }
}

const SCHEMA = `
CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  intent TEXT NOT NULL,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'superseded')),
  harness TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  persona TEXT,
  ticket TEXT,
  native_session_id TEXT,
  transcript_path TEXT,
  cwd TEXT NOT NULL,
  tab_id TEXT,
  pane_id TEXT,
  agent_name TEXT,
  parent_id INTEGER REFERENCES sessions(id),
  started_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  resolved_at TEXT,
  compactions INTEGER NOT NULL DEFAULT 0,
  last_compacted_at TEXT,
  launches INTEGER NOT NULL DEFAULT 0,
  identity_seq INTEGER NOT NULL DEFAULT 0,
  launch_token TEXT,
  summary_at TEXT,
  pending TEXT
);
CREATE TABLE prompts (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('orchestrator', 'direct')),
  text TEXT NOT NULL
);
CREATE TABLE decisions (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  request TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('new', 'resume', 'send', 'relaunch')),
  session_id INTEGER REFERENCES sessions(id),
  considered TEXT,
  reason TEXT NOT NULL
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE owner (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pane_id TEXT NOT NULL,
  tab_id TEXT,
  workspace_id TEXT,
  agent_session TEXT,
  at TEXT NOT NULL
);
CREATE INDEX prompts_by_session ON prompts(session_id, id);
CREATE INDEX events_by_session ON events(session_id, id);
`;

// MIGRATIONS[v] takes a record from version v - 1 to v. Version 1 is the
// schema above; every later change is a step here, so a new record and an
// old one end at the same shape.
const MIGRATIONS = [null, SCHEMA, `
ALTER TABLE decisions ADD COLUMN outcome TEXT;
ALTER TABLE decisions ADD COLUMN outcome_at TEXT;
ALTER TABLE prompts ADD COLUMN seq INTEGER;
ALTER TABLE sessions ADD COLUMN succession INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN parent_generation INTEGER;
-- A child's claim still stands where its parent is still superseded; a parent
-- reopened or resolved before this version keeps no claim from that time.
UPDATE sessions SET parent_generation = 0
  WHERE parent_id IN (SELECT id FROM sessions WHERE status = 'superseded');
`, `
ALTER TABLE sessions ADD COLUMN worktree TEXT;
-- The project's own checkout, recorded by the orchestrator where it starts:
-- where the record is stored says nothing about it.
CREATE TABLE project (id INTEGER PRIMARY KEY CHECK (id = 1), root TEXT NOT NULL);
`, `
ALTER TABLE sessions ADD COLUMN launch_pane_id TEXT;
ALTER TABLE sessions ADD COLUMN routing_rev INTEGER NOT NULL DEFAULT 0;
-- Only a still-owned placement proves the original pane in older records.
-- Adoption never set agent_name; do not give an adopted pane this authority.
UPDATE sessions SET launch_pane_id = pane_id WHERE launch_token IS NOT NULL AND agent_name IS NOT NULL;
`, `
ALTER TABLE owner ADD COLUMN claim_id TEXT NOT NULL DEFAULT '';
UPDATE owner SET claim_id = lower(hex(randomblob(16)));
ALTER TABLE sessions ADD COLUMN pending_rev INTEGER NOT NULL DEFAULT 0;
`, `
ALTER TABLE sessions ADD COLUMN last_work_claim TEXT;
ALTER TABLE sessions ADD COLUMN work_receipt_required INTEGER NOT NULL DEFAULT 0;
-- A drained legacy queue tells us nothing about work already submitted.
UPDATE sessions SET work_receipt_required = 1 WHERE launches > 0 OR launch_token IS NOT NULL;
`, `
-- The one GitHub merge that finishes an assignment, the work receipt the
-- worker gave when it bound it, and when it bound it: an earlier merge never
-- counts. Reopening clears all three.
ALTER TABLE sessions ADD COLUMN completion_pr TEXT;
ALTER TABLE sessions ADD COLUMN completion_claim TEXT;
ALTER TABLE sessions ADD COLUMN completion_bound_at TEXT;
-- Each recorder event once: Pi numbers its events per recorder process, and
-- several processes can share one launch's tab.
CREATE TABLE recorder_receipts (session_id INTEGER NOT NULL, launch TEXT NOT NULL, recorder TEXT NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, launch, recorder, seq));
`, `
-- A worker is the line of work a fixed name follows across assignments: a
-- new --from successor keeps it, unrelated work starts another. A worker's
-- child (delegated_by) is a worker of its own, not a successor.
CREATE TABLE workers (id INTEGER PRIMARY KEY, fixed_name TEXT NOT NULL UNIQUE COLLATE NOCASE);
ALTER TABLE sessions ADD COLUMN worker_id INTEGER REFERENCES workers(id);
ALTER TABLE sessions ADD COLUMN delegated_by INTEGER REFERENCES sessions(id);
INSERT INTO workers (id, fixed_name) SELECT id, 'Worker ' || id FROM sessions WHERE parent_id IS NULL;
WITH RECURSIVE line(session, worker) AS (
  SELECT id, id FROM sessions WHERE parent_id IS NULL
  UNION ALL SELECT s.id, line.worker FROM sessions s JOIN line ON s.parent_id = line.session)
UPDATE sessions SET worker_id = (SELECT worker FROM line WHERE session = sessions.id);
-- Where each assignment's worker ran, kept after its tab is gone.
CREATE TABLE placement_history (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, pane_id TEXT NOT NULL, tab_id TEXT,
  recorded_at TEXT, released_at TEXT);
INSERT INTO placement_history (session_id, pane_id, tab_id) SELECT id, pane_id, tab_id FROM sessions WHERE pane_id IS NOT NULL;
CREATE TRIGGER placement_changed AFTER UPDATE OF pane_id, tab_id ON sessions
WHEN OLD.pane_id IS NOT NEW.pane_id OR OLD.tab_id IS NOT NEW.tab_id BEGIN
  UPDATE placement_history SET released_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE session_id = NEW.id AND released_at IS NULL;
  INSERT INTO placement_history (session_id, pane_id, tab_id, recorded_at)
    SELECT NEW.id, NEW.pane_id, NEW.tab_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE NEW.pane_id IS NOT NULL;
END;
-- A handoff is acknowledged at once and run by a detached runner. Its
-- parsed options (the request text) are dropped once the runner takes it;
-- owner_claim is the orchestrator claim it was queued under.
CREATE TABLE handoffs (id INTEGER PRIMARY KEY, action TEXT NOT NULL, state TEXT NOT NULL,
  delegated_by INTEGER REFERENCES sessions(id), session_id INTEGER REFERENCES sessions(id), decision_id INTEGER REFERENCES decisions(id),
  caller_pane TEXT NOT NULL, owner_claim TEXT, runner_pid INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, args TEXT, outcome TEXT);
CREATE UNIQUE INDEX one_active_handoff ON handoffs (session_id) WHERE state IN ('queued', 'running');
-- What the console reads (console/lib/collect/orchestrator.js): the lineage,
-- and the handoffs without their request text or outcome.
CREATE VIEW worker_history AS SELECT s.id AS session_id, s.worker_id, w.fixed_name, s.title AS current_name,
  s.parent_id AS predecessor_id, s.delegated_by FROM sessions s LEFT JOIN workers w ON w.id = s.worker_id;
CREATE VIEW handoff_history AS SELECT id, action, state, delegated_by, session_id, decision_id, created_at, updated_at FROM handoffs;
`];

const UPDATABLE = new Set([
  'title', 'intent', 'summary', 'status', 'model', 'effort', 'persona', 'ticket', 'native_session_id',
  'transcript_path', 'cwd', 'tab_id', 'pane_id', 'agent_name', 'last_active_at', 'resolved_at',
  'last_compacted_at', 'launches', 'identity_seq', 'launch_token', 'launch_pane_id', 'summary_at', 'pending', 'parent_generation', 'worktree',
  'completion_pr', 'completion_claim', 'completion_bound_at',
]);

const ROUTING_FIELDS = [
  'status', 'resolved_at', 'launches', 'launch_token', 'launch_pane_id', 'native_session_id',
  'pane_id', 'tab_id', 'agent_name', 'parent_generation',
];

const now = () => new Date().toISOString();

// Test seam: a named point a test can stop at, to force an interleaving with
// another writer. Nothing is registered outside the tests, so it is a no-op.
// The one point is `write-lock`, just before a write transaction takes the
// lock, so every read a writer makes before its lock comes before it. It is
// called with the transaction's site, so a test releases only at the write it
// means to race.
const probes = new Map();
const probe = (name, site) => { const fn = probes.get(name); if (fn) fn(site); };
const setProbe = (name, fn) => (fn ? probes.set(name, fn) : probes.delete(name));
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function retryBusy(fn, budgetMs) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!/locked|busy/i.test(err.message) || Date.now() >= deadline) throw err;
      sleep(25);
    }
  }
}

// `create: false` opens only an existing record (a worker's recorder never
// creates one); `busyTimeout` bounds how long a write waits for another writer.
function open(dbPath, { create = true, busyTimeout = 5000 } = {}) {
  if (!create && !fs.existsSync(dbPath)) return null;
  const { DatabaseSync } = loadSqlite();
  if (create) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${Number(busyTimeout)}; PRAGMA foreign_keys = ON;`);
    // Switching to WAL takes an exclusive lock that does not honour busy_timeout.
    retryBusy(() => db.exec('PRAGMA journal_mode = WAL'), busyTimeout);
    const version = () => db.prepare('PRAGMA user_version').get().user_version;
    if (version() < SCHEMA_VERSION) {
      transaction(db, () => {
        // Read again under the lock: another opener may have moved it on,
        // even past this version (a newer brainfab); then it is refused below.
        const current = version();
        if (current >= SCHEMA_VERSION) return;
        for (let v = current; v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v + 1]);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }, 'open');
    }
    if (version() > SCHEMA_VERSION) {
      throw new Error(`${dbPath} has schema ${version()}; this orchestrator knows ${SCHEMA_VERSION}. Update brainfab.`);
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function transaction(db, fn, site = null) {
  probe('write-lock', site);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

// Run inside the caller's transaction. A successor (parent_id) keeps its
// parent's worker; any other session gets a new worker, named fixed_name or
// `Worker <id>`.
function createSession(db, fields) {
  const at = now();
  let worker = fields.parent_id ? db.prepare('SELECT worker_id FROM sessions WHERE id = ?').get(fields.parent_id)?.worker_id : null;
  if (!worker) {
    worker = Number(db.prepare("INSERT INTO workers (fixed_name) VALUES (?)").run(fields.fixed_name || `pending ${randomUUID()}`).lastInsertRowid);
    if (!fields.fixed_name) db.prepare('UPDATE workers SET fixed_name = ? WHERE id = ?').run(`Worker ${worker}`, worker);
  }
  const row = db.prepare(`INSERT INTO sessions
    (title, intent, summary, status, harness, model, effort, persona, ticket, native_session_id, cwd, parent_id, started_at, last_active_at, worktree,
     worker_id, delegated_by)
    VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    fields.title, fields.intent, fields.summary ?? null, fields.harness, fields.model ?? null,
    fields.effort ?? null, fields.persona ?? null, fields.ticket ?? null, fields.native_session_id ?? null,
    fields.cwd, fields.parent_id ?? null, at, at, fields.worktree ?? null, worker, fields.delegated_by ?? null);
  return Number(row.lastInsertRowid);
}

const SESSION_ROW = 'SELECT s.*, w.fixed_name FROM sessions s LEFT JOIN workers w ON w.id = s.worker_id';

function getSession(db, id) {
  return db.prepare(`${SESSION_ROW} WHERE s.id = ?`).get(Number(id)) || null;
}

function listSessions(db) {
  return db.prepare(`${SESSION_ROW} ORDER BY s.last_active_at DESC`).all();
}

// Opening a session (a reopen, a worker's report --open, or a rolled-back
// supersession) starts a new succession in the same statement: sessions that
// superseded it before no longer count as its successors.
function updateSession(db, id, fields) {
  const keys = Object.keys(fields);
  for (const key of keys) if (!UPDATABLE.has(key)) throw new Error(`not an updatable session field: ${key}`);
  if (!keys.length) return;
  const sets = keys.map(k => `${k} = ?`);
  if (fields.status === 'open') sets.push('succession = succession + 1');
  const values = keys.map(k => fields[k] ?? null);
  if (keys.includes('pending')) sets.push('pending_rev = pending_rev + 1');
  if (keys.some(k => ROUTING_FIELDS.includes(k))) sets.push('routing_rev = routing_rev + 1');
  else if (keys.includes('transcript_path')) {
    // Startup may fill a missing path or just re-record it. Replacing an
    // established path is a routing change, even if it is later changed back.
    sets.push('routing_rev = routing_rev + (transcript_path IS NOT NULL AND transcript_path IS NOT ?)');
    values.push(fields.transcript_path ?? null);
  }
  db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values, Number(id));
}

function routingMatches(current, seen, { startup = false } = {}) {
  return !!current && current.routing_rev === seen.routing_rev && current.succession === seen.succession &&
    ROUTING_FIELDS.every(k => current[k] === seen[k]) &&
    (current.transcript_path === seen.transcript_path || (startup && seen.transcript_path === null));
}

const queueMatches = (current, seen) => current.pending_rev === seen.pending_rev && current.pending === seen.pending;

// Apply a Herdr observation under the lock, only on the original authority
// and route. Revisions also catch ABA (resolve/reopen, detach/adopt, queue
// changes). Startup bookkeeping alone need not invalidate a staged launch.
// Callbacks must be DB-only.
function withRoutingSnapshot(db, seen, site, apply, { owner, pending = false, startup = false } = {}) {
  return transaction(db, () => {
    const current = getSession(db, seen.id);
    if ((owner && !sameOwner(getOwner(db), owner)) || !routingMatches(current, seen, { startup }) ||
        (pending && !queueMatches(current, seen))) return null;
    return apply(current);
  }, site);
}

function addEvent(db, sessionId, kind, detail) {
  db.prepare('INSERT INTO events (session_id, at, kind, detail) VALUES (?, ?, ?, ?)')
    .run(Number(sessionId), now(), kind, detail == null ? null : String(detail));
}

// Written with the ticket update, not as best-effort launch history. Without
// this evidence a --from session's ticket may only be context from its source.
// Use the existing event table; assignment evidence needs no schema migration.
function recordTabTicket(db, id, ticket) {
  addEvent(db, id, 'tab-ticket-assigned', ticket);
}

function assignedTabTicket(db, row) {
  if (!row.ticket || !row.parent_id) return row.ticket;
  const assigned = db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND kind = 'tab-ticket-assigned' AND detail = ? LIMIT 1`)
    .get(row.id, row.ticket);
  return assigned ? row.ticket : null;
}

// A time the recorder stamped when the user typed, or now when it gave none.
function stampOf(at) {
  const ms = typeof at === 'string' ? Date.parse(at) : NaN;
  return Number.isNaN(ms) ? now() : new Date(ms).toISOString();
}

// `at` and `seq` are when, and in what order, the recorder saw the prompt.
// Pi's writers race, so the order they commit in is not the order typed.
function addPrompt(db, sessionId, text, { at, seq } = {}) {
  const body = String(text);
  const source = ORCHESTRATOR_MARK.test(body.slice(0, 400)) ? 'orchestrator' : 'direct';
  db.prepare('INSERT INTO prompts (session_id, at, seq, source, text) VALUES (?, ?, ?, ?, ?)')
    .run(Number(sessionId), stampOf(at), Number.isInteger(seq) ? seq : null, source,
      body.length > PROMPT_LIMIT ? `${body.slice(0, PROMPT_LIMIT)}…` : body);
  return source;
}

// A decision is the route chosen; its outcome, written once the route has
// run, is what happened. A retry is a new decision with its own outcome.
function addDecision(db, { request, action, sessionId, considered, reason }) {
  return Number(db.prepare('INSERT INTO decisions (at, request, action, session_id, considered, reason) VALUES (?, ?, ?, ?, ?, ?)')
    .run(now(), request, action, sessionId == null ? null : Number(sessionId), considered || null, reason).lastInsertRowid);
}

function setOutcome(db, decisionId, outcome) {
  db.prepare('UPDATE decisions SET outcome = ?, outcome_at = ? WHERE id = ?').run(String(outcome), now(), Number(decisionId));
}

// Whether a session other than `exceptId` superseded `parent` in its current
// succession and has, or may have, a worker (launches or a recorded tab). A
// claim whose own launch was rolled back has neither. Both are routing state.
function otherSuccessor(db, parent, exceptId) {
  return !!db.prepare('SELECT 1 FROM sessions WHERE parent_id = ? AND id != ? AND parent_generation = ? AND (launches > 0 OR pane_id IS NOT NULL) LIMIT 1')
    .get(Number(parent.id), Number(exceptId), Number(parent.succession));
}

function recentDecisions(db, sessionId, limit = 3) {
  return db.prepare('SELECT * FROM decisions WHERE session_id = ? ORDER BY id DESC LIMIT ?')
    .all(Number(sessionId), limit).reverse();
}

const PROMPT_ORDER = 'at DESC, COALESCE(seq, 0) DESC, id DESC';

function recentPrompts(db, sessionId, limit = 5) {
  return db.prepare(`SELECT * FROM prompts WHERE session_id = ? ORDER BY ${PROMPT_ORDER} LIMIT ?`)
    .all(Number(sessionId), limit).reverse();
}

function promptCount(db, sessionId) {
  return db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE session_id = ?').get(Number(sessionId)).n;
}

function recentEvents(db, sessionId, limit = 10) {
  return db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?')
    .all(Number(sessionId), limit).reverse();
}

// ─── Held prompts ───────────────────────────────────────────────────────────
// A worker's prompts are written here before they are sent, and each is
// removed once the agent accepted it. An entry is `pending` (known not sent)
// or `unknown` (its submission was interrupted, so it may or may not have
// reached the worker). An unknown entry is never resent or dropped on its
// own; the orchestrator settles it. `sending` is written just before a
// submission, so ordinary work found in that state is unknown. A status
// probe is not work: its own claim records the waiting caller, and the
// orchestrator can abandon it separately without touching user prompts.

// Each status caller holds a non-expiring SQLite write lock on its own local
// companion file, not on the session record. The kernel releases it even on
// SIGKILL. A PID recycled by the OS cannot inherit it.
function probeCallerFile(record, caller) {
  if (typeof caller !== 'string' || !/^[a-f0-9-]{36}$/.test(caller)) throw new Error('invalid status probe caller identity');
  return `${fs.realpathSync(record)}.probe-${caller}`;
}

function startProbeCaller(record) {
  const id = randomUUID();
  const file = probeCallerFile(record, id);
  const { DatabaseSync } = loadSqlite();
  fs.closeSync(fs.openSync(file, 'wx', 0o600));
  let lock;
  try {
    lock = new DatabaseSync(file);
    lock.exec('BEGIN IMMEDIATE');
  } catch (err) {
    lock?.close();
    removeProbeCaller(record, id);
    throw err;
  }
  return { id, close: () => lock.close() };
}

function probeCallerState(record, caller) {
  let lock;
  try {
    const file = pathToFileURL(probeCallerFile(record, caller));
    // Use SQLite's atomic read/write, no-create open, not an existence check
    // followed by a create-capable open. A missing marker proves nothing.
    file.searchParams.set('mode', 'rw');
    const { DatabaseSync } = loadSqlite();
    lock = new DatabaseSync(file.href);
    lock.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
    return 'ended';
  } catch (err) {
    return err.errcode === 5 ? 'active' : 'unverified'; // SQLITE_BUSY
  } finally {
    lock?.close();
  }
}

function removeProbeCaller(record, caller) {
  if (!caller) return;
  try { fs.rmSync(probeCallerFile(record, caller), { force: true }); } catch { /* cleanup only */ }
}

function queueOf(row) {
  try { return row?.pending ? JSON.parse(row.pending) : []; } catch { return []; }
}

const probeOf = row => queueOf(row).find(e => e.probe);

function pendingOf(row) {
  return queueOf(row).filter(e => !e.probe).map(({ text, state, request }) => ({
    text, state: state === 'pending' ? 'pending' : 'unknown', ...(request !== undefined ? { request } : {}),
  }));
}

// Persona setup stays in the queue until settlement, but it is not an
// assignment and has no receipt in the worker's prompt, just like a probe.
// The launch command a worker opens with. FAC-102: a record written before 7.0.0 holds it as /brain.
const isLaunchCommand = text => /^\/brain(?:fab)? /.test(text);
const isWorkTurn = entry => !entry.probe && !isLaunchCommand(entry.text);

// Called under the report write lock. A report may cover the matching
// sending turn, but never a held tail or an uncertain submission. Once the
// queue drains, compare against the latest submitted turn instead. Missing
// receipts are compatible only when there is no ambiguity about the turn.
function hasAdditionalWork(row, promptClaim) {
  const queued = queueOf(row).filter(e => !e.probe);
  if (queued.length) {
    const [head] = queued;
    return !(queued.length === 1 && isWorkTurn(head) && head.state === 'sending' && promptClaim && head.claim_id === promptClaim);
  }
  return promptClaim === undefined ? Boolean(row.work_receipt_required) : promptClaim !== row.last_work_claim;
}

// Called only within the queue settlement transaction. This is submission
// evidence, not completion evidence; keep it across queue removal and route
// changes. After more than one possible turn, omission cannot identify one.
function rememberSubmittedWork(db, id, claimId) {
  db.prepare(`UPDATE sessions SET last_work_claim = ?,
    work_receipt_required = work_receipt_required OR last_work_claim IS NOT NULL OR ? IS NULL WHERE id = ?`)
    .run(claimId, claimId, id);
}

function setPending(db, id, entries) {
  updateSession(db, id, { pending: entries.length ? JSON.stringify(entries) : null });
}

// One claim authorizes exactly one RPC. A new request enters an empty queue
// and is claimed in the same write; held work must still be the expected queue.
function claimPrompt(db, seen, owner, { text, startup, probe } = {}) {
  if (!owner) return null;
  const claimId = randomUUID();
  return withRoutingSnapshot(db, seen, 'prompt-claim', row => {
    if (row.status !== 'open' || !row.pane_id) return null;
    const entries = queueOf(row);
    if (text !== undefined) {
      if (row.pending !== null) return null;
      entries.push({ text, state: 'pending', ...(probe ? { probe } : {}) });
    }
    if (!entries.length || entries.some(e => e.state !== 'pending')) return null;
    const [head, ...tail] = entries;
    setPending(db, row.id, [{ ...head, state: 'sending', claim_id: claimId }, ...tail]);
    return { id: claimId, text: head.text, request: head.request, more: tail.length > 0, queue: getSession(db, row.id) };
  }, { owner, pending: true, startup });
}

// No re-authorization: a claim that won may finish after completion or release.
// Change only its entry, even on a new route or after a manual settlement.
// Continue the batch only if no one changed the queue in the meantime.
function finishPrompt(db, claim, state) {
  return transaction(db, () => {
    const row = getSession(db, claim.queue.id);
    const entries = queueOf(row);
    const index = entries.findIndex(e => e.state === 'sending' && e.claim_id === claim.id);
    if (index < 0) return { settled: false };
    const { claim_id, ...entry } = entries[index];
    // Retain uncertain receipts for settlement, not for replay or completion.
    entries.splice(index, 1, ...(state ? [{ ...entry, state, ...(state === 'unknown' || entry.probe ? { claim_id } : {}) }] : []));
    if (!state && isWorkTurn(entry)) rememberSubmittedWork(db, row.id, claim_id);
    setPending(db, row.id, entries);
    const { pending, pending_rev } = getSession(db, row.id);
    return { settled: true, next: queueMatches(row, claim.queue) ? { pending, pending_rev } : null };
  }, 'prompt-finish');
}

// Called under the settle lock. Do not reinterpret a status probe as work,
// and do not strip metadata from any entry this operation didn't settle.
function settleUnknown(db, row, resend) {
  let count = 0;
  const entries = queueOf(row).flatMap(e => {
    if (e.probe || e.state === 'pending') return [e];
    count++;
    const { claim_id, ...work } = e;
    // --drop means the owner confirmed delivery, not that the worker answered.
    // An older record may have lost the receipt; do not let an older one win.
    if (!resend && isWorkTurn(e)) rememberSubmittedWork(db, row.id, claim_id ?? null);
    return resend ? [{ ...work, state: 'pending' }] : [];
  });
  if (count) setPending(db, row.id, entries);
  return count;
}

function dropProbe(db, row, claimId) {
  const entries = queueOf(row);
  const kept = entries.filter(e => !e.probe || e.claim_id !== claimId);
  if (kept.length === entries.length) return false;
  setPending(db, row.id, kept);
  return true;
}

// ─── Ownership: one orchestrator per project ────────────────────────────────

function getOwner(db) {
  return db.prepare('SELECT * FROM owner WHERE id = 1').get() || null;
}

const sameOwner = (a, b) => (!a && !b) || (!!a && !!b && a.pane_id === b.pane_id && a.claim_id === b.claim_id);

// Judge the current holder outside the write transaction (that takes Herdr
// calls), then replace it inside one only if the holder is still the one that
// was judged. Contenders are serialized, and exactly one wins; `changed` asks
// the caller to judge again.
function claimOwner(db, me, holderAlive) {
  const seen = getOwner(db);
  const alive = !!seen && seen.pane_id !== me.pane_id && holderAlive(seen);
  return transaction(db, () => {
    const held = getOwner(db);
    if (!sameOwner(held, seen)) return { claimed: false, held, changed: true };
    if (alive) return { claimed: false, held };
    if (held && ['pane_id', 'tab_id', 'workspace_id', 'agent_session'].every(key => held[key] === (me[key] ?? null))) {
      return { claimed: true, tookOver: false, held, owner: held };
    }
    db.prepare(`INSERT INTO owner (id, pane_id, tab_id, workspace_id, agent_session, at, claim_id) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET pane_id = excluded.pane_id, tab_id = excluded.tab_id,
      workspace_id = excluded.workspace_id, agent_session = excluded.agent_session, at = excluded.at, claim_id = excluded.claim_id`)
      .run(me.pane_id, me.tab_id ?? null, me.workspace_id ?? null, me.agent_session ?? null, now(), randomUUID());
    return { claimed: true, tookOver: !!held && held.pane_id !== me.pane_id, owner: getOwner(db) };
  }, 'claim');
}

function setProjectRoot(db, root) {
  db.prepare('INSERT INTO project (id, root) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET root = excluded.root').run(String(root));
}

function getProjectRoot(db) {
  const row = db.prepare('SELECT root FROM project WHERE id = 1').get();
  return row ? row.root : null;
}

function releaseOwner(db, owner) {
  return db.prepare('DELETE FROM owner WHERE id = 1 AND pane_id = ? AND claim_id = ?').run(owner.pane_id, owner.claim_id).changes > 0;
}

// ─── Recorder events ────────────────────────────────────────────────────────

// One harness event from a worker the orchestrator launched. `kind` is one of
// start, prompt, compact, stop, end; the Claude hook and the Pi extension map
// their native events onto these.
//
// Identity and compactions are fenced: an event from another launch than the
// session's current one (`launch`, a token never reused, so a failed launch's
// late writer cannot pass for its retry), or a start older than the last one
// applied (`seq`, from Pi's independent writers), does not change them. Prompts are
// kept, as what the user said; an event a recorder process sends again for the
// current launch (same recorder id and sequence) is applied once.
function recordHookEvent(db, sessionId, event) {
  return transaction(db, () => {
    const row = getSession(db, sessionId);
    if (!row) return false;
    const at = now();
    const current = event.launch == null || String(event.launch) === String(row.launch_token);
    // A replayed event of this launch and recorder process is recorded once.
    // Events without a launch, recorder id and sequence cannot be told apart by
    // text or time, so they are kept.
    const seq = Number(event.seq);
    if (event.launch != null && current && typeof event.recorder === 'string' && event.recorder && Number.isSafeInteger(seq) && seq > 0 &&
        !db.prepare('INSERT OR IGNORE INTO recorder_receipts VALUES (?, ?, ?, ?)').run(row.id, String(event.launch), event.recorder, seq).changes) {
      return false;
    }
    switch (event.kind) {
      case 'start': {
        const seq = event.seq == null ? null : Number(event.seq);
        if (!current || (seq !== null && seq <= row.identity_seq)) {
          addEvent(db, row.id, 'stale-start-ignored', `launch ${event.launch ?? '?'} seq ${seq ?? '-'}`);
          break;
        }
        const identity = {};
        if (event.nativeSessionId && event.nativeSessionId !== row.native_session_id) {
          if (row.native_session_id) addEvent(db, row.id, 'native-session-changed', `${row.native_session_id} -> ${event.nativeSessionId}`);
          // If the conversation switched, its old path no longer identifies it.
          Object.assign(identity, { native_session_id: event.nativeSessionId, transcript_path: null });
        }
        if (event.transcriptPath) identity.transcript_path = event.transcriptPath;
        if (seq !== null) identity.identity_seq = seq;
        updateSession(db, row.id, identity);
        addEvent(db, row.id, 'start', event.detail);
        break;
      }
      case 'prompt':
        if (event.text) addPrompt(db, row.id, event.text, { at: event.at, seq: event.seq == null ? undefined : Number(event.seq) });
        break;
      case 'compact':
        if (!current) break;
        db.prepare('UPDATE sessions SET compactions = compactions + 1, last_compacted_at = ? WHERE id = ?').run(at, row.id);
        addEvent(db, row.id, 'compact', event.detail);
        break;
      case 'stop':
        break;
      case 'end':
        addEvent(db, row.id, 'end', event.detail);
        break;
      default:
        throw new Error(`unknown hook event kind: ${event.kind}`);
    }
    updateSession(db, row.id, { last_active_at: at });
    return true;
  }, 'hook');
}

module.exports = {
  isLaunchCommand,
  loadSqlite, open, transaction, now, createSession, getSession, listSessions, updateSession, withRoutingSnapshot, routingMatches, queueMatches,
  addEvent, recordTabTicket, assignedTabTicket, addPrompt, addDecision, setOutcome, recentDecisions, otherSuccessor,
  recentPrompts, promptCount, recentEvents, recordHookEvent,
  NODE_REQUIREMENT, assertSupportedNode,
  pendingOf, probeOf, hasAdditionalWork, setPending, claimPrompt, finishPrompt, settleUnknown, dropProbe, startProbeCaller, probeCallerState, removeProbeCaller,
  getOwner, sameOwner, claimOwner, releaseOwner,
  setProjectRoot, getProjectRoot, SCHEMA_VERSION, MIGRATIONS, setProbe,
};
