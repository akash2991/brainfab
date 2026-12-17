'use strict';
// The console's server: one JSON endpoint and the static page. It binds to
// localhost only, holds no state of its own, and changes nothing it reads.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require('./lib/snapshot');

const { artifactRoutes } = require('./lib/artifact-routes');
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const TTL_MS = 30000;
const { createHash } = require('node:crypto');
function uiVersion() {
  const hash = createHash('sha256');
  for (const file of ['index.html','app.js','worker.js','delivery.js','skills.js','style.css','orchestrator.js','outcome-brief.js','orchestrator.css']) hash.update(fs.readFileSync(path.join(PUBLIC, file)));
  return hash.digest('hex').slice(0, 20);
}

function serve({ port = 4517 } = {}) {
  let cache = null, inflight = null;
  const snapshot = fresh => {
    if (!fresh && cache && Date.now() - cache.at < TTL_MS) return Promise.resolve(cache.body);
    if (!inflight) inflight = build().then(s => { cache = { at: Date.now(), body: JSON.stringify(s) }; return cache.body; }).finally(() => { inflight = null; });
    return inflight;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (['/api/orchestrator', '/orchestrator.html', '/orchestrator.js'].includes(url.pathname)) {
      const host = req.headers.host;
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host || '') ||
          req.socket.remoteAddress !== '127.0.0.1' ||
          Object.keys(req.headers).some(k => k === 'forwarded' || k.startsWith('x-forwarded-')) ||
          (req.headers.origin && req.headers.origin !== `http://${host}`) ||
          req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403).end(); return; }
    }
    if (url.pathname === '/api/orchestrator') {
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Type','application/json');
      try {
        const config = process.env.FACTORY_PRIVATE_PARENT;
        if (!config) throw Error();
        const scope=url.searchParams.get('scope') || 'all';
        const root=scope==='all'?undefined:require('./lib/registry').load().find(f=>f.id===scope)?.root;
        if(scope!=='all' && !root) throw Error('Unconfigured scope');
        res.end(JSON.stringify(require('./lib/orchestrator').capture(config,root)));
      } catch { res.end(JSON.stringify({gaps:['Private parent not configured, unavailable, or identity changed. No fallback source.']})); }
      return;
    }
    if (url.pathname === '/api/ui-version') {
      try { res.writeHead(200, {'Cache-Control':'no-store','Content-Type':'text/plain'}).end(uiVersion()); }
      catch { res.end(); }
      return;
    }
    if (url.pathname === '/api/snapshot') {
      try {
        const body = await snapshot(url.searchParams.has('fresh'));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
      } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message })); }
      return;
    }
    if (await artifactRoutes(req, res)) return;
    const file = path.join(PUBLIC, path.normalize(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404).end('not found'); return; }
      if (file === path.join(PUBLIC, 'index.html')) {
        try { data = data.toString().replace('<head>', `<head><meta name="ui-version" content="${uiVersion()}">`); }
        catch { res.writeHead(503).end(); return; }
      }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(data);
    });
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}

module.exports = { serve };
