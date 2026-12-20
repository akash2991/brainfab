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

// Totals over a factory's sessions. A count a harness cannot report is summed
// only over the sessions that can, and `can` says how many those are.
function totals(sessions) {
  const t = { sessions: sessions.length, prompts: 0, turns: 0, waitMs: 0, blockedMs: 0, tools: 0, toolFails: 0, tests: 0, testFails: 0, commits: 0, pushes: 0, prsOpened: 0, prsMerged: 0, launches: 0,
    permissions: 0, compactions: 0, failedTurns: 0, can: { permissions: 0, compactions: 0, failedTurns: 0 }, byHarness: {} };
  for (const s of sessions) {
    t.prompts += s.prompts; t.turns += s.turns; t.waitMs += s.waitMs; t.blockedMs += s.blockedMs; t.tools += s.tools; t.toolFails += s.toolFails;
    t.tests += s.acts.test || 0; t.testFails += s.testFails; t.commits += s.acts.commit || 0; t.pushes += s.acts.push || 0;
    t.prsOpened += s.acts['pr.create'] || 0; t.prsMerged += s.acts['pr.merge'] || 0; t.launches += s.acts.spawn || 0;
    for (const k of ['permissions', 'compactions', 'failedTurns']) if (s[k] !== undefined) { t[k] += s[k]; t.can[k] += 1; }
    const h = t.byHarness[s.harness] || (t.byHarness[s.harness] = { sessions: 0, prompts: 0, last: 0 });
    h.sessions += 1; h.prompts += s.prompts; h.last = Math.max(h.last, s.end);
  }
  return t;
}

function collect(factories, now = Date.now(), env = process.env) {
  const { load, summarize } = reader();
  const events = load({ days: DAYS, env, now }).filter(e => {
    const at = Date.parse(e.t);
    return at >= now - DAYS * 864e5 && at <= now;
  });
  const sessions = summarize(events);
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
  const installed = Object.fromEntries(roots.map(([id, root]) => [id, ['.agent-brain/telemetry', 'runtime/telemetry'].some(dir => fs.existsSync(path.join(root, dir, 'collect.cjs')))]));
  return { windowDays: DAYS, perFactory, installed, totals: Object.fromEntries(Object.entries(perFactory).map(([id, list]) => [id, totals(list)])) };
}

module.exports = { collect, totals };
