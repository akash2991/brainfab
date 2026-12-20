'use strict';
const {DAY} = require('./util');

// Resolve project names before joining. Never assign a case collision by order.
function projectMap(factories, names) {
  const out = new Map();
  for (const name of names) {
    if (!name || typeof name !== 'string') continue;
    let matches = factories.filter(f => f.langfuseProject === name);
    if (!matches.length) matches = factories.filter(f => f.langfuseProject?.toLowerCase() === name.toLowerCase());
    if (!matches.length && name === 'brainfab') matches = factories.filter(f => f.brain && f.id === 'agent-skills' && f.langfuseProject === 'agent-skills');
    if (matches.length === 1) out.set(name, matches[0].id);
  }
  return out;
}

const key = (factory,harness,session) => JSON.stringify([factory,harness,session]);
// Add direct generations to existing hook records only. Never allocate a
// project total to a ticket, or roll a child's price into its parent.
function attachUsage(work, spend, now) {
  if (!work.ok || !spend.ok) return;
  const matched = new Map();
  for (const [factory, rows] of Object.entries(work.perFactory)) {
    for (const row of rows) {
      if (!row.harness || !row.session) continue;
      const id = key(factory,row.harness,row.session);
      matched.set(id, matched.has(id) ? null : row);
    }
  }
  const unique = new Map();
  for (const o of spend.generations) if (o.id) unique.set(o.id,o);
  for (const o of unique.values()) {
    const at = Date.parse(o.startTime);
    if (!Number.isFinite(at) || at < now-work.windowDays*DAY || at > now) continue;
    const m = o.metadata || {};
    const row = matched.get(key(spend.projectIds.get(m.projectName),m.harness,m.nativeSessionId));
    if (!row) continue;
    const u = row.usage ||= {calls:0, tokens:null, cost:null, unpriced:0, missingTokens:0, partial:spend.truncated};
    u.calls++;
    const tokens=o.totalUsage ?? o.usageDetails?.total;
    if (Number.isFinite(tokens)) u.tokens=(u.tokens ?? 0)+tokens;
    else u.missingTokens++;
    if (Number.isFinite(o.totalCost)) u.cost=(u.cost ?? 0)+o.totalCost;
    else u.unpriced++;
  }
}
module.exports={attachUsage,projectMap};
