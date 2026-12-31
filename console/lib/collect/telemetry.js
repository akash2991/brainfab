'use strict';
// Factory telemetry (runtime/telemetry): what each session did, written by the
// harnesses' own hooks. Read here through the runtime's reader, so the console
// holds no copy of the event shape. Sessions are matched to a factory by the
// project (main checkout) their events name.
const fs = require('node:fs');
const path = require('node:path');

const DAYS = 7;
const real = p => { try { return fs.realpathSync(p); } catch { return p; } };

function reader() {
  return require(path.resolve(__dirname, '..', '..', '..', 'runtime', 'telemetry', 'read.cjs'));
}

// Totals over a factory's sessions. The runtime reports a count only for the
// sessions whose harness can observe it (runtime/telemetry/README.md), so each
// count is summed over those sessions alone and `can` says how many those are.
// An absent count is unknown, never zero.
const COUNTS = ['prompts', 'turns', 'waitMs', 'blockedMs', 'tools', 'toolFails', 'testFails', 'permissions', 'compactions', 'failedTurns'];
const ACTS = { tests: 'test', commits: 'commit', pushes: 'push', prsOpened: 'pr.create', prsMerged: 'pr.merge', launches: 'spawn' };

// One session in the console's shape: the runtime's idle gap before input is the
// console's `waitMs`, acts exist only where the harness reports tool events, and a
// matched launch is a parent link marked unconfirmed, never proven ancestry.
function shape(s) {
  const { promptGapMs, unconfirmedSpawnFrom, ...rest } = s;
  const out = { ...rest, waitMs: promptGapMs };
  if (unconfirmedSpawnFrom) Object.assign(out, { parent: unconfirmedSpawnFrom, parentFrom: 'unconfirmed-spawn' });
  return out;
}

function totals(sessions) {
  const t = { sessions: sessions.length, can: { acts: 0 }, byHarness: {} };
  for (const k of [...COUNTS, ...Object.keys(ACTS)]) t[k] = 0;
  for (const k of COUNTS) t.can[k] = 0;
  for (const s of sessions) {
    for (const k of COUNTS) if (Number.isFinite(s[k])) { t[k] += s[k]; t.can[k] += 1; }
    if (s.acts) { t.can.acts += 1; for (const [k, act] of Object.entries(ACTS)) t[k] += s.acts[act] || 0; }
    const h = t.byHarness[s.harness] || (t.byHarness[s.harness] = { sessions: 0, prompts: 0, last: 0 });
    h.sessions += 1; h.prompts += s.prompts || 0; h.last = Math.max(h.last, s.end);
  }
  return t;
}

function collect(factories, now = Date.now(), env = process.env, days = DAYS) {
  const { load, summarize } = reader();
  const events = load({ days, env, now });
  const sessions = summarize(events).map(shape);
  const calls = new Map();
  for (const event of events) {
    if (event.event !== 'tool' || !event.session || !event.project) continue;
    const key = JSON.stringify([event.project,event.session]);
    if (!calls.has(key)) calls.set(key,new Map());
    const counts = calls.get(key);
    const name = typeof event.tool === 'string' && /^[\w.:-]{1,100}$/.test(event.tool) ? event.tool : 'Unnamed tool';
    counts.set(name,(counts.get(name)||0)+1);
  }
  const roots = factories.map(f => [f.id, real(f.root)]);
  const perFactory = Object.fromEntries(factories.map(f => [f.id, []]));
  for (const s of sessions) {
    const hit = roots.find(([, root]) => s.project === root);
    if (hit) perFactory[hit[0]].push({...s, hookTools:[...(calls.get(JSON.stringify([s.project,s.session])) || [])]});
  }
  // Whether a factory's main checkout carries the hooks at all: without them no event can arrive.
  const installed = Object.fromEntries(roots.map(([id, root]) => [id, ['.brainfab/telemetry', '.agent-brain/telemetry' /* migration (FAC-102): a factory on an earlier version */, 'runtime/telemetry'].some(dir => fs.existsSync(path.join(root, dir, 'collect.cjs')))]));
  return { windowDays: days, perFactory, installed, totals: Object.fromEntries(Object.entries(perFactory).map(([id, list]) => [id, totals(list)])) };
}

module.exports = { collect, totals };
