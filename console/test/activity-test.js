const { test } = require('node:test');
const assert = require('node:assert/strict');
const {marker} = require('../lib/collect/herdr');
test('a sticky marker, missing baseline or old write cannot establish recent activity',()=>{
  assert.equal(marker('working',199999,undefined,200000),'unknown');
  assert.equal(marker('working',199999,199999,200000),'unknown');
  assert.equal(marker('working',100000,90000,200000),'unknown');
  assert.equal(marker('working',199999,190000,200000),'recent');
  for(const s of ['done','idle','blocked']) assert.equal(marker(s,199999,190000,200000),s);
});
