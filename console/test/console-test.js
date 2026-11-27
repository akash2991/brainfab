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

test('needs you lists blocked agents, blocked tickets and PRs awaiting a decision', () => {
  const { needsYou } = require('../lib/snapshot');
  const pr = (number, checks, draft = false) => ({ number, checks, draft, title: 't', url: 'u' });
  const items = needsYou({
    id: 'f', agents: [{ status: 'blocked', label: 'x', pane: 'p1' }, { status: 'working', pane: 'p2' }],
    tickets: { ok: true, blocked: [{ id: 'A-1', title: 't', url: 'u' }] },
    prs: { ok: true, open: [pr(1, 'failing'), pr(2, 'passing'), pr(3, 'running'), pr(4, 'passing', true)] },
  });
  assert.deepEqual(items.map(i => i.kind), ['agent', 'ticket', 'pr', 'pr']);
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
    [{ totalCost: 2, metadata: { nativeSessionId: 'kid' } }, { totalCost: 1, metadata: { nativeSessionId: 'root' } }],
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
