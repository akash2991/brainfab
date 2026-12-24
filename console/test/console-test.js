'use strict';
// node --test console/test/console-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const HOUR = 36e5;
const now = Date.parse('2026-11-20T12:00:00Z');
const iso = ms => new Date(ms).toISOString();

test('registry registers, replaces and unregisters a factory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-'));
  process.env.CONSOLE_HOME = path.join(dir, 'home');
  const repo = path.join(dir, 'my-factory');
  fs.mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/widgets.git']);
  fs.writeFileSync(path.join(repo, '.env'), 'LINEAR_TEAM="WID"\nLINEAR_API_KEY=secret\n');
  const registry = require('../lib/registry');
  const f = registry.register(repo);
  assert.equal(f.id, 'my-factory');
  assert.equal(f.repo, 'acme/widgets');
  assert.equal(f.linearTeam, 'WID');
  assert.ok(!JSON.stringify(registry.load()).includes('secret'), 'the key is never stored');
  registry.register(repo, { linearTeam: 'NEW' });
  assert.equal(registry.load().length, 1);
  assert.equal(registry.load()[0].linearTeam, 'NEW');
  assert.throws(() => registry.register(path.join(dir, 'home')), /not a git checkout/);
  registry.unregister('my-factory');
  assert.equal(registry.load().length, 0);
  assert.throws(() => registry.unregister('my-factory'), /no factory/);
});

test('time in state counts working states inside the window only', () => {
  const { timeInState } = require('../lib/collect/linear');
  const st = (name, type) => ({ name, type });
  const issue = {
    createdAt: iso(now - 30 * HOUR), completedAt: iso(now - 2 * HOUR), state: st('Done', 'completed'),
    history: { nodes: [
      { createdAt: iso(now - 20 * HOUR), fromState: st('Backlog', 'backlog'), toState: st('In Progress', 'started') },
      { createdAt: iso(now - 8 * HOUR), fromState: st('In Progress', 'started'), toState: st('In Review', 'started') },
      { createdAt: iso(now - 2 * HOUR), fromState: st('In Review', 'started'), toState: st('Done', 'completed') },
    ] },
  };
  const hours = timeInState([issue], now, 10 * HOUR);
  assert.deepEqual(Object.keys(hours).sort(), ['In Progress', 'In Review']);
  assert.equal(Math.round(hours['In Progress']), 2);  // 12h in the state, 2h of it inside the window
  assert.equal(Math.round(hours['In Review']), 6);
});

test('spend is split by project, with unpriced calls counted', () => {
  const { summarize } = require('../lib/collect/langfuse');
  const gen = (projectName, at, totalCost, extra = {}) => ({ startTime: iso(at), totalCost, totalUsage: 100, model: 'm', metadata: { projectName, ...extra } });
  const out = summarize([
    gen('a', now - HOUR, 2, { persona: 'scout', ticketId: 'A-1' }),
    gen('a', now - 9 * 24 * HOUR, 3), gen('a', now - HOUR, null), gen('other', now, 50),
  ], [{ id: 'fa', langfuseProject: 'a' }, { id: 'fb', langfuseProject: 'b' }], now);
  assert.equal(out.fa.d7, 2);
  assert.equal(out.fa.d14, 5);
  assert.equal(out.fa.unpriced, 1);
  assert.equal(out.fa.byPersona.scout.cost, 2);
  assert.equal(out.fa.byTicket['A-1'].calls, 1);
  assert.equal(out.fb.calls, 0);
});

test('needs you never infers an owner action from a blocked agent, ticket or open PR', () => {
  const { needsYou } = require('../lib/snapshot');
  const pr = (number, checks, draft = false) => ({ number, checks, draft, title: 't', url: 'u' });
  const items = needsYou({
    id: 'f', agents: [{ status: 'blocked', label: 'x', pane: 'p1' }, { status: 'working', pane: 'p2' }],
    tickets: { ok: true, blocked: [{ id: 'A-1', title: 't', url: 'u' }] },
    prs: { ok: true, open: [pr(1, 'failing'), pr(2, 'passing'), pr(3, 'running'), pr(4, 'passing', true)] },
  });
  assert.deepEqual(items, []);
  const t = {id:'T-1',updatedAt:'2026-12-01',url:'https://linear.app/example/issue/T-1'};
  const f = {id:'f',tickets:{ok:true,blocked:[t]}};
  const row = {factory:'f',ticket:t.id,updatedAt:t.updatedAt,url:t.url,decision:'policy',action:'Select audience'};
  assert.equal(needsYou(f,[row,row]).length,1);
  assert.deepEqual(needsYou(f,[{...row,updatedAt:'older'}]),[]);
  assert.deepEqual(needsYou(f,[{...row,factory:'another'}]),[]);
  assert.equal(needsYou({ id: 'f', agents: [], tickets: { ok: false }, prs: { ok: false } }).length, 0);
});

test('check rollups reduce to one word', () => {
  const { checks } = require('../lib/collect/github');
  assert.equal(checks([]), 'none');
  assert.equal(checks([{ conclusion: 'SUCCESS' }, { conclusion: 'FAILURE' }]), 'failing');
  assert.equal(checks([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }]), 'running');
  assert.equal(checks([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }]), 'passing');
});

