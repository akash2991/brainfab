'use strict';
// Skill sets are repeated on observations. Count presence once per run, never per span.
function usage(rows) {
  const runs = new Map(), tickets = new Map();
  const group = ticket => {
    if (!tickets.has(ticket)) tickets.set(ticket,{ticket, runs:0, loaded:new Map(), invoked:new Map(), tools:new Map(), unscoped:0});
    return tickets.get(ticket);
  };
  const inc = (m,k) => m.set(k,(m.get(k)||0)+1);
  for (const o of rows) {
    const m=o.metadata || {};
    const ticket=/^[A-Z][A-Z0-9]{0,18}-\d+$/.test(m.ticketId) ? m.ticketId : null;
    if(o.type==='TOOL') inc(group(ticket).tools,typeof m.toolName==='string' && /^[\w.:-]{1,100}$/.test(m.toolName) ? m.toolName : 'Unnamed tool');
    if(!m.runId) { if(m.skillsLoaded?.length || m.skillsInvoked?.length) group(ticket).unscoped++; continue; }
    if(!runs.has(m.runId)) runs.set(m.runId,{tickets:new Set(),loaded:new Set(),invoked:new Set()});
    const run=runs.get(m.runId);
    if(ticket) run.tickets.add(ticket);
    for(const [key,field] of [['loaded','skillsLoaded'],['invoked','skillsInvoked']]) {
      if(!Array.isArray(m[field])) continue;
      for(const skill of m[field]) if(typeof skill==='string' && /^[a-z][a-z0-9:-]{0,127}$/.test(skill)) run[key].add(skill);
    }
  }
  for(const r of runs.values()) {
    const g=group(r.tickets.size===1 ? [...r.tickets][0] : null);
    g.runs++;
    for(const k of ['loaded','invoked']) for(const skill of r[k]) inc(g[k],skill);
  }
  const sorted=m=>[...m].sort((a,b)=>b[1]-a[1]);
  return [...tickets.values()].map(g=>({...g,loaded:sorted(g.loaded),invoked:sorted(g.invoked),tools:sorted(g.tools)}));
}
module.exports={usage};
