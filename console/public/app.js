'use strict';
// The console page. It renders one snapshot from /api/snapshot and keeps no state
// beyond the current route: #/<factory id or "all">/<page>.
const PAGES = [['home', 'Home'], ['flow', 'Flow'], ['employees', 'Agents'], ['skills','Skills & tools'], ['work', 'Work'], ['spend', 'Spend'], ['runs', 'Sessions'], ['sources', 'Sources'], ['orchestrator','Orchestrator']];
const COLORS = ['#4d8dff', '#f5b83d', '#a78bfa', '#2fd08c', '#f2674f', '#5ec7d8', '#d98bd0', '#9aa7ab'];
let snap = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '$' + (n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hours = h => h == null ? '–' : h < 1 ? Math.round(h * 60) + 'm' : h < 48 ? h.toFixed(1) + 'h' : (h / 24).toFixed(1) + 'd';
const ago = iso => { if (!iso) return 'never'; const m = (Date.now() - Date.parse(iso)) / 6e4; return m < 60 ? Math.round(m) + 'm ago' : m < 2880 ? Math.round(m / 60) + 'h ago' : Math.round(m / 1440) + 'd ago'; };
const dur = ms => ms == null ? '–' : ms < 6e4 ? Math.round(ms / 1e3) + 's' : hours(ms / 36e5);
const route = () => { const [, scope = 'all', page = 'home'] = location.hash.split('/'); return { scope, page }; };
const scoped = () => { const { scope } = route(); return scope === 'all' ? snap.factories : snap.factories.filter(f => f.id === scope); };
const medianOf = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sum = (fs, fn) => fs.reduce((n, f) => n + (fn(f) || 0), 0);
const link = (url, text) => url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(text)}</a>` : esc(text);
const merge = (fs, pick) => { const out = {}; for (const f of fs) for (const [k, v] of Object.entries(pick(f) || {})) { const e = out[k] || (out[k] = { cost: 0, tokens: 0, calls: 0 }); e.cost += v.cost; e.tokens += v.tokens; e.calls += v.calls; } return out; };

// Sources that failed are named on every page, so a missing number is never read as zero.
function sourceNotes(fs) {
  const notes = [];
  for (const f of fs) for (const [src, err] of Object.entries(f.sources)) if (err) notes.push(`${f.name}: ${src} unavailable (${err})`);
  return notes.length ? `<p class="note">${notes.map(esc).join(' · ')}</p>` : '';
}

function home(fs) {
  const needs = fs.flatMap(f => f.needsYou.map(n => ({ ...n, name: f.name })));
  const running = sum(fs, f => f.agents.filter(a => a.status === 'working').length);
  const agents = sum(fs, f => f.agents.length);
  const flight = fs.flatMap(f => f.tickets.ok ? f.tickets.inFlight.map(t => ({ ...t, name: f.name })) : []);
  return `
  <div class="status ${needs.length ? 'warn' : 'ok'}"><span class="dot ${needs.length ? 'blocked' : 'done'}"></span>
    ${needs.length ? `${needs.length} thing${needs.length > 1 ? 's' : ''} wait on you` : 'Nothing waits on you'} · ${running} of ${agents} agents working</div>
  <div class="cards">
    <div class="card"><label>Landed today</label><b>${sum(fs, f => f.prs.ok && f.prs.mergedToday.length)}</b><span>PRs merged · ${sum(fs, f => f.prs.ok && f.prs.merged7d.length)} in 7 days</span></div>
    <div class="card"><label>Agents</label><b>${running}</b><span>working of ${agents} open</span></div>
    <div class="card"><label>Queued</label><b>${sum(fs, f => f.tickets.ok && f.tickets.queued)}</b><span>tickets ready · ${sum(fs, f => f.tickets.ok && f.tickets.backlog)} in backlog</span></div>
    <div class="card"><label>Spent today</label><b>${money(sum(fs, f => f.spend.ok && f.spend.today))}</b><span>${money(sum(fs, f => f.spend.ok && f.spend.d7))} in 7 days</span></div>
  </div>
  ${projectOverview(fs)}
  <section class="floor"><div class="floor-heading"><span class="eyebrow">Live operations</span><h3>Factory floor</h3><p>Select a station to inspect its agents.</p></div><div class="stations">${fs.map(f => {
    const active = f.agents.filter(a => a.status === 'working').length;
    return `<a class="station${active && !f.sources.herdr ? ' active' : ''}" href="#/${encodeURIComponent(f.id)}/employees"><span class="machine" aria-hidden="true"><i></i><i></i><i></i></span><strong>${esc(f.name)}</strong><span>${f.sources.herdr ? 'Agent status unavailable' : `${active} working · ${f.agents.length} open`}</span></a>`;
  }).join('') || '<p>No registered stations.</p>'}</div></section>
  ${onShift(fs)}
  <h3>Needs you <small>${needs.length}</small></h3>
  <div class="list">${needs.length ? needs.map(n => `<div class="row"><span class="tag ${n.kind === 'agent' ? 'warn' : ''}">${esc(n.kind)}</span><span class="tag">${esc(n.name)}</span><span class="grow">${link(n.url, n.text)}</span></div>`).join('') : '<div class="empty">Nothing needs you.</div>'}</div>
  ${route().scope === 'all' ? `<h3>Factories</h3><div class="list"><table><tr><th>Factory</th><th class="r">Needs you</th><th class="r">Working</th><th class="r">Landed 7d</th><th class="r">In flight</th><th>Bottleneck (7d)</th><th class="r">Spent 7d</th></tr>
    ${fs.map(f => `<tr><td><a href="#/${f.id}/home">${esc(f.name)}</a>${f.brain ? ' <span class="tag">brain</span>' : ''}</td><td class="r">${f.needsYou.length}</td><td class="r">${f.agents.filter(a => a.status === 'working').length} / ${f.agents.length}</td>
      <td class="r">${f.prs.ok ? f.prs.merged7d.length : '–'}</td><td class="r">${f.tickets.ok ? f.tickets.inFlight.length : '–'}</td><td>${f.tickets.ok && f.tickets.bottleneck ? `${esc(f.tickets.bottleneck.state)} · ${hours(f.tickets.bottleneck.hours)}` : '–'}</td><td class="r">${f.spend.ok ? money(f.spend.d7) : '–'}</td></tr>`).join('')}</table></div>` : ''}
  <h3>In flight <small>${flight.length} tickets being worked</small></h3>
  <div class="list">${flight.length ? flight.slice(0, 40).map(t => `<div class="row"><span class="tag">${esc(t.id)}</span><span class="grow">${link(t.url, t.title)}</span><span class="tag">${esc(t.state)}</span><span class="muted num">${ago(t.updatedAt)}</span></div>`).join('') : '<div class="empty">No ticket is in a started state.</div>'}</div>`;
}

function flow(fs) {
  const hrs = {};
  for (const f of fs) if (f.tickets.ok) for (const [s, h] of Object.entries(f.tickets.timeInState)) hrs[s] = (hrs[s] || 0) + h;
  const states = Object.entries(hrs).sort((a, b) => b[1] - a[1]);
  const total = states.reduce((n, [, h]) => n + h, 0);
  const counts = {};
  for (const f of fs) if (f.tickets.ok) for (const [s, n] of Object.entries(f.tickets.byState)) counts[s] = (counts[s] || 0) + n;
  const open = fs.flatMap(f => f.prs.ok ? f.prs.open.map(p => ({ ...p, name: f.name })) : []);
  const partial = fs.some(f => f.tickets.ok && f.tickets.partial);
  return `
  <div class="cards">
    <div class="card"><label>PR opened → merged</label><b>${hours(medianOf(fs.flatMap(f => f.prs.ok ? f.prs.merged7d.map(p => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / 36e5) : [])))}</b><span>median, 7 days</span></div>
    <div class="card"><label>Landed</label><b>${sum(fs, f => f.tickets.ok && f.tickets.landed7d)}</b><span>tickets done in 7 days</span></div>
    <div class="card"><label>Open PRs</label><b>${open.length}</b><span>${open.filter(p => p.checks === 'failing').length} failing checks</span></div>
    <div class="card"><label>Blocked</label><b>${sum(fs, f => f.tickets.ok && f.tickets.blocked.length)}</b><span>tickets</span></div>
  </div>
  ${delivery(fs)}
  <h3>Where the time went <small>ticket-hours per state, last 7 days</small></h3>
  <div class="list">${states.length ? `<div class="bar">${states.map(([s, h], i) => `<i style="width:${h / total * 100}%;background:${COLORS[i % COLORS.length]}" title="${esc(s)}"></i>`).join('')}</div>
    <div class="legend">${states.map(([s, h], i) => `<div><span class="sw" style="background:${COLORS[i % COLORS.length]}"></span><span class="grow">${esc(s)}${i === 0 ? ' <span class="tag warn">most ticket-hours</span>' : ''}</span><span class="num muted">${Math.round(h / total * 100)}% · ${hours(h)}</span></div>`).join('')}</div>` : '<div class="empty">No ticket moved through a working state in the last 7 days.</div>'}</div>
  <p class="note">Each ticket counts for the hours it sat in a state, so ten tickets waiting a day each read as 240 hours.${partial ? ' Only the 60 most recently updated tickets per factory are counted.' : ''}</p>
  <div class="grid2"><div><h3>Tickets by state now</h3><div class="list"><table>${Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([s, n]) => `<tr><td>${esc(s)}</td><td class="r">${n}</td></tr>`).join('') || '<tr><td class="muted">No open tickets.</td></tr>'}</table></div></div>
  <div><h3>Open pull requests</h3><div class="list">${open.length ? open.map(p => `<div class="row"><span class="tag ${p.checks === 'failing' ? 'bad' : p.checks === 'passing' ? 'ok' : ''}">${esc(p.checks)}</span><span class="grow">${link(p.url, `#${p.number} ${p.title}`)}</span><span class="muted num">${ago(p.createdAt)}</span></div>`).join('') : '<div class="empty">No open pull requests.</div>'}</div></div></div>`;
}

// What a session did, from telemetry: prompts, the wait on a person, and its acts.
function workLine(w) {
  const bits = [`${w.prompts} prompt${w.prompts === 1 ? '' : 's'}`];
  if (w.waitMs) bits.push(`waited ${dur(w.waitMs)}`);
  if (w.acts.commit) bits.push(`${w.acts.commit} commit${w.acts.commit === 1 ? '' : 's'}`);
  if (w.acts.test) bits.push(`${w.acts.test} test run${w.acts.test === 1 ? '' : 's'}${w.testFails ? ` (${w.testFails} failed)` : ''}`);
  return esc(bits.join(' · '));
}

const agentHref = (factory, n) => `#/${encodeURIComponent(factory)}/employees/${encodeURIComponent(n.session)}`;
function treeNode(n, depth, last, factory) {
  const name = workerName(n);
  const sub = [n.live && n.label && n.title ? n.title : null, n.agentName && n.label ? n.agentName : null].filter(Boolean).join(' · ');
  const rail = depth ? `<span class="rail" style="width:${(depth - 1) * 22}px"></span><span class="elbow ${last ? 'last' : ''}"></span>` : '';
  return `<div class="node">${rail}<span class="dot ${esc(n.status)}" title="${esc(n.status)}"></span>
    <span class="grow"><a href="${esc(agentHref(factory,n))}"><b>${esc(name)}</b></a>${sub ? ` <span class="muted">${esc(sub)}</span>` : ''}${n.children.length ? ` <span class="tag">${n.children.length} subagent${n.children.length > 1 ? 's' : ''}</span>` : ''}</span>
    ${n.persona ? `<span class="tag">${esc(n.persona)}</span>` : ''}${n.ticket ? `<span class="tag">${esc(n.ticket)}</span>` : ''}
    <span class="col muted">${esc(n.model || n.harness || '')}${n.effort ? ' · ' + esc(n.effort) : ''}</span>
    <span class="col r num">${n.turns == null ? '<span class="muted" title="This session sends no traces">untraced</span>' : n.turns + ' turn' + (n.turns === 1 ? '' : 's')}</span>
    <span class="col r num">${n.cost == null ? '' : money(n.children.length ? n.treeCost : n.cost)}</span>
    <span class="col wide r muted num">${n.work ? workLine(n.work) : ''}</span>
    <span class="col r muted num">${n.live ? esc(n.status) : ago(n.end)}</span></div>
    ${n.children.map((c, i) => treeNode(c, depth + 1, i === n.children.length - 1, factory)).join('')}`;
}

function employees(fs) {
  const selected = location.hash.split('/')[3];
  if (selected) {
    const f = fs[0], nodes = new Map();
    function visit(n, parent) { nodes.set(encodeURIComponent(n.session), {n,parent}); n.children.forEach(c => visit(c,n)); }
    (f?.tree || []).forEach(n => visit(n,null));
    const hit = nodes.get(selected), back = `<a href="#/${esc(encodeURIComponent(f?.id || 'all'))}/employees">← Agent tree</a>`;
    if (!hit) return `${back}<p>Session not present in this snapshot.</p>`;
    const {n,parent} = hit, name = workerName;
    const jump = a => `<a href="${esc(agentHref(f.id,a))}">${esc(name(a))}</a>`;
    const elapsed = Date.parse(n.end) - Date.parse(n.start);
    const fields = [['Harness',n.harness],['Model',n.model],['Thinking effort',n.effort],['Observed turns',n.turns],['Observed span',Number.isFinite(elapsed) && elapsed >= 0 ? dur(elapsed) : null],['Status',n.status],['Ticket',n.ticket]];
    return `${back}<h3>${esc(name(n))} · ${esc(n.status)}</h3><p>${esc(assignment(f,n))}</p>${nextStep(f,n)}<div class="cards">${fields.map(([k,v]) => `<div class="card"><label>${k}</label><strong>${esc(v ?? 'Not reported')}</strong></div>`).join('')}</div><h3>Lineage</h3><div class="list"><div class="row">Parent: ${parent ? jump(parent) : 'No parent in snapshot'}</div>${n.children.map(c => `<div class="row">Child: ${jump(c)}</div>`).join('')}</div><h3>Skills & tools</h3>${usageBreakdown(n)}${evidence(n)}<h3>Telemetry</h3><div class="list"><div class="row">${n.work ? workLine(n.work) : 'No hook measurements in this snapshot.'}</div></div><p class="note">Not reported means no matching measurement, not zero. Observed span is the interval between recorded endpoints, not active work time. This view does not read prompt text. Updates every 30 seconds without closing expanded calls.</p>`;
  }
  const all = fs.flatMap(f => f.agents);
  const st = all.reduce((m, a) => (m[a.status] = (m[a.status] || 0) + 1, m), {});
  const count = n => 1 + n.children.reduce((s, c) => s + count(c), 0);
  const untraced = fs.reduce((k, f) => k + f.tree.filter(n => n.live && !n.traced).length, 0);
  return `
  <div class="cards">${['working', 'blocked', 'done', 'idle'].map(s => `<div class="card"><label><span class="dot ${s}"></span> ${s}</label><b>${st[s] || 0}</b></div>`).join('')}</div>
  ${fs.map(f => `<h3>${esc(f.name)} <small>${f.tree.reduce((s, n) => s + count(n), 0)} agents · ${f.agents.length} live</small></h3>
    <div class="list tree">${f.tree.map(n => treeNode(n, 0, true, f.id)).join('') || '<div class="empty">No agent is running and none was traced in the last 7 days.</div>'}</div>`).join('')}
  <p class="note">Live agents come from Herdr. Subagents, turns and cost come from Langfuse, and prompts, waits, commits and test runs from the agents' hooks, all joined by session id, so a session that sends no traces shows as one node marked untraced${untraced ? ` (${untraced} of the live ones now)` : ''}. Ended sessions stay for 7 days. A subagent's parent row shows the cost of its whole subtree.</p>`;
}

function breakdown(title, map) {
  const rows = Object.entries(map).sort((a, b) => b[1].cost - a[1].cost).slice(0, 12);
  return `<div><h3>${title}</h3><div class="list"><table><tr><th></th><th class="r">Cost</th><th class="r">Calls</th><th class="r">Tokens</th></tr>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="r">${money(v.cost)}</td><td class="r">${v.calls}</td><td class="r">${(v.tokens / 1e6).toFixed(1)}M</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No traced calls.</td></tr>'}</table></div></div>`;
}

function spend(fs) {
  const ok = fs.filter(f => f.spend.ok);
  const days = merge(ok, f => f.spend.byDay);
  const span = (ok[0] && ok[0].spend.windowDays) || 14;
  const keys = Array.from({ length: span }, (_, i) => { const d = new Date(Date.now() - (span - 1 - i) * 864e5); return new Date(d - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); });
  const max = Math.max(1e-9, ...keys.map(k => (days[k] || {}).cost || 0));
  const landed = sum(fs, f => f.prs.ok && f.prs.merged7d.length), d7 = sum(ok, f => f.spend.d7);
  const untraced = fs.filter(f => f.spend.ok && !f.spend.calls).map(f => f.name);
  const stale = ok.filter(f => f.spend.calls).map(f => `${f.name} last traced ${ago(f.spend.lastSeen)}`);
  return `
  <div class="cards">
    <div class="card"><label>Today</label><b>${money(sum(ok, f => f.spend.today))}</b></div>
    <div class="card"><label>Last 7 days</label><b>${money(d7)}</b></div>
    <div class="card"><label>Last ${span} days</label><b>${money(sum(ok, f => f.spend.d14))}</b><span>${sum(ok, f => f.spend.calls)} model calls</span></div>
    <div class="card"><label>Cost per landed PR</label><b>${landed ? money(d7 / landed) : '–'}</b><span>7 days</span></div>
  </div>
  <p class="note">From Langfuse traces, so this is only what was traced. ${untraced.length ? `No traces at all from: ${esc(untraced.join(', '))}. ` : ''}${esc(stale.join(' · '))}${sum(ok, f => f.spend.unpriced) ? ` · ${sum(ok, f => f.spend.unpriced)} calls have no price in Langfuse and count as $0.` : ''}</p>
  <h3>Per day</h3><div class="list"><div class="spark">${keys.map(k => `<i style="height:${((days[k] || {}).cost || 0) / max * 100}%" title="${k}: ${money((days[k] || {}).cost)}"></i>`).join('')}</div><div class="axis"><span>${keys[0]}</span><span>${keys[keys.length - 1]}</span></div></div>
  <div class="grid2">${breakdown('By model', merge(ok, f => f.spend.byModel))}${breakdown('By persona', merge(ok, f => f.spend.byPersona))}</div>
  <div class="grid2">${breakdown('By ticket', merge(ok, f => f.spend.byTicket))}<div><h3>By factory</h3><div class="list"><table><tr><th></th><th class="r">7 days</th><th class="r">${span} days</th></tr>${ok.map(f => `<tr><td>${esc(f.name)}</td><td class="r">${money(f.spend.d7)}</td><td class="r">${money(f.spend.d14)}</td></tr>`).join('')}</table></div>
  ${snap.langfuseUrl ? `<p class="note">${link(snap.langfuseUrl, 'Open Langfuse')} for traces, skills and per-session detail.</p>` : ''}</div></div>`;
}

function runs(fs) {
  const have = fs.filter(f => f.orchestrator.ok && f.orchestrator.present);
  if (!have.length) return `<div class="list"><div class="empty">No orchestrator record yet. A factory gets one at <code>.agent-brain/orchestrator.db</code> the first time a session is started with <code>/orchestrator</code>; its sessions and routing decisions then appear here.</div></div>`;
  const activity=s=>Number.isFinite(Date.parse(s.last_active_at))?Date.parse(s.last_active_at):-Infinity;
  const sessions = have.flatMap(f => f.orchestrator.sessions.map(s => ({ ...s, name: f.name, factoryId:f.id }))).sort((a,b)=>activity(b)-activity(a)||a.factoryId.localeCompare(b.factoryId)||a.id-b.id);
  const filter = location.hash.split('/')[3] || 'all';
  const shown = sessions.filter(s => filter === 'all' || s.tabState === filter || s.status === filter || (filter === 'parked' && s.status === 'open' && s.tabState === 'closed'));
  return `<h3>Orchestrator-owned sessions</h3><p>This inventory lists worker conversations by latest activity. Work status is recorded by the orchestrator; tab and runtime come from Herdr. Closing a tab does not finish the work.</p><nav aria-label="Filter sessions" class="session-filters">${['all','live','closed','parked','resolved','open'].map(k => `<a href="#/${esc(route().scope)}/runs/${k}" ${filter===k?'aria-current="page"':''}>${k}</a>`).join('')}</nav><p class="note">${shown.length} matching · up to 100 recent records per factory · refreshes every 30 seconds. Parked means open work with a closed tab. <a href="#/${esc(route().scope)}/orchestrator/sessions">See which prompts were sent to each worker</a></p><div class="list">${shown.map(s => `<article class="session-entry"><div><small>${esc(s.name)} · S${s.id}</small><strong>${esc(s.title)}</strong>${workerHistory(s)}</div><span>Work: <b>${esc(s.status)}</b></span><span>Tab: <b>${esc(s.tabState || 'unknown')}</b></span><span>Runtime: <b>${esc(s.runtime || 'not observed')}</b></span><small>${esc(s.ticket || '')} · updated ${ago(s.last_active_at)}</small></article>`).join('') || '<div class="empty">No matching sessions.</div>'}</div>`;
}

function work(fs) {
  const ok = fs.filter(f => f.work.ok);
  const t = k => sum(ok, f => f.work[k]);
  const can = k => sum(ok, f => f.work.can[k]);
  const sessions = fs.flatMap(f => { const out = []; const walk = n => { if (n.work) out.push({ ...n, name: f.name }); n.children.forEach(walk); }; f.tree.forEach(walk); return out; })
    .sort((a, b) => b.work.end - a.work.end);
  const harness = {};
  for (const f of ok) for (const [h, v] of Object.entries(f.work.byHarness)) { const e = harness[h] || (harness[h] = { sessions: 0, prompts: 0, last: 0 }); e.sessions += v.sessions; e.prompts += v.prompts; e.last = Math.max(e.last, v.last); }
  const without = fs.filter(f => f.work.ok && !f.work.installed).map(f => f.name);
  const opt = (k, n) => can(k) ? n : '–';
  return `
  <div class="cards">
    <div class="card"><label>Agents waited on a person</label><b>${dur(t('waitMs'))}</b><span>between a turn ending and the next prompt · ${dur(t('blockedMs'))} at permission prompts</span></div>
    <div class="card"><label>Times a person stepped in</label><b>${t('prompts')}</b><span>prompts across ${t('sessions')} sessions</span></div>
    <div class="card"><label>Shipped</label><b>${t('commits')}</b><span>commits · ${t('pushes')} pushes · ${t('prsOpened')} PRs opened · ${t('prsMerged')} merged</span></div>
    <div class="card"><label>Test runs</label><b>${t('tests')}</b><span>${t('testFails')} failed · ${t('toolFails')} of ${t('tools')} tool calls failed</span></div>
  </div>
  <p class="note">Recorded by each agent's own hooks, last ${(ok[0] && ok[0].work.windowDays) || 7} days. Nothing here is reported by an agent.${without.length ? ` The hooks are not in the main checkout of ${esc(without.join(', '))} yet, so only sessions in a worktree that carries them report from there.` : ''}${t('sessions') ? '' : ' No session has reported yet.'}</p>
  <div class="grid2"><div><h3>Trouble</h3><div class="list"><table>
    <tr><td>Permission prompts</td><td class="r">${opt('permissions', t('permissions'))}</td></tr>
    <tr><td>Context compactions</td><td class="r">${opt('compactions', t('compactions'))}</td></tr>
    <tr><td>Turns that failed</td><td class="r">${opt('failedTurns', t('failedTurns'))}</td></tr>
    <tr><td>Agents launched by agents</td><td class="r">${t('launches')}</td></tr></table></div>
    <p class="note">A dash means no session in view ran on a harness that can report it.</p></div>
  <div><h3>By harness</h3><div class="list"><table><tr><th></th><th class="r">Sessions</th><th class="r">Prompts</th><th class="r">Last event</th></tr>
    ${Object.entries(harness).sort((a, b) => b[1].sessions - a[1].sessions).map(([h, v]) => `<tr><td>${esc(h)}</td><td class="r">${v.sessions}</td><td class="r">${v.prompts}</td><td class="r">${ago(new Date(v.last).toISOString())}</td></tr>`).join('') || '<tr><td class="muted">No harness has reported.</td></tr>'}</table></div></div></div>
  <h3>Sessions <small>${sessions.length}</small></h3>
  <div class="list"><table><tr><th>Session</th><th>Factory</th><th>Ticket</th><th>Persona</th><th>Harness</th><th class="r">Prompts</th><th class="r">Waited</th><th class="r">Commits</th><th class="r">Tests</th><th class="r">Tool fails</th><th class="r">Last</th></tr>
  ${sessions.slice(0, 60).map(n => `<tr><td>${esc(n.label || n.title || n.agentName || n.session.slice(0, 8))}${n.parent ? ' <span class="tag">subagent</span>' : ''}</td><td>${esc(n.name)}</td><td>${esc(n.work.ticket || '–')}</td><td>${esc(n.work.persona || '–')}</td><td>${esc(n.work.harness)}</td>
    <td class="r">${n.work.prompts}</td><td class="r">${dur(n.work.waitMs)}</td><td class="r">${n.work.acts.commit || 0}</td><td class="r">${n.work.acts.test || 0}${n.work.testFails ? ` <span class="tag bad">${n.work.testFails} failed</span>` : ''}</td><td class="r">${n.work.toolFails}/${n.work.tools}</td><td class="r">${ago(new Date(n.work.end).toISOString())}</td></tr>`).join('') || '<tr><td class="muted">No session has reported yet.</td></tr>'}</table></div>`;
}

const VIEWS = { home, flow, employees, skills, work, spend, runs, sources };

function render() {
  const { scope, page } = route();
  if (!snap && page!=='orchestrator') { document.getElementById('view').textContent='Loading the factories…'; return; }
  const frame=snap||{totals:{},factories:[]};
  document.getElementById('side').innerHTML = `<h1><a class="brand" href="#/all/home" aria-label="brainfab home"><i aria-hidden="true"></i>brainfab</a></h1>
    <a href="#/all/${page}" class="${scope === 'all' ? 'on' : ''}"><span>All factories</span>${frame.totals.needsYou ? `<span class="badge">${frame.totals.needsYou}</span>` : ''}</a>
    <h2>Factories</h2>${frame.factories.map(f => `<a href="#/${f.id}/${page}" class="${scope === f.id ? 'on' : ''}"><span>${esc(f.name)}</span>${f.needsYou.length ? `<span class="badge">${f.needsYou.length}</span>` : ''}</a>`).join('') || '<p class="note" style="padding:0 8px">None registered. Run <code>console register &lt;path&gt;</code>.</p>'}`;
  document.getElementById('tabs').innerHTML = PAGES.map(([id, name]) => `<a href="#/${scope}/${id}" class="${page === id ? 'on' : ''}">${name}</a>`).join('');
  const tabs = document.getElementById('tabs');
  const selected = frame.factories.find(f => f.id === scope);
  if (selected) tabs.insertAdjacentHTML('beforeend', `<a href="/artifacts/${esc(encodeURIComponent(selected.id))}/">Artifacts</a>`);
  document.getElementById('stamp').textContent = snap ? 'as of ' + new Date(snap.generatedAt).toLocaleTimeString() : 'Loading console navigation…';
  const fs = snap ? scoped() : [];
  const title = page === 'home' ? 'Operations overview' : PAGES.find(([id]) => id === page)?.[1] || 'Overview';
  document.title = `${title} · brainfab`;
  const host=document.getElementById('view');
  if (page==='orchestrator' && host.querySelector('#prompt-stream')?.dataset.scope===scope) { brainfabTimeline(host.lastElementChild,scope); return; }
  document.getElementById('view').innerHTML = `<div class="page-heading"><div class="eyebrow">brainfab console <span>/</span> ${scope === 'all' ? 'All factories' : esc(fs[0]?.name || 'Unknown factory')}</div><h2>${esc(title)}</h2></div>` + (page==='orchestrator' ? '<section id="prompt-stream" aria-label="Private prompt timeline"></section>' : (VIEWS[page] || home)(fs) + sourceNotes(fs));
  if (page==='orchestrator') brainfabTimeline(host.lastElementChild,scope);
}

const uiVersion = document.querySelector('meta[name="ui-version"]')?.content;
let pending = false;
function viewState() {
  return { hash: location.hash, y: scrollY, open: [...document.querySelectorAll('#view details')].map(el => el.open) };
}
window.addEventListener('pagehide', () => sessionStorage.setItem('brainfab:view', JSON.stringify(viewState())));
async function checkVersion() {
  if (!uiVersion || document.hidden) return;
  try {
    const response = await fetch('/api/ui-version', {cache:'no-store'});
    const current = await response.text();
    if (response.ok && /^[a-f0-9]{20}$/.test(current) && current !== uiVersion) location.reload();
  } catch { /* Keep the existing UI available during a server restart. */ }
}
async function load(fresh) {
  if (route().page==='orchestrator') render();
  if (pending) return;
  pending = true;
  const button = document.getElementById('refresh');
  button.disabled = true;
  button.textContent = 'Updating…';
  try {
    const res = await fetch('/api/snapshot' + (fresh ? '?fresh' : ''), {cache:'no-store'});
    const body = await res.json();
    if (body.error) throw new Error(body.error);
    const state = snap ? viewState() : JSON.parse(sessionStorage.getItem('brainfab:view') || 'null');
    sessionStorage.removeItem('brainfab:view');
    snap = body; render();
    if (state?.hash === location.hash) {
      if(route().page!=='orchestrator') document.querySelectorAll('#view details').forEach((el,i) => { el.open = Boolean(state.open[i]); });
      window.scrollTo(0, state.y);
    }
  } catch (e) { document.getElementById('stamp').textContent = 'refresh failed: ' + e.message; }
  finally { pending = false; button.disabled = false; button.textContent = 'Refresh'; }
}

const positions = new Map();
history.scrollRestoration = 'manual';
window.addEventListener('hashchange', event => {
  positions.set(event.oldURL, window.scrollY);
  render();
  if (!/\/orchestrator\/turn-[\w-]+$/.test(location.hash)) window.scrollTo(0, positions.get(event.newURL) || 0);
});
document.getElementById('refresh').addEventListener('click', () => load(true));
load();
setInterval(checkVersion, 15000);
setInterval(() => { if (!document.hidden) load(true); }, 30000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { checkVersion(); if (!snap || Date.now() - Date.parse(snap.generatedAt) >= 30000) load(true); }
});
