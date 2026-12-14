'use strict';
// Match only the attached pane; a reused label is not a session identity.
function assignment(f, n) {
  const s = n.live && n.pane && f.orchestrator.sessions?.find(s => s.workerPane === n.pane);
  if (s) return `S${s.id} · ${s.title}${s.ticket ? ' · ' + s.ticket : ''}`;
  const ticket = n.ticket && f.tickets.inFlight?.find(t => t.id === n.ticket);
  return ticket ? `${ticket.id} · ${ticket.title}` : n.ticket || 'Assignment not reported';
}
function onShift(fs) {
  const workers = fs.flatMap(f => f.agents.filter(a => ['working','blocked'].includes(a.status)).map(a => ({f,a})));
  if (!workers.length) return '';
  return `<h3>On shift <small>Working or waiting for input</small></h3><div class="list">${workers.map(({f,a}) => `<a class="shift" href="${esc(agentHref(f.id,{session:a.session || a.pane}))}"><span><b>${esc(a.label || a.pane)}</b> · ${esc(f.name)}</span><span>${esc(assignment(f,{...a,live:true}))}</span><strong>${esc(a.status)} →</strong></a>`).join('')}</div>`;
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
