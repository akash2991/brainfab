'use strict';

// The quiet watcher (`orchestrator.js watch`): silent when nothing changed,
// a few lines when something did, and it stops when the project is released.

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPTS = path.join(__dirname, '..', 'skills', 'orchestrator', 'scripts');
const CLI = path.join(SCRIPTS, 'orchestrator.js');
const store = require(path.join(SCRIPTS, 'store.js'));
const { diff } = require(path.join(SCRIPTS, 'watch.js'));

const MIN = 60_000;
const NOW = Date.parse('2026-12-24T12:00:00Z');
const ago = m => new Date(NOW - m * MIN).toISOString();
const session = (id, extra = {}) => ({ id, status: 'open', title: `work ${id}`, ticket: `FAC-${id}`, pane_id: `p${id}`,
  held: 0, waiting: null, last_active_at: ago(1), ...extra });
const seen = ({ sessions = [], asks = [], handoffs = [], open = {}, ended = {}, agents = {}, repo = 'o/r' } = {}) =>
  ({ record: { sessions, asks, handoffs }, repo, prs: repo ? { open, ended } : null, agents });
const pr = title => ({ title });
const step = (prev, s, now = NOW) => diff(prev, s, now, { stallMs: 20 * MIN });

test('the first poll takes a baseline and says nothing', () => {
  const { lines } = step({}, seen({ sessions: [session(1, { held: 2 })], asks: [{ id: 5, session_id: 1, detail: 'old ask' }],
    open: { 7: pr('x') }, agents: { p1: 'blocked' } }));
  assert.deepStrictEqual(lines, []);
});

test('nothing changed: no lines', () => {
  const s = seen({ sessions: [session(1)], open: { 7: pr('x') }, agents: { p1: 'working' } });
  const { next } = step({}, s);
  assert.deepStrictEqual(step(next, s).lines, []);
  assert.deepStrictEqual(step(step(next, s).next, s).lines, []);
});

test('PR opened, merged, closed; an older PR that was open is still followed', () => {
  const base = step({}, seen({ open: { 7: pr('seven'), 6: pr('six'), 2: pr('long-lived') } })).next;
  const { lines, next } = step(base, seen({
    open: { 8: pr('eight'), 2: pr('long-lived'), 1: pr('reopened old one, not new') },
    ended: { 7: { state: 'MERGED', title: 'seven' }, 6: { state: 'CLOSED', title: 'six' } },
  }));
  assert.deepStrictEqual(lines.sort(), ['PR #6 closed: six', 'PR #7 merged: seven', 'PR #8 opened: eight']);
  // #2 stays followed however many PRs open after it.
  assert.deepStrictEqual(step(next, seen({ open: { 9: pr('nine') }, ended: { 2: { state: 'MERGED', title: 'long-lived' } } })).lines.sort(),
    ['PR #2 merged: long-lived', 'PR #9 opened: nine']);
  // A lookup that failed leaves the PR followed.
  assert.ok(step(next, seen({ open: {} })).next.prs.open[2]);
});

test('no repository: said once, then quiet', () => {
  const base = step({}, seen({ repo: null }));
  assert.deepStrictEqual(base.lines, ['watch: no GitHub repository for this checkout; PR events are off (pass --repo OWNER/NAME)']);
  assert.deepStrictEqual(step(base.next, seen({ repo: null })).lines, []);
});

test('resolved, blocked, needs the owner', () => {
  const base = step({}, seen({ sessions: [session(1), session(2)], agents: { p1: 'working', p2: 'working' } })).next;
  const { lines, next } = step(base, seen({
    sessions: [session(1, { status: 'resolved' }), session(2)], agents: { p1: 'idle', p2: 'blocked' },
    asks: [{ id: 9, session_id: 2, detail: 'merge now or after #60?' }],
  }));
  assert.deepStrictEqual(lines, ['S1 FAC-1 resolved: work 1', 'S2 FAC-2 is blocked on a prompt in its tab',
    'S2 FAC-2 needs the owner: merge now or after #60?']);
  // Each said once.
  assert.deepStrictEqual(step(next, seen({ sessions: [session(1, { status: 'resolved' }), session(2)], agents: { p1: 'idle', p2: 'blocked' },
    asks: [{ id: 9, session_id: 2, detail: 'merge now or after #60?' }] })).lines, []);
});

