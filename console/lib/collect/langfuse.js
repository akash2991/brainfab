'use strict';
// Spend and usage from Langfuse (Observations API v2). One fetch serves every
// factory: rows are split by the projectName the brain's tracing stamps on them.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DAY, startOfToday } = require('../util');

const WINDOW_DAYS = 14;

function config() {
  const file = process.env.CONSOLE_LANGFUSE_CONFIG || path.join(os.homedir(), '.config', 'agent-brain', 'langfuse.json');
  let c;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error(`no Langfuse credentials at ${file}`); }
  if (!c.publicKey || !c.secretKey || !c.baseUrl) throw new Error(`${file} needs publicKey, secretKey and baseUrl`);
  return c;
}

async function generations(now) {
  const c = config();
  const headers = { Authorization: 'Basic ' + Buffer.from(`${c.publicKey}:${c.secretKey}`).toString('base64') };
  const from = encodeURIComponent(new Date(now - WINDOW_DAYS * DAY).toISOString());
  const seen = new Map();
  let cursor, pages = 0, truncated = false;
  do {
    const url = `${c.baseUrl}/api/public/v2/observations?fields=core,basic,metadata,model,usage&limit=1000&type=GENERATION&fromStartTime=${from}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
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

async function collect(factories, now = Date.now()) {
  const { rows, truncated, baseUrl } = await generations(now);
  return { windowDays: WINDOW_DAYS, truncated, baseUrl, perFactory: summarize(rows, factories, now) };
}

module.exports = { collect, summarize, WINDOW_DAYS };
