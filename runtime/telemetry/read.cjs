'use strict';

// Reading factory telemetry: the events of the last days, and one summary per agent session. Plain arithmetic over
// the lines core.cjs wrote; anything a harness cannot report stays absent instead of becoming a zero.

const core = require('./core.cjs');
const { visitDayLines, sessionLocation, hasSessionId, hasToolOutcomeSignal, allowedToolMetadata, ticketIn } = core;

const DAY = 24 * 3600 * 1000;
const SPAWN_LEAD_MS = 10 * 60 * 1000;
const SPAWN_COMPLETION_MS = 60_000;
// Stored kinds are a versioned reader contract, not today's adapter map. For example,
// Claude's old compact and Pi's old turn.end are recognized without implying completion.
// A mapped tool.fail is stored as tool with outcome metadata, not as its own kind.
const HISTORY_KINDS_BY_VERSION = new Map([[1, new Set([
  'session.start', 'session.end', 'prompt', 'invoke', 'tool', 'permission', 'notify',
  'subagent.start', 'subagent.stop', 'turn.end', 'turn.fail', 'run.start', 'run.settled',
  'compact', 'compact.completed', 'compact.failed',
])]]);
const HISTORY_ACTS = new Set(['test', 'commit', 'push', 'pr.create', 'pr.merge', 'spawn', 'dispatch']);
const historyPane = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(value) && !value.startsWith('-');

function historyList(value, accepts) {
  if (!Array.isArray(value)) return [];
  const entries = new Set();
  for (const entry of value) {
    if (!accepts(entry)) return []; // Do not recover partial evidence from a malformed list.
    entries.add(entry);
  }
  return entries;
}

function isRecognizedHistoryRecord(event) {
  return HISTORY_KINDS_BY_VERSION.get(event?.v)?.has(event.event) === true;
}

function scanHistory(visit, { days = 7, env = process.env, now = Date.now() } = {}) {
  let unreadableShards = 0;
  const cutoff = now - days * DAY;
  if (!Number.isFinite(cutoff) || !Number.isFinite(+now) || cutoff > now) return unreadableShards;
  for (let shard = Math.floor(cutoff / DAY) * DAY; shard <= now; shard += DAY) {
    const status = visitDayLines(shard, env, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; } // A torn or foreign line is skipped.
      if (!isRecognizedHistoryRecord(event) || typeof event.t !== 'string') return;
      const at = Date.parse(event.t);
      if (at >= cutoff && at <= now) visit(event, at);
    });
    if (status === 'unreadable') unreadableShards++;
  }
  return unreadableShards;
}

function loadHistory(options) {
  const events = [];
  const unreadableShards = scanHistory(event => events.push(event), options);
  events.sort((a, b) => Date.parse(a.t) - Date.parse(b.t));
  return { events, unreadableShards };
}

function load(options) { return loadHistory(options).events; }

// Which event kinds a harness reports, so a reader can tell "none happened" from "cannot be seen".
function reports(harness) {
  return new Set(Object.values(core.REGISTRY.harnesses[harness]?.events || {}));
}

// normalize attaches execution/continuation metadata only to the native Stop mapped to turn.end.
function hasContinuationStop(entry) {
  return entry?.stopContinuations === true && Object.hasOwn(entry.events || {}, 'Stop') && entry.events.Stop === 'turn.end';
}

function promptSignal(entry, kinds) {
  if (kinds.has('prompt')) return 'direct'; // Prefer direct prompts over a proxy, not both.
  if (kinds.has('invoke') && (entry?.stopContinuations !== true || hasContinuationStop(entry))) return 'invoke';
  return undefined;
}

function isSameProcessCompaction(event, entry) {
  // The native source is retained even in historical records marked `sessionOrigin: reopen`.
  // Both Claude and Codex (including --like adapters) declare `source: compact` in sessionStart.
  const start = entry?.sessionStart;
  return event.event === 'session.start' && event.source === 'compact' && start?.field === 'source' &&
    Array.isArray(start.reopen) && start.reopen.includes('compact');
}

// These intervals are only for tentative launch matches. A late event after shutdown may still count
// toward session totals, but only a process start can reopen a pane's observed occupancy.
function observeOccupancy(windows, event, at, startsProcess) {
  let window = windows.at(-1);
  if (!window || startsProcess) {
    if (window && window.closedAt === undefined) window.closedAt = at;
    const reopen = startsProcess && (event.sessionOrigin === 'reopen' || ['resume', 'reload'].includes(event.reason) ||
      ['resume', 'compact'].includes(event.source));
    window = { start: at, end: at, origin: !window, fresh: startsProcess && event.sessionOrigin === 'fresh' && !reopen };
    windows.push(window);
  }
  if (window.closedAt !== undefined) return;
  window.end = at;
  if (event.event === 'session.end') window.closedAt = at;
  return window;
}