test('a held prompt is reported once the worker could take it, and again each time it settles', () => {
  let { next } = step({}, seen({ sessions: [session(1)], agents: { p1: 'idle' } }));
  const held = agent => seen({ sessions: [session(1, { held: 1 })], agents: { p1: agent } });
  // While starting or busy, a held prompt is not news.
  for (let i = 0; i < 3; i++) { const r = step(next, held('working')); assert.deepStrictEqual(r.lines, []); next = r.next; }
  ({ next } = step(next, held('idle')));
  const second = step(next, held('idle'));
  assert.deepStrictEqual(second.lines, ['S1 FAC-1 holds 1 undelivered prompt(s): see status S1']);
  ({ next } = step(second.next, held('idle')));
  assert.deepStrictEqual(step(next, held('idle')).lines, []);
  // deliver failed because it was busy; once it settles again, it is news again.
  ({ next } = step(next, held('working')));
  ({ next } = step(next, held('idle')));
  assert.deepStrictEqual(step(next, held('idle')).lines, ['S1 FAC-1 holds 1 undelivered prompt(s): see status S1']);
});

test('a placed worker whose agent vanished is reported; the orchestrator\'s own resolve is not', () => {
  const base = step({}, seen({ sessions: [session(1), session(2)], agents: { p1: 'working', p2: 'idle' } })).next;
  const { lines } = step(base, seen({ sessions: [session(1), session(2, { status: 'resolved', byOrchestrator: true })], agents: {} }));
  assert.deepStrictEqual(lines, ['S1 FAC-1: its tab closed or its agent exited']);
  // `stop` clears the placement: not news.
  assert.deepStrictEqual(step(base, seen({ sessions: [session(1, { pane_id: null }), session(2)], agents: { p2: 'idle' } })).lines, []);
});

test('stalled: idle past the window with no report; waiting is not a stall', () => {
  const base = step({}, seen({ sessions: [session(1), session(2), session(3)], agents: { p1: 'idle', p2: 'idle', p3: 'working' } })).next;
  const later = seen({ agents: { p1: 'idle', p2: 'idle', p3: 'working' }, sessions: [
    session(1, { last_active_at: ago(25) }),
    session(2, { last_active_at: ago(25), waiting: ago(24) }),
    session(3, { last_active_at: ago(25) }),
  ] });
  const { lines, next } = step(base, later);
  assert.deepStrictEqual(lines, ['S1 FAC-1 stalled: idle 25m']);
  assert.deepStrictEqual(step(next, later).lines, []);
  // However long it waits on another PR, it is not stalled.
  const long = seen({ agents: { p2: 'idle' }, sessions: [session(2, { last_active_at: ago(600), waiting: ago(599) })] });
  assert.deepStrictEqual(step(next, long).lines, []);
});

test('a source that fails keeps its last snapshot and is reported once after 10 minutes', () => {
  const base = step({}, seen({ sessions: [session(1)], open: { 7: pr('seven') }, agents: { p1: 'working' } })).next;
  let { lines, next } = step(base, { ...seen({ sessions: [session(1)], agents: { p1: 'working' } }), prs: null });
  assert.deepStrictEqual(lines, []);
  assert.deepStrictEqual(next.prs, base.prs);
  ({ lines, next } = step(next, { ...seen({ sessions: [session(1)], agents: { p1: 'working' } }), prs: null }, NOW + 11 * MIN));
  assert.deepStrictEqual(lines, ['watch: GitHub unreachable for 10m; its events resume when it answers']);
  ({ lines } = step(next, { ...seen({ sessions: [session(1)], agents: { p1: 'working' } }), prs: null }, NOW + 12 * MIN));
  assert.deepStrictEqual(lines, []);
  // Back: the change made during the outage is reported.
  ({ lines } = step(next, seen({ sessions: [session(1)], ended: { 7: { state: 'MERGED', title: 'seven' } }, agents: { p1: 'working' } }), NOW + 13 * MIN));
  assert.deepStrictEqual(lines, ['PR #7 merged: seven']);
});

