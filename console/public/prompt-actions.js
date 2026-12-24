'use strict';
const promptActions=(()=>{
  function add(p,tag,text=''){const e=document.createElement(tag);e.textContent=text;p.append(e);return e;}
  async function post(scope,op,payload){const r=await fetch('/api/orchestrator/'+op+'?scope='+encodeURIComponent(scope),{method:'POST',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});const v=await r.json();if(!r.ok)throw Object.assign(Error(v.error||'Request failed'),{status:r.status});return v;}
  const label=t=>({'resolved-by-human':'Resolved by human','resolved-by-agent':'Resolved by agent','not-resolved':'Not resolved','unassessed':'Not assessed'})[t.state?.assessment]||(t.state?.resolution==='resolved'&&['agent','human'].includes(t.state?.actor)?`Resolved by ${t.state.actor}`:t.state?.resolution==='open'&&t.state?.actor==='human'?'Not resolved':'Not assessed');
  function controls(p,t,scope,changed){
    if(t.state?.unavailable){add(p,'span',label(t));add(p,'small',' Decisions cannot be saved: '+t.state.unavailable);return;}
    const menu=add(p,'details');menu.dataset.key='status-'+t.id;add(menu,'summary',label(t));if(label(t)==='Not assessed')add(menu,'small','No one has recorded a decision for this prompt. A reply alone does not mark it resolved.');else if(label(t)==='Not resolved')add(menu,'small','A human explicitly marked this prompt not resolved.');const box=add(menu,'div');box.className='decision-controls';const info=add(menu,'small');info.setAttribute('role','status');
    for(const [text,action] of [['Resolved','resolve'],['I think not resolved','reopen'],t.state?.archived?['Restore','restore']:['Archive','archive']]){const b=add(box,'button',text);b.type='button';b.onclick=async()=>{try{t.state=await post(scope,'state',{id:t.promptId,action,revision:t.state?.revision||0});changed();}catch(e){info.textContent=e.message;}};}
  }
  return {label,controls,post};
})();
