'use strict';
const store=require('./prompt-state'),{capture}=require('./orchestrator');
async function body(req){let chunks=[],n=0;for await(const c of req){n+=c.length;if(n>4096)throw store.fault(413,'Request too large');chunks.push(c);}try{const v=JSON.parse(Buffer.concat(chunks));if(v&&typeof v==='object'&&!Array.isArray(v))return v;}catch{}throw store.fault(400,'Invalid JSON');}
// server.js already refuses non-loopback peers, foreign Host values, forwarding
// headers and foreign origins. A write also needs same-origin JSON on this port.
async function promptApi(req,res,url,read=capture){const base='/api/orchestrator',route=url.pathname.slice(base.length),config=process.env.FACTORY_PRIVATE_PARENT;
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Type','application/json');const send=(status,v)=>res.writeHead(status).end(JSON.stringify(v));
 try{if(!config)throw Error();const scope=url.searchParams.get('scope')||'all',root=scope==='all'?undefined:require('./registry').load().find(f=>f.id===scope)?.root;if(scope!=='all'&&!root)throw Error();
 if(req.method==='GET'&&route==='/changes'){require('./prompt-changes').subscribe(config,root,res,read);return;}
 if(req.method==='GET'&&['','/prompt','/lookup'].includes(route)){const d=read(config,root);try{store.withStore(config,false,db=>store.overlay(d,db));}catch(e){store.overlay(d,null);d.gaps=[...(d.gaps||[]),`Prompt decisions unavailable (${e.message}): the manifest's folder must be owner-only (0700) and not reached through a symlink.`];}send(200,route==='/lookup'?require('./prompt-lookup').resolve(d,url.searchParams.get('ref')):route?store.lookup(d,url.searchParams.get('id')):d);return;}
 if(req.method!=='POST'||route!=='/state')throw store.fault(405,'Method not allowed');
 if(req.headers.origin!==`http://${req.headers.host}`||req.headers['content-type']!=='application/json'||!['127.0.0.1:'+req.socket.localPort,'localhost:'+req.socket.localPort].includes(req.headers.host))throw store.fault(403,'Local same-origin JSON required');
 const v=await body(req),d=read(config,root);send(200,store.withStore(config,true,db=>store.mutate(db,d,v.id,v.action,'human',v.revision)));
 }catch(e){if(req.method==='GET'&&!route&&!e.status)send(200,{gaps:['Orchestrator conversation not configured or unavailable: set FACTORY_PRIVATE_PARENT to the local manifest.']});else send(e.status||503,{error:e.status?e.message:'Orchestrator conversation unavailable'});}}
module.exports={promptApi};
