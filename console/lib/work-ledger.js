'use strict';
const { DAY } = require('./util');

// Map the known BrainFab rename only when another factory has not claimed it.
// Case variants are accepted only for one unambiguous registration.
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

function workLedger(factories, observations, now) {
  const groups = new Map(factories.map(f => [f.id,new Map()]));
  const projects = projectMap(factories,new Set(observations.map(o=>o.metadata?.projectName)));
  const unique = new Map();
  for (const o of observations) if (o.id) unique.set(o.id,o);
  for (const o of unique.values()) {
    const m=o.metadata || {}, at=Date.parse(o.startTime);
    const group=groups.get(projects.get(m.projectName));
    if (!group || !Number.isFinite(at) || at < now-7*DAY || at > now) continue;
    const id=typeof m.runId==='string' && m.runId.trim() ? m.runId : null;
    if (!id && o.type!=='GENERATION') continue;
    if (!group.has(id)) group.set(id,{at,tickets:new Set(),harnesses:new Set(),outcomes:new Set(),calls:0,unpriced:0,cost:null,tools:0,failures:0,unattributed:!id});
    const row=group.get(id);
    row.at=Math.max(row.at,at);
    if (m.ticketId) row.tickets.add(m.ticketId);
    if (m.harness) row.harnesses.add(m.harness);
    if (o.type==='AGENT' && m.outcome) row.outcomes.add(m.outcome);
    if (o.type==='TOOL') { row.tools++; if (m.outcome==='error') row.failures++; }
    if (o.type==='GENERATION') {
      row.calls++;
      if (Number.isFinite(o.totalCost)) row.cost=(row.cost ?? 0)+o.totalCost;
      else row.unpriced++;
    }
  }
  return Object.fromEntries([...groups].map(([factory,group])=>[factory,[...group.values()].map(r=>({
    ...r, tickets:[...r.tickets], harnesses:[...r.harnesses], outcomes:[...r.outcomes],
  }))]));
}
module.exports={workLedger,projectMap};
