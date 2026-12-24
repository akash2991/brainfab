'use strict';
// Spend and usage from Langfuse (Observations API v2). One fetch serves every
// factory: rows are split by the projectName brainfab's tracing stamps on them.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DAY, startOfToday } = require('../util');
const { userPath } = require('../../../scripts/lib/legacy-names');

const WINDOW_DAYS = 14;

function config() {
  // FAC-102: a factory or console set up before @@RENAME@@ keeps the old location until it moves.
  const file = process.env.CONSOLE_LANGFUSE_CONFIG || userPath(path.join(os.homedir(), '.config', 'brainfab', 'langfuse.json'), path.join(os.homedir(), '.config', 'agent-brain', 'langfuse.json'));
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`no Langfuse credentials at ${file}`); }
  if (!c.publicKey || !c.secretKey || !c.baseUrl) throw new Error(`${file} needs publicKey, secretKey and baseUrl`);
  return c;
}

async function observations(type, now) {
  const c = config();
  const headers = { Authorization: 'Basic ' + Buffer.from(`${c.publicKey}:${c.secretKey}`).toString('base64') };
  const from = encodeURIComponent(new Date(now - WINDOW_DAYS * DAY).toISOString());
  const seen = new Map();
  let cursor, pages = 0, truncated = false;
  do {
    const url = `${c.baseUrl}/api/public/v2/observations?fields=core,basic,metadata,model,usage&limit=1000&type=${type}&fromStartTime=${from}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Langfuse answered ${res.status}`);
    const body = await res.json();
    // The API can return several versions of one observation; the last one wins.
    for (const o of body.data || []) seen.set(o.id, o);
    cursor = body.meta && body.meta.cursor;
    if (++pages >= 30 && cursor) { truncated = true; break; }
  } while (cursor);
  return { rows: [...seen.values()], truncated, baseUrl: c.baseUrl };
}

const add = (map, key, cost, tokens) => { const e = map[key] || (map[key] = { cost: 0, tokens: 0, calls: 0 }); e.cost += cost; e.tokens += tokens; e.calls += 1; };

// Splits the generations by factory and adds them up by day, model, persona and ticket.
function summarize(rows, factories, now = Date.now()) {
  const today = startOfToday(now);
  const out = {};
  for (const f of factories) out[f.id] = { today: 0, d7: 0, d14: 0, calls: 0, unpriced: 0, lastSeen: null, byDay: {}, byModel: {}, byPersona: {}, byTicket: {} };
  const byProject = new Map(factories.map(f => [f.langfuseProject, out[f.id]]));
  for (const o of rows) {
    const md = o.metadata || {};
    const s = byProject.get(md.projectName);
    if (!s) continue;
    const at = Date.parse(o.startTime);
    const cost = o.totalCost || 0;
    const tokens = o.totalUsage || (o.usageDetails && o.usageDetails.total) || 0;
    s.calls += 1; s.d14 += cost;
    if (o.totalCost == null) s.unpriced += 1;
    if (at >= today) s.today += cost;
    if (now - at < 7 * DAY) s.d7 += cost;
    if (!s.lastSeen || o.startTime > s.lastSeen) s.lastSeen = o.startTime;
    add(s.byDay, new Date(at - new Date(at).getTimezoneOffset() * 6e4).toISOString().slice(0, 10), cost, tokens);
    add(s.byModel, o.model || md.observedModel || 'unknown', cost, tokens);
    add(s.byPersona, md.persona || 'unknown', cost, tokens);
    add(s.byTicket, md.ticketId || 'unknown', cost, tokens);
  }
  return out;
}

