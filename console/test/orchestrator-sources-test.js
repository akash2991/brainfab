'use strict';
// The orchestrator conversation is read from every orchestrator session's own
// transcript and shown as written: no review copy, no pairing, credentials masked.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto'),{EventEmitter}=require('node:events'),{DatabaseSync}=require('node:sqlite');
const {capture,ownerText,maskCredentials}=require('../lib/orchestrator'),{subscribe}=require('../lib/prompt-changes');

function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bf-orch-'))),old=process.env.HOME;process.env.HOME=home;t.after(()=>{process.env.HOME=old;fs.rmSync(home,{recursive:true,force:true});});
  const root=path.join(home,'project'),pi='00000000-0000-4000-9000-000000000001',piDir=path.join(home,'.pi/agent/sessions','--'+root.split('/').filter(Boolean).join('-')+'--'),cDir=path.join(home,'.claude/projects',root.replace(/[^A-Za-z0-9]/g,'-'));
  for(const d of [piDir,cDir,path.join(root,'.brainfab')])fs.mkdirSync(d,{recursive:true});
  const piFile=path.join(piDir,'2026-12-13_'+pi+'.jsonl');let piLast=null;fs.writeFileSync(piFile,JSON.stringify({type:'session',id:pi,cwd:root})+'\n');
  const piAdd=(role,content,at)=>{const id=crypto.randomBytes(4).toString('hex');fs.appendFileSync(piFile,JSON.stringify({type:'message',id,parentId:piLast,timestamp:at,message:{role,content}})+'\n');piLast=id;return id;};
  const db=new DatabaseSync(path.join(root,'.brainfab/orchestrator.db'));db.exec('create table project(root);create table owner(agent_session);create table decisions(id);');db.prepare('insert into project values(?)').run(root);db.prepare('insert into owner values(?)').run(piFile);db.close();
  const config=path.join(home,'manifest.json');fs.writeFileSync(config,JSON.stringify({root,parent:pi,turns:{},routes:{},topics:{}}),{mode:0o600});
  const claude=(id)=>{const file=path.join(cDir,id+'.jsonl');let last=null;fs.writeFileSync(file,'');return {file,add:(type,content,extra={})=>{const uuid=crypto.randomUUID();fs.appendFileSync(file,JSON.stringify({type,uuid,parentUuid:last,sessionId:id,cwd:root,timestamp:extra.at||new Date().toISOString(),message:{role:type,content},...extra})+'\n');last=uuid;return uuid;},raw:r=>fs.appendFileSync(file,JSON.stringify(r)+'\n')};};
  const setOwner=v=>{const d=new DatabaseSync(path.join(root,'.brainfab/orchestrator.db'));d.prepare('update owner set agent_session=?').run(v);d.close();};
  return {root,config,pi,piAdd,claude,setOwner};
}
const start=(c,command='node skills/orchestrator/scripts/orchestrator.js start',ok=true,extra={})=>{const id='toolu_'+crypto.randomBytes(6).toString('hex');c.add('assistant',[{type:'tool_use',id,name:'Bash',input:{command}}],extra);c.add('user',[{type:'tool_result',tool_use_id:id,content:ok?'owner':'refused',is_error:!ok}],extra);};
const FAKE_KEY='sk-ant-'+'x1'.repeat(14);
const users=d=>d.turns.filter(t=>t.role==='user');
const repliesOf=(d,t)=>d.turns.filter(r=>r.role==='assistant'&&r.replyTo===t.promptId).map(r=>r.text);

