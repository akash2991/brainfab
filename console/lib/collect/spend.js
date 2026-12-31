'use strict';
// Spend and token use per factory and per session, from factory telemetry's sessions and the token
// counts in each session's own transcript (./transcripts). Replaces the Langfuse reader retired in
// FAC-143/FAC-144; the shapes are the ones the console already draws.
const { DAY, startOfToday } = require('../util');
const transcripts = require('./transcripts');

const WINDOW_DAYS = 14;
const add = (map, key, cost, tokens) => { const e = map[key] || (map[key] = { cost: 0, tokens: 0, calls: 0 }); e.cost += cost || 0; e.tokens += tokens; e.calls += 1; };
const localDay = at => new Date(at - new Date(at).getTimezoneOffset() * 6e4).toISOString().slice(0, 10);

// `work` is telemetry's collect() result: perFactory lists of sessions with harness, persona, ticket and times.
// `parents` maps a native session id to the native id of the session that delegated it (the orchestrator record).
function collect(factories, work, now = Date.now(), { parents = new Map(), env = process.env } = {}) {
  const since = now - WINDOW_DAYS * DAY, today = startOfToday(now);
  // Oldest first, so a response a resumed session copied stays with the session that made it.
  const ids = factories.flatMap(f => work.perFactory[f.id] || []).sort((a, b) => a.start - b.start).map(s => s.session);
  const rows = transcripts.usage(ids, since, env, now);
  const perFactory = {}, sessions = [];
  for (const f of factories) {
    const s = perFactory[f.id] = { today: 0, d7: 0, d14: 0, calls: 0, unpriced: 0, lastSeen: null, byDay: {}, byModel: {}, byPersona: {}, byTicket: {} };
    for (const w of work.perFactory[f.id] || []) {
      const node = { session: w.session, factory: f.id, harness: w.harness, persona: w.persona || null, ticket: w.ticket || null,
        model: w.model || null, turns: w.turns ?? null, start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString(),
        status: w.ended ? 'ended' : 'quiet', parent: parents.get(w.session) || null, parentFrom: parents.has(w.session) ? 'orchestrator' : null,
        // Skills the session called explicitly (telemetry records the Skill tool's argument), as one run.
        usage: w.skills?.length ? [{ ticket: w.ticket || null, runs: 1, loaded: [], invoked: w.skills.map(skill => [skill, 1]), tools: [], unscoped: 0 }] : [],
        calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, priced: null, cost: null };
      for (const r of rows.get(w.session) || []) {
        const tokens = r.input + r.output + r.cacheRead + r.cacheWrite;
        const iso = new Date(r.at).toISOString();
        s.calls += 1; node.calls += 1;
        for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) node[k] += r[k];
        if (r.cost == null) s.unpriced += 1;
        else {
          node.priced = (node.priced || 0) + r.cost;
          s.d14 += r.cost;
          if (r.at >= today) s.today += r.cost;
          if (now - r.at < 7 * DAY) s.d7 += r.cost;
        }
        if (!s.lastSeen || iso > s.lastSeen) s.lastSeen = iso;
        add(s.byDay, localDay(r.at), r.cost, tokens);
        add(s.byModel, r.model, r.cost, tokens);
        add(s.byPersona, w.persona || 'unknown', r.cost, tokens);
        add(s.byTicket, w.ticket || 'unknown', r.cost, tokens);
      }
      // No transcript found is not zero use: every count stays unknown.
      if (!node.calls) for (const k of ['calls', 'input', 'output', 'cacheRead', 'cacheWrite']) node[k] = null;
      node.cost = node.calls ? node.priced : null;
      sessions.push(node);
    }
  }
  return { windowDays: WINDOW_DAYS, truncated: false, perFactory, sessions };
}

module.exports = { collect, WINDOW_DAYS };