test('many changes are capped to a few lines', () => {
  const ids = Array.from({ length: 12 }, (_, i) => i + 1);
  const base = step({}, seen({ sessions: ids.map(i => session(i)) })).next;
  const { lines } = step(base, seen({ sessions: ids.map(i => session(i, { status: 'resolved' })) }));
  assert.strictEqual(lines.length, 8);
  assert.strictEqual(lines[7], '…and 5 more: orch find, and orch history for handoffs');
});

// ─── The command, end to end, against a real record and fake gh/herdr ────────

function fixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-watch-')));
  const file = path.join(dir, 'orchestrator.db');
  const state = path.join(dir, 'fake.json');
  fs.writeFileSync(state, JSON.stringify({ prs: [{ number: 1, state: 'OPEN', title: 'one', headRefName: 'b1' }], agents: [], ghFails: false, ghArgs: [] }));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const fake = body => `#!/usr/bin/env node\nconst fs = require('fs'); const f = ${JSON.stringify(state)}; const s = JSON.parse(fs.readFileSync(f, 'utf8'));\n${body}\n`;
  fs.writeFileSync(path.join(bin, 'gh'), fake(`s.ghArgs.push(process.argv.slice(2)); fs.writeFileSync(f, JSON.stringify(s));
if (s.ghFails) { process.stderr.write('HTTP 502'); process.exit(1); }
const a = process.argv.slice(2);
if (a[1] === 'list') process.stdout.write(JSON.stringify(s.prs.filter(p => p.state === 'OPEN')));
else process.stdout.write(JSON.stringify(s.prs.find(p => String(p.number) === a[2])));`), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'herdr'), fake(`const [g, v, id] = process.argv.slice(2);
if (g === 'agent' && v === 'list') process.stdout.write(JSON.stringify({ result: { agents: s.agents } }));
else if (g === 'pane' && v === 'get') process.stdout.write(JSON.stringify({ result: { pane: { pane_id: id, agent: 'claude' } } }));
else process.exit(1);`), { mode: 0o755 });
  const db = store.open(file);
  store.claimOwner(db, { pane_id: 'w1:p0', tab_id: 'w1:t0', workspace_id: 'w1', agent_session: null }, () => false);
  store.setProjectRoot(db, dir);
  const id = store.createSession(db, { title: 'watched', intent: 'i', harness: 'claude', cwd: dir, ticket: 'FAC-9' });
  store.updateSession(db, id, { pane_id: 'w1:p1', launch_pane_id: 'w1:p1', launch_token: 'L1' });
  db.close();
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME, HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p0', HERDR_WORKSPACE_ID: 'w1',
    ORCHESTRATOR_GH: path.join(bin, 'gh'), ORCHESTRATOR_HERDR: path.join(bin, 'herdr'),
  };
  const set = patch => fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(fs.readFileSync(state, 'utf8')), ...patch }));
  const read = () => JSON.parse(fs.readFileSync(state, 'utf8'));
  const orch = args => execFileSync(process.execPath, [CLI, ...args, '--db', file], { env, encoding: 'utf8' });
  return { dir, file, id, env, set, read, orch };
}

