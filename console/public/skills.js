'use strict';
function workerName(n) {
  if (n.fixedName || n.workerId != null) return [n.fixedName,n.workerId].filter(v=>v!=null).join(' · ');
  if (n.sessionNumber != null) return `Session S${n.sessionNumber}`;
  return n.agentName || (n.session && n.session!==n.pane ? `Session · ${n.session.slice(-10)}` : 'Worker identity unknown');
}
function workerHistory(s) {
  const w=s.identity;
  const parts = [w?.fixed_name, w?.worker_id, w?.current_name, w?.predecessor_id != null && `Predecessor S${w.predecessor_id}`, w?.delegated_by != null && `Delegated by S${w.delegated_by}`,
    ...(s.successors || []).map(id=>`Successor S${id}`), ...(s.children || []).map(id=>`Child S${id}`),
    ...(s.handoffs || []).map(h=>`${h.action}: ${h.state}`)].filter(v=>v!==false && v!=null);
  return parts.length ? `<small>${esc(parts.join(' · '))}</small>` : '';
}
function nextStep(f,n) {
  const s=f.orchestrator.sessions?.find(s=>n.live && n.pane && s.workerPane===n.pane);
  const ticket=s?.ticket || n.ticket;
  const holds = ticket ? (f.prs.open||[]).filter(p=>p.ticket===ticket).flatMap(p=>p.blockers||[]) : [];
  if (ticket && f.tickets.blocked?.some(t=>t.id===ticket)) holds.push('Linear: blocked');
  if (n.live && n.status==='blocked') holds.push('Herdr: waiting for input');
  const elapsed = Date.parse(snap.generatedAt)-Date.parse(n.assignedAt);
  return `${s ? workerHistory(s) : ''}<p class="note">${elapsed>=0 ? `Session age ${dur(elapsed)} · ` : ''}Holds: ${esc(holds.join(' · ') || 'none reported')} · Next checkpoint: not reported · ETA: unknown</p>`;
}
function usageBreakdown(n) {
  if (!n.usage?.length && !n.work?.hookTools?.length) return '<p>No matched skill or tool evidence.</p>';
  const list = entries => entries?.length ? entries.map(([k,v])=>`${esc(k)} × ${v}`).join(' · ') : 'Not reported';
  return `${(n.usage || []).map(g=>`<div class="stage"><strong>${esc(g.ticket || 'Ticket unknown or ambiguous')}</strong> · ${g.runs} observed runs
    <div>Loaded / read (runs): ${list(g.loaded)}</div><div>Explicit invocation (runs): ${list(g.invoked)}</div><div>Tool calls: ${list(g.tools)}</div>
    ${g.unscoped?'<p>Some skill metadata lacked run IDs and was excluded.</p>':''}
    ${g.loaded.some(([,count])=>count>1)?'<p>Repeated across runs. Inspect the trace for context; repetition alone does not show waste.</p>':''}</div>`).join('')}
    ${n.work?.hookTools?.length?`<div class="stage">Local hooks · 7 days · session-wide tool events: ${list(n.work.hookTools)}. Not added to Langfuse counts.</div>`:''}` || '<p>No matched skill or tool evidence.</p>';
}
function skills(fs) {
  const workers=[];
  for (const f of fs) {
    function visit(n) { workers.push({f,n}); n.children.forEach(visit); }
    f.tree.forEach(visit);
  }
  const hasSkills=n=>n.usage?.some(g=>g.loaded.length||g.invoked.length);
  const score=n=>hasSkills(n)?3:n.tools?.length||n.work?.hookTools?.length?2:n.live?1:0;
  workers.sort((a,b)=>score(b.n)-score(a.n));
  return `<p>Langfuse · 14 days · ${workers.filter(({n})=>hasSkills(n)).length} of ${workers.length} workers in the visible agent trees have named skill evidence. Ended roots are retained for 7 days. <a href="#/${esc(route().scope)}/sources">Source coverage</a></p>
  <p class="note">A read is not an invocation. Skill counts measure distinct runs reporting each name, not repeated reads inside one run. TOOL observations count individual calls, not available tools. Tool availability and missing events are unknown. Local hooks are shown separately. Select a worker for lineage and the latest authorized trace.</p>
  ${workers.map(({f,n})=>`<section class="delivery"><details ${hasSkills(n)?'open':''}><summary>${esc(f.name)} / ${esc(workerName(n))} · ${esc(n.status)} · ${esc(assignment(f,n))}</summary><div class="stage"><a href="${esc(agentHref(f.id,n))}">Inspect worker and trace →</a>${n.partial?' · Partial sample':''}</div>${usageBreakdown(n)}</details></section>`).join('')}`;
}
