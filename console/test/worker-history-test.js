'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { history } = require('../lib/collect/orchestrator');
test('worker projections are optional, isolated per DB and independent of pane and title', () => {
  for (const fixed of ['River','Harbor']) {
    const db = new DatabaseSync(':memory:');
    try {
      const rows = [{id:1},{id:2},{id:3}];
      assert.deepEqual(history(db,rows),{workers:false,handoffs:false});
      db.exec(`CREATE VIEW worker_history AS SELECT 1 session_id, 10 worker_id, '${fixed}' fixed_name, 'Active' current_name, NULL predecessor_id, NULL delegated_by UNION ALL SELECT 2,10,'${fixed}','Next',1,NULL UNION ALL SELECT 3,11,'Elm','Child',NULL,1;
        CREATE VIEW handoff_history AS SELECT 7 id,'send' action,'done' state,1 delegated_by,3 session_id,4 decision_id,1 created_at,2 updated_at,'exclude' body;`);
      db.exec('PRAGMA query_only=ON');
      assert.deepEqual(history(db,rows),{workers:true,handoffs:true});
      assert.equal(rows[0].identity.fixed_name,fixed);
      assert.deepEqual(rows[0].successors,[2]);
      assert.deepEqual(rows[0].children,[3]);
      assert.equal(rows[2].handoffs[0].body,undefined);
    } finally { db.close(); }
  }
});
