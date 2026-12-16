'use strict';
const localTime = iso => iso ? esc(new Date(iso).toLocaleString()) : 'not reported';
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
