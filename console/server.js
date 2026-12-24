'use strict';
// The console's server: the snapshot, the orchestrator and artifact routes, and
// the static page. It binds to localhost only and changes nothing it reads; the
// only write is the owner's prompt decisions beside the private manifest.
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
  for (const file of ['index.html','app.js','worker.js','delivery.js','skills.js','style.css','orchestrator.js','prompt-actions.js','outcome-brief.js','orchestrator.css']) hash.update(fs.readFileSync(path.join(PUBLIC, file)));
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
    const promptApi=url.pathname==='/api/orchestrator'||url.pathname.startsWith('/api/orchestrator/');
    // Every request: a loopback peer, a loopback Host (no DNS rebinding) and no
    // forwarding. The artifact viewer checks its own fetch metadata; everything
    // else also refuses foreign origins and cross-site fetches.
    const host = req.headers.host, artifacts = /^\/artifacts(?:\/|$)/.test(url.pathname); // parsed path: dot segments already resolved
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host || '') ||
        !['127.0.0.1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        Object.keys(req.headers).some(k => k === 'forwarded' || k.startsWith('x-forwarded-')) ||
        (!artifacts && ((req.headers.origin && req.headers.origin !== `http://${host}`) ||
          req.headers['sec-fetch-site'] === 'cross-site'))) { res.writeHead(403).end(); return; }
    if (promptApi) return require('./lib/prompt-api').promptApi(req,res,url);
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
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
