'use strict';
// A factory's orchestrator record (.agent-brain/orchestrator.db), read-only:
// its sessions and the routing decisions behind them.
const fs = require('node:fs');
const path = require('node:path');

function lifecycle(s, live) {
  const agent = live?.agents?.find(a => a.tab === s.tab_id && a.pane === s.pane_id);
  const tabState = !s.tab_id ? 'closed' : agent || live?.tabIds?.has(s.tab_id) ? 'live' : live?.inventoryComplete ? 'closed' : 'unknown';
  const { pane_id, tab_id, ...metadata } = s;
  return { ...metadata, ...(agent ? { workerPane: agent.pane } : {}), tabState, runtime: agent?.status || (tabState === 'closed' ? 'not attached' : 'not observed') };
}
function collect(factory, live) {
  const file = path.join(factory.root, '.agent-brain', 'orchestrator.db');
  if (!fs.existsSync(file)) return { present: false, sessions: [], decisions: [] };
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const sessions = db.prepare(`SELECT id, title, status, harness, model, effort, persona, ticket,
      started_at, last_active_at, resolved_at, compactions, launches, tab_id, pane_id, pending IS NOT NULL AND pending != '[]' AS held
      FROM sessions ORDER BY last_active_at DESC LIMIT 100`).all();
    return { present: true, sessions: sessions.map(s => lifecycle(s, live)) };
  } finally { db.close(); }
}

module.exports = { collect, lifecycle };
