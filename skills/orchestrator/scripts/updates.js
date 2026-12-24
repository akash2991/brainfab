'use strict';

// Separate companion: older live recorder processes can keep using the main DB.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const store = require('./store.js');
const MINUTE = 60_000;
const ENTRY = 'orchestrator-scheduled-update';
const signal = (file, token) => {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw new Error('invalid update receiver token');
  return `${file}.updates.${token}.signal`;
};

function withState(file, fn, { create = false } = {}) {
  const sidecar = `${file}.updates.db`;
  if (!create && !fs.existsSync(sidecar)) return null;
  if (create) fs.closeSync(fs.openSync(sidecar, 'a', 0o600));
  const { DatabaseSync } = store.loadSqlite();
  const db = new DatabaseSync(sidecar);
  try {
    db.exec('PRAGMA busy_timeout = 100');
    if (create) db.exec(`
      CREATE TABLE IF NOT EXISTS schedule (
        id INTEGER PRIMARY KEY CHECK (id = 1), minutes INTEGER NOT NULL DEFAULT 10,
        paused INTEGER NOT NULL DEFAULT 1, binding TEXT, owner_stamp TEXT,
        receiver_pid INTEGER, receiver_birth TEXT, signal_key TEXT,
        pulse INTEGER, last_tick INTEGER, delivered INTEGER, outcome TEXT
      );
      INSERT OR IGNORE INTO schedule(id) VALUES (1);
      CREATE TABLE IF NOT EXISTS requests (
        worker INTEGER PRIMARY KEY, generation TEXT NOT NULL, token TEXT NOT NULL,
        asked INTEGER, offered INTEGER, replied INTEGER, report TEXT
      );
    `);
    return fn(db);
  } finally { db.close(); }
}

const status = db => db.prepare('SELECT * FROM schedule WHERE id = 1').get();
const withRecord = (file, fn) => {
  const db = store.open(file, { create: false, busyTimeout: 100 });
  if (!db) return null;
  try { return fn(db); } finally { db.close(); }
};
const ownerStamp = owner => JSON.stringify([owner.at, owner.pane_id, owner.agent_session]);

function processBirth(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    // Start time also rejects a stale binding whose PID has been recycled.
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: 200, stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C' },
    }).trim() || null;
  } catch { return null; }
}
const hasReceiver = (file, s) => !!s.binding && !!s.receiver_birth &&
  processBirth(s.receiver_pid) === s.receiver_birth && hasSignal(file, s);

function hasSignal(file, s) {
  try { return withSignal(file, s.binding, false, (_fd, key) => key === s.signal_key); }
  catch { return false; }
}

function withSignal(file, token, create, fn) {
  const { O_WRONLY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL } = fs.constants;
  const fd = fs.openSync(signal(file, token), O_WRONLY | O_NOFOLLOW | O_NONBLOCK | (create ? O_CREAT | O_EXCL : 0), 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid()) throw new Error('unsafe orchestrator signal file');
    return fn(fd, `${stat.dev}:${stat.ino}`);
  } finally { fs.closeSync(fd); }
}

function bind(file, pane, sessionFile) {
  const owner = withRecord(file, store.getOwner);
  if (!owner?.agent_session || !pane || owner.pane_id !== pane || owner.agent_session !== sessionFile) {
    throw new Error('start the orchestrator in this exact Pi conversation before binding updates');
  }
  const birth = processBirth(process.pid);
  if (!birth) throw new Error('cannot verify the Pi receiver process');
  const binding = { token: randomUUID(), stamp: ownerStamp(owner) };
  const key = withSignal(file, binding.token, true, (_fd, identity) => identity);
  try {
    const previous = withState(file, db => store.transaction(db, () => {
      const old = status(db);
      if (old.owner_stamp !== binding.stamp) db.exec('DELETE FROM requests');
      db.prepare(`UPDATE schedule SET binding = ?, owner_stamp = ?, receiver_pid = ?, receiver_birth = ?, signal_key = ?,
        pulse = NULL, paused = 1, last_tick = NULL, outcome = 'bound' WHERE id = 1`)
        .run(binding.token, binding.stamp, process.pid, birth, key);
      return old.binding;
    }), { create: true });
    if (previous) removeSignal(file, previous);
    return binding;
  } catch (err) {
    removeSignal(file, binding.token);
    throw err;
  }
}

