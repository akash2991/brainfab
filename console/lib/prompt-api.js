'use strict';
const store=require('./prompt-state'),{capture}=require('./orchestrator');
async function body(req){let chunks=[],n=0;for await(const c of req){n+=c.length;if(n>4096)throw store.fault(413,'Request too large');chunks.push(c);}try{const v=JSON.parse(Buffer.concat(chunks));if(v&&typeof v==='object'&&!Array.isArray(v))return v;}catch{}throw store.fault(400,'Invalid JSON');}
async function promptApi(req,res,url,read=capture){const base='/api/orchestrator',route=url.pathname.slice(base.length),config=process.env.FACTORY_PRIVATE_PARENT;
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Content-Type','application/json');const send=(status,v)=>res.writeHead(status).end(JSON.stringify(v));
 try{if(!config)throw Error();const scope=url.searchParams.get('scope')||'all',root=scope==='all'?undefined:require('./registry').load().find(f=>f.id===scope)?.root;if(scope!=='all'&&!root)throw Error();
 if(req.method==='GET'&&route==='/changes'){require('./prompt-changes').subscribe(config,root,res,read);return;}
 if(req.method==='GET'&&['','/prompt','/lookup'].includes(route)){const d=read(config,root);store.withStore(config,false,db=>store.overlay(d,db));send(200,route==='/lookup'?require('./prompt-lookup').resolve(d,url.searchParams.get('ref')):route?store.lookup(d,url.searchParams.get('id')):d);return;}
 if(req.method!=='POST'||!['/pair','/state'].includes(route))throw store.fault(405,'Method not allowed');
 if(req.headers.origin!==`http://${req.headers.host}`||req.headers['content-type']!=='application/json'||!['127.0.0.1:'+req.socket.localPort,'localhost:'+req.socket.localPort].includes(req.headers.host))throw store.fault(403,'Local same-origin JSON required');
 const v=await body(req),d=read(config,root);if(route==='/pair'){if(!store.withStore(config,false,db=>store.valid(db,v.code,'pair',d.parent)))throw store.fault(403,'Invalid or expired pairing code');send(200,{token:store.withStore(config,true,db=>store.exchange(db,v.code,d.parent))});return;}
 const token=(req.headers.authorization||'').replace(/^Bearer /,'');if(!store.withStore(config,false,db=>store.valid(db,token,'human',d.parent)))throw store.fault(401,'Owner pairing required');send(200,store.withStore(config,true,db=>store.mutate(db,d,v.id,v.action,'human',v.revision)));
 }catch(e){if(req.method==='GET'&&!route&&!e.status)send(200,{gaps:['Private parent not configured, unavailable, or identity changed. No fallback source.']});else send(e.status||503,{error:e.status?e.message:'Private prompt data unavailable'});}}
module.exports={promptApi};
