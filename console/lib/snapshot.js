'use strict';
// Builds the megafactory's snapshot: every registered factory's sources, then the
// totals and the one list that matters most, what waits on the owner.
const path = require('node:path');
const { run, source } = require('./util');
const registry = require('./registry');
const maintenance = require('./collect/maintenance');
const herdr = require('./collect/herdr');
const github = require('./collect/github');
const linear = require('./collect/linear');
const spendSource = require('./collect/spend');
const orchestrator = require('./collect/orchestrator');
const telemetry = require('./collect/telemetry');

// A factory's checkouts: its root and every linked worktree, so an agent working
// in a worktree is counted under its factory.
async function checkouts(root) {
  try {
    const out = await run('git', ['-C', root, 'worktree', 'list', '--porcelain']);
    return out.split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9));
  } catch { return [root]; }
}

const under = (dir, roots) => roots.some(r => dir === r || dir.startsWith(r + path.sep));

// The factory's agents as a tree. A node is a live Herdr agent, a traced session,
// or both joined by session id; a child hangs under the session that started it.
// Roots are live agents plus traced sessions active in the last `days` days.
// `seen` is the factory's telemetry sessions: they add what the hooks derived
// (persona, ticket, which session started which) and what the session did.
function agentTree(agents, traced, now, days = 7, seen = []) {
  const nodes = new Map();
  for (const t of traced) nodes.set(t.session, { ...t, live: false, status: t.status || 'ended', children: [] });
  for (const w of seen) {
    const n = nodes.get(w.session) || { session: w.session, turns: null, cost: null, calls: null, parent: null, live: false, status: w.ended ? 'ended' : 'quiet', children: [],
      start: new Date(w.start).toISOString(), end: new Date(w.end).toISOString() };
    nodes.set(w.session, { ...n, harness: n.harness || w.harness, model: n.model || w.model, persona: n.persona || w.persona, ticket: n.ticket || w.ticket,
      parent: n.parent || w.parent || null, parentFrom: n.parent ? (n.parentFrom || 'orchestrator') : w.parentFrom, pane: w.pane, work: w });
  }
  for (const a of agents) {
    const key = a.session || a.pane;
    const n = nodes.get(key) || { session: key, turns: null, cost: null, calls: null, parent: null, children: [] };
    nodes.set(key, { ...n, workerId:a.workerId, fixedName:a.fixedName, sessionNumber:a.sessionNumber, assignedAt:a.assignedAt, live: true, traced: n.turns != null, status: a.status, label: a.label, title: a.title, pane: a.pane, harness: a.kind || n.harness, persona: a.persona || n.persona });
  }
  const roots = [];
  for (const n of nodes.values()) {
    const parent = n.parent && nodes.get(n.parent);
    if (parent) parent.children.push(n); else roots.push(n);
  }
  const total = n => { n.treeCost = (n.cost || 0) + n.children.reduce((s, c) => s + total(c), 0); n.children.sort((a, b) => (a.start || '').localeCompare(b.start || '')); return n.treeCost; };
  roots.forEach(total);
  const liveIn = n => n.live || n.children.some(liveIn);
  const recent = n => liveIn(n) || (n.end && now - Date.parse(n.end) < days * 864e5);
  const rank = { blocked: 0, working: 1, recent: 1, done: 2, idle: 3, quiet: 4, ended: 5 };
  return roots.filter(recent).sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || (b.end || '').localeCompare(a.end || ''));
}

// The owner queue is a reviewed projection, never a guess from a status flag.
function decisions() {
  try {
    const file = path.join(path.dirname(registry.file()), 'owner-actions.json');
    const rows = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
    return Array.isArray(rows) ? rows : [];
  } catch { return []; }
}
function needsYou(f, reviewed = []) {
  const items = new Map();
  if (!f.tickets.ok) return [];
  for (const row of reviewed) {
    if (row?.factory !== f.id || !row.decision || typeof row.action !== 'string' || !row.action.trim()) continue;
    const t = f.tickets.blocked.find(t => t.id === row.ticket && t.updatedAt && t.updatedAt === row.updatedAt && t.url === row.url);
    if (t) items.set(row.decision, {kind:'ticket',factory:f.id,text:`${t.id} · ${row.action}`,url:t.url,updatedAt:t.updatedAt});
  }
  return [...items.values()];
}