// A failed assertion must not leave a watcher running and hang the suite.
const children = new Set();
afterEach(() => { for (const c of children) c.kill(); children.clear(); });
function start(fx, args) {
  const child = spawn(process.execPath, [CLI, 'watch', '--db', fx.file, '--interval', '0.1', ...args], { env: fx.env });
  children.add(child);
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += `[stderr] ${d}`; });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  return { child, exited, out: () => out };
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('watch --once: silent until a change, then a few lines and exit; names the repository for gh', async () => {
  const fx = fixture();
  fx.set({ agents: [{ pane_id: 'w1:p1', agent_status: 'working' }] });
  const w = start(fx, ['--once', '--repo', 'owner/name']);
  await pause(700);
  assert.strictEqual(w.out(), '', 'nothing changed, nothing printed');
  assert.strictEqual(w.child.exitCode, null, 'still watching');
  fx.orch(['report', `S${fx.id}`, '--needs-owner', 'which branch?']);
  assert.strictEqual(await w.exited, 0);
  assert.strictEqual(w.out().trim(), 'S1 FAC-9 needs the owner: which branch?');
  // A transient gh failure is silent; the change made meanwhile is reported once it answers.
  const pr = start(fx, ['--once', '--repo', 'owner/name']);
  fx.set({ ghFails: true });
  await pause(400);
  fx.set({ ghFails: false, prs: [{ number: 3, state: 'OPEN', title: 'sync', headRefName: 'b2-artifacts' },
    { number: 2, state: 'OPEN', title: 'two', headRefName: 'b2' }, { number: 1, state: 'MERGED', title: 'one', headRefName: 'b1' }] });
  assert.strictEqual(await pr.exited, 0);
  assert.deepStrictEqual(pr.out().trim().split('\n').sort(), ['PR #1 merged: one', 'PR #2 opened: two']);
  assert.ok(fx.read().ghArgs.every(a => a.includes('--repo') && a[a.indexOf('--repo') + 1] === 'owner/name'));
  // Re-armed, it continues from the kept snapshot: no repeat.
  const again = start(fx, ['--once', '--repo', 'owner/name']);
  await pause(500);
  assert.strictEqual(again.out(), '');
  // Only the session's own launch, in its own pane, may report a status change.
  execFileSync(process.execPath, [CLI, 'report', '--resolved', '--db', fx.file], { encoding: 'utf8',
    env: { ...fx.env, HERDR_PANE_ID: 'w1:p1', ORCHESTRATOR_SESSION: String(fx.id), ORCHESTRATOR_LAUNCH: 'L1' } });
  assert.strictEqual(await again.exited, 0);
  assert.strictEqual(again.out().trim(), 'S1 FAC-9 resolved: watched');
});

test('watch stops silently when the orchestrator releases the project (exit 4); a newer watcher replaces an older one (exit 5)', async () => {
  const fx = fixture();
  const older = start(fx, ['--once', '--repo', 'owner/name']);
  await pause(300);
  const newer = start(fx, ['--once', '--repo', 'owner/name']);
  assert.strictEqual(await older.exited, 5);
  assert.strictEqual(older.out(), '');
  fx.orch(['release']);
  assert.strictEqual(await newer.exited, 4);
  assert.strictEqual(newer.out(), '');
});

test('watch refuses outside the owner pane, and report --waiting needs a reason', () => {
  const fx = fixture();
  assert.throws(() => execFileSync(process.execPath, [CLI, 'watch', '--db', fx.file], { env: { ...fx.env, HERDR_PANE_ID: 'w1:p9' }, stdio: 'pipe' }),
    /not the orchestrator/);
  assert.throws(() => execFileSync(process.execPath, [CLI, 'report', `S${fx.id}`, '--waiting', ' ', '--db', fx.file], { env: fx.env, stdio: 'pipe' }),
    /--waiting needs a short reason/);
});

test('report --waiting suppresses the stall until a later report without it', () => {
  const fx = fixture();
  const { readRecord } = require(path.join(SCRIPTS, 'watch.js'));
  fx.orch(['report', `S${fx.id}`, '--summary', 'review running', '--waiting', 'background review']);
  assert.ok(readRecord(fx.file).sessions[0].waiting);
  fx.orch(['report', `S${fx.id}`, '--summary', 'review done']);
  assert.strictEqual(readRecord(fx.file).sessions[0].waiting, null);
});

test("the record tells the orchestrator's resolve from a worker's", () => {
  const fx = fixture();
  const { readRecord } = require(path.join(SCRIPTS, 'watch.js'));
  fx.orch(['resolve', `S${fx.id}`]);
  assert.strictEqual(readRecord(fx.file).sessions[0].byOrchestrator, true);
  fx.orch(['reopen', `S${fx.id}`]);
  // Only the session's own launch, in its own pane, may report a status change.
  execFileSync(process.execPath, [CLI, 'report', '--resolved', '--db', fx.file], { encoding: 'utf8',
    env: { ...fx.env, HERDR_PANE_ID: 'w1:p1', ORCHESTRATOR_SESSION: String(fx.id), ORCHESTRATOR_LAUNCH: 'L1' } });
  assert.strictEqual(readRecord(fx.file).sessions[0].byOrchestrator, false);
  // start or reconcile resolving a bound merge is the orchestrator's, though binding was a report.
  const db = store.open(fx.file);
  try { store.addEvent(db, fx.id, 'merge-verified', 'https://github.com/o/r/pull/1'); } finally { db.close(); }
  assert.strictEqual(readRecord(fx.file).sessions[0].byOrchestrator, true);
  // After a reopen, a resolve whose report event is not written yet is not the orchestrator's.
  fx.orch(['reopen', `S${fx.id}`]);
  const db2 = store.open(fx.file);
  try { store.updateSession(db2, fx.id, { status: 'resolved', resolved_at: store.now() }); } finally { db2.close(); }
  assert.strictEqual(readRecord(fx.file).sessions[0].byOrchestrator, false);
});

