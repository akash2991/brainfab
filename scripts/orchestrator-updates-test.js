'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const store = require('../skills/orchestrator/scripts/store');
const updates = require('../skills/orchestrator/scripts/updates');
const CLI = require.resolve('../skills/orchestrator/scripts/orchestrator');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-updates-'));
  const file = path.join(root, 'orchestrator.db');
  const session = path.join(root, 'parent.jsonl');
  const db = store.open(file);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const owner = { pane_id: 'owner-pane', agent_session: session };
  store.claimOwner(db, owner, () => false);
  function add(title, harness = 'pi', parent_id = null) {
    const id = store.createSession(db, { title, intent: 'fixture', cwd: root, harness, parent_id, native_session_id: `session-${title}` });
    const identity = { id, launch: `launch-${title}`, native: `session-${title}` };
    store.updateSession(db, id, { launch_token: identity.launch, pane_id: `pane-${title}` });
    return identity;
  }
  return { file, session, db, owner, add, root };
}

test('two ticks, passive requests across both hooks, stale/missing evidence and no duplicate prompts', t => {
  const f = fixture(t);
  const piWorker = f.add('worker');
  const child = f.add('delegation', 'claude', piWorker.id);
  const resolved = f.add('resolved');
  store.updateSession(f.db, resolved.id, { status: 'resolved' });
  const tickAt = Date.now();
  assert.equal(updates.tick(f.file, tickAt), 'not configured');
  assert.throws(() => updates.bind(f.file, f.owner.pane_id, '/wrong-session'), /exact Pi conversation/);
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  const consume = time => updates.consume(f.file, binding, f.owner.pane_id, f.session, time);
  assert.equal(updates.configure(f.file, 'status').interval_minutes, 10);
  assert.equal(updates.tick(f.file, tickAt), 'paused or unbound');
  updates.configure(f.file, 'resume');
  assert.equal(updates.tick(f.file, tickAt), 'queued');
  assert.equal(updates.tick(f.file, tickAt), 'pending'); // busy parent has not consumed
  assert.equal(updates.worker(f.file, piWorker), null, 'no requests before parent can consume');
  const first = consume(tickAt);
  assert.match(first.text, /S2 \(from S1\).*missing reply/);
  assert.doesNotMatch(first.text, /resolved/);
  updates.delivered(f.file, binding, first.pulse);
  assert.equal(consume(tickAt), null);
  assert.equal(updates.worker(f.file, resolved), null);
  assert.equal(updates.worker(f.file, { ...piWorker, native: 'wrong' }), null);
  const handlers = {};
  const original = { ...process.env };
  const ctx = { sessionManager: { getSessionId: () => piWorker.native } };
  let ask;
  try {
    Object.assign(process.env, { ORCHESTRATOR_DB: f.file, ORCHESTRATOR_SESSION: String(piWorker.id), ORCHESTRATOR_LAUNCH: piWorker.launch });
    require('../skills/orchestrator/scripts/pi-extension')({ on: (name, handler) => { handlers[name] = handler; } });
    assert.equal(handlers.before_agent_start({ messageType: 'custom' }, ctx), undefined);
    ask = handlers.before_agent_start({ messageType: 'user' }, ctx).message.content;
    assert.equal(handlers.before_agent_start({ messageType: 'user' }, ctx), undefined);
  } finally {
    for (const key of ['ORCHESTRATOR_DB', 'ORCHESTRATOR_SESSION', 'ORCHESTRATOR_LAUNCH']) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
  }
  const token = /--check-in (\S+)/.exec(ask)[1];
  assert.match(ask, /already received caller reports/);
  assert.equal(updates.worker(f.file, piWorker), null, 'offered exactly once');
  assert.equal(updates.worker(f.file, piWorker, { token: 'wrong', summary: 'bad' }), null);
  assert.equal(updates.worker(f.file, piWorker, { token, summary: 'Changes: A; Done: delegated review; Remaining: B; Blockers: none; Decisions: C' }, tickAt + 10), true);
  const hook = () => spawnSync(process.execPath, [CLI, 'hook', 'claude'], {
    env: { ...process.env, ORCHESTRATOR_DB: f.file, ORCHESTRATOR_SESSION: String(child.id), ORCHESTRATOR_LAUNCH: child.launch },
    encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: child.native, prompt: 'fixture normal work' }),
  });
  assert.match(JSON.parse(hook().stdout).hookSpecificOutput.additionalContext, /Passive orchestrator check-in/);
  assert.equal(hook().stdout, '');
  assert.equal(updates.tick(f.file, tickAt + 60_000), 'not due');
  assert.equal(updates.tick(f.file, tickAt + 600_000), 'queued');
  const next = consume(tickAt + 600_000);
  assert.match(next.text, /Done: delegated review/);
  assert.match(next.text, /missing reply; asked on a natural turn/);
  assert.equal(updates.worker(f.file, child), null, 'unanswered requests are not duplicated on the next tick');
  assert.equal(updates.tick(f.file, tickAt + 1_800_000), 'queued');
  assert.match(consume(tickAt + 1_800_000).text, /stale reply/);
});

test('pause, persist interval, no overlap, expiry and exact owner/worker identity', t => {
  const f = fixture(t);
  const worker = f.add('worker');
  const now = Date.now();
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  const consume = time => updates.consume(f.file, binding, f.owner.pane_id, f.session, time);
  updates.configure(f.file, 'interval', 2);
  updates.configure(f.file, 'resume');
  assert.equal(updates.tick(f.file, now), 'queued');
  assert.equal(updates.configure(f.file, 'pause').pending, null);
  assert.equal(consume(now), null);
  assert.equal(updates.tick(f.file, now + 120_000), 'paused or unbound');
  assert.equal(updates.configure(f.file, 'resume').interval_minutes, 2);
  assert.equal(updates.tick(f.file, now + 120_000), 'queued');
  assert.equal(updates.tick(f.file, now + 240_000), 'pending');
  assert.equal(consume(now + 360_000), null, 'a parent busy for two intervals does not get an expired digest');
  assert.equal(updates.tick(f.file, now + 360_000), 'queued');
  assert.ok(consume(now + 360_000));
  store.updateSession(f.db, worker.id, { launch_token: 'new-launch', native_session_id: 'new-conversation' });
  assert.equal(updates.worker(f.file, worker), null);
  assert.equal(updates.worker(f.file, { ...worker, launch: 'new-launch', native: 'new-conversation' }), null, 'old pulse cannot ask new generation');
  assert.equal(updates.tick(f.file, now + 480_000), 'queued');
  store.claimOwner(f.db, { ...f.owner, agent_session: '/replacement.jsonl' }, () => false);
  assert.equal(consume(now + 480_000), null);
  assert.equal(updates.configure(f.file, 'status').outcome, 'owner identity changed');
  assert.throws(() => updates.configure(f.file, 'resume'), /bind an accepting/);
});

test('plan has one token-free heartbeat and does not configure or activate anything', t => {
  const f = fixture(t);
  const file = updates.plan(f.root, f.file, CLI);
  assert.equal(updates.plan(f.root, f.file, CLI), file);
  const plan = fs.readFileSync(file, 'utf8');
  assert.match(plan, /agents_per_run = 0, tokens_per_day = 0/);
  assert.match(plan, /herdr.every\("1m"/);
  assert.match(plan, /'updates' 'tick' '--db'/);
  assert.equal(updates.tick(f.file), 'not configured');
});
