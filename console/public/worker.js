'use strict';
// Match only the attached pane; a reused label is not a session identity.
function assignment(f, n) {
  const s = n.live && n.pane && f.orchestrator.sessions?.find(s => s.workerPane === n.pane);
  if (s) return `S${s.id} · ${s.title}${s.ticket ? ' · ' + s.ticket : ''}`;
  const ticket = n.ticket && f.tickets.inFlight?.find(t => t.id === n.ticket);
  return ticket ? `${ticket.id} · ${ticket.title}` : n.ticket || 'Assignment not reported';
}
// One placement can occur more than once in a daemon response. Never merge
// different panes, sessions or factories merely because their labels match.
function uniquePlacements(agents) {
  const seen = new Map();
  for (const a of agents) {
    const id = a.pane ? JSON.stringify([a.workspace,a.tab,a.pane,a.session]) : Symbol();
    const old = seen.get(id);
    if (!old || (a.activityAt || '') >= (old.activityAt || '')) seen.set(id,a);
  }
  return [...seen.values()];
}
function checkoutLabel(f,a) {
  return a.cwd && a.cwd !== f.root ? a.cwd.split('/').filter(Boolean).pop() : f.name;
}
function placement(f,a) {
  const tab = a.label ? `Herdr tab “${a.label}”` : 'Herdr tab label unavailable';
  return `${tab}${a.paneLabel ? ` · pane “${a.paneLabel}”` : ''} · ${checkoutLabel(f,a)} · ${a.tab || 'tab unknown'} / ${a.pane || 'pane unknown'}`;
}
function workerPlacement(f,n) {
  const a = n.live && f.agents.find(a=>a.pane===n.pane && (a.session||a.pane)===n.session);
  return a ? `<p class="note">${esc(aliasOf(a))} · ${esc(placement(f,a))}</p>` : '';
}
function aliasOf(a) {
  return a.fixedName || `${a.persona || 'Worker'} ${a.workerRef || a.pane || 'unidentified'}`;
}
function roster(f) {
  if (f.sources.herdr) return '<p>Live tab inventory unavailable.</p>';
  const rows = f.agents.map(a => {
    const s = f.orchestrator.sessions?.find(s => a.pane && s.workerPane === a.pane);
    const ticket = s?.ticket;
    const issue = ticket && f.tickets.inFlight?.find(t=>t.id===ticket);
    const reasons = ticket ? (f.prs.open || []).filter(p=>p.ticket===ticket).flatMap(p=>p.blockers || []) : [];
    if (ticket && f.tickets.blocked?.some(t=>t.id===ticket)) reasons.push('Ticket blocked');
    if (a.status==='blocked') reasons.push('Waiting for input');
    const state = ({done:'Turn finished',recent:'Recent activity',unknown:'Activity unknown',blocked:'Waiting for input',idle:'Idle'})[a.status] || 'Runtime unknown';
    const label = s ? `${aliasOf(a)} · S${s.id}` : aliasOf(a);
    const task = s?.title || issue?.title || `Checkout: ${checkoutLabel(f,a)}`;
    const evidence = issue ? `Linear: ${esc(issue.state)} · ticket updated ${ago(issue.updatedAt)}` : 'No verified progress available';
    const row = `<article class="duty"><div><strong><a href="${esc(agentHref(f.id,{session:a.session||a.pane}))}">${esc(task)}</a></strong><div class="note">${esc(label)}${ticket?' · '+esc(ticket):''}${s?' · work '+esc(s.status):''}</div></div><div><b>${state}</b><div class="note">${esc(placement(f,a))}<br>Pi write: ${localTime(a.activityAt)}</div>${reasons.length?`<p class="hold">${esc([...new Set(reasons)].join(' · '))}</p>`:''}</div><div ${s?`data-report="${esc(f.id)}:${s.id}"`:''}>${evidence}</div></article>`;
    return {row,rank:reasons.length?0:a.status==='recent'?1:s || a.status==='unknown'?2:3};
  }).sort((a,b)=>a.rank-b.rank);
  const tabs=new Set(f.agents.map(a=>a.tab).filter(Boolean));
  const group = rank => rows.filter(r=>r.rank===rank).map(r=>r.row).join('');
  return `<p>${tabs.size} attached tabs · ${f.agents.filter(a=>a.status==='recent').length} with recent activity · ${rows.filter(r=>r.rank===0).length} with reported holds</p>${['Needs attention','Recently active','Attached · idle, turn finished or unconfirmed'].map((label,i)=>group(i)?`<h4>${label}</h4><div class="list">${group(i)}</div>`:'').join('')}${group(3)?`<details><summary>Other attached sessions without assignment data (${rows.filter(r=>r.rank===3).length})</summary>${group(3)}</details>`:''}`;
}
async function refreshReports(f) {
  if (!f.orchestrator.present) return;
  const targets=[...document.querySelectorAll('[data-report]')].filter(el=>el.dataset.report.startsWith(f.id+':'));
  if (!targets.length) return;
  try {
    const r=await fetch('/api/orchestrator?scope='+encodeURIComponent(f.id),{cache:'no-store'});
    if (!r.ok) return;
    const data=await r.json();
    for(const el of targets) {
      const id=el.dataset.report.split(':')[1], s=data.sessions?.[id];
      if (!s || !el.isConnected) continue;
      const latest=data.brief?.filter(b=>b.source===`S${id} report` && b.achieved && b.at).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at))[0];
      const progress=s.summary || latest?.achieved;
      if(progress) el.textContent=`${!s.summary && latest.changedSource?'Earlier verified result':'Reviewed update'} · ${ago(s.summary?s.reportedAt:latest.at)}: ${progress}`;
      else if(s.reportedAt) el.append(` · Report ${ago(s.reportedAt)} (not reviewed)`);
      if(latest?.checkpoint && !latest.changedSource && latest.kind!=='done') el.append(` · Next: ${latest.checkpoint}`);
    }
  } catch { /* Keep the public metadata fallback when private coverage is unavailable. */ }
}
function onShift(fs) {
  const placements = fs.flatMap(f=>f.agents.map(a=>({f,a})));
  function row({f,a}) {
    const s = f.orchestrator.sessions?.find(s=>a.pane && s.workerPane===a.pane);
    const state = ({recent:'Recent activity',unknown:'Activity unknown',done:'Turn finished',idle:'Idle',blocked:'Waiting for input'})[a.status] || 'Activity unknown';
    return `<div class="shift"><span><b>${esc(aliasOf(a))}</b> · ${esc(f.name)}<br><small>${esc(placement(f,a))}</small></span><span><a href="${esc(agentHref(f.id,{session:a.session||a.pane}))}">${esc(s ? [s.ticket,s.title,a.persona].filter(Boolean).join(' · ') : `Checkout: ${checkoutLabel(f,a)}`)}</a>${s?` · <a href="#/${encodeURIComponent(f.id)}/orchestrator/sessions/S${s.id}">S${s.id}</a>`:' · no linked assignment'}</span><span>${state}<br><small>Pi write: ${localTime(a.activityAt)}</small></span></div>`;
  }
  const recent=placements.filter(({a})=>a.status==='recent');
  const unknown=placements.filter(({a})=>!['recent','idle','done'].includes(a.status));
  const rest=placements.filter(({a})=>['idle','done'].includes(a.status));
  return `<h3>On shift <small>Recent worker activity</small></h3><p class="note">Herdr working signal plus a Pi session file update since the prior check, at most 90 seconds old. Not proof of an ongoing turn. First sample or no new write: activity unknown. Aliases are session-scoped.</p>
    <div class="list">${recent.map(row).join('') || '<div class="empty">No confirmed recent signal.</div>'}</div>
    ${unknown.length?`<h4>Attached · waiting or activity unconfirmed</h4><div class="list">${unknown.map(row).join('')}</div>`:''}
    ${rest.length?`<details><summary>Idle or turn finished · ${rest.length} placements</summary>${rest.map(row).join('')}</details>`:''}
    ${route().scope!=='all'?'<p class="note">This project only. <a href="#/all/home">Compare all registered factories →</a></p>':''}`;
}
function evidence(n) {
  if (!n.trace && n.turns == null) return '<h3>Trace evidence</h3><p>No matching Langfuse agent observation in this snapshot. This is not a measurement of zero activity.</p>';
  let trace = '';
  if (n.trace && /^https?:\/\//i.test(snap.langfuseUrl)) {
    const url = new URL(`/project/${encodeURIComponent(n.trace.project)}/traces/${encodeURIComponent(n.trace.id)}`,snap.langfuseUrl);
    trace = link(url.href,'Open latest trace in Langfuse ↗');
  }
  const metrics = [['Input tokens',n.input],['Output tokens',n.output],['Cache read tokens',n.cacheRead],['Cache write tokens',n.cacheWrite],['Priced generations',n.priced == null ? null : money(n.priced)]];
  const calls = n.tools || [];
  const timed = calls.filter(c => Number.isFinite(c.ms)).sort((a,b) => a.ms-b.ms);
  const slow = timed.at(-1), p99 = timed[Math.ceil(timed.length*.99)-1];
  const time = ms => ms == null ? 'Not timed' : `${ms.toLocaleString()} ms`;
  return `<h3>Trace evidence</h3>${trace}<p class="note">Langfuse · 14-day window · observed values only${n.partial ? ' · partial sample (page limit)' : ''}. Missing fields are not zero. Cache writes do not establish cache misses. No prompt text, tool arguments or results are loaded.</p>
  <div class="cards">${metrics.map(([label,value]) => `<div class="card"><label>${label}</label><strong>${value?.toLocaleString() ?? 'Not reported'}</strong></div>`).join('')}</div>
  <h3>Tool calls</h3>${!calls.length ? `<p>${n.tools ? 'No matching TOOL observations. Instrumentation coverage is unknown.' : 'Tool source unavailable.'}</p>` : `<p>${calls.length} observed · ${timed.length} timed${slow ? ` · p99 ${time(p99.ms)} (nearest rank) · Slowest: ${esc(slow.name)} — ${time(slow.ms)}` : ''}</p><details><summary>Inspect individual calls</summary>${calls.map(c => `<div class="row"><strong class="grow">${esc(c.name)}</strong><span>${esc(new Date(c.at).toLocaleString())}</span><span>${time(c.ms)}</span></div>`).join('')}</details>`}`;
}
