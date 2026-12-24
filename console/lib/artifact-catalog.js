'use strict';
// Only regular blobs in the registered project's committed tree. Never resolve an HTTP path on disk.
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const path = require('node:path').posix;
const {realpath} = require('node:fs/promises');
const exec = promisify(execFile);
const MAX = 8 * 1024 * 1024;
const types = { '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.png':'image/png', '.webp':'image/webp', '.gif':'image/gif', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.svg':'image/svg+xml', '.woff2':'font/woff2', '.woff':'font/woff', '.ico':'image/x-icon' };
const mime = p => types[path.extname(p).toLowerCase()];
const ordinary = p => p.length <= 512 && p.split('/').every(s => /^[a-zA-Z0-9_ -][a-zA-Z0-9._ -]*$/.test(s) || s === '.lavish') && !p.split('/').some(s => ['node_modules','vendor'].includes(s));
async function git(root, args) {
  return (await exec('git', ['--no-replace-objects', '-C', root, ...args], {encoding:'buffer', maxBuffer:16*1024*1024, timeout:10000, env:{PATH:process.env.PATH,HOME:process.env.HOME,GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}})).stdout;
}
const cache = new Map();
async function catalog(factory) {
  const {root,id} = factory;
  // If a checkout disappeared, Git must not silently fall back to an enclosing project.
  const top = (await git(root,['rev-parse','--show-toplevel'])).toString().trimEnd();
  if (await realpath(root) !== await realpath(top)) throw Error('Invalid project root');
  const rev = (await git(root,['rev-parse','--verify','HEAD^{commit}'])).toString().trim();
  if (cache.get(id)?.root === root && cache.get(id).rev === rev) return cache.get(id);
  const tree = (await git(root,['ls-tree','-rlz','--full-tree',rev])).toString().split('\0');
  const files = new Map(), artifacts = new Map();
  for (const row of tree) {
    const m = /^100(?:644|755) blob ([0-9a-f]{40,64}) +([0-9]+)\t([^\n\r]+)$/.exec(row);
    if (m && +m[2] <= MAX && ordinary(m[3])) files.set(m[3],m[1]);
  }
  // Explicit registrations are project-owned data, not paths supplied by the HTTP client.
  const manifest = 'factory-artifacts.json';
  const registrations = files.has(manifest) ? JSON.parse(await git(root,['cat-file','blob',files.get(manifest)])) : {};
  if (!registrations || typeof registrations !== 'object' || Array.isArray(registrations)) throw Error('Invalid artifact manifest');
  for (const spec of Object.values(registrations)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || (spec.assets !== undefined && !Array.isArray(spec.assets))) throw Error('Invalid artifact registration');
  }
  const packages = new Map();
  for (const p of files.keys()) {
    if (!mime(p)) continue;
    let dir = path.dirname(p);
    while (dir !== '.') {
      if (dir.endsWith('.assets') || (dir === '.lavish' && path.dirname(p) === dir)) {
        if (!packages.has(dir)) packages.set(dir,[]);
        packages.get(dir).push(p);
      }
      dir = path.dirname(dir);
    }
  }
  for (const [entry,oid] of files) {
    if (!/\.html?$/i.test(entry)) continue;
    const spec = Object.hasOwn(registrations,entry) ? registrations[entry] : null;
    const dir = path.dirname(entry), parts = entry.split('/');
    if (!spec && !parts.slice(0,-1).some(s=>['docs','artifacts','.lavish','tasks'].includes(s))) continue;
    const key = createHash('sha256').update(entry).digest('hex').slice(0,32);
    const assets = new Map();
    const add = p => { if (typeof p !== 'string' || !files.has(p) || !mime(p)) throw Error('Invalid registered asset'); assets.set(p,files.get(p)); };
    for (const p of spec?.assets || []) add(p);
    // Dedicated package directories only; no wildcard access to neighboring repository files.
    const pkg = path.join(dir,path.basename(entry,path.extname(entry))+'.assets');
    for (const p of packages.get(pkg) || []) add(p);
    if (dir === '.lavish') for (const p of packages.get(dir) || []) add(p);
    artifacts.set(key,{key,entry,oid,assets});
  }
  for (const p of Object.keys(registrations)) if (!files.has(p) || !/\.html?$/i.test(p)) throw Error('Invalid registered entry');
  const result = {root,rev,artifacts}; cache.set(id,result); return result;
}
module.exports = {catalog, mime, blob:(root,oid)=>git(root,['cat-file','blob',oid])};
