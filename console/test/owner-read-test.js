'use strict';
// Paired owner-only reading: consent, authorization, redaction, history and new arrivals.
const test=require('node:test'),crypto=require('node:crypto'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{Readable}=require('node:stream'),{EventEmitter}=require('node:events'),{DatabaseSync}=require('node:sqlite');
const {capture,digest}=require('../lib/orchestrator'),{ownerDisplay}=require('../lib/owner-display'),{promptApi}=require('../lib/prompt-api'),{subscribe}=require('../lib/prompt-changes'),store=require('../lib/prompt-state');
const txt=text=>[{type:'text',text}];

test('owner display withholds credentials, references, long values and code, and fails closed on hidden characters',()=>{
  const cases={'update?':'update?','line one\npassword: hunter2\nline three':'line one\n[sensitive content withheld]','Bearer abc':'[sensitive content withheld]','-----BEGIN PRIVATE KEY-----\nabc':'[sensitive content withheld]',
    'see https://example.invalid/a now':'see [reference] now','open /opt/app/.env and/or ~/notes':'open [reference] and/or [reference]','C:\\Users\\me\\file':'[reference]','write to a@b.example':'write to [address withheld]',
    'key AKIAABCDEFGHIJKLMNOP':'key [value withheld]','call 9876543210':'call [value withheld]','run `rm -rf x` now':'run [inline content withheld] now','```\nsecret\n```\nok':'[code withheld]\nok'};
  for(const [raw,shown] of Object.entries(cases))assert.equal(ownerDisplay(raw),shown,raw);
  for(const raw of ['pass\u200bword: x','a\u202eb','\x07bell','','   ',null,'x'.repeat(60001)])assert.equal(ownerDisplay(raw),null);
});

function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bf-owner-'))),old=process.env.HOME,oldCfg=process.env.FACTORY_PRIVATE_PARENT;process.env.HOME=home;
  t.after(()=>{process.env.HOME=old;if(oldCfg===undefined)delete process.env.FACTORY_PRIVATE_PARENT;else process.env.FACTORY_PRIVATE_PARENT=oldCfg;fs.rmSync(home,{recursive:true,force:true});});
  const root=path.join(home,'project'),parent='00000000-0000-4000-9000-000000000007',first='00000001',folder=path.join(root,'.agent-brain'),dir=path.join(home,'.pi/agent/sessions','--'+root.split('/').filter(Boolean).join('-')+'--'),source=path.join(dir,'fixture_'+parent+'.jsonl'),cfgDir=path.join(home,'private'),config=path.join(cfgDir,'review.json');
  fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(folder,{recursive:true});fs.mkdirSync(cfgDir,{mode:0o700});fs.writeFileSync(source,JSON.stringify({type:'session',id:parent,cwd:root})+'\n');
  let last=null;const append=(id,role,content)=>{fs.appendFileSync(source,JSON.stringify({type:'message',id,parentId:last,timestamp:new Date().toISOString(),message:{role,content}})+'\n');last=id;};
  const db=new DatabaseSync(path.join(folder,'orchestrator.db'));db.exec('create table project(root);create table owner(agent_session);create table decisions(id);');db.prepare('insert into project values(?)').run(root);db.prepare('insert into owner values(?)').run(source);db.close();
  append(first,'user',txt('first reviewed ask'));append('00000002','assistant',txt('Earlier reply about the timeline'));append('00000003','user',txt('Earlier unreviewed ask, password: hunter2'));append('00000004','user',txt('Owner withheld this one'));append('00000005','assistant',[{type:'text',text:'calling a tool'},{type:'toolCall',name:'bash'}]);
  const c={root,parent,first,turns:{[first]:{digest:digest('first reviewed ask'),text:'first reviewed ask',topics:[]},'00000004':{digest:digest('Owner withheld this one'),text:null,topics:[]}},routes:{},topics:{}};fs.writeFileSync(config,JSON.stringify(c),{mode:0o600});
  process.env.FACTORY_PRIVATE_PARENT=config;return {parent,config,root,append};
}
async function call(op,v,headers={}){const req=Readable.from([Buffer.from(v===undefined?'':JSON.stringify(v))]);req.method=v===undefined?'GET':'POST';req.socket={localPort:4517};req.headers={host:'127.0.0.1:4517',origin:'http://127.0.0.1:4517','content-type':'application/json',...headers};const res={headers:{},setHeader(k,x){this.headers[k]=x;},writeHead(n){this.status=n;return this;},end(s){this.data=JSON.parse(s);}};await promptApi(req,res,new URL('http://127.0.0.1:4517/api/orchestrator'+op));return res;}
const byId=(d,id)=>d.turns.find(x=>x.id===id);

