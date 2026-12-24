'use strict';
// Local opt-in only. No transcript discovery beyond the pinned parent and the
// owner session orchestrator.db names, no provider calls, no worker lookups.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const digest = s => crypto.createHash('sha256').update(s).digest('hex');
// A shared intent is not evidence that a prompt was sent to a worker. Bind the
// reviewed association to the exact request, receiver, operation and delivery result.
function verifiedDispatches(turn, note, observed) {
  if (turn.role!=='user'||turn.text==null) return [];
  return [...new Set(Object.entries(note?.dispatches||{}).flatMap(([id,signature])=>{
    const d=observed[id];if(!d||!['new','sent','resumed'].includes(d.outcome))return [];
    return digest(JSON.stringify([d.request,d.session_id,d.action,d.outcome]))===signature?[d.session_id]:[];
  }))];
}
// Pi entry IDs identify entries inside one transcript (not content hashes).
function promptId(parent,id){if(!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(parent)||!/^[-\w]{1,64}$/.test(id))throw Error('Unusable source identity');return `BF:${parent}:${id}`;}
function ownerOfEntry(owners,e){if(!e.id)return null;if(owners.has(e.id))throw Error('Ambiguous transcript entry ID');const user=e.type==='message'&&e.message?.role==='user'?e.id:owners.get(e.parentId)||null;owners.set(e.id,user);return user;}
// Only a digest-matched, explicitly reviewed projection is publishable. Reasons
// describe what is known about the source; none contains the unreviewed text.
function reviewedText(source,note){
  if(!source)return {text:null,visibility:'no-public-text'};
  if(!note)return {text:null,visibility:'pending'};
  if(note.digest!==digest(source))return {text:null,visibility:'changed'};
  if(note.text===null)return {text:null,visibility:'withheld'};
  if(typeof note.text!=='string'||!note.text.trim())return {text:null,visibility:'incomplete-review'};
  return {text:note.text,visibility:'reviewed'};
}
// Optional intake is in-process and local CLI only (never supplied by HTTP).
// It gets IDs/digests and a comparison result, never raw source or tool blocks.
function capture(config, scopedRoot, intake) {
  const st=fs.lstatSync(config);
  if (!st.isFile() || st.uid!==process.getuid() || (st.mode & 0o077)) throw Error('Private owner-only manifest required');
  const c = JSON.parse(fs.readFileSync(config, 'utf8'));
  if(scopedRoot!==undefined && c.root!==scopedRoot) throw Error('No reviewed parent for this factory');
  const gaps = [], turns = [], sessions = {}, reportDigests = {};
  const db = new DatabaseSync(path.join(c.root, '.agent-brain/orchestrator.db'), {readOnly:true});
  try {
    if (db.prepare('select root from project').get()?.root !== c.root) throw Error('Project identity mismatch');
    const owner = db.prepare('select agent_session from owner').get()?.agent_session;
    const sources = parentSources(c, owner);
    let started = false,submitted=false;
    const policy=c.submittedProse,eligiblePolicy=policy?.version===1&&policy.parent===c.parent;
    if(intake?.watchTarget)intake.watchTarget(sources.at(-1).file);
    const seen = new Set(), repeat=new Map();
    const inhibited=new Set(Object.values(c.turns).filter(n=>n&&(!n.text||typeof n.text!=='string')).map(n=>n.digest));
    for (const {header, rows, pinned} of sources) {
    const owners=new Map();
    for (const line of rows) {
      let e; try { e=pinned?JSON.parse(line):claudeEntry(JSON.parse(line),header,c.root); } catch (err) { if (err.message==='Parent identity mismatch') throw err; gaps.push('Incomplete transcript record'); continue; }
      if (!e) continue;
      const owningUser=ownerOfEntry(owners,e);
      if (pinned && e.id===c.first) started=true;
      if (!started || e.type!=='message' || seen.has(e.id)) continue;
      const m=e.message;
      if (!(m.role==='user' || m.role==='assistant')) continue;
      const text=(Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='text').map(p=>p.text).join('\n');
      if (!text && m.role!=='user') continue;
      seen.add(e.id);
      const note=c.turns[e.id],projection=reviewedText(text,note),hash=digest(text);
      // Only literal, explicitly approved short user phrases; no similarity,
      // assistant reuse, attachments, inherited intent/dispatch, or override of an entry review.
      const literal=m.role==='user'&&Array.isArray(m.content)&&m.content.every(p=>p.type==='text')&&/^[A-Za-z ?!.]{1,80}$/.test(text)&&!inhibited.has(hash);
      if(literal&&note?.repeatExactUserText===true&&projection.visibility==='reviewed'&&projection.text===text)repeat.set(hash,e.id);
      if(literal&&!note&&repeat.has(hash)){projection.text=text;projection.visibility='reviewed';projection.reviewSource='approved-identical-user-text';}
      if(pinned&&submitted&&!note&&projection.visibility==='pending'&&!inhibited.has(hash)){
        const safe=require('./submitted-prose').submittedProse(text,m.role,m.content);if(safe)Object.assign(projection,safe);
      }
      if(intake?.ownerParent===c.parent&&!note&&!inhibited.has(hash)&&projection.visibility==='pending'&&(m.role==='user'||owningUser)&&!m.content.some(p=>p.type==='toolCall')){
        const display=require('./owner-display').ownerDisplay(text);if(display){projection.text=display;projection.visibility='private-owner';}
      }
      if(eligiblePolicy&&e.id===policy.after&&m.role==='user'&&projection.visibility==='reviewed'&&note?.digest===policy.digest)submitted=true;
      if(intake?.observe)intake.observe({id:e.id,role:m.role,at:e.timestamp,digest:hash,visibility:projection.visibility,copyMatches:intake.proposal?.id===e.id&&onlyRedacts(text,intake.proposal.text)});
      turns.push({id:e.id,...(m.role==='user'?{promptId:promptId(header.id,e.id)}:{replyTo:owningUser}),at:e.timestamp,role:m.role,...projection,topics:projection.text?(note?.topics||[]):[]});
      if (!projection.text) gaps.push(`${e.id}: ${projection.visibility}`);
    }
    }
    if (!started) gaps.push('First handoff missing');
    for(const id of Object.keys(c.turns)) if(!seen.has(id)) gaps.push(`${id}: expected public turn missing`);
    const routes={},observed={};
    for(const [id,hash] of Object.entries(c.routes)) {
      const r=db.prepare('select request,session_id,action,outcome from decisions where id=?').get(Number(id));
      if(!r || digest(r.request)!==hash){gaps.push(`D${id}: routing evidence unavailable`);continue;}
      routes[id]={session:r.session_id,outcome:r.outcome};
      const s=db.prepare('select id,ticket,status,summary,summary_at,last_active_at from sessions where id=?').get(r.session_id);
      if(s) {observed[id]=r; reportDigests[s.id]=digest(s.summary||'');}
      if(s) sessions[s.id]={name:c.workerLabels?.[s.id]||null,reportedAt:s.summary_at,status:s.status,ticket:s.ticket,at:s.summary_at||s.last_active_at,prs:[...new Set((s.summary||'').match(/(?:PR\s*#)\d+/gi)||[])],summary:c.summaries?.[digest(s.summary||'')]||null};
    }
    for(const t of turns) if(t.role==='user') {
      const note=c.turns[t.id];t.sessions=verifiedDispatches(t,note,observed);
      const review=note?.progress,r=review&&turns.find(x=>x.role==='assistant'&&x.id===review.reply&&x.replyTo===t.id&&x.text);
      if(t.text&&r&&c.turns[r.id]?.digest===review.digest){t.progress={outcome:review.outcome,remaining:review.remaining,blocked:review.blocked,at:r.at};
        if(!t.sessions.length&&review.noDispatchUntilReply&&db.prepare('SELECT count(*) n FROM decisions WHERE at BETWEEN ? AND ?').get(t.at,r.at).n===0)t.noDispatchUntil=r.at;
      }
    }
    const latest=db.prepare('select max(id) as id from decisions').get().id;
    if(latest>Math.max(0,...Object.keys(c.routes).map(Number))) gaps.push('New routing decisions await verified turn attribution');
    const brief=require('./outcome-brief').buildBrief(c,{turns,routes,sessions},reportDigests);
    return {parent:c.parent, turns, topics:c.topics, routes, sessions, gaps, brief};
  } finally {db.close();}
}
// The pinned parent is the Pi session the manifest names; its transcript holds the
// reviewed history. When orchestration has since moved to a Claude Code session
// (the owner row in orchestrator.db names it), that session's transcript continues
// the conversation. Its turns carry no review, so they stay pending unless the
// owner reads them through a paired grant. Both files are resolved by exact ID in
// a fixed directory and checked for identity; nothing else is discovered.
const UUID=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function ownedFile(file){const st=fs.lstatSync(file);if(!st.isFile()||st.uid!==process.getuid()||fs.realpathSync(file)!==file)throw Error('Pinned parent unavailable');return file;}
function parentSources(c, owner) {
  const dir = path.join(os.homedir(), '.pi/agent/sessions', '--'+c.root.split('/').filter(Boolean).join('-')+'--');
  let file=null;
  if (typeof owner==='string' && path.dirname(owner)===dir && /^[\w.-]+\.jsonl$/.test(path.basename(owner)) && path.basename(owner).endsWith('_'+c.parent+'.jsonl')) file=owner;
  else if (UUID.test(c.parent)) { let names=[];try{names=fs.readdirSync(dir).filter(n=>/^[\w.-]+\.jsonl$/.test(n)&&n.endsWith('_'+c.parent+'.jsonl'));}catch{} if(names.length===1)file=path.join(dir,names[0]); }
  if (!file) throw Error('Pinned parent unavailable');
  ownedFile(file);
  const rows = fs.readFileSync(file,'utf8').trimEnd().split('\n');
  const header = JSON.parse(rows.shift());
  if (header.type!=='session' || header.id!==c.parent || header.cwd!==c.root) throw Error('Parent identity mismatch');
  const sources=[{header,rows,file,pinned:true}];
  if (typeof owner==='string' && UUID.test(owner) && owner!==c.parent) {
    const cfile=path.join(os.homedir(),'.claude/projects',c.root.replace(/[^A-Za-z0-9]/g,'-'),owner+'.jsonl');
    ownedFile(cfile);
    const crows=fs.readFileSync(cfile,'utf8').trimEnd().split('\n').filter(Boolean);
    sources.push({header:{type:'session',id:owner,cwd:c.root},rows:crows,file:cfile,pinned:false});
  } else if (typeof owner==='string' && file!==owner) throw Error('Pinned parent unavailable');
  return sources;
}
// One Claude Code transcript record in the Pi entry shape the reader uses. Only
// main-thread user and assistant records are messages; a user record made only of
// tool results is a tool result, and tool calls keep their marker so they never
// get owner text. Records of another session or directory are refused outright.
function claudeEntry(e, header, root) {
  if (!e || typeof e.uuid!=='string') return null;
  if (e.type==='user'||e.type==='assistant') {
    if (e.sessionId!==header.id || e.cwd!==root) throw Error('Parent identity mismatch');
    if (e.isSidechain || e.isMeta || e.isCompactSummary) return { id:e.uuid, parentId:e.parentUuid||null, type:'record' };
    const m=e.message||{}, raw=typeof m.content==='string'?[{type:'text',text:m.content}]:Array.isArray(m.content)?m.content:[];
    const content=raw.filter(p=>p&&['text','tool_use','tool_result'].includes(p.type)).map(p=>p.type==='text'?{type:'text',text:String(p.text??'')}:p.type==='tool_use'?{type:'toolCall',name:p.name}:{type:'toolResult'});
    const role=m.role==='user'&&content.length&&content.every(p=>p.type==='toolResult')?'toolResult':m.role;
    return { id:e.uuid, parentId:e.parentUuid||null, type:'message', timestamp:e.timestamp, message:{ role, content } };
  }
  return { id:e.uuid, parentId:e.parentUuid||null, type:'record' };
}
function onlyRedacts(source,copy){
  if(typeof copy!=='string'||!copy.trim())return false;if(copy===source)return true;
  const parts=copy.split(/\[(?:redacted|reference|withheld|code withheld)\]/);if(parts.length<2||!source.startsWith(parts[0])||!source.endsWith(parts.at(-1)))return false;
  let cursor=parts[0].length;for(const part of parts.slice(1,-1)){const i=source.indexOf(part,cursor);if(i<0)return false;cursor=i+part.length;}return cursor<=source.length-parts.at(-1).length;
}
module.exports={capture,digest,verifiedDispatches,promptId,ownerOfEntry,reviewedText,onlyRedacts};
