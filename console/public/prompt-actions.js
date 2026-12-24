'use strict';
const promptActions=(()=>{
  let token=''; // Owner grant is scoped to this page; never persist it or put it in a URL.
  function add(p,tag,text=''){const e=document.createElement(tag);e.textContent=text;p.append(e);return e;}
  async function post(scope,op,payload){const r=await fetch('/api/orchestrator/'+op+'?scope='+encodeURIComponent(scope),{method:'POST',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(payload)});const v=await r.json();if(!r.ok){if(r.status===401)token='';throw Object.assign(Error(v.error||'Request failed'),{status:r.status});}return v;}
  const label=t=>({'resolved-by-human':'Resolved by human','resolved-by-agent':'Resolved by agent','not-resolved':'Not resolved','unassessed':'Not assessed'})[t.state?.assessment]||(t.state?.resolution==='resolved'&&['agent','human'].includes(t.state?.actor)?`Resolved by ${t.state.actor}`:t.state?.resolution==='open'&&t.state?.actor==='human'?'Not resolved':'Not assessed');
  // One pairing form shape for decisions and private reading; the code is cleared before it is sent.
  function pairForm(p,scope,action,done,fail){const form=add(p,'form');form.className='owner-pair';add(form,'p','In your local console checkout, run node console/bin/prompt.js pair with FACTORY_PRIVATE_PARENT set. Enter the single-use code here.');const l=add(form,'label','Owner code '),input=add(l,'input');input.type='password';input.autocomplete='off';add(form,'button',action).type='submit';form.onsubmit=async e=>{e.preventDefault();const code=input.value.trim();input.value='';try{token=(await post(scope,'pair',{code})).token;form.remove();done();}catch(err){fail(err.message);}};input.focus();return form;}
  function controls(p,t,scope,changed){
    if(t.text==null||t.visibility==='private-owner'){add(p,'span',label(t));return;}
    const menu=add(p,'details');menu.dataset.key='status-'+t.id;add(menu,'summary',label(t));if(label(t)==='Not assessed')add(menu,'small','No one has recorded a decision for this prompt. A reply alone does not mark it resolved.');else if(label(t)==='Not resolved')add(menu,'small','A human explicitly marked this prompt not resolved.');const box=add(menu,'div');box.className='decision-controls';const info=add(menu,'small');info.setAttribute('role','status');let pairing;
    function pair(){if(pairing?.isConnected){pairing.querySelector('input').focus();return;}pairing=pairForm(menu,scope,'Unlock changes',()=>{pairing=null;info.textContent='Unlocked. Select the decision to save.';},m=>{info.textContent=m;});}
    for(const [text,action] of [['Resolved','resolve'],['I think not resolved','reopen'],t.state?.archived?['Restore','restore']:['Archive','archive']]){const b=add(box,'button',text);b.type='button';b.onclick=async()=>{if(!token){pair();return;}try{t.state=await post(scope,'state',{id:t.promptId,action,revision:t.state?.revision||0});changed();}catch(e){info.textContent=e.message;if(e.status===401)pair();}};}
  }
  return {label,controls,post,pairForm,paired:()=>!!token,lock:()=>{token='';}};
})();
