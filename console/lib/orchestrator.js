'use strict';
// The orchestrator conversation, read straight from its own transcripts: every
// prompt and reply with its real text, as soon as the harness writes it.
//
// Sources are the orchestrator sessions of this project: the parent the local
// manifest names, the owner orchestrator.db names now, and any Pi or Claude Code
// session in this project that claimed ownership (`orchestrator.js start`). A
// later orchestrator session is picked up the same way, with no change here.
// Only the credential itself is masked (lib/credentials.js); the server stays
// loopback-only with its foreign-origin checks (server.js, prompt-api.js).
const fs = require('node:fs');
const path = require('node:path');
const { userPath } = require('../../scripts/lib/legacy-names');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { maskCredentials } = require('./credentials');
const digest = s => crypto.createHash('sha256').update(s).digest('hex');
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

// A shared intent is not evidence that a prompt was sent to a worker. Bind the
// recorded association to the exact request, receiver, operation and delivery result.
function verifiedDispatches(turn, note, observed) {
  if (turn.role!=='user'||turn.text==null) return [];
  return [...new Set(Object.entries(note?.dispatches||{}).flatMap(([id,signature])=>{
    const d=observed[id];if(!d||!['new','sent','resumed'].includes(d.outcome))return [];
    return digest(JSON.stringify([d.request,d.session_id,d.action,d.outcome]))===signature?[d.session_id]:[];
  }))];
}
// Transcript entry IDs identify entries inside one session (not content hashes).
function promptId(parent,id){if(!UUID.test(parent)||!/^[-\w]{1,64}$/.test(id))throw Error('Unusable source identity');return `BF:${parent}:${id}`;}
// A reply belongs to the nearest prompt up its parent-entry chain, not the latest by time.
function ownerOfEntry(owners,e){if(!e.id)return null;if(owners.has(e.id))throw Error('Ambiguous transcript entry ID');const user=e.type==='message'&&e.message?.role==='user'?e.id:owners.get(e.parentId)||null;owners.set(e.id,user);return user;}

const piDir = root => path.join(os.homedir(), '.pi/agent/sessions', '--'+root.split('/').filter(Boolean).join('-')+'--');
const claudeDir = root => path.join(os.homedir(), '.claude/projects', root.replace(/[^A-Za-z0-9]/g, '-'));
// The file itself is no symlink; a symlinked ~/.claude or ~/.pi folder is fine.
function ownedFile(file){try{const st=fs.lstatSync(file);return st.isFile()&&st.uid===process.getuid()&&fs.realpathSync(file)===path.join(fs.realpathSync(path.dirname(file)),path.basename(file));}catch{return false;}}

// Which transcripts claimed orchestration. Each file is scanned once, then only
// its appended bytes; a claimed file stays claimed.
const INTERRUPTED = /^\s*\[Request interrupted by user[^\]]*\]\s*$/;
// A claim is a tool call that is exactly `node <orchestrator.js> start [flags]`
// on this project's own database, and that succeeded. A start aimed at another
// database (--db, ORCHESTRATOR_DB), another directory, or quoted inside another
// command claims nothing.
const START = /^\s*node\s+(?:"[^"]*orchestrator\.js"|'[^']*orchestrator\.js'|[^\s;&|]*orchestrator\.js|"\$ORCHESTRATOR_CLI"|\$ORCHESTRATOR_CLI)\s+start(?:\s[^;&|\n`$()<>]*)?$/;
const startCommand = c => typeof c === 'string' && START.test(c) && !/--db\b|ORCHESTRATOR_DB/.test(c);
const scans = new Map();
function claims(file, kind) {
  if (!ownedFile(file)) { scans.delete(file); return false; }
  let st; try { st = fs.statSync(file); } catch { scans.delete(file); return false; }
  let s = scans.get(file);
  if (!s || st.size < s.offset || st.ino !== s.ino) s = { ino: st.ino, offset: 0, claimed: false, pending: new Set() };
  if (!s.claimed && st.size > s.offset) {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(st.size - s.offset); fs.readSync(fd, buf, 0, buf.length, s.offset);
      const text = buf.toString('utf8'), end = text.lastIndexOf('\n') + 1;
      for (const line of text.slice(0, end).split('\n')) {
        const call = line.includes('orchestrator.js') || line.includes('ORCHESTRATOR_CLI');
        if (!call && ![...s.pending].some(id => line.includes(id))) continue;
        let e; try { e = JSON.parse(line); } catch { continue; }
        const m = e.message || {}, parts = Array.isArray(m.content) ? m.content : [];
        if (kind === 'claude' ? e.type === 'assistant' && !e.isSidechain : e.type === 'message' && m.role === 'assistant')
          for (const p of parts) if (p && (p.type === 'tool_use' || p.type === 'toolCall') && typeof p.id === 'string' && startCommand((p.input || p.arguments || {}).command)) s.pending.add(p.id);
        if (kind === 'claude' && e.type === 'user' && !e.isSidechain) { if (parts.some(p => p?.type === 'tool_result' && s.pending.has(p.tool_use_id) && !p.is_error)) { s.claimed = true; break; } }
        if (kind === 'pi' && e.type === 'message' && m.role === 'toolResult' && s.pending.has(m.toolCallId) && !m.isError) { s.claimed = true; break; }
      }
      s.offset += Buffer.byteLength(text.slice(0, end));
    } finally { fs.closeSync(fd); }
  }
  scans.set(file, s);
  return s.claimed;
}

