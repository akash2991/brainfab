'use strict';
const localTime = iso => iso ? esc(new Date(iso).toLocaleString()) : 'not reported';
function projectOverview(fs) {
  if (route().scope === 'all') return `<h3>Factory maintenance &amp; delivery</h3><div class="list">${fs.map(f=>`<a class="shift" href="#/${encodeURIComponent(f.id)}/home"><strong>${esc(f.name)}</strong><span>${f.brainfab ? 'Maintain Brainfab · skills, personas and evals' : 'Build with Brainfab · repository delivery'}</span><span>Inspect →</span></a>`).join('')}</div>`;
  const f=fs[0];
  if (!f) return '';
  const id=encodeURIComponent(f.id);
  const card=(title,value,note)=>`<div class="card"><label>${title}</label><b>${value ?? 'Unknown'}</b><span>${note}</span></div>`;
  const links=`<p><a href="#/${id}/skills">Observed skill reads &amp; calls</a> · <a href="#/${id}/employees">Agent lineage</a> · <a href="#/${id}/flow">Delivery evidence</a></p>`;
  if (!f.brainfab) {
    return `<h3>Repository delivery · ${esc(f.name)}</h3>${links}`;
  }
  const m=f.inventory;
  const heading='<h3>Brainfab maintenance</h3>';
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
    return `<section class="delivery"><details><summary>${esc(f.name)} · timing evidence</summary>
      ${t.ok ? t.stages.filter(i=>i.dwell && Object.keys(i.dwell).length).map(i=>`<div class="stage">${link(i.url,i.id)} · ${Object.entries(i.dwell).map(([state,h])=>`${esc(state)} ${hours(h)}`).join(' · ')}</div>`).join('') : '<p>Linear unavailable</p>'}
      ${p.ok ? p.merged7d.map(i=>`<div class="stage">${link(i.url,`#${i.number}`)} · Opened ${localTime(i.createdAt)} → merged ${localTime(i.mergedAt)} · ${hours((Date.parse(i.mergedAt)-Date.parse(i.createdAt))/36e5)}</div>`).join('') : '<p>GitHub unavailable</p>'}</details></section>`;
  });
  return `<h3>Delivery evidence</h3><p class="note">Linear dwell sums repeat visits to queued and working states within 7 days. GitHub elapsed time includes weekends, not just active work. <a href="#/${esc(route().scope)}/sources">Check coverage and freshness →</a></p>${byFactory.join('')}`;
}