function removeSignal(file, token) {
  try { fs.unlinkSync(signal(file, token)); } catch { /* absent or invalidated; never write to a replacement */ }
}

function unbind(file, binding) {
  // Revoke liveness before touching SQLite: a reload keeps the same PID and
  // the database cleanup may time out behind another writer.
  removeSignal(file, binding.token);
  withState(file, db => db.prepare(`UPDATE schedule SET binding = NULL, paused = 1,
    pulse = NULL, outcome = 'receiver disconnected' WHERE binding = ?`).run(binding.token));
}

function configure(file, action, minutes, owner) {
  return withState(file, db => store.transaction(db, () => {
    if (action === 'interval') {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('interval must be 1–1440 whole minutes');
      db.prepare(`UPDATE schedule SET minutes = ?, pulse = NULL, outcome = 'interval changed' WHERE id = 1`).run(minutes);
    } else if (action === 'pause') {
      db.exec("UPDATE schedule SET paused = 1, pulse = NULL, outcome = 'paused' WHERE id = 1");
    } else if (action === 'resume') {
      const s = status(db);
      if (!hasReceiver(file, s) || (owner && ownerStamp(owner) !== s.owner_stamp)) throw new Error('bind an accepting Pi conversation first');
      db.exec("UPDATE schedule SET paused = 0, outcome = 'waiting for schedule' WHERE id = 1");
    }
    const s = status(db);
    const live = hasReceiver(file, s);
    return { interval_minutes: s.minutes, paused: !!s.paused || !live, receiver: live ? 'bound' : 'not bound',
      pending: live ? s.pulse : null, last_tick: s.last_tick, delivered: s.delivered,
      outcome: s.binding && !live ? 'receiver no longer available' : s.outcome,
      ...(live && !s.paused && s.last_tick && Date.now() - s.last_tick > 2 * s.minutes * MINUTE
        ? { warning: 'last tick is overdue; check sheprd-automate status and run logs' } : {}) };
  }), { create: action === 'interval' }) || { interval_minutes: 10, paused: true, receiver: 'not bound', outcome: 'run /orchestrator-updates-bind in the Pi owner' };
}

// The Sheprd step only posts a pulse. It cannot type in a pane, invoke a model,
// create a record, or request a worker update without an in-process owner.
function tick(file, now = Date.now()) {
  const result = withState(file, db => store.transaction(db, () => {
    const s = status(db);
    if (s.paused || !hasReceiver(file, s)) return { state: 'paused or unbound' };
    const target = { key: s.signal_key, token: s.binding };
    if (s.pulse && now - s.pulse < 2 * s.minutes * MINUTE) return { state: 'pending', ...target };
    if (s.last_tick && now - s.last_tick < s.minutes * MINUTE) return { state: 'not due' };
    db.prepare("UPDATE schedule SET pulse = ?, last_tick = ?, outcome = 'waiting for owner' WHERE id = 1").run(now, now);
    return { state: 'queued', ...target };
  }));
  if (result?.key) withSignal(file, result.token, false, (fd, key) => {
    if (key !== result.key) throw new Error('orchestrator signal file changed; bind again');
    fs.writeSync(fd, `${now}\n`, 0, 'utf8');
  });
  return result?.state || 'not configured';
}

const generation = row => JSON.stringify([row.launch_token, row.native_session_id, row.succession]);
const clean = (text, limit) => String(text ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, limit);