// A completion in an observed occupancy must not be reused for a future occupant, even if the current
// one is too old to be a launch candidate. A recent start is still an ambiguity after shutdown: the
// tool hook might have arrived late, but that tail cannot nominate a launch match for either occupant.
function spawnCandidates(link, occupants) {
  const present = occupants.filter(([window]) => window.start <= link.at &&
    link.at <= Math.max(window.closedAt ?? window.end, window.start + SPAWN_COMPLETION_MS));
  if (present.length) {
    if (present.length !== 1) return present; // Preserve the ambiguity rather than letting age break the tie.
    return present.filter(([window, session]) => session !== link.by && link.at <= window.start + SPAWN_COMPLETION_MS &&
      (window.closedAt === undefined || link.at < window.closedAt));
  }
  return occupants.filter(([window, session]) => session !== link.by &&
    window.start > link.at && window.start <= link.at + SPAWN_LEAD_MS);
}

function unconfirmedSpawns(launchesByPane, occupancyByPane) {
  const matches = new Map();
  for (const [pane, launches] of launchesByPane) {
    const occupants = [...(occupancyByPane.get(pane) || [])];
    for (const link of launches) {
      const candidates = spawnCandidates(link, occupants);
      for (const [window, session] of candidates) {
        // All windows constrain matching, but a reopen cannot earn or overwrite an origin candidate.
        if (!window.origin || !window.fresh || session.harness !== link.launchHarness || session.changedPane || session.childLifecycle) continue;
        if (matches.has(session) || candidates.length !== 1) matches.set(session, null);
        else matches.set(session, link.by);
      }
    }
  }
  return matches;
}

// Omit cyclic launch guesses instead of favoring an arbitrary caller.
function discardCycles(candidates) {
  const seen = new Set();
  for (const session of candidates.keys()) {
    const path = new Set();
    let cursor = session;
    while (candidates.get(cursor) && !seen.has(cursor) && !path.has(cursor)) {
      path.add(cursor);
      cursor = candidates.get(cursor);
    }
    if (path.has(cursor)) {
      const first = cursor;
      do {
        const by = candidates.get(cursor);
        candidates.delete(cursor);
        cursor = by;
      } while (cursor !== first);
    }
    for (const visited of path) seen.add(visited);
  }
}

function updateAttribution(session, event) {
  const location = sessionLocation(event);
  // A checkout root does not establish the state of HEAD. Historical records without a branch
  // or negative evidence are inconclusive, even if they know the physical cwd and project.
  const outsideCheckout = location?.physicalCwd && event.gitState === 'outside-checkout';
  const checkoutChanged = location && (event.root || outsideCheckout) && session.root !== event.root;
  const branchAbsent = outsideCheckout || (location && event.root && event.gitState === 'detached');
  const branchChanged = location && event.branch && session.branch !== event.branch;
  const tabChanged = event.tab && session.tab && event.tab !== session.tab;
  const sameTab = event.tab && event.tab === session.tab;
  if (tabChanged || (sameTab && event.tabTicketless === true)) delete session.tabTicket;
  if ((session.ticketFrom === 'branch' && (checkoutChanged || branchAbsent || branchChanged)) ||
    (session.ticketFrom === 'worktree' && checkoutChanged)) {
    delete session.ticket;
    delete session.ticketFrom;
  }
  if (tabChanged || (sameTab && event.tabPersonaMissing === true)) delete session.tabPersona;
  if (!location) return;
  // A Git winner must not consume the last observation from this tab. Older events supply tab
  // evidence only if they explicitly named it as the winning source and identified the tab.
  const tabTicket = event.tabTicket ?? (event.ticketFrom === 'tab' ? event.ticket : undefined);
  if (event.tab && !event.tabTicketless && tabTicket && ticketIn(tabTicket) === tabTicket) session.tabTicket = tabTicket;
  for (const key of ['project', 'root', 'branch', 'sessionCwd']) {
    if (event[key]) session[key] = event[key];
    else if (checkoutChanged || (key === 'branch' && branchAbsent)) delete session[key];
  }
  // A worktree fallback cannot replace a still-valid branch ticket. The tab cache is lower priority than both.
  if (event.ticket && event.ticketFrom !== 'tab' && (session.ticketFrom !== 'branch' || event.ticketFrom === 'branch')) {
    session.ticket = event.ticket;
    if (event.ticketFrom) session.ticketFrom = event.ticketFrom;
    else delete session.ticketFrom;
  }
  if (event.personaFrom === 'tab') {
    if (event.tab && !event.tabPersonaMissing && event.persona) session.tabPersona = event.persona;
  } else if (event.persona && (session.personaFrom !== 'agent-type' || event.personaFrom === 'agent-type')) {
    session.persona = event.persona;
    if (event.personaFrom) session.personaFrom = event.personaFrom;
    else delete session.personaFrom;
  }
}

