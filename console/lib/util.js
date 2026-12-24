'use strict';
// Small shared helpers: run a command with a timeout, parse a .env value, date maths.
const { execFile } = require('node:child_process');
const fs = require('node:fs');

function run(cmd, args, { timeout = 15000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, cwd, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')}: ${(stderr || err.message).trim().split('\n')[0]}`));
      resolve(stdout);
    });
  });
}

// Reads one variable from a .env file without loading the rest into the process.
function envValue(file, name) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const m = text.match(new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`, 'm'));
  if (!m) return null;
  const v = m[1].trim().replace(/^(['"])(.*)\1$/, '$2');
  return v || null;
}

const DAY = 864e5;
const startOfToday = (now = Date.now()) => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); };
const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const ticketOf = text => { const m = /\b([A-Z]{2,6}-\d+)\b/.exec(text || ''); return m ? m[1] : null; };

// Wraps a collector so one failing source never fails the snapshot: it reports why instead.
async function source(fn) {
  try { return { ok: true, ...(await fn()), checked: new Date().toISOString() }; }
  catch (e) { return { ok: false, error: e.message, checked: new Date().toISOString() }; }
}

module.exports = { run, envValue, DAY, startOfToday, median, ticketOf, source };
