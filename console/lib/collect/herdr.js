'use strict';
// Live agents from the Herdr daemon: who is running, in which tab, in what state.
const { run } = require('../util');

const herdr = async (...args) => JSON.parse(await run(process.env.HERDR_BIN_PATH || 'herdr', args)).result;

async function collect() {
  const [{ agents = [] }, { workspaces = [] }] = await Promise.all([herdr('agent', 'list'), herdr('workspace', 'list')]);
  const tabs = new Map();
  let inventoryComplete = true;
  await Promise.all(workspaces.map(async w => {
    try { for (const t of (await herdr('tab', 'list', '--workspace', w.workspace_id)).tabs || []) tabs.set(t.tab_id, t); } catch { inventoryComplete = false; }
  }));
  return {
    tabIds: new Set(tabs.keys()), inventoryComplete,
    agents: agents.map(a => {
      const label = (tabs.get(a.tab_id) || {}).label || '';
      const persona = (/\(([a-z][a-z-]*)\)\s*$/.exec(label) || [])[1] || null;
      return {
        pane: a.pane_id, tab: a.tab_id, workspace: a.workspace_id, label, persona,
        kind: a.agent, status: a.agent_status, cwd: a.cwd,
        title: a.terminal_title_stripped || '', session: a.agent_session && a.agent_session.value,
      };
    }),
  };
}

module.exports = { collect };