function countPrompt(session, at) {
  if (session.prompts === undefined) return;
  session.prompts += 1;
  if (session.idleSince !== null) {
    if (session.promptGapMs !== undefined) session.promptGapMs += at - session.idleSince;
    session.idleSince = null;
  }
  session.awaitingPrompt = false;
}

function observePiRun(session, event, at) {
  if (event.event === 'run.settled') {
    // A settle reports final idle, not model success. An explicitly aborted run is not a completed turn.
    if (typeof event.aborted === 'boolean') session.turns = (session.turns ?? 0) + Number(!event.aborted);
    // A settlement alone can establish turn coverage, but not a gap to unobserved input.
    if (session.promptSignal === 'direct') {
      session.promptGapMs ??= 0;
      session.idleSince = at;
    }
  } else if (event.event === 'prompt') {
    if (event.inputIdle !== true) session.idleSince = null;
    countPrompt(session, at);
  } else if (['run.start', 'session.start', 'session.end', 'turn.end', 'compact', 'compact.failed'].includes(event.event)) {
    // Manual compaction can run without agent_start, even if it fails. Legacy agent_end can invalidate idle, never establish it.
    session.idleSince = null;
  }
}

// An Antigravity Stop is an execution attempt boundary, not proof that a project hook let the
// turn end. Only the next Stop tells us whether intervening model calls belong to a continuation.
function observeExecution(session, event, at) {
  const state = session.continuations;
  if (state.unknown) return;
  if (event.event === 'invoke') {
    if (session.promptSignal === 'invoke') state.firstInvocation ??= at;
    return;
  }
  if (event.event !== 'turn.end') return;
  const attempt = event.executionNum;
  if (!Number.isSafeInteger(attempt) || attempt < 0 || event.continuationActive !== (attempt > 0) ||
    (attempt > 0 && (state.attempt === null || attempt !== state.attempt + 1))) {
    state.unknown = true;
    return;
  }
  if (attempt === 0) {
    session.turns += 1;
    if (state.firstInvocation !== null) countPrompt(session, state.firstInvocation);
  }
  state.attempt = attempt;
  state.firstInvocation = null;
  // A Stop can leave background work running. Historical records lack idle evidence.
  session.idleSince = event.fullyIdle === true ? at : null;
}

