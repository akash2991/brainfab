'use strict';
// Owner-local overlay. Never open the routing DB or transcript for writing.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const empty=()=>({resolution:'open',actor:null,archived:false,revision:0});
const fault=(status,message)=>Object.assign(new Error(message),{status});
function privatePath(p,dir){const s=fs.lstatSync(p);if(s.uid!==process.getuid()||(s.mode&0o077)||(dir?!s.isDirectory():!s.isFile())||fs.realpathSync(p)!==p)throw Error('Owner-only storage required');}
function withStore(config,write,fn){const c=path.resolve(config);privatePath(c,false);privatePath(path.dirname(c),true);const folder=c+'.state',file=path.join(folder,'state.sqlite');
 if(!fs.existsSync(folder)){if(!write)return fn(null);fs.mkdirSync(folder,{mode:0o700,recursive:true});}privatePath(folder,true);
 if(!fs.existsSync(file)){if(!write)return fn(null);try{fs.closeSync(fs.openSync(file,'wx',0o600));}catch(e){if(e.code!=='EEXIST')throw e;}}privatePath(file,false);
 const db=new DatabaseSync(file,{readOnly:!write});try{db.exec('PRAGMA busy_timeout=3000');if(write)db.exec(`CREATE TABLE IF NOT EXISTS states(id TEXT PRIMARY KEY,resolution TEXT NOT NULL,actor TEXT,archived INTEGER NOT NULL,revision INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS events(id TEXT,revision INTEGER,action TEXT,actor TEXT,at TEXT,PRIMARY KEY(id,revision));CREATE TABLE IF NOT EXISTS grants(hash TEXT PRIMARY KEY,kind TEXT,expires INTEGER);`);return fn(db);}finally{db.close();}}
function assessment(s){if(s.resolution==='resolved'&&['human','agent'].includes(s.actor))return 'resolved-by-'+s.actor;return s.resolution==='open'&&s.actor==='human'?'not-resolved':'unassessed';}
function shape(r){return r?{resolution:r.resolution,actor:r.actor,archived:!!r.archived,revision:r.revision}:empty();}
function overlay(d,db){const saved=new Map((db?.prepare('SELECT * FROM states').all()||[]).map(r=>[r.id,r]));const decisions=new Map((db?.prepare("SELECT id,max(at) AS at FROM events WHERE action IN ('resolve','reopen') GROUP BY id").all()||[]).map(r=>[r.id,r.at]));for(const t of d.turns)if(t.role==='user'){t.state=shape(saved.get(t.promptId));t.state.assessment=assessment(t.state);if(decisions.has(t.promptId))t.state.decisionAt=decisions.get(t.promptId);t.tracking=require('./prompt-lookup').tracking(d,t);}return d;}
function lookup(d,id){if(typeof id!=='string'||id.length>128)throw fault(404,'Unknown prompt ID');const t=d.turns.find(t=>t.role==='user'&&t.promptId===id);if(!t)throw fault(404,'Unknown prompt ID');return {prompt:t,replies:d.turns.filter(r=>r.role==='assistant'&&r.replyTo===t.id),workers:t.sessions.map(id=>({id,name:d.sessions[id]?.name||null}))};}
function mutate(db,d,id,action,actor,expected){const {prompt}=lookup(d,id);if(!prompt.text)throw fault(403,'Prompt is not reviewed');const human=actor==='human';if(!(human?['resolve','reopen','archive','restore']:actor==='agent'?['resolve']:[]).includes(action))throw fault(403,'Action not permitted');
 db.exec('BEGIN IMMEDIATE');try{const s=shape(db.prepare('SELECT * FROM states WHERE id=?').get(id));if(s.revision!==expected)throw fault(409,'Prompt changed; refresh and try again');
 if(!human&&s.actor==='human')throw fault(409,'A human decision takes precedence');
 if(action==='resolve'||action==='reopen'){s.resolution=action==='resolve'?'resolved':'open';s.actor=actor;}else s.archived=action==='archive';
 s.revision++;db.prepare('INSERT OR REPLACE INTO states VALUES(?,?,?,?,?)').run(id,s.resolution,s.actor,Number(s.archived),s.revision);db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(id,s.revision,action,actor,new Date().toISOString());db.exec('COMMIT');return {...s,assessment:assessment(s)};}catch(e){db.exec('ROLLBACK');throw e;}}
const hash=s=>crypto.createHash('sha256').update(s).digest('hex');
function grant(db,kind,parent){const token=crypto.randomBytes(32).toString('base64url');db.prepare('DELETE FROM grants WHERE expires<=? OR (kind=? AND ?=\'pair\')').run(Date.now(),'pair',kind);db.prepare('INSERT INTO grants VALUES(?,?,?)').run(hash(parent+':'+token),kind,Date.now()+(kind==='pair'?120000:3600000*8));return token;}
function valid(db,token,kind,parent){return db&&typeof token==='string'&&/^[\w-]{43}$/.test(token)&&!!db.prepare('SELECT 1 FROM grants WHERE hash=? AND kind=? AND expires>?').get(hash(parent+':'+token),kind,Date.now());}
function exchange(db,token,parent){if(!valid(db,token,'pair',parent))throw fault(403,'Invalid or expired pairing code');if(!db.prepare('DELETE FROM grants WHERE hash=? AND kind=? AND expires>?').run(hash(parent+':'+token),'pair',Date.now()).changes)throw fault(403,'Code already used');return grant(db,'human',parent);}
module.exports={withStore,overlay,lookup,mutate,grant,valid,exchange,fault,assessment};