test('the agent tree hangs subagents under the session that started them', () => {
  const { agentTree } = require('../lib/snapshot');
  const { sessions } = require('../lib/collect/langfuse');
  const agent = (nativeSessionId, startTime, extra = {}) => ({ startTime, endTime: startTime, metadata: { projectName: 'a', nativeSessionId, ...extra } });
  const traced = sessions(
    [agent('root', iso(now - 3 * HOUR)), agent('root', iso(now - 2 * HOUR)), agent('kid', iso(now - 2 * HOUR), { parentSessionId: 'root', agentName: 'general-purpose' }),
      agent('old', iso(now - 30 * 24 * HOUR)), agent('elsewhere', iso(now), { projectName: 'zzz' })],
    [{ totalCost: 2, metadata: { projectName: 'a', nativeSessionId: 'kid' } }, { totalCost: 1, metadata: { projectName: 'a', nativeSessionId: 'root' } }, { totalCost: 9, metadata: { projectName: 'other', nativeSessionId: 'root' } }],
    [{ id: 'fa', langfuseProject: 'a' }]);
  assert.equal(traced.find(t => t.session === 'root').turns, 2);
  const tree = agentTree([{ session: 'root', pane: 'p1', status: 'working', label: 'tab', kind: 'claude' }, { session: 'untraced', pane: 'p2', status: 'idle' }], traced, now);
  assert.deepEqual(tree.map(n => n.session), ['root', 'untraced']);   // the month-old session is dropped
  const root = tree[0];
  assert.equal(root.live, true);
  assert.equal(root.children[0].agentName, 'general-purpose');
  assert.equal(root.treeCost, 3);
  assert.equal(tree[1].traced, false);
});

test('telemetry sessions land in their factory, fill the tree, and sum only what a harness can report', () => {
  const { collect } = require('../lib/collect/telemetry');
  const { agentTree } = require('../lib/snapshot');
  const store = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'console-telemetry-')));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'console-factory-')));
  const at = min => iso(now - HOUR + min * 60000);
  const lead = { harness: 'claude', session: 'lead', project: root, pane: 'w1:p1', ticket: 'FAC-1', persona: 'orchestrator' };
  const kid = { harness: 'antigravity', session: 'kid', project: root, pane: 'w1:p2' };
  const events = [
    { t: at(0), event: 'session.start', ...lead }, { t: at(1), event: 'prompt', ...lead },
    { t: at(2), event: 'tool', ...lead, ok: true, acts: ['spawn'], targets: ['w1:p2'], launchHarness: 'antigravity' },
    { t: at(3), event: 'tool', ...lead, ok: false, acts: ['test'] }, { t: at(4), event: 'tool', ...lead, ok: true, acts: ['commit'] },
    { t: at(5), event: 'permission', ...lead }, { t: at(6), event: 'turn.end', ...lead }, { t: at(16), event: 'prompt', ...lead },
    { t: at(3), event: 'session.start', ...kid, sessionOrigin: 'fresh' }, { t: at(4), event: 'invoke', ...kid }, { t: at(5), event: 'turn.end', ...kid },
    { t: at(1), event: 'prompt', harness: 'pi', session: 'stranger', project: '/somewhere/else' },
  ];
  fs.writeFileSync(path.join(store, `events-${iso(now).slice(0, 10)}.jsonl`), events.map(e => JSON.stringify({ v: 1, ...e })).join('\n') + '\n', { mode: 0o600 });
  const out = collect([{ id: 'fa', root }, { id: 'fb', root: os.tmpdir() }], now, { AGENT_BRAIN_TELEMETRY_DIR: store });
  assert.deepEqual(out.perFactory.fa.map(s => s.session).sort(), ['kid', 'lead']);
  assert.equal(out.perFactory.fb.length, 0);
  assert.deepEqual(out.installed, { fa: false, fb: false });
  const t = out.totals.fa;
  assert.deepEqual([t.sessions, t.prompts, t.waitMs, t.tests, t.testFails, t.commits, t.launches, t.toolFails, t.tools], [2, 2, 600000, 1, 1, 1, 1, 1, 3]);
  // Only the Claude session can report a permission prompt; Antigravity's absence is not a zero.
  assert.deepEqual([t.permissions, t.can.permissions, t.byHarness.antigravity.sessions], [1, 1, 1]);
  // The runtime leaves out a count it cannot establish: an Antigravity invocation without its own
  // stop is not a known prompt, so prompts are summed over the Claude session alone.
  const kidWork = out.perFactory.fa.find(s => s.session === 'kid');
  assert.deepEqual([kidWork.prompts, kidWork.waitMs, t.can.prompts, t.can.waitMs], [undefined, undefined, 1, 1]);

  const tree = agentTree([{ session: 'lead', pane: 'w1:p1', status: 'working', kind: 'claude' }], [], now, 7, out.perFactory.fa);
  assert.deepEqual(tree.map(n => n.session), ['lead']);
  assert.deepEqual([tree[0].persona, tree[0].ticket, tree[0].traced, tree[0].work.prompts], ['orchestrator', 'FAC-1', false, 2]);
  assert.deepEqual([tree[0].children[0].session, tree[0].children[0].parentFrom, tree[0].children[0].harness, tree[0].children[0].live], ['kid', 'unconfirmed-spawn', 'antigravity', false]);
});
