'use strict';
// Pull requests through the gh CLI: what is open, what landed, how long it took.
const { run, DAY, startOfToday, median, ticketOf } = require('../util');

const FIELDS = 'number,title,state,createdAt,mergedAt,updatedAt,mergeable,headRefName,isDraft,url,statusCheckRollup,reviewDecision';

function checks(rollup) {
  const states = (rollup || []).map(c => c.conclusion || c.state || c.status);
  if (!states.length) return 'none';
  if (states.some(s => /FAIL|ERROR|CANCEL|TIMED_OUT/i.test(s))) return 'failing';
  if (states.some(s => /PENDING|QUEUED|IN_PROGRESS|EXPECTED/i.test(s) || !s)) return 'running';
  return 'passing';
}

function blockers(p) {
  const reasons = [];
  if (p.isDraft) reasons.push('Draft');
  if (p.mergeable === 'CONFLICTING') reasons.push('Merge conflict');
  if (p.reviewDecision === 'CHANGES_REQUESTED') reasons.push('Changes requested');
  if (p.reviewDecision === 'REVIEW_REQUIRED') reasons.push('Review required');
  if (checks(p.statusCheckRollup) === 'failing') reasons.push('Checks failing');
  return reasons;
}

async function collect(factory, now = Date.now()) {
  if (!factory.repo) throw new Error('no GitHub repository registered');
  const prs = JSON.parse(await run('gh', ['pr', 'list', '--repo', factory.repo, '--state', 'all', '--limit', '80', '--json', FIELDS], { timeout: 25000 }));
  const shape = p => ({
    number: p.number, title: p.title, url: p.url, branch: p.headRefName, draft: p.isDraft,
    ticket: ticketOf(p.title) || ticketOf(p.headRefName), checks: checks(p.statusCheckRollup),
    createdAt: p.createdAt, mergedAt: p.mergedAt, blockers: p.state === 'OPEN' ? blockers(p) : [], review: p.reviewDecision || null,
  });
  const merged = prs.filter(p => p.mergedAt).map(shape);
  const week = merged.filter(p => now - Date.parse(p.mergedAt) < 7 * DAY);
  return {
    sampled: prs.length, latestUpdate: prs.map(p => p.updatedAt).sort().at(-1) || null,
    open: prs.filter(p => p.state === 'OPEN').map(shape),
    mergedToday: merged.filter(p => Date.parse(p.mergedAt) >= startOfToday(now)),
    merged7d: week,
    // Median hours from a PR being opened to its merge, over the last 7 days.
    medianOpenToMergeH: median(week.map(p => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / 36e5)),
  };
}

module.exports = { collect, checks, blockers };