test('handoffs are reported once when they end, a dead runner once, and a delegated child when it appears', () => {
  const h = (id, state, extra = {}) => ({ id, action: 'new', state, session_id: null, delegated_by: null, outcome: null, dead: false, ...extra });
  const agents = { p1: 'working', p2: 'working' };
  let { next } = step({}, seen({ sessions: [session(1)], agents, handoffs: [h(1, 'queued'), h(2, 'delivered', { session_id: 1 })] }));
  let r = step(next, seen({ sessions: [session(1)], agents, handoffs: [h(1, 'running'), h(2, 'delivered', { session_id: 1 })] }));
  assert.deepStrictEqual(r.lines, [], 'a baseline handoff and a running one are not news');
  r = step(r.next, seen({ sessions: [session(1), session(2, { delegated_by: 1, title: 'footer' })], agents,
    handoffs: [h(1, 'delivered', { session_id: 2, delegated_by: 1, outcome: 'S2 · new · tab FAC-2 S2' }), h(2, 'delivered', { session_id: 1 })] }));
  assert.deepStrictEqual(r.lines, ['S2 FAC-2 delegated by S1: footer', 'handoff H1 (new S2, from S1) delivered: S2 · new · tab FAC-2 S2']);
  const two = [session(1), session(2, { delegated_by: 1 })];
  r = step(r.next, seen({ sessions: two, agents, handoffs: [h(3, 'failed', { action: 'send', session_id: 1, outcome: 'no live tab' }), h(4, 'running', { dead: true, session_id: 2 })] }));
  assert.deepStrictEqual(r.lines, ['handoff H3 (send S1) failed: no live tab; read status S1 and orch history (its full reason) before routing again',
    'handoff H4 (new S2): its runner exited without finishing; check status S2, then recover-handoff H4']);
  r = step(r.next, seen({ sessions: two, agents, handoffs: [h(3, 'failed', { action: 'send', session_id: 1, outcome: 'no live tab' }), h(4, 'running', { dead: true, session_id: 2 })] }));
  assert.deepStrictEqual(r.lines, [], 'each ending is told once');
  r = step(r.next, seen({ sessions: two, agents, handoffs: [h(4, 'interrupted', { session_id: 2, outcome: 'checked' })] }));
  assert.deepStrictEqual(r.lines, ['handoff H4 (new S2) interrupted: checked; read status S2 and orch history (its full reason) before routing again']);
});

test('the record marks a running handoff whose runner process is gone', () => {
  const fx = fixture();
  const { readRecord } = require(path.join(SCRIPTS, 'watch.js'));
  const dead = require('node:child_process').spawnSync(process.execPath, ['-e', '']).pid;
  const db = store.open(fx.file);
  try {
    const add = db.prepare("INSERT INTO handoffs (action, state, caller_pane, runner_pid, created_at, updated_at) VALUES ('new', 'running', 'w1:p0', ?, 'x', 'x')");
    add.run(dead); add.run(process.pid);
    const queued = db.prepare("INSERT INTO handoffs (action, state, caller_pane, runner_pid, created_at, updated_at) VALUES ('send', 'queued', 'w1:p0', ?, ?, 'x')");
    queued.run(dead, new Date().toISOString()); queued.run(null, new Date().toISOString()); queued.run(null, new Date(Date.now() - 2 * MIN).toISOString());
  } finally { db.close(); }
  assert.deepStrictEqual(readRecord(fx.file).handoffs.map(h => [h.id, h.dead]), [[5, true], [4, false], [3, true], [2, false], [1, true]],
    'a queued handoff is dead when its runner is gone, or when none recorded itself within a minute');
});
