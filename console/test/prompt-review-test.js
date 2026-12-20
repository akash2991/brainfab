'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {reviewedText,digest}=require('../lib/orchestrator'),{assessment}=require('../lib/prompt-state');
test('unreviewed, changed, intentionally withheld and absent text never expose source or stale projections',()=>{
 const local='private fixture',approved={digest:digest(local),text:'redacted copy'};
 for(const [source,note,reason] of [[local,undefined,'pending'],['different',approved,'changed'],[local,{...approved,text:null},'withheld'],[local,{...approved,text:42},'incomplete-review'],['',approved,'no-public-text']])assert.deepEqual(reviewedText(source,note),{text:null,visibility:reason});
 assert.deepEqual(reviewedText(local,approved),{text:'redacted copy',visibility:'reviewed'});
});
test('a reply, an archive revision and an explicit negative assessment are not interchangeable',()=>{
 assert.equal(assessment({resolution:'open',actor:null,revision:0}),'unassessed');assert.equal(assessment({resolution:'open',actor:null,archived:true,revision:9}),'unassessed');assert.equal(assessment({resolution:'open',actor:'human'}),'not-resolved');for(const actor of ['human','agent'])assert.equal(assessment({resolution:'resolved',actor}),'resolved-by-'+actor);
});