async function build(now = Date.now()) {
  const factories = registry.load();
  const reviewed = decisions();
  const [live, work] = await Promise.all([source(() => herdr.collect()), source(async () => telemetry.collect(factories, now, process.env, spendSource.WINDOW_DAYS))]);
  const out = await Promise.all(factories.map(async f => {
    const [roots, prs, tickets, orch, inventory] = await Promise.all([
      checkouts(f.root), source(() => github.collect(f, now)), source(() => linear.collect(f, now)), source(async () => orchestrator.collect(f, live.ok ? live : null)),
      f.brainfab ? source(() => maintenance.collect(f)) : null,
    ]);
    const agents = live.ok ? live.agents.filter(a => a.cwd && under(a.cwd, roots)) : [];
    for (const agent of agents) {
      const recorded = orch.sessions?.find(s => s.workerPane === agent.pane);
      if (recorded) {
        agent.sessionNumber = recorded.id;
        agent.workerId = recorded.identity?.worker_id;
        agent.fixedName = recorded.identity?.fixed_name;
        agent.assignedAt = recorded.started_at;
      }
    }
    // Which session delegated which, from the orchestrator record: the proven parent links.
    const parents = new Map();
    const byId = new Map((orch.sessions || []).map(s => [s.id, s]));
    for (const s of orch.sessions || []) {
      const from = byId.get(s.identity?.delegated_by);
      if (s.native_session_id && from?.native_session_id) parents.set(s.native_session_id, from.native_session_id);
    }
    const spend = work.ok ? await source(async () => spendSource.collect([f], work, now, { parents })) : work;
    const fac = {
      id: f.id, name: maintenance.displayName(f), brainfab: f.brainfab, inventory, repo: f.repo, linearTeam: f.linearTeam, root: f.root,
      agents, prs, tickets, orchestrator: orch, tabInventoryComplete: live.inventoryComplete,
      sourceChecks: Object.fromEntries(Object.entries({Herdr:live, GitHub:prs, Linear:tickets, Telemetry:work, Usage:spend, SQLite:orch}).map(([k,v]) => [k, {ok:v.ok, checked:v.checked}])),
      tree: agentTree(agents, spend.ok ? spend.sessions.filter(t => t.factory === f.id) : [], now, 7, work.ok ? work.perFactory[f.id] : []),
      work: work.ok ? { ok: true, windowDays: work.windowDays, installed: work.installed[f.id], ...work.totals[f.id] } : work,
      spend: spend.ok ? { ok: true, windowDays: spend.windowDays, truncated: spend.truncated, ...spend.perFactory[f.id] } : spend,
      sources: sourceErrors({ live, prs, tickets, work, spend }),
    };
    fac.needsYou = needsYou(fac, reviewed);
    return fac;
  }));
  const sum = fn => out.reduce((n, f) => n + (fn(f) || 0), 0);
  const assigned = new Set(out.flatMap(f => f.agents.map(a => a.pane)));
  return {
    generatedAt: new Date(now).toISOString(),
    registry: registry.file(),
    factories: out,
    // Agents running outside every registered factory: visible, so nothing is silently dropped.
    unassignedAgents: live.ok ? live.agents.filter(a => !assigned.has(a.pane)) : [],
    totals: {
      needsYou: sum(f => f.needsYou.length),
      recent: sum(f => f.agents.filter(a => a.status === 'recent').length),
      agents: sum(f => f.agents.length),
      landedToday: sum(f => f.prs.ok && f.prs.mergedToday.length),
      landed7d: sum(f => f.prs.ok && f.prs.merged7d.length),
      queued: sum(f => f.tickets.ok && f.tickets.queued),
      spentToday: sum(f => f.spend.ok && f.spend.today),
      spent7d: sum(f => f.spend.ok && f.spend.d7),
    },
  };
}

// The failed sources each page names, so a missing number is never read as zero. Usage without telemetry is
// telemetry's failure, already named.
function sourceErrors({ live, prs, tickets, work, spend }) {
  return { herdr: live.ok ? null : live.error, github: prs.ok ? null : prs.error, linear: tickets.ok ? null : tickets.error,
    telemetry: work.ok ? null : work.error, usage: spend.ok || !work.ok ? null : spend.error };
}

module.exports = { build, needsYou, agentTree, sourceErrors };