test('every prompt and reply shows its real text across the Pi history and later Claude Code sessions',t=>{
  const f=fixture(t);
  const p1=f.piAdd('user',[{type:'text',text:'ship the console'}],'2026-12-14T00:00:00Z');f.piAdd('assistant',[{type:'toolCall',name:'bash',arguments:{command:'ls'}}],'2026-12-14T00:00:01Z');f.piAdd('toolResult',[{type:'text',text:'out'}],'2026-12-14T00:00:02Z');f.piAdd('assistant',[{type:'text',text:'Shipping it.'}],'2026-12-14T00:00:03Z');
  // A Claude Code session that claimed orchestration is found without any config naming it.
  const old=f.claude('00000000-0000-4000-9000-0000000000a1');old.add('user','<command-message>orchestrator</command-message>\n<command-name>/orchestrator</command-name>',{at:'2026-12-23T20:35:00Z',origin:{kind:'human'}});
  start(old,undefined,true,{at:'2026-12-23T20:35:01Z'});old.add('assistant',[{type:'text',text:'I own orchestration now.'}],{at:'2026-12-23T20:35:02Z'});
  // An unrelated session in the same project is not an orchestrator.
  const other=f.claude('00000000-0000-4000-9000-0000000000b2');other.add('user','unrelated work',{at:'2026-12-23T21:00:00Z'});other.add('assistant',[{type:'tool_use',name:'Bash',input:{command:'node skills/orchestrator/scripts/orchestrator.js report --summary x'}}]);
  // The current owner, named only by orchestrator.db.
  const cur=f.claude('00000000-0000-4000-9000-0000000000c3');f.setOwner('00000000-0000-4000-9000-0000000000c3');
  cur.raw({type:'permission-mode',sessionId:'00000000-0000-4000-9000-0000000000c3'});
  const ask=cur.add('user','<system-reminder>harness note</system-reminder>fix the page, my password: hunter2-9x stays private',{at:'2026-12-24T10:00:00Z',origin:{kind:'human'}});
  cur.add('user','Expanded skill body the harness inserted',{isMeta:true,at:'2026-12-24T10:00:01Z'});cur.add('assistant',[{type:'thinking',thinking:'x'}]);cur.add('assistant',[{type:'tool_use',name:'Bash',input:{}}]);cur.add('user',[{type:'tool_result',content:'out'}]);
  cur.add('assistant',[{type:'text',text:`Fixed. Token ${FAKE_KEY} is masked.`}],{at:'2026-12-24T10:00:05Z'});
  const check=cur.add('user','Orchestrator check (scheduled). Run status.',{isMeta:true,turnOrigin:'scheduled',at:'2026-12-24T10:10:00Z'});cur.add('assistant',[{type:'text',text:'All quiet.'}],{at:'2026-12-24T10:10:05Z'});
  const note=cur.add('user','<task-notification><task-id>b1</task-id><status>completed</status><summary>Background build finished</summary></task-notification>',{at:'2026-12-24T10:12:00Z'});

  const d=capture(f.config,f.root);
  assert.deepEqual(d.sources.map(s=>s.id.slice(-2)),['01','a1','c3']);
  assert.deepEqual(users(d).map(u=>[u.kind,u.text]),[['owner','ship the console'],['owner','/orchestrator'],['owner','fix the page, my password: [masked] stays private'],['scheduled','Orchestrator check (scheduled). Run status.'],['notification','Background build finished']]);
  assert.ok(!JSON.stringify(d).includes('hunter2')&&!JSON.stringify(d).includes(FAKE_KEY),'credentials are masked, nothing else');
  assert.deepEqual(repliesOf(d,users(d)[0]),['Shipping it.']);assert.deepEqual(repliesOf(d,users(d).find(u=>u.id===ask)),['Fixed. Token [masked] is masked.']);assert.deepEqual(repliesOf(d,users(d).find(u=>u.id===check)),['All quiet.']);
  assert.ok(users(d).every(u=>typeof u.text==='string'&&u.text&&!('visibility' in u)),'no review placeholders');
  assert.equal(users(d).find(u=>u.id===note).promptId,'BF:00000000-0000-4000-9000-0000000000c3:'+note);
  assert.equal(p1.length,8);
});

