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

test('spend comes from session transcripts: deduped, priced, split by day, model, persona and ticket (FAC-144)', () => {
  const { collect } = require('../lib/collect/spend');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'console-spend-'));
  const env = { CLAUDE_CONFIG_DIR: path.join(home, 'claude'), PI_CODING_AGENT_DIR: path.join(home, 'pi') };
  const claudeDir = path.join(env.CLAUDE_CONFIG_DIR, 'projects', '-p');
  fs.mkdirSync(path.join(claudeDir, 'lead', 'subagents'), { recursive: true });
  const msg = (id, at, model, usage) => JSON.stringify({ type: 'assistant', timestamp: iso(at), message: { id, model, usage, content: [{ type: 'text', text: 'SECRET' }] } });
  const u = { input_tokens: 1000000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1000000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000000 } };
  // The same message twice (streaming), one older than the window, one from an unknown model.
  fs.writeFileSync(path.join(claudeDir, 'lead.jsonl'), [msg('m1', now - HOUR, 'claude-opus-5-5', u), msg('m1', now - HOUR + 900, 'claude-opus-5-5', u),
    msg('m0', now - 20 * 24 * HOUR, 'claude-opus-5-5', u), msg('m2', now - 2 * HOUR, 'mystery-1', u), 'not json'].join('\n') + '\n');
  fs.writeFileSync(path.join(claudeDir, 'lead', 'subagents', 'agent-x.jsonl'), msg('s1', now - 3 * 24 * HOUR, 'claude-haiku-5-5', { input_tokens: 200000, output_tokens: 0 }) + '\n');
  const piDir = path.join(env.PI_CODING_AGENT_DIR, 'sessions', '--p--');
  fs.mkdirSync(piDir, { recursive: true });
  const piId = '01a2c7d2-7158-7719-a0a4-85b3d57e5994';
  const piLine = { type: 'message', id: 'e1', timestamp: iso(now - 9 * 24 * HOUR), message: { role: 'assistant', model: 'gpt-x', usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0, cost: { total: 0.5 } } } };
  fs.writeFileSync(path.join(piDir, `2026-11-11T00-00-00-000Z_${piId}.jsonl`), JSON.stringify(piLine) + '\n');
  const work = { perFactory: { fa: [
    { session: 'lead', harness: 'claude', persona: 'scout', ticket: 'A-1', model: 'claude-opus-5-5', turns: 3, start: now - 4 * 24 * HOUR, end: now - HOUR, skills: ['linear'] },
    { session: piId, harness: 'pi', persona: null, ticket: 'A-2', start: now - 9 * 24 * HOUR, end: now - 9 * 24 * HOUR },
    { session: 'quiet', harness: 'claude', start: now - HOUR, end: now - HOUR },
  ] } };
  const out = collect([{ id: 'fa' }], work, now, { env, parents: new Map([[piId, 'lead']]) });
  const s = out.perFactory.fa;
  // Opus 5.5: 1M input at $4 + 1M one-hour cache writes at $8; Haiku 5.5 over 100k prompt tokens: 0.2M at $0.50.
  assert.equal(s.d7, 12 + 0.1);
  assert.equal(s.d14, 12 + 0.1 + 0.5);
  assert.equal(s.calls, 4);
  assert.equal(s.unpriced, 1, 'an unknown model is unpriced, never free');
  assert.equal(s.byPersona.scout.calls, 3);
  assert.equal(s.byTicket['A-2'].cost, 0.5);
  assert.equal(s.byModel['claude-opus-5-5'].tokens, 2000000);
  const lead = out.sessions.find(n => n.session === 'lead'), pi = out.sessions.find(n => n.session === piId);
  assert.equal(lead.calls, 3);
  assert.equal(lead.input, 1000000 + 1000000 + 200000);
  assert.deepEqual(lead.usage[0].invoked, [['linear', 1]]);
  assert.equal(pi.parent, 'lead', 'the orchestrator delegation is the parent link');
  const quiet = out.sessions.find(n => n.session === 'quiet');
  assert.deepEqual([quiet.calls, quiet.input, quiet.output, quiet.cacheRead, quiet.cacheWrite, quiet.cost], [null, null, null, null, null, null], 'no transcript is not zero use');
  assert.equal(quiet.status, 'quiet', 'a session telemetry has not seen end is not shown as ended');
  assert.doesNotMatch(JSON.stringify(out), /SECRET/, 'no content is read into the snapshot');
  // Appending reads only the new bytes and keeps the earlier rows.
  fs.appendFileSync(path.join(claudeDir, 'lead.jsonl'), msg('m3', now - HOUR, 'claude-opus-5-5', { input_tokens: 1000000, output_tokens: 0 }) + '\n');
  assert.equal(collect([{ id: 'fa' }], work, now, { env }).perFactory.fa.calls, 5);
  // A session resumed under a new id copies the earlier responses into its own file: they count once.
  fs.writeFileSync(path.join(claudeDir, 'resumed.jsonl'), [msg('m1', now - HOUR, 'claude-opus-5-5', u), msg('r1', now - HOUR, 'claude-opus-5-5', u)].join('\n') + '\n');
  // Telemetry lists the newest session first; the copied response still stays with the session that made it.
  const both = { perFactory: { fa: [{ session: 'resumed', harness: 'claude', start: now - HOUR, end: now - HOUR }, ...work.perFactory.fa] } };
  const again = collect([{ id: 'fa' }], both, now + 6000, { env });   // past the 5 s file listing
  assert.equal(again.perFactory.fa.calls, 6);
  assert.equal(again.sessions.find(n => n.session === 'resumed').calls, 1);
  // Pi's short entry ids repeat across unrelated sessions: a different response with the same id still counts.
  const piTwo = '02b3d8e3-8269-4820-b1b5-96c4e68f6aa5';
  fs.writeFileSync(path.join(piDir, `2026-11-19T00-00-00-000Z_${piTwo}.jsonl`), JSON.stringify({ ...piLine, timestamp: iso(now - 2 * HOUR) }) + '\n');
  const pis = { perFactory: { fa: [...both.perFactory.fa, { session: piTwo, harness: 'pi', start: now - 2 * HOUR, end: now - 2 * HOUR }] } };
  assert.equal(collect([{ id: 'fa' }], pis, now + 12000, { env }).perFactory.fa.calls, 7);
  // A transcript that cannot be opened costs only its own rows, never the factory's spend.
  const locked = path.join(claudeDir, 'locked.jsonl');
  fs.writeFileSync(locked, msg('k1', now - HOUR, 'claude-opus-5-5', u) + '\n');
  fs.chmodSync(locked, 0);
  const withLocked = { perFactory: { fa: [...pis.perFactory.fa, { session: 'locked', harness: 'claude', start: now - HOUR, end: now - HOUR }] } };
  const lockedOut = collect([{ id: 'fa' }], withLocked, now + 18000, { env });
  fs.chmodSync(locked, 0o600);
  assert.equal(lockedOut.perFactory.fa.calls, 7);
  assert.equal(lockedOut.sessions.find(n => n.session === 'locked').calls, null);
});