test('owner-read requires a paired same-origin grant and explicit parent consent, and never widens the shared projection',async t=>{
  const {parent,config}=fixture(t),consent={parent,mode:'private-history-and-future'};
  assert.equal((await call('/owner-read',consent)).status,401);
  for(const headers of [{origin:'http://other.invalid'},{'content-type':'text/plain'},{host:'localhost:9999',origin:'http://localhost:9999'}])assert.equal((await call('/owner-read',consent,headers)).status,403);
  const code=store.withStore(config,true,db=>store.grant(db,'pair',parent)),token=(await call('/pair',{code})).data.token,auth={authorization:'Bearer '+token};
  for(const bad of [{parent},{mode:consent.mode},{parent:'00000000-0000-4000-9000-000000000008',mode:consent.mode},{parent,mode:'all'}])assert.equal((await call('/owner-read',bad,auth)).status,403);
  assert.equal((await call('/owner-read',consent,{authorization:'Bearer '+'x'.repeat(43)})).status,401);
  const r=await call('/owner-read',consent,auth);assert.equal(r.status,200);assert.equal(r.headers['Cache-Control'],'no-store');const d=r.data;
  assert.equal(byId(d,'00000001').visibility,'reviewed');
  assert.deepEqual([byId(d,'00000002').text,byId(d,'00000002').visibility,byId(d,'00000002').replyTo],['Earlier reply about the timeline','private-owner','00000001']);
  assert.deepEqual([byId(d,'00000003').text,byId(d,'00000003').visibility],['[sensitive content withheld]','private-owner']);
  assert.deepEqual([byId(d,'00000004').text,byId(d,'00000004').visibility],[null,'withheld']);
  assert.deepEqual([byId(d,'00000005').text,byId(d,'00000005').visibility],[null,'pending'],'assistant tool-call turns get no owner text');
  assert.ok(!JSON.stringify(d).includes('hunter2'));
  // A private-owner prompt cannot be marked: decisions apply to reviewed text only.
  assert.equal((await call('/state',{id:byId(d,'00000003').promptId,action:'resolve',revision:0},auth)).status,403);
  const shared=(await call('',undefined)).data;for(const id of ['00000002','00000003'])assert.deepEqual([byId(shared,id).text,byId(shared,id).visibility],[null,'pending']);
});

test('an open subscriber is told about a new prompt and reply, and owner-read then returns history plus both',async t=>{
  const {parent,config,root,append}=fixture(t),code=store.withStore(config,true,db=>store.grant(db,'pair',parent)),auth={authorization:'Bearer '+(await call('/pair',{code})).data.token},consent={parent,mode:'private-history-and-future'};
  const before=(await call('/owner-read',consent,auth)).data.turns.length;
  const res=new EventEmitter();let events=0,notified;res.writeHead=()=>res;res.write=x=>{if(x.startsWith('data:')){events++;notified?.();}};res.end=()=>{};subscribe(config,root,res,capture);t.after(()=>res.emit('close'));
  await new Promise(r=>setTimeout(r,120));const settled=events;
  const next=()=>new Promise((resolve,reject)=>{const tm=setTimeout(()=>reject(Error('no refresh event')),2000);notified=()=>{clearTimeout(tm);notified=null;resolve();};});
  let arrived=next(),started=performance.now();append('00000006','user',txt('why are new free-form prompts slow to show up here'));await arrived;assert.ok(events>settled);assert.ok(performance.now()-started<1000,'prompt refresh within a second');
  let d=(await call('/owner-read',consent,auth)).data;assert.equal(d.turns.length,before+1);assert.deepEqual([d.turns.at(-1).text,d.turns.at(-1).visibility],['why are new free-form prompts slow to show up here','private-owner']);
  arrived=next();append('00000007','assistant',txt('They now arrive through the change stream.'));await arrived;
  d=(await call('/owner-read',consent,auth)).data;assert.deepEqual([d.turns.at(-1).text,d.turns.at(-1).replyTo],['They now arrive through the change stream.','00000006']);
  assert.equal(byId(d,'00000002').text,'Earlier reply about the timeline','history is still there');
  const shared=(await call('',undefined)).data;assert.equal(byId(shared,'00000006').text,null);
});

