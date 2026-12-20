'use strict';
// Live agents from the Herdr daemon: who is running, in which tab, in what state.
const { run } = require('../util');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');

// A sticky Herdr marker alone isn't a heartbeat. Only stat the current user's
// local Pi session file; never read its contents or infer a completed ticket.
let previous = new Map();
function marker(status, modified, prior, now) {
  if (status !== 'working') return status;
  return Number.isFinite(prior) && modified > prior && now >= modified && now-modified < 90000 ? 'recent' : 'unknown';
}
function activity(a, next, now = Date.now()) {
  const session = a.agent_session?.value;
  let modified = null;
  if (a.agent === 'pi' && typeof session === 'string' && session.endsWith('.jsonl') && session.startsWith(path.join(os.homedir(),'.pi/agent/sessions/'))) {
    try {
      const st = fs.lstatSync(session);
      if (st.isFile() && st.uid === process.getuid() && fs.realpathSync(session) === session) modified = st.mtimeMs;
    } catch { /* No verified signal. */ }
  }
  const status = marker(a.agent_status, modified, previous.get(session), now);
  if (modified != null) next.set(session,modified);
  const workerRef = session ? createHash('sha256').update(`${a.agent}:${session}`).digest('hex').slice(0,6) : null;
  return {status, workerRef, activityAt:modified == null ? null : new Date(modified).toISOString()};
}

const herdr = async (...args) => JSON.parse(await run(process.env.HERDR_BIN_PATH || 'herdr', args)).result;

async function collect() {
  const [{ agents = [] }, { workspaces = [] }] = await Promise.all([herdr('agent', 'list'), herdr('workspace', 'list')]);
  const tabs = new Map();
  let inventoryComplete = true;
  await Promise.all(workspaces.map(async w => {
    try { for (const t of (await herdr('tab', 'list', '--workspace', w.workspace_id)).tabs || []) tabs.set(t.tab_id, t); } catch { inventoryComplete = false; }
  }));
  const next = new Map();
  const result = {
    tabIds: new Set(tabs.keys()), inventoryComplete,
    agents: agents.map(a => {
      const label = (tabs.get(a.tab_id) || {}).label || '';
      const persona = (/\(([a-z][a-z-]*)\)\s*$/.exec(label) || [])[1] || null;
      return {
        pane: a.pane_id, tab: a.tab_id, workspace: a.workspace_id, label, persona,
        kind: a.agent, ...activity(a,next), cwd: a.cwd,
        title: a.terminal_title_stripped || '', session: a.agent_session && a.agent_session.value,
      };
    }),
  };
  previous = next;
  return result;
}

module.exports = { collect, marker };
