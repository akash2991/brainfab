'use strict';
const localTime = iso => iso ? esc(new Date(iso).toLocaleString()) : 'not reported';
function projectOverview(fs) {
  if (route().scope === 'all') return `<h3>Factory maintenance &amp; delivery</h3><div class="list">${fs.map(f=>`<a class="shift" href="#/${encodeURIComponent(f.id)}/home"><strong>${esc(f.name)}</strong><span>${f.brain ? 'Maintain BrainFab · skills, personas and evals' : 'Build with BrainFab · repository delivery'}</span><span>Inspect →</span></a>`).join('')}</div>`;
  const f=fs[0];
  if (!f) return '';
  const id=encodeURIComponent(f.id);
  const card=(title,value,note)=>`<div class="card"><label>${title}</label><b>${value ?? 'Unknown'}</b><span>${note}</span></div>`;
  const links=`<p><a href="#/${id}/skills">Observed skill reads &amp; calls</a> · <a href="#/${id}/employees">Agent lineage</a> · <a href="#/${id}/flow">Delivery evidence</a></p>`;
  if (!f.brain) {
    const t=f.tickets,p=f.prs;
    return `<h3>Repository delivery · ${esc(f.name)}</h3><div class="cards">${card('In progress',t.ok?t.inFlight.length:null,'Linear started tickets')}${card('Open PRs',p.ok?p.open.length:null,'GitHub sample')}${card('Merged',p.ok?p.merged7d.length:null,'Last 7 days')}${card('Blocked',t.ok?t.blocked.length:null,'Linear blocked tickets')}</div>${links}<p class="note">This repository only. Delivery does not prove that a particular skill caused an outcome.</p>`;
  }
  const m=f.inventory;
  const heading='<h3>BrainFab maintenance</h3>';
  if (!m?.ok) return heading+'<p>Inventory and eval evidence unavailable.</p>'+links;
  const g=m.grades;
  return `${heading}<div class="cards">${card('Skills',m.skills.length,'Manifest and SKILL.md')}${card('Agent personas',m.personas.length,'Definitions, not live workers')}${card('Eval coverage',`${m.cases.length}/${m.skills.length}`,'Skills with a case file')}${card('Eval checks passed',g?.reports?`${g.passed}/${g.total}`:null,g?.reports?`Passed / graded checks in ${g.reports} saved reports`:'No valid saved grading reports')}</div>
    <p class="note">Registered checkout HEAD ${esc(m.revision)} · 30-day commits touching skills: ${m.changes.skills}, agents: ${m.changes.agents}, evals: ${m.changes.evals}. A commit can touch several areas. Changes do not establish improvement.</p>
    <section class="delivery"><details><summary>Inspect inventory and evaluation evidence</summary><div class="stage"><strong>Agent personas</strong><p>${m.personas.map(esc).join(' · ')}</p><strong>Skills</strong><p>${m.skills.map(s=>esc(s)+(m.cases.includes(s)?'':' (no case file)')).join(' · ')}</p><p>Run count and before/after comparison unavailable. Local evals/results grade files can be overwritten; case files are not runs. ${g?.invalid?`${g.invalid} invalid reports excluded.`:''}</p></div></details></section>${links}`;
}
function sources(fs) {
  return `<p>Checked is when collection finished, not the latest event. A successful query does not imply complete history. Missing sources and measurements are not zeros.</p>${fs.map(f => {
    const {tickets:t,prs:p,work:w,spend:s,orchestrator:o} = f;
    const rows = {
      Herdr: () => `${f.agents.length} attached agents · ${f.tabInventoryComplete ? 'tab inventory queried' : 'partial tab inventory'}`,
      Linear: () => `${t.stages.length} recently updated tickets in 7 days${t.partial?' (capped)':''} · ${t.stages.filter(i=>!i.dwell).length} incomplete histories excluded · ${t.openCount} open${t.openPartial?' (capped)':''} · latest update ${localTime(t.latestUpdate)}`,
      GitHub: () => `${p.sampled} PRs across all states${p.sampled===80?' (limit reached)':''} · latest sampled update ${localTime(p.latestUpdate)}`,
      Langfuse: () => `${s.calls} generations in ${s.windowDays} days · ${s.unpriced} unpriced${s.truncated?' · observation limit reached':''} · latest generation ${localTime(s.lastSeen)}`,
      Telemetry: () => `Local JSONL · ${w.sessions} matched sessions in ${w.windowDays} days · hook files ${w.installed?'present':'not found'}; hook execution and log completeness not guaranteed`,
      SQLite: () => o.present ? `Local orchestrator.db · ${o.sessions.length} sessions (limit 100) · latest activity ${localTime(o.sessions[0]?.last_active_at)}` : 'Local orchestrator.db not present',
    };
    return `<h3>${esc(f.name)}</h3><div class="list">${Object.entries(rows).map(([key,describe])=>{
      const check=f.sourceChecks?.[key];
      return `<div class="source-line"><strong>${key}</strong><span>${check?.ok?describe():'Unavailable'}</span><small>Checked ${localTime(check?.checked)}</small></div>`;
    }).join('')}</div>`;
  }).join('')}`;
}
function delivery(fs) {
  const byFactory = fs.map(f=>{
    const {tickets:t,prs:p}=f;
    const prs = p.ok ? [...p.open,...p.merged7d] : [];
    const blockers = [ ...(t.ok?t.blocked.map(i=>[i.url,`${i.id} · ${i.title}`,i.state]):[]), ...prs.filter(i=>i.blockers?.length).map(i=>[i.url,`#${i.number} · ${i.title}`,i.blockers.join(' · ')]) ];
    return `<section class="delivery"><h3>${esc(f.name)} <small>${blockers.length} observed blockers or holds</small></h3>
      <div class="list">${blockers.map(([url,title,why])=>`<div class="row"><span class="tag warn">${esc(why)}</span><span class="grow">${link(url,title)}</span></div>`).join('') || '<div class="empty">No holds found in available records.</div>'}</div>
      ${t.ok ? `<details><summary>Linear · ${t.stages.length} updated tickets${t.partial?' (sample capped)':''}</summary>${t.stages.map(i=>`<div class="stage"><strong>${link(i.url,`${i.id} · ${i.title}`)}</strong> · ${esc(i.state)}<div>${i.dwell ? Object.entries(i.dwell).map(([state,h])=>`<span>${esc(state)} <b>${hours(h)}</b></span>`).join('') || 'No queued or active interval in window' : 'History exceeds 40 entries — duration unavailable'}</div></div>`).join('')}</details>`:'<p>Linear unavailable</p>'}
      ${p.ok ? `<details><summary>GitHub · ${p.open.length} open and ${p.merged7d.length} merged in 7 days${p.sampled===80?' (sample capped)':''}</summary>${prs.map(i=>`<div class="stage"><strong>${link(i.url,`#${i.number} · ${i.title}`)}</strong><div><span>Opened ${localTime(i.createdAt)}</span><span>${i.mergedAt ? `Merged ${localTime(i.mergedAt)}` : `Open · checks ${esc(i.checks)}`}</span><span>${i.mergedAt?'To merge':'Age at snapshot'} <b>${hours((Date.parse(i.mergedAt || snap.generatedAt)-Date.parse(i.createdAt))/36e5)}</b></span></div></div>`).join('')}</details>`:'<p>GitHub unavailable</p>'}</section>`;
  });
  return `<h3>Delivery evidence</h3><p class="note">Linear dwell sums repeat visits to queued and working states within 7 days. GitHub elapsed time includes weekends, not just active work. Holds reflect current states, not inferred causes. <a href="#/${esc(route().scope)}/sources">Check coverage and freshness →</a></p>${byFactory.join('')}`;
}
