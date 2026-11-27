'use strict';
// Builds the megafactory's snapshot: every registered factory's sources, then the
// totals and the one list that matters most, what waits on the owner.
const path = require('node:path');
const { run, source } = require('./util');
const registry = require('./registry');
const herdr = require('./collect/herdr');
const github = require('./collect/github');
const linear = require('./collect/linear');
const langfuse = require('./collect/langfuse');
const orchestrator = require('./collect/orchestrator');

// A factory's checkouts: its root and every linked worktree, so an agent working
// in a worktree is counted under its factory.
async function checkouts(root) {
  try {
    const out = await run('git', ['-C', root, 'worktree', 'list', '--porcelain']);
    return out.split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9));
  } catch { return [root]; }
}

const under = (dir, roots) => roots.some(r => dir === r || dir.startsWith(r + path.sep));

function needsYou(f) {
  const items = [];
  for (const a of f.agents) if (a.status === 'blocked') items.push({ kind: 'agent', factory: f.id, text: `${a.label || a.title || a.pane} is waiting for your answer`, ref: a.pane });
  if (f.tickets.ok) for (const t of f.tickets.blocked) items.push({ kind: 'ticket', factory: f.id, text: `${t.id} is Blocked: ${t.title}`, url: t.url });
  if (f.prs.ok) for (const p of f.prs.open) {
    if (p.draft) continue;
    if (p.checks === 'failing') items.push({ kind: 'pr', factory: f.id, text: `PR #${p.number} has failing checks: ${p.title}`, url: p.url });
    else if (p.checks !== 'running') items.push({ kind: 'pr', factory: f.id, text: `PR #${p.number} is open and waits for a merge decision: ${p.title}`, url: p.url });
  }
  return items;
}

async function build(now = Date.now()) {
  const factories = registry.load();
  const [live, spend] = await Promise.all([source(() => herdr.collect()), source(() => langfuse.collect(factories, now))]);
  const out = await Promise.all(factories.map(async f => {
    const [roots, prs, tickets, orch] = await Promise.all([
      checkouts(f.root), source(() => github.collect(f, now)), source(() => linear.collect(f, now)), source(async () => orchestrator.collect(f)),
    ]);
    const agents = live.ok ? live.agents.filter(a => a.cwd && under(a.cwd, roots)) : [];
    const fac = {
      id: f.id, name: f.name, brain: f.brain, repo: f.repo, linearTeam: f.linearTeam, root: f.root,
      agents, prs, tickets, orchestrator: orch,
      spend: spend.ok ? { ok: true, windowDays: spend.windowDays, truncated: spend.truncated, ...spend.perFactory[f.id] } : spend,
      sources: { herdr: live.ok ? null : live.error, github: prs.ok ? null : prs.error, linear: tickets.ok ? null : tickets.error, langfuse: spend.ok ? null : spend.error },
    };
    fac.needsYou = needsYou(fac);
    return fac;
  }));
  const sum = fn => out.reduce((n, f) => n + (fn(f) || 0), 0);
  const assigned = new Set(out.flatMap(f => f.agents.map(a => a.pane)));
  return {
    generatedAt: new Date(now).toISOString(),
    registry: registry.file(),
    langfuseUrl: spend.ok ? spend.baseUrl : null,
    factories: out,
    // Agents running outside every registered factory: visible, so nothing is silently dropped.
    unassignedAgents: live.ok ? live.agents.filter(a => !assigned.has(a.pane)) : [],
    totals: {
      needsYou: sum(f => f.needsYou.length),
      running: sum(f => f.agents.filter(a => a.status === 'working').length),
      agents: sum(f => f.agents.length),
      landedToday: sum(f => f.prs.ok && f.prs.mergedToday.length),
      landed7d: sum(f => f.prs.ok && f.prs.merged7d.length),
      queued: sum(f => f.tickets.ok && f.tickets.queued),
      spentToday: sum(f => f.spend.ok && f.spend.today),
      spent7d: sum(f => f.spend.ok && f.spend.d7),
    },
  };
}

module.exports = { build, needsYou };