function piHeader(file){try{const fd=fs.openSync(file,'r');try{const b=Buffer.alloc(4096);const n=fs.readSync(fd,b,0,b.length,0);return JSON.parse(b.toString('utf8',0,n).split('\n')[0]);}finally{fs.closeSync(fd);}}catch{return null;}}

// Every orchestrator session of this project, oldest first by file creation.
function orchestratorSources(c, owner) {
  const out = new Map();
  const addPi = file => { if (!ownedFile(file)) return; const h = piHeader(file); if (h?.type === 'session' && UUID.test(h.id) && h.cwd === c.root && !out.has(h.id)) out.set(h.id, { id: h.id, harness: 'pi', file }); };
  const addClaude = id => { const file = path.join(claudeDir(c.root), id + '.jsonl'); if (UUID.test(id) && ownedFile(file) && !out.has(id)) out.set(id, { id, harness: 'claude', file }); };
  const pis = (() => { try { return fs.readdirSync(piDir(c.root)).filter(n => /^[\w.-]+\.jsonl$/.test(n)).map(n => path.join(piDir(c.root), n)); } catch { return []; } })();
  const claudes = (() => { try { return fs.readdirSync(claudeDir(c.root)).filter(n => UUID.test(n.slice(0, -6)) && n.endsWith('.jsonl')).map(n => path.join(claudeDir(c.root), n)); } catch { return []; } })();
  if (typeof c.parent === 'string' && UUID.test(c.parent)) { const f = pis.find(f => path.basename(f).endsWith('_' + c.parent + '.jsonl')); if (f) addPi(f); else addClaude(c.parent); }
  if (typeof owner === 'string' && owner) { if (path.isAbsolute(owner)) { if (path.dirname(owner) === piDir(c.root)) addPi(owner); } else addClaude(owner); }
  for (const f of pis) if (claims(f, 'pi')) addPi(f);
  for (const f of claudes) if (claims(f, 'claude')) addClaude(path.basename(f, '.jsonl'));
  const born = f => { try { const st = fs.statSync(f); return st.birthtimeMs || st.ctimeMs; } catch { return 0; } };
  return [...out.values()].sort((a, b) => born(a.file) - born(b.file));
}

