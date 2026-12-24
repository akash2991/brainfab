'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { lifecycle } = require('../lib/collect/orchestrator');
test('closing a tab changes attachment, not work status; an incomplete inventory is not closure', () => {
  const row = { id: 5, status: 'open', tab_id: 't1', pane_id: 'p1' };
  const inventory = {tabIds: new Set(['t1']), inventoryComplete: true, agents: [{tab:'t1', pane:'p1', status:'working'}]};
  assert.deepEqual(lifecycle(row, inventory), {id:5,status:'open',tabState:'live',workerPane:'p1',runtime:'working'});
  inventory.agents = []; inventory.tabIds.clear();
  assert.deepEqual(lifecycle(row, inventory), {id:5,status:'open',tabState:'closed',runtime:'not attached'});
  inventory.inventoryComplete = false;
  assert.equal(lifecycle(row, inventory).tabState, 'unknown');
  assert.equal(lifecycle({...row, tab_id:null,status:'resolved'}, null).tabState,'closed');
});