function digest(rows, decisions, now, interval) {
  const lines = ['Scheduled orchestrator update', 'Changes · Done · Remaining · Blockers · Decisions (worker-reported)'];
  let bytes = 0;
  for (const [i, { row, request }] of rows.entries()) {
    const fresh = request?.replied && now - request.replied <= 2 * interval * MINUTE;
    const age = row.summary_at ? Math.max(0, Math.floor((now - Date.parse(row.summary_at)) / MINUTE)) : null;
    const latestCheckIn = request?.report && (!row.summary_at || request.replied >= Date.parse(row.summary_at));
    const text = latestCheckIn ? request.report : row.summary;
    const evidence = latestCheckIn ? (fresh ? 'replied' : 'stale reply') : age === null ? 'missing reply'
      : `${request?.replied ? 'newer ordinary report' : 'no check-in reply; last summary'} ${age}m ago`;
    const ask = request?.asked ? (request.offered ? 'asked on a natural turn' : 'request queued for next natural turn')
      : !row.pane_id ? 'no active placement' : 'no supported worker hook identity';
    const line = `S${row.id}${row.parent_id ? ` (from S${row.parent_id})` : ''} ${clean(row.ticket, 24)} ${clean(row.title, 90)} — ${evidence}; ${ask}: ${clean(text, 720) || 'no summary'}`;
    bytes += Buffer.byteLength(line);
    if (bytes > 12_000) { lines.push(`${rows.length - i} more open workers; see their record with orch find.`); break; }
    lines.push(line);
  }
  if (!rows.length) lines.push('No open workers.');
  if (decisions.length) {
    lines.push('Recent routing decisions:');
    for (const d of decisions) lines.push(`• ${d.action}${d.session_id ? ` S${d.session_id}` : ''}: ${clean(d.reason, 100)} — ${clean(d.outcome, 100) || 'outcome not recorded'}`);
  }
  return lines.join('\n');
}

// Called only in the bound Pi session, while idle. Claim before rendering:
// a crash here can lose one digest, but must never replay it or reroute it.
function consume(file, binding, pane, sessionFile, now = Date.now(), publish) {
  const pending = withState(file, status);
  if (!pending?.pulse || pending.paused || pending.binding !== binding.token) return null;
  // The ownership writer cannot release, replace or take over this record
  // between verification and the synchronous Pi append. Claim the pulse in
  // the sidecar before publishing, so neither a crash nor a competing wake can replay it.
  return withRecord(file, record => store.transaction(record, () => {
    const pulse = claimPulse(file, binding, pane, sessionFile, now, record);
    if (!pulse) return null;
    return withState(file, db => store.transaction(db, () => {
      const s = status(db);
      if (s.paused || s.binding !== binding.token || s.last_tick !== pulse || s.outcome !== 'claimed for chat' || !hasSignal(file, s)) return null;
      const entry = { pulse, text: stageDigest(db, s, record, now) };
      // The requests become visible only on successful append. A failed
      // append rolls them back; the pulse itself was already claimed.
      publish(entry);
      db.prepare("UPDATE schedule SET delivered = ?, outcome = 'delivered to Pi chat' WHERE id = 1").run(pulse);
      return entry;
    }));
  }, 'updates-publish'));
}

function claimPulse(file, binding, pane, sessionFile, now, record) {
  return withState(file, db => store.transaction(db, () => {
    const s = status(db);
    if (s.paused || !s.pulse || s.binding !== binding.token) return null;
    const owner = store.getOwner(record);
    if (!owner || owner.pane_id !== pane || owner.agent_session !== sessionFile || ownerStamp(owner) !== binding.stamp) {
      db.exec("UPDATE schedule SET paused = 1, pulse = NULL, binding = NULL, outcome = 'owner identity changed' WHERE id = 1");
      return null;
    }
    if (now - s.pulse >= 2 * s.minutes * MINUTE) {
      db.exec("UPDATE schedule SET pulse = NULL, outcome = 'expired while waiting for owner' WHERE id = 1");
      return null;
    }
    db.exec("UPDATE schedule SET pulse = NULL, outcome = 'claimed for chat' WHERE id = 1");
    return s.pulse;
  }));
}