test('a failed usage source is named on the page, unless telemetry already is (FAC-144)', () => {
  const { sourceErrors } = require('../lib/snapshot');
  const ok = { ok: true }, down = error => ({ ok: false, error });
  const all = { live: ok, prs: ok, tickets: ok, work: ok };
  assert.deepEqual(sourceErrors({ ...all, spend: ok }), { herdr: null, github: null, linear: null, telemetry: null, usage: null });
  assert.equal(sourceErrors({ ...all, spend: down('EACCES') }).usage, 'EACCES');
  const noTelemetry = sourceErrors({ ...all, work: down('no db'), spend: down('no db') });
  assert.deepEqual([noTelemetry.telemetry, noTelemetry.usage], ['no db', null]);
});

test('a Claude price applies to its own model, a dated snapshot and a context suffix, never to a newer version', () => {
  const { claudeCost } = require('../lib/collect/transcripts');
  const u = { input_tokens: 1e6, output_tokens: 0 };
  assert.equal(claudeCost('claude-opus-5-5', u), 4);
  assert.equal(claudeCost('claude-haiku-4-5-20251001', u), 1);
  assert.equal(claudeCost('claude-opus-5-5[1m]', u), 4);
  assert.equal(claudeCost('claude-opus-5', u), 5);
  for (const model of ['claude-opus-5-7', 'claude-fable-5-3', 'claude-sonnet-5-7', 'gpt-x']) assert.equal(claudeCost(model, u), null, model);
  assert.equal(claudeCost('claude-opus-5-5', { ...u, speed: 'fast' }), null, 'fast mode is unpriced');
  assert.equal(claudeCost('claude-opus-5-5', { ...u, inference_geo: 'us' }), 4 * 1.1);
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

test('the agent tree hangs a delegated session under the session that started it', () => {
  const { agentTree } = require('../lib/snapshot');
  const node = (session, start, extra = {}) => ({ session, factory: 'fa', start: iso(start), end: iso(start), turns: 1, calls: 1, cost: 1, ...extra });
  const traced = [node('root', now - 3 * HOUR), node('kid', now - 2 * HOUR, { parent: 'root', cost: 2 }), node('old', now - 30 * 24 * HOUR)];
  const tree = agentTree([{ session: 'root', pane: 'p1', status: 'working', label: 'tab', kind: 'claude' }, { session: 'untraced', pane: 'p2', status: 'idle' }], traced, now);
  assert.deepEqual(tree.map(n => n.session), ['root', 'untraced']);   // the month-old session is dropped
  const root = tree[0];
  assert.equal(root.live, true);
  assert.equal(root.children[0].session, 'kid');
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
  const out = collect([{ id: 'fa', root }, { id: 'fb', root: os.tmpdir() }], now, { BRAINFAB_TELEMETRY_DIR: store });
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