test('a record from another session or directory refuses that transcript, not the others',t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'kept'}],'2026-12-14T00:00:00Z');
  const cur=f.claude('00000000-0000-4000-9000-0000000000c3');f.setOwner('00000000-0000-4000-9000-0000000000c3');cur.add('user','mine',{origin:{kind:'human'}});
  cur.raw({type:'user',uuid:crypto.randomUUID(),sessionId:'00000000-0000-4000-9000-0000000000ff',cwd:f.root,message:{role:'user',content:'foreign'}});
  const d=capture(f.config,f.root);assert.deepEqual(users(d).map(u=>u.text),['kept']);assert.ok(d.gaps.some(g=>g.includes('identity mismatch')));
});

test('a prompt arriving in the live session, or a new orchestrator session taking over, refreshes an open page',async t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'history'}],'2026-12-14T00:00:00Z');
  const cur=f.claude('00000000-0000-4000-9000-0000000000c3');f.setOwner('00000000-0000-4000-9000-0000000000c3');start(cur);cur.add('user','first',{origin:{kind:'human'}});
  const res=new EventEmitter();let events=0,ended=false,notified;res.writeHead=()=>res;res.write=x=>{if(x.startsWith('data:')){events++;notified?.();}};res.end=()=>{ended=true;};subscribe(f.config,f.root,res,capture);t.after(()=>res.emit('close'));
  await new Promise(r=>setTimeout(r,120));
  const next=()=>new Promise((resolve,reject)=>{const tm=setTimeout(()=>reject(Error('no refresh event')),2000);notified=()=>{clearTimeout(tm);notified=null;resolve();};});
  let arrived=next(),started=performance.now();cur.add('user','Orchestrator check (scheduled).',{isMeta:true,turnOrigin:'scheduled'});await arrived;assert.ok(performance.now()-started<1000);
  assert.equal(users(capture(f.config,f.root)).at(-1).kind,'scheduled');
  arrived=next();const later=f.claude('00000000-0000-4000-9000-0000000000d4');start(later,'node "$ORCHESTRATOR_CLI" start');f.setOwner('00000000-0000-4000-9000-0000000000d4');await arrived;assert.ok(ended,'the stream ends so the page reconnects to the new set of transcripts');
  assert.deepEqual(capture(f.config,f.root).sources.map(s=>s.id.slice(-2)),['01','c3','d4']);
});

test('the owner text drops harness wrappers, and masking touches only the credential',()=>{
  assert.equal(ownerText('<command-message>brainfab</command-message>\n<command-name>/brainfab</command-name>\n<command-args>web-engineer go</command-args>'),'/brainfab web-engineer go');
  assert.equal(ownerText('<pasted_content id="1">the brief</pasted_content id="1">\n<system-reminder>x</system-reminder>'),'the brief');
  assert.equal(maskCredentials('use Bearer abcdefghijklmnopqrstuvwx then continue'),'use Bearer [masked] then continue');
  assert.equal(maskCredentials('see https://example.invalid/a and /opt/app/.env'),'see https://example.invalid/a and /opt/app/.env');
});