function stageDigest(db, s, record, now) {
  const open = record.prepare("SELECT * FROM sessions WHERE status = 'open' ORDER BY id").all();
  const decisions = record.prepare('SELECT action, session_id, reason, outcome FROM decisions WHERE at > ? ORDER BY id DESC LIMIT 5')
    .all(new Date(s.delivered || now - s.minutes * MINUTE).toISOString());
  const previous = new Map(db.prepare('SELECT * FROM requests').all().map(r => [r.worker, r]));
  const rows = open.map(row => {
    const current = previous.get(row.id);
    previous.delete(row.id);
    const g = generation(row);
    let request = current?.generation === g ? current : null;
    if (row.pane_id && row.launch_token && row.native_session_id && ['pi', 'claude'].includes(row.harness)) {
      if (!request || request.replied >= request.asked || now - request.asked >= 24 * 60 * MINUTE) {
        // Keep the previous reply for display while the next request waits.
        request = { ...request, worker: row.id, generation: g, token: randomUUID(), asked: now, offered: null };
        db.prepare('INSERT OR REPLACE INTO requests VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(row.id, g, request.token, now, null, request.replied ?? null, request.report ?? null);
      }
    } else {
      db.prepare('DELETE FROM requests WHERE worker = ?').run(row.id);
      request = null;
    }
    return { row, request };
  });
  for (const id of previous.keys()) db.prepare('DELETE FROM requests WHERE worker = ?').run(id);
  return digest(rows, decisions, now, s.minutes);
}

function worker(file, identity, reply, now = Date.now()) {
  if (!file || !identity.id || !identity.launch || !identity.native) return null;
  const schedule = withState(file, status);
  if (!schedule?.binding || schedule.paused || !hasReceiver(file, schedule)) return null;
  return withRecord(file, record => store.transaction(record, () => withState(file, db => store.transaction(db, () => {
    const s = status(db);
    const owner = store.getOwner(record);
    if (s.paused || s.binding !== schedule.binding || !owner || ownerStamp(owner) !== s.owner_stamp || !hasSignal(file, s)) return null;
    const row = store.getSession(record, identity.id);
    if (!row?.pane_id || row.status !== 'open' || row.launch_token !== identity.launch || row.native_session_id !== identity.native) return null;
    const r = db.prepare('SELECT * FROM requests WHERE worker = ?').get(row.id);
    if (!r || r.generation !== generation(row) || now - r.asked >= 24 * 60 * MINUTE) return null;
    if (reply) {
      if (r.token !== reply.token || !r.offered || r.replied >= r.asked) return null;
      db.prepare('UPDATE requests SET replied = ?, report = ? WHERE worker = ?').run(now, clean(reply.summary, 720), row.id);
      return true;
    }
    if (r.offered || r.replied >= r.asked) return null;
    db.prepare('UPDATE requests SET offered = ? WHERE worker = ?').run(now, row.id);
    return `Passive orchestrator check-in (not a new task). When safe in this turn, use ` +
      `"$ORCHESTRATOR_NODE" "$ORCHESTRATOR_CLI" report --check-in ${r.token} --summary '<Changes; Done; Remaining; Blockers; Decisions>'. ` +
      `Include delegated children recursively from their already received caller reports/results (name, what changed, done/remaining/blockers/decisions); ` +
      `label outstanding or missing child reports. Do not send/poll child tools, start work, or interrupt the current task for this check-in.`;
  })), 'updates-worker'));
}

// Persist the generated plan in this checkout, not in the installed skill.
function plan(root, file, cli) {
  const out = path.join(root, '.herdr', 'automations', 'orchestrator-updates.luau');
  const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
  const guards = [cli, __filename, require.resolve('./store.js')].map(source => {
    const expected = createHash('sha256').update(fs.readFileSync(source)).digest('hex');
    return `test "$(/usr/bin/shasum -a 256 < ${quote(source)})" = '${expected}  -'`;
  });
  const run = [process.execPath, cli, 'updates', 'tick', '--db', file].map(quote).join(' ');
  const command = [...guards, run].join(' && ');
  if (/[\u0000-\u001f]/.test(command)) throw new Error('automation paths cannot contain control characters');
  const text = `-- A 1m heartbeat; the project record gates delivery (default 10m).\n` +
    `herdr.caps { agents_per_run = 0, tokens_per_day = 0, wall_time = "1m" }\n` +
    `herdr.every("1m", { name = "orchestrator-updates" }, function()\n  sh(${JSON.stringify(command)}, { timeout = "5s" })\nend)\n`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  try { fs.writeFileSync(out, text, { flag: 'wx', mode: 0o600 }); }
  catch (err) { if (err.code !== 'EEXIST' || fs.readFileSync(out, 'utf8') !== text) throw err; }
  return out;
}

module.exports = { ENTRY, signal, bind, unbind, configure, tick, consume, worker, plan };
