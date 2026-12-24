'use strict';
// Local opt-in only. No transcript discovery, provider calls, or worker lookups.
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
    const file = db.prepare('select agent_session from owner').get()?.agent_session;
    const dir = path.join(os.homedir(), '.pi/agent/sessions', '--'+c.root.split('/').filter(Boolean).join('-')+'--');
    if (!file || path.dirname(file)!==dir || !/^[\w.-]+\.jsonl$/.test(path.basename(file)) || !path.basename(file).endsWith('_'+c.parent+'.jsonl') || fs.realpathSync(file)!==file) throw Error('Pinned parent unavailable');
    const rows = fs.readFileSync(file,'utf8').trimEnd().split('\n');
    const header = JSON.parse(rows.shift());
    if (header.type!=='session' || header.id!==c.parent || header.cwd!==c.root) throw Error('Parent identity mismatch');
    let started = false,submitted=false;
    const policy=c.submittedProse,eligiblePolicy=policy?.version===1&&policy.parent===c.parent;
    if(intake?.watchTarget)intake.watchTarget(file);
    const seen = new Set(), owners=new Map(), repeat=new Map();
    const inhibited=new Set(Object.values(c.turns).filter(n=>n&&(!n.text||typeof n.text!=='string')).map(n=>n.digest));
    for (const line of rows) {
      let e; try { e=JSON.parse(line); } catch { gaps.push('Incomplete transcript record'); continue; }
      const owningUser=ownerOfEntry(owners,e);
      if (e.id===c.first) started=true;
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
      if(submitted&&!note&&projection.visibility==='pending'&&!inhibited.has(hash)){
        const safe=require('./submitted-prose').submittedProse(text,m.role,m.content);if(safe)Object.assign(projection,safe);
      }
      if(intake?.ownerParent===header.id&&!note&&!inhibited.has(hash)&&projection.visibility==='pending'&&(m.role==='user'||owningUser)&&!m.content.some(p=>p.type==='toolCall')){
        const display=require('./owner-display').ownerDisplay(text);if(display){projection.text=display;projection.visibility='private-owner';}
      }
      if(eligiblePolicy&&e.id===policy.after&&m.role==='user'&&projection.visibility==='reviewed'&&note?.digest===policy.digest)submitted=true;
      if(intake?.observe)intake.observe({id:e.id,role:m.role,at:e.timestamp,digest:hash,visibility:projection.visibility,copyMatches:intake.proposal?.id===e.id&&onlyRedacts(text,intake.proposal.text)});
      turns.push({id:e.id,...(m.role==='user'?{promptId:promptId(header.id,e.id)}:{replyTo:owningUser}),at:e.timestamp,role:m.role,...projection,topics:projection.text?(note?.topics||[]):[]});
      if (!projection.text) gaps.push(`${e.id}: ${projection.visibility}`);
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
function onlyRedacts(source,copy){
  if(typeof copy!=='string'||!copy.trim())return false;if(copy===source)return true;
  const parts=copy.split(/\[(?:redacted|reference|withheld|code withheld)\]/);if(parts.length<2||!source.startsWith(parts[0])||!source.endsWith(parts.at(-1)))return false;
  let cursor=parts[0].length;for(const part of parts.slice(1,-1)){const i=source.indexOf(part,cursor);if(i<0)return false;cursor=i+part.length;}return cursor<=source.length-parts.at(-1).length;
}
module.exports={capture,digest,verifiedDispatches,promptId,ownerOfEntry,reviewedText,onlyRedacts};