test('a cd inside the project, an auto-compaction and an interrupt keep the conversation whole',t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'history'}],'2026-12-14T00:00:00Z');
  const cur=f.claude('00000000-0000-4000-9000-0000000000c3');f.setOwner('00000000-0000-4000-9000-0000000000c3');
  const ask=cur.add('user','long task',{at:'2026-12-24T10:00:00Z',origin:{kind:'human'}});const work=cur.add('assistant',[{type:'tool_use',name:'Bash',input:{command:'cd console && ls'}}],{at:'2026-12-24T10:00:01Z',cwd:f.root+'/console'});
  cur.raw({type:'system',subtype:'compact_boundary',uuid:'00000000-0000-4000-9000-00000000cb01',parentUuid:null,logicalParentUuid:work,sessionId:'00000000-0000-4000-9000-0000000000c3',cwd:f.root+'/console'});
  cur.raw({type:'user',isCompactSummary:true,uuid:'00000000-0000-4000-9000-00000000cb02',parentUuid:'00000000-0000-4000-9000-00000000cb01',sessionId:'00000000-0000-4000-9000-0000000000c3',cwd:f.root+'/console',timestamp:'2026-12-24T10:05:00Z',message:{role:'user',content:'This session is being continued...'}});
  cur.raw({type:'assistant',uuid:'00000000-0000-4000-9000-00000000cb03',parentUuid:'00000000-0000-4000-9000-00000000cb02',sessionId:'00000000-0000-4000-9000-0000000000c3',cwd:f.root+'/console',timestamp:'2026-12-24T10:06:00Z',message:{role:'assistant',content:[{type:'text',text:'Done after compaction.'}]}});
  cur.raw({type:'user',uuid:'00000000-0000-4000-9000-00000000cb04',parentUuid:'00000000-0000-4000-9000-00000000cb03',sessionId:'00000000-0000-4000-9000-0000000000c3',cwd:f.root,timestamp:'2026-12-24T10:07:00Z',message:{role:'user',content:[{type:'text',text:'[Request interrupted by user]'}]}});
  const d=capture(f.config,f.root);assert.deepEqual(d.gaps,[]);assert.deepEqual(users(d).map(u=>u.text),['history','long task']);
  assert.deepEqual(repliesOf(d,users(d).find(u=>u.id===ask)),['Done after compaction.']);
  const away=f.claude('00000000-0000-4000-9000-0000000000e5');start(away);away.raw({type:'user',uuid:crypto.randomUUID(),sessionId:'00000000-0000-4000-9000-0000000000e5',cwd:f.root+'-other',message:{role:'user',content:'outside'}});
  assert.ok(capture(f.config,f.root).gaps.some(g=>g.includes('identity mismatch')),'a directory outside the project still refuses the transcript');
});

test('secret-named keys are masked with prefixes and JSON quotes, nothing else',()=>{
  for(const [raw,shown] of [['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY','AWS_SECRET_ACCESS_KEY=[masked]'],['DB_PASSWORD=Tr0ub4dor&3','DB_PASSWORD=[masked]'],['STRIPE_SECRET=abc_12345678x','STRIPE_SECRET=[masked]'],['{"api_key": "abc12345def"}','{"api_key": "[masked]"}'],['the secret: rotate it tomorrow','the secret: rotate it tomorrow'],['MY_TOKEN_COUNT=12','MY_TOKEN_COUNT=12']])assert.equal(maskCredentials(raw),shown,raw);
});

test('a decision store the server cannot use hides no prompt, and says why',async t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'still shown'}],'2026-12-14T00:00:00Z');
  const dir=path.join(path.dirname(f.config),'open');fs.mkdirSync(dir,{mode:0o755});fs.chmodSync(dir,0o755);const config=path.join(dir,'manifest.json');fs.copyFileSync(f.config,config);fs.chmodSync(config,0o600);
  const old=process.env.FACTORY_PRIVATE_PARENT;process.env.FACTORY_PRIVATE_PARENT=config;t.after(()=>{if(old===undefined)delete process.env.FACTORY_PRIVATE_PARENT;else process.env.FACTORY_PRIVATE_PARENT=old;});
  const {promptApi}=require('../lib/prompt-api'),res={headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(s){this.status=s;return this;},end(b){this.body=b;}};
  await promptApi({method:'GET',headers:{}},res,new URL('http://127.0.0.1:4517/api/orchestrator'));const d=JSON.parse(res.body);
  assert.equal(res.status,200);assert.deepEqual(users(d).map(u=>u.text),['still shown']);assert.equal(users(d)[0].state.assessment,'unassessed');assert.match(users(d)[0].state.unavailable,/0700/);assert.ok(d.gaps.some(g=>g.includes('0700')));
  const look={...res,headers:{}};await promptApi({method:'GET',headers:{}},look,new URL('http://127.0.0.1:4517/api/orchestrator/lookup?ref='+encodeURIComponent(users(d)[0].promptId)));assert.ok(JSON.parse(look.body).gaps.some(g=>g.includes('0700')),'lookup says why too');
  const {Readable}=require('node:stream'),req=Readable.from([Buffer.from(JSON.stringify({id:users(d)[0].promptId,action:'resolve',revision:0}))]);Object.assign(req,{method:'POST',socket:{localPort:4517},headers:{host:'127.0.0.1:4517',origin:'http://127.0.0.1:4517','content-type':'application/json'}});
  const post={...res,headers:{}};await promptApi(req,post,new URL('http://127.0.0.1:4517/api/orchestrator/state'));assert.equal(post.status,409);assert.match(JSON.parse(post.body).error,/0700/);
});

