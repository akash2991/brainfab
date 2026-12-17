'use strict';
const {createHmac,randomBytes} = require('node:crypto');
const {load} = require('./registry');
const {catalog,blob,mime} = require('./artifact-catalog');
const secret = randomBytes(32);
const esc = s => String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const page = (title,body) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>body{font:16px system-ui;margin:1.5rem;color:#192139}li{margin:.6rem 0}iframe{width:100%;height:80vh;border:1px solid #bbb}a{overflow-wrap:anywhere}</style><main>${body}</main>`;
const wrapperPolicy = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// Mount BEFORE generic static handling, after any outer console authorization. Returns true when handled.
async function artifactRoutes(req,res) {
  if (!/^\/artifacts(?:[/?]|$)/.test(req.url)) return false;
  const send = (status,data='',type='text/plain',policy="default-src 'none'; sandbox; frame-ancestors 'none'") => {
    res.writeHead(status,{'Content-Type':type,'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':policy,'X-Robots-Tag':'noindex, nofollow'}).end(data); return true;
  };
  const h=req.headers, host=h.host, addr=req.socket.remoteAddress;
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(addr) || !/^(localhost|127\.0\.0\.1)(:[0-9]{1,5})?$/.test(host) || Object.keys(h).some(k=>k==='forwarded'||k.startsWith('x-forwarded-'))) return send(403);
  if (req.method !== 'GET') return send(405);
  try {
    const parts=req.url.split('?')[0].split('/').slice(2), [project,key,kind,token,...tail]=parts;
    if (!/^[a-z0-9-]+$/.test(project) || (key && !/^[a-f0-9]{32}$/.test(key))) return send(404);
    const wrapper = !kind;
    if (wrapper && ((h['sec-fetch-site'] && !['same-origin','none'].includes(h['sec-fetch-site'])) || (h['sec-fetch-dest'] && h['sec-fetch-dest']!=='document'))) return send(403);
    const f=load().find(f=>f.id===project); if (!f) return send(404);
    const cat=await catalog(f), base=`/artifacts/${project}/`, title=`${require('./collect/maintenance').displayName(f)} artifacts`;
    if (!key && parts.length<=2) {
      const list=[...cat.artifacts.values()].sort((a,b)=>a.entry.localeCompare(b.entry)).map(a=>`<li><a href="${base}${a.key}">${esc(a.entry)}</a></li>`).join('');
      return send(200,page(title,`<h1>${esc(title)}</h1>${list?`<ul>${list}</ul>`:'<p>No registered HTML artifacts at this revision.</p>'}`),'text/html; charset=utf-8',wrapperPolicy);
    }
    const a=cat.artifacts.get(key); if (!a) return send(404);
    const cap=createHmac('sha256',secret).update(JSON.stringify([f.root,project,cat.rev,key])).digest('hex');
    const prefix=`${base}${key}/r/${cap}/`;
    if (parts.length===2) {
      const src=prefix+a.entry.split('/').map(encodeURIComponent).join('/');
      return send(200,page(a.entry,`<a href="${base}">← ${esc(title)}</a><h1>${esc(a.entry)}</h1><iframe title="${esc(a.entry)}" sandbox="allow-scripts" credentialless referrerpolicy="no-referrer" src="${esc(src)}"></iframe>`),'text/html; charset=utf-8',wrapperPolicy);
    }
    if (kind!=='r'||token!==cap) return send(404);
    const file=tail.map(decodeURIComponent).join('/');
    if (file===a.entry) {
      if (h['sec-fetch-dest']!=='iframe' || h['sec-fetch-site']!=='same-origin') return send(403);
      const src=`http://${host}${prefix}`;
      const policy=`sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' ${src}; style-src 'unsafe-inline' ${src}; img-src data: ${src}; font-src data: ${src}; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors http://${host}`;
      return send(200,await blob(f.root,a.oid),'text/html; charset=utf-8',policy);
    }
    const oid=a.assets.get(file); if (!oid) return send(404);
    if (!['script','style','font','image'].includes(h['sec-fetch-dest'])) return send(403);
    if (h.origin==='null') res.setHeader('Access-Control-Allow-Origin','null'); // opaque iframe's module scripts and fonts; no credentials
    return send(200,await blob(f.root,oid),mime(file));
  } catch { return send(503,'Artifact catalog unavailable'); }
}
module.exports={artifactRoutes};