test('when orchestration moves to a Claude Code session, its transcript continues the pinned history without review',async t=>{
  const {parent,config,root}=fixture(t),home=process.env.HOME,next='00000000-0000-4000-9000-0000000000c1',db=new DatabaseSync(path.join(root,'.agent-brain/orchestrator.db'));db.prepare('update owner set agent_session=?').run(next);db.close();
  const cdir=path.join(home,'.claude/projects',root.replace(/[^A-Za-z0-9]/g,'-')),cfile=path.join(cdir,next+'.jsonl');fs.mkdirSync(cdir,{recursive:true});
  let last=null;const add=(type,content,extra={})=>{const uuid=crypto.randomUUID();fs.appendFileSync(cfile,JSON.stringify({type,uuid,parentUuid:last,sessionId:next,cwd:root,timestamp:new Date().toISOString(),message:{role:type,content},...extra})+'\n');last=uuid;return uuid;};
  fs.appendFileSync(cfile,JSON.stringify({type:'permission-mode',sessionId:next})+'\n');
  const ask=add('user','what is the console doing now');add('assistant',[{type:'thinking',thinking:'x'}]);add('assistant',[{type:'tool_use',name:'Bash',input:{}}]);add('user',[{type:'tool_result',content:'out'}]);const reply=add('assistant',[{type:'text',text:'Landing the console.'}]);add('user','meta note',{isMeta:true});
  const shared=(await call('',undefined)).data,a=byId(shared,ask);
  assert.ok(byId(shared,'00000001'),'pinned history still shown');assert.deepEqual([a.role,a.text,a.visibility,a.promptId],['user',null,'pending',`BF:${next}:${ask}`]);
  assert.equal(shared.turns.filter(x=>x.role==='user'&&x.at>=byId(shared,ask).at).length,1,'tool results and meta records are not prompts');
  const code=store.withStore(config,true,db=>store.grant(db,'pair',parent)),auth={authorization:'Bearer '+(await call('/pair',{code})).data.token},consent={parent,mode:'private-history-and-future'};
  let d=(await call('/owner-read',consent,auth)).data;assert.deepEqual([byId(d,ask).text,byId(d,ask).visibility],['what is the console doing now','private-owner']);assert.deepEqual([byId(d,reply).text,byId(d,reply).replyTo],['Landing the console.',ask]);
  const res=new EventEmitter();let events=0,notified;res.writeHead=()=>res;res.write=x=>{if(x.startsWith('data:')){events++;notified?.();}};res.end=()=>{};subscribe(config,root,res,capture);t.after(()=>res.emit('close'));
  await new Promise(r=>setTimeout(r,120));const arrived=new Promise((resolve,reject)=>{const tm=setTimeout(()=>reject(Error('no refresh event')),2000);notified=()=>{clearTimeout(tm);notified=null;resolve();};});
  const fresh=add('user','a new prompt after the move');await arrived;d=(await call('/owner-read',consent,auth)).data;assert.equal(byId(d,fresh).text,'a new prompt after the move');
  fs.appendFileSync(cfile,JSON.stringify({type:'user',uuid:crypto.randomUUID(),sessionId:'00000000-0000-4000-9000-0000000000ff',cwd:root,message:{role:'user',content:'foreign'}})+'\n');
  assert.ok((await call('',undefined)).data.gaps.some(g=>/identity|unavailable/i.test(g)),'a record from another session refuses the source');
});