test('a factory that is not the manifest project says so instead of blaming its transcript',async t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'x'}],'2026-12-14T00:00:00Z');const old=process.env.FACTORY_PRIVATE_PARENT;process.env.FACTORY_PRIVATE_PARENT=f.config;t.after(()=>{if(old===undefined)delete process.env.FACTORY_PRIVATE_PARENT;else process.env.FACTORY_PRIVATE_PARENT=old;});
  const {promptApi}=require('../lib/prompt-api'),res={headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(s){this.status=s;return this;},end(b){this.body=b;}};
  await promptApi({method:'GET',headers:{}},res,new URL('http://127.0.0.1:4517/api/orchestrator'),(c)=>require('../lib/orchestrator').capture(c,'/elsewhere'));
  assert.deepEqual(JSON.parse(res.body).gaps,['Orchestrator conversation unavailable: No orchestrator conversation for this factory.']);
});

test('a Pi skill command shows as typed, and masking stays bounded and local',()=>{
  assert.equal(ownerText('<skill name="brainfab" location="/x/skills/brainfab/SKILL.md">\nReferences are relative to /x.\n\n# Brainfab\nlong body\n</skill>\n\nweb-engineer go'),'/skill:brainfab web-engineer go');
  assert.equal(ownerText('<skill name="plan" location="/x/SKILL.md">body</skill>'),'/skill:plan');
  assert.equal(maskCredentials('it starts with -----BEGIN OPENSSH PRIVATE KEY----- and then the explanation continues'),'it starts with -----BEGIN OPENSSH PRIVATE KEY----- and then the explanation continues');
  assert.equal(maskCredentials('-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAabcdefghijklmnop\nqrstuvwxyz0123456789ABCDEFGH\nrest of my note'),'-----BEGIN RSA PRIVATE KEY-----\n[masked]\nrest of my note');
  const blob='a_'.repeat(200000),started=performance.now();maskCredentials(blob);assert.ok(performance.now()-started<500,'no quadratic backtracking');
});


test('only a successful start on this project claims a session; tests and quotes of it do not',t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'history'}],'2026-12-14T00:00:00Z');
  const tries=[['f1','cd ~/Desktop/other-worktree && node skills/orchestrator/scripts/orchestrator.js start --db /tmp/x/orch.db'],['f2','ORCHESTRATOR_DB=/tmp/o.db node skills/orchestrator/scripts/orchestrator.js start'],['f3','node skills/orchestrator/scripts/orchestrator.js start --db /tmp/o.db'],['f4','herdr agent prompt w:1 "run node skills/orchestrator/scripts/orchestrator.js start"'],['f5','node skills/orchestrator/scripts/orchestrator.js start && rm -f x'],['f8','cd ~/Desktop/other-worktree && node skills/orchestrator/scripts/orchestrator.js start']];
  for(const [n,cmd] of tries){const c=f.claude('00000000-0000-4000-9000-0000000000'+n);c.add('user','a test session',{origin:{kind:'human'}});start(c,cmd);}
  const failed=f.claude('00000000-0000-4000-9000-0000000000f6');failed.add('user','tried',{origin:{kind:'human'}});start(failed,undefined,false);
  const pending=f.claude('00000000-0000-4000-9000-0000000000f7');pending.add('user','still starting',{origin:{kind:'human'}});pending.add('assistant',[{type:'tool_use',id:'toolu_x',name:'Bash',input:{command:'node skills/orchestrator/scripts/orchestrator.js start'}}]);
  assert.deepEqual(capture(f.config,f.root).sources.map(s=>s.id.slice(-2)),['01'],'none of these claims orchestration');
  pending.add('user',[{type:'tool_result',tool_use_id:'toolu_x',content:'owner',is_error:false}]);
  assert.deepEqual(capture(f.config,f.root).sources.map(s=>s.id.slice(-2)),['01','f7'],'its result arriving later completes the claim');
});

