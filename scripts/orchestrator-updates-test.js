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
  store.setProjectRoot(db, root);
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
  const consume = time => updates.consume(f.file, binding, f.owner.pane_id, f.session, time, () => {});
  assert.equal(updates.configure(f.file, 'status').interval_minutes, 10);
  assert.equal(updates.tick(f.file, tickAt), 'paused or unbound');
  updates.configure(f.file, 'resume');
  assert.equal(updates.tick(f.file, tickAt), 'queued');
  assert.equal(updates.tick(f.file, tickAt), 'pending'); // busy parent has not consumed
  assert.equal(updates.worker(f.file, piWorker), null, 'no requests before parent can consume');
  const first = updates.consume(f.file, binding, f.owner.pane_id, f.session, tickAt, () => {});
  assert.match(first.text, /S2 \(from S1\).*missing reply/);
  assert.doesNotMatch(first.text, /resolved/);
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
    const update = handlers.before_agent_start({ messageType: 'user', systemPrompt: 'base' }, ctx);
    assert.deepEqual(Object.keys(update), ['systemPrompt'], 'no persistent custom message');
    ask = update.systemPrompt;
    assert.equal(handlers.before_agent_start({ messageType: 'user', systemPrompt: 'base' }, ctx), undefined);
  } finally {
    for (const key of ['ORCHESTRATOR_DB', 'ORCHESTRATOR_SESSION', 'ORCHESTRATOR_LAUNCH']) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
  }
  const token = /--check-in (\S+)/.exec(ask)[1];
  assert.match(ask, /already received caller reports/);
  assert.match(ask, /"\$ORCHESTRATOR_NODE" "\$ORCHESTRATOR_CLI" report --check-in /, 'the check-in uses the pinned Node');
  assert.equal(updates.worker(f.file, piWorker), null, 'offered exactly once');
  assert.equal(updates.worker(f.file, piWorker, { token: 'wrong', summary: 'bad' }), null);
  const ordinary = store.getSession(f.db, piWorker.id);
  const report = (given = token) => spawnSync(process.execPath, [CLI, 'report', '--check-in', given, '--summary',
    'Changes: A; Done: delegated review; Remaining: B; Blockers: none; Decisions: C'], {
    env: { ...process.env, ORCHESTRATOR_DB: f.file, ORCHESTRATOR_SESSION: String(piWorker.id),
      ORCHESTRATOR_LAUNCH: piWorker.launch, PI_SESSION_ID: piWorker.native }, encoding: 'utf8',
  });
  const reply = report();
  assert.equal(reply.status, 0, reply.stderr);
  assert.match(reply.stdout, /scheduled check-in only/);
  assert.deepEqual(store.getSession(f.db, piWorker.id), ordinary, 'check-ins cannot affect routing');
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
  const stale = report();
  assert.equal(report('').status, 2);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /check-in is no longer active/);
  assert.deepEqual(store.getSession(f.db, piWorker.id), ordinary, 'obsolete tokens cannot fall through to routing state');
  assert.equal(updates.worker(f.file, child), null, 'unanswered requests are not duplicated on the next tick');
  assert.equal(updates.tick(f.file, tickAt + 1_800_000), 'queued');
  assert.match(consume(tickAt + 1_800_000).text, /stale reply/);
  store.updateSession(f.db, piWorker.id, { summary: 'latest ordinary summary', summary_at: new Date(tickAt + 1_800_000).toISOString() });
  assert.equal(updates.tick(f.file, tickAt + 2_400_000), 'queued');
  assert.match(consume(tickAt + 2_400_000).text, /newer ordinary report.*latest ordinary summary/);
});

