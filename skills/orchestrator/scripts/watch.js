'use strict';

// `orch watch`: the orchestrator's quiet watcher. It polls the record, Herdr and
// GitHub, and prints a line only when something the orchestrator acts on has
// changed. Nothing changed means no output, so no wake and no model call.
// The last snapshot is kept beside the record, so a watcher re-armed after
// each wake (`--once`, Claude) or restarted (Pi) continues where it left off.

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const store = require('./store.js');

const MINUTE = 60_000;
const MAX_LINES = 8;
const oneLine = (text, max) => {
  const s = String(text ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

// `owner/name` from the checkout's origin, so every gh call names it.
function repoOf(root) {
  try {
    const url = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
    const m = url.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/);
    return m ? m[1] : null;
  } catch { return null; }
}

// Each source returns null when it cannot be read this poll; the previous
// snapshot of that source then stands and nothing is reported from it.
// PRs: the open ones (artifact-sync PRs left out), and for each PR seen open
// before that is no longer listed, its final state. A lookup that fails
// leaves that PR open in the snapshot, to be looked up again next poll.
const sources = {
  prs(repo, wasOpen = [], bin = process.env.ORCHESTRATOR_GH || 'gh') {
    if (!repo) return null;
    const gh = args => JSON.parse(execFileSync(bin, [...args, '--repo', repo],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }));
    let listed;
    try { listed = gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,title,headRefName']); } catch { return null; }
    const open = Object.fromEntries(listed.filter(p => !/-artifacts$/.test(p.headRefName || '')).map(p => [p.number, { title: p.title }]));
    const ended = {};
    for (const n of wasOpen) {
      if (open[n]) continue;
      try {
        const pr = gh(['pr', 'view', String(n), '--json', 'state,title']);
        if (pr.state !== 'OPEN') ended[n] = { state: pr.state, title: pr.title };
      } catch { /* looked up again next poll */ }
    }
    return { open, ended };
  },
  agents(bin = process.env.ORCHESTRATOR_HERDR || 'herdr') {
    try {
      const out = JSON.parse(execFileSync(bin, ['agent', 'list'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }));
      const agents = (out.result ?? out).agents;
      return Array.isArray(agents) ? Object.fromEntries(agents.map(a => [a.pane_id, a.agent_status])) : null;
    } catch { return null; }
  },
};

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function readRecord(file) {
  const db = store.open(file, { create: false, busyTimeout: 2000 });
  if (!db) return null;
  try {
    const last = (id, kinds) => db.prepare(`SELECT MAX(id) AS id FROM events WHERE session_id = ? AND kind IN (${kinds.map(() => '?').join(',')})`)
      .get(id, ...kinds).id || 0;
    const sessions = db.prepare('SELECT id, status, title, ticket, pane_id, pending, last_active_at, delegated_by FROM sessions').all().map(r => {
      const waitingId = last(r.id, ['waiting', 'needs-owner']);
      const waiting = waitingId > last(r.id, ['report']) && db.prepare('SELECT at FROM events WHERE id = ?').get(waitingId)?.at;
      const prompt = db.prepare('SELECT MAX(at) AS at FROM prompts WHERE session_id = ?').get(r.id).at;
      // The orchestrator's own `resolve` logs 'resolved', and its start or
      // reconcile resolving a bound merge logs 'merge-verified'; a worker's logs 'report'.
      // A reopen ends the earlier attribution, so a worker's resolve whose
      // report event is not yet written still counts as the worker's.
      const byOrchestrator = last(r.id, ['resolved', 'merge-verified']) > last(r.id, ['report', 'reopened']);
      return { ...r, held: store.pendingOf(r).length, byOrchestrator, waiting: waiting && (!prompt || prompt < waiting) ? waiting : null };
    });
    const asks = db.prepare("SELECT id, session_id, detail FROM events WHERE kind = 'needs-owner' ORDER BY id").all();
    // The latest handoffs. An unfinished one whose runner process is gone, or
    // a queued one whose runner never recorded itself within a minute, is dead.
    // A runner that ends between the read and the pid probe is read again.
    const read = () => db.prepare('SELECT id, action, state, session_id, delegated_by, runner_pid, outcome, created_at FROM handoffs ORDER BY id DESC LIMIT 200').all();
    const stale = h => ['queued', 'running'].includes(h.state) &&
      (h.runner_pid ? !alive(h.runner_pid) : h.state === 'running' || Date.now() - Date.parse(h.created_at) > MINUTE);
    let handoffs = read();
    if (handoffs.some(stale)) handoffs = read();
    handoffs = handoffs.map(h => ({ ...h, dead: stale(h) }));
    return { owner: store.getOwner(db), root: store.getProjectRoot(db), sessions, asks, handoffs };
  } finally { db.close(); }
}

// One poll: compare what is seen now with the previous snapshot. Returns the
// lines to print and the snapshot to keep. A first poll only takes a baseline.
function diff(prev, seen, now, { stallMs }) {
  const lines = [];
  const next = { prs: prev.prs ?? null, sessions: {}, lastAsk: prev.lastAsk ?? 0, down: { ...prev.down }, noRepo: !seen.repo };
  const baseline = !prev.sessions;
  if (seen.prs) {
    const top = prev.prs?.top ?? 0;
    const stillOpen = Object.fromEntries(Object.entries(prev.prs?.open ?? {}).filter(([n]) => !seen.prs.ended[n]));
    next.prs = { open: { ...stillOpen, ...seen.prs.open }, top: Math.max(top, ...Object.keys(seen.prs.open).map(Number)) };
    if (prev.prs) {
      for (const [n, pr] of Object.entries(seen.prs.open)) if (Number(n) > top) lines.push(`PR #${n} opened: ${oneLine(pr.title, 90)}`);
      for (const [n, pr] of Object.entries(seen.prs.ended)) lines.push(`PR #${n} ${pr.state.toLowerCase()}: ${oneLine(pr.title, 90)}`);
    }
  }
  if (!seen.repo && !prev.noRepo) lines.push('watch: no GitHub repository for this checkout; PR events are off (pass --repo OWNER/NAME)');
  const names = new Map(seen.record.sessions.map(r => [r.id, `S${r.id}${r.ticket ? ` ${oneLine(r.ticket, 20)}` : ''}`]));
  for (const r of seen.record.sessions) {
    const was = prev.sessions?.[r.id] ?? {};
    const name = names.get(r.id);
    const agent = seen.agents ? (r.pane_id ? seen.agents[r.pane_id] ?? 'gone' : 'gone') : was.agent;
    const idleFor = r.last_active_at ? now - Date.parse(r.last_active_at) : 0;
    const settled = ['idle', 'done'].includes(agent);
    const s = {
      status: r.status, agent,
      // Counted only while the worker could take the prompt, so a launch or a
      // busy worker is not news, and each time it settles again it is.
      held: r.held > 0 && r.status === 'open' && settled ? Math.min((was.held || 0) + 1, 3) : 0,
      // Waiting (on a background review, another PR, or the owner) is not a stall.
      stalled: r.status === 'open' && settled && !r.waiting && idleFor >= stallMs,
    };
    next.sessions[r.id] = s;
    if (!baseline && !prev.sessions[r.id] && r.delegated_by) lines.push(`${name} delegated by S${r.delegated_by}: ${oneLine(r.title, 80)}`);
    if (baseline || !prev.sessions[r.id]) continue;
    if (was.status === 'open' && r.status === 'resolved' && !r.byOrchestrator) lines.push(`${name} resolved: ${oneLine(r.title, 80)}`);
    if (r.status !== 'open') continue;
    if (agent === 'blocked' && was.agent !== 'blocked') lines.push(`${name} is blocked on a prompt in its tab`);
    // `stop` clears the placement, so a placed session whose agent vanished was not stopped.
    if (agent === 'gone' && r.pane_id && was.agent && was.agent !== 'gone') lines.push(`${name}: its tab closed or its agent exited`);
    // Held on two settled polls in a row: not the moment before a delivery.
    if (s.held === 2) lines.push(`${name} holds ${r.held} undelivered prompt(s): see status S${r.id}`);
    if (s.stalled && !was.stalled) lines.push(`${name} stalled: idle ${Math.round(idleFor / MINUTE)}m`);
  }
  // How each handoff ended, once; a runner that died is reported once too.
  next.handoffs = {};
  for (const h of seen.record.handoffs ?? []) {
    const state = h.dead ? 'dead' : h.state;
    next.handoffs[h.id] = state;
    const was = prev.handoffs?.[h.id];
    if (baseline || was === state || ['queued', 'running'].includes(state)) continue;
    const what = `H${h.id} (${h.action}${h.session_id ? ` S${h.session_id}` : ''}${h.delegated_by ? `, from S${h.delegated_by}` : ''})`;
    const check = h.session_id ? `status S${h.session_id}` : 'history';
    if (state === 'dead') lines.push(`handoff ${what}: its runner exited without finishing; check ${check}, then recover-handoff H${h.id}`);
    else lines.push(`handoff ${what} ${state}${h.outcome ? `: ${oneLine(h.outcome, 160)}` : ''}${state === 'delivered' ? '' : `; read ${check} and orch history (its full reason) before routing again`}`);
  }
  for (const a of seen.record.asks) {
    if (a.id <= next.lastAsk) continue;
    if (!baseline) lines.push(`${names.get(a.session_id) ?? `S${a.session_id}`} needs the owner: ${oneLine(a.detail, 200)}`);
    next.lastAsk = a.id;
  }
  for (const [source, label] of [['prs', 'GitHub'], ['agents', 'Herdr']]) {
    if (seen[source] !== null || (source === 'prs' && !seen.repo)) { delete next.down[source]; continue; }
    const since = next.down[source]?.since ?? now;
    const told = next.down[source]?.told || false;
    next.down[source] = { since, told: told || now - since >= 10 * MINUTE };
    if (!told && next.down[source].told) lines.push(`watch: ${label} unreachable for 10m; its events resume when it answers`);
  }
  if (lines.length > MAX_LINES) lines.splice(MAX_LINES - 1, Infinity, `…and ${lines.length - MAX_LINES + 1} more: orch find, and orch history for handoffs`);
  return { lines, next };
}

const stateFile = file => `${file}.watch.json`;
function load(file) {
  try { return JSON.parse(fs.readFileSync(stateFile(file), 'utf8')); } catch { return {}; }
}
function save(file, state) {
  const tmp = `${stateFile(file)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, stateFile(file));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Runs until the project is released, another watcher takes over, or (with
// once) the first poll that has something to say. Only one watcher runs per
// record: a newer one takes over and the older stops at its next poll. `out` gets each event's lines.
async function run(file, { pane, repo, once = false, intervalMs = 30_000, stallMs = 20 * MINUTE, out = text => process.stdout.write(`${text}\n`) }) {
  const token = randomUUID();
  save(file, { ...load(file), token });
  for (;;) {
    // Herdr before the record: a `stop` between the two reads then shows its
    // cleared placement, never a placed session whose agent vanished.
    const agents = sources.agents();
    let record;
    try { record = readRecord(file); } catch { record = undefined; }
    // Released or taken over: stop without a word.
    if (record === null || (record && record.owner?.pane_id !== pane)) return 'released';
    const state = load(file);
    if (record) {
      const r = repo || (state.repo ??= repoOf(record.root));
      const prev = state.snapshot ?? {};
      const prs = sources.prs(r, Object.keys(prev.prs?.open ?? {}));
      const { lines, next } = diff(prev, { record, repo: r, prs, agents }, Date.now(), { stallMs });
      if (load(file).token !== token) return 'replaced';
      save(file, { token, repo: state.repo, snapshot: next });
      if (lines.length) {
        out(lines.join('\n'));
        if (once) return 'event';
      }
    }
    await sleep(intervalMs);
  }
}

module.exports = { run, diff, readRecord, repoOf, sources, stateFile };
