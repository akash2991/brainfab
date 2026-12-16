'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { timeInState } = require('../lib/collect/linear');
const { blockers } = require('../lib/collect/github');
test('stage totals clip to window, include repeat visits and omit incomplete histories', () => {
  const now = Date.UTC(2026, 1, 1);
  const at = h => new Date(now - h*3600000).toISOString();
  const active = {name:'Working',type:'started'}, waiting = {name:'Blocked',type:'started'};
  const issue = {createdAt:at(30),state:active,history:{nodes:[
    {createdAt:at(2),fromState:waiting,toState:active},
    {createdAt:at(5),fromState:active,toState:waiting},
  ]}};
  assert.deepEqual(timeInState([issue],now,8*3600000),{Working:5,Blocked:3});
  issue.history.pageInfo = {hasNextPage:true};
  assert.deepEqual(timeInState([issue],now,8*3600000),{});
});
test('GitHub holds require positive evidence, not absent checks or elapsed time', () => {
  assert.deepEqual(blockers({mergeable:'UNKNOWN'}),[]);
  assert.deepEqual(blockers({isDraft:true,mergeable:'CONFLICTING',reviewDecision:'CHANGES_REQUESTED',statusCheckRollup:[{conclusion:'FAILURE'}]}),['Draft','Merge conflict','Changes requested','Checks failing']);
});
