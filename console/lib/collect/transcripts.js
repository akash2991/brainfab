'use strict';
// Token use per session, read from the harness's own session files: Claude Code's transcript
// (and its subagents' transcripts beside it) and Pi's session file. Only the numbers and the
// model are kept, never content. Files are append-only, so each is read once and then only
// from where the last read stopped; a file that shrank is read again from the start.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const PRICES = require('../prices.json');

const CHUNK = 8 << 20;           // read at most this many bytes at once
const LINE_MAX = 64 << 20;     // a longer line (an image, a large tool result) is skipped, not held
const cache = new Map();         // file -> { offset, rest, decoder, rows, used }
let listing = null;              // the last index(), reused by the factories of one refresh

const dirs = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(dir, d.name)); } catch { return []; } };
const files = dir => { try { return fs.readdirSync(dir); } catch { return []; } };

// Every top-level session file under the harness folders, by native session id. Claude subagents'
// files are listed only for the sessions asked about (see usage).
function index(env = process.env, now = Date.now()) {
  const key = `${env.CLAUDE_CONFIG_DIR}|${env.PI_CODING_AGENT_DIR}`;
  if (listing?.key === key && now - listing.at < 5000) return listing.out;
  const out = new Map();
  const add = (id, file) => { if (!out.has(id)) out.set(id, []); out.get(id).push(file); };
  const claude = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const project of dirs(claude)) {
    for (const name of files(project)) {
      if (!name.endsWith('.jsonl')) continue;
      add(name.slice(0, -6), path.join(project, name));
    }
  }
  const pi = path.join(env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'sessions');
  for (const project of dirs(pi)) {
    for (const name of files(project)) {
      const m = /_([0-9a-f-]{36})\.jsonl$/i.exec(name);
      if (m) add(m[1], path.join(project, name));
    }
  }
  listing = { key, at: now, out };
  return out;
}

// The subagents' files beside a Claude transcript.
const subagents = file => file.endsWith('.jsonl') && !file.includes(`${path.sep}subagents${path.sep}`)
  ? files(path.join(file.slice(0, -6), 'subagents')).filter(n => n.endsWith('.jsonl')).map(n => path.join(file.slice(0, -6), 'subagents', n)) : [];

// Dollars for one Claude response at list price, or null when the model or mode is not in the table.
function claudeCost(model, u) {
  // The exact id, a dated snapshot of it, or it with a context suffix such as [1m]; a newer version is not its base.
  const key = Object.keys(PRICES.claude).find(k => model === k || /^-\d{8}$/.test(model.slice(k.length)) && model.startsWith(k) || model.startsWith(k + '['));
  if (!key || (u.speed && u.speed !== 'standard')) return null;
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const write5m = u.cache_creation ? (u.cache_creation.ephemeral_5m_input_tokens ?? 0) : (u.cache_creation_input_tokens || 0);
  const prompt = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const p = [].concat(PRICES.claude[key]).find(tier => !tier.maxPrompt || prompt <= tier.maxPrompt);
  // The 1.1x US-only multiplier applies from Claude 4.6 on.
  const geo = u.inference_geo === 'us' && !['claude-opus-4-5', 'claude-haiku-4-5'].includes(key) ? 1.1 : 1;
  return geo * ((u.input_tokens || 0) * p.input + write5m * p.write5m + write1h * p.write1h
    + (u.cache_read_input_tokens || 0) * p.read + (u.output_tokens || 0) * p.output) / 1e6;
}

// One usage row from a parsed line, or null. Claude writes one line per content block of a response,
// each with the same message id; usage() keeps one row per key (see there).
function row(o) {
  if (o?.type === 'assistant' && o.message?.usage && o.message.id && o.message.model !== '<synthetic>') {
    const u = o.message.usage, model = String(o.message.model || 'unknown');
    return { key: o.message.id, at: Date.parse(o.timestamp), model, input: u.input_tokens || 0, output: u.output_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0, cost: claudeCost(model, u) };
  }
  const m = o?.type === 'message' && o.message?.role === 'assistant' ? o.message : null;
  if (m?.usage && o.id) {
    const u = m.usage, cost = u.cost?.total;
    return { key: `${o.id}|${o.timestamp}`, at: Date.parse(o.timestamp), model: String(m.model || 'unknown'), input: u.input || 0, output: u.output || 0,
      cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0, cost: Number.isFinite(cost) ? cost : null };
  }
  return null;
}

function read(file, now) {
  let stat;
  try { stat = fs.statSync(file); } catch { cache.delete(file); return []; }
  let c = cache.get(file);
  if (!c || stat.size < c.offset) c = { offset: 0, rest: '', decoder: new StringDecoder('utf8'), rows: [] };
  if (stat.size > c.offset) {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch { cache.delete(file); return []; }
    try {
      const buf = Buffer.alloc(Math.min(CHUNK, stat.size - c.offset));
      for (let n; c.offset < stat.size && (n = fs.readSync(fd, buf, 0, Math.min(buf.length, stat.size - c.offset), c.offset)) > 0;) {
        c.offset += n;
        const lines = (c.rest + c.decoder.write(buf.subarray(0, n))).split('\n');
        c.rest = lines.pop();
        if (c.rest.length > LINE_MAX) c.rest = '';
        for (const line of lines) {
          if (!line.includes('"usage"')) continue;
          let o; try { o = JSON.parse(line); } catch { continue; }
          const r = row(o);
          if (r && Number.isFinite(r.at)) c.rows.push(r);
        }
      }
    } catch {
      // A read that fails part way keeps the rows read so far; the next refresh resumes at the offset.
    } finally { fs.closeSync(fd); }
  }
  c.used = now;
  cache.set(file, c);
  return c.rows;
}

// Usage rows for each wanted session id, at or after `since`.
// A response found in more than one file (a session resumed or forked under a new id copies the
// earlier ones) counts once, for the first session asked about that has it. A Claude response is known by
// its message id, unique everywhere (its streamed lines carry different times); a Pi one by its entry id and
// time, since Pi's short entry ids can repeat across sessions and a copy keeps both.
function usage(sessions, since, env = process.env, now = Date.now()) {
  const where = index(env, now);
  const out = new Map(), taken = new Set();
  for (const id of sessions) {
    const top = where.get(id) || [];
    const rows = new Map();
    for (const file of [...top, ...top.flatMap(subagents)]) for (const r of read(file, now)) if (r.at >= since && !taken.has(r.key)) rows.set(r.key, r);
    for (const key of rows.keys()) taken.add(key);
    out.set(id, [...rows.values()]);
  }
  // A file no factory asked about in the last minute (one refresh shares one clock) that holds no response in
  // the window will not be needed again: forget it.
  for (const [file, c] of cache) if (now - c.used > 60e3 && (!c.rows.length || c.rows.at(-1).at < since)) cache.delete(file);
  return out;
}

module.exports = { usage, claudeCost, row, index };