// What the person typed, without the wrapper text the harness adds.
function ownerText(raw) {
  let t = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  const name = t.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1]?.trim();
  if (name) { const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim(); t = name + (args ? ' ' + args : ''); }
  // Pi stores `/skill:name args` expanded into the skill file; show what was typed.
  const skill = t.match(/^\s*<skill name="([a-z][a-z0-9-]{0,79})" location="[^"]*">[\s\S]*?<\/skill>\s*([\s\S]*)$/);
  if (skill) t = '/skill:' + skill[1] + (skill[2].trim() ? ' ' + skill[2].trim() : '');
  t = t.replace(/<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/g, '$1');
  return t.trim();
}
function notificationText(raw) {
  const t = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  const summary = t.match(/<summary>([\s\S]*?)<\/summary>/)?.[1] || t.match(/<status>([\s\S]*?)<\/status>/)?.[1];
  return (summary || t.replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').trim();
}
const HARNESS_OUTPUT = /^\s*<(?:local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|bash-input|command-stdout)>/;
const NOTIFICATION = /<(?:task-notification|cross-session-message|background-task|monitor-event)\b/;

// One transcript record as an entry the reader understands. Prompts are user
// messages with a `kind`: owner, scheduled (a scheduled check) or notification.
function piEntry(e) {
  if (e.type !== 'message') return { id: e.id, parentId: e.parentId ?? null, type: 'record' };
  const m = e.message || {}, parts = Array.isArray(m.content) ? m.content : typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : [];
  const text = parts.filter(p => p.type === 'text').map(p => p.text).join('\n');
  if (m.role === 'user') {
    if (!text.trim()) return { id: e.id, parentId: e.parentId ?? null, type: 'record' };
    const kind = NOTIFICATION.test(text) ? 'notification' : 'owner';
    return { id: e.id, parentId: e.parentId ?? null, type: 'message', at: e.timestamp, role: 'user', kind, text: kind === 'owner' ? ownerText(text) : notificationText(text) };
  }
  if (m.role === 'assistant') return { id: e.id, parentId: e.parentId ?? null, type: 'message', at: e.timestamp, role: 'assistant', text: text.trim() };
  return { id: e.id, parentId: e.parentId ?? null, type: 'record' };
}
function claudeEntry(e, session, root) {
  if (!e || typeof e.uuid !== 'string') return null;
  // A compact boundary links back through logicalParentUuid.
  const base = { id: e.uuid, parentId: e.parentUuid || e.logicalParentUuid || null };
  // A message typed while the orchestrator is busy is stored as a queued_command attachment.
  if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
    if (e.sessionId !== session || typeof e.cwd !== 'string' || (e.cwd !== root && !e.cwd.startsWith(root + '/'))) throw Error('Transcript identity mismatch');
    const q = e.attachment, raw = typeof q.prompt === 'string' ? q.prompt : Array.isArray(q.prompt) ? q.prompt.filter(p => p?.type === 'text').map(p => String(p.text ?? '')).join('\n') : '';
    const owner = (q.commandMode === undefined || q.commandMode === 'prompt') && q.origin?.kind === 'human' && !NOTIFICATION.test(raw);
    const shown = owner ? ownerText(raw) : notificationText(raw);
    return shown ? { ...base, type: 'message', at: e.timestamp || q.timestamp, role: 'user', kind: owner ? 'owner' : 'notification', text: shown } : { ...base, type: 'record' };
  }
  if (e.type !== 'user' && e.type !== 'assistant') return { ...base, type: 'record' };
  // cwd follows `cd`, so any directory inside the project is the same session.
  if (e.sessionId !== session || typeof e.cwd !== 'string' || (e.cwd !== root && !e.cwd.startsWith(root + '/'))) throw Error('Transcript identity mismatch');
  if (e.isSidechain) return { ...base, type: 'record' };
  const m = e.message || {}, parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : [];
  const text = parts.filter(p => p && p.type === 'text').map(p => String(p.text ?? '')).join('\n');
  if (e.type === 'assistant') return text.trim() ? { ...base, type: 'message', at: e.timestamp, role: 'assistant', text: text.trim() } : { ...base, type: 'record' };
  if (!text.trim() || parts.every(p => p?.type === 'tool_result')) return { ...base, type: 'record' };
  const origin = e.origin?.kind || e.turnOrigin;
  let kind;
  if (e.turnOrigin === 'scheduled' || origin === 'scheduled') kind = 'scheduled';
  else if (e.isMeta || e.isCompactSummary || HARNESS_OUTPUT.test(text) || INTERRUPTED.test(text)) return { ...base, type: 'record' };
  else if (NOTIFICATION.test(text) || (origin && origin !== 'human')) kind = 'notification';
  else kind = 'owner';
  const shown = kind === 'owner' ? ownerText(text) : kind === 'scheduled' ? ownerText(text) : notificationText(text);
  if (!shown) return { ...base, type: 'record' };
  return { ...base, type: 'message', at: e.timestamp, role: 'user', kind, text: shown };
}

function readSource(src, root, gaps) {
  let raw; try { raw = fs.readFileSync(src.file, 'utf8'); } catch { gaps.push(`${src.id}: transcript unavailable`); return []; }
  const lines = raw.split('\n'), entries = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    // The last line may still be being written; only an earlier torn line is a gap.
    let e; try { e = JSON.parse(line); } catch { if (i < lines.length - 1) gaps.push(`${src.id}: incomplete transcript record`); continue; }
    if (src.harness === 'pi') { if (i === 0 && e.type === 'session') { if (e.id !== src.id || e.cwd !== root) { gaps.push(`${src.id}: transcript identity mismatch`); return []; } continue; } if (e.id) entries.push(piEntry(e)); }
    else { let x; try { x = claudeEntry(e, src.id, root); } catch { gaps.push(`${src.id}: transcript identity mismatch`); return []; } if (x) entries.push(x); }
  }
  return entries;
}

