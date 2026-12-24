'use strict';
// Tickets from Linear: where the work stands and where it waited. The key is read
// from the factory's .env at collection time and is never kept.
const { envValue, DAY, startOfToday } = require('../util');

const WINDOW_DAYS = 7;
const QUERY = `query($team: String!, $since: DateTimeOrDuration!) {
  issues(first: 60, orderBy: updatedAt, filter: { team: { key: { eq: $team } }, updatedAt: { gt: $since } }) {
    pageInfo { hasNextPage }
    nodes { identifier title url createdAt updatedAt completedAt state { name type }
      history(first: 40) { pageInfo { hasNextPage } nodes { createdAt fromState { name type } toState { name type } } } }
  }
  open: issues(first: 200, filter: { team: { key: { eq: $team } }, state: { type: { in: ["unstarted", "started"] } } }) {
    pageInfo { hasNextPage }
    nodes { identifier title url updatedAt state { name type } }
  }
  backlog: issues(first: 250, filter: { team: { key: { eq: $team } }, state: { type: { in: ["backlog", "triage"] } } }) { nodes { id } }
}`;

// Hours each issue spent in each state inside the window, from its state history.
// Only states where work is under way or queued count: backlog and finished states do not.
function timeInState(issues, now, windowMs) {
  const from = now - windowMs;
  const hours = {};
  for (const issue of issues) {
    if (issue.history.pageInfo?.hasNextPage) continue;
    const moves = (issue.history.nodes || []).filter(h => h.toState && h.fromState).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    let state = moves.length ? moves[0].fromState : issue.state;
    let at = Date.parse(issue.createdAt);
    const spans = [];
    for (const m of moves) { spans.push([state, at, Date.parse(m.createdAt)]); state = m.toState; at = Date.parse(m.createdAt); }
    spans.push([state, at, issue.completedAt ? Math.min(now, Date.parse(issue.completedAt)) : now]);
    for (const [s, a, b] of spans) {
      if (!['unstarted', 'started'].includes(s.type)) continue;
      const span = Math.min(b, now) - Math.max(a, from);
      if (span > 0) hours[s.name] = (hours[s.name] || 0) + span / 36e5;
    }
  }
  return hours;
}

async function collect(factory, now = Date.now()) {
  if (!factory.linearTeam) throw new Error('no Linear team registered');
  const key = envValue(factory.linearKeyFrom, 'LINEAR_API_KEY');
  if (!key) throw new Error(`no LINEAR_API_KEY in ${factory.linearKeyFrom}`);
  const res = await fetch('https://api.linear.app/graphql', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: key }, signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ query: QUERY, variables: { team: factory.linearTeam, since: new Date(now - WINDOW_DAYS * DAY).toISOString() } }),
  });
  const body = await res.json();
  if (body.errors) throw new Error(`Linear: ${body.errors[0].message}`);
  const recent = body.data.issues.nodes;
  const open = body.data.open.nodes;
  const byState = {};
  for (const i of open) byState[i.state.name] = (byState[i.state.name] || 0) + 1;
  const done = recent.filter(i => i.completedAt && i.state.type === 'completed');
  const hours = timeInState(recent, now, WINDOW_DAYS * DAY);
  const bottleneck = Object.entries(hours).sort((a, b) => b[1] - a[1])[0];
  const brief = i => ({ id: i.identifier, title: i.title, url: i.url, state: i.state.name, updatedAt: i.updatedAt });
  return {
    team: factory.linearTeam, windowDays: WINDOW_DAYS, byState,
    openCount: open.length, openPartial: body.data.open.pageInfo.hasNextPage,
    stages: recent.map(i => ({ ...brief(i), dwell: i.history.pageInfo.hasNextPage ? null : timeInState([i], now, WINDOW_DAYS * DAY) })),
    latestUpdate: recent[0]?.updatedAt || null,
    backlog: body.data.backlog.nodes.length,
    blocked: open.filter(i => /blocked/i.test(i.state.name)).map(brief),
    inReview: open.filter(i => /review/i.test(i.state.name)).map(brief),
    inFlight: open.filter(i => i.state.type === 'started').map(brief),
    queued: open.filter(i => i.state.type === 'unstarted').length,
    landedToday: done.filter(i => Date.parse(i.completedAt) >= startOfToday(now)).length,
    landed7d: done.length,
    timeInState: hours,
    bottleneck: bottleneck ? { state: bottleneck[0], hours: bottleneck[1] } : null,
    // The recent-issues page is capped; say so rather than present a partial total as whole.
    partial: body.data.issues.pageInfo.hasNextPage,
  };
}

module.exports = { collect, timeInState };