// One node per agent session, from the AGENT observations: who started it
// (parentSessionId), what it is (agentName, persona), and how many turns it took.
// Cost and calls come from the generations that carry the same session id.
function sessions(agentRows, generationRows, factories, tools = null) {
  const byProject = new Map(factories.map(f => [f.langfuseProject, f.id]));
  const nodes = new Map();
  for (const o of agentRows) {
    const md = o.metadata || {};
    const factory = byProject.get(md.projectName);
    if (!factory || !md.nativeSessionId) continue;
    const key = JSON.stringify([factory, md.nativeSessionId]);
    const n = nodes.get(key) || { session: md.nativeSessionId, factory, parent: null, turns: 0, cost: 0, calls: 0, start: o.startTime, end: o.endTime || o.startTime };
    n.turns += 1;
    if (o.traceId && o.projectId && (!n.trace || n.trace.at < o.startTime)) n.trace = {id:o.traceId, project:o.projectId, at:o.startTime};
    n.parent = md.parentSessionId || n.parent;
    n.agentName = md.agentName || n.agentName || null;
    n.persona = md.persona || n.persona || null;
    n.ticket = md.ticketId || n.ticket || null;
    n.model = md.observedModel || md.requestedModel || n.model || null;
    n.effort = md.observedEffort || md.requestedEffort || n.effort || null;
    n.harness = md.harness || n.harness || null;
    n.outcome = md.outcome || n.outcome || null;
    if (o.startTime < n.start) n.start = o.startTime;
    if ((o.endTime || o.startTime) > n.end) n.end = o.endTime || o.startTime;
    nodes.set(key, n);
  }
  const match = o => nodes.get(JSON.stringify([byProject.get(o.metadata?.projectName), o.metadata?.nativeSessionId]));
  for (const o of generationRows) {
    const n = match(o);
    if (!n) continue;
    n.calls += 1;
    const u = o.usageDetails || {};
    for (const [key,value] of Object.entries({priced:o.totalCost, input:o.inputUsage ?? u.input, output:o.outputUsage ?? u.output, cacheRead:u.cache_read_input_tokens, cacheWrite:u.cache_creation_input_tokens})) {
      if (Number.isFinite(value)) n[key] = (n[key] || 0) + value;
    }
    n.cost = n.priced ?? null;
  }
  for (const n of nodes.values()) { if (!n.calls) n.cost = null; if (tools) n.tools = []; }
  for (const o of tools || []) {
    const n = match(o);
    if (!n) continue;
    const ms = Date.parse(o.endTime) - Date.parse(o.startTime);
    const name = o.metadata.toolName;
    n.tools.push({name:typeof name === 'string' && /^[\w.:-]{1,100}$/.test(name) ? name : 'Tool', at:o.startTime, ms:ms >= 0 ? ms : null});
  }
  const byWorker = new Map();
  for (const row of [...agentRows, ...generationRows, ...(tools || [])]) {
    const n = match(row);
    if (!n) continue;
    if (!byWorker.has(n)) byWorker.set(n, []);
    byWorker.get(n).push(row);
  }
  for (const [n, rows] of byWorker) n.usage = require('../usage').usage(rows);
  return [...nodes.values()];
}

async function collect(factories, now = Date.now()) {
  const [gen, agents, tools] = await Promise.all([observations('GENERATION', now), observations('AGENT', now), observations('TOOL', now).catch(() => null)]);
  const {projectMap} = require('../project-map');
  const rows=[...agents.rows,...gen.rows,...(tools?.rows || [])];
  const aliases=projectMap(factories,new Set(rows.map(o=>o.metadata?.projectName)));
  const projects=new Map(factories.map(f=>[f.id,f.langfuseProject]));
  for (const o of rows) {
    const id=aliases.get(o.metadata?.projectName);
    if (id) o.metadata={...o.metadata,projectName:projects.get(id)};
  }
  const perFactory=summarize(gen.rows,factories,now);
  return {
    windowDays: WINDOW_DAYS, truncated: gen.truncated || agents.truncated, baseUrl: gen.baseUrl,
    perFactory, sessions: sessions(agents.rows, gen.rows, factories, tools?.rows).map(n => ({...n, partial: Boolean(gen.truncated || agents.truncated || tools?.truncated)})),
  };
}

module.exports = { collect, summarize, sessions, WINDOW_DAYS };
