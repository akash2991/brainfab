'use strict';
// A factory's orchestrator record (.agent-brain/orchestrator.db), read-only:
// its sessions and the routing decisions behind them.
const fs = require('node:fs');
const path = require('node:path');

function collect(factory) {
  const file = path.join(factory.root, '.agent-brain', 'orchestrator.db');
  if (!fs.existsSync(file)) return { present: false, sessions: [], decisions: [] };
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const sessions = db.prepare(`SELECT id, title, intent, summary, status, harness, model, effort, persona, ticket,
      started_at, last_active_at, resolved_at, compactions, launches, tab_id, pending IS NOT NULL AND pending != '[]' AS held
      FROM sessions ORDER BY last_active_at DESC LIMIT 100`).all();
    const cols = db.prepare(`PRAGMA table_info(decisions)`).all().map(c => c.name);
    const decisions = db.prepare(`SELECT id, at, request, action, session_id, reason${cols.includes('outcome') ? ', outcome' : ''}
      FROM decisions ORDER BY id DESC LIMIT 50`).all();
    return { present: true, sessions, decisions };
  } finally { db.close(); }
}

module.exports = { collect };