// In-memory callers may explicitly supply unversioned v1-shaped events; history readers
// always check the stored version before returning any event, regardless of this option.
function summarize(events, { allowUnversioned = false } = {}) {
  const { REGISTRY } = core;
  const sessions = new Map();
  const occupancyByPane = new Map();
  const launchesByPane = new Map();
  for (const event of events) {
    if (!isRecognizedHistoryRecord(event) && !(allowUnversioned && event && !Object.hasOwn(event, 'v') &&
        HISTORY_KINDS_BY_VERSION.get(1).has(event.event))) continue;
    if (!hasSessionId(event.session) || typeof event.harness !== 'string' || !event.harness) continue;
    const at = Date.parse(event.t);
    const entry = Object.hasOwn(REGISTRY.harnesses, event.harness) ? REGISTRY.harnesses[event.harness] : undefined;
    const startsProcess = event.event === 'session.start' && !isSameProcessCompaction(event, entry);
    const separateSubagentSessions = entry?.separateSubagentSessions === true;
    const stopHookContinuations = entry?.stopHookContinuations === true;
    const childTurnEnd = separateSubagentSessions && event.event === 'subagent.stop';
    const subagentEvent = event.event === 'subagent.start' || event.event === 'subagent.stop';
    const childLifecycle = separateSubagentSessions && subagentEvent;
    const sharedChild = !separateSubagentSessions && (event.agentId || subagentEvent);
    // A native ID belongs to its harness. Use the canonical row as the identity for
    // occupancy and launch edges, so two harnesses with one ID cannot exclude or cycle each other.
    const key = JSON.stringify([event.harness, event.session]);
    let s = sessions.get(key);
    if (!s) {
      const known = reports(event.harness);
      const continuationStop = hasContinuationStop(entry);
      s = { session: event.session, harness: event.harness, start: at, end: at,
        idleSince: null, blockedSince: null, awaitingPrompt: true, occupancy: [], promptSignal: promptSignal(entry, known) };
      if (known.has('session.end') && !separateSubagentSessions) s.ended = false;
      if (s.promptSignal) s.prompts = 0;
      if (entry?.stopContinuations === true ? continuationStop
        : known.has('turn.end') || (separateSubagentSessions && known.has('subagent.stop'))) s.turns = 0;
      if (Object.hasOwn(s, 'prompts') && Object.hasOwn(s, 'turns')) s.promptGapMs = 0;
      if (continuationStop) s.continuations = { attempt: null, firstInvocation: null };
      if (known.has('tool') || known.has('tool.fail')) {
        Object.assign(s, { tools: 0, acts: {}, skills: [] });
        if (hasToolOutcomeSignal(entry)) Object.assign(s, { toolFails: 0, testFails: 0 });
        if (entry?.toolOutcome === 'isError') s.toolOutcomeFrom = 'final-reported-status';
      }
      if (known.has('subagent.start') && !separateSubagentSessions) s.subagents = 0;
      if (known.has('permission')) Object.assign(s, { permissions: 0, blockedMs: 0 });
      // Prefer the mapped completion kind, regardless of the native name. Historical
      // Claude `compact` attempts must not count when explicit completion is available.
      const compactionKind = known.has('compact.completed') ? 'compact.completed' : known.has('compact') ? 'compact' : undefined;
      if (compactionKind) Object.assign(s, { compactionKind, compactions: 0 });
      if (known.has('turn.fail')) s.failedTurns = 0;
      sessions.set(key, s);
    }
    s.end = Math.max(s.end, at);
    const piRun = event.harness === 'pi';
    const ownTurnEnd = !piRun && s.turns !== undefined && (childTurnEnd || (event.event === 'turn.end' && !event.agentId));
    // Codex child hooks use the child's own session ID and never supply SessionEnd. A stream of
    // only prompts or tools cannot establish root shutdown coverage either.
    if (childLifecycle) {
      s.childLifecycle = true;
      delete s.ended;
    } else if (separateSubagentSessions && entry.events.SessionEnd === 'session.end' && !s.childLifecycle && s.ended === undefined &&
      (event.event === 'session.start' || ownTurnEnd || event.event === 'session.end')) {
      s.ended = false;
    }
    // A shared-session child contributes activity, not owner occupancy or attribution.
    // Separate Codex child sessions still index their own observed panes.
    if (!sharedChild) {
      const window = observeOccupancy(s.occupancy, event, at, startsProcess);
      if (event.pane) {
        if (window) {
          if (!occupancyByPane.has(event.pane)) occupancyByPane.set(event.pane, new Map());
          occupancyByPane.get(event.pane).set(window, s);
        }
        if (s.pane && s.pane !== event.pane) s.changedPane = true;
      }
      updateAttribution(s, event);
      for (const key of ['pane', 'tab', 'workspace', 'model']) if (event[key]) s[key] = event[key];
    }
    // A resume can arrive without its predecessor's shutdown; don't measure across processes.
    const processStart = startsProcess && !sharedChild;
    if (processStart) {
      s.idleSince = null;
      s.blockedSince = null;
      if (s.continuations) {
        const state = s.continuations;
        // Neither an invocation nor a predecessor attempt can belong to the new process.
        // Remember uncertainty about an unresolved invocation without borrowing it at the next Stop.
        if (state.firstInvocation !== null) state.unresolvedInvocation = true;
        state.firstInvocation = null;
        state.attempt = null;
      }
    } else if (s.blockedSince !== null && event.event !== 'permission' && event.event !== 'notify') {
      s.blockedMs += at - s.blockedSince;
      s.blockedSince = null;
    }
    if (piRun) observePiRun(s, event, at);
    else {
      if (s.continuations) observeExecution(s, event, at);
      if ((s.promptSignal === 'direct' && event.event === 'prompt') ||
          (s.promptSignal === 'invoke' && !s.continuations && event.event === 'invoke' && s.awaitingPrompt)) countPrompt(s, at);
    }
    if (stopHookContinuations && !sharedChild && (processStart || ['prompt', 'session.end'].includes(event.event))) s.firstStopSeen = false;
    if (ownTurnEnd && !s.continuations) {
      if (stopHookContinuations) {
        // A Claude Stop with an active Stop hook continues an earlier Stop, not a new turn.
        // Missing evidence affects the turn total, not the timestamp of the observed Stop.
        if (event.stopHookActive === false) { s.turns += 1; s.firstStopSeen = true; }
        else if (event.stopHookActive !== true || !s.firstStopSeen) s.unprovenTurns = true;
      } else if (separateSubagentSessions && typeof event.turn === 'string' && event.turn) {
        // Codex may redeliver Stop/SubagentStop. Count the ID once per session; ID-less stops still count.
        s.seenTurns ??= new Set();
        if (!s.seenTurns.has(event.turn)) s.turns += 1;
        s.seenTurns.add(event.turn);
      } else s.turns += 1;
      s.idleSince = separateSubagentSessions ? Math.max(s.idleSince ?? at, at) : at;
      s.awaitingPrompt = true;
    }
    // A failed shared-child turn belongs to the child, not the owner's idle boundary or failure count.
    if (!sharedChild && event.event === 'turn.fail' && s.failedTurns !== undefined) { s.failedTurns += 1; s.idleSince = at; s.awaitingPrompt = true; }
    if (event.event === 'permission' && s.permissions !== undefined) { s.permissions += 1; if (s.blockedSince === null) s.blockedSince = at; }
    if (event.event === s.compactionKind) s.compactions += 1;
    if (event.event === 'subagent.start' && s.subagents !== undefined) s.subagents += 1;
    if (s.ended !== undefined) {
      if (processStart) s.ended = false; // Resume or reload keeps the previous activity totals.
      if (event.event === 'session.end') { s.ended = true; s.idleSince = null; }
    }
    if (event.event === 'tool' && s.tools !== undefined) {
      s.tools += 1;
      if (typeof event.ok !== 'boolean') delete s.toolFails;
      else if (event.ok === false && s.toolFails !== undefined) s.toolFails += 1;
      for (const act of historyList(event.acts, act => HISTORY_ACTS.has(act))) {
        s.acts[act] = (s.acts[act] || 0) + 1;
        if (act === 'test') {
          if (typeof event.ok !== 'boolean') delete s.testFails;
          else if (event.ok === false && s.testFails !== undefined) s.testFails += 1;
        }
        // Dispatch cannot identify a recipient. A reported success supports only an unconfirmed spawn match.
        // A shared child can contribute counts but cannot nominate a launch from the owner row.
        if (!sharedChild && act === 'spawn' && event.ok === true && event.launchHarness) for (const target of historyList(event.targets, historyPane)) {
          if (!launchesByPane.has(target)) launchesByPane.set(target, []);
          launchesByPane.get(target).push({ at, by: s, launchHarness: event.launchHarness });
        }
      }
      if (allowedToolMetadata(entry, event.tool)?.skill &&
          typeof event.skill === 'string' && event.skill && !s.skills.includes(event.skill) && s.skills.length < 64) s.skills.push(event.skill);
    }
  }
  const list = [...sessions.values()];
  const candidates = unconfirmedSpawns(launchesByPane, occupancyByPane);
  discardCycles(candidates);
  for (const s of list) {
    const candidate = candidates.get(s);
    if (candidate) {
      s.unconfirmedSpawnFrom = candidate.session;
      s.unconfirmedSpawnFromHarness = candidate.harness;
    }
    if (s.continuations) {
      const { unknown, firstInvocation, unresolvedInvocation } = s.continuations;
      if (unknown) delete s.turns;
      // Do not guess whether an invocation without its own Stop was a new prompt.
      if (unknown || firstInvocation !== null || unresolvedInvocation) {
        if (s.promptSignal === 'invoke') delete s.prompts;
        delete s.promptGapMs;
      }
    }
    if (s.unprovenTurns) delete s.turns;
    if (!s.ticket && s.tabTicket) { s.ticket = s.tabTicket; s.ticketFrom = 'tab'; }
    if (!s.persona && s.tabPersona) { s.persona = s.tabPersona; s.personaFrom = 'tab'; }
    for (const key of ['idleSince', 'blockedSince', 'awaitingPrompt', 'occupancy', 'promptSignal', 'changedPane', 'childLifecycle', 'seenTurns', 'continuations', 'firstStopSeen', 'unprovenTurns', 'tabTicket', 'tabPersona', 'compactionKind']) delete s[key];
  }
  return list.sort((a, b) => b.end - a.end);
}

module.exports = { load, loadHistory, scanHistory, summarize, reports, hasContinuationStop, promptSignal };