test('pause, persist interval, no overlap, expiry and exact owner/worker identity', t => {
  const f = fixture(t);
  const worker = f.add('worker');
  const now = Date.now();
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  const consume = time => updates.consume(f.file, binding, f.owner.pane_id, f.session, time, () => {});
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

test('same owner reclaim stays bound; releasing ownership cannot interleave with publishing', t => {
  const f = fixture(t);
  f.db.exec("UPDATE owner SET at = '2026-01-01T00:00:00.000Z'");
  const generation = store.getOwner(f.db).at;
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  updates.configure(f.file, 'resume');
  store.claimOwner(f.db, f.owner, () => false);
  assert.equal(store.getOwner(f.db).at, generation);
  const now = Date.now();
  assert.equal(updates.tick(f.file, now), 'queued');
  const contender = store.open(f.file, { busyTimeout: 10 });
  try {
    const digest = updates.consume(f.file, binding, f.owner.pane_id, f.session, now, () => {
      assert.throws(() => store.releaseOwner(contender, store.getOwner(contender)), /locked|busy/i);
      assert.throws(() => updates.configure(f.file, 'pause'), /locked|busy/i);
    });
    assert.ok(digest);
    assert.equal(updates.configure(f.file, 'status').delivered, now);
    assert.equal(store.releaseOwner(contender, store.getOwner(contender)), true);
  } finally { contender.close(); }
});

test('failed chat append gives no worker requests and the claimed pulse cannot replay', t => {
  const f = fixture(t);
  const worker = f.add('worker');
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  updates.configure(f.file, 'resume');
  const now = Date.now();
  updates.tick(f.file, now);
  assert.throws(() => updates.consume(f.file, binding, f.owner.pane_id, f.session, now, () => { throw new Error('publish failure'); }), /publish failure/);
  assert.equal(updates.worker(f.file, worker), null);
  assert.equal(updates.consume(f.file, binding, f.owner.pane_id, f.session, now, () => assert.fail('replayed')), null);
});

test('a dead receiver cannot queue pulses or offer requests, even without shutdown', t => {
  const f = fixture(t);
  const worker = f.add('worker');
  const code = `const u = require(${JSON.stringify(require.resolve('../skills/orchestrator/scripts/updates'))});
    const [file, session] = process.argv.slice(1); const b = u.bind(file, 'owner-pane', session);
    u.configure(file, 'resume'); u.tick(file); u.consume(file, b, 'owner-pane', session, Date.now(), () => {});`;
  const processFixture = spawnSync(process.execPath, ['-e', code, f.file, f.session], { encoding: 'utf8' });
  assert.equal(processFixture.status, 0, processFixture.stderr);
  assert.equal(updates.tick(f.file, Date.now() + 600_000), 'paused or unbound');
  assert.equal(updates.worker(f.file, worker), null);
  assert.match(updates.configure(f.file, 'status').outcome, /receiver no longer available/);
  assert.throws(() => updates.configure(f.file, 'resume'), /bind an accepting/);
  updates.bind(f.file, f.owner.pane_id, f.session);
  assert.equal(updates.configure(f.file, 'status').paused, true);
});

test('a symlink cannot stand in for the private wake signal; anyone can pause', t => {
  const f = fixture(t);
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  updates.configure(f.file, 'resume');
  const target = path.join(f.root, 'keep-me');
  fs.writeFileSync(target, 'untouched');
  const signal = updates.signal(f.file, binding.token);
  fs.unlinkSync(signal);
  fs.symlinkSync(target, signal);
  assert.equal(updates.tick(f.file), 'paused or unbound');
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
  assert.equal(updates.configure(f.file, 'status').pending, null);
  const pause = spawnSync(process.execPath, [CLI, 'updates', 'pause', '--db', f.file, '--json'], {
    env: { ...process.env, HERDR_ENV: '', HERDR_PANE_ID: '' }, encoding: 'utf8',
  });
  assert.equal(pause.status, 0, pause.stderr);
  assert.equal(JSON.parse(pause.stdout).paused, true);
});

test('a same-process session switch revokes the signal even if shutdown cannot lock the sidecar', t => {
  const f = fixture(t);
  const worker = f.add('worker');
  const binding = updates.bind(f.file, f.owner.pane_id, f.session);
  updates.configure(f.file, 'resume');
  updates.tick(f.file);
  updates.consume(f.file, binding, f.owner.pane_id, f.session, Date.now(), () => {});
  const { DatabaseSync } = require('node:sqlite');
  const held = new DatabaseSync(`${f.file}.updates.db`);
  try {
    held.exec('BEGIN IMMEDIATE');
    assert.throws(() => updates.unbind(f.file, binding), /locked|busy/i);
    assert.equal(fs.existsSync(updates.signal(f.file, binding.token)), false);
    held.exec('ROLLBACK');
  } finally { held.close(); }
  assert.equal(updates.tick(f.file, Date.now() + 600_000), 'paused or unbound');
  assert.equal(updates.worker(f.file, worker), null);
});

test('the owner CLI persists the interval, verifies exact ownership and excludes its local plan', t => {
  const f = fixture(t);
  assert.equal(spawnSync('git', ['init', '-q', f.root]).status, 0);
  const herdr = path.join(f.root, 'fake-herdr');
  fs.writeFileSync(herdr, `#!/usr/bin/env node\nconsole.log(JSON.stringify({id:'cli:pane:get',result:{type:'pane_info',pane:{pane_id:process.argv[4],agent_session:{value:process.env.PANE_SESSION}}}}));\n`, { mode: 0o700 });
  const cli = (args, extra = {}) => spawnSync(process.execPath, [CLI, 'updates', ...args, '--db', f.file, '--json'], {
    cwd: f.root, encoding: 'utf8', env: { ...process.env, ORCHESTRATOR_HERDR: herdr, PANE_SESSION: f.session,
      HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'fixture', HERDR_PANE_ID: f.owner.pane_id, ...extra },
  });
  assert.equal(cli(['interval', '15'], { PANE_SESSION: '/replacement.jsonl' }).status, 1);
  const interval = cli(['interval', '15']);
  assert.equal(interval.status, 0, interval.stderr);
  assert.equal(JSON.parse(interval.stdout).interval_minutes, 15);
  assert.equal(cli(['resume']).status, 1, 'not bound');
  updates.bind(f.file, f.owner.pane_id, f.session);
  assert.equal(JSON.parse(cli(['resume']).stdout).paused, false);
  const planned = cli(['plan']);
  assert.equal(planned.status, 0, planned.stderr);
  const { plan } = JSON.parse(planned.stdout);
  assert.equal(spawnSync('git', ['check-ignore', '-q', plan], { cwd: f.root }).status, 0);
  assert.equal(JSON.parse(cli(['status']).stdout).interval_minutes, 15);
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