test('a prompt typed while the orchestrator is busy appears with its reply; queued notifications stay automatic',t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'history'}],'2026-12-14T00:00:00Z');
  const cur=f.claude('00000000-0000-4000-9000-0000000000c3');f.setOwner('00000000-0000-4000-9000-0000000000c3');
  cur.add('user','long task',{at:'2026-12-24T10:00:00Z',origin:{kind:'human'}});cur.add('assistant',[{type:'tool_use',name:'Bash',input:{command:'sleep 60'}}],{at:'2026-12-24T10:00:01Z'});
  const mid=cur.add('attachment',undefined,{at:'2026-12-24T10:00:30Z',attachment:{type:'queued_command',prompt:'also fix the footer',commandMode:'prompt',origin:{kind:'human'}}});
  cur.add('assistant',[{type:'text',text:'Footer fixed too.'}],{at:'2026-12-24T10:01:00Z'});
  cur.add('attachment',undefined,{at:'2026-12-24T10:02:00Z',attachment:{type:'queued_command',prompt:'<task-notification><task-id>b2</task-id><status>completed</status><summary>Build finished</summary></task-notification>',commandMode:'task-notification',origin:{kind:'task-notification'}}});
  cur.add('attachment',undefined,{at:'2026-12-24T10:03:00Z',attachment:{type:'queued_command',prompt:'[Subagent hand-back] report text',commandMode:'prompt',origin:{kind:'peer'}}});
  const d=capture(f.config,f.root);assert.deepEqual(users(d).map(u=>[u.kind,u.text]),[['owner','history'],['owner','long task'],['owner','also fix the footer'],['notification','Build finished'],['notification','[Subagent hand-back] report text']]);
  assert.deepEqual(repliesOf(d,users(d).find(u=>u.id===mid)),['Footer fixed too.']);
  const foreign=f.claude('00000000-0000-4000-9000-0000000000c4');start(foreign);foreign.raw({type:'attachment',uuid:crypto.randomUUID(),sessionId:'00000000-0000-4000-9000-0000000000ff',cwd:f.root,attachment:{type:'queued_command',prompt:'x',origin:{kind:'human'}}});
  assert.ok(capture(f.config,f.root).gaps.some(g=>g.includes('00000000-0000-4000-9000-0000000000c4')&&g.includes('identity mismatch')));
});

// FAC-102: a pull leaves a record made before 7.0.0 in .agent-brain/ until `orch migrate-db` moves it.
test('a record a pull left in the old folder is read there',t=>{
  const f=fixture(t);f.piAdd('user',[{type:'text',text:'from the old record'}],'2026-12-14T00:00:00Z');
  const legacy=path.join(f.root,'.agent-brain');fs.mkdirSync(legacy); // FAC-102: the layout a pull leaves, only the record here
  for(const n of fs.readdirSync(path.join(f.root,'.brainfab')).filter(n=>n.startsWith('orchestrator.db')))fs.renameSync(path.join(f.root,'.brainfab',n),path.join(legacy,n));
  fs.writeFileSync(path.join(f.root,'.brainfab','install-state.json'),'{}');
  assert.deepEqual(users(capture(f.config,f.root)).map(u=>u.text),['from the old record']);
});
