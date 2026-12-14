'use strict';
const {createHash}=require('node:crypto');
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0,24);
const kinds=new Set(['done','moving','execution failure','intentional hold','review wait','integration wait','dependency wait','unknown']);
// Judgments come only from locally reviewed, content-bound evidence. A worker
// heartbeat is neither movement nor a missed checkpoint. Session and ask states differ.
function buildBrief(c,{turns,routes,sessions},reportDigests,now=Date.now()){
 return Object.entries(c.topics).map(([key,[goal,ids]])=>{
  const note=c.outcomes?.[key], original=turns.find(t=>t.role==='user'&&t.text&&t.topics.includes(key));
  const linked=[...new Set(ids.map(id=>routes[id]?.session).filter(id=>sessions[id]))];
  const src=note?.source, s=sessions[src?.session], t=src?.turn&&turns.find(e=>e.id===src.turn&&e.text&&e.topics.includes(key));
  const valid=Boolean(original&&((s&&linked.includes(src.session)&&reportDigests[src.session]===src.digest)||(t&&c.turns[t.id]?.digest===src.digest)));
  const historic=!valid && original && linked.includes(src?.session) && src.at && Boolean(c.summaries?.[src.digest]);
  const at=valid?(t?.at||src.at||s?.reportedAt||null):historic?src.at:null;
  const lastContact=linked.map(id=>sessions[id].at).filter(Boolean).sort().at(-1)||null;
  const row={key,goal,lastContact,original:original?.id||null,linked,kind:valid&&kinds.has(note.kind)?note.kind:'unknown',achieved:(valid||historic)?note.achieved:null,left:valid?note.left:null,cause:valid?note.cause:null,human:valid?note.human:null,checkpoint:valid?note.checkpoint:null,due:valid?note.due:null,movement:(valid||historic)?note.movement:null,at,source:(valid||historic)?(s?`S${src.session} report`:`Turn ${t.id}`):null,changedSource:Boolean(note&&!valid)};
  row.stale=Boolean(row.kind!=='done'&&row.checkpoint&&row.due&&Date.parse(row.due)<=now);
  // Separate signatures allow the client to explain a change without saving prose.
  row.revs={outcome:hash([row.kind,row.achieved,row.left,row.cause,row.human,row.changedSource]),movement:hash([row.movement,row.source]),checkpoint:hash([row.checkpoint,row.due,row.stale]),report:hash(linked.map(id=>[id,sessions[id].summary||Boolean(sessions[id].reportedAt)])),routing:hash([ids.map(id=>[id,routes[id]?.session,routes[id]?.outcome]),linked.map(id=>[id,sessions[id].status,sessions[id].ticket,sessions[id].prs])])};
  return row;
 });
}
module.exports={buildBrief};