function capture(config, scopedRoot, intake) {
  const st=fs.lstatSync(config);
  if (!st.isFile() || st.uid!==process.getuid() || (st.mode & 0o077)) throw Error('Private owner-only manifest required');
  const c = JSON.parse(fs.readFileSync(config, 'utf8'));
  c.turns=c.turns||{}; c.topics=c.topics||{}; c.routes=c.routes||{};
  if(scopedRoot!==undefined && c.root!==scopedRoot) throw Error('No orchestrator conversation for this factory');
  const gaps = [], turns = [], sessions = {}, reportDigests = {};
  const db = new DatabaseSync(path.join(c.root, '.brainfab/orchestrator.db'), {readOnly:true});
  try {
    if (db.prepare('select root from project').get()?.root !== c.root) throw Error('Project identity mismatch');
    const owner = db.prepare('select agent_session from owner').get()?.agent_session;
    const sources = orchestratorSources(c, owner);
    if (!sources.length) throw Error('No orchestrator transcript found');
    // FAC-102: a factory or console set up before @@RENAME@@ keeps the old location until it moves.
    if (intake?.watchTarget) intake.watchTarget(sources.map(s => s.file), path.dirname(userPath(path.join(c.root, '.brainfab', 'orchestrator.db'), path.join(c.root, '.agent-brain', 'orchestrator.db'))));
    for (const src of sources) {
      const owners = new Map(), seen = new Set();
      for (const e of readSource(src, c.root, gaps)) {
        let owningUser; try { owningUser = ownerOfEntry(owners, { id: e.id, parentId: e.parentId, type: e.type, message: { role: e.role } }); } catch { continue; }
        if (e.type !== 'message' || seen.has(e.id)) continue;
        seen.add(e.id);
        if (e.role === 'assistant' && !e.text) continue;
        const note = c.turns[e.id], text = maskCredentials(e.text);
        turns.push({ id: e.id, ...(e.role === 'user' ? { promptId: promptId(src.id, e.id), kind: e.kind } : { replyTo: owningUser ? promptId(src.id, owningUser) : null }), at: e.at, role: e.role, text, digest: digest(e.text), session: src.id, harness: src.harness, topics: note?.topics || [] });
      }
    }
    turns.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const routes={},observed={};
    for(const [id,hash] of Object.entries(c.routes)) {
      const r=db.prepare('select request,session_id,action,outcome from decisions where id=?').get(Number(id));
      if(!r || digest(r.request)!==hash){gaps.push(`D${id}: routing evidence unavailable`);continue;}
      routes[id]={session:r.session_id,outcome:r.outcome};
      const s=db.prepare('select id,ticket,status,summary,summary_at,last_active_at from sessions where id=?').get(r.session_id);
      if(s) {observed[id]=r; reportDigests[s.id]=digest(s.summary||'');}
      if(s) sessions[s.id]={name:c.workerLabels?.[s.id]||null,reportedAt:s.summary_at,status:s.status,ticket:s.ticket,at:s.summary_at||s.last_active_at,prs:[...new Set((s.summary||'').match(/(?:PR\s*#)\d+/gi)||[])],summary:s.summary?maskCredentials(s.summary):null};
    }
    for(const t of turns) if(t.role==='user') {
      const note=c.turns[t.id];t.sessions=verifiedDispatches(t,note,observed);
      const review=note?.progress,r=review&&turns.find(x=>x.role==='assistant'&&x.id===review.reply&&x.replyTo===t.promptId);
      if(r&&r.digest===review.digest){t.progress={outcome:review.outcome,remaining:review.remaining,blocked:review.blocked,at:r.at};
        if(!t.sessions.length&&review.noDispatchUntilReply&&db.prepare('SELECT count(*) n FROM decisions WHERE at BETWEEN ? AND ?').get(t.at,r.at).n===0)t.noDispatchUntil=r.at;
      }
    }
    const parent = typeof c.parent === 'string' && UUID.test(c.parent) ? c.parent : sources[0].id;
    const brief=require('./outcome-brief').buildBrief(c,{turns,routes,sessions},reportDigests);
    return {parent, sources: sources.map(s => ({ id: s.id, harness: s.harness })), turns, topics:c.topics, routes, sessions, gaps, brief};
  } finally {db.close();}
}
module.exports={capture,digest,verifiedDispatches,promptId,ownerOfEntry,maskCredentials,ownerText};
