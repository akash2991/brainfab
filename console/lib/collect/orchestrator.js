'use strict';
// A factory's orchestrator record (.brainfab/orchestrator.db), read-only:
// its sessions and the routing decisions behind them.
const fs = require('node:fs');
const path = require('node:path');
const { userPath } = require('../../../scripts/lib/legacy-names');

function lifecycle(s, live) {
  const agent = live?.agents?.find(a => a.tab === s.tab_id && a.pane === s.pane_id);
  const tabState = !s.tab_id ? 'closed' : agent || live?.tabIds?.has(s.tab_id) ? 'live' : live?.inventoryComplete ? 'closed' : 'unknown';
  const { pane_id, tab_id, ...metadata } = s;
  return { ...metadata, ...(agent ? { workerPane: agent.pane } : {}), tabState, runtime: agent?.status || (tabState === 'closed' ? 'not attached' : 'not observed') };
}
// All joins are local to one factory DB. A pane is not a durable identity.
function history(db, sessions) {
  const available = (view, fields) => {
    const cols = new Set(db.prepare(`PRAGMA table_info(${view})`).all().map(c => c.name));
    return fields.every(field => cols.has(field));
  };
  const workers = available('worker_history',['session_id','worker_id','fixed_name','current_name','predecessor_id','delegated_by']);
  const handoffs = available('handoff_history',['id','action','state','delegated_by','session_id','decision_id','created_at','updated_at']);
  const lookup = new Map(sessions.map(s => [s.id,s]));
  if (workers) for (const w of db.prepare('SELECT session_id,worker_id,fixed_name,current_name,predecessor_id,delegated_by FROM worker_history').iterate()) {
    const s = lookup.get(w.session_id);
    if (s) s.identity = w;
    for (const [id,key] of [[w.predecessor_id,'successors'],[w.delegated_by,'children']]) {
      const from = lookup.get(id);
      if (from) (from[key] ||= []).push(w.session_id);
    }
  }
  if (handoffs) for (const h of db.prepare('SELECT id,action,state,delegated_by,session_id,decision_id,created_at,updated_at FROM handoff_history ORDER BY updated_at DESC LIMIT 100').all()) {
    const s = lookup.get(h.session_id);
    if (s) (s.handoffs ||= []).push(h);
  }
  return { workers, handoffs };
}
function collect(factory, live) {
  // A factory on an earlier version, or one whose record waits for `migrate-db`, keeps it in .agent-brain/ (migration, FAC-102).
  const file = userPath(path.join(factory.root, '.brainfab', 'orchestrator.db'), path.join(factory.root, '.agent-brain', 'orchestrator.db'));
  if (!fs.existsSync(file)) return { present: false, sessions: [], decisions: [] };
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // A record from before the native session id was kept still opens.
    const native = db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'native_session_id') ? ' native_session_id,' : '';
    const sessions = db.prepare(`SELECT id, title, status, harness, model, effort, persona, ticket,${native}
      started_at, last_active_at, resolved_at, compactions, launches, tab_id, pane_id, pending IS NOT NULL AND pending != '[]' AS held
      FROM sessions ORDER BY last_active_at DESC LIMIT 100`).all();
    const projections = history(db, sessions);
    return { present: true, projections, sessions: sessions.map(s => lifecycle(s, live)) };
  } finally { db.close(); }
}

module.exports = { collect, lifecycle, history };
