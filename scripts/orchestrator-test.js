'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPTS = path.join(__dirname, '..', 'skills', 'orchestrator', 'scripts');
const CLI = path.join(SCRIPTS, 'orchestrator.js');
const store = require(path.join(SCRIPTS, 'store.js'));
const { main, score, tabLabel, harnessArgs, claudeSettings, projectRoot } = require(CLI);

// A fake `herdr` that keeps panes and agents in a JSON file. Read-only calls do
// not write it, so concurrent orchestrators can share it. `promptPlan` scripts
// the outcome of successive prompts, including ambiguous transport failures.
const FAKE_HERDR = `#!/usr/bin/env node
const fs = require('fs');
const { execSync } = require('child_process');
const file = process.env.FAKE_HERDR_STATE;
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
const save = () => { s.calls.push(args); fs.writeFileSync(file, JSON.stringify(s)); };
const ok = result => { save(); process.stdout.write(JSON.stringify({ id: 'fake', result })); };
const okRead = result => process.stdout.write(JSON.stringify({ id: 'fake', result }));
const [group, verb, paneId] = args;
const promptId = 'cli:agent:prompt';
const paneGetId = 'cli:pane:get';
const tabGetId = 'cli:tab:get';
const fail = (code, message) => {
  save();
  const isPrompt = group === 'agent' && verb === 'prompt';
  fs.writeSync(isPrompt ? 2 : 1, JSON.stringify({ id: isPrompt ? promptId : 'fake', error: { code, message } }));
  process.exit(1);
};
fs.appendFileSync(file + '.trace', JSON.stringify(args) + '\\n');
const agents = () => Object.values(s.panes).filter(p => p.agent && p.pane_id !== s.hideAgentFromList);
const hold = () => {
  fs.writeFileSync(file + '.looking', '');
  const end = Date.now() + 10000;
  while (!fs.existsSync(file + '.release') && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
};
if (group === 'pane' && verb === 'get') {
  if (s.holdPaneGet === paneId) hold();
  if (s.paneGetReply?.target === paneId) {
    const { status, body } = s.paneGetReply;
    fs.writeSync(status ? 2 : 1, typeof body === 'string' ? body : JSON.stringify(body));
    process.exit(status);
  }
  // Herdr v0.9.5 prints the pane_info result on stdout and errors on stderr.
  const paneRead = result => process.stdout.write(JSON.stringify({ id: paneGetId, result }));
  const paneError = (code, message) => {
    fs.writeSync(2, JSON.stringify({ id: paneGetId, error: { code, message } }));
    process.exit(1);
  };
  if ((s.failPaneGet && paneId !== 'w1:p0') || s.failPaneGetFor === paneId) paneError('failed', 'socket error');
  if (s.emptyPaneGetFor === paneId) { paneRead({}); return; }
  const pane = s.panes[paneId];
  if (s.switchConversationOnGet === paneId && pane) {
    // Herdr returns the old idle snapshot, but a new conversation is already working.
    const snapshot = { ...pane };
    pane.agent_status = 'working';
    pane.agent_session = { kind: 'id', value: 'new-conversation' };
    save();
    paneRead({ type: 'pane_info', pane: snapshot });
    return;
  }
  if (!pane) paneError('pane_not_found', 'pane ' + paneId + ' not found');
  paneRead({ type: 'pane_info', pane });
} else if (group === 'agent' && verb === 'list') {
  if (s.holdAgentList) hold();
  if (s.failAgentList) { process.stdout.write(JSON.stringify({ id: 'fake', error: { code: 'failed', message: 'socket error' } })); process.exit(1); }
  okRead({ agents: agents() });
} else if (group === 'tab' && verb === 'get') {
  const tabId = args[2];
  if (s.holdTabGet === tabId) hold();
  if (s.tabGetReply) {
    const { status, body } = s.tabGetReply;
    fs.writeSync(status ? 2 : 1, body);
    process.exit(status);
  }
  // Real Herdr v0.9.5 uses this envelope on stdout for success and stderr for failure.
  if (Object.values(s.panes).some(p => p.tab_id === tabId)) {
    process.stdout.write(JSON.stringify({ id: tabGetId, result: { type: 'tab_info', tab: { tab_id: tabId } } }));
  } else {
    fs.writeSync(2, JSON.stringify({ id: tabGetId, error: { code: 'tab_not_found', message: 'tab ' + tabId + ' not found' } }));
    process.exit(1);
  }
} else if (group === 'tab' && verb === 'create') {
  const { failTabCreate, badTabCreate } = s;
  if (s.holdTabCreate) {
    hold();
    // Keep this call's planned outcome but do not clobber Herdr state from
    // a competing launch that completed while the call was paused.
    Object.assign(s, JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  if (failTabCreate) fail('failed', 'server unavailable');
  if (s.hangTabCreate && s.hangLeavesTab) { const n = ++s.seq; s.panes['w1:p' + n] = { pane_id: 'w1:p' + n, tab_id: 'w1:t' + n, agent: null, env: [] }; save(); }
  if (s.hangTabCreate) { const end = Date.now() + s.hangTabCreate; while (Date.now() < end) {} process.exit(0); }
  const n = ++s.seq;
  const pane = { pane_id: 'w1:p' + n, tab_id: 'w1:t' + n, agent: null, env: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--env') pane.env.push(args[i + 1]);
    if (args[i] === '--label') pane.label = args[i + 1];
    if (args[i].startsWith('--label=')) fail('unknown_option', 'use separate --label and value arguments');
    if (args[i] === '--cwd') pane.cwd = args[i + 1];
  }
  // As Herdr does: a tab cannot open in a directory that does not exist.
  if (pane.cwd && !fs.existsSync(pane.cwd)) fail('failed', 'no such directory: ' + pane.cwd);
  s.panes[pane.pane_id] = pane;
  if (badTabCreate) return ok({ root_pane: { pane_id: pane.pane_id } });
  ok({ tab: { tab_id: pane.tab_id }, root_pane: { pane_id: pane.pane_id, tab_id: pane.tab_id } });
} else if (group === 'agent' && verb === 'start') {
  let pane = s.panes[args[args.indexOf('--pane') + 1]];
  const rest = args.slice(args.indexOf('--') + 1);
  pane.args = rest;
  if (s.onStart) {
    // Another command runs while this agent starts; it may change the state.
    // During the hook, starts fail as innerFailStart says; this one as failStart.
    const hook = s.onStart;
    const outer = s.failStart;
    s.onStart = null;
    s.failStart = s.innerFailStart || null;
    save();
    try { execSync(hook, { stdio: 'ignore' }); } catch { /* the other command may fail; the test checks it */ }
    Object.assign(s, JSON.parse(fs.readFileSync(file, 'utf8')));
    s.failStart = outer;
    s.innerFailStart = null;
    pane = s.panes[args[args.indexOf('--pane') + 1]];
  }
  if (s.failStart) {
    // Failure can leave the pane behind or coincide with it disappearing
    // independently (the user closed it, or the pane exited).
    if (!s.keepFailedPane) delete s.panes[pane.pane_id];
    fail(s.failStart, 'agent start failed (' + s.failStart + ')');
  }
  const at = Math.max(rest.indexOf('--session-id'), rest.indexOf('--resume'));
  const native = at >= 0 ? rest[at + 1] : 'untracked';
  // As Claude does: --resume opens only a conversation that was written.
  s.written = s.written || [];
  if (rest.includes('--resume') && !s.written.includes(native) && !s.anyResume) fail('failed', 'No conversation found with session ID: ' + native);
  if (native !== 'untracked') s.written.push(native);
  pane.agent = args[args.indexOf('--kind') + 1];
  pane.agent_status = 'idle';
  // As real Herdr does: Claude's session is its id, Pi's is its session file path.
  pane.agent_session = pane.agent === 'pi'
    ? { kind: 'path', value: s.piReportedPath || (rest.includes('--session') ? rest[rest.indexOf('--session') + 1]
      : (s.piSessionDir || '/home/.pi/sessions') + '/' + (s.piBareBasename ? '' : '2026-11-23T10-00-00Z_') + native + '.jsonl') }
    : { kind: 'id', value: native };
  if (pane.agent === 'pi') {
    if (s.omitPiSession) delete pane.agent_session;
    if (Object.hasOwn(s, 'piObservedHarness')) pane.agent = s.piObservedHarness;
  } else if (pane.agent === 'claude') {
    if (s.claudeReportedId) pane.agent_session.value = s.claudeReportedId;
    if (s.omitClaudeSession) delete pane.agent_session;
    if (Object.hasOwn(s, 'claudeObservedHarness')) pane.agent = s.claudeObservedHarness;
  }
  if (s.blockStart) { pane.agent_status = 'blocked'; fail('agent_not_ready', 'agent is blocked during startup and is not ready for prompts'); }
  ok({ started: true });
} else if (group === 'agent' && verb === 'prompt') {
  const step = (s.promptPlan || []).shift() || 'ok';
  const wait = args.includes('--wait');
  if (s.holdPrompt) hold();
  if (step === 'unknown') fail('failed', 'transport broke after possible acceptance');
  if (step === 'reject') fail('agent_blocked', 'agent ' + paneId + ' is blocked and requires interactive input');
  if (s.promptRefusal) fail(s.promptRefusal.code, s.promptRefusal.message);
  // Hangs before the worker accepts the prompt, so it never arrives.
  if (step.startsWith('lost')) { save(); const end = Date.now() + Number(step.split(':')[1]); while (Date.now() < end) {} process.exit(0); }
  s.prompts.push({ pane: args[2], text: args[3], wait });
  if (step.startsWith('hang')) { save(); const end = Date.now() + Number(step.split(':')[1]); while (Date.now() < end) {} process.exit(0); }
  if (step === 'stall') fail('agent_prompt_stalled', 'no working state observed');
  if (step === 'timeoutThenHang') {
    save();
    fs.writeSync(2, JSON.stringify({ id: promptId, error: { code: 'timeout', message: 'timed out' } }));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  }
  if (step === 'timeout') fail('timeout', 'timed out');
  if (wait || s.onPromptAccepted) save();
  if (s.onPromptAccepted) {
    const pane = s.panes[paneId];
    const launchEnv = Object.fromEntries(pane.env.map(entry => entry.match(/^([^=]+)=(.*)$/s).slice(1)));
    execSync(s.onPromptAccepted, { stdio: 'inherit', env: {
      ...process.env, ...launchEnv, HERDR_PANE_ID: paneId, FAKE_HERDR_PROMPT: args[3],
    } });
  }
  if (wait) {
    if (s.holdPromptWait) {
      process.on('exit', () => fs.writeFileSync(file + '.finished', ''));
      hold();
    }
    if (s.onPromptWait) execSync(s.onPromptWait, { stdio: 'ignore' });
    const pane = s.panes[paneId];
    // Herdr v0.9.5 SuccessResponse / AgentPrompted / AgentInfo.
    const result = { type: 'agent_prompted', agent: {
      terminal_id: 'term-' + paneId, agent: pane.agent, agent_status: s.waitStatus ?? 'idle',
      workspace_id: 'w1', tab_id: pane.tab_id, pane_id: pane.pane_id, focused: false,
      agent_session: pane.agent_session, state_change_seq: 3, revision: 4,
    } };
    return process.stdout.write(s.waitReply ?? JSON.stringify({ id: promptId, result }));
  }
  (s.onPromptAccepted ? okRead : ok)({ submitted: true });
} else if (verb === 'close') {
  fail('unexpected', 'no orchestrator command should close a pane or tab');
} else if (group === 'tab' && verb === 'rename') {
  for (const p of Object.values(s.panes)) if (p.tab_id === args[2]) p.label = args.slice(3).join(' ');
  ok({ renamed: true });
} else {
  fail('unknown', 'fake herdr: unsupported ' + args.join(' '));
}
`;

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-test-'));
  const herdrBin = path.join(dir, 'herdr');
  fs.writeFileSync(herdrBin, FAKE_HERDR, { mode: 0o755 });
  const state = path.join(dir, 'herdr.json');
  const orchestratorPane = { pane_id: 'w1:p0', tab_id: 'w1:t0', agent: 'claude', agent_status: 'working', agent_session: { kind: 'id', value: 'orch-session' } };
  fs.writeFileSync(state, JSON.stringify({ seq: 0, calls: [], prompts: [], panes: { 'w1:p0': orchestratorPane } }));
  const db = path.join(dir, 'project', '.brainfab', 'orchestrator.db');
  const env = {
    ...process.env, HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p0', HERDR_TAB_ID: 'w1:t0', HERDR_WORKSPACE_ID: 'w1',
    ORCHESTRATOR_HERDR: herdrBin, FAKE_HERDR_STATE: state, ORCHESTRATOR_DB: db,
  };
  delete env.ORCHESTRATOR_SESSION;
  delete env.ORCHESTRATOR_LAUNCH;
  delete env.ORCHESTRATOR_HERDR_TIMEOUT_MS;
  const run = (args, extra = {}, input, options = {}) => spawnSync(process.execPath, [CLI, ...args],
    { env: { ...env, ...extra }, encoding: 'utf8', input, cwd: dir, ...options });
  const startCommand = (args, extra = {}) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, cwd: dir });
    const result = new Promise(resolve => {
      let stdout = '', stderr = '';
      child.stdout.on('data', d => { stdout += d; });
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    });
    return { child, result };
  };
  const runAsync = (args, extra) => startCommand(args, extra).result;
  const herdrState = () => JSON.parse(fs.readFileSync(state, 'utf8'));
  const patchHerdr = fn => { const s = herdrState(); fn(s); fs.writeFileSync(state, JSON.stringify(s)); };
  const open = () => store.open(db);
  const row = id => { const d = open(); try { return store.getSession(d, id); } finally { d.close(); } };
  const patchRow = (id, fields) => { const d = open(); try { store.updateSession(d, id, fields); } finally { d.close(); } };
  const events = id => { const d = open(); try { return store.recentEvents(d, id, 50).map(e => e.kind); } finally { d.close(); } };
  const outcome = id => { const d = open(); try { return store.recentDecisions(d, id, 1)[0].outcome; } finally { d.close(); } };
  const owner = () => { const d = open(); try { return store.getOwner(d); } finally { d.close(); } };
  const worker = id => {
    const r = row(id);
    return { ORCHESTRATOR_SESSION: String(id), ORCHESTRATOR_LAUNCH: r.launch_token, HERDR_PANE_ID: r.pane_id };
  };
  const workerCommand = (id, cmd) => Object.entries(worker(id)).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ') +
    ` "${process.execPath}" "${CLI}" ${cmd}`;
  const trace = () => fs.existsSync(`${state}.trace`) ? fs.readFileSync(`${state}.trace`, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { dir, db, env, run, runAsync, startCommand, herdrState, patchHerdr, open, row, patchRow, events, outcome, owner, worker, workerCommand, trace,
    lookupStarted: () => fs.existsSync(`${state}.looking`), releaseLookup: () => fs.writeFileSync(`${state}.release`, ''),
    waitFinished: () => fs.existsSync(`${state}.finished`),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const ok = r => { assert.strictEqual(r.status, 0, `exit ${r.status}: ${r.stderr}${r.stdout}`); return r; };
const json = r => JSON.parse(ok(r).stdout);
function assertTabCreateGuidance(result, id) {
  assert.strictEqual(result.status, 1);
  assert.strictEqual(result.stdout, '');
  assert.match(result.stderr, new RegExp(`No agent was started by this command\\. The current owner should check status S${id} without --ask ` +
    'and inspect the recorded conversation, even if its pane is gone, before resubmitting'));
  assert.doesNotMatch(result.stderr, /nothing changed|retry with|retry resume|same --request|without --request|relaunch (?:it|S\d+)/i);
  assert.match(result.stderr, /close only that pane manually/);
}
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitFor(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; sleep(50); }
  return check();
}

// ─── Pure helpers ────────────────────────────────────────────────────────────

test('a related request outranks an unrelated one', () => {
  const doc = 'Fix the login button alignment on the settings page; navbar overlaps';
  assert.ok(score('login button misaligned on mobile', doc) > score('add CSV export to billing reports', doc));
  assert.strictEqual(score('', doc), 0);
});

test('a worker tab uses assignment metadata, never cwd, worktree, unverified tickets, or made-up roles', () => {
  const row = { id: 3, title: 'Telemetry', ticket: 'FAC-57', persona: 'backend-engineer',
    cwd: '/w/FAC-42-main', worktree: '/w/FAC-43-other/' };
  assert.strictEqual(tabLabel(row, 'fac-57'), 'FAC-57 · Telemetry · Build');
  assert.strictEqual(tabLabel(row), 'Telemetry · Build');
  assert.strictEqual(tabLabel(row, 'FAC-57-telemetry'), 'Telemetry · Build');
  assert.strictEqual(tabLabel({ ...row, persona: 'other' }, 'FAC-57'), 'FAC-57 · Telemetry');
  assert.strictEqual(tabLabel({ ...row, persona: 'toString' }), 'Telemetry');
  assert.strictEqual(tabLabel({ ...row, persona: null }), 'Telemetry');
  assert.strictEqual(tabLabel({ ...row, title: '  Fix\nlogin\u0007· button  ', persona: 'code-reviewer' }), 'Fix login button · Review');
  assert.strictEqual(tabLabel({ ...row, title: '💡'.repeat(37) }), `${'💡'.repeat(35)}… · Build`);
  assert.strictEqual(tabLabel({ id: 4, title: '   ' }), 'S4');
});

test('workers get a resumable session id and the recording hooks; other kinds get nothing', () => {
  const row = { id: 1, title: 't', harness: 'claude', native_session_id: 'u-1', model: 'claude-opus-5-5', effort: 'medium' };
  const fresh = harnessArgs(row, false, { settingsFile: '/p/.brainfab/orchestrator.db.claude-settings.json' });
  assert.deepStrictEqual(fresh.slice(0, 2), ['--session-id', 'u-1']);
  assert.strictEqual(fresh[fresh.indexOf('--settings') + 1], '/p/.brainfab/orchestrator.db.claude-settings.json');
  assert.strictEqual(fresh[fresh.indexOf('--name') + 1], 'S1 t');
  assert.ok(fresh.join(' ').length < 400, 'Herdr types the launch line into a shell limited to 1024 bytes');
  assert.deepStrictEqual(Object.keys(claudeSettings().hooks).sort(), ['PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.deepStrictEqual(harnessArgs(row, true, { settingsFile: 'f' }).slice(0, 2), ['--resume', 'u-1']);
  assert.throws(() => harnessArgs(row, false), /hook settings file/);
  const pi = harnessArgs({ ...row, harness: 'pi', model: null, transcript_path: '/s/x_u-1.jsonl',
    worktree: '/w/FAC-57-telemetry', persona: 'backend-engineer' }, true);
  assert.deepStrictEqual(pi.slice(0, 2), ['--session', '/s/x_u-1.jsonl'], 'a Pi resume names its exact file');
  assert.strictEqual(pi[pi.indexOf('--name') + 1], 'FAC-57-telemetry (backend-engineer)');
  assert.deepStrictEqual(harnessArgs({ ...row, harness: 'pi' }, false).slice(0, 2), ['--session-id', 'u-1']);
  assert.ok(pi.includes('-e') && pi.includes('--thinking'));
  assert.deepStrictEqual(harnessArgs({ ...row, harness: 'codex' }, false), []);
});

// ─── Ownership ───────────────────────────────────────────────────────────────

test('only one orchestrator owns a project; a gone owner is taken over', () => {
  const t = setup();
  try {
    json(t.run(['start', '--json']));
    t.patchHerdr(s => { s.panes['w1:p9'] = { pane_id: 'w1:p9', tab_id: 'w1:t9', agent: 'claude', agent_session: { value: 'other' } }; });
    const refused = t.run(['start'], { HERDR_PANE_ID: 'w1:p9', HERDR_TAB_ID: 'w1:t9' });
    assert.strictEqual(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, /another orchestrator holds this project/);
    assert.strictEqual(t.run(['new', '--title', 'x', '--request', 'y', '--reason', 'z'], { HERDR_PANE_ID: 'w1:p9' }).status, 3);
    t.patchHerdr(s => { delete s.panes['w1:p0']; });
    assert.match(json(t.run(['start', '--json'], { HERDR_PANE_ID: 'w1:p9', HERDR_TAB_ID: 'w1:t9' })).orchestrator, /took over/);
    assert.strictEqual(t.run(['release']).status, 3, 'only the owner releases');
  } finally { t.cleanup(); }
});

for (const [name, prepare] of [
  ['no owner', () => {}],
  ['an owner that is gone', t => { ok(t.run(['start'])); t.patchHerdr(s => { delete s.panes['w1:p0']; }); }],
]) {
  test(`orchestrators starting together against ${name}: exactly one wins`, async () => {
    const t = setup();
    try {
      ok(t.run(['find'])); // create the record first, so the race is over ownership
      prepare(t);
      const panes = [1, 2, 3, 4, 5, 6].map(n => `w1:p${100 + n}`);
      t.patchHerdr(s => { for (const p of panes) s.panes[p] = { pane_id: p, tab_id: `t-${p}`, agent: 'claude', agent_session: { value: `own-${p}` } }; });
      const results = await Promise.all(panes.map(p => t.runAsync(['start'], { HERDR_PANE_ID: p, HERDR_TAB_ID: `t-${p}` })));
      assert.deepStrictEqual(results.map(r => r.status).sort(), [0, 3, 3, 3, 3, 3], results.map(r => r.stderr).join('\n'));
      const winner = panes[results.findIndex(r => r.status === 0)];
      const d = t.open();
      assert.strictEqual(store.getOwner(d).pane_id, winner);
      d.close();
      for (const p of panes.filter(p => p !== winner)) {
        assert.strictEqual(t.run(['new', '--title', 'x', '--request', 'y', '--reason', 'z'], { HERDR_PANE_ID: p }).status, 3, `${p} must not act`);
      }
    } finally { t.cleanup(); }
  });
}

test('outside Herdr the orchestrator refuses to start', () => {
  const t = setup();
  try {
    const r = t.run(['start'], { HERDR_ENV: '' });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /not inside Herdr/);
  } finally { t.cleanup(); }
});

// ─── Launch and routing ──────────────────────────────────────────────────────

test('new launches a tracked worker in its own tab, adopts the persona with its own prompt, and records the decision', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const out = json(t.run(['new', '--json', '--title', 'Fix login button', '--request', 'The login button overlaps the navbar',
      '--reason', 'no related session', '--persona', 'web-engineer', '--considered', 'none']));
    assert.strictEqual(out.session, 'S1');
    const h = t.herdrState();
    const pane = h.panes[out.pane_id];
    assert.strictEqual(pane.agent, 'claude');
    assert.ok(pane.env.includes(`ORCHESTRATOR_DB=${t.db}`) && pane.env.includes('ORCHESTRATOR_SESSION=1'));
    assert.ok(pane.env.some(e => e.startsWith('ORCHESTRATOR_NODE=')));
    assert.strictEqual(pane.label, 'Fix login button · Build');
    assert.strictEqual(out.label, pane.label);
    assert.strictEqual(pane.args[pane.args.indexOf('--name') + 1], 'S1 fix-login-button (web-engineer)');
    assert.ok(pane.args.includes('claude-opus-5-5') && pane.args.includes('medium'));
    // A multi-line paste does not run a slash command, so /brainfab goes alone, on one line, and is waited for.
    assert.match(h.prompts[0].text, /^\/brainfab web-engineer \[orchestrator S1\] Adopt this persona[^\n]*$/);
    assert.ok(h.prompts[0].wait && !h.prompts[1].wait);
    assert.match(h.prompts[1].text, /^\[orchestrator S1\] The login button overlaps/);
    const row = t.row(1);
    assert.strictEqual(row.native_session_id, pane.agent_session.value);
    assert.strictEqual(row.pending, null, 'delivered prompts are no longer held');
    const d = t.open();
    assert.deepStrictEqual(d.prepare('SELECT action, reason FROM decisions').all().map(r => ({ ...r })), [{ action: 'new', reason: 'no related session' }]);
    d.close();
  } finally { t.cleanup(); }
});

test('resume reopens the conversation by id or recorded file; a known-gone transcript restarts the same id with the full brief', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix the login page', '--reason', 'r']));
    assert.match(t.run(['resume', 'S1', '--request', 'again', '--reason', 'r']).stderr, /already running/);
    ok(t.run(['send', 'S1', '--request', 'also the footer', '--reason', 'same bug area']));
    assert.strictEqual(withoutReceipt(t.herdrState().prompts.at(-1).text), '[orchestrator S1] also the footer');
    const id = t.row(1).native_session_id;

    t.patchHerdr(s => { delete s.panes[first.pane_id]; });
    assert.match(t.run(['send', 'S1', '--request', 'x', '--reason', 'r']).stderr, /no live tab; use resume/);
    const byId = json(t.run(['resume', 'S1', '--json', '--request', 'signup too', '--reason', 'r']));
    assert.strictEqual(byId.action, 'resumed', 'an unrecorded Claude transcript is resumed by id, never assumed absent');
    assert.deepStrictEqual(t.herdrState().panes[byId.pane_id].args.slice(0, 2), ['--resume', id]);
    assert.strictEqual(withoutReceipt(t.herdrState().prompts.at(-1).text), '[orchestrator S1] signup too');

    const transcript = path.join(t.dir, `${id}.jsonl`);
    t.patchRow(1, { transcript_path: transcript }); // recorded, then deleted
    t.patchHerdr(s => { delete s.panes[byId.pane_id]; });
    const restarted = json(t.run(['resume', 'S1', '--json', '--request', 'and the reset page', '--reason', 'r']));
    assert.strictEqual(restarted.action, 'restarted');
    assert.match(restarted.why, /is gone/);
    assert.deepStrictEqual(t.herdrState().panes[restarted.pane_id].args.slice(0, 2), ['--session-id', id]);
    assert.match(t.herdrState().prompts.at(-1).text, /and the reset page[\s\S]*This continues the work of session S1/);

    fs.writeFileSync(transcript, '{}\n');
    t.patchHerdr(s => { delete s.panes[restarted.pane_id]; });
    const resumed = json(t.run(['resume', 'S1', '--json', '--request', 'and the 404 page', '--reason', 'r']));
    assert.strictEqual(resumed.action, 'resumed');
    assert.deepStrictEqual(t.herdrState().panes[resumed.pane_id].args.slice(0, 2), ['--resume', id]);
    assert.strictEqual(t.row(1).launches, 4);
  } finally { t.cleanup(); }
});

test('a failed resume changes nothing, so a retry sends the request once; held work survives', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r']));
    const id = t.row(1).native_session_id;
    const transcript = path.join(t.dir, `${id}.jsonl`);
    fs.writeFileSync(transcript, '{}\n');
    t.patchRow(1, { transcript_path: transcript, pending: JSON.stringify([{ text: '[orchestrator S1] earlier held ask', state: 'pending' }]) });
    t.patchHerdr(s => { delete s.panes[first.pane_id]; s.failStart = 'timeout'; });
    const before = t.row(1);

    const failed = t.run(['resume', 'S1', '--request', 'now the footer', '--reason', 'continuing']);
    assert.strictEqual(failed.status, 1);
    assert.match(failed.stderr, /Nothing changed[\s\S]*relaunch S1/);
    const after = t.row(1);
    for (const k of ['native_session_id', 'transcript_path', 'launches', 'pending']) assert.strictEqual(after[k], before[k], k);
    assert.strictEqual(after.pane_id, null, 'only the closed tab is cleared');
    assert.strictEqual(Object.keys(t.herdrState().panes).length, 1, 'Herdr confirmed the failed start pane disappeared');

    t.patchHerdr(s => { s.failStart = null; });
    const prompts = t.herdrState().prompts.length;
    ok(t.run(['resume', 'S1', '--request', 'now the footer', '--reason', 'continuing']));
    assert.deepStrictEqual(t.herdrState().prompts.slice(prompts).map(p => withoutReceipt(p.text)),
      ['[orchestrator S1] earlier held ask', '[orchestrator S1] now the footer']);
  } finally { t.cleanup(); }
});

test('relaunch replaces the conversation only when a worker may have started, and records the old one', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r', '--ticket', 'FAC-31']));
    const id = t.row(1).native_session_id;
    const transcript = path.join(t.dir, `${id}.jsonl`);
    fs.writeFileSync(transcript, '{}\n');
    t.patchRow(1, { transcript_path: transcript });
    ok(t.run(['report', '--summary', 'Button fixed; footer remains'], { ORCHESTRATOR_SESSION: '1' }));
    t.patchHerdr(s => { delete s.panes[first.pane_id]; });

    for (const [failure, patch] of [['agent start', s => { s.failStart = 'failed'; }], ['tab create', s => { s.failTabCreate = true; }],
      ['an incomplete tab create', s => { s.badTabCreate = true; }]]) {
      t.patchHerdr(patch);
      const r = t.run(['relaunch', 'S1', '--request', 'now the footer', '--reason', 'resume keeps failing']);
      if (failure === 'agent start') {
        assert.strictEqual(r.status, 1);
        assert.match(r.stderr, /previous conversation is still the recorded one/);
      } else {
        assertTabCreateGuidance(r, 1);
      }
      assert.strictEqual(t.row(1).native_session_id, id, failure);
      assert.strictEqual(t.row(1).transcript_path, transcript, failure);
      t.patchHerdr(s => { s.failStart = null; s.failTabCreate = false; s.badTabCreate = false; });
    }

    // herdr times out creating the tab: nothing was recorded, so nothing is claimed as kept.
    t.patchHerdr(s => { s.promptPlan = []; s.hangTabCreate = 2500; });
    const timedOut = t.run(['relaunch', 'S1', '--request', 'now the footer', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' });
    assertTabCreateGuidance(timedOut, 1);
    assert.match(timedOut.stderr, /Verify any pane left by the attempt/);
    assert.doesNotMatch(timedOut.stderr, /Its tab is kept/);
    assert.strictEqual(t.row(1).native_session_id, id);
    sleep(2000);
    t.patchHerdr(s => { s.hangTabCreate = 0; });
    const d0 = t.open();
    assert.match(store.recentEvents(d0, 1, 50).filter(e => e.kind === 'relaunch-failed').at(-1).detail, /^did not stage a replacement for previous conversation/);
    // Each attempt is its own decision, and none claims a relaunch that did not happen.
    assert.deepStrictEqual(store.recentDecisions(d0, 1, 4).map(x => x.outcome.split(':')[0]), ['failed', 'failed', 'failed', 'failed']);
    d0.close();
    assert.ok(!t.events(1).includes('relaunched'));
    assert.strictEqual(t.events(1).filter(k => k === 'relaunch-staged').length, 1, 'only the agent-start failure staged a replacement');

    const out = json(t.run(['relaunch', 'S1', '--json', '--request', 'now the footer', '--reason', 'resume keeps failing']));
    assert.strictEqual(out.action, 'relaunched');
    assert.strictEqual(out.previous, id);
    assert.notStrictEqual(t.row(1).native_session_id, id);
    assert.strictEqual(t.row(1).transcript_path, null);
    assert.match(t.herdrState().prompts.at(-1).text, /now the footer[\s\S]*ticket FAC-31[\s\S]*Button fixed; footer remains/);
    const d = t.open();
    assert.match(store.recentEvents(d, 1, 50).find(e => e.kind === 'relaunched').detail, new RegExp(`previous conversation ${id} at `));
    assert.strictEqual(store.recentDecisions(d, 1, 1)[0].outcome, 'relaunched');
    d.close();
  } finally { t.cleanup(); }
});

test('every decision records how its route ended; a refused route records none', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const outcomes = () => { const d = t.open(); try { return store.recentDecisions(d, 1, 20).map(x => `${x.action} ${x.outcome}`); } finally { d.close(); } };
    assert.deepStrictEqual(outcomes(), ['new new']);
    ok(t.run(['send', 'S1', '--request', 'also the footer', '--reason', 'r']));
    t.patchHerdr(s => { s.promptPlan = ['reject']; });
    t.run(['send', 'S1', '--request', 'then the header', '--reason', 'r']);
    ok(t.run(['deliver', 'S1']));
    t.patchHerdr(s => { s.promptPlan = ['hang:2500']; });
    t.run(['send', 'S1', '--request', 'then the banner', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' });
    sleep(2000);
    ok(t.run(['settle', 'S1', '--drop']));
    t.patchHerdr(s => { delete s.panes[first.pane_id]; s.failStart = 'failed'; });
    t.run(['resume', 'S1', '--request', 'and the logo', '--reason', 'r']);
    t.patchHerdr(s => { s.failStart = null; });
    ok(t.run(['resume', 'S1', '--request', 'and the logo', '--reason', 'retry']));
    const got = outcomes();
    assert.deepStrictEqual(got.map(x => x.split(':')[0]), ['new new', 'send sent', 'send held', 'send unknown', 'resume failed', 'resume resumed']);

    // A Pi session whose file was never recorded is refused before any decision.
    const d = t.open();
    d.prepare("UPDATE sessions SET harness = 'pi', transcript_path = NULL, pane_id = NULL, tab_id = NULL WHERE id = 1").run();
    d.close();
    t.patchHerdr(s => { s.panes = {}; });
    assert.match(t.run(['resume', 'S1', '--request', 'x', '--reason', 'r']).stderr, /never recorded/);
    assert.strictEqual(outcomes().length, got.length);

    const status = ok(t.run(['status', 'S1'])).stdout;
    assert.match(status, /decisions:\n[\s\S]*send -> unknown: [\s\S]*resume -> failed: [\s\S]*resume -> resumed/);
  } finally { t.cleanup(); }
});

test('new --from supersedes its parent only once the new session has a worker', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    t.patchHerdr(s => { s.failStart = 'failed'; });
    assert.match(t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'S1 is stale']).stderr, /no worker remains/);
    assert.strictEqual(t.row(1).status, 'open', 'a confirmed failure leaves the parent open');
    t.patchHerdr(s => { s.failStart = null; });
    ok(t.run(['resume', 'S2', '--reason', 'retry the failed start']));
    assert.strictEqual(t.row(1).status, 'superseded');
    assert.ok(t.events(1).includes('superseded'));

    ok(t.run(['reopen', 'S1']));
    ok(t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'S1 is stale']));
    assert.strictEqual(t.row(1).status, 'superseded', 'a launch that succeeds supersedes at once');

    // A launch that may have started a worker supersedes too.
    ok(t.run(['reopen', 'S1']));
    t.patchHerdr(s => { s.failStart = 'failed'; s.keepFailedPane = true; });
    assert.match(t.run(['new', '--from', 'S1', '--title', 'Site 4', '--request', 'the logo', '--reason', 'r']).stderr, /uncertain/);
    assert.strictEqual(t.row(1).status, 'superseded');
  } finally { t.cleanup(); }
});

test('a parent the user reopened stays open when its child is resumed or relaunched later', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const child = json(t.run(['new', '--json', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'S1 is stale']));
    assert.strictEqual(t.row(1).status, 'superseded');
    ok(t.run(['reopen', 'S1', '--reason', 'the user wants S1 back']));
    t.patchHerdr(s => { delete s.panes[child.pane_id]; });
    const resumed = json(t.run(['resume', 'S2', '--json', '--request', 'and the header', '--reason', 'its tab was closed']));
    t.patchHerdr(s => { delete s.panes[resumed.pane_id]; });
    ok(t.run(['relaunch', 'S2', '--request', 'and the logo', '--reason', 'stale context']));
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.events(1).filter(k => k === 'superseded').length, 1);
    ok(t.run(['send', 'S1', '--request', 'one more thing', '--reason', 'r']));
  } finally { t.cleanup(); }
});

test('an outcome that cannot be written never changes the route\'s result or its error', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const d = t.open();
    d.exec("CREATE TRIGGER no_outcome BEFORE UPDATE OF outcome ON decisions BEGIN SELECT RAISE(ABORT, 'injected'); END");
    d.close();
    const count = re => t.herdrState().prompts.filter(p => re.test(p.text)).length;

    const sent = ok(t.run(['send', 'S1', '--json', '--request', 'also the footer', '--reason', 'r']));
    assert.strictEqual(JSON.parse(sent.stdout).action, 'sent');
    assert.match(sent.stderr, /warning: the outcome of decision \d+ was not recorded \(injected\)/);
    assert.strictEqual(count(/also the footer/), 1);

    const made = JSON.parse(ok(t.run(['new', '--json', '--title', 'Docs', '--request', 'write the docs', '--reason', 'r'])).stdout);
    assert.strictEqual(made.session, 'S2');
    assert.ok(made.pane_id);
    assert.strictEqual(Object.values(t.herdrState().panes).filter(p => p.agent && p.pane_id !== 'w1:p0').length, 2, 'one worker each');

    t.patchHerdr(s => { s.promptPlan = ['reject']; });
    const held = t.run(['send', 'S1', '--request', 'then the header', '--reason', 'r']);
    assert.strictEqual(held.status, 1);
    assert.match(held.stderr, /the request is held: run deliver S1/);
    assert.strictEqual(store.pendingOf(t.row(1)).length, 1);

    t.patchHerdr(s => { s.failStart = 'failed'; s.keepFailedPane = true; });
    const uncertain = t.run(['new', '--title', 'Logo', '--request', 'the logo', '--reason', 'r']);
    assert.match(uncertain.stderr, /whether its agent started is uncertain[\s\S]*Its pane stays recorded/);
    assert.ok(t.row(3).pane_id, 'the uncertain tab stays recorded');
  } finally { t.cleanup(); }
});

test('a failure after the worker started is never a refusal: it keeps the worker, held work, and supersession', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const outcome = id => { const d = t.open(); try { return store.recentDecisions(d, id, 1)[0].outcome; } finally { d.close(); } };

    // A failed lookup after a successful start holds work without rolling back.
    t.patchHerdr(s => { s.failPaneGet = true; });
    const pi = json(t.run(['new', '--json', '--from', 'S1', '--harness', 'pi', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']));
    t.patchHerdr(s => { s.failPaneGet = false; });
    assert.strictEqual(pi.action, 'waiting');
    assert.strictEqual(pi.waiting, 'worker-unverified');
    assert.ok(t.events(2).includes('transcript-unknown'));
    assert.strictEqual(t.row(1).status, 'superseded');
    assert.strictEqual(outcome(2), 'waiting: worker-unverified');
    assert.strictEqual(t.row(2).pane_id, pi.pane_id);
    assert.strictEqual(store.pendingOf(t.row(2))[0].request, 'the footer');
    assert.strictEqual(t.herdrState().prompts.length, 1);

    // The record fails right after the agent started, before the first prompt
    // goes: the outcome says so, the brief stays held for deliver, and the
    // parent is superseded once, with the placement.
    ok(t.run(['reopen', 'S1']));
    const d = t.open();
    d.exec(`CREATE TRIGGER no_sending BEFORE UPDATE OF pending ON sessions WHEN NEW.pending LIKE '%"sending"%'
      BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    d.close();
    const r = t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'r']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /S3's worker started in pane \S+, but recording or delivering to it failed: [\s\S]*deliver S3/);
    assert.match(outcome(3), /^started-then-failed: /);
    assert.ok(t.row(3).pane_id, 'the running worker stays recorded');
    assert.ok(store.pendingOf(t.row(3)).length > 0, 'its brief is still held');
    assert.strictEqual(t.row(1).status, 'superseded');
    const workers = Object.values(t.herdrState().panes).filter(p => p.agent).length;
    const d2 = t.open();
    d2.exec('DROP TRIGGER no_sending');
    d2.close();
    ok(t.run(['deliver', 'S3']));
    assert.strictEqual(t.herdrState().prompts.filter(p => /the header/.test(p.text)).length, 1);
    assert.strictEqual(Object.values(t.herdrState().panes).filter(p => p.agent).length, workers, 'no second worker');
  } finally { t.cleanup(); }
});

// A trigger that aborts one kind of event insert, to show history never
// decides a route's result.
const failEvent = (t, kind) => {
  const d = t.open();
  d.exec(`CREATE TRIGGER no_${kind.replace(/-/g, '_')} BEFORE INSERT ON events WHEN NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
  d.close();
};

test('a relaunch whose relaunched event cannot be written still reports its result, and delivers once', () => {
  for (const [plan, expect] of [[[], 'relaunched'], [['reject'], 'waiting'], [['hang:2500'], 'waiting']]) {
    const t = setup();
    try {
      ok(t.run(['start']));
      const first = json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
      t.patchHerdr(s => { delete s.panes[first.pane_id]; });
      failEvent(t, 'relaunched');
      // The brief goes in one prompt, so the plan applies to it.
      t.patchHerdr(s => { s.promptPlan = plan.slice(); });
      const r = ok(t.run(['relaunch', 'S1', '--json', '--request', 'and the logo', '--reason', 'stale'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' }));
      const out = JSON.parse(r.stdout);
      assert.strictEqual(out.action, expect, plan.join());
      assert.ok(out.pane_id);
      assert.match(r.stderr, /warning: S1's relaunched event was not recorded \(injected\)/);
      if (plan[0] === 'reject') { assert.strictEqual(out.waiting, 'busy'); assert.match(out.note, /deliver S1/); }
      if (plan[0] === 'hang:2500') { assert.strictEqual(out.waiting, 'unknown'); assert.match(out.note, /settle S1/); sleep(2000); }
      if (!plan.length) {
        assert.strictEqual(t.herdrState().prompts.filter(p => /and the logo/.test(p.text)).length, 1);
        assert.strictEqual(t.run(['relaunch', 'S1', '--request', 'and the logo', '--reason', 'r']).status, 1, 'a retry is refused: the worker is live');
      }
    } finally { t.cleanup(); }
  }
});

test('startup bookkeeping that cannot be written keeps the worker phase, its guidance, and supersession', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const outcome = id => { const d = t.open(); try { return store.recentDecisions(d, id, 1)[0].outcome; } finally { d.close(); } };

    // A worker waiting on the user: the brief is held, and the parent superseded.
    failEvent(t, 'waiting-for-user');
    t.patchHerdr(s => { s.blockStart = true; });
    const waiting = json(t.run(['new', '--json', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']));
    t.patchHerdr(s => { s.blockStart = false; s.panes[waiting.pane_id].agent_status = 'idle'; });
    assert.strictEqual(waiting.waiting, 'user');
    assert.strictEqual(outcome(2), 'waiting: user');
    assert.strictEqual(t.row(1).status, 'superseded');
    ok(t.run(['deliver', 'S2']));
    assert.strictEqual(t.herdrState().prompts.filter(p => /the footer/.test(p.text)).length, 1);

    // A start that may have left a worker: its uncertainty guidance survives.
    ok(t.run(['reopen', 'S1']));
    failEvent(t, 'start-uncertain');
    t.patchHerdr(s => { s.failStart = 'failed'; s.keepFailedPane = true; });
    const uncertain = t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'r']);
    assert.match(uncertain.stderr, /whether its agent started is uncertain[\s\S]*Its pane stays recorded/);
    assert.match(outcome(3), /^uncertain: /);
    assert.ok(t.row(3).pane_id);
    assert.strictEqual(t.row(1).status, 'superseded');

    // A confirmed failure: the parent's supersession is undone with the launch.
    ok(t.run(['reopen', 'S1']));
    failEvent(t, 'start-failed');
    t.patchHerdr(s => { s.keepFailedPane = false; });
    const failed = t.run(['new', '--from', 'S1', '--title', 'Site 4', '--request', 'the logo', '--reason', 'r']);
    assert.match(failed.stderr, /no worker remains[\s\S]*resume S4, without --request[\s\S]*Parent S1 is open/);
    assert.match(outcome(4), /^failed: /);
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.row(4).launches, 0);
    assert.ok(t.events(1).includes('supersession-undone'));

    // An uncertain relaunch whose relaunch-failed event cannot be written.
    failEvent(t, 'relaunch-failed');
    t.patchHerdr(s => { s.keepFailedPane = true; });
    const relaunch = t.run(['relaunch', 'S4', '--request', 'the logo', '--reason', 'r']);
    assert.match(relaunch.stderr, /may have started; check it before anything else/);
    assert.match(outcome(4), /^uncertain: /);
  } finally { t.cleanup(); }
});

test('a supersession that cannot be written leaves no worker, and the retry completes it', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const d = t.open();
    d.exec(`CREATE TRIGGER no_supersede BEFORE UPDATE OF status ON sessions WHEN NEW.status = 'superseded'
      BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    d.close();
    const workers = () => Object.values(t.herdrState().panes).filter(p => p.pane_id !== 'w1:p0' && p.agent).length;
    const before = workers();
    const r = t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'S1 is stale']);
    assert.match(r.stderr, /no agent started: recording S2's new tab failed: injected[\s\S]*close only that pane manually if wanted\. Retry with resume S2, without --request/);
    assert.strictEqual(workers(), before, 'no agent started');
    assert.ok(t.herdrState().panes['w1:p2'], 'the unrecorded pane was left alone');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.row(2).pane_id, null);
    const d2 = t.open();
    d2.exec('DROP TRIGGER no_supersede');
    d2.close();
    ok(t.run(['resume', 'S2', '--reason', 'retry the failed start']));
    assert.strictEqual(t.row(1).status, 'superseded');
    assert.strictEqual(t.herdrState().prompts.filter(p => /the footer/.test(p.text)).length, 1);
  } finally { t.cleanup(); }
});

test('a parent reopened after its child started stays open through the child\'s later uncertain or started-then-failed launches', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const child = json(t.run(['new', '--json', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']));
    ok(t.run(['reopen', 'S1']));
    t.patchHerdr(s => { delete s.panes[child.pane_id]; s.failStart = 'failed'; s.keepFailedPane = true; });
    assert.match(t.run(['relaunch', 'S2', '--request', 'again', '--reason', 'r']).stderr, /may have started/);
    assert.strictEqual(t.row(1).status, 'open');
    const placed = t.row(2).pane_id;
    t.patchHerdr(s => { delete s.panes[placed]; s.failStart = null; s.keepFailedPane = false; });
    const d = t.open();
    d.exec(`CREATE TRIGGER no_sending BEFORE UPDATE OF pending ON sessions WHEN NEW.pending LIKE '%"sending"%'
      BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    d.close();
    const started = t.run(['relaunch', 'S2', '--request', 'again', '--reason', 'r']);
    assert.match(started.stderr, /S2's worker started in pane/);
    assert.ok(t.events(2).includes('relaunched'), 'the relaunch that placed a worker says so');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.events(1).filter(k => k === 'superseded').length, 1);
  } finally { t.cleanup(); }
});

test('a rolled-back first launch restores its parent even when the rollback event cannot be written', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    failEvent(t, 'supersession-undone');
    t.patchHerdr(s => { s.failStart = 'failed'; });
    const r = t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']);
    assert.match(r.stderr, /warning: S1's supersession-undone event was not recorded[\s\S]*no worker remains[\s\S]*Retry with resume S2, without --request/);
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.row(2).launches, 0);
    assert.strictEqual(t.row(2).pane_id, null);
    assert.ok(store.pendingOf(t.row(2)).length > 0, 'its brief is held');
    const d = t.open();
    assert.match(store.recentDecisions(d, 2, 1)[0].outcome, /^failed: /);
    d.close();
  } finally { t.cleanup(); }
});

test('a rolled-back first launch leaves a parent its own worker resolved meanwhile resolved', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    // S1's worker reports itself done while S2's agent is starting, then S2's start fails.
    t.patchHerdr(s => {
      s.onStart = t.workerCommand(1, 'report --summary done --resolved');
      s.failStart = 'failed';
    });
    t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']);
    t.patchHerdr(s => { s.onStart = null; s.failStart = null; });
    assert.strictEqual(t.row(1).status, 'resolved');
    assert.ok(t.row(1).resolved_at);
    assert.ok(!t.events(1).includes('supersession-undone'));
    assert.match(t.run(['send', 'S1', '--request', 'x', '--reason', 'r']).stderr, /S1 is resolved/);
    assert.strictEqual(t.row(2).launches, 0);
    assert.strictEqual(t.row(2).pane_id, null);
  } finally { t.cleanup(); }
});

test('a rolled-back first launch leaves its parent with a sibling that superseded it meanwhile', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    // While S2's agent starts, S3 is made from S1 and starts; then S2's start fails.
    t.patchHerdr(s => {
      s.onStart = `"${process.execPath}" "${CLI}" new --from S1 --title "Site 3" --request "the header" --reason r`;
      s.failStart = 'failed';
    });
    const r = t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']);
    assert.match(r.stderr, /no worker remains[\s\S]*Parent S1 stays superseded/);
    assert.ok(t.row(3).pane_id, 'S3 has a worker');
    assert.strictEqual(t.row(2).pane_id, null);
    assert.strictEqual(t.row(1).status, 'superseded', 'S3 still supersedes S1');
    assert.ok(!t.events(1).includes('supersession-undone'));
  } finally { t.cleanup(); }
});

test('a failed launch of a later sibling leaves its parent with the earlier successor, in either order', () => {
  // In sequence: S2 took over S1; S3 from S1 then fails.
  let t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    json(t.run(['new', '--json', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']));
    t.patchHerdr(s => { s.failStart = 'failed'; });
    assert.match(t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'r']).stderr, /no worker remains/);
    assert.strictEqual(t.row(1).status, 'superseded', 'S2 still supersedes S1');
    assert.match(t.run(['send', 'S1', '--request', 'x', '--reason', 'r']).stderr, /S1 is superseded/);
  } finally { t.cleanup(); }

  // Overlapping: S2 is placed; while its agent starts, S3 is placed and fails; then S2 starts.
  t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    t.patchHerdr(s => {
      s.onStart = `"${process.execPath}" "${CLI}" new --from S1 --title "Site 3" --request "the header" --reason r`;
      s.innerFailStart = 'failed';
    });
    json(t.run(['new', '--json', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']));
    assert.strictEqual(t.row(3).pane_id, null, 'S3 got no worker');
    assert.ok(t.row(2).pane_id, 'S2 did');
    assert.strictEqual(t.row(1).status, 'superseded', 'S2 still supersedes S1');
  } finally { t.cleanup(); }
});

test('a parent reopened by any route, even with its event lost, stays open when a later child fails', () => {
  for (const reopen of ['report --open', 'reopen without its event', 'resolve then report --open']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
      json(t.run(['new', '--json', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']));
      if (reopen === 'report --open') ok(t.run(['report', '--open'], t.worker(1)));
      if (reopen === 'resolve then report --open') {
        ok(t.run(['report', '--resolved'], t.worker(1)));
        ok(t.run(['report', '--open'], t.worker(1)));
      }
      if (reopen === 'reopen without its event') {
        failEvent(t, 'reopened');
        assert.match(ok(t.run(['reopen', 'S1'])).stderr, /warning: S1's reopened event was not recorded/);
      }
      assert.strictEqual(t.row(1).status, 'open', reopen);
      t.patchHerdr(s => { s.failStart = 'failed'; });
      assert.match(t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'r']).stderr, /no worker remains/);
      t.patchHerdr(s => { s.failStart = null; });
      assert.strictEqual(t.row(1).status, 'open', `${reopen}: S1 is left as it was`);
      ok(t.run(['send', 'S1', '--request', 'one more', '--reason', 'r']));
    } finally { t.cleanup(); }
  }
});

test('children that fail in turn leave their parent open: a rolled-back claim is no successor', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    t.patchHerdr(s => { s.failStart = 'failed'; });
    t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']);
    t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'r']);
    t.patchHerdr(s => { s.failStart = null; });
    assert.strictEqual(t.row(1).status, 'open');
    ok(t.run(['send', 'S1', '--request', 'one more', '--reason', 'r']));
  } finally { t.cleanup(); }

  // Overlapping, in one succession: S3 is placed and fails while S2 starts, then S2 fails too.
  const u = setup();
  try {
    ok(u.run(['start']));
    json(u.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    u.patchHerdr(s => {
      s.onStart = `"${process.execPath}" "${CLI}" new --from S1 --title "Site 3" --request "the header" --reason r`;
      s.innerFailStart = 'failed';
      s.failStart = 'failed';
    });
    assert.match(u.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']).stderr, /no worker remains/);
    u.patchHerdr(s => { s.failStart = null; });
    assert.strictEqual(u.row(2).pane_id, null);
    assert.strictEqual(u.row(3).pane_id, null);
    assert.strictEqual(u.row(1).status, 'open', 'neither rolled-back claim is a successor');
  } finally { u.cleanup(); }
});

test('a failed restore notes that the parent stays superseded only while it is', () => {
  for (const resolvedMeanwhile of [false, true]) {
    const t = setup();
    try {
      ok(t.run(['start']));
      json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
      blockClear(t);
      t.patchHerdr(s => {
        s.failStart = 'failed';
        if (resolvedMeanwhile) s.onStart = t.workerCommand(1, 'report --summary done --resolved');
      });
      const r = t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']);
      assert.match(r.stderr, /restoring the record failed/);
      assert.match(r.stderr, /including this request\. Do not send the request again/);
      assert.match(r.stderr, resolvedMeanwhile ? /Parent S1 is resolved/ : /Parent S1 stays superseded/);
    } finally { t.cleanup(); }
  }
});

test('a delivery whose activity time cannot be written still reports delivered, once', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.blockStart = true; });
    const first = json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    t.patchHerdr(s => { s.blockStart = false; s.panes[first.pane_id].agent_status = 'idle'; });
    const d = t.open();
    d.exec("CREATE TRIGGER no_activity BEFORE UPDATE OF last_active_at ON sessions BEGIN SELECT RAISE(ABORT, 'injected'); END");
    d.close();
    const r = ok(t.run(['deliver', 'S1', '--json']));
    assert.strictEqual(JSON.parse(r.stdout).action, 'delivered');
    assert.strictEqual(JSON.parse(r.stdout).pane_id, first.pane_id);
    assert.match(r.stderr, /warning: S1's activity time was not recorded \(injected\)/);
    assert.strictEqual(t.row(1).pending, null);
    assert.match(t.run(['deliver', 'S1']).stderr, /has no held prompt/);
    assert.strictEqual(t.herdrState().prompts.filter(p => /fix the login/.test(p.text)).length, 1);
  } finally { t.cleanup(); }
});

// A record that cannot be restored after its tab closed still holds that
// launch's prompts; following the retry its error names submits each once.
const blockClear = t => {
  const d = t.open();
  // Only the rollback clears the placement and lowers the launch count.
  d.exec("CREATE TRIGGER no_clear BEFORE UPDATE OF pane_id ON sessions WHEN NEW.pane_id IS NULL AND NEW.launches < OLD.launches BEGIN SELECT RAISE(ABORT, 'injected'); END");
  d.close();
};
const unblockClear = t => { const d = t.open(); d.exec('DROP TRIGGER no_clear'); d.close(); };

for (const harness of ['claude', 'pi']) {
  test(`a ${harness} first launch whose record cannot be restored names relaunch, and that sends its brief once`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      blockClear(t);
      t.patchHerdr(s => { s.failStart = 'failed'; });
      const r = t.run(['new', '--harness', harness, '--title', 'Site', '--request', 'fix the login', '--reason', 'r']);
      assert.match(r.stderr, /no worker remains[\s\S]*restoring the record failed \(injected\)[\s\S]*The attempted pane is gone[\s\S]*including this request\. Do not send the request again; relaunch S1 with a --request asking it to continue/);
      assert.doesNotMatch(r.stderr, /Its tab is kept|then resume/);
      assert.ok(t.events(1).includes('start-failed') && !t.events(1).includes('start-uncertain'), 'the history agrees with the outcome');
      const d = t.open();
      assert.match(store.recentDecisions(d, 1, 1)[0].outcome, /^failed: /);
      d.close();
      unblockClear(t);
      t.patchHerdr(s => { s.failStart = null; });
      ok(t.run(['relaunch', 'S1', '--request', 'continue where the held messages leave off', '--reason', 'retry the failed start']));
      assert.strictEqual(t.herdrState().prompts.filter(p => /fix the login/.test(p.text)).length, 1);
      assert.strictEqual(Object.values(t.herdrState().panes).filter(p => p.agent && p.pane_id !== 'w1:p0').length, 1);
    } finally { t.cleanup(); }
  });
}

test('a resume --request whose record cannot be restored names resume without --request, and the request goes once', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    // A Claude conversation whose transcript location was never recorded.
    t.patchHerdr(s => { delete s.panes[first.pane_id]; s.failStart = 'failed'; });
    blockClear(t);
    const r = t.run(['resume', 'S1', '--request', 'a unique new request', '--reason', 'its tab was closed']);
    assert.match(r.stderr, /Do not send the request again; resume S1 without --request: it delivers the held prompts/);
    assert.doesNotMatch(r.stderr, /relaunch it/, 'one route only');
    unblockClear(t);
    t.patchHerdr(s => { s.failStart = null; });
    ok(t.run(['resume', 'S1', '--reason', 'retry the failed resume']));
    assert.strictEqual(t.herdrState().prompts.filter(p => /a unique new request/.test(p.text)).length, 1);
    assert.strictEqual(t.row(1).pending, null);
  } finally { t.cleanup(); }
});

// The fake start invokes the real recorder with the staged launch environment.
function startupHook(t, id, fields, snapshotFile) {
  const script = path.join(t.dir, `startup-${crypto.randomUUID()}.js`);
  fs.writeFileSync(script, `
    const assert = require('node:assert');
    const fs = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const store = require(${JSON.stringify(path.join(SCRIPTS, 'store.js'))});
    const db = store.open(process.env.ORCHESTRATOR_DB);
    const row = store.getSession(db, ${id});
    db.close();
    const snapshotFile = ${JSON.stringify(snapshotFile)};
    if (snapshotFile) fs.writeFileSync(snapshotFile, JSON.stringify(row));
    const fields = ${JSON.stringify(fields)};
    if (!fields) process.exit(0);
    const { panes } = JSON.parse(fs.readFileSync(process.env.FAKE_HERDR_STATE, 'utf8'));
    const pane = panes[row.pane_id];
    const launchEnv = Object.fromEntries(pane.env.map(entry => entry.match(/^([^=]+)=(.*)$/s).slice(1)));
    const native = fields.nativeSessionId ?? row.native_session_id;
    const input = row.harness === 'claude' ? {
      hook_event_name: 'SessionStart', session_id: native, transcript_path: fields.transcriptPath,
    } : { kind: 'start', launch: launchEnv.ORCHESTRATOR_LAUNCH, seq: 1, ...fields, nativeSessionId: native };
    const hook = spawnSync(launchEnv.ORCHESTRATOR_NODE, [launchEnv.ORCHESTRATOR_CLI, 'hook', row.harness], {
      env: { ...process.env, ...launchEnv, HERDR_PANE_ID: pane.pane_id }, input: JSON.stringify(input),
    });
    assert.strictEqual(hook.status, 0);
  `);
  return `"${process.execPath}" "${script}"`;
}

test('SessionStart before failed resume permits rollback and the printed retry delivers R once', () => {
  for (const alreadyHeld of [false, true]) {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id: pane } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'Initial', '--reason', 'r']));
      const transcript = path.join(t.dir, 'claude.jsonl');
      fs.writeFileSync(transcript, '{}\n');
      if (alreadyHeld) t.patchRow(1, { transcript_path: transcript, pending: JSON.stringify([{ text: '[orchestrator S1] Unique R', state: 'pending' }]) });
      const before = t.row(1);
      t.patchHerdr(s => {
        delete s.panes[pane];
        s.failStart = 'failed';
        s.onStart = startupHook(t, 1, { transcriptPath: transcript });
      });
      const args = ['resume', 'S1', '--request', 'Unique R', '--reason', 'r'];
      const failed = t.run(args);
      assert.strictEqual(failed.status, 1);
      assert.match(t.outcome(1), /^failed: /);
      assert.ok(t.events(1).includes('start'), 'SessionStart committed inside agent start');
      const after = t.row(1);
      for (const key of ['pending', 'launch_token', 'launches', 'transcript_path']) assert.strictEqual(after[key], before[key], key);
      assert.strictEqual(after.pane_id, null);
      t.patchHerdr(s => { s.failStart = null; });
      if (alreadyHeld) {
        assert.match(failed.stderr, /Do not send the request again; resume S1 without --request/);
        ok(t.run(['resume', 'S1', '--reason', 'retry held request']));
      } else {
        assert.match(failed.stderr, /Nothing changed[\s\S]*Retry/);
        ok(t.run(args));
      }
      assert.strictEqual(t.herdrState().prompts.filter(p => /Unique R/.test(p.text)).length, 1);
      assert.strictEqual(t.row(1).pending, null);
    } finally { t.cleanup(); }
  }
});

test('confirmed rollback distinguishes an exact held brief from a new request sharing its first line', () => {
  const original = 'Update the docs\nOnly the API section.';
  for (const request of ['Update the docs', original]) {
    const t = setup();
    try {
      ok(t.run(['start']));
      t.patchHerdr(s => { s.failStart = 'failed'; });
      assert.strictEqual(t.run(['new', '--title', 'Docs', '--request', original, '--reason', 'r']).status, 1);
      const before = t.row(1);
      assert.strictEqual(store.pendingOf(before)[0].request, original);
      const args = ['resume', 'S1', '--request', request, '--reason', 'r'];
      const failed = t.run(args);
      assert.strictEqual(failed.status, 1);
      assert.match(t.outcome(1), /^failed: /);
      assert.strictEqual(t.row(1).pending, before.pending, 'the prior brief was restored exactly');
      t.patchHerdr(s => { s.failStart = null; });
      if (request === original) {
        assert.match(failed.stderr, /Do not send the request again; resume S1 without --request/);
        ok(t.run(['resume', 'S1', '--reason', 'follow printed held-brief retry']));
      } else {
        assert.match(failed.stderr, /Retry resume S1 with the same --request/);
        ok(t.run(args));
      }
      const texts = t.herdrState().prompts.map(p => withoutReceipt(p.text));
      assert.strictEqual(texts.filter(text => text.includes(original)).length, 1);
      assert.strictEqual(texts.filter(text => text === '[orchestrator S1] Update the docs').length, request === original ? 0 : 1);
      assert.strictEqual(texts.length, request === original ? 1 : 2);
      assert.strictEqual(t.row(1).pending, null);
    } finally { t.cleanup(); }
  }
});

test('a failed start cannot roll back an intervening conversation switch or resolve/reopen on the same token', () => {
  for (const change of ['conversation', 'status']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id: pane } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'Initial', '--reason', 'r']));
      const original = t.row(1);
      t.patchHerdr(s => {
        delete s.panes[pane];
        s.failStart = 'failed';
        s.onStart = change === 'conversation' ? startupHook(t, 1, { nativeSessionId: 'different-native' })
          : `"${process.execPath}" "${CLI}" resolve S1 && "${process.execPath}" "${CLI}" reopen S1`;
      });
      const result = t.run(['resume', 'S1', '--request', 'Unique R', '--reason', 'r']);
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /record or its owner changed[\s\S]*still holds this request; do not send it again/);
      assert.match(t.outcome(1), /^failed: /);
      const current = t.row(1);
      assert.strictEqual(current.launches, original.launches + 1);
      assert.strictEqual(current.pane_id, 'w1:p2');
      assert.strictEqual(current.status, 'open');
      assert.strictEqual(current.native_session_id, change === 'conversation' ? 'different-native' : original.native_session_id);
      assert.deepStrictEqual(store.pendingOf(current).map(e => e.text), ['[orchestrator S1] Unique R']);
      assert.strictEqual(t.herdrState().prompts.length, 1);
    } finally { t.cleanup(); }
  }
});

for (const kind of ['bare basename', 'prefixed basename', 'hook exact path', 'hook path with named observation',
  'missing identity', 'changed conversation', 'foreign observation', 'foreign observation with hook path',
  'foreign harness without identity', 'foreign harness with matching basename']) {
  test(`Pi launch preserves the hook's record and routes only a compatible worker: ${kind}`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const fromHook = path.join(t.dir, 'newer-hook.jsonl');
      const snapshotFile = path.join(t.dir, 'staged-row.json');
      const hookPath = kind.includes('hook') ? fromHook : null;
      const foreign = kind.startsWith('foreign observation');
      const wrongKind = kind.startsWith('foreign harness');
      t.patchHerdr(s => {
        s.piSessionDir = t.dir;
        s.piBareBasename = kind === 'bare basename';
        s.omitPiSession = kind === 'missing identity' || kind === 'foreign harness without identity';
        if (wrongKind) s.piObservedHarness = 'claude';
        if (foreign) s.piReportedPath = path.join(t.dir, 'other-worker.jsonl');
        if (kind === 'hook exact path') s.piReportedPath = fromHook;
        s.onStart = startupHook(t, 1, hookPath ? { transcriptPath: hookPath }
          : kind === 'changed conversation' ? { nativeSessionId: 'different-native' } : {}, snapshotFile);
      });
      const request = 'inspect\nUse only the API section';
      const launched = json(t.run(['new', '--json', '--harness', 'pi', '--persona', 'builder', '--title', 'Pi', '--request', request, '--reason', 'r']));
      const row = t.row(1);
      const pane = t.herdrState().panes[launched.pane_id];
      assert.strictEqual(row.identity_seq, 1);
      assert.strictEqual(row.pane_id, launched.pane_id);
      assert.strictEqual(row.tab_id, launched.tab_id);
      assert.strictEqual(row.transcript_path, !wrongKind && kind.endsWith('basename') ? pane.agent_session.value : hookPath);
      const { pending } = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      const [persona, brief] = JSON.parse(pending);
      assert.match(persona.text, /^\/brainfab builder /);
      assert.strictEqual(brief.request, request);
      if (foreign || wrongKind || kind === 'changed conversation') {
        assert.strictEqual(launched.action, 'waiting');
        assert.strictEqual(launched.waiting, foreign ? 'foreign-conversation' : wrongKind ? 'foreign-harness' : 'route-changed');
        if (foreign || wrongKind) assert.match(launched.note, /different (conversation|harness).*no prompts were sent.*queue is still held.*do not replay held prompts/);
        assert.deepStrictEqual(promptCalls(t), [], 'not even persona setup was submitted');
        assert.strictEqual(row.pending, pending, 'preserve the staged queue byte for byte');
      } else {
        assert.strictEqual(launched.action, 'new');
        assert.deepStrictEqual(promptCalls(t).map(call => [call[2], withoutReceipt(call[3])]), [[row.pane_id, persona.text], [row.pane_id, brief.text]]);
        assert.strictEqual(row.pending, null);
      }
      assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
    } finally { t.cleanup(); }
  });
}

const firstWorkerPane = 'w1:p1';
const paneGetEnvelope = pane => ({ id: 'cli:pane:get', result: { type: 'pane_info', pane } });
for (const [name, patch, diagnostic] of [
  ['the socket fails even though another worker is present', s => { s.failPaneGet = true; s.piObservedHarness = 'codex'; }, /socket error/],
  ['the reply is malformed', s => { s.paneGetReply = { status: 0, body: 'not JSON' }; }, /did not verify pane/],
  ['the reply names another Pi pane', s => {
    s.paneGetReply = { status: 0, body: paneGetEnvelope({ pane_id: 'w1:p9', agent: 'pi', agent_status: 'idle' }) };
  }, /did not verify pane/],
  ['Herdr confirms that the exact pane disappeared', s => {
    s.paneGetReply = { status: 1, body: { id: 'cli:pane:get', error: { code: 'pane_not_found', message: `pane ${firstWorkerPane} not found` } } };
  }, /pane is gone/],
  ['the exact pane reports no worker despite a matching transcript', s => { s.piObservedHarness = null; }, /does not report a Pi worker/],
  ['the exact pane reports an invalid worker field', s => { s.piObservedHarness = true; }, /does not report a Pi worker/],
]) {
  test(`Pi startup holds the staged queue without a first claim when ${name}`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const snapshotFile = path.join(t.dir, 'staged-row.json');
      t.patchHerdr(s => {
        patch(s);
        if (s.paneGetReply) s.paneGetReply.target = firstWorkerPane;
        s.onStart = startupHook(t, 1, null, snapshotFile);
      });
      const from = t.trace().length;
      const request = 'inspect\nUse only the API section';
      const out = json(t.run(['new', '--json', '--harness', 'pi', '--persona', 'builder', '--title', 'Pi', '--request', request, '--reason', 'r']));
      const staged = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      const [persona, brief] = store.pendingOf(staged);
      assert.match(persona.text, /^\/brainfab builder /);
      assert.strictEqual(brief.request, request);
      assert.strictEqual(out.action, 'waiting');
      assert.strictEqual(out.waiting, 'worker-unverified');
      assert.strictEqual(out.pane_id, staged.pane_id);
      assert.strictEqual(out.tab_id, staged.tab_id);
      assert.match(out.note, diagnostic);
      assert.match(out.note, /no prompts were sent.*status S1 without --ask.*verify the Pi worker in Herdr before running deliver S1/);
      assert.strictEqual(t.outcome(1), 'waiting: worker-unverified');
      assert.deepStrictEqual({ ...t.row(1) }, staged, 'no claim, rollback or placement/queue change after staging');
      assert.deepStrictEqual(t.trace().slice(from).map(call => call.slice(0, 3)), [
        ['tab', 'create', '--workspace'], ['agent', 'start', staged.agent_name], ['pane', 'get', firstWorkerPane],
      ], 'start succeeded but no prompt or other RPC followed the verification lookup');
    } finally { t.cleanup(); }
  });
}

for (const [name, state, waiting] of [
  ['post-start lookup fails', { failPaneGetFor: firstWorkerPane }, 'worker-unverified'],
  ['lookup names another Claude pane', { paneGetReply: { target: firstWorkerPane, status: 0,
    body: paneGetEnvelope({ pane_id: 'w1:p9', agent: 'claude', agent_status: 'idle' }) } }, 'worker-unverified'],
  ['the exact pane reports no worker', { claudeObservedHarness: null }, 'worker-unverified'],
  ['a different harness reports no native ID', { claudeObservedHarness: 'pi', omitClaudeSession: true }, 'foreign-harness'],
  ['the Claude worker reports a different conversation', { claudeReportedId: 'foreign-native' }, 'foreign-conversation'],
  ['the Claude worker reports no native ID', { omitClaudeSession: true }, null],
]) {
  test(`Claude startup checks the worker before the first claim: ${name}`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const snapshotFile = path.join(t.dir, 'staged-row.json');
      t.patchHerdr(s => Object.assign(s, state, { onStart: startupHook(t, 1, null, snapshotFile) }));
      const from = t.trace().length;
      const out = json(t.run(['new', '--json', '--harness', 'claude', '--persona', 'builder', '--title', 'Site',
        '--request', 'Inspect the site.\nKeep this exact scope.', '--reason', 'r']));
      const staged = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      assert.strictEqual(out.pane_id, staged.pane_id);
      assert.strictEqual(out.tab_id, staged.tab_id);
      const rpc = t.trace().slice(from).map(call => call.slice(0, 3));
      const startup = [['tab', 'create', '--workspace'], ['agent', 'start', staged.agent_name], ['pane', 'get', firstWorkerPane]];
      if (waiting) {
        assert.strictEqual(out.action, 'waiting');
        assert.strictEqual(out.waiting, waiting);
        assert.match(out.note, /Claude startup .*no prompts were sent/);
        assert.strictEqual(t.outcome(1), `waiting: ${waiting}`);
        assert.deepStrictEqual({ ...t.row(1) }, staged, 'no claim, rollback or placement/queue change after staging');
        assert.deepStrictEqual(rpc, startup, 'no prompt RPC, including persona setup');
      } else {
        assert.strictEqual(out.action, 'new');
        assert.deepStrictEqual(rpc, [...startup, ['agent', 'prompt', firstWorkerPane], ['agent', 'prompt', firstWorkerPane]]);
        assert.deepStrictEqual(promptCalls(t).map(call => withoutReceipt(call[3])), store.pendingOf(staged).map(entry => entry.text));
        assert.strictEqual(t.row(1).pending, null);
      }
    } finally { t.cleanup(); }
  });
}

test('a pane left open after its record failed is named for manual cleanup', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const d = t.open();
    d.exec(`CREATE TRIGGER no_supersede BEFORE UPDATE OF status ON sessions WHEN NEW.status = 'superseded'
      BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    d.close();
    const r = t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'the footer', '--reason', 'r']);
    assert.match(r.stderr, /no agent started[\s\S]*new pane was left open[\s\S]*Verify pane w1:p2 in Herdr and close only that pane manually if wanted\. Retry with resume S2/);
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
    assert.doesNotMatch(r.stderr, /timed out/);
  } finally { t.cleanup(); }
});

test('a launch waiting on the user records which wait', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.blockStart = true; });
    assert.strictEqual(json(t.run(['new', '--json', '--title', 'New folder', '--request', 'x', '--reason', 'r'])).waiting, 'user');
    const d = t.open();
    assert.strictEqual(store.recentDecisions(d, 1, 1)[0].outcome, 'waiting: user');
    d.close();
  } finally { t.cleanup(); }
});

test('prompts show in the order they were typed, whatever order their writers commit in', () => {
  const t = setup();
  try {
    const d = t.open();
    const id = store.createSession(d, { title: 'pi', intent: 'i', harness: 'pi', cwd: t.dir });
    const typed = Date.now() - 60000;
    store.recordHookEvent(d, id, { kind: 'prompt', text: 'second', at: new Date(typed + 5).toISOString(), seq: 3 });
    store.recordHookEvent(d, id, { kind: 'prompt', text: 'first', at: new Date(typed).toISOString(), seq: 2 });
    store.recordHookEvent(d, id, { kind: 'prompt', text: 'third', at: new Date(typed + 5).toISOString(), seq: 4 });
    store.recordHookEvent(d, id, { kind: 'prompt', text: 'no stamp' });
    assert.deepStrictEqual(store.recentPrompts(d, id, 10).map(p => p.text), ['first', 'second', 'third', 'no stamp']);
    d.close();
  } finally { t.cleanup(); }
});

test('a version-1 record is migrated on open and keeps its rows', () => {
  const t = setup();
  try {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(t.db), { recursive: true });
    const old = new DatabaseSync(t.db);
    old.exec(store.MIGRATIONS[1]);
    old.exec('PRAGMA user_version = 1');
    old.prepare("INSERT INTO sessions (title, intent, harness, cwd, started_at, last_active_at) VALUES ('t', 'i', 'claude', '/x', 'a', 'a')").run();
    old.prepare("INSERT INTO decisions (at, request, action, session_id, reason) VALUES ('a', 'r', 'new', 1, 'why')").run();
    old.prepare("INSERT INTO prompts (session_id, at, source, text) VALUES (1, 'a', 'direct', 'hello')").run();
    old.close();
    const d = t.open();
    try {
      assert.strictEqual(d.prepare('PRAGMA user_version').get().user_version, store.SCHEMA_VERSION);
      assert.strictEqual(store.recentPrompts(d, 1, 5)[0].text, 'hello');
      const [decision] = store.recentDecisions(d, 1, 5);
      assert.strictEqual(decision.outcome, null);
      store.setOutcome(d, decision.id, 'new');
      assert.strictEqual(store.recentDecisions(d, 1, 5)[0].outcome, 'new');
      store.updateSession(d, 1, { worktree: '/w/FAC-1-x' });
      assert.strictEqual(store.getSession(d, 1).worktree, '/w/FAC-1-x');
    } finally { d.close(); }
  } finally { t.cleanup(); }
});

test('a Pi resume opens its exact recorded file even when the session directory moves', () => {
  const t = setup();
  try {
    const sessions = path.join(t.dir, 'pi-sessions');
    fs.mkdirSync(sessions);
    t.patchHerdr(s => { s.piSessionDir = sessions; });
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Queue work', '--request', 'build the queue', '--reason', 'r', '--harness', 'pi',
      '--ticket', 'FAC-57', '--persona', 'backend-engineer']));
    assert.strictEqual(first.label, 'FAC-57 · Queue work · Build');
    const row = t.row(1);
    assert.match(row.transcript_path, new RegExp(`${row.native_session_id}\\.jsonl$`), 'the session file is recorded at launch');
    assert.match(t.run(['resume', 'S1', '--request', 'x', '--reason', 'r']).stderr, /already running/, 'a path-form session is live');
    fs.writeFileSync(row.transcript_path, '{}\n');

    t.patchHerdr(s => { delete s.panes[first.pane_id]; s.piSessionDir = path.join(t.dir, 'moved'); });
    const resumed = json(t.run(['resume', 'S1', '--json', '--request', 'add retries', '--reason', 'r']));
    assert.strictEqual(resumed.action, 'resumed');
    const pane = t.herdrState().panes[resumed.pane_id];
    assert.deepStrictEqual(pane.args.slice(0, 2), ['--session', row.transcript_path], 'the exact file, wherever Pi now keeps new sessions');
    assert.strictEqual(pane.label, first.label);
    assert.strictEqual(pane.args[pane.args.indexOf('--name') + 1], 'FAC-57 S1 queue-work (backend-engineer)');
    assert.strictEqual(withoutReceipt(t.herdrState().prompts.at(-1).text), '[orchestrator S1] add retries');
  } finally { t.cleanup(); }
});

for (const source of ['hook', 'Herdr fallback']) {
  test(`a same-ID Pi restart records the replacement path via ${source} and delivers its brief once`, () => {
    const t = setup();
    try {
      t.patchHerdr(s => { s.piSessionDir = t.dir; });
      ok(t.run(['start']));
      const first = json(t.run(['new', '--json', '--harness', 'pi', '--persona', 'scout', '--title', 'Queue work', '--request', 'build the queue', '--reason', 'r']));
      const { native_session_id: id, transcript_path: previous } = t.row(1);
      fs.writeFileSync(previous, '{}\n');
      fs.rmSync(previous);
      const replacement = path.join(t.dir, `replacement_${id}.jsonl`);
      t.patchHerdr(s => {
        delete s.panes[first.pane_id];
        s.piReportedPath = replacement;
        if (source === 'hook') s.onStart = startupHook(t, 1, { transcriptPath: replacement });
      });
      const restarted = json(t.run(['resume', 'S1', '--json', '--request', 'add backoff', '--reason', 'r']));
      assert.strictEqual(restarted.action, 'restarted');
      assert.deepStrictEqual(t.herdrState().panes[restarted.pane_id].args.slice(0, 2), ['--session-id', id]);
      assert.strictEqual(t.row(1).identity_seq, source === 'hook' ? 1 : 0);
      assert.strictEqual(t.row(1).transcript_path, replacement);
      assert.strictEqual(t.row(1).pending, null);
      const prompts = t.herdrState().prompts.filter(p => p.pane === restarted.pane_id);
      assert.strictEqual(prompts.length, 2, 'persona and brief were delivered without manual deliver');
      assert.match(prompts[0].text, /^\/brainfab scout/);
      assert.match(withoutReceipt(prompts[1].text), /^\[orchestrator S1\] add backoff[\s\S]*report --summary[\s\S]*This continues the work of session S1/);

      fs.writeFileSync(replacement, '{}\n');
      t.patchHerdr(s => { delete s.panes[restarted.pane_id]; delete s.piReportedPath; });
      const resumed = json(t.run(['resume', 'S1', '--json', '--request', 'add a test', '--reason', 'r']));
      assert.strictEqual(resumed.action, 'resumed');
      assert.deepStrictEqual(t.herdrState().panes[resumed.pane_id].args.slice(0, 2), ['--session', replacement]);
      assert.strictEqual(withoutReceipt(t.herdrState().prompts.at(-1).text), '[orchestrator S1] add a test');
      assert.strictEqual(t.herdrState().prompts.filter(p => p.text.includes('add backoff')).length, 1);
    } finally { t.cleanup(); }
  });
}

test('a failed same-ID Pi restart restores the deleted path and prior queue after its startup hook', () => {
  const t = setup();
  try {
    t.patchHerdr(s => { s.piSessionDir = t.dir; });
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--harness', 'pi', '--title', 'Site', '--request', 'Initial', '--reason', 'r']));
    t.patchRow(1, { pending: JSON.stringify([held('[orchestrator S1] Previously held')]) });
    const before = t.row(1);
    fs.writeFileSync(before.transcript_path, '{}\n');
    fs.rmSync(before.transcript_path);
    t.patchHerdr(s => {
      delete s.panes[first.pane_id];
      s.failStart = 'failed';
      s.onStart = startupHook(t, 1, { transcriptPath: path.join(t.dir, `replacement_${before.native_session_id}.jsonl`) });
    });

    const failed = t.run(['resume', 'S1', '--request', 'Unique restart request', '--reason', 'r']);
    assert.strictEqual(failed.status, 1);
    assert.match(failed.stderr, /Nothing changed: its conversation and held prompts are as they were/);
    assert.ok(t.events(1).includes('start'), 'the replacement hook committed inside agent start');
    assert.deepStrictEqual(Object.keys(t.herdrState().panes), ['w1:p0'], 'the attempted pane is gone');
    const after = t.row(1);
    for (const key of ['native_session_id', 'transcript_path', 'launch_token', 'launch_pane_id', 'launches', 'identity_seq', 'pending']) {
      assert.strictEqual(after[key], before[key], key);
    }
    assert.strictEqual(after.pane_id, null);
    assert.strictEqual(t.herdrState().prompts.length, 1, 'no new prompt was submitted');
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
  } finally { t.cleanup(); }
});

function missingClaudeTranscript(t) {
  ok(t.run(['start']));
  const previous = path.join(t.dir, 'previous.jsonl');
  fs.writeFileSync(previous, '{}\n');
  t.patchHerdr(s => { s.onStart = startupHook(t, 1, { transcriptPath: previous }); });
  const first = json(t.run(['new', '--json', '--harness', 'claude', '--persona', 'scout', '--title', 'Site', '--request', 'Initial', '--reason', 'r']));
  assert.strictEqual(t.row(1).transcript_path, previous);
  fs.rmSync(previous);
  t.patchHerdr(s => { delete s.panes[first.pane_id]; });
  ok(t.run(['reconcile']));
  const replacement = path.join(t.dir, 'replacement.jsonl');
  fs.writeFileSync(replacement, '{}\n');
  const snapshot = path.join(t.dir, 'restart-staged.json');
  const start = startupHook(t, 1, { transcriptPath: replacement }, snapshot);
  const replaceAndBack = [path.join(t.dir, 'other.jsonl'), replacement]
    .map(transcriptPath => startupHook(t, 1, { transcriptPath })).join(' && ');
  return { replacement, start, replaceAndBack, staged: () => JSON.parse(fs.readFileSync(snapshot, 'utf8')) };
}

for (const superseded of [false, true]) {
  test(`a same-ID Claude restart ${superseded ? 'holds the brief after a path ABA during persona delivery' : 'records its new path and delivers persona then brief once'}`, () => {
    const t = setup();
    try {
      const { replacement, start, replaceAndBack, staged } = missingClaudeTranscript(t);
      const id = t.row(1).native_session_id;
      const from = t.trace().length;
      t.patchHerdr(s => {
        s.onStart = start;
        if (superseded) s.onPromptWait = replaceAndBack;
      });
      const out = json(t.run(['resume', 'S1', '--json', '--request', 'Unique restart request', '--reason', 'r']));
      const stage = staged();
      const row = t.row(1);
      assert.strictEqual(stage.transcript_path, null, 'startup must see an empty path slot');
      assert.strictEqual(row.transcript_path, replacement);
      assert.strictEqual(row.native_session_id, id);
      assert.strictEqual(row.routing_rev, stage.routing_rev + (superseded ? 2 : 0));
      assert.deepStrictEqual(t.herdrState().panes[out.pane_id].args.slice(0, 2), ['--session-id', id]);
      const [persona, brief] = store.pendingOf(stage);
      assert.match(persona.text, /^\/brainfab scout/);
      assert.strictEqual(brief.request, 'Unique restart request');
      const calls = t.trace().slice(from);
      assert.deepStrictEqual(calls.filter(([, verb]) => verb === 'prompt').map(([, , pane, text]) => [pane, withoutReceipt(text)]),
        (superseded ? [persona] : [persona, brief]).map(entry => [out.pane_id, entry.text]));
      assert.ok(calls.every(([, verb]) => verb !== 'close'));
      assert.strictEqual(out.action, superseded ? 'waiting' : 'restarted');
      if (superseded) {
        assert.strictEqual(out.waiting, 'route-changed');
        assert.deepStrictEqual(store.pendingOf(row), [brief], 'the stale launch cannot claim the brief');
        assert.strictEqual(row.pending_rev, stage.pending_rev + 2, 'only the persona claim was opened and settled');
      } else {
        assert.strictEqual(row.pending, null);
      }
    } finally { t.cleanup(); }
  });
}

for (const outcome of ['confirmed missing', 'path ABA', 'unverified absence']) {
  test(`a failed same-ID Claude restart after SessionStart: ${outcome}`, () => {
    const t = setup();
    try {
      const { replacement, start, replaceAndBack, staged } = missingClaudeTranscript(t);
      const priorMessage = '[orchestrator S1] Previously held';
      t.patchRow(1, { pending: JSON.stringify([held(priorMessage)]) });
      const before = t.row(1);
      const from = t.trace().length;
      const request = 'Unique restart request';
      const args = ['resume', 'S1', '--json', '--request', request, '--reason', 'r'];
      t.patchHerdr(s => {
        s.failStart = 'failed';
        s.onStart = outcome === 'path ABA' ? `${start} && ${replaceAndBack}` : start;
        if (outcome === 'unverified absence') s.failPaneGetFor = 'w1:p2';
      });
      const failed = t.run(args);
      const stage = staged();
      const after = t.row(1);
      assert.strictEqual(failed.status, 1);
      assert.strictEqual(stage.transcript_path, null);
      assert.deepStrictEqual(Object.keys(t.herdrState().panes), ['w1:p0'], 'fake start removed the attempted worker pane');
      assert.deepStrictEqual(t.trace().at(-1), ['pane', 'get', stage.pane_id], 'only an exact lookup can authorize restore');
      assert.ok(t.trace().slice(from).every(([, verb]) => verb !== 'prompt' && verb !== 'close'));

      if (outcome !== 'confirmed missing') {
        assert.match(failed.stderr, outcome === 'path ABA' ? /routing record or its owner changed/ : /was not confirmed gone/);
        assert.doesNotMatch(failed.stderr, /Nothing changed|Retry resume/);
        for (const key of ['native_session_id', 'launch_token', 'launches', 'pane_id', 'tab_id', 'pending', 'pending_rev']) {
          assert.strictEqual(after[key], stage[key], key);
        }
        assert.strictEqual(after.transcript_path, replacement);
        assert.strictEqual(after.routing_rev, stage.routing_rev + (outcome === 'path ABA' ? 2 : 0));
        return;
      }

      assert.match(failed.stderr, /Nothing changed[\s\S]*Retry resume S1 with the same --request/);
      assert.strictEqual(t.events(1).filter(kind => kind === 'start').length, 2, 'the recorder ran during the failed start');
      for (const key of ['native_session_id', 'transcript_path', 'launch_token', 'launch_pane_id', 'launches', 'identity_seq',
        'pending', 'pane_id', 'tab_id', 'agent_name']) {
        assert.strictEqual(after[key], before[key], key);
      }
      t.patchHerdr(s => { s.failStart = null; s.onStart = start; });
      const retry = json(t.run(args));
      assert.strictEqual(retry.action, 'restarted');
      const retried = t.row(1);
      assert.notStrictEqual(retried.launch_token, stage.launch_token, 'the failed attempt token cannot authorize its retry');
      assert.strictEqual(retried.launches, before.launches + 1);
      assert.strictEqual(retried.transcript_path, replacement);
      assert.strictEqual(retried.pending, null);
      const calls = t.trace().slice(from).filter(([, verb]) => verb === 'prompt');
      assert.strictEqual(calls.length, 2, 'one persona prompt and one brief on retry');
      const texts = calls.map(call => withoutReceipt(call[3])).join('\n');
      for (const text of [request, priorMessage]) assert.strictEqual(texts.split(text).length - 1, 1, text);
    } finally { t.cleanup(); }
  });
}

test('a tab waiting on the user keeps its brief held; a failed start keeps it for the retry', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.blockStart = true; });
    const out = json(t.run(['new', '--json', '--title', 'New folder', '--request', 'build the importer', '--reason', 'r']));
    assert.strictEqual(out.action, 'waiting');
    assert.match(out.note, /trust or login prompt[\s\S]*deliver S1/);
    assert.ok(t.herdrState().panes[out.pane_id], 'the tab is kept for the user to answer');
    assert.strictEqual(t.herdrState().prompts.length, 0, 'nothing is typed into a prompt the user must answer');
    assert.match(t.run(['send', 'S1', '--request', 'x', '--reason', 'r']).stderr, /still holds prompts/);
    assert.match(t.run(['deliver', 'S1']).stderr, /is blocked/);

    // The user closed the waiting tab: its conversation was never written.
    t.patchHerdr(s => { delete s.panes[out.pane_id]; s.blockStart = false; s.failStart = 'failed'; });
    assert.match(t.run(['resume', 'S1', '--request', 'continue', '--reason', 'r']).stderr, /never recorded[\s\S]*relaunch/);
    t.patchHerdr(s => { s.failStart = null; });
    json(t.run(['relaunch', 'S1', '--json', '--request', 'continue', '--reason', 'its conversation was never written']));
    assert.match(t.herdrState().prompts.at(-1).text, /continue[\s\S]*never reached a worker[\s\S]*build the importer/);
    assert.strictEqual(t.row(1).pending, null);

    t.patchHerdr(s => { s.failStart = 'failed'; });
    const failed = t.run(['new', '--title', 'Another', '--request', 'write the exporter', '--reason', 'r']);
    assert.match(failed.stderr, /brief held, but no worker remains[\s\S]*resume S2, without --request/);
    t.patchHerdr(s => { s.failStart = null; });
    const started = json(t.run(['resume', 'S2', '--json', '--reason', 'retry the failed start']));
    assert.strictEqual(started.action, 'started');
    assert.match(t.herdrState().prompts.at(-1).text, /^\[orchestrator S2\] write the exporter/);
    assert.strictEqual(t.herdrState().prompts.filter(p => /write the exporter/.test(p.text)).length, 1);

    // herdr times out creating the tab: no agent start ran, so none is called uncertain.
    t.patchHerdr(s => { s.hangTabCreate = 2500; s.hangLeavesTab = true; });
    const timedOut = t.run(['new', '--title', 'Third', '--request', 'write the docs', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' });
    assertTabCreateGuidance(timedOut, 3);
    assert.match(timedOut.stderr, /S3 is recorded[\s\S]*Verify any pane left by the attempt/);
    assert.doesNotMatch(timedOut.stderr, /uncertain|brief held|Its tab is kept/);
    sleep(2000);
    t.patchHerdr(s => { s.hangTabCreate = 0; s.hangLeavesTab = false; });
    const orphan = Object.values(t.herdrState().panes).find(p => !p.agent && !p.env.length);
    assert.ok(orphan, 'the timed-out create left an empty tab');
    assert.strictEqual(t.row(3).pane_id, null, 'the empty tab is never recorded');
    const retried = json(t.run(['resume', 'S3', '--json', '--reason', 'retry the timed-out start']));
    assert.strictEqual(retried.action, 'started');
    assert.notStrictEqual(retried.pane_id, orphan.pane_id);
    assert.ok(t.herdrState().panes[orphan.pane_id], 'resume neither uses nor closes a tab it never recorded');
    assert.strictEqual(t.herdrState().prompts.filter(p => /write the docs/.test(p.text)).length, 1);
    assert.ok(t.herdrState().prompts.every(p => p.pane !== orphan.pane_id));
  } finally { t.cleanup(); }
});

test('an interrupted send is unknown: nothing resends or drops it until it is settled', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.promptPlan = ['hang:4000']; });
    const killed = t.run(['new', '--title', 'Slow', '--request', 'audit the API', '--reason', 'r', '--persona', 'scout'], {}, undefined, { timeout: 1500 });
    assert.notStrictEqual(killed.status, 0, 'the CLI was killed mid-wait');
    assert.deepStrictEqual(store.pendingOf(t.row(1)).map(e => e.state), ['unknown', 'pending']);
    sleep(3000); // let the fake's hung prompt finish
    assert.match(t.run(['deliver', 'S1']).stderr, /delivery is unknown[\s\S]*settle S1/);
    const tab = t.row(1);
    t.patchHerdr(s => { delete s.panes[tab.pane_id]; });
    assert.match(t.run(['resume', 'S1', '--request', 'x', '--reason', 'r']).stderr, /delivery is unknown/, 'resume does not replay it');
    assert.match(t.run(['relaunch', 'S1', '--request', 'x', '--reason', 'r']).stderr, /delivery is unknown/, 'nor relaunch');
    assert.strictEqual(t.herdrState().prompts.filter(p => p.text.startsWith('/brainfab')).length, 1);

    ok(t.run(['settle', 'S1', '--drop']));
    json(t.run(['resume', 'S1', '--json', '--reason', 'deliver the held brief']));
    const texts = t.herdrState().prompts.map(p => p.text);
    assert.strictEqual(texts.filter(x => x.startsWith('/brainfab')).length, 1);
    assert.match(texts.at(-1), /^\[orchestrator S1\] audit the API/);
  } finally { t.cleanup(); }
});

test('send holds its request: an uncertain send is unknown and blocks a retry; a refused one stays held', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    json(t.run(['new', '--json', '--title', 'Deploy', '--request', 'prepare', '--reason', 'r']));
    t.patchHerdr(s => { s.promptPlan = ['hang:2500']; });
    const r = t.run(['send', 'S1', '--request', 'deploy the change', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /may or may not have arrived[\s\S]*settle S1/);
    sleep(2000);
    assert.match(t.run(['send', 'S1', '--request', 'deploy the change', '--reason', 'r']).stderr, /delivery is unknown/);
    assert.strictEqual(t.herdrState().prompts.filter(p => /deploy the change/.test(p.text)).length, 1, 'no second deploy');
    ok(t.run(['settle', 'S1', '--drop']));

    t.patchHerdr(s => { s.promptPlan = ['reject']; });
    assert.match(t.run(['send', 'S1', '--request', 'then tag it', '--reason', 'r']).stderr, /the request is held: run deliver S1/);
    ok(t.run(['deliver', 'S1']));
    assert.strictEqual(t.herdrState().prompts.filter(p => /then tag it/.test(p.text)).length, 1);
    ok(t.run(['send', 'S1', '--request', 'and announce it', '--reason', 'r']));
    assert.strictEqual(t.row(1).pending, null);
  } finally { t.cleanup(); }
});

test('a send refused before writing keeps nothing; each route SKILL.md names submits it once', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Site', '--request', 'fix the login', '--reason', 'r']));
    const count = re => t.herdrState().prompts.filter(p => re.test(p.text)).length;

    // No live tab: resume --request carries the request.
    t.patchHerdr(s => { delete s.panes[first.pane_id]; });
    assert.match(t.run(['send', 'S1', '--request', 'also the footer', '--reason', 'r']).stderr, /no live tab; use resume S1 --request with this request[\s\S]*nothing was kept/);
    assert.strictEqual(t.row(1).pending, null);
    ok(t.run(['resume', 'S1', '--request', 'also the footer', '--reason', 'its tab was closed']));
    assert.strictEqual(count(/also the footer/), 1);

    // Still holds a prompt: deliver the older one, then send the new request.
    t.patchHerdr(s => { s.promptPlan = ['reject']; });
    assert.match(t.run(['send', 'S1', '--request', 'then the header', '--reason', 'r']).stderr, /the request is held/);
    assert.match(t.run(['send', 'S1', '--request', 'and the sidebar', '--reason', 'r']).stderr, /still holds prompts/);
    assert.deepStrictEqual(store.pendingOf(t.row(1)).map(e => e.text), ['[orchestrator S1] then the header']);
    ok(t.run(['deliver', 'S1']));
    ok(t.run(['send', 'S1', '--request', 'and the sidebar', '--reason', 'r']));
    assert.strictEqual(count(/then the header/), 1);
    assert.strictEqual(count(/and the sidebar/), 1);

    // Holds a prompt of unknown delivery that never arrived: settle --resend holds it again, so deliver, then send.
    t.patchHerdr(s => { s.promptPlan = ['lost:2500']; });
    assert.match(t.run(['send', 'S1', '--request', 'then the banner', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' }).stderr, /may or may not have arrived/);
    sleep(2000);
    assert.strictEqual(count(/then the banner/), 0, 'it never reached the worker');
    assert.match(t.run(['send', 'S1', '--request', 'and the logo', '--reason', 'r']).stderr, /delivery is unknown/);
    assert.match(t.run(['settle', 'S1', '--resend']).stdout, /held to resend: run deliver S1/);
    assert.match(t.run(['send', 'S1', '--request', 'and the logo', '--reason', 'r']).stderr, /still holds prompts/);
    ok(t.run(['deliver', 'S1']));
    ok(t.run(['send', 'S1', '--request', 'and the logo', '--reason', 'r']));
    assert.strictEqual(count(/then the banner/), 1);
    assert.strictEqual(count(/and the logo/), 1);
    assert.strictEqual(t.row(1).pending, null);

    // One that did arrive: settle --drop, then send.
    t.patchHerdr(s => { s.promptPlan = ['hang:2500']; });
    t.run(['send', 'S1', '--request', 'then the menu', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' });
    sleep(2000);
    assert.strictEqual(count(/then the menu/), 1, 'it reached the worker');
    assert.match(t.run(['send', 'S1', '--request', 'and the colours', '--reason', 'r']).stderr, /delivery is unknown/);
    ok(t.run(['settle', 'S1', '--drop']));
    ok(t.run(['send', 'S1', '--request', 'and the colours', '--reason', 'r']));
    assert.strictEqual(count(/then the menu/), 1);
    assert.strictEqual(count(/and the colours/), 1);

    // Its agent exited (no live worker, its tab still open): the resume the send
    // refusal names is refused until the unknown prompt is settled, and changes
    // nothing; settle, then resume --request carries the held prompt and the request.
    t.patchHerdr(s => { s.promptPlan = ['lost:2500']; });
    t.run(['send', 'S1', '--request', 'then the icons', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' });
    sleep(2000);
    // The worker's agent exited but its tab is still open: no live worker, a tab the user may check.
    const worker = t.row(1).pane_id;
    t.patchHerdr(s => { s.panes[worker].agent = null; });
    assert.match(t.run(['send', 'S1', '--request', 'and the fonts', '--reason', 'r']).stderr, /no live tab/);
    const decisions = () => { const d = t.open(); try { return d.prepare('SELECT COUNT(*) AS n FROM decisions').get().n; } finally { d.close(); } };
    const before = { row: t.row(1), events: t.events(1), decisions: decisions() };
    assert.match(t.run(['resume', 'S1', '--request', 'and the fonts', '--reason', 'r']).stderr, /delivery is unknown/);
    assert.deepStrictEqual({ row: t.row(1), events: t.events(1), decisions: decisions() }, before, 'the refused resume changed nothing');
    assert.ok(t.herdrState().panes[worker], 'nor closed the tab the user is told to check');
    assert.strictEqual(count(/and the fonts/), 0);
    assert.match(t.run(['settle', 'S1', '--resend']).stdout, /or resume S1 if its tab is gone \(with --request if a new request is waiting\)/);
    assert.match(t.run(['resume', 'S1', '--request', 'and the fonts', '--reason', 'its agent exited']).stderr, /close only its pane manually/);
    t.patchHerdr(s => { delete s.panes[worker]; }); // manual closure
    ok(t.run(['resume', 'S1', '--request', 'and the fonts', '--reason', 'its pane is gone']));
    assert.strictEqual(count(/then the icons/), 1);
    assert.strictEqual(count(/and the fonts/), 1);
    assert.strictEqual(t.row(1).pending, null);

    // Not open: new --from carries the request to a new session.
    ok(t.run(['resolve', 'S1']));
    assert.match(t.run(['send', 'S1', '--request', 'one more page', '--reason', 'r']).stderr, /resolved; start a new session with --from S1/);
    ok(t.run(['new', '--from', 'S1', '--title', 'Site 2', '--request', 'one more page', '--reason', 'S1 is resolved']));
    assert.strictEqual(count(/one more page/), 1);
  } finally { t.cleanup(); }
});

test('a local herdr timeout leaves the prompt unknown, and settle --resend sends it again', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.promptPlan = ['hang:2500']; });
    const out = json(t.run(['new', '--json', '--title', 'Slow', '--request', 'audit the API', '--reason', 'r'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1000' }));
    assert.strictEqual(out.action, 'waiting');
    assert.match(out.note, /may or may not have reached the worker/);
    sleep(2000);
    assert.deepStrictEqual(store.pendingOf(t.row(1)).map(e => e.state), ['unknown']);
    assert.match(t.run(['settle', 'S1']).stderr, /exactly one of --resend or --drop/);
    ok(t.run(['settle', 'S1', '--resend']));
    ok(t.run(['deliver', 'S1']));
    assert.strictEqual(t.herdrState().prompts.filter(p => /audit the API/.test(p.text)).length, 2);
    assert.strictEqual(t.row(1).pending, null);
  } finally { t.cleanup(); }
});

for (const waitFailure of ['stall', 'timeout']) {
  test(`a persona prompt with Herdr ${waitFailure} is not resent; a rejected work prompt stays held`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      t.patchHerdr(s => { s.promptPlan = [waitFailure]; });
      const out = json(t.run(['new', '--json', '--title', 'Slow', '--request', 'go', '--reason', 'r', '--persona', 'scout']));
      assert.strictEqual(out.action, 'waiting');
      assert.match(out.note, /still held/);
      t.patchHerdr(s => { s.promptPlan = ['reject']; });
      assert.match(t.run(['deliver', 'S1']).stderr, /1 prompt\(s\) still held/);
      ok(t.run(['deliver', 'S1']));
      const texts = t.herdrState().prompts.map(p => p.text);
      assert.strictEqual(texts.length, 2);
      assert.match(texts[1], /^\[orchestrator S1\] go/);
    } finally { t.cleanup(); }
  });
}

test('late metadata leaves a user-renamed live tab alone and labels the next tab created', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Metrics', '--request', 'start', '--reason', 'r', '--persona', 'backend-engineer']));
    assert.strictEqual(first.label, 'Metrics · Build');
    const native = t.row(1).native_session_id;
    t.patchHerdr(s => { Object.assign(s.panes[first.pane_id], { label: 'My metrics tab', agent_status: 'working' }); });
    const calls = t.herdrState().calls;
    ok(t.run(['report', '--ticket', 'FAC-57', '--title', 'Telemetry'], { ORCHESTRATOR_SESSION: '1' }));
    assert.strictEqual(t.row(1).ticket, 'FAC-57');
    assert.strictEqual(t.row(1).title, 'Telemetry');
    for (const verb of ['resume', 'relaunch']) {
      assert.match(t.run([verb, 'S1', '--request', 'more', '--reason', 'r']).stderr, /already running/);
    }
    assert.deepStrictEqual(t.herdrState().calls, calls, 'no rename, close, or replacement');
    assert.strictEqual(t.herdrState().panes[first.pane_id].label, 'My metrics tab');

    t.patchHerdr(s => { delete s.panes[first.pane_id]; }); // manually closed
    const resumed = json(t.run(['resume', 'S1', '--json', '--request', 'more', '--reason', 'r']));
    const pane = t.herdrState().panes[resumed.pane_id];
    const create = t.herdrState().calls.filter(c => c[0] === 'tab' && c[1] === 'create').at(-1);
    const flag = create.indexOf('--label');
    assert.deepStrictEqual(create.slice(flag, flag + 2), ['--label', 'FAC-57 · Telemetry · Build']);
    assert.strictEqual(resumed.label, 'FAC-57 · Telemetry · Build');
    assert.strictEqual(pane.label, resumed.label);
    assert.deepStrictEqual(pane.args.slice(0, 2), ['--resume', native]);
    assert.strictEqual(pane.args[pane.args.indexOf('--name') + 1], 'FAC-57 S1 telemetry (backend-engineer)');
  } finally { t.cleanup(); }
});

test('a failed start keeps its earlier pane recorded until the user closes it', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.failStart = 'failed'; s.keepFailedPane = true; });
    const r = t.run(['new', '--title', 'Flaky', '--request', 'go', '--reason', 'r']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /uncertain[\s\S]*pane stays recorded[\s\S]*close only its pane manually/);
    const kept = t.row(1);
    assert.ok(kept.pane_id && t.herdrState().panes[kept.pane_id], 'the orphan is recorded, not forgotten');
    // The uncertain start did write its conversation; this test is about the leftover tab.
    t.patchHerdr(s => { s.failStart = null; s.anyResume = true; });
    for (const verb of ['resume', 'relaunch']) {
      assert.match(t.run([verb, 'S1', '--request', 'retry', '--reason', 'r']).stderr, /close only its pane manually/);
      assert.deepStrictEqual(t.row(1), kept);
    }
    assert.strictEqual(Object.keys(t.herdrState().panes).length, 2, 'no second worker');
    t.patchHerdr(s => { delete s.panes[kept.pane_id]; }); // manual closure
    ok(t.run(['resume', 'S1', '--reason', 'r']));
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
    assert.strictEqual(t.herdrState().prompts.filter(p => /^\[orchestrator S1\] go/.test(p.text)).length, 1);
  } finally { t.cleanup(); }
});

test('a tab that now runs another conversation is never closed: stop, resume, relaunch, and reconcile detach from it', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const reuse = () => {
      const pane = t.row(1).pane_id;
      t.patchHerdr(s => { Object.assign(s.panes[pane], { label: 'Unrelated work', agent_status: 'working',
        agent_session: { kind: 'id', value: 'someone-else' } }); });
      ok(t.run(['report', 'S1', '--title', 'Changed assignment']));
      assert.strictEqual(t.herdrState().panes[pane].label, 'Unrelated work');
      return pane;
    };
    json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix', '--reason', 'r']));
    let pane = reuse();
    assert.strictEqual(json(t.run(['stop', 'S1', '--json'])).action, 'detached');
    assert.ok(t.herdrState().panes[pane], 'stop left it open');
    for (const verb of ['resume', 'relaunch']) {
      const launched = json(t.run([verb, 'S1', '--json', '--request', 'more', '--reason', 'r']));
      assert.ok(t.herdrState().panes[pane], `${verb} left the other conversation's tab open`);
      assert.notStrictEqual(launched.pane_id, pane);
      pane = reuse();
    }
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: [] });
    assert.ok(t.herdrState().panes[pane]);
    assert.strictEqual(t.row(1).pane_id, null);
  } finally { t.cleanup(); }
});

test('reconcile adopts a conversation resumed in another tab in the same pass; resume adopts one opened later', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix', '--reason', 'r']));
    const id = t.row(1).native_session_id;
    const handResume = pane => t.patchHerdr(s => {
      s.panes[pane] = { pane_id: pane, tab_id: `t-${pane}`, label: 'Manual tab', agent: 'claude', agent_status: 'idle',
        agent_session: { kind: 'id', value: id } };
    });
    t.patchHerdr(s => { delete s.panes[first.pane_id]; });
    handResume('w1:p50');
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: ['S1'] });
    assert.strictEqual(t.row(1).pane_id, 'w1:p50');
    assert.strictEqual(t.run(['reconcile'], { HERDR_PANE_ID: 'w1:p50' }).status, 3, 'only the orchestrator reconciles');

    t.patchHerdr(s => { delete s.panes['w1:p50']; });
    ok(t.run(['reconcile']));
    handResume('w1:p51');
    const tabsBefore = t.herdrState().seq;
    assert.match(t.run(['resume', 'S1', '--request', 'more', '--reason', 'r']).stderr, /already running in pane w1:p51.*adopted/);
    assert.strictEqual(t.row(1).pane_id, 'w1:p51');
    const calls = t.herdrState().calls;
    ok(t.run(['report', 'S1', '--ticket', 'FAC-57', '--title', 'Telemetry']));
    assert.match(t.run(['relaunch', 'S1', '--request', 'more', '--reason', 'r']).stderr, /already running/);
    assert.deepStrictEqual(t.herdrState().calls, calls, 'adopted tab is not renamed, closed, or replaced');
    assert.strictEqual(t.herdrState().panes['w1:p51'].label, 'Manual tab');

    t.patchHerdr(s => { delete s.panes['w1:p51']; });
    ok(t.run(['reconcile']));
    handResume('w1:p52');
    t.patchHerdr(s => { s.failAgentList = true; });
    assert.match(t.run(['resume', 'S1', '--request', 'more', '--reason', 'r']).stderr, /cannot check whether S1 is already running/);
    assert.match(t.run(['relaunch', 'S1', '--request', 'more', '--reason', 'r']).stderr, /cannot check whether S1 is already running/);
    assert.strictEqual(t.herdrState().seq, tabsBefore, 'no second worker, and no replacement identity');
    assert.strictEqual(t.row(1).native_session_id, id);
  } finally { t.cleanup(); }
});

// A fake Herdr lookup is in flight while another CLI process commits. If the
// observer locks SQLite around the RPC, the concurrent command cannot finish.
async function duringHerdrCall(t, args, change) {
  const observing = t.runAsync([...args, '--json']);
  try {
    assert.ok(waitFor(t.lookupStarted), 'the fake Herdr call is paused');
    change();
  } finally {
    t.releaseLookup();
    await observing;
  }
  return observing;
}

const noHerdrMutation = (t, since) => assert.ok(t.trace().slice(since).every(([group, verb]) =>
  (group === 'pane' && verb === 'get') || (group === 'agent' && verb === 'list')));

const held = text => ({ text, state: 'pending' });
const promptCalls = t => t.trace().filter(([group, verb]) => group === 'agent' && verb === 'prompt');
const withoutReceipt = text => text
  .replace(/\n\nIf this completes the assignment, run `[^`\n]+ report --prompt-claim [a-f0-9-]{36} --summary "<what was done>"` with `--resolved`\.$/, '')
  .replace(/( report) --prompt-claim [a-f0-9-]{36}( --summary )/, '$1$2');
const promptBodyOnly = ([group, verb, pane, text, ...flags]) => [group, verb, pane, withoutReceipt(text), ...flags];

function scriptedWorker(t, body, outfile) {
  const script = path.join(t.dir, 'worker.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const prompt = process.env.FAKE_HERDR_PROMPT;
const shell = command => {
  const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
  return { status, stdout, stderr };
};
const report = (summary, extra = '') => {
  const command = (${workerReportCommand})(prompt, summary);
  return { command, ...shell(command + ' --json ' + extra) };
};
const save = data => fs.appendFileSync(${JSON.stringify(outfile)}, JSON.stringify(data) + '\\n');
${body}
`);
  return `"$ORCHESTRATOR_NODE" "${script}"`;
}

function workerReportCommand(prompt, summary) {
  return prompt.match(/`([^`]+ report(?: --prompt-claim [a-f0-9-]{36})? --summary "<[^">]+>")`/)?.[1]
    ?.replace(/<[^">]+>/, summary);
}

const workerResults = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

function reacquire(t, { pane = 'w1:p0' } = {}) {
  const before = t.owner();
  ok(t.run(['release']));
  const db = t.open();
  try {
    const { owner } = store.claimOwner(db, { ...before, pane_id: pane }, () => assert.fail('the old owner was released'));
    // Force equal timestamps: revisions cannot rely on the clock.
    db.prepare('UPDATE owner SET at = ?').run(before.at);
    assert.notStrictEqual(owner.claim_id, before.claim_id);
  } finally { db.close(); }
}

test('send claims neither a completed route nor a newer queue, including an empty queue ABA', async () => {
  for (const winner of ['resolution', 'newer queue', 'queue ABA', 'new owner claim']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id: pane } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      t.patchHerdr(s => { s.holdPaneGet = pane; });
      const count = promptCalls(t).length;
      let committed;
      const result = await duringHerdrCall(t, ['send', 'S1', '--request', 'stale R', '--reason', 'r'], () => {
        if (winner === 'resolution') ok(t.run(['report', '--resolved'], t.worker(1)));
        if (winner === 'new owner claim') reacquire(t);
        if (winner.includes('queue')) t.patchRow(1, { pending: JSON.stringify([held('newer work')]) });
        if (winner === 'queue ABA') t.patchRow(1, { pending: null });
        committed = t.row(1);
      });
      assert.strictEqual(result.status, 1);
      assert.strictEqual(result.stdout, '');
      assert.match(t.outcome(1), /^refused: /);
      assert.deepStrictEqual(t.row(1), committed);
      assert.strictEqual(promptCalls(t).length, count);
    } finally { t.cleanup(); }
  }
});

test('a claim that wins before resolution settles only itself, for accepted, refused and unknown submissions', async () => {
  for (const [plan, outcome, state] of [['ok', 'sent', null], ['reject', 'held', 'pending'], ['unknown', 'unknown', 'unknown']]) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      t.patchHerdr(s => { s.holdPrompt = true; s.promptPlan = [plan]; });
      const count = promptCalls(t).length;
      const result = await duringHerdrCall(t, ['send', 'S1', '--request', 'already claimed', '--reason', 'r'], () => {
        const claimed = JSON.parse(t.row(1).pending);
        assert.strictEqual(claimed[0].state, 'sending');
        assert.ok(claimed[0].claim_id);
        ok(t.run(['resolve', 'S1']));
        // Install later work behind the in-flight claim, as an independent writer.
        t.patchRow(1, { pending: JSON.stringify([...claimed, held('later work')]) });
      });
      if (state) assert.strictEqual(result.status, 1);
      else assert.strictEqual(json(result).action, 'sent');
      assert.match(t.outcome(1), new RegExp(`^${outcome}\\b`));
      assert.strictEqual(t.row(1).status, 'resolved');
      assert.deepStrictEqual(store.pendingOf(t.row(1)), [...(state ? [{ text: '[orchestrator S1] already claimed', state }] : []), held('later work')]);
      assert.strictEqual(promptCalls(t).length, count + 1);
    } finally { t.cleanup(); }
  }
});

test('a late result cannot consume a replacement claim for identical text', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const db = t.open();
    try {
      const owner = t.owner();
      const original = store.claimPrompt(db, t.row(1), owner, { text: 'identical text' });
      ok(t.run(['settle', 'S1', '--resend']));
      const replacement = store.claimPrompt(db, t.row(1), owner);
      assert.notStrictEqual(replacement.id, original.id);
      assert.deepStrictEqual(store.finishPrompt(db, original), { settled: false });
      assert.strictEqual(JSON.parse(t.row(1).pending)[0].claim_id, replacement.id);
      assert.strictEqual(store.finishPrompt(db, replacement).settled, true);
      assert.strictEqual(t.row(1).pending, null);
    } finally { db.close(); }
  } finally { t.cleanup(); }
});

test('resolution during start or between held prompts prevents the next submission', () => {
  for (const when of ['start', 'between prompts']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      t.patchHerdr(s => {
        const resolve = `"${process.execPath}" "${CLI}" resolve S1`;
        if (when === 'start') s.onStart = resolve;
        else s.onPromptWait = resolve;
      });
      const result = json(t.run(['new', '--json', '--title', 'Site', '--persona', 'web-engineer', '--request', 'Held R', '--reason', 'r']));
      assert.strictEqual(result.action, 'waiting');
      assert.strictEqual(result.waiting, 'route-changed');
      assert.match(result.note, /do not replay held prompts/);
      assert.strictEqual(t.outcome(1), 'waiting: route-changed');
      const row = t.row(1);
      assert.strictEqual(row.status, 'resolved');
      assert.strictEqual(t.herdrState().prompts.length, when === 'start' ? 0 : 1);
      const entries = store.pendingOf(row);
      assert.strictEqual(entries.length, when === 'start' ? 2 : 1);
      assert.match(entries.at(-1).text, /Held R/);
      assert.ok(entries.every(e => e.state === 'pending'));
      assert.match(t.run(['deliver', 'S1']).stderr, /S1 is resolved/);
      assert.ok(t.herdrState().panes[row.pane_id], 'completion does not close the worker');
    } finally { t.cleanup(); }
  }
});

for (const actor of ['worker', 'owner']) {
  test(`${actor} completion while answering the first held brief on resume`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const a = 'Answer the first question A';
      const b = 'Answer the distinct follow-up B';
      t.patchHerdr(s => { s.failStart = 'failed'; });
      assert.match(t.run(['new', '--title', 'Ticketless', '--request', a, '--reason', 'r']).stderr, /no worker remains/);
      const [brief] = store.pendingOf(t.row(1));
      assert.strictEqual(brief.request, a);
      assert.deepStrictEqual(promptCalls(t), []);
      const results = path.join(t.dir, 'reports.jsonl');
      t.patchHerdr(s => {
        s.failStart = null;
        if (actor === 'owner') s.onPromptWait = `"${process.execPath}" "${CLI}" resolve S1`;
        else s.onPromptAccepted = scriptedWorker(t, `
if (prompt.startsWith('[orchestrator S1] ${a}\\n')) save(report('A is answered', '--resolved'));
else {
  // A late report from A cannot mistake the replacement in-flight claim for its own.
  const { command } = JSON.parse(fs.readFileSync(${JSON.stringify(results)}, 'utf8').trim());
  save(shell(command + ' --json --resolved'));
  save(report('A and B are answered', '--resolved'));
}
`, results);
      });
      const resumed = json(t.run(['resume', 'S1', '--request', b, '--reason', 'continue', '--json']));
      const calls = promptCalls(t);
      const order = calls.map(call => [call[2], withoutReceipt(call[3]), call.includes('--wait')]);
      assert.deepStrictEqual(order[0], [resumed.pane_id, brief.text, true]);
      const followUp = `[orchestrator S1] ${b}`;
      const row = t.row(1);
      assert.strictEqual(row.ticket, null);
      if (actor === 'worker') {
        const [first, stale, final] = workerResults(results).map(json);
        assert.strictEqual(first.status, 'open');
        assert.strictEqual(first.completion, 'deferred');
        assert.strictEqual(stale.completion, 'deferred');
        assert.match(first.note, /Do not replay/);
        assert.strictEqual(resumed.action, 'started');
        assert.deepStrictEqual(order.slice(1), [[resumed.pane_id, followUp, false]]);
        assert.strictEqual(final.status, 'resolved');
        assert.strictEqual(row.status, 'resolved');
        assert.strictEqual(row.summary, 'A and B are answered');
        assert.ok(row.resolved_at);
        assert.strictEqual(row.pending, null);
        assert.deepStrictEqual(promptCalls(t), calls, 'completion did not submit again');
      } else {
        assert.strictEqual(resumed.waiting, 'route-changed');
        assert.strictEqual(row.status, 'resolved');
        assert.deepStrictEqual(order.slice(1), []);
        assert.deepStrictEqual(JSON.parse(row.pending), [held(followUp)]);
        assert.match(t.run(['deliver', 'S1']).stderr, /S1 is resolved/);
      }
      assert.ok(t.herdrState().panes[resumed.pane_id]);
      assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
    } finally { t.cleanup(); }
  });
}

const promptReceipt = prompt => workerReportCommand(prompt, 'summary').match(/--prompt-claim ([a-f0-9-]{36})/)[1];

test('after a no-wait follow-up drains the queue, only its receipt can complete both ticketless turns', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id } = json(t.run(['new', '--title', 'Ticketless', '--request', 'Answer A', '--reason', 'r', '--json']));
    const a = promptCalls(t)[0][3];
    assert.strictEqual(json(t.run(['send', 'S1', '--request', 'Answer follow-up B', '--reason', 'r', '--json'])).action, 'sent');
    const [bCall] = promptCalls(t).slice(1);
    assert.strictEqual(bCall.length, 4, 'B was sent without --wait');
    const b = bCall[3];
    assert.notStrictEqual(promptReceipt(a), promptReceipt(b));
    assert.strictEqual(t.row(1).pending, null);
    assert.strictEqual(t.row(1).ticket, null);

    const worker = { ...t.env, ...Object.fromEntries(t.herdrState().panes[pane_id].env.map(entry => {
      const at = entry.indexOf('=');
      return [entry.slice(0, at), entry.slice(at + 1)];
    })), HERDR_PANE_ID: pane_id };
    const complete = (prompt, summary) => json(spawnSync('/bin/sh', ['-c', workerReportCommand(prompt, summary) + ' --resolved --json'],
      { cwd: t.dir, env: worker, encoding: 'utf8' }));
    const trace = t.trace();
    const stale = complete(a, 'A is answered');
    assert.strictEqual(stale.completion, 'deferred');
    assert.strictEqual(stale.status, 'open');
    assert.strictEqual(stale.cleanup, undefined);
    assert.strictEqual(t.row(1).summary, 'A is answered');
    assert.strictEqual(t.row(1).resolved_at, null);
    assert.strictEqual(json(t.run(['report', '--resolved', '--json'], t.worker(1))).completion, 'deferred', 'omitting the receipt is not a bypass');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.row(1).pending, null);
    assert.deepStrictEqual(t.trace(), trace);

    // A completed status probe is not a newer turn and cannot mask B.
    ok(t.run(['status', 'S1', '--ask']));
    const afterProbe = t.trace();
    assert.strictEqual(complete(a, 'A is answered').completion, 'deferred');
    const final = complete(b, 'A and B are answered');
    assert.strictEqual(final.completion, undefined);
    assert.strictEqual(final.status, 'resolved');
    assert.strictEqual(final.cleanup, 'deferred');
    assert.strictEqual(t.row(1).summary, 'A and B are answered');
    assert.strictEqual(t.row(1).pending, null);
    assert.deepStrictEqual(t.trace(), afterProbe, 'reports never replay, inspect, or close anything');
    assert.strictEqual(promptCalls(t).length, 3, 'only A, B and the explicit probe were submitted');
    assert.ok(t.herdrState().panes[pane_id]);
  } finally { t.cleanup(); }
});

test('settling uncertain work as delivered keeps its receipt, not an earlier report or proof of completion', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Ticketless', '--request', 'A', '--reason', 'r']));
    const receipt = promptReceipt(promptCalls(t)[0][3]);
    t.patchHerdr(s => { s.promptPlan = ['unknown']; });
    assert.strictEqual(t.run(['send', 'S1', '--request', 'uncertain B', '--reason', 'r']).status, 1);
    const row = t.row(1);
    assert.deepStrictEqual(store.pendingOf(row), [{ text: '[orchestrator S1] uncertain B', state: 'unknown' }]);
    const b = promptReceipt(promptCalls(t)[1][3]);
    const complete = claim => json(t.run(['report', '--summary', 'Worker answer', '--resolved', '--prompt-claim', claim, '--json'], t.worker(1)));
    const calls = t.trace();
    assert.strictEqual(complete(receipt).completion, 'deferred');
    assert.strictEqual(complete(b).completion, 'deferred', 'a receipt cannot settle uncertain delivery');
    assert.strictEqual(t.row(1).pending, row.pending);
    assert.strictEqual(t.row(1).pending_rev, row.pending_rev);
    assert.deepStrictEqual(t.trace(), calls, 'report did not probe, resend, or close');
    assert.match(t.run(['deliver', 'S1']).stderr, /delivery is unknown/);
    assert.deepStrictEqual(t.trace(), calls);
    ok(t.run(['settle', 'S1', '--drop']));
    assert.strictEqual(t.row(1).pending, null);
    assert.strictEqual(complete(receipt).completion, 'deferred', 'dropping B did not make A the latest turn');
    assert.strictEqual(json(t.run(['report', '--resolved', '--json'], t.worker(1))).completion, 'deferred');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(complete(b).status, 'resolved');
    assert.deepStrictEqual(t.trace(), calls, 'settlement and completion do not replay work');
  } finally { t.cleanup(); }
});

test('a status probe is not additional assigned work for worker completion', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Ticketless', '--request', 'A', '--reason', 'r']));
    t.patchHerdr(s => { s.onPromptWait = t.workerCommand(1, 'report --resolved --summary "All work answered"'); });
    const status = json(t.run(['status', 'S1', '--ask', '--json']));
    assert.strictEqual(status.status, 'resolved');
    assert.strictEqual(status.summary, 'All work answered');
    assert.strictEqual(t.row(1).pending, null, 'the probe still settles its own claim');
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
  } finally { t.cleanup(); }
});

test('deliver loses to owner resolution before the claim and preserves the exact held queue', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id: pane } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    t.patchRow(1, { pending: JSON.stringify([held('earlier work')]) });
    const before = t.row(1);
    t.patchHerdr(s => { s.holdPaneGet = pane; });
    const since = t.trace().length;
    const result = await duringHerdrCall(t, ['deliver', 'S1'], () => ok(t.run(['resolve', 'S1'])));
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(t.row(1).status, 'resolved');
    assert.strictEqual(t.row(1).pending, before.pending);
    assert.strictEqual(t.row(1).pending_rev, before.pending_rev);
    noHerdrMutation(t, since);
  } finally { t.cleanup(); }
});

test('release or replacement during tab creation leaves the named empty pane alone', async () => {
  for (const replacement of [null, 'w1:p0', 'w1:other']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Parent', '--request', 'initial', '--reason', 'r']));
      t.patchHerdr(s => { s.holdTabCreate = true; });
      const since = t.trace().length;
      const result = await duringHerdrCall(t, ['new', '--from', 'S1', '--title', 'Child', '--ticket', 'FAC-42', '--request', 'R', '--reason', 'r'], () =>
        replacement ? reacquire(t, { pane: replacement }) : ok(t.run(['release'])));
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /S2 is recorded[\s\S]*owner claim changed[\s\S]*No agent was started[\s\S]*Verify pane w1:p2/);
      assert.match(result.stderr, /current owner should check status S2[\s\S]*still open with its brief held[\s\S]*resume S2 without --request; do not repeat new/);
      assert.match(result.stderr, /Parent S1 is open/);
      assert.strictEqual(t.row(1).status, 'open');
      assert.strictEqual(t.row(2).pane_id, null);
      assert.strictEqual(t.row(2).launches, 0);
      assert.match(store.pendingOf(t.row(2))[0].text, /\[orchestrator S2\] R/);
      assert.strictEqual(t.herdrState().panes['w1:p2'].agent, null);
      assert.strictEqual(t.herdrState().panes['w1:p2'].label, 'FAC-42 · Child');
      assert.deepStrictEqual(t.trace().slice(since).map(x => x.slice(0, 2)), [['tab', 'create']]);
      if (!replacement) ok(t.run(['start']));
      const asOwner = { HERDR_PANE_ID: replacement || 'w1:p0' };
      assert.match(ok(t.run(['status', 'S2'], asOwner)).stdout, /S2 · open[\s\S]*1 prompt\(s\) held/);
      const retry = json(t.run(['resume', 'S2', '--json', '--reason', 'follow the pre-start recovery'], asOwner));
      assert.strictEqual(retry.label, 'FAC-42 · Child', 'explicit assignment evidence survived the fenced launch');
      assert.strictEqual(t.row(3), null, 'retry did not create a second child');
      assert.strictEqual(t.row(1).status, 'superseded');
      assert.strictEqual(t.herdrState().prompts.filter(p => p.text.startsWith('[orchestrator S2] R')).length, 1);
    } finally { t.cleanup(); }
  }
});

test('settings failure before staging leaves an unstarted pane, child and parent accurately recorded', async () => {
  for (const competing of [false, true]) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Parent', '--request', 'initial', '--reason', 'r']));
      t.patchHerdr(s => { s.holdTabCreate = true; });
      const settings = `${t.db}.claude-settings.json`;
      const parent = t.row(1);
      let child;
      const since = t.trace().length;
      const result = await duringHerdrCall(t, ['new', '--from', 'S1', '--title', 'Child', '--request', 'R', '--reason', 'r'], () => {
        fs.unlinkSync(settings);
        fs.symlinkSync(path.join(t.dir, 'absent', 'settings.json'), settings); // write fails with ENOENT
        if (competing) t.patchRow(2, { status: 'resolved', pending: JSON.stringify([held('competing work')]) });
        child = t.row(2);
      });
      assert.strictEqual(result.status, 1);
      assert.match(t.outcome(2), /^failed: /);
      assert.match(result.stderr, /S2 is recorded[\s\S]*preparing claude launch settings failed[\s\S]*No agent was started[\s\S]*Verify pane w1:p2[\s\S]*Parent S1 is open/);
      if (competing) assert.match(result.stderr, /current owner should check status S2[\s\S]*If it is still open/);
      else assert.match(result.stderr, /Retry with resume S2, without --request; its brief is still held/);
      assert.doesNotMatch(result.stderr, /may have started|uncertain/);
      assert.deepStrictEqual(t.row(1), parent, 'no parent supersession happened');
      assert.deepStrictEqual(t.row(2), child, 'the failure neither staged nor restored over the current record');
      assert.deepStrictEqual(t.trace().slice(since).map(x => x.slice(0, 2)), [['tab', 'create']]);
      assert.strictEqual(t.herdrState().panes['w1:p2'].agent, null);
      if (!competing) {
        fs.unlinkSync(settings);
        ok(t.run(['resume', 'S2', '--reason', 'follow the printed retry']));
        assert.strictEqual(t.herdrState().prompts.filter(p => p.text.startsWith('[orchestrator S2] R')).length, 1);
      }
    } finally { t.cleanup(); }
  }
});

test('reacquiring the same pane during a placement lookup cannot authorize a stale detach, adoption or clear', async () => {
  for (const command of ['resume', 'stop', 'reconcile']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      const before = t.row(1);
      t.patchHerdr(s => {
        const pane = s.panes[before.pane_id];
        s.holdPaneGet = pane.pane_id;
        s.panes.other = { ...pane, pane_id: 'other', tab_id: 'other-tab' };
        pane.agent_session = { kind: 'id', value: 'different-conversation' };
      });
      const since = t.trace().length;
      const args = command === 'resume' ? ['resume', 'S1', '--request', 'R', '--reason', 'r']
        : command === 'stop' ? ['stop', 'S1'] : ['reconcile'];
      const result = await duringHerdrCall(t, args, () => reacquire(t));
      if (command === 'reconcile') assert.match(json(result).unchecked.join(' '), /owner claim changed/);
      else {
        assert.strictEqual(result.status, 1);
        assert.match(result.stderr, /owner claim changed/);
      }
      assert.deepStrictEqual(t.row(1), before);
      noHerdrMutation(t, since);
    } finally { t.cleanup(); }
  }
});

test('a staged launch may start across release but cannot claim its first prompt', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.onStart = `"${process.execPath}" "${CLI}" release`; });
    const result = json(t.run(['new', '--json', '--title', 'Site', '--request', 'Held R', '--reason', 'r']));
    assert.strictEqual(result.waiting, 'route-changed');
    assert.match(result.note, /owner claim changed/);
    assert.strictEqual(t.owner(), null);
    assert.strictEqual(t.row(1).pane_id, result.pane_id);
    assert.strictEqual(t.herdrState().panes[result.pane_id].agent, 'claude');
    assert.strictEqual(promptCalls(t).length, 0);
    ok(t.run(['start']));
    ok(t.run(['deliver', 'S1']));
    assert.strictEqual(promptCalls(t).length, 1);
  } finally { t.cleanup(); }
});

test('ordinary and forced stop lose to concurrent completion, even when the pane looks gone or reused', async () => {
  for (const flags of [[], ['--force']]) for (const observed of ['idle', 'reused', 'gone']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id: pane } = json(t.run(['new', '--json', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
      const worker = t.worker(1);
      t.patchHerdr(s => {
        s.holdPaneGet = pane;
        if (observed === 'reused') s.panes[pane].agent_session.value = 'different-conversation';
        if (observed === 'gone') delete s.panes[pane];
      });
      const since = t.trace().length;
      const stopped = await duringHerdrCall(t, ['stop', 'S1', ...flags], () =>
        ok(t.run(['report', '--resolved', '--summary', 'Done while checking'], worker)));
      assert.strictEqual(stopped.status, 1);
      assert.strictEqual(stopped.stdout, '');
      assert.match(stopped.stderr, /changed while checking its worker placement/);
      const row = t.row(1);
      assert.strictEqual(row.status, 'resolved');
      assert.strictEqual(row.pane_id, pane);
      assert.strictEqual(row.summary, 'Done while checking');
      assert.ok(!t.events(1).some(k => ['stopped', 'tab-detached', 'pane-gone'].includes(k)));
      noHerdrMutation(t, since);
    } finally { t.cleanup(); }
  }
});

test('resume and relaunch cannot clear or adopt from a snapshot that loses to completion', async () => {
  for (const verb of ['resume', 'relaunch']) for (const observed of ['agentless', 'reused']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
      const original = t.row(1);
      const worker = t.worker(1);
      t.patchHerdr(s => {
        s.holdPaneGet = original.pane_id;
        const pane = s.panes[original.pane_id];
        if (observed === 'agentless') pane.agent = null;
        else {
          s.panes.other = { ...pane, pane_id: 'other', tab_id: 'other-tab' };
          pane.agent_session = { kind: 'id', value: 'different-conversation' };
        }
      });
      const since = t.trace().length;
      const result = await duringHerdrCall(t, [verb, 'S1', '--reason', 'r', '--request', 'new request'], () =>
        ok(t.run(['report', '--resolved', '--summary', 'Done while checking'], worker)));
      assert.strictEqual(result.status, 1);
      assert.strictEqual(result.stdout, '');
      assert.match(result.stderr, /changed while checking its worker placement/);
      const current = t.row(1);
      for (const key of ['pane_id', 'tab_id', 'launch_token', 'native_session_id', 'pending']) assert.strictEqual(current[key], original[key]);
      assert.strictEqual(current.status, 'resolved');
      assert.deepStrictEqual(t.events(1).slice(-1), ['report']);
      const d = t.open();
      try { assert.deepStrictEqual(store.recentDecisions(d, 1).map(x => x.action), ['new']); } finally { d.close(); }
      noHerdrMutation(t, since);
    } finally { t.cleanup(); }
  }
});

test('when resolution wins during tab creation, the new pane is not recorded, started, or closed', async () => {
  for (const verb of ['resume', 'relaunch']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
      const original = t.row(1);
      t.patchHerdr(s => { delete s.panes[original.pane_id]; s.holdTabCreate = true; });
      const since = t.trace().length;
      let resolved;
      const result = await duringHerdrCall(t, [verb, 'S1', '--reason', 'r', '--request', 'more'], () => {
        ok(t.run(['resolve', 'S1']));
        resolved = t.row(1);
      });
      assert.strictEqual(result.status, 1);
      assert.strictEqual(result.stdout, '');
      assert.match(result.stderr, /changed while checking[\s\S]*close only that pane manually/);
      assert.deepStrictEqual(t.row(1), resolved);
      assert.ok(!t.events(1).includes('relaunch-staged'));
      assert.strictEqual(t.events(1).filter(k => k === 'tab-created').length, 1);
      assert.deepStrictEqual(t.trace().slice(since).map(x => x.slice(0, 2)), [['pane', 'get'], ['agent', 'list'], ['tab', 'create']]);
    } finally { t.cleanup(); }
  }
});

for (const [flag, outcome] of [['failTabCreate', 'an error'], ['badTabCreate', 'an incomplete reply']]) {
  test(`a competing resume delivers R once when the losing tab create returns ${outcome}`, async () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const initial = json(t.run(['new', '--json', '--title', 'Site', '--request', 'Initial', '--reason', 'r']));
      const original = t.row(1);
      const owner = t.owner();
      t.patchHerdr(s => { delete s.panes[initial.pane_id]; s.holdTabCreate = true; s[flag] = true; });
      const args = ['resume', 'S1', '--request', 'Unique R', '--reason', 'r'];
      const since = t.trace().length;
      let winner, winningRow, winningOwner;
      const loser = await duringHerdrCall(t, args, () => {
        t.patchHerdr(s => { s.holdTabCreate = false; s[flag] = false; });
        ok(t.run(['release']));
        ok(t.run(['start']));
        winningOwner = t.owner();
        assert.strictEqual(winningOwner.pane_id, owner.pane_id);
        assert.notStrictEqual(winningOwner.claim_id, owner.claim_id);
        winner = json(t.run([...args, '--json']));
        assert.strictEqual(winner.action, 'resumed');
        winningRow = t.row(1);
      });
      assertTabCreateGuidance(loser, 1);
      if (flag === 'badTabCreate') {
        assert.match(loser.stderr, /returned no pane or tab id[\s\S]*Verify pane w1:p3 in Herdr/);
        assert.strictEqual(t.herdrState().panes['w1:p3'].agent, null, 'the unrecorded pane was neither started nor closed');
      } else {
        assert.match(loser.stderr, /server unavailable[\s\S]*Verify any pane left by the attempt/);
      }
      assert.strictEqual(winningRow.pane_id, winner.pane_id);
      assert.strictEqual(winningRow.launches, original.launches + 1);
      assert.strictEqual(winningRow.native_session_id, original.native_session_id);
      assert.strictEqual(winningRow.pending, null);
      assert.deepStrictEqual(t.row(1), winningRow);
      assert.deepStrictEqual(t.owner(), winningOwner);
      const h = t.herdrState();
      assert.strictEqual(h.panes[winner.pane_id].agent_session.value, original.native_session_id);
      assert.deepStrictEqual(h.prompts.slice(1).map(p => ({ ...p, text: withoutReceipt(p.text) })),
        [{ pane: winner.pane_id, text: '[orchestrator S1] Unique R', wait: false }]);
      assert.deepStrictEqual(t.trace().slice(since).filter(([group, verb]) => group === 'agent' && verb === 'start')
        .map(call => call[call.indexOf('--pane') + 1]), [winner.pane_id]);
      assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
    } finally { t.cleanup(); }
  });
}

test('a failed relaunch cannot roll back a staged placement the owner resolved during the missing-pane check', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
    const original = t.row(1);
    t.patchHerdr(s => {
      delete s.panes[original.pane_id];
      s.failStart = 'failed';
      s.holdPaneGet = 'w1:p2'; // Probe after the attempted agent start, not the first lookup.
    });
    let resolved;
    const result = await duringHerdrCall(t, ['relaunch', 'S1', '--reason', 'r', '--request', 'more'], () => {
      const staged = t.row(1);
      assert.notStrictEqual(staged.launch_token, original.launch_token);
      assert.strictEqual(staged.launch_pane_id, 'w1:p2');
      ok(t.run(['resolve', 'S1', '--reason', 'ended during startup']));
      resolved = t.row(1);
    });
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /changed while checking/);
    assert.deepStrictEqual(t.row(1), resolved);
    assert.ok(t.events(1).includes('relaunch-staged'));
    assert.ok(!t.events(1).includes('relaunched'));
    assert.ok(t.events(1).includes('start-failed') && t.events(1).includes('relaunch-failed'));
    assert.match(t.outcome(1), /^failed: /);
    assert.match(result.stderr, /still holds this request; do not send it again/);
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
  } finally { t.cleanup(); }
});

test('reconcile does not detach or adopt if completion wins during the mismatched pane lookup', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
    const worker = t.worker(1);
    const { pane_id: pane, tab_id: tab } = t.row(1);
    t.patchHerdr(s => {
      s.holdPaneGet = pane;
      s.panes.other = { ...s.panes[pane], pane_id: 'other', tab_id: 'other-tab' };
      s.panes[pane].agent_session = { kind: 'id', value: 'different-conversation' };
    });
    const since = t.trace().length;
    const result = JSON.parse(ok(await duringHerdrCall(t, ['reconcile'], () =>
      ok(t.run(['report', '--resolved', '--summary', 'Done while reconciling'], worker)))).stdout);
    assert.deepStrictEqual(result.closed, []);
    assert.deepStrictEqual(result.adopted, []);
    assert.match(result.unchecked[0], /changed while checking/);
    assert.strictEqual(t.row(1).pane_id, pane);
    assert.strictEqual(t.row(1).tab_id, tab);
    assert.strictEqual(t.row(1).status, 'resolved');
    assert.ok(!t.events(1).some(k => k === 'tab-detached' || k === 'tab-adopted'));
    noHerdrMutation(t, since);
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: [], adopted: [] });
    assert.strictEqual(t.row(1).pane_id, pane, 'a live, mismatched resolved pane stays recorded on later passes');
  } finally { t.cleanup(); }
});

test('reconcile does not adopt an old conversation after the recorded identity changes', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
    const { pane_id: pane } = t.row(1);
    t.patchRow(1, { pane_id: null, tab_id: null, agent_name: null });
    t.patchHerdr(s => { s.holdAgentList = true; });
    let newer;
    const result = JSON.parse(ok(await duringHerdrCall(t, ['reconcile'], () => {
      t.patchRow(1, { native_session_id: 'replacement-conversation' });
      newer = t.row(1);
    })).stdout);
    assert.deepStrictEqual(result.closed, []);
    assert.deepStrictEqual(result.adopted, []);
    assert.match(result.unchecked[0], /changed while checking/);
    assert.deepStrictEqual(t.row(1), newer);
    assert.ok(!t.events(1).includes('tab-adopted'));
    assert.ok(t.herdrState().panes[pane]);
  } finally { t.cleanup(); }
});

test('same-launch re-adoption restores status reporting, unlike a merely adopted conversation', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r']));
    const worker = t.worker(1);
    const pane = worker.HERDR_PANE_ID;
    // /clear changed the native conversation; its SessionStart hook is late.
    t.patchHerdr(s => { s.panes[pane].agent_session.value = 'changed-by-clear'; });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: [] });
    assert.strictEqual(t.row(1).pane_id, null);
    assert.strictEqual(t.row(1).launch_pane_id, pane);
    ok(t.run(['hook', 'claude'], worker, JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'changed-by-clear' })));
    t.patchHerdr(s => {
      s.panes.other = { ...s.panes[pane], pane_id: 'other', tab_id: 'other-tab' };
      s.hideAgentFromList = pane;
    });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: [], adopted: ['S1'] });
    assert.strictEqual(t.row(1).pane_id, 'other');
    for (const env of [worker, { ...worker, HERDR_PANE_ID: 'other' }]) {
      assert.strictEqual(t.run(['report', '--resolved', '--summary', 'must not land'], env).status, 3);
    }
    assert.strictEqual(t.row(1).summary, null);
    t.patchHerdr(s => { delete s.panes.other; s.hideAgentFromList = null; });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: ['S1'] });
    assert.strictEqual(t.row(1).pane_id, pane);
    assert.strictEqual(t.row(1).agent_name, null, 'reporting is not based on an adopted agent name');
    assert.strictEqual(t.run(['report', '--resolved', '--summary', 'stale'], { ...worker, ORCHESTRATOR_LAUNCH: 'older-launch' }).status, 3);
    const result = json(t.run(['report', '--resolved', '--summary', 'The answer survived re-adoption', '--json'], worker));
    assert.strictEqual(result.cleanup, 'deferred');
    assert.strictEqual(t.row(1).summary, 'The answer survived re-adoption');
    assert.strictEqual(t.row(1).status, 'resolved');
  } finally { t.cleanup(); }
});

test('ticketless completion preserves the answer, later turns, and sibling panes without any cleanup RPC', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Compatibility', '--request', 'investigate', '--reason', 'r']));
    const r = t.row(1);
    const { pane_id: pane, tab_id: tab, launch_token: launch } = r;
    assert.strictEqual(r.launch_pane_id, pane);
    assert.ok(!t.events(1).includes('owned-placement'));
    assert.match(t.herdrState().prompts.at(-1).text, /ticketless assignment is fully answered/);
    t.patchHerdr(s => { s.panes.sibling = { pane_id: 'sibling', tab_id: tab }; });
    const stop = () => ok(t.run(['hook', 'claude'], t.worker(1), JSON.stringify({ hook_event_name: 'Stop' })));
    const before = t.trace();
    stop();
    assert.strictEqual(t.row(1).status, 'open', 'settlement is not completion');
    t.patchHerdr(s => { s.panes[pane].agent_status = 'working'; });
    const report = json(t.run(['report', '--resolved', '--summary', 'The answer is yes', '--title', 'Answered', '--json'], t.worker(1)));
    assert.strictEqual(report.cleanup, 'deferred');
    assert.strictEqual(t.row(1).summary, 'The answer is yes');
    assert.strictEqual(t.row(1).ticket, null);
    assert.ok(t.row(1).resolved_at);
    t.patchHerdr(s => { s.panes[pane].agent_status = 'done'; });
    stop();
    ok(t.run(['hook', 'claude'], t.worker(1), JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'I have a follow-up here' })));
    t.patchHerdr(s => { s.panes[pane].agent_status = 'idle'; });
    stop();
    ok(t.run(['hook', 'pi'], t.worker(1), JSON.stringify({ kind: 'stop', launch })));
    for (const args of [[], ['--force']]) assert.match(t.run(['stop', 'S1', ...args]).stderr, /cleanup deferred.*close only its pane/);
    assert.match(t.run(['cleanup-settled', '1', launch, pane]).stderr, /unknown command/);
    assert.deepStrictEqual(t.trace(), before, 'no lookup, rename, waiter or close from resolution and Stop hooks');
    assert.strictEqual(t.row(1).pane_id, pane);
    const status = json(t.run(['status', 'S1', '--json']));
    assert.strictEqual(status.cleanup, 'deferred');
    assert.strictEqual(status.prompts.at(-1).text, 'I have a follow-up here');
    assert.match(ok(t.run(['status', 'S1'])).stdout, /cleanup: deferred/);
    assert.strictEqual(json(t.run(['find', '--all', '--json']))[0].cleanup, 'deferred');
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: [], adopted: [] });
    assert.ok(t.herdrState().panes[pane]);
    t.patchHerdr(s => { delete s.panes[pane]; }); // the user closes just the worker pane
    const gone = json(t.run(['status', 'S1', '--json']));
    assert.strictEqual(gone.cleanup, 'deferred');
    assert.strictEqual(gone.live, 'closed');
    assert.match(gone.note, /is gone; run reconcile/);
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: [] });
    assert.strictEqual(t.row(1).status, 'resolved');
    assert.strictEqual(t.row(1).pane_id, null);
    assert.strictEqual(json(t.run(['status', 'S1', '--json'])).cleanup, undefined);
    assert.ok(t.herdrState().panes.sibling && t.herdrState().panes['w1:p0']);
    assert.ok(t.trace().every(([group, verb]) => verb !== 'close' && !(group === 'agent' && verb === 'wait')));
  } finally { t.cleanup(); }
});

test('resolution leaves adopted, legacy and reused placements alone, even across a pane snapshot race', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    for (const title of ['Legacy', 'Adopted', 'Reused']) ok(t.run(['new', '--title', title, '--request', 'inspect', '--reason', 'r']));
    const [legacy, original, reused] = [1, 2, 3].map(t.row);
    t.patchRow(1, { launch_pane_id: null }); // A legacy row without proof of the original binding.
    t.patchHerdr(s => {
      const old = s.panes[original.pane_id];
      delete s.panes[original.pane_id];
      s.panes.adopted = { ...old, pane_id: 'adopted', tab_id: 'another-tab' };
    });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S2'], adopted: ['S2'] });
    assert.strictEqual(t.row(2).pane_id, 'adopted');
    for (const id of [1, 2, 3]) assert.strictEqual(json(t.run(['resolve', `S${id}`, '--json'])).cleanup, 'deferred');
    t.patchHerdr(s => {
      s.emptyPaneGetFor = legacy.pane_id;
      s.panes[legacy.pane_id].agent = null;
      s.hideAgentFromList = reused.pane_id;
      s.switchConversationOnGet = reused.pane_id;
    });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), {
      closed: [], adopted: [], unchecked: [`S1: herdr did not verify pane ${legacy.pane_id}`],
    });
    assert.strictEqual(t.herdrState().panes[reused.pane_id].agent_session.value, 'new-conversation', 'conversation changed after the snapshot');
    t.patchHerdr(s => { Object.assign(s.panes[reused.pane_id], { tab_id: 'different-tab', agent: 'pi' }); });
    ok(t.run(['start']));
    assert.strictEqual(t.row(1).pane_id, legacy.pane_id, 'empty response is not proof of absence');
    assert.strictEqual(t.row(2).pane_id, 'adopted');
    assert.strictEqual(t.row(3).pane_id, reused.pane_id);
    assert.ok(t.trace().every(([, verb]) => verb !== 'close' && verb !== 'wait'));
  } finally { t.cleanup(); }
});

test('the current launch alone may change resolution through report', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    for (const title of ['Target', 'Other worker']) ok(t.run(['new', '--title', title, '--request', 'investigate', '--reason', 'r']));
    const old = t.worker(1);
    t.patchHerdr(s => { delete s.panes[old.HERDR_PANE_ID]; });
    ok(t.run(['relaunch', 'S1', '--reason', 'new conversation', '--request', 'continue']));
    const current = t.worker(1);
    const before = t.row(1);
    for (const env of [{}, t.worker(2), old, { ...current, ORCHESTRATOR_LAUNCH: old.ORCHESTRATOR_LAUNCH },
      { ...current, HERDR_PANE_ID: 'w1:p0' }, { ...current, ORCHESTRATOR_LAUNCH: '' }]) {
      const refused = t.run(['report', 'S1', '--resolved', '--summary', 'not mine'], env);
      assert.strictEqual(refused.status, 3);
      assert.match(refused.stderr, /current worker launch/);
      assert.deepStrictEqual(t.row(1), before, 'no part of an unauthorized report lands');
    }
    assert.strictEqual(t.run(['resolve', 'S1'], t.worker(2)).status, 3);
    const latest = promptReceipt(promptCalls(t).at(-1)[3]);
    const complete = ['report', '--resolved', '--prompt-claim', latest, '--json'];
    assert.strictEqual(t.run(complete, old).status, 3, 'even the latest receipt cannot bypass launch authority');
    assert.strictEqual(json(t.run(complete, current)).status, 'resolved');
    assert.strictEqual(t.run(['report', 'S1', '--open'], old).status, 3);
    assert.strictEqual(t.row(1).status, 'resolved');
    ok(t.run(['report', '--open'], current));
    assert.strictEqual(t.row(1).resolved_at, null);
    assert.strictEqual(t.row(1).status, 'open');
  } finally { t.cleanup(); }
});

test('lookup errors leave resolution durable and reconciliation continues without blocking another hook', async () => {
  const t = setup();
  let reconciling;
  try {
    ok(t.run(['start']));
    for (const title of ['Uncertain', 'Manually closed']) ok(t.run(['new', '--title', title, '--request', 'inspect', '--reason', 'r']));
    const [first, second] = [1, 2].map(t.row);
    t.patchHerdr(s => {
      s.failPaneGetFor = first.pane_id;
      s.hideAgentFromList = first.pane_id;
      delete s.panes[second.pane_id];
    });
    const before = t.trace();
    assert.strictEqual(json(t.run(['resolve', 'S2', '--json'])).cleanup, 'deferred');
    failEvent(t, 'resolved');
    const done = ok(t.run(['resolve', 'S1']));
    assert.match(done.stdout, /status: resolved\ncleanup: deferred/);
    assert.match(done.stderr, /resolved event was not recorded/);
    assert.deepStrictEqual(t.trace(), before);
    assert.strictEqual(t.row(1).status, 'resolved');
    assert.strictEqual(json(t.run(['status', 'S1', '--json'])).live, 'unknown');
    t.patchRow(1, { last_active_at: '2099-01-01T00:00:00.000Z' }); // first in reconcile's snapshot
    t.patchHerdr(s => { s.holdPaneGet = first.pane_id; });
    reconciling = t.runAsync(['start']);
    assert.ok(waitFor(t.lookupStarted), 'start entered the slow pane lookup');
    ok(t.run(['hook', 'claude'], t.worker(2), JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'recorded during the lookup' })));
    const d = t.open();
    try { assert.strictEqual(store.recentPrompts(d, 2).at(-1)?.text, 'recorded during the lookup'); } finally { d.close(); }
    t.releaseLookup();
    assert.strictEqual((await reconciling).status, 0);
    assert.strictEqual(t.row(1).pane_id, first.pane_id, 'failed lookup preserves the placement');
    assert.strictEqual(t.row(2).pane_id, null, 'the next row still reconciles');
    assert.strictEqual(t.row(2).status, 'resolved');
    const retry = json(t.run(['reconcile', '--json']));
    assert.match(retry.unchecked[0], /S1.*socket error/);
    assert.ok(t.trace().every(([, verb]) => verb !== 'close' && verb !== 'wait'));
  } finally {
    if (reconciling) { t.releaseLookup(); await reconciling; }
    t.cleanup();
  }
});

function unverifiedPaneAbsences(target) {
  const id = 'cli:pane:get';
  const error = { code: 'pane_not_found', message: `pane ${target} not found` };
  return [
    ['wrong reply ID', 1, { id: 'cli:pane:close', error }],
    ['wrong pane', 1, { id, error: { ...error, message: `pane ${target}9 not found` } }],
    ['exit zero', 0, { id, error }],
    ['exit two', 2, { id, error }],
    ['mixed result and error', 1, { id, result: null, error }],
    ['wrong code', 1, { id, error: { ...error, code: 'failed' } }],
  ].map(([name, status, body]) => ({ name, target, status, body }));
}

test('resolved reconciliation clears placement only for a protocol-matched pane absence', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id } = json(t.run(['new', '--title', 'Answer', '--request', 'inspect', '--reason', 'r', '--json']));
    ok(t.run(['resolve', 'S1']));
    const before = t.row(1);
    const since = t.trace().length;
    t.patchHerdr(s => { delete s.panes[pane_id]; });
    for (const reply of unverifiedPaneAbsences(pane_id)) {
      t.patchHerdr(s => { s.paneGetReply = reply; });
      const out = json(t.run(['reconcile', '--json']));
      assert.deepStrictEqual(out.closed, [], reply.name);
      assert.deepStrictEqual(out.adopted, [], reply.name);
      assert.match(out.unchecked[0], /^S1: herdr/, reply.name);
      assert.deepStrictEqual(t.row(1), before, reply.name);
    }
    assert.ok(!t.events(1).includes('pane-gone'));
    t.patchHerdr(s => { delete s.paneGetReply; });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: [] });
    assert.deepStrictEqual({ ...t.row(1) }, {
      ...before, pane_id: null, tab_id: null, agent_name: null, routing_rev: before.routing_rev + 1,
    });
    assert.ok(t.events(1).includes('pane-gone'));
    noHerdrMutation(t, since);
  } finally { t.cleanup(); }
});

for (const reply of unverifiedPaneAbsences('w1:p1')) {
  test(`failed-start recovery keeps the staged launch on an unverified pane absence (${reply.name})`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const request = 'Keep this request';
      t.patchHerdr(s => { s.failStart = 'failed'; s.paneGetReply = reply; });
      const result = t.run(['new', '--title', 'Answer', '--request', request, '--reason', 'r']);
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /whether its agent started is uncertain[\s\S]*not confirmed gone[\s\S]*Its pane stays recorded/);
      const staged = t.row(1);
      assert.strictEqual(staged.pane_id, reply.target);
      assert.strictEqual(staged.launch_pane_id, reply.target);
      assert.strictEqual(staged.tab_id, 'w1:t1');
      assert.strictEqual(staged.launches, 1);
      assert.deepStrictEqual(store.pendingOf(staged).map(p => [p.state, p.request]), [['pending', request]]);
      assert.match(t.outcome(1), /^uncertain: /);
      assert.ok(t.events(1).includes('start-uncertain') && !t.events(1).includes('start-failed'));
      assert.deepStrictEqual(t.trace().at(-1), ['pane', 'get', reply.target]);
      assert.ok(t.trace().every(([, verb]) => verb !== 'close' && verb !== 'prompt'));
    } finally { t.cleanup(); }
  });
}

test('a resolved session is never resumed; new --from seeds a fresh one from it', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r', '--ticket', 'FAC-31']));
    ok(t.run(['report', '--summary', 'Done in PR 12', '--resolved'], t.worker(1)));
    const refused = t.run(['resume', 'S1', '--request', 'login again', '--reason', 'r']);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.stderr, /resolved; start a new session with --from S1/);
    assert.match(t.run(['send', 'S1', '--request', 'x', '--reason', 'r']).stderr, /resolved/);
    const out = json(t.run(['new', '--json', '--from', 'S1', '--title', 'Login regression', '--request', 'login broke again', '--reason', 'S1 resolved']));
    assert.strictEqual(out.session, 'S2');
    assert.match(t.herdrState().prompts.at(-1).text, /Related earlier session S1[\s\S]*Done in PR 12/);
    assert.strictEqual(t.row(2).ticket, 'FAC-31', 'the related ticket is still routing context');
    assert.strictEqual(out.label, 'Login regression', 'a related ticket is not automatically this assignment’s ticket');
    const beforeReport = t.trace();
    const worker = t.worker(2);
    const report = ['report', '--ticket', 'FAC-31', '--resolved', '--json'];
    assert.strictEqual(t.run(report, { ...worker, ORCHESTRATOR_LAUNCH: 'stale' }).status, 3);
    assert.strictEqual(t.row(2).status, 'open');
    assert.ok(!t.events(2).includes('tab-ticket-assigned'), 'a refused status report does not verify the inherited ticket');
    assert.strictEqual(json(t.run(report, worker)).cleanup, 'deferred');
    assert.ok(t.events(2).includes('tab-ticket-assigned'));
    assert.strictEqual(t.row(2).status, 'resolved');
    assert.deepStrictEqual(t.trace(), beforeReport, 'neither report renames, checks, or closes the live tab');
    assert.strictEqual(t.herdrState().panes[out.pane_id].label, 'Login regression');
    ok(t.run(['report', '--open'], worker));
    t.patchHerdr(s => { delete s.panes[out.pane_id]; });
    assert.strictEqual(json(t.run(['resume', 'S2', '--json', '--request', 'more', '--reason', 'r'])).label, 'FAC-31 · Login regression');
    const assigned = json(t.run(['new', '--json', '--from', 'S1', '--title', 'More login work', '--ticket', 'FAC-42',
      '--request', 'fix it', '--reason', 'related but distinct']));
    assert.strictEqual(assigned.label, 'FAC-42 · More login work');
    assert.strictEqual(t.row(2).parent_id, 1);
    assert.strictEqual(t.row(1).status, 'resolved');
  } finally { t.cleanup(); }
});

test('new --from an open session supersedes it', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Long session', '--request', 'a', '--reason', 'r']));
    ok(t.run(['new', '--from', 'S1', '--title', 'Fresh start', '--request', 'b', '--reason', 'S1 compacted 4 times']));
    assert.strictEqual(t.row(1).status, 'superseded');
    const listed = ok(t.run(['find'])).stdout;
    assert.match(listed, /^S2 · open/);
    assert.doesNotMatch(listed, /S1 ·/);
    assert.match(ok(t.run(['find', '--all'])).stdout, /S1 · superseded/);
  } finally { t.cleanup(); }
});

// ─── Recorders ───────────────────────────────────────────────────────────────

test('the Claude hook records prompts, compactions, the transcript, and a /clear; it prints nothing and is inert elsewhere', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r']));
    const hook = (payload, extra = { ORCHESTRATOR_SESSION: '1' }) => {
      const r = ok(t.run(['hook', 'claude'], extra, JSON.stringify(payload)));
      assert.strictEqual(r.stdout, '', 'a hook must not inject context');
      assert.strictEqual(r.stderr, '');
    };
    const native = t.row(1).native_session_id;
    hook({ hook_event_name: 'SessionStart', session_id: native, source: 'startup', transcript_path: '/t/x.jsonl' });
    hook({ hook_event_name: 'UserPromptSubmit', session_id: native, prompt: '[orchestrator S1] fix it' });
    hook({ hook_event_name: 'UserPromptSubmit', session_id: native, prompt: 'also check dark mode' });
    hook({ hook_event_name: 'PreCompact', session_id: native, trigger: 'auto' });
    hook({ hook_event_name: 'SessionStart', session_id: 'after-clear', source: 'clear' });
    hook({ hook_event_name: 'UserPromptSubmit', session_id: 'x', prompt: 'not tracked' }, { ORCHESTRATOR_SESSION: '' });
    const d = t.open();
    assert.deepStrictEqual(store.recentPrompts(d, 1).map(p => [p.source, p.text]), [
      ['orchestrator', '[orchestrator S1] fix it'], ['direct', 'also check dark mode']]);
    d.close();
    const row = t.row(1);
    assert.strictEqual(row.compactions, 1);
    assert.ok(row.last_compacted_at);
    assert.strictEqual(row.transcript_path, null, 'a pathless /clear must not keep the previous conversation path');
    assert.strictEqual(row.native_session_id, 'after-clear');
  } finally { t.cleanup(); }
});

test('a recorder never creates a record, never fails on an unusable one, and never prints', () => {
  const t = setup();
  try {
    const missing = path.join(t.dir, 'gone', '.brainfab', 'orchestrator.db');
    const unusable = path.join(t.dir, 'a-directory.db');
    fs.mkdirSync(unusable);
    for (const db of [missing, unusable]) {
      const r = ok(t.run(['hook', 'claude'], { ORCHESTRATOR_SESSION: '1', ORCHESTRATOR_DB: db },
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'x', prompt: 'hello' })));
      assert.strictEqual(r.stdout + r.stderr, '');
    }
    assert.ok(!fs.existsSync(path.dirname(missing)), 'no record is created where none exists');
  } finally { t.cleanup(); }
});

test('under a held write lock the recorders stay bounded and silent, and record again once it clears', async () => {
  const t = setup();
  const saved = { db: process.env.ORCHESTRATOR_DB, session: process.env.ORCHESTRATOR_SESSION, cli: process.env.ORCHESTRATOR_CLI, node: process.env.ORCHESTRATOR_NODE, launch: process.env.ORCHESTRATOR_LAUNCH };
  // The Pi extension runs in this process: a worker's own launch token (when the suite runs in an orchestrator tab) must not reach it.
  delete process.env.ORCHESTRATOR_LAUNCH;
  try {
    const d = t.open();
    const id = store.createSession(d, { title: 'pi work', intent: 'i', harness: 'pi', native_session_id: 'p-1', cwd: t.dir });
    d.exec('BEGIN IMMEDIATE'); // another writer holds the record

    const started = Date.now();
    const blocked = t.run(['hook', 'claude'], { ORCHESTRATOR_SESSION: String(id) },
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'p-1', prompt: 'lost to contention' }));
    assert.strictEqual(blocked.status, 0);
    assert.strictEqual(blocked.stdout + blocked.stderr, '');
    assert.ok(Date.now() - started < 4000, `the Claude hook waited ${Date.now() - started}ms`);

    Object.assign(process.env, { ORCHESTRATOR_DB: t.db, ORCHESTRATOR_SESSION: String(id), ORCHESTRATOR_CLI: CLI, ORCHESTRATOR_NODE: process.execPath });
    const handlers = {};
    require(path.join(SCRIPTS, 'pi-extension.js'))({ on: (name, fn) => { handlers[name] = fn; } });
    const before = Date.now();
    handlers.input({ text: 'please fix the queue', source: 'interactive' });
    handlers.input({ text: 'injected', source: 'extension' });
    handlers.session_compact({ reason: 'threshold' });
    assert.ok(Date.now() - before < 200, 'Pi never waits on the record');

    await new Promise(r => setTimeout(r, 1000)); // Pi's loop keeps running; its writers wait on the record
    d.exec('COMMIT');
    d.close();
    const recorded = () => { const c = t.open(); try { return store.promptCount(c, id) === 1 && store.getSession(c, id).compactions === 1; } finally { c.close(); } };
    for (let i = 0; i < 100 && !recorded(); i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(recorded(), 'Pi events recorded once the lock cleared');
    ok(t.run(['hook', 'claude'], { ORCHESTRATOR_SESSION: String(id) },
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'p-1', prompt: 'after contention' })));
    const check = t.open();
    assert.deepStrictEqual(store.recentPrompts(check, id).map(p => p.text).sort(), ['after contention', 'please fix the queue']);
    check.close();
    assert.match(fs.readFileSync(`${t.db}.hook.log`, 'utf8'), /claude prompt: .*(locked|busy)/i);
  } finally {
    for (const [k, v] of Object.entries({ ORCHESTRATOR_DB: saved.db, ORCHESTRATOR_SESSION: saved.session, ORCHESTRATOR_CLI: saved.cli, ORCHESTRATOR_NODE: saved.node, ORCHESTRATOR_LAUNCH: saved.launch })) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    t.cleanup();
  }
});

test('the Pi extension does nothing outside a worker', () => {
  const saved = process.env.ORCHESTRATOR_DB;
  delete process.env.ORCHESTRATOR_DB;
  try {
    const handlers = {};
    require(path.join(SCRIPTS, 'pi-extension.js'))({ on: (name, fn) => { handlers[name] = fn; } });
    assert.deepStrictEqual(Object.keys(handlers), []);
  } finally { if (saved !== undefined) process.env.ORCHESTRATOR_DB = saved; }
});

test('a start event from another launch, or older than one applied, never changes the identity', () => {
  const t = setup();
  try {
    const d = t.open();
    const id = store.createSession(d, { title: 'pi', intent: 'i', harness: 'pi', native_session_id: 'A', cwd: t.dir });
    store.updateSession(d, id, { launches: 2, launch_token: 'L2' });
    store.recordHookEvent(d, id, { kind: 'start', launch: 'L2', seq: 2, nativeSessionId: 'B', transcriptPath: '/s/B.jsonl' });
    store.recordHookEvent(d, id, { kind: 'start', launch: 'L2', seq: 1, nativeSessionId: 'A', transcriptPath: '/s/A.jsonl' });
    store.recordHookEvent(d, id, { kind: 'start', launch: 'L3', seq: 9, nativeSessionId: 'C', transcriptPath: '/s/C.jsonl' });
    store.recordHookEvent(d, id, { kind: 'compact', launch: 'L1' });
    store.recordHookEvent(d, id, { kind: 'prompt', launch: 'L1', text: 'kept: the user said it' });
    const row = store.getSession(d, id);
    assert.deepStrictEqual([row.native_session_id, row.transcript_path, row.compactions], ['B', '/s/B.jsonl', 0]);
    assert.strictEqual(store.promptCount(d, id), 1);
    d.close();
  } finally { t.cleanup(); }
});

test('a failed launch\'s late recorder cannot pass for its retry: launch tokens are never reused', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix', '--reason', 'r']));
    const a = t.row(1);
    const transcript = path.join(t.dir, `${a.native_session_id}.jsonl`);
    fs.writeFileSync(transcript, '{}\n');
    t.patchRow(1, { transcript_path: transcript });
    t.patchHerdr(s => { delete s.panes[first.pane_id]; s.failStart = 'failed'; });
    assert.strictEqual(t.run(['relaunch', 'S1', '--request', 'again', '--reason', 'r']).status, 1);
    const failedToken = t.herdrState().calls.filter(c => c[0] === 'tab' && c[1] === 'create').at(-1)
      .find(x => x.startsWith('ORCHESTRATOR_LAUNCH=')).split('=')[1];
    assert.strictEqual(t.row(1).native_session_id, a.native_session_id, 'rolled back to A');
    t.patchHerdr(s => { s.failStart = null; });
    ok(t.run(['resume', 'S1', '--request', 'again', '--reason', 'r']));
    const current = t.row(1);
    assert.notStrictEqual(current.launch_token, failedToken);
    // The failed attempt's writer arrives late, before and after the current start.
    const hook = (token, sid, file) => ok(t.run(['hook', 'claude'], { ORCHESTRATOR_SESSION: '1', ORCHESTRATOR_LAUNCH: token },
      JSON.stringify({ hook_event_name: 'SessionStart', session_id: sid, transcript_path: file, source: 'startup' })));
    hook(failedToken, 'B-abandoned', '/s/B.jsonl');
    hook(current.launch_token, a.native_session_id, transcript);
    hook(failedToken, 'B-abandoned', '/s/B.jsonl');
    assert.strictEqual(t.row(1).native_session_id, a.native_session_id);
    assert.strictEqual(t.row(1).transcript_path, transcript);
  } finally { t.cleanup(); }
});

test('an uncertain relaunch keeps its new conversation and records the previous one', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix', '--reason', 'r']));
    const a = t.row(1).native_session_id;
    t.patchRow(1, { transcript_path: '/s/A.jsonl' });
    t.patchHerdr(s => { delete s.panes[first.pane_id]; s.failStart = 'failed'; s.keepFailedPane = true; });
    const r = t.run(['relaunch', 'S1', '--request', 'again', '--reason', 'stale context']);
    assert.match(r.stderr, /may have started[\s\S]*previous conversation is in its events/);
    const row = t.row(1);
    assert.notStrictEqual(row.native_session_id, a, 'the possibly-started replacement is kept');
    assert.ok(row.pane_id, 'and its tab');
    const d = t.open();
    const events = store.recentEvents(d, 1, 50);
    const outcome = store.recentDecisions(d, 1, 1)[0].outcome;
    d.close();
    assert.match(events.find(e => e.kind === 'relaunch-staged').detail, new RegExp(`previous conversation ${a} at /s/A\\.jsonl: stale context`));
    assert.ok(!events.some(e => e.kind === 'relaunched'), 'no relaunch is claimed while its worker is uncertain');
    assert.match(outcome, /^uncertain: /);
  } finally { t.cleanup(); }
});

test('Pi session starts that reach the record out of order leave the latest identity, also across /new', async () => {
  const t = setup();
  const saved = { ...process.env };
  try {
    const d = t.open();
    const id = store.createSession(d, { title: 'pi', intent: 'i', harness: 'pi', native_session_id: 'A', cwd: t.dir });
    store.updateSession(d, id, { launches: 1, launch_token: 'L1' });
    Object.assign(process.env, { ORCHESTRATOR_DB: t.db, ORCHESTRATOR_SESSION: String(id), ORCHESTRATOR_LAUNCH: 'L1', ORCHESTRATOR_CLI: CLI, ORCHESTRATOR_NODE: process.execPath });
    const extension = require(path.join(SCRIPTS, 'pi-extension.js'));
    const runtime = () => { const handlers = {}; extension({ on: (name, fn) => { handlers[name] = fn; } }); return handlers; };
    const start = (h, native) => h.session_start({}, { sessionManager: { getSessionId: () => native, getSessionFile: () => `/s/${native}.jsonl` } });
    const count = () => { const c = t.open(); try { return store.recentEvents(c, id, 50).filter(e => /start/.test(e.kind)).length; } finally { c.close(); } };
    const until = async n => { for (let i = 0; i < 100 && count() < n; i++) await new Promise(r => setTimeout(r, 50)); };

    d.exec('BEGIN IMMEDIATE'); // the writers queue on the record
    const first = runtime();
    for (const native of ['A', 'B', 'C', 'D']) start(first, native);
    await new Promise(r => setTimeout(r, 800));
    d.exec('COMMIT');
    d.close();
    await until(4);
    assert.strictEqual(t.row(id).native_session_id, 'D');

    // /new: Pi builds a new runtime and runs the extension factory again.
    start(runtime(), 'E');
    await until(5);
    assert.strictEqual(t.row(id).native_session_id, 'E', 'the new session is not taken for a stale start');
    assert.strictEqual(t.row(id).transcript_path, '/s/E.jsonl');
  } finally {
    for (const k of ['ORCHESTRATOR_DB', 'ORCHESTRATOR_SESSION', 'ORCHESTRATOR_LAUNCH', 'ORCHESTRATOR_CLI', 'ORCHESTRATOR_NODE']) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    t.cleanup();
  }
});

test('concurrent compactions are all counted', async () => {
  const t = setup();
  try {
    const d = t.open();
    const id = store.createSession(d, { title: 'busy', intent: 'i', harness: 'claude', native_session_id: 'c-1', cwd: t.dir });
    d.close();
    const runs = Array.from({ length: 12 }, () => new Promise(resolve => {
      const child = spawn(process.execPath, [CLI, 'hook', 'claude'], { env: { ...t.env, ORCHESTRATOR_SESSION: String(id) } });
      child.stdin.end(JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'c-1', trigger: 'auto' }));
      child.on('close', resolve);
    }));
    await Promise.all(runs);
    assert.strictEqual(t.row(id).compactions, 12);
  } finally { t.cleanup(); }
});

test('records opened at the same moment for the first time all succeed', async () => {
  const t = setup();
  try {
    const results = await Promise.all(Array.from({ length: 6 }, () => t.runAsync(['find'])));
    assert.deepStrictEqual(results.map(r => r.status), [0, 0, 0, 0, 0, 0], results.map(r => r.stderr).join('\n'));
  } finally { t.cleanup(); }
});

// ─── Forced interleavings ────────────────────────────────────────────────────
// Another writer takes the record's write lock, makes its change, and holds it
// uncommitted. The code under test reads the old state, then reaches the
// store's `write-lock` probe just before the write transaction the test names
// (its site); the probe signals the writer, which commits only then, while the
// code under test waits on the lock. A write at any other site comes first only
// by waiting on the held lock, so it fails rather than releasing the writer.
// Nothing hangs: if the named write never comes, the code under test fails with
// "database is locked" at its 5 s busy timeout and the writer is killed; a 10 s
// watchdog commits only if the code under test makes no write at all.

const LOCK_HOLDER = `
const crypto = require('node:crypto');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const [file, sql, signal] = process.argv.slice(1);
const db = new DatabaseSync(file);
db.exec('PRAGMA journal_mode = WAL');
db.exec('BEGIN IMMEDIATE');
db.exec(sql);
process.stdout.write('locked\\n');
const started = Date.now();
const poll = setInterval(() => {
  const signalled = fs.existsSync(signal);
  if (!signalled && Date.now() - started < 10000) return;
  clearInterval(poll);
  db.exec('COMMIT');
  db.close();
  process.stdout.write(signalled ? 'committed after the signal\\n' : 'committed by the watchdog\\n');
}, 5);
`;

function holdLock(t, sql) {
  const signal = path.join(t.dir, `signal-${crypto.randomUUID()}`);
  const child = spawn(process.execPath, ['-e', LOCK_HOLDER, t.db, sql, signal], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  const done = new Promise(resolve => {
    child.on('error', err => resolve({ status: null, signalled: false, stderr: err.message }));
    child.on('close', status => resolve({ status, signalled: stdout.includes('committed after the signal'), stderr }));
  });
  const locked = new Promise((resolve, reject) => {
    child.stdout.on('data', d => { stdout += d; if (stdout.includes('locked')) resolve(); });
    done.then(r => reject(new Error(`the lock holder exited before locking: ${r.stderr}`)));
  });
  return { locked, done, release: () => fs.writeFileSync(signal, ''), kill: () => child.kill() };
}

// Run `fn` with the write-lock probe releasing the writer at `site`; always
// stop the writer and wait for it before the caller removes the fixture.
async function raced(t, sql, site, fn) {
  const writer = holdLock(t, sql);
  const sites = [];
  try {
    await writer.locked;
    store.setProbe('write-lock', at => { sites.push(at); if (at === site) writer.release(); });
    const result = fn();
    const done = await writer.done;
    assert.strictEqual(done.status, 0, done.stderr);
    assert.strictEqual(sites[0], site, `the first write was at ${sites[0]}, not ${site}`);
    assert.ok(done.signalled, `the ${site} write never released the writer`);
    return result;
  } finally {
    store.setProbe('write-lock', null);
    writer.kill();
    await writer.done;
  }
}

for (const [name, previous] of [['no owner', null], ['an owner that is gone', 'w1:gone']]) {
  test(`a claim judged against ${name} while another commits its own re-judges and takes nothing`, async () => {
    const t = setup();
    const d = t.open();
    try {
      if (previous) d.prepare("INSERT INTO owner (id, pane_id, at) VALUES (1, ?, '2026-01-01T00:00:00Z')").run(previous);
      const judged = [];
      const first = await raced(t, "INSERT INTO owner (id, pane_id, at) VALUES (1, 'w1:rival', '2026-11-23T00:00:00Z') " +
        'ON CONFLICT(id) DO UPDATE SET pane_id = excluded.pane_id, at = excluded.at', 'claim',
      () => store.claimOwner(d, { pane_id: 'w1:me' }, held => { judged.push(held.pane_id); return false; }));
      assert.deepStrictEqual(judged, previous ? [previous] : [], 'judged the state from before the rival committed');
      assert.strictEqual(first.claimed, false);
      assert.strictEqual(first.changed, true, 'the owner changed after it was judged');
      assert.strictEqual(store.getOwner(d).pane_id, 'w1:rival', 'the rival keeps its claim');
      const again = store.claimOwner(d, { pane_id: 'w1:me' }, held => held.pane_id === 'w1:rival');
      assert.strictEqual(again.claimed, false);
      assert.strictEqual(store.getOwner(d).pane_id, 'w1:rival');
    } finally { d.close(); t.cleanup(); }
  });
}

async function inCliEnv(env, run) {
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try { return await run(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('a status report checks the launch after it gets the write lock', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Current worker', '--request', 'inspect', '--reason', 'r']));
    const status = await inCliEnv({ ...t.env, ...t.worker(1) }, () =>
      raced(t, "UPDATE sessions SET launch_token = 'replacement' WHERE id = 1", 'report',
        () => main(['report', '--resolved', '--summary', 'late report'])));
    assert.strictEqual(status, 3);
    assert.strictEqual(t.row(1).launch_token, 'replacement');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.row(1).summary, null);
  } finally { t.cleanup(); }
});

test('worker completion checks for additional work committed before its report lock', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Current worker', '--request', 'first', '--reason', 'r']));
    const pending = JSON.stringify([held('a committed follow-up')]);
    const status = await inCliEnv({ ...t.env, ...t.worker(1) }, () =>
      raced(t, `UPDATE sessions SET pending = '${pending}', pending_rev = pending_rev + 1 WHERE id = 1`, 'report',
        () => main(['report', '--resolved', '--summary', 'First answer only', '--json'])));
    assert.strictEqual(status, 0);
    const row = t.row(1);
    assert.strictEqual(row.status, 'open');
    assert.strictEqual(row.resolved_at, null);
    assert.strictEqual(row.summary, 'First answer only');
    assert.strictEqual(row.pending, pending);
  } finally { t.cleanup(); }
});

test('worker completion reads the latest submitted receipt after taking its write lock', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Current worker', '--request', 'A', '--reason', 'r']));
    const receipt = promptReceipt(promptCalls(t)[0][3]);
    let sent;
    store.setProbe('write-lock', site => {
      if (site !== 'report') return;
      sent = json(t.run(['send', 'S1', '--request', 'B', '--reason', 'r', '--json']));
      assert.strictEqual(t.row(1).pending, null);
    });
    const status = await inCliEnv({ ...t.env, ...t.worker(1) }, () =>
      main(['report', '--resolved', '--prompt-claim', receipt, '--summary', 'A only', '--json']));
    assert.strictEqual(status, 0);
    assert.strictEqual(sent.action, 'sent');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(t.row(1).summary, 'A only');
  } finally {
    store.setProbe('write-lock', null);
    t.cleanup();
  }
});

test('reconcile cannot clear a placement changed since the missing-pane observation', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Old placement', '--request', 'inspect', '--reason', 'r']));
    ok(t.run(['resolve', 'S1']));
    t.patchHerdr(s => { delete s.panes[t.row(1).pane_id]; });
    const status = await inCliEnv(t.env, () => raced(t,
      "UPDATE sessions SET pane_id = 'w1:replacement', launch_token = 'replacement' WHERE id = 1", 'reconcile-resolved',
      () => main(['reconcile', '--json'])));
    assert.strictEqual(status, 0);
    assert.strictEqual(t.row(1).pane_id, 'w1:replacement');
    assert.strictEqual(t.row(1).status, 'resolved');
    assert.ok(!t.events(1).includes('pane-gone'));
  } finally { t.cleanup(); }
});

test('stop does not clear a replacement placement committed just before its write lock', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Old placement', '--request', 'inspect', '--reason', 'r']));
    t.patchHerdr(s => { delete s.panes[t.row(1).pane_id]; });
    const status = await inCliEnv(t.env, () => raced(t,
      "UPDATE sessions SET pane_id = 'w1:replacement' WHERE id = 1", 'stop-placement',
      () => main(['stop', 'S1', '--force', '--json'])));
    assert.strictEqual(status, 1);
    assert.strictEqual(t.row(1).pane_id, 'w1:replacement');
    assert.ok(!t.events(1).includes('pane-gone'));
  } finally { t.cleanup(); }
});

test('a v3 migration binds only placements that were still owned', () => {
  const t = setup();
  try {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(t.db), { recursive: true });
    const old = new DatabaseSync(t.db);
    old.exec(store.MIGRATIONS.slice(1, 4).join('\n'));
    old.exec('PRAGMA user_version = 3');
    const insert = old.prepare(`INSERT INTO sessions (title, intent, harness, cwd, started_at, last_active_at, pane_id, agent_name, launch_token)
      VALUES ('t', 'i', 'claude', '/x', 'a', 'a', ?, ?, 'old-launch')`);
    insert.run('w1:owned', 'orch-s1');
    insert.run('w1:adopted', null);
    old.close();
    assert.strictEqual(t.row(1).launch_pane_id, 'w1:owned');
    assert.strictEqual(t.row(2).launch_pane_id, null);
    const report = json(t.run(['report', '--resolved', '--summary', 'still owned', '--json'], t.worker(1)));
    assert.strictEqual(report.completion, 'deferred', 'the owned launch can report but its old work is ambiguous');
    assert.strictEqual(t.row(1).summary, 'still owned');
    assert.strictEqual(t.run(['report', '--resolved'], t.worker(2)).status, 3);
  } finally { t.cleanup(); }
});

// The v3 CLI could adopt an agent with a matching conversation and a tab ID
// but no pane ID, retaining the original launch token and clearing agent_name.
function v3TabOnly(t, status) {
  const { DatabaseSync } = require('node:sqlite');
  const native = '8c92b52a-94a7-4dc5-8bd1-beec686397ac';
  const tab = 'w2:t17'; // Not the owner's workspace or tab.
  const transcript = path.join(t.dir, `${native}.jsonl`);
  const worktree = path.join(t.dir, 'legacy-worktree');
  const pending = [held('[orchestrator S1] Continue held work')];
  const resolvedAt = status === 'resolved' ? '2026-12-01T11:00:00.000Z' : null;
  fs.mkdirSync(worktree);
  fs.writeFileSync(transcript, '{}\n');
  fs.mkdirSync(path.dirname(t.db), { recursive: true });
  const old = new DatabaseSync(t.db);
  try {
    old.exec(store.MIGRATIONS.slice(1, 4).join('\n'));
    old.exec('PRAGMA user_version = 3');
    old.prepare(`INSERT INTO owner (id, pane_id, tab_id, workspace_id, agent_session, at)
      VALUES (1, 'w1:p0', 'w1:t0', 'w1', 'orch-session', 'v3')`).run();
    old.prepare(`INSERT INTO sessions (title, intent, harness, cwd, started_at, last_active_at,
      status, resolved_at, tab_id, native_session_id, transcript_path, pending, worktree, launches, launch_token, summary, ticket)
      VALUES ('Legacy', 'Fix a bug', 'claude', ?, 'a', 'a', ?, ?, ?, ?, ?, ?, ?, 1, 'old-launch', 'Saved work', 'FAC-1')`)
      .run(t.dir, status, resolvedAt, tab, native, transcript, JSON.stringify(pending), worktree);
    store.addPrompt(old, 1, 'Original work');
  } finally { old.close(); }
  return { tab, native, transcript, pending, worktree, resolvedAt };
}

for (const status of ['open', 'resolved']) {
  test(`a migrated v3 ${status} tab-only placement can be reconciled without changing the work`, () => {
    const t = setup();
    try {
      const { tab, native, transcript, pending, worktree, resolvedAt } = v3TabOnly(t, status);
      const inspected = json(t.run(['status', 'S1', '--json'])); // Normal CLI migration.
      assert.strictEqual(inspected.live, 'unknown');
      assert.strictEqual(inspected.cleanup, status === 'resolved' ? 'deferred' : undefined);
      assert.match(inspected.note, /legacy tab w2:t17.*run reconcile/);
      const before = t.row(1);
      assert.strictEqual(before.tab_id, tab);
      assert.strictEqual(before.pane_id, null);
      assert.strictEqual(before.launch_pane_id, null);
      assert.strictEqual(before.native_session_id, native);
      assert.strictEqual(before.transcript_path, transcript);
      assert.strictEqual(before.worktree, worktree);
      assert.strictEqual(before.resolved_at, resolvedAt);
      assert.deepStrictEqual(store.pendingOf(before), pending);

      for (const flags of [[], ['--force']]) {
        const stop = t.run(['stop', 'S1', ...flags]);
        assert.strictEqual(stop.status, 1);
        assert.match(stop.stderr, /legacy tab w2:t17.*run reconcile/);
      }
      if (status === 'open') {
        for (const [cmd, flags] of [['resume', []], ['relaunch', ['--request', 'continue']]]) {
          const launch = t.run([cmd, 'S1', '--reason', 'r', ...flags]);
          assert.strictEqual(launch.status, 1);
          assert.match(launch.stderr, /legacy tab w2:t17.*run reconcile/);
        }
      }
      assert.deepStrictEqual(t.row(1), before);
      assert.deepStrictEqual(t.trace(), [], 'the blocked commands do not contact Herdr');

      assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: [] });
      const expected = { ...before, tab_id: null, routing_rev: before.routing_rev + 1 };
      assert.deepStrictEqual({ ...t.row(1) }, expected);
      const cleared = json(t.run(['status', 'S1', '--json']));
      assert.strictEqual(cleared.cleanup, undefined);
      assert.deepStrictEqual(cleared.prompts, inspected.prompts);
      assert.ok(cleared.events.some(e => e.kind === 'tab-gone' && e.detail === tab));
      assert.strictEqual(cleared.status, status);
      assert.deepStrictEqual(t.trace(), [['agent', 'list'], ['tab', 'get', tab]], 'recovery is read-only in Herdr');

      if (status === 'open') {
        t.patchHerdr(s => { s.written = [native]; });
        const resumed = json(t.run(['resume', 'S1', '--reason', 'continue held work', '--json']));
        assert.strictEqual(resumed.session, 'S1');
        assert.strictEqual(resumed.action, 'resumed');
        assert.deepStrictEqual(t.herdrState().panes[resumed.pane_id].args.slice(0, 2), ['--resume', native]);
        assert.deepStrictEqual(t.herdrState().prompts.map(p => withoutReceipt(p.text)), pending.map(p => p.text));
        assert.strictEqual(t.row(1).native_session_id, native);
        assert.strictEqual(t.row(1).pending, null);
      } else {
        assert.match(t.run(['resume', 'S1', '--reason', 'r']).stderr, /S1 is resolved/);
        assert.deepStrictEqual({ ...t.row(1) }, expected);
      }
      assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
    } finally { t.cleanup(); }
  });
}

test('legacy recovery requires a definitive tab.get error for the exact tab, not an empty agent list', () => {
  const t = setup();
  try {
    const { tab } = v3TabOnly(t, 'open');
    const before = t.row(1);
    t.patchHerdr(s => {
      s.hideAgentFromList = 'w1:p0';
      s.panes.other = { pane_id: 'w2:p2', tab_id: tab, agent: null };
    });
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: [], adopted: [] }, 'an agentless tab remains recorded');
    assert.deepStrictEqual(t.row(1), before);
    t.patchHerdr(s => { delete s.panes.other; });
    const id = 'cli:tab:get';
    const error = { code: 'tab_not_found', message: `tab ${tab} not found` };
    for (const [status, body] of [
      [1, 'socket error'], [0, ''], [0, { id, result: {} }],
      [0, { id, result: { tab: { tab_id: 'w2:t18' } } }],
      [1, { id: 'cli:tab:close', error }], [0, { id, error }], [2, { id, error }],
      [1, { id, error: { ...error, message: 'tab w2:t18 not found' } }],
    ]) {
      t.patchHerdr(s => { s.tabGetReply = { status, body: typeof body === 'string' ? body : JSON.stringify(body) }; });
      const out = json(t.run(['reconcile', '--json']));
      assert.deepStrictEqual(out.closed, []);
      assert.match(out.unchecked[0], /^S1: herdr/);
      assert.deepStrictEqual(t.row(1), before);
      assert.deepStrictEqual(t.trace().slice(-2), [['agent', 'list'], ['tab', 'get', tab]]);
    }
    assert.ok(!t.events(1).includes('tab-gone'));
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
  } finally { t.cleanup(); }
});

test('a confirmed missing legacy tab cannot clear a newer owner claim or placement', async () => {
  for (const [status, winner] of [['open', 'owner'], ['resolved', 'placement'], ['open', 'placement ABA']]) {
    const t = setup();
    try {
      const { tab } = v3TabOnly(t, status);
      const before = t.row(1);
      t.patchHerdr(s => { s.holdTabGet = tab; });
      let current;
      const out = json(await duringHerdrCall(t, ['reconcile'], () => {
        if (winner === 'owner') reacquire(t);
        else {
          t.patchRow(1, { tab_id: 'w3:t9', pane_id: 'w3:p4' });
          if (winner === 'placement ABA') t.patchRow(1, { tab_id: tab, pane_id: null });
        }
        current = t.row(1);
      }));
      assert.deepStrictEqual(out.closed, []);
      assert.match(out.unchecked[0], winner === 'owner' ? /owner claim changed/ : /changed while checking/);
      assert.deepStrictEqual(t.row(1), current);
      assert.strictEqual(current.pending, before.pending);
      assert.ok(!t.events(1).includes('tab-gone'));
      assert.deepStrictEqual(t.trace(), [['agent', 'list'], ['tab', 'get', tab]]);
    } finally { t.cleanup(); }
  }
});

test('a v4 migration preserves the owner and held queue without authorizing interrupted sends', () => {
  const t = setup();
  try {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(t.db), { recursive: true });
    const old = new DatabaseSync(t.db);
    const legacy = [{ text: 'possibly sent', state: 'sending' }, held('next')];
    try {
      old.exec(store.MIGRATIONS.slice(1, 5).join('\n'));
      old.exec('PRAGMA user_version = 4');
      old.prepare('INSERT INTO owner (id, pane_id, at) VALUES (1, ?, ?)').run('w1:p0', 'v4');
      old.prepare(`INSERT INTO sessions (title, intent, harness, cwd, started_at, last_active_at, pane_id, pending, routing_rev)
        VALUES ('t', 'i', 'claude', '/x', 'a', 'a', 'w1:p1', ?, 7)`).run(JSON.stringify(legacy));
    } finally { old.close(); }
    const owner = t.owner();
    assert.strictEqual(owner.pane_id, 'w1:p0');
    assert.strictEqual(owner.at, 'v4');
    assert.ok(owner.claim_id);
    assert.strictEqual(t.row(1).pending_rev, 0);
    assert.strictEqual(t.row(1).routing_rev, 7);
    assert.deepStrictEqual(JSON.parse(t.row(1).pending), legacy);
    assert.match(t.run(['deliver', 'S1']).stderr, /delivery is unknown/);
    ok(t.run(['settle', 'S1', '--drop']));
    assert.strictEqual(t.row(1).pending_rev, 1);
    assert.deepStrictEqual(store.pendingOf(t.row(1)), [held('next')]);
    assert.strictEqual(t.owner().claim_id, owner.claim_id, 'reopening the migrated DB preserves the claim');
    assert.deepStrictEqual(t.trace(), []);
  } finally { t.cleanup(); }
});

test('a v5 migration preserves the route and queue without guessing receipts for legacy work', () => {
  const t = setup();
  try {
    const { DatabaseSync } = require('node:sqlite');
    const legacyReceipt = crypto.randomUUID();
    const pending = JSON.stringify([{ text: '[orchestrator S2] uncertain legacy turn', state: 'unknown' }]);
    fs.mkdirSync(path.dirname(t.db), { recursive: true });
    const old = new DatabaseSync(t.db);
    try {
      old.exec(store.MIGRATIONS.slice(1, 6).join('\n'));
      old.exec('PRAGMA user_version = 5');
      old.exec("INSERT INTO owner (id, pane_id, at, claim_id) VALUES (1, 'w1:p0', 'v5', 'existing-owner')");
      const insert = old.prepare(`INSERT INTO sessions (title, intent, harness, cwd, started_at, last_active_at, launches,
        pane_id, launch_pane_id, launch_token, native_session_id, pending, pending_rev, routing_rev, summary)
        VALUES ('Legacy', 'A', 'claude', ?, 'v5', 'v5', 1, ?, ?, ?, ?, ?, 9, 7, 'saved')`);
      for (const id of [1, 2]) insert.run(t.dir, `w1:p${id}`, `w1:p${id}`, `legacy-${id}`, `native-${id}`, id === 2 ? pending : null);
    } finally { old.close(); }
    t.patchHerdr(s => {
      s.panes['w1:p1'] = { pane_id: 'w1:p1', agent: 'claude', agent_status: 'idle', agent_session: { kind: 'id', value: 'native-1' } };
    });
    const complete = (id, receipt) => json(t.run(['report', '--summary', 'legacy report', '--resolved', '--json',
      ...(receipt ? ['--prompt-claim', receipt] : [])], t.worker(id)));
    assert.strictEqual(t.row(2).pending, pending);
    assert.strictEqual(t.row(1).pending, null);
    assert.strictEqual(t.row(1).summary, 'saved');
    assert.strictEqual(t.row(1).pending_rev, 9);
    assert.strictEqual(t.row(1).routing_rev, 7);
    assert.strictEqual(t.owner().claim_id, 'existing-owner');
    assert.strictEqual(complete(1).completion, 'deferred');
    assert.strictEqual(complete(1, legacyReceipt).completion, 'deferred');
    assert.strictEqual(t.row(1).summary, 'legacy report');
    assert.strictEqual(t.row(1).status, 'open');
    assert.strictEqual(complete(2, legacyReceipt).completion, 'deferred');
    ok(t.run(['settle', 'S2', '--drop']));
    assert.strictEqual(t.row(2).pending, null);
    assert.strictEqual(complete(2).completion, 'deferred', 'dropping a legacy unknown entry does not prove an answer');
    assert.strictEqual(json(t.run(['resolve', 'S2', '--json'])).cleanup, 'deferred', 'explicit owner override remains available');
    assert.strictEqual(t.row(2).status, 'resolved');
    assert.deepStrictEqual(t.trace(), []);

    ok(t.run(['send', 'S1', '--request', 'Distinct new work B', '--reason', 'r']));
    assert.strictEqual(t.row(1).pending, null);
    assert.strictEqual(complete(1).completion, 'deferred');
    assert.strictEqual(complete(1, promptReceipt(promptCalls(t)[0][3])).status, 'resolved');
    assert.strictEqual(promptCalls(t).length, 1, 'migration did not replay legacy work');
  } finally { t.cleanup(); }
});

test('a compaction that waits on another writer counts both', async () => {
  const t = setup();
  const d = t.open();
  try {
    const id = store.createSession(d, { title: 'busy', intent: 'i', harness: 'claude', native_session_id: 'c-1', cwd: t.dir });
    await raced(t, `UPDATE sessions SET compactions = compactions + 1 WHERE id = ${id}`, 'hook', () => {
      assert.strictEqual(store.getSession(d, id).compactions, 0, 'the other compaction is not visible yet');
      store.recordHookEvent(d, id, { kind: 'compact', detail: 'auto' });
    });
    assert.strictEqual(store.getSession(d, id).compactions, 2);
  } finally { d.close(); t.cleanup(); }
});

test('an opener that read version 0 while another created the schema does not create it again', async () => {
  const t = setup();
  let d = null;
  try {
    fs.mkdirSync(path.dirname(t.db), { recursive: true });
    // The connection is kept as soon as it opens, so a failed check still closes it.
    await raced(t, `CREATE TABLE sessions (id INTEGER PRIMARY KEY); PRAGMA user_version = ${store.SCHEMA_VERSION}`, 'open',
      () => { d = store.open(t.db); });
    assert.strictEqual(d.prepare('PRAGMA user_version').get().user_version, store.SCHEMA_VERSION);
  } finally { if (d) d.close(); t.cleanup(); }
});

// A version-1 record, as PR #38 wrote it, with one session.
function writeVersion1(t) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(t.db), { recursive: true });
  const old = new DatabaseSync(t.db);
  old.exec(store.MIGRATIONS[1]);
  old.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 1');
  old.prepare("INSERT INTO sessions (title, intent, harness, native_session_id, cwd, started_at, last_active_at) VALUES ('t', 'i', 'claude', 'c-1', '/x', 'a', 'a')").run();
  old.close();
}

test('an opener that read version 1 while another migrated it does not migrate it again', async () => {
  const t = setup();
  let d = null;
  try {
    writeVersion1(t);
    const migrate = `${store.MIGRATIONS.slice(2).join('\n')}; PRAGMA user_version = ${store.SCHEMA_VERSION}`;
    await raced(t, migrate, 'open', () => { d = store.open(t.db); });
    assert.strictEqual(d.prepare('PRAGMA user_version').get().user_version, store.SCHEMA_VERSION);
    assert.strictEqual(store.getSession(d, 1).title, 't');
  } finally { if (d) d.close(); t.cleanup(); }
});

test('an opener that read version 1 while a newer brainfab migrated past it refuses, and leaves the version alone', async () => {
  const t = setup();
  try {
    writeVersion1(t);
    const newer = store.SCHEMA_VERSION + 1;
    let refused = null;
    await raced(t, `PRAGMA user_version = ${newer}`, 'open', () => {
      try { store.open(t.db).close(); } catch (err) { refused = err; }
    });
    assert.match(String(refused && refused.message), new RegExp(`has schema ${newer}; this orchestrator knows ${store.SCHEMA_VERSION}`));
    const { DatabaseSync } = require('node:sqlite');
    const check = new DatabaseSync(t.db);
    assert.strictEqual(check.prepare('PRAGMA user_version').get().user_version, newer);
    check.close();
  } finally { t.cleanup(); }
});

test('a migrated record keeps a standing successor, and not one from before a reopen', () => {
  for (const parentStatus of ['superseded', 'open']) {
    const t = setup();
    try {
      // As PR #38 left it: S1 was superseded by S2, whose worker is live; or S1 was reopened since.
      const { DatabaseSync } = require('node:sqlite');
      fs.mkdirSync(path.dirname(t.db), { recursive: true });
      const old = new DatabaseSync(t.db);
      old.exec(store.MIGRATIONS[1]);
      old.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 1');
      const insert = old.prepare(`INSERT INTO sessions (title, intent, harness, native_session_id, cwd, started_at, last_active_at, status, parent_id, launches, tab_id, pane_id)
        VALUES (?, 'i', 'claude', ?, '/x', 'a', 'a', ?, ?, ?, ?, ?)`);
      insert.run('Site', 'c-1', parentStatus, null, 1, null, null);
      insert.run('Site 2', 'c-2', 'open', 1, 1, 'w1:t50', 'w1:p50');
      old.close();
      ok(t.run(['start']));
      t.patchHerdr(s => { s.panes['w1:p50'] = { pane_id: 'w1:p50', tab_id: 'w1:t50', agent: 'claude', agent_status: 'idle', agent_session: { kind: 'id', value: 'c-2' }, env: [] }; });
      t.patchHerdr(s => { s.failStart = 'failed'; });
      assert.match(t.run(['new', '--from', 'S1', '--title', 'Site 3', '--request', 'the header', '--reason', 'r']).stderr, /no worker remains/);
      assert.strictEqual(t.row(1).status, parentStatus, parentStatus === 'superseded'
        ? 'S2 still supersedes S1 after the upgrade' : 'a parent reopened before the upgrade is left open');
    } finally { t.cleanup(); }
  }
});

test('a recorder migrates a version-1 record it opens, and stays silent on a newer one', () => {
  const t = setup();
  try {
    writeVersion1(t);
    const prompt = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'c-1', prompt: 'hello from the worker' });
    const r = ok(t.run(['hook', 'claude'], { ORCHESTRATOR_SESSION: '1' }, prompt));
    assert.strictEqual(r.stdout + r.stderr, '');
    const d = t.open();
    assert.strictEqual(d.prepare('PRAGMA user_version').get().user_version, store.SCHEMA_VERSION);
    assert.deepStrictEqual(store.recentPrompts(d, 1, 5).map(p => p.text), ['hello from the worker']);
    d.exec(`PRAGMA user_version = ${store.SCHEMA_VERSION + 1}`);
    d.close();
    const newer = ok(t.run(['hook', 'claude'], { ORCHESTRATOR_SESSION: '1' }, prompt));
    assert.strictEqual(newer.stdout + newer.stderr, '', 'a recorder never prints');
    assert.match(fs.readFileSync(`${t.db}.hook.log`, 'utf8'), /claude prompt: .*Update brainfab/);
    assert.match(t.run(['find']).stderr, /Update brainfab/);
  } finally { t.cleanup(); }
});

// ─── Status, stop, report ────────────────────────────────────────────────────

function unsupportedNode(t) {
  // Use an isolated real 22.14.0 when supplied; exercise the same guard in CI.
  const old = process.env.ORCHESTRATOR_TEST_NODE_22_14;
  if (old) return path.resolve(old);
  const preload = path.join(t.dir, 'node-version.cjs');
  fs.writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: '22.14.0' });\n` +
    `Object.defineProperty(process, 'version', { value: 'v22.14.0' });`);
  const shim = path.join(t.dir, 'node-22.14');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${quote(process.execPath)} --require ${quote(preload)} "$@"\n`, { mode: 0o755 });
  return shim;
}

test('an unsupported Node refuses before record or Herdr effects', () => {
  const t = setup();
  try {
    const node = unsupportedNode(t);
    const run = (args, extra, input) => spawnSync(node, [CLI, ...args], { env: { ...t.env, ...extra }, encoding: 'utf8', cwd: t.dir, input });
    const refused = run(['start']);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.stderr, /unsupported; the orchestrator needs Node 22\.15\+/);
    assert.ok(!fs.existsSync(path.dirname(t.db)), 'start did not create a record or its directory');
    assert.deepStrictEqual(t.trace(), []);

    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const row = t.row(1);
    const owner = t.owner();
    const trace = t.trace();
    const files = fs.readdirSync(path.dirname(t.db));
    assert.match(run(['status', 'S1', '--ask']).stderr, /unsupported/);
    const hook = ok(run(['hook', 'pi'], t.worker(1), JSON.stringify({ kind: 'prompt', text: 'not recorded' })));
    assert.strictEqual(hook.stdout + hook.stderr, '', 'the unsupported hook remains silent');
    assert.deepStrictEqual(t.row(1), row);
    assert.deepStrictEqual(t.owner(), owner);
    assert.deepStrictEqual(t.trace(), trace);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(t.db)), files, 'no marker or hook log was made');
    assert.deepStrictEqual(json(t.run(['status', 'S1', '--json'])).prompts, []);
  } finally { t.cleanup(); }
});

function unsupportedPath(t) {
  const bin = path.join(t.dir, 'path bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(unsupportedNode(t), path.join(bin, 'node'));
  return `${bin}:${t.env.PATH}`;
}

const v3Guidance =
  'Keep its record current: run `node "$ORCHESTRATOR_CLI" report --summary "<what this session is for, what is done, what remains>"` ' +
  'when that changes and before you stop for the user. Add `--ticket <id>` once you verify it is this assignment’s ticket, ' +
  '`--worktree <path>` once you have created your worktree (or when it changes), and `--resolved` when ' +
  'its ticket is Done or its PR is merged. A ticket or title report can affect the next tab created, not this one. Never close this tab yourself.';
const v3Brief = (id, title, request) =>
  `[orchestrator S${id}] ${request}\n\nThe orchestrator started you as the worker for session S${id}: "${title}".\n${v3Guidance}`;
const v3Persona = (id, persona) =>
  `/brainfab ${persona} [orchestrator S${id}] Adopt this persona and declare; the brief follows in the next message.`;

function openV3(t) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(t.db), { recursive: true });
  const db = new DatabaseSync(t.db);
  db.exec(store.MIGRATIONS.slice(1, 4).join('\n'));
  db.exec('PRAGMA user_version = 3');
  return db;
}

test('a never-delivered v3 brief resumes with pinned reporting and its user text and persona intact', () => {
  const t = setup();
  try {
    const request = 'Explain the result.\n\nPreserve this literal example: `node "$ORCHESTRATOR_CLI" report`.\n  Keep indentation.';
    const title = 'Legacy brief';
    const persona = 'web-engineer';
    // The base v3 brief generator did not have a separate request field.
    const assignment = `[orchestrator S1] ${request}`;
    const legacy = v3Brief(1, title, request);
    const setupPersona = v3Persona(1, persona);
    const pending = JSON.stringify([held(setupPersona), held(legacy)]);
    const old = openV3(t);
    try {
      old.prepare(`INSERT INTO sessions (id, title, intent, persona, harness, cwd, native_session_id, started_at, last_active_at, pending)
        VALUES (1, ?, ?, ?, 'claude', ?, ?, 'a', 'a', ?)`).run(title, request, persona, t.dir, crypto.randomUUID(), pending);
      old.prepare(`INSERT INTO sessions (id, title, intent, harness, cwd, started_at, last_active_at, status)
        VALUES (2, 'Other', 'Other', 'claude', ?, 'a', 'a', 'resolved')`).run(t.dir);
      store.addPrompt(old, 2, legacy);
    } finally { old.close(); }
    ok(t.run(['start']));
    assert.strictEqual(t.row(1).pending, pending, 'schema migration does not rewrite the queue');
    assert.strictEqual(t.row(1).launches, 0);

    const results = path.join(t.dir, 'reports.jsonl');
    t.patchHerdr(s => { s.onPromptAccepted = scriptedWorker(t, `
if (!prompt.startsWith('/brainfab ')) {
  save(shell('node "$ORCHESTRATOR_CLI" report --summary "wrong runtime" --resolved'));
  save(report('Verified legacy answer'));
  save(report('Legacy assignment fully answered', '--resolved'));
}
`, results); });
    const started = json(t.run(['resume', 'S1', '--reason', 'resume held brief', '--json'], { PATH: unsupportedPath(t) }));
    assert.strictEqual(started.action, 'started');
    const calls = promptCalls(t);
    assert.deepStrictEqual(calls.map(call => [call[2], call.includes('--wait')]), [[started.pane_id, true], [started.pane_id, false]]);
    assert.strictEqual(calls[0][3], setupPersona);
    const delivered = calls[1][3];
    assert.ok(delivered.startsWith(`${assignment}\n\n`), 'exact original user request including the quoted old command');
    assert.doesNotMatch(delivered, /Keep its record current: run `node /);
    assert.match(delivered, /a ticketless assignment is fully answered with no follow-up pending/);
    const [bare, summary, completion] = workerResults(results);
    assert.strictEqual(bare.status, 1);
    assert.match(bare.stderr, /v22\.14\.0 is unsupported/);
    assert.match(summary.command, /^"\$ORCHESTRATOR_NODE" "\$ORCHESTRATOR_CLI" report --prompt-claim /);
    assert.strictEqual(json(summary).status, 'open');
    const resolved = json(completion);
    assert.strictEqual(resolved.session, 'S1');
    assert.strictEqual(resolved.status, 'resolved', 'the worker can resolve while only its own accepted claim is in flight');
    const row = t.row(1);
    assert.strictEqual(row.summary, 'Legacy assignment fully answered');
    assert.ok(row.resolved_at);
    assert.strictEqual(row.pane_id, started.pane_id);
    assert.strictEqual(row.pending, null);
    assert.strictEqual(t.row(2).summary, null);
    const d = t.open();
    try {
      assert.strictEqual(d.prepare('PRAGMA user_version').get().user_version, store.SCHEMA_VERSION);
      assert.deepStrictEqual(store.recentPrompts(d, 2).map(p => p.text), [legacy], 'past prompts were not rewritten');
    } finally { d.close(); }
    assert.deepStrictEqual(promptCalls(t), calls, 'the launch sent each prompt only once');
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
  } finally { t.cleanup(); }
});

test('fresh resume upgrades only the v3 child brief of nested never-delivered new --from sessions', () => {
  const t = setup();
  try {
    // v3 new --from appended priorContext verbatim and stored only text/state.
    // These are the records left when each tab creation fails before staging.
    const ancestor = v3Brief(1, 'Ancestor', 'Original background.\n  Preserve é and indentation.');
    const quoted = (id, title, intent, text) => `\n\nRelated earlier session S${id} ("${title}"):\n` +
      `- intent: ${intent}\n- no summary was recorded\n` +
      `Messages that were held for this session and never reached a worker:\n---\n${text}\n---\n` +
      'Read the ticket, its PR, and the code for the current state before acting; this summary may be stale.';
    const parentRequest = `Earlier assignment.\n\n---\n  Literal example:\n${v3Brief(3, 'Child', 'A quoted example.')}\n\n  End of quote.`;
    const parent = v3Brief(2, 'Parent', parentRequest) + quoted(1, 'Ancestor', 'Original background.', ancestor);
    const context = quoted(2, 'Parent', 'Earlier assignment.', parent);
    const request = `Answer the child only.\n\n  Keep indentation and this literal example:\n${v3Guidance}\n  End of example.`;
    const legacy = v3Brief(3, 'Child', request) + context;
    const persona = v3Persona(3, 'web-engineer');
    const ancestorQueue = JSON.stringify([held(ancestor)]);
    const parentQueue = JSON.stringify([held(v3Persona(2, 'backend-engineer')), held(parent)]);
    const childQueue = JSON.stringify([held(persona), held(legacy)]);
    const old = openV3(t);
    try {
      const insert = old.prepare(`INSERT INTO sessions
        (id, title, intent, persona, harness, cwd, native_session_id, parent_id, started_at, last_active_at, pending)
        VALUES (?, ?, ?, ?, 'claude', ?, ?, ?, 'a', 'a', ?)`);
      insert.run(1, 'Ancestor', 'Original background.', null, t.dir, crypto.randomUUID(), null, ancestorQueue);
      insert.run(2, 'Parent', 'Earlier assignment.', 'backend-engineer', t.dir, crypto.randomUUID(), 1, parentQueue);
      insert.run(3, 'Child', 'Answer the child only.', 'web-engineer', t.dir, crypto.randomUUID(), 2, childQueue);
    } finally { old.close(); }
    ok(t.run(['start']));
    assert.strictEqual(t.row(3).pending, childQueue, 'the schema migration did not rewrite the brief');
    assert.strictEqual(t.row(3).launches, 0);
    const snapshotFile = path.join(t.dir, 'staged-child.json');
    t.patchHerdr(s => { s.onStart = startupHook(t, 3, null, snapshotFile); });

    const started = json(t.run(['resume', 'S3', '--reason', 'deliver held child brief', '--json']));
    assert.strictEqual(started.action, 'started');
    const calls = promptCalls(t);
    assert.deepStrictEqual(calls.map(call => [call[2], call.includes('--wait')]), [[started.pane_id, true], [started.pane_id, false]]);
    assert.strictEqual(calls[0][3], persona);
    const staged = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    assert.strictEqual(store.pendingOf(staged)[1].request, request, 'recover the exact request from v3 text');
    const delivered = calls[1][3];
    const prefix = `[orchestrator S3] ${request}\n\nThe orchestrator started you as the worker for session S3: "Child".\n`;
    assert.ok(delivered.startsWith(prefix), 'the user request, including its example, is untouched');
    assert.ok(delivered.endsWith(context), 'the entire nested quotation is byte-for-byte unchanged');
    const guidance = delivered.slice(prefix.length, -context.length);
    assert.match(guidance, /^Keep its record current: run `"\$ORCHESTRATOR_NODE" "\$ORCHESTRATOR_CLI" report --prompt-claim /);
    assert.match(guidance, /ticketless assignment is fully answered with no follow-up pending/);
    assert.doesNotMatch(guidance, /run `node /);
    assert.strictEqual(t.row(3).pending, null);
    assert.strictEqual(t.row(2).pending, parentQueue);
    assert.strictEqual(t.row(1).pending, ancestorQueue);
    assert.strictEqual(t.row(2).launches, 0, 'no separate parent replay');
    assert.strictEqual(t.row(1).launches, 0);
  } finally { t.cleanup(); }
});

test('both generated worker report commands use the launch pin, not unsupported PATH Node', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    ok(t.run(['status', 'S1', '--ask']));
    const [brief, ask] = promptCalls(t).map(call => call[3]);
    const { env: tabEnv } = t.herdrState().panes[pane_id];
    const workerEnv = Object.fromEntries(tabEnv.map(entry => {
      const equals = entry.indexOf('=');
      return [entry.slice(0, equals), entry.slice(equals + 1)];
    }));
    assert.strictEqual(workerEnv.ORCHESTRATOR_NODE, process.execPath);
    const shadowPath = unsupportedPath(t);
    const shell = command => spawnSync('/bin/sh', ['-c', command], {
      cwd: t.dir, encoding: 'utf8', env: { ...t.env, ...workerEnv, HERDR_PANE_ID: pane_id, PATH: shadowPath },
    });
    const before = t.row(1);
    const bare = shell('node "$ORCHESTRATOR_CLI" report --summary "must not record" --resolved');
    assert.strictEqual(bare.status, 1);
    assert.match(bare.stderr, /v22\.14\.0 is unsupported/);
    assert.deepStrictEqual(t.row(1), before);

    const report = (prompt, summary, extra = '') => {
      const command = workerReportCommand(prompt, summary);
      assert.ok(command, 'extract the shell command from the actual generated instruction');
      ok(shell(command + extra));
      const row = t.row(1);
      assert.strictEqual(row.summary, summary);
      assert.ok(row.summary_at);
      return row;
    };
    const trace = t.trace();
    assert.strictEqual(report(brief, 'brief summary').status, 'open');
    assert.strictEqual(report(ask, 'status check summary').status, 'open');
    const resolved = report(brief, 'assignment complete', ' --resolved');
    assert.strictEqual(resolved.status, 'resolved');
    assert.ok(resolved.resolved_at);
    assert.strictEqual(resolved.pane_id, pane_id, 'resolution leaves the recorded pane in place');
    assert.deepStrictEqual(t.trace(), trace, 'reporting never contacted Herdr');
  } finally { t.cleanup(); }
});

test('status --ask is a best-effort request that never claims the summary is fresh', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix', '--reason', 'r']));
    assert.match(ok(t.run(['status', 'S1'])).stdout, /summary last reported: never/);
    ok(t.run(['report', '--summary', 'old summary'], { ORCHESTRATOR_SESSION: '1' }));
    t.patchRow(1, { summary_at: new Date(Date.now() - 3 * 3600e3).toISOString() });

    const out = ok(t.run(['status', 'S1', '--ask'])).stdout;
    assert.match(out, /^asked: yes, Herdr observed the worker idle\nsummary last reported: 3h ago/, 'a turn that did not report leaves the old age');
    assert.match(out, /tab live \(idle\)/);
    assert.doesNotMatch(out, /refreshed/);
    assert.deepStrictEqual(promptCalls(t).at(-1).slice(4), ['--wait', '--timeout', '300000']);

    const report = t.workerCommand(1, "report --summary 'footer done'");
    t.patchHerdr(s => { s.onPromptWait = report; s.waitStatus = 'done'; });
    const updated = json(t.run(['status', 'S1', '--ask', '--json']));
    assert.match(updated.asked, /Herdr observed the worker done/);
    assert.strictEqual(updated.live, 'done');
    assert.strictEqual(updated.summary, 'footer done');
    assert.notStrictEqual(updated.summary_at, null);

    t.patchHerdr(s => { s.onPromptWait = null; s.promptPlan = ['reject']; });
    const refused = ok(t.run(['status', 'S1', '--ask'])).stdout;
    assert.match(refused, /^asked: no: .*agent w1:p1 is blocked/);
    assert.strictEqual(t.row(1).pending, null, 'an explicit refusal did not leave a probe');

    t.patchHerdr(s => { s.promptPlan = ['unknown']; });
    const unclear = json(t.run(['status', 'S1', '--ask', '--json']));
    assert.match(unclear.asked, /^unconfirmed:/);
    assert.match(unclear.status_probe, /settle S1 --drop-probe/);
    assert.deepStrictEqual(store.pendingOf(t.row(1)), []);
    ok(t.run(['settle', 'S1', '--drop-probe']));

    t.patchHerdr(s => { s.panes[first.pane_id].agent_status = 'working'; });
    const prompts = t.herdrState().prompts.length;
    assert.match(ok(t.run(['status', 'S1', '--ask'])).stdout, /^asked: no: the worker is working/);
    assert.strictEqual(t.herdrState().prompts.length, prompts);
  } finally { t.cleanup(); }
});

function assertUnverifiedLive(text) {
  assert.match(text, /S1 · open · live state unverified/);
  assert.doesNotMatch(text, /tab live \(/);
}

// Model work appearing behind the probe while its RPC is outstanding. Compare
// the raw queue to prove that success or owner recovery touches only that claim.
async function askWithHeldWork(t, { text = false, during } = {}) {
  const { result } = t.startCommand(['status', 'S1', '--ask', ...(text ? [] : ['--json'])]);
  const work = { ...held('[orchestrator S1] real work'), request: 'real work' };
  let probe;
  try {
    assert.ok(waitFor(t.lookupStarted), 'the probe reached the fake Herdr wait after pane verification');
    probe = store.probeOf(t.row(1));
    assert.strictEqual(probe.state, 'sending');
    t.patchRow(1, { pending: JSON.stringify([probe, work]) });
    during?.();
  } finally {
    t.releaseLookup();
    await result;
  }
  return { probe, work, status: text ? ok(await result).stdout : json(await result) };
}

for (const [step, code, message] of [
  ['timeout', 'timeout', 'timed out'], ['stall', 'agent_prompt_stalled', 'no working state observed'],
]) {
  for (const text of [false, true]) {
    test(`a matched Herdr ${code} leaves a nonresendable status probe (${text ? 'text' : 'JSON'})`, async () => {
      const t = setup();
      try {
        ok(t.run(['start']));
        const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
        t.patchHerdr(s => { s.holdPrompt = true; s.promptPlan = [step]; });
        const { probe, work, status } = await askWithHeldWork(t, { text });
        const expected = new RegExp(`^${text ? 'asked: ' : ''}unconfirmed: .*${message}`);
        const recovery = /do not repeat --ask\.[\s\S]*checked the worker[\s\S]*settle S1 --drop-probe/;
        if (text) {
          assert.match(status, expected);
          assertUnverifiedLive(status);
          assert.match(status, recovery);
        } else {
          assert.match(status.asked, expected);
          assert.strictEqual(status.live, 'unknown');
          assert.match(status.status_probe, recovery);
        }
        const pending = t.row(1).pending;
        assert.deepStrictEqual(JSON.parse(pending), [{ ...probe, state: 'unknown' }, work]);
        const trace = t.trace();
        assert.strictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).length, 1);
        for (const args of [
          ['status', 'S1', '--ask'], ['send', 'S1', '--request', 'not kept', '--reason', 'r'],
          ['settle', 'S1', '--resend'],
        ]) {
          const refused = t.run(args);
          assert.strictEqual(refused.status, 1, refused.stdout + refused.stderr);
          assert.match(refused.stderr, recovery);
        }
        assert.deepStrictEqual(t.trace(), trace, 'none of the refused operations issued another RPC');
        assert.strictEqual(t.row(1).pending, pending);

        // The CLI and its fake Herdr prompt call have returned. Check the same
        // pane separately: Herdr still reports idle, despite the wait failure.
        const checked = json(t.run(['status', 'S1', '--json']));
        assert.strictEqual(checked.pane_id, pane_id);
        assert.strictEqual(checked.live, 'idle');
        assert.match(checked.status_probe, recovery);
        assert.deepStrictEqual(t.trace().slice(trace.length), [['pane', 'get', pane_id]]);
        assert.strictEqual(t.run(['settle', 'S1', '--drop-probe'], { HERDR_PANE_ID: 'w1:other' }).status, 3);
        assert.strictEqual(t.row(1).pending, pending);
        assert.match(ok(t.run(['settle', 'S1', '--drop-probe'])).stdout, /status probe discarded; user prompts unchanged/);
        assert.deepStrictEqual(JSON.parse(t.row(1).pending), [work]);
        assert.deepStrictEqual(t.trace().slice(trace.length), [['pane', 'get', pane_id]], 'dropping the probe never contacts Herdr');
      } finally { t.cleanup(); }
    });
  }
}

for (const exact of [false, true]) {
  test(`a matched pane_not_found for ${exact ? 'the claimed' : 'another'} pane ${exact ? 'clears only' : 'retains'} the probe`, async () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      const target = exact ? pane_id : 'w1:p999';
      t.patchHerdr(s => {
        s.holdPrompt = true;
        s.promptRefusal = { code: 'pane_not_found', message: `pane ${target} not found` };
      });
      const { probe, work, status } = await askWithHeldWork(t);
      const trace = t.trace();
      assert.deepStrictEqual(trace.at(-2), ['pane', 'get', pane_id]);
      assert.deepStrictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).map(call => call[2]), [pane_id]);
      assert.strictEqual(status.asked, `${exact ? 'no' : 'unconfirmed'}: herdr agent prompt failed: pane ${target} not found`);
      assert.strictEqual(status.live, 'unknown');
      if (exact) {
        assert.strictEqual(status.status_probe, undefined);
        assert.deepStrictEqual(JSON.parse(t.row(1).pending), [work]);
      } else {
        assert.match(status.status_probe, /do not repeat --ask/);
        const pending = JSON.stringify([{ ...probe, state: 'unknown' }, work]);
        assert.strictEqual(t.row(1).pending, pending);
        const repeat = t.run(['status', 'S1', '--ask']);
        assert.strictEqual(repeat.status, 1);
        assert.match(repeat.stderr, /do not repeat --ask/);
        assert.deepStrictEqual(t.trace(), trace);
        assert.strictEqual(t.row(1).pending, pending);
      }
    } finally { t.cleanup(); }
  });
}

test('plain status preserves the recovery record through unverified pane lookups', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    ok(t.run(['report', '--summary', 'durable recovery summary'], t.worker(1)));
    t.patchHerdr(s => { s.promptPlan = ['timeout']; });
    const ask = json(t.run(['status', 'S1', '--ask', '--json']));
    assert.match(ask.asked, /^unconfirmed: .*timed out/);
    const recovery = /do not repeat --ask\.[\s\S]*checked the worker[\s\S]*settle S1 --drop-probe/;
    const row = t.row(1);
    assert.strictEqual(store.probeOf(row).state, 'unknown');
    const from = t.trace().length;
    const failures = [
      [{ status: 0, body: { id: 'cli:pane:get', result: {} } }, `herdr did not verify pane ${pane_id}`],
      [{ status: 1, body: 'socket disconnected' }, 'herdr pane get failed: socket disconnected'],
    ];
    for (const [reply, diagnostic] of failures) {
      t.patchHerdr(s => { s.paneGetReply = { ...reply, target: pane_id }; });
      const status = json(t.run(['status', 'S1', '--json']));
      assert.strictEqual(status.pane_id, pane_id);
      assert.strictEqual(status.pending, row.pending);
      assert.strictEqual(status.summary, 'durable recovery summary');
      assert.strictEqual(status.live, 'unknown');
      assert.strictEqual(status.pane_state, 'unverified');
      assert.strictEqual(status.pane_lookup_error, diagnostic);
      assert.match(status.status_probe, recovery);
      const text = ok(t.run(['status', 'S1'])).stdout;
      assertUnverifiedLive(text);
      assert.match(text, /summary: durable recovery summary/);
      assert.ok(text.includes(`pane lookup: ${diagnostic}`));
      assert.match(text, recovery);
      const refused = t.run(['status', 'S1', '--ask']);
      assert.strictEqual(refused.status, 1);
      assert.match(refused.stderr, recovery);
      assert.deepStrictEqual(t.row(1), row, 'status does not settle the probe or change placement');
    }
    t.patchHerdr(s => { s.paneGetReply = null; delete s.panes[pane_id]; });
    const gone = json(t.run(['status', 'S1', '--json']));
    assert.strictEqual(gone.pane_state, 'gone');
    assert.strictEqual(gone.live, 'closed');
    assert.strictEqual(gone.pane_lookup_error, undefined);
    assert.match(gone.status_probe, recovery);
    assert.deepStrictEqual(t.row(1), row);
    assert.deepStrictEqual(t.trace().slice(from), Array.from({ length: 5 }, () => ['pane', 'get', pane_id]));

    ok(t.run(['settle', 'S1', '--drop-probe']));
    for (const [reply, diagnostic] of failures) {
      t.patchHerdr(s => { s.paneGetReply = { ...reply, target: pane_id }; });
      const before = t.row(1);
      const lookup = t.trace().length;
      const refused = t.run(['status', 'S1', '--ask']);
      assert.strictEqual(refused.status, 1);
      assert.ok(refused.stderr.includes(diagnostic));
      assert.deepStrictEqual(t.trace().slice(lookup), [['pane', 'get', pane_id]], 'lookup failure refuses even without an existing probe');
      assert.deepStrictEqual(t.row(1), before);
    }
  } finally { t.cleanup(); }
});

test('status --ask rejects a known foreign harness at preflight without a session ID', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    t.patchHerdr(s => {
      s.panes[pane_id].agent = 'codex';
      delete s.panes[pane_id].agent_session;
    });
    const from = t.trace().length;
    const before = t.row(1);
    const files = fs.readdirSync(path.dirname(t.db));
    const refused = t.run(['status', 'S1', '--ask']);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.stderr, /the pane reports a different harness/);
    assert.deepStrictEqual(t.trace().slice(from), [['pane', 'get', pane_id]]);
    assert.deepStrictEqual(t.row(1), before, 'no probe claim or queue revision changed');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(t.db)), files, 'no probe marker was made');
  } finally { t.cleanup(); }
});

const promptReply = result => JSON.stringify({ id: 'cli:agent:prompt', result });
const doneReply = (pane_id, agent_session) => promptReply({ type: 'agent_prompted',
  agent: { pane_id, agent_status: 'done', agent_session } });
for (const mismatch of ['conversation', 'harness', 'pane', null]) {
  test(`a work batch ${mismatch ? `stops for a different ${mismatch}` : 'advances after a compatible wait reply'}`, async () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      t.patchHerdr(s => { s.blockStart = true; });
      const launched = json(t.run(['new', '--json', '--title', 'Site', '--persona', 'builder', '--request', 'initial', '--reason', 'r']));
      assert.strictEqual(launched.waiting, 'user');
      const before = t.row(1);
      const owner = t.owner();
      const [persona, brief] = JSON.parse(before.pending);
      const pane = before.pane_id;
      t.patchHerdr(s => {
        s.panes[pane].agent_status = 'idle';
        const agent = { pane_id: mismatch === 'pane' ? 'w1:p9' : pane,
          agent: mismatch === 'harness' ? 'pi' : 'claude', agent_status: 'done' };
        if (mismatch === 'conversation') agent.agent_session = { kind: 'id', value: 'foreign-conversation' };
        if (mismatch === 'pane') agent.agent_session = { kind: 'id', value: before.native_session_id };
        s.waitReply = promptReply({ type: 'agent_prompted', agent });
        s.holdPromptWait = true;
      });
      const from = t.trace().length;
      const { result } = t.startCommand(['deliver', 'S1', '--json']);
      let claimed;
      try {
        assert.ok(waitFor(t.lookupStarted), 'the first work wait is in progress');
        claimed = t.row(1);
        assert.strictEqual(claimed.routing_rev, before.routing_rev);
        assert.strictEqual(claimed.pending_rev, before.pending_rev + 1);
        assert.strictEqual(JSON.parse(claimed.pending)[0].state, 'sending');
        assert.deepStrictEqual(t.owner(), owner);
      } finally {
        t.releaseLookup();
        await result;
      }
      const response = await result;
      const after = t.row(1);
      assert.deepStrictEqual(t.owner(), owner);
      assert.strictEqual(after.routing_rev, claimed.routing_rev);
      const calls = t.trace().slice(from).filter(([, verb]) => verb === 'prompt');
      const first = ['agent', 'prompt', pane, persona.text, '--wait', '--timeout', '300000'];
      if (mismatch) {
        assert.strictEqual(response.status, 1);
        assert.strictEqual(response.stdout, '');
        assert.match(response.stderr, new RegExp(`delivery stopped for verification .*different ${mismatch}`));
        assert.match(response.stderr, /delivery of the submitted prompt is unverified.*do not replay the submitted prompt/);
        assert.deepStrictEqual(calls, [first]);
        assert.strictEqual(after.pending_rev, claimed.pending_rev + 1, 'only the submitted claim settled');
        assert.strictEqual(after.pending, JSON.stringify([brief]), 'the unsent tail stays held as-is');
        if (mismatch === 'pane') {
          // After verifying the worker, deliver again: only the pending tail is sent.
          assert.strictEqual(json(t.run(['deliver', 'S1', '--json'])).action, 'delivered');
          assert.deepStrictEqual(promptCalls(t).map(promptBodyOnly), [first, ['agent', 'prompt', pane, brief.text]]);
        }
      } else {
        assert.strictEqual(json(response).action, 'delivered');
        assert.deepStrictEqual(calls.map(promptBodyOnly), [first, ['agent', 'prompt', pane, brief.text]]);
        assert.strictEqual(after.pending, null);
      }
    } finally { t.cleanup(); }
  });
}

for (const mismatch of ['harness', 'pane', null]) {
  test(`a Pi startup batch ${mismatch ? `holds for verification after a different ${mismatch} replies` : 'advances on a same-pane wait without a native ID'}`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const snapshotFile = path.join(t.dir, 'staged-row.json');
      const transcriptPath = path.join(t.dir, 'hook-recorded.jsonl');
      t.patchHerdr(s => {
        const agent = { pane_id: mismatch === 'pane' ? 'w1:p9' : firstWorkerPane,
          agent: mismatch === 'harness' ? 'claude' : 'pi', agent_status: 'idle' };
        if (mismatch === 'pane') agent.agent_session = { kind: 'path', value: transcriptPath };
        s.waitReply = promptReply({ type: 'agent_prompted', agent });
        s.piReportedPath = transcriptPath;
        s.omitPiSession = !mismatch;
        s.onStart = startupHook(t, 1, { transcriptPath }, snapshotFile);
      });
      const out = json(t.run(['new', '--json', '--harness', 'pi', '--title', 'Site', '--persona', 'builder', '--request', 'initial\nOnly this section', '--reason', 'r']));
      const staged = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      const [persona, brief] = JSON.parse(staged.pending);
      const after = t.row(1);
      const first = ['agent', 'prompt', staged.pane_id, persona.text, '--wait', '--timeout', '300000'];
      assert.strictEqual(after.pane_id, staged.pane_id);
      assert.strictEqual(after.tab_id, staged.tab_id);
      assert.strictEqual(after.routing_rev, staged.routing_rev);
      if (mismatch) {
        assert.strictEqual(out.action, 'waiting');
        assert.strictEqual(out.waiting, 'verification');
        assert.match(out.note, new RegExp(`delivery stopped for verification .*different ${mismatch}`));
        assert.match(out.note, /delivery of the submitted prompt is unverified.*status S1.*verify the worker in Herdr.*do not replay the submitted prompt/);
        assert.strictEqual(t.outcome(1), 'waiting: verification');
        assert.deepStrictEqual(promptCalls(t), [first]);
        assert.strictEqual(after.pending_rev, staged.pending_rev + 2, 'only the submitted entry was claimed and settled');
        assert.strictEqual(after.pending, JSON.stringify([brief]), 'the unsent tail stays held as-is');
      } else {
        assert.strictEqual(out.action, 'new');
        assert.deepStrictEqual(promptCalls(t).map(promptBodyOnly), [first, ['agent', 'prompt', staged.pane_id, brief.text]]);
        assert.strictEqual(after.pending, null);
      }
    } finally { t.cleanup(); }
  });
}

const wrongPiPaths = [
  ['an unrelated file under a directory containing the ID', id => `/tmp/${id}/unrelated.jsonl`],
  ['a longer filename ID containing the expected ID', id => `/tmp/2026-12-20_${id}-other.jsonl`],
];

function startPiWithNamedTranscript(t) {
  const transcriptPath = path.join(t.dir, 'worker-transcript.jsonl');
  ok(t.run(['start']));
  t.patchHerdr(s => {
    s.piReportedPath = transcriptPath;
    s.onStart = startupHook(t, 1, { transcriptPath });
  });
  const launched = json(t.run(['new', '--json', '--harness', 'pi', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
  assert.strictEqual(launched.action, 'new');
  const row = t.row(1);
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'session', version: 3, id: row.native_session_id,
    timestamp: new Date().toISOString(), cwd: t.dir }) + '\n');
  assert.strictEqual(row.transcript_path, transcriptPath);
  return row;
}

function movePiToListedPane(t, paneId, session) {
  t.patchHerdr(s => {
    const pane = s.panes[paneId];
    delete s.panes[paneId];
    s.panes['w1:p9'] = { ...pane, pane_id: 'w1:p9', tab_id: 'w1:t9', agent_session: session };
  });
}

test('status, ask, reconcile and resume agree on the exact recorded Pi transcript without the ID in its name', () => {
  const t = setup();
  try {
    const before = startPiWithNamedTranscript(t);
    const pane = before.pane_id;
    t.patchHerdr(s => { s.hideAgentFromList = pane; s.waitStatus = 'done'; });
    const from = t.trace().length;
    const plain = json(t.run(['status', 'S1', '--json']));
    assert.strictEqual(plain.pane_id, pane);
    assert.strictEqual(plain.live, 'idle');
    const asked = json(t.run(['status', 'S1', '--ask', '--json']));
    assert.strictEqual(asked.pane_id, pane);
    assert.strictEqual(asked.live, 'done');
    assert.match(asked.asked, /Herdr observed the worker done/);
    assert.strictEqual(asked.status_probe, undefined);
    const afterAsk = t.row(1);
    assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: [], adopted: [] });
    const refusal = t.run(['resume', 'S1', '--request', 'more work', '--reason', 'r']);
    assert.strictEqual(refusal.status, 1, refusal.stdout + refusal.stderr);
    assert.strictEqual(refusal.stderr.trim(), `orchestrator: S1 is already running in pane ${pane}; use send`);
    assert.deepStrictEqual(t.row(1), afterAsk, 'the original route stays recorded');
    assert.deepStrictEqual(t.trace().slice(from).map(call => call.slice(0, 3)), [
      ['pane', 'get', pane], ['pane', 'get', pane], ['agent', 'prompt', pane],
      ['agent', 'list'], ['pane', 'get', pane], ['pane', 'get', pane],
    ], 'only the probe prompts; no tab creation, agent start or close');
  } finally { t.cleanup(); }
});

for (const verb of ['reconcile', 'resume']) {
  test(`${verb} adopts an exact Pi transcript found only by agent list without starting another worker`, () => {
    const t = setup();
    try {
      const before = startPiWithNamedTranscript(t);
      movePiToListedPane(t, before.pane_id, { kind: 'path', value: before.transcript_path });
      const from = t.trace().length;
      if (verb === 'reconcile') {
        assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: ['S1'] });
        assert.deepStrictEqual(t.trace().slice(from), [['agent', 'list'], ['pane', 'get', before.pane_id]]);
      } else {
        const refusal = t.run(['resume', 'S1', '--request', 'more work', '--reason', 'r']);
        assert.strictEqual(refusal.status, 1, refusal.stdout + refusal.stderr);
        assert.match(refusal.stderr, /already running in pane w1:p9; it is adopted now/);
        assert.deepStrictEqual(t.trace().slice(from), [['pane', 'get', before.pane_id], ['agent', 'list']]);
      }
      const row = t.row(1);
      assert.strictEqual(row.pane_id, 'w1:p9');
      assert.strictEqual(row.tab_id, 'w1:t9');
      assert.strictEqual(row.transcript_path, before.transcript_path);
      assert.strictEqual(row.launch_pane_id, before.launch_pane_id, 'adoption does not bind it as the original launch pane');
    } finally { t.cleanup(); }
  });
}

for (const [name, value, wrongKind] of [...wrongPiPaths, ['missing conversation identity', null],
  ['a different harness reporting the exact native ID', id => id, true]]) {
  test(`agent list will not adopt a Pi worker with ${name}`, () => {
    const t = setup();
    try {
      const before = startPiWithNamedTranscript(t);
      movePiToListedPane(t, before.pane_id, value ? { kind: wrongKind ? 'id' : 'path', value: value(before.native_session_id) } : undefined);
      if (wrongKind) t.patchHerdr(s => { s.panes['w1:p9'].agent = 'claude'; });
      const from = t.trace().length;
      assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: [] });
      assert.strictEqual(t.row(1).pane_id, null);
      assert.deepStrictEqual(t.trace().slice(from), [['agent', 'list'], ['pane', 'get', before.pane_id]]);

      const resumed = json(t.run(['resume', 'S1', '--json', '--request', 'more work', '--reason', 'r']));
      assert.strictEqual(resumed.action, 'resumed');
      assert.notStrictEqual(resumed.pane_id, 'w1:p9');
      const panes = t.herdrState().panes;
      assert.deepStrictEqual(panes[resumed.pane_id].args.slice(0, 2), ['--session', before.transcript_path]);
      const calls = t.trace().slice(from);
      assert.deepStrictEqual(calls.filter(([, verb]) => verb === 'prompt').map(call => call[2]), [resumed.pane_id]);
      assert.ok(!calls.some(([, verb]) => verb === 'close'));
      assert.ok(panes['w1:p9'], 'the unrelated pane stays open');
    } finally { t.cleanup(); }
  });
}

for (const wrongKind of [false, true]) {
  test(`send and deliver ${wrongKind ? 'refuse a different harness' : 'accept the recorded harness'} without native identity`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const started = json(t.run(['new', '--json', '--harness', 'pi', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      const from = t.trace().length;
      t.patchHerdr(s => {
        const pane = s.panes[started.pane_id];
        delete pane.agent_session;
        if (wrongKind) pane.agent = 'claude';
      });
      const status = json(t.run(['status', 'S1', '--json']));
      assert.strictEqual(status.pane_state, 'present');
      assert.strictEqual(status.live, wrongKind ? 'unknown' : 'idle');
      const beforeSend = t.row(1);
      const sent = t.run(['send', 'S1', '--request', 'new request', '--reason', 'r']);
      if (wrongKind) {
        assert.strictEqual(sent.status, 1);
        assert.match(sent.stderr, /nothing was kept/);
        assert.deepStrictEqual(t.row(1), beforeSend);
        assert.strictEqual(t.outcome(1), 'new', 'the refusal did not record a send decision');
      } else ok(sent);

      t.patchRow(1, { pending: JSON.stringify([{ ...held('previously held work'), request: 'previously held work' }]) });
      const beforeDeliver = t.row(1);
      const delivered = t.run(['deliver', 'S1']);
      const calls = t.trace().slice(from).filter(([, verb]) => verb === 'prompt');
      if (wrongKind) {
        assert.strictEqual(delivered.status, 1);
        assert.match(delivered.stderr, /no live worker/);
        assert.deepStrictEqual(t.row(1), beforeDeliver);
        assert.deepStrictEqual(calls, [], 'neither command submitted a prompt');
      } else {
        ok(delivered);
        assert.deepStrictEqual(calls.map(call => withoutReceipt(call[3])), ['[orchestrator S1] new request', 'previously held work']);
        assert.strictEqual(t.row(1).pending, null);
      }
    } finally { t.cleanup(); }
  });
}

for (const [name, value] of wrongPiPaths) {
  test(`plain status, status --ask and send reject ${name} in the recorded Pi pane`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id } = json(t.run(['new', '--json', '--harness', 'pi', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      const before = t.row(1);
      const calls = promptCalls(t);
      t.patchHerdr(s => { s.panes[pane_id].agent_session = { kind: 'path', value: value(before.native_session_id) }; });
      const plain = json(t.run(['status', 'S1', '--json']));
      assert.strictEqual(plain.pane_state, 'present');
      assert.strictEqual(plain.live, 'unknown');
      for (const args of [['status', 'S1', '--ask'], ['send', 'S1', '--request', 'more work', '--reason', 'r']]) {
        const result = t.run(args);
        assert.strictEqual(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /no live (worker|tab)/);
      }
      assert.deepStrictEqual(t.row(1), before, 'no claim or queue revision changed');
      assert.deepStrictEqual(promptCalls(t), calls, 'nothing was sent to the other conversation');
    } finally { t.cleanup(); }
  });
}
for (const [name, reply, harness = 'claude', text = false] of [
  ...wrongPiPaths.map(([name, value]) => [name, (pane_id, _s, row) =>
    doneReply(pane_id, { kind: 'path', value: value(row.native_session_id) }), 'pi']),
  ['empty stdout', () => ''],
  ['non-JSON stdout', () => 'connection reset'],
  ['a null envelope', () => 'null'],
  ['no result', () => promptReply(undefined)],
  ['a null result', () => promptReply(null)],
  ['the fake’s old shorthand', () => promptReply({ status: 'idle' })],
  ['an unrelated result type', pane_id => promptReply({ type: 'agent_started', agent: { pane_id, agent_status: 'idle' } })],
  ['a different pane', () => promptReply({ type: 'agent_prompted', agent: { pane_id: 'w1:p0', agent_status: 'idle' } })],
  ['a different harness without a session ID', pane_id => promptReply({ type: 'agent_prompted',
    agent: { pane_id, agent: 'codex', agent_status: 'done' } })],
  ['a different ID containing the expected ID', (pane_id, s) => promptReply({ type: 'agent_prompted',
    agent: { pane_id, agent_status: 'done', agent_session: { kind: 'id', value: s.panes[pane_id].agent_session.value + '-other' } } })],
  ...[false, true].map(text => [`a replacement conversation in the same pane (${text ? 'text' : 'JSON'})`, (pane_id, s) => {
    s.switchConversationOnGet = pane_id;
    s.waitStatus = 'done';
    // Use the fake's normal reply, which now names the replacement.
  }, 'claude', text]),
  ['no observed status', pane_id => promptReply({ type: 'agent_prompted', agent: { pane_id } })],
  ['an unsettled status', pane_id => promptReply({ type: 'agent_prompted', agent: { pane_id, agent_status: 'working' } })],
  ['the right result without an envelope', pane_id => JSON.stringify({ type: 'agent_prompted', agent: { pane_id, agent_status: 'idle' } })],
  ['the wrong reply ID', pane_id => JSON.stringify({ id: 'cli:agent:get', result: { type: 'agent_prompted', agent: { pane_id, agent_status: 'idle' } } })],
  ['an exit-zero error envelope', () => JSON.stringify({ id: 'cli:agent:prompt', error: { code: 'timeout', message: 'timed out' } })],
]) {
  test(`status --ask retains its exact probe after ${name}`, async () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      const { pane_id } = json(t.run(['new', '--json', '--harness', harness, '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      const row = t.row(1);
      t.patchHerdr(s => { s.holdPromptWait = true; s.waitReply = reply(pane_id, s, row); });
      const { probe, work, status } = await askWithHeldWork(t, { text });
      if (text) {
        assert.match(status, /^asked: unconfirmed: no valid Herdr wait reply/);
        assertUnverifiedLive(status);
        assert.match(status, /settle S1 --drop-probe/);
      } else {
        assert.match(status.asked, /^unconfirmed: no valid Herdr wait reply/);
        assert.strictEqual(status.live, 'unknown', 'preflight is not the result of the wait');
        assert.match(status.status_probe, /settle S1 --drop-probe/);
      }
      const pending = t.row(1).pending;
      assert.deepStrictEqual(JSON.parse(pending), [{ ...probe, state: 'unknown' }, work]);
      const trace = t.trace();
      assert.deepStrictEqual(trace.at(-2), ['pane', 'get', pane_id]);
      assert.deepStrictEqual(trace.at(-1).slice(0, 3), ['agent', 'prompt', pane_id]);
      assert.strictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).length, 1);
      assert.match(t.run(['status', 'S1', '--ask']).stderr, /do not repeat --ask/);
      assert.deepStrictEqual(t.trace(), trace, 'no second prompt RPC');
      assert.strictEqual(t.row(1).pending, pending);
      assert.ok(t.waitFinished(), 'verify the prior fake RPC finished before settling');
      assert.strictEqual(t.run(['settle', 'S1', '--drop-probe'], { HERDR_PANE_ID: 'w1:other' }).status, 3);
      ok(t.run(['settle', 'S1', '--drop-probe']));
      assert.deepStrictEqual(JSON.parse(t.row(1).pending), [work]);
      assert.deepStrictEqual(t.trace(), trace, 'dropping the probe never contacts Herdr');
    } finally { t.cleanup(); }
  });
}

for (const [observed, harness, identity] of [
  ['done', 'claude'], ['blocked', 'claude'], ['done', 'claude', 'omitted'], ['done', 'codex', 'omitted'],
  ['done', 'pi', 'omitted'], ['done', 'pi', 'native ID'], ['done', 'pi', 'bare basename'],
  ['done', 'pi', 'prefixed basename'], ['done', 'pi', 'recorded path'],
]) {
  test(`a real-shaped ${harness} status wait reporting ${observed}${identity ? ` (${identity})` : ''} clears only its claim`, async () => {
    const t = setup();
    try {
      if (identity === 'recorded path') startPiWithNamedTranscript(t);
      else {
        ok(t.run(['start']));
        ok(t.run(['new', '--harness', harness, '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      }
      const { pane_id, native_session_id: id } = t.row(1);
      t.patchHerdr(s => {
        s.holdPromptWait = true;
        s.waitStatus = observed;
        const pane = s.panes[pane_id];
        if (identity === 'omitted') delete pane.agent_session;
        if (identity === 'native ID') pane.agent_session = { kind: 'id', value: id };
        if (identity === 'bare basename') pane.agent_session = { kind: 'path', value: `/tmp/${id}.jsonl` };
        if (identity === 'prefixed basename') pane.agent_session = { kind: 'path', value: `/tmp/2026-12-20_${id}.jsonl` };
      });
      assert.strictEqual(json(t.run(['status', 'S1', '--json'])).live, 'idle');
      const { work, status } = await askWithHeldWork(t);
      assert.match(status.asked, new RegExp(`Herdr observed the worker ${observed}`));
      if (observed === 'blocked') assert.match(status.asked, /assignment completion is not confirmed/);
      assert.strictEqual(status.live, observed);
      assert.strictEqual(status.status, 'open');
      assert.strictEqual(status.summary_at, null);
      assert.strictEqual(status.status_probe, undefined);
      assert.deepStrictEqual(JSON.parse(t.row(1).pending), [work]);
      assert.strictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).length, 1);
    } finally { t.cleanup(); }
  });
}

for (const change of ['reconciled pane', 'new conversation in the same pane']) {
  for (const text of [false, true]) {
    test(`status --ask does not attribute the original wait to a ${change} in ${text ? 'text' : 'JSON'}`, async () => {
      const t = setup();
      try {
        ok(t.run(['start']));
        const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
        const worker = t.worker(1);
        const owner = t.owner();
        const id = t.row(1).native_session_id;
        const moved = change === 'reconciled pane';
        const currentPane = moved ? 'w1:p9' : pane_id;
        const currentId = moved ? id : 'new-conversation';
        t.patchHerdr(s => {
          s.holdPromptWait = true;
          s.waitReply = doneReply(pane_id, { kind: 'id', value: id });
        });
        const { work, status } = await askWithHeldWork(t, { text, during: () => {
          t.patchHerdr(s => {
            const pane = s.panes[pane_id];
            delete s.panes[pane_id];
            s.panes[currentPane] = { ...pane, pane_id: currentPane, tab_id: moved ? 'w1:t9' : pane.tab_id,
              agent_status: 'working', agent_session: { kind: 'id', value: currentId } };
          });
          if (moved) assert.deepStrictEqual(json(t.run(['reconcile', '--json'])), { closed: ['S1'], adopted: ['S1'] });
          else ok(t.run(['hook', 'claude'], worker, JSON.stringify({ hook_event_name: 'SessionStart', session_id: currentId })));
          assert.strictEqual(t.row(1).pane_id, currentPane);
          assert.strictEqual(t.row(1).native_session_id, currentId);
        } });
        if (text) {
          assert.match(status, /^asked: .*recorded route changed.*status S1 without --ask/m);
          assertUnverifiedLive(status);
          assert.doesNotMatch(status, /observed the worker done/);
        } else {
          assert.strictEqual(status.pane_id, currentPane);
          assert.strictEqual(status.native_session_id, currentId);
          assert.strictEqual(status.live, 'unknown');
          assert.match(status.asked, /recorded route changed.*status S1 without --ask/);
          assert.doesNotMatch(status.asked, /observed the worker done/);
          assert.strictEqual(status.status_probe, undefined);
        }
        assert.deepStrictEqual(JSON.parse(t.row(1).pending), [work], 'only the original claim settled');
        assert.deepStrictEqual(t.owner(), owner);
        assert.strictEqual(json(t.run(['status', 'S1', '--json'])).live, 'working', 'a separate read sees the current worker');
        assert.deepStrictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).map(call => call[2]), [pane_id]);
        assert.ok(!t.trace().some(call => call[1] === 'close'), 'cleanup is manual');
      } finally { t.cleanup(); }
    });
  }
}

test('status --ask rejects invalid timeouts before any claim or Herdr call', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const before = t.row(1);
    const trace = t.trace();
    for (const timeout of ['0', 'bogus', '-1', '1.5', 'Infinity']) {
      const result = t.run(['status', 'S1', '--ask', '--timeout', timeout]);
      assert.strictEqual(result.status, 2, `${timeout}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /--timeout must be a positive integer in milliseconds/);
      assert.strictEqual(result.stdout, '');
      assert.deepStrictEqual(t.trace(), trace, 'no Herdr call was made');
      assert.deepStrictEqual(t.row(1), before, 'no queue or claim revision changed');
    }
  } finally { t.cleanup(); }
});

test('status --ask rejects invalid explicit local Herdr deadlines before record or Herdr access', () => {
  const t = setup();
  try {
    for (const deadline of ['0', 'bogus', '', '-1', '1.5', 'Infinity']) {
      const result = t.run(['status', 'S1', '--ask', '--timeout', '250'], { ORCHESTRATOR_HERDR_TIMEOUT_MS: deadline });
      assert.strictEqual(result.status, 2, `${JSON.stringify(deadline)}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /ORCHESTRATOR_HERDR_TIMEOUT_MS\) must be a positive integer/);
      assert.strictEqual(result.stdout, '');
      assert.ok(!fs.existsSync(path.dirname(t.db)), 'the record was not opened');
      assert.deepStrictEqual(t.trace(), [], 'no Herdr call was made');
    }
  } finally { t.cleanup(); }
});

test('status --ask reserves transport time inside the effective local Herdr deadline', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const env = { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1250' };
    const before = t.row(1);
    const trace = t.trace();
    const files = fs.readdirSync(path.dirname(t.db));
    const nonexistent = path.join(t.dir, 'never-opened', 'orchestrator.db');
    for (const [args, overrides, deadline] of [
      [['--timeout', '251'], env, 1250], // under the local ceiling, but inside the margin
      [['--timeout', '1251'], env, 1250],
      [[], env, 1250], // even the five-minute default cannot fit here
      [['--timeout', '251', '--db', nonexistent], env, 1250],
      [['--timeout', '600000'], {}, 330000],
    ]) {
      const result = t.run(['status', 'S1', '--ask', ...args], overrides);
      assert.strictEqual(result.status, 2, result.stderr);
      assert.match(result.stderr, new RegExp(`does not fit the local Herdr deadline \\(${deadline} ms\\).*reserve 1000 ms`));
      assert.strictEqual(result.stdout, '');
    }
    assert.deepStrictEqual(t.trace(), trace, 'no Herdr call was made');
    assert.deepStrictEqual(t.row(1), before, 'the queue was never claimed');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(t.db)), files, 'no probe marker was made');
    assert.ok(!fs.existsSync(path.dirname(nonexistent)), 'the record was not opened');

    const result = json(t.run(['status', 'S1', '--ask', '--timeout', '250', '--json'], env));
    assert.strictEqual(result.asked, 'yes, Herdr observed the worker idle');
    assert.strictEqual(result.live, 'idle');
    assert.deepStrictEqual(promptCalls(t).at(-1).slice(4), ['--wait', '--timeout', '250']);
    assert.strictEqual(t.row(1).pending, null);
    assert.deepStrictEqual(fs.readdirSync(path.dirname(t.db)), files, 'completed markers are removed');
  } finally { t.cleanup(); }
});

for (const text of [false, true]) {
  test(`a genuine local transport timeout leaves a status probe unconfirmed even with Herdr output (${text ? 'text' : 'JSON'})`, () => {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      t.patchHerdr(s => { s.promptPlan = ['timeoutThenHang']; });
      const result = t.run(['status', 'S1', '--ask', '--timeout', '250', ...(text ? [] : ['--json'])], { ORCHESTRATOR_HERDR_TIMEOUT_MS: '1250' });
      if (text) {
        const { stdout } = ok(result);
        assert.match(stdout, /^asked: unconfirmed: .*local Herdr transport deadline expired/);
        assertUnverifiedLive(stdout);
        assert.match(stdout, /settle S1 --drop-probe/);
      } else {
        const unclear = json(result);
        assert.match(unclear.asked, /^unconfirmed: .*local Herdr transport deadline expired/);
        assert.strictEqual(unclear.live, 'unknown');
        assert.match(unclear.status_probe, /settle S1 --drop-probe/);
      }
      assert.strictEqual(store.probeOf(t.row(1)).state, 'unknown');
      assert.strictEqual(t.herdrState().prompts.filter(p => p.text.includes('Status check')).length, 1, 'the fake accepted the probe');
      const trace = t.trace();
      assert.match(t.run(['status', 'S1', '--ask']).stderr, /settle S1 --drop-probe/);
      assert.deepStrictEqual(t.trace(), trace, 'the ambiguous request was not retried');
      ok(t.run(['settle', 'S1', '--drop-probe']));
      assert.strictEqual(t.row(1).pending, null);
    } finally { t.cleanup(); }
  });
}

test('a live status probe does not block reads or invite settlement, resend, or work loss', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    t.patchHerdr(s => { s.holdPromptWait = true; });
    const { result } = t.startCommand(['status', 'S1', '--ask', '--timeout', '1']);
    const send = ['send', 'S1', '--request', 'real work', '--reason', 'r'];
    const quick = { timeout: 2000 }; // A concurrent CLI must not wait on the paused Herdr call.
    try {
      assert.ok(waitFor(t.lookupStarted), 'the probe reached Herdr and is waiting');
      assert.deepStrictEqual(promptCalls(t).at(-1).slice(4), ['--wait', '--timeout', '1']);
      assert.strictEqual(store.probeOf(t.row(1)).state, 'sending');
      assert.ok(store.probeOf(t.row(1)).probe.caller, 'the caller has its own identity');
      // The requested wait has elapsed, but the fake Herdr call is still active.
      const read = ok(t.run(['status', 'S1'], {}, undefined, quick)).stdout;
      assert.match(read, /status probe in progress[\s\S]*without --ask[\s\S]*do not settle or repeat it/);
      assert.doesNotMatch(read, /interrupted|of unknown delivery/);
      for (const args of [['status', 'S1', '--ask'], ['settle', 'S1', '--resend'], ['settle', 'S1', '--drop-probe'], send]) {
        const blocked = t.run(args, {}, undefined, quick);
        assert.strictEqual(blocked.status, 1, blocked.stderr);
        assert.match(blocked.stderr, /status probe in progress/);
      }
      assert.deepStrictEqual(store.pendingOf(t.row(1)), [], 'the refused request was not kept');
      assert.strictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).length, 1);
    } finally {
      t.releaseLookup();
      await result;
    }
    assert.match(ok(await result).stdout, /yes, Herdr observed the worker idle/);
    ok(t.run(send));
    assert.strictEqual(t.herdrState().prompts.filter(p => withoutReceipt(p.text).endsWith('real work')).length, 1);
    assert.strictEqual(t.row(1).pending, null);
  } finally { t.cleanup(); }
});

test('after a killed status caller and simulated PID reuse, drop only the probe and deliver held work once', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    t.patchHerdr(s => { s.holdPromptWait = true; });
    const { child, result } = t.startCommand(['status', 'S1', '--ask']);
    const work = held('[orchestrator S1] real work');
    try {
      assert.ok(waitFor(t.lookupStarted));
      assert.deepStrictEqual(promptCalls(t).at(-1).slice(4), ['--wait', '--timeout', '300000']);
      assert.strictEqual(store.probeOf(t.row(1)).state, 'sending');
      assert.ok(child.kill('SIGKILL'));
      assert.strictEqual((await result).signal, 'SIGKILL');
      assert.strictEqual(t.waitFinished(), false, 'the prompt RPC outlives the caller');
      const probe = store.probeOf(t.row(1));
      assert.strictEqual(probe.probe.pid, child.pid);
      // Pin the old PID field to this unrelated, live test runner rather than
      // waiting for the OS to recycle the number. Keep the dead caller's ID.
      probe.probe.pid = process.pid;
      t.patchRow(1, { pending: JSON.stringify([probe, work]) });
      const status = ok(t.run(['status', 'S1'])).stdout;
      assert.match(status, /status probe interrupted[\s\S]*do not repeat --ask[\s\S]*previous Herdr prompt call[\s\S]*settle S1 --drop-probe/);
      assert.match(status, /1 prompt\(s\) held/);
      assert.doesNotMatch(status, /run deliver|of unknown delivery/);
      for (const args of [['status', 'S1', '--ask'], ['settle', 'S1', '--resend'], ['settle', 'S1', '--drop']]) {
        const blocked = t.run(args);
        assert.strictEqual(blocked.status, 1);
        assert.match(blocked.stderr, /settle S1 --drop-probe/);
      }
    } finally {
      t.releaseLookup();
      await result;
      assert.ok(waitFor(t.waitFinished), 'the orphaned fake Herdr call ended');
    }
    assert.strictEqual(t.run(['settle', 'S1', '--drop-probe'], { HERDR_PANE_ID: 'w1:other' }).status, 3);
    assert.match(ok(t.run(['settle', 'S1', '--drop-probe'])).stdout, /status probe discarded; user prompts unchanged/);
    assert.ok(!fs.readdirSync(path.dirname(t.db)).some(name => name.includes('.probe-')));
    assert.deepStrictEqual(store.pendingOf(t.row(1)), [work]);
    assert.match(ok(t.run(['status', 'S1'])).stdout, /run deliver S1/);
    ok(t.run(['deliver', 'S1']));
    assert.strictEqual(t.herdrState().prompts.filter(p => withoutReceipt(p.text) === work.text).length, 1);
    assert.strictEqual(promptCalls(t).filter(call => call[3].includes('Status check')).length, 1);
    assert.strictEqual(t.row(1).pending, null);
  } finally { t.cleanup(); }
});

for (const change of ['replacement probe', 'new claim by the same owner pane']) {
  test(`dropping an abandoned probe cannot race past a ${change}`, async () => {
    const t = setup();
    let replacement;
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      const abandoned = store.startProbeCaller(t.db);
      abandoned.close();
      const probe = { text: 'Status check', state: 'sending', claim_id: crypto.randomUUID(),
        probe: { caller: abandoned.id, pid: process.pid, pane: t.row(1).pane_id } };
      const work = held('held work');
      const pending = JSON.stringify([probe, work]);
      t.patchRow(1, { pending });
      const trace = t.trace();
      const owner = t.owner();
      let expected = pending;
      let sql = "UPDATE owner SET claim_id = 'new-owner-claim' WHERE id = 1";
      if (change === 'replacement probe') {
        replacement = store.startProbeCaller(t.db);
        expected = JSON.stringify([{ ...probe, claim_id: crypto.randomUUID(), probe: { ...probe.probe, caller: replacement.id } }, work]);
        sql = `UPDATE sessions SET pending = '${expected}', pending_rev = pending_rev + 1 WHERE id = 1`;
      }
      const status = await inCliEnv(t.env, () => raced(t, sql, 'settle-probe', () => main(['settle', 'S1', '--drop-probe'])));
      assert.strictEqual(status, replacement ? 1 : 3);
      assert.strictEqual(t.row(1).pending, expected);
      assert.strictEqual(t.owner().pane_id, owner.pane_id);
      assert.strictEqual(t.owner().claim_id, replacement ? owner.claim_id : 'new-owner-claim');
      assert.deepStrictEqual(t.trace(), trace, 'settlement never contacts Herdr');
      assert.ok(!t.events(1).includes('settled-probe'));
    } finally { replacement?.close(); t.cleanup(); }
  });
}

test('status probe settlement fails closed for legacy live PIDs or unverified caller markers', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const work = held('held work');
    const probe = { text: 'Status check', state: 'sending', claim_id: crypto.randomUUID(),
      probe: { pid: process.pid, pane: t.row(1).pane_id } };
    for (const [caller, message] of [[undefined, /status probe in progress/], [crypto.randomUUID(), /cannot verify the status probe caller/]]) {
      const pending = JSON.stringify([{ ...probe, probe: { ...probe.probe, caller } }, work]);
      t.patchRow(1, { pending });
      const refused = t.run(['settle', 'S1', '--drop-probe']);
      assert.strictEqual(refused.status, 1);
      assert.match(refused.stderr, message);
      assert.strictEqual(t.row(1).pending, pending);
    }
  } finally { t.cleanup(); }
});

test('settlement never creates a marker missing before or at the SQLite open', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const caller = store.startProbeCaller(t.db);
    caller.close();
    const marker = `${fs.realpathSync(t.db)}.probe-${caller.id}`;
    const raced = path.join(t.dir, 'marker-unlinked-at-open');
    const preload = path.join(t.dir, 'race-marker.cjs');
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const sqlite = require('node:sqlite');
      sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
        constructor(location, ...args) {
          if (String(location).includes('.probe-')) {
            fs.unlinkSync(process.env.TEST_PROBE_MARKER);
            fs.writeFileSync(process.env.TEST_PROBE_RACED, '');
          }
          super(location, ...args);
        }
      };
    `);
    const probe = { text: 'Status check', state: 'sending', claim_id: crypto.randomUUID(),
      probe: { caller: caller.id, pid: process.pid, pane: t.row(1).pane_id } };
    const pending = JSON.stringify([probe, held('held work')]);
    t.patchRow(1, { pending });
    const files = fs.readdirSync(path.dirname(t.db)).filter(name => !name.includes('.probe-'));
    const trace = t.trace();
    for (const env of [{ NODE_OPTIONS: `--require "${preload}"`, TEST_PROBE_MARKER: marker, TEST_PROBE_RACED: raced }, {}]) {
      const refused = t.run(['settle', 'S1', '--drop-probe'], env);
      assert.strictEqual(refused.status, 1);
      assert.match(refused.stderr, /cannot verify the status probe caller has ended/);
      assert.ok(fs.existsSync(raced), 'the marker was deleted inside the SQLite constructor seam');
      assert.deepStrictEqual(fs.readdirSync(path.dirname(t.db)), files, 'a missing marker was not recreated');
      assert.strictEqual(t.row(1).pending, pending);
      assert.deepStrictEqual(t.trace(), trace);
    }
  } finally { t.cleanup(); }
});

test('status, find --all and settle describe held work without offering routes on non-open sessions', () => {
  for (const status of ['open', 'resolved', 'superseded']) {
    const t = setup();
    try {
      ok(t.run(['start']));
      ok(t.run(['new', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
      t.patchRow(1, { status, pending: JSON.stringify([{ text: 'uncertain', state: 'unknown' }, held('already held')]) });
      const output = ['status S1', 'find --all', 'settle S1 --resend'].map(command => ok(t.run(command.split(' '))).stdout);
      for (const text of output) {
        assert.match(text, /1 prompt\(s\) held/);
        if (status === 'open') assert.match(text, /run deliver S1/);
        else assert.doesNotMatch(text, /run deliver|or resume|reopen/);
      }
      assert.deepStrictEqual(store.pendingOf(t.row(1)), [held('uncertain'), held('already held')]);
      assert.strictEqual(t.row(1).status, status);
    } finally { t.cleanup(); }
  }
});

// A real git main checkout under the fixture, with a linked worktree `name`
// beside it; returns both real paths.
function gitWorktree(t, name) {
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  const main = path.join(fs.realpathSync(t.dir), 'repo');
  if (!fs.existsSync(main)) {
    fs.mkdirSync(main);
    g(main, 'init', '-q');
    g(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  const linked = path.join(path.dirname(main), name);
  g(main, 'worktree', 'add', '-q', '-b', name, linked);
  return { main, linked };
}

test('a reported worktree changes the next native name, not the worker tab label', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r', '--persona', 'web-engineer', '--ticket', 'FAC-41']));
    assert.strictEqual(first.label, 'FAC-41 · Fix login · Build');
    const pane = t.herdrState().panes[first.pane_id];
    assert.strictEqual(pane.label, first.label);
    assert.strictEqual(pane.args[pane.args.indexOf('--name') + 1], 'FAC-41 S1 fix-login (web-engineer)');
    assert.match(t.herdrState().prompts.at(-1).text, /next tab created, not this one/);
    const { main, linked: worktree } = gitWorktree(t, 'FAC-41-login-fix');
    const calls = t.herdrState().calls;
    ok(t.run(['report', '--worktree', worktree], { ORCHESTRATOR_SESSION: '1' }));
    assert.strictEqual(t.row(1).worktree, worktree);
    assert.deepStrictEqual(t.herdrState().calls, calls, 'report does not mutate Herdr');
    assert.match(ok(t.run(['status', 'S1'])).stdout, new RegExp(`worktree: ${worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

    t.patchHerdr(s => { delete s.panes[first.pane_id]; });
    const resumed = json(t.run(['resume', 'S1', '--json', '--request', 'and the footer', '--reason', 'its tab was closed']));
    assert.strictEqual(resumed.label, first.label);
    const reopened = t.herdrState().panes[resumed.pane_id];
    assert.strictEqual(reopened.label, first.label);
    assert.strictEqual(reopened.args[reopened.args.indexOf('--name') + 1], 'FAC-41-login-fix (web-engineer)');

    // A new conversation of the session continues in that worktree, and is not asked to make one.
    t.patchHerdr(s => { delete s.panes[resumed.pane_id]; });
    const relaunched = json(t.run(['relaunch', 'S1', '--json', '--request', 'and the logo', '--reason', 'stale context']));
    assert.strictEqual(relaunched.label, first.label);
    const relaunchBrief = t.herdrState().prompts.at(-1).text;
    const esc = x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.ok(relaunchBrief.includes(`This session last reported its worktree at ${worktree}. Check that it still exists and is this session's before working there; if it is gone, create it again for the same branch.`));
    assert.strictEqual(relaunchBrief.split(worktree).length - 1, 1, 'stated once');
    assert.doesNotMatch(relaunchBrief, /do not create another/);

    // A session made from it sees the worktree as the earlier session's.
    json(t.run(['new', '--json', '--from', 'S1', '--title', 'Login follow-up', '--request', 'the footer', '--reason', 'r']));
    assert.match(t.herdrState().prompts.at(-1).text, new RegExp(`- worktree: ${esc(worktree)} \\(the earlier session's; create your own unless the user said to continue it\\)`));
    assert.doesNotMatch(t.herdrState().prompts.at(-1).text, /This session last reported its worktree/);

    // A report that names no usable worktree, or the project checkout, is refused and writes nothing.
    fs.mkdirSync(path.join(main, 'sub'), { recursive: true });
    for (const bad of [' ', '/', t.dir, main, path.join(main, 'sub')]) {
      assert.strictEqual(t.run(['report', '--summary', 'should not land', '--worktree', bad], { ORCHESTRATOR_SESSION: '1' }).status, 2, JSON.stringify(bad));
    }
    assert.strictEqual(t.row(1).worktree, worktree);
    assert.notStrictEqual(t.row(1).summary, 'should not land');
  } finally { t.cleanup(); }
});

test('a worker launched in its own linked worktree can report it, from there or a subdirectory; the main checkout is refused', () => {
  const t = setup();
  try {
    const { main, linked } = gitWorktree(t, 'FAC-41-login-fix');
    fs.mkdirSync(path.join(linked, 'src'));
    ok(t.run(['start']));
    const worker = json(t.run(['new', '--json', '--cwd', linked, '--title', 'Fix login', '--request', 'fix it', '--reason', 'r', '--persona', 'web-engineer']));
    assert.strictEqual(worker.label, 'Fix login · Build', 'cwd does not establish a ticket');
    const report = (where, value) => t.run(['report', '--summary', 'working', '--worktree', value], { ORCHESTRATOR_SESSION: '1' }, undefined, { cwd: where });
    ok(report(linked, '.'));
    assert.strictEqual(fs.realpathSync(t.row(1).worktree), fs.realpathSync(linked));
    ok(report(path.join(linked, 'src'), '..'));
    assert.strictEqual(fs.realpathSync(t.row(1).worktree), fs.realpathSync(linked));
    // A subdirectory, or another spelling, records the worktree's top level.
    ok(report(path.join(linked, 'src'), '.'));
    assert.strictEqual(t.row(1).worktree, fs.realpathSync(linked));
    fs.symlinkSync(linked, path.join(t.dir, 'alias'));
    ok(report(linked, path.join(t.dir, 'alias', 'src')));
    assert.strictEqual(t.row(1).worktree, fs.realpathSync(linked));
    const refused = report(linked, main);
    assert.strictEqual(refused.status, 2);
    assert.match(refused.stderr, /is the project checkout, not a worktree/);
  } finally { t.cleanup(); }
});

test('in a bare-repository layout, the checkout the orchestrator started in is refused wherever the record lives', () => {
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
  for (const where of ['in the checkout', 'outside it', 'under the worker worktree']) {
    const t = setup();
    try {
      const root = fs.realpathSync(t.dir);
      const seed = path.join(root, 'seed');
      fs.mkdirSync(seed);
      g(seed, 'init', '-q', '-b', 'main');
      g(seed, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
      g(root, 'clone', '-q', '--bare', seed, 'B.git');
      const bare = path.join(root, 'B.git');
      const checkout = path.join(root, 'B-main');
      const worker = path.join(root, 'FAC-2-y');
      g(bare, 'worktree', 'add', '-q', checkout, 'main');
      g(bare, 'worktree', 'add', '-q', '-b', 'FAC-2-y', worker);
      const db = { 'in the checkout': path.join(checkout, 'orchestrator.db'), 'outside it': path.join(root, 'records', 'project.db'),
        'under the worker worktree': path.join(worker, 'state', 'project.db') }[where];
      const env = { ORCHESTRATOR_DB: db };
      ok(t.run(['start'], env, undefined, { cwd: checkout }));
      json(t.run(['new', '--json', '--title', 'Y', '--request', 'y', '--reason', 'r'], env, undefined, { cwd: checkout }));
      const report = value => t.run(['report', '--worktree', value], { ...env, ORCHESTRATOR_SESSION: '1' }, undefined, { cwd: worker });
      const refused = report(checkout);
      assert.strictEqual(refused.status, 2, where);
      assert.match(refused.stderr, /is the project checkout/, where);
      ok(report('.'));
      const d = store.open(db);
      assert.strictEqual(store.getSession(d, 1).worktree, worker, where);
      d.close();
      // The checkout is no worktree for a session started there either.
      json(t.run(['new', '--json', '--cwd', path.join(checkout), '--title', 'Z', '--request', 'z', '--reason', 'r'], env, undefined, { cwd: checkout }));
      const d2 = store.open(db);
      assert.strictEqual(store.getSession(d2, 2).worktree, null, where);
      d2.close();
    } finally { t.cleanup(); }
  }
});

test('a report from a submodule inside the worker worktree records the worktree; the checkout\'s own submodule is refused', () => {
  const t = setup();
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' });
  try {
    const root = fs.realpathSync(t.dir);
    const lib = path.join(root, 'libsrc');
    fs.mkdirSync(lib);
    g(lib, 'init', '-q');
    g(lib, 'commit', '-q', '--allow-empty', '-m', 'lib');
    const main = path.join(root, 'repo');
    fs.mkdirSync(main);
    g(main, 'init', '-q');
    g(main, 'submodule', 'add', '-q', lib, 'lib');
    g(main, 'commit', '-q', '-m', 'with lib');
    const linked = path.join(root, 'FAC-1-x');
    g(main, 'worktree', 'add', '-q', '-b', 'FAC-1-x', linked);
    g(linked, 'submodule', 'update', '-q', '--init');
    ok(t.run(['start'], {}, undefined, { cwd: main }));
    json(t.run(['new', '--json', '--title', 'X', '--request', 'x', '--reason', 'r'], {}, undefined, { cwd: main }));
    const report = (where, value) => t.run(['report', '--worktree', value], { ORCHESTRATOR_SESSION: '1' }, undefined, { cwd: where });
    ok(report(path.join(linked, 'lib'), '.'));
    assert.strictEqual(t.row(1).worktree, linked);
    const refused = report(path.join(main, 'lib'), '.');
    assert.strictEqual(refused.status, 2);
    assert.match(refused.stderr, /is the project checkout, not a worktree: report your own worktree, and create one beside the checkout only if you have none/);
  } finally { t.cleanup(); }
});

test('an orchestrator started in a linked checkout protects that checkout, not the main tree only', () => {
  const t = setup();
  try {
    const { main, linked: userCheckout } = gitWorktree(t, 'user-checkout');
    const { linked: assigned } = gitWorktree(t, 'FAC-9-z');
    ok(t.run(['start'], {}, undefined, { cwd: userCheckout }));
    json(t.run(['new', '--json', '--cwd', userCheckout, '--title', 'Z', '--request', 'z', '--reason', 'r'], {}, undefined, { cwd: userCheckout }));
    assert.strictEqual(t.row(1).worktree, null, '--cwd in the user checkout is not adopted');
    const report = (where, value) => t.run(['report', '--worktree', value], { ORCHESTRATOR_SESSION: '1' }, undefined, { cwd: where });
    for (const bad of [userCheckout, main]) {
      assert.match(report(assigned, bad).stderr, /is the project checkout/, bad);
    }
    ok(report(assigned, '.'));
    assert.strictEqual(t.row(1).worktree, assigned);
  } finally { t.cleanup(); }
});

test('start says which checkout it protects', () => {
  const t = setup();
  try {
    assert.match(ok(t.run(['start'])).stdout, /protected_checkout: none: .* is in no git working tree/);
    const { main } = gitWorktree(t, 'FAC-41-login-fix');
    assert.match(ok(t.run(['start'], {}, undefined, { cwd: main })).stdout, new RegExp(`protected_checkout: ${main.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally { t.cleanup(); }
});

test('a worktree an outer repository tracks is still a worktree; a refusal names the path reported', () => {
  const t = setup();
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'ignore' });
  try {
    const { main } = gitWorktree(t, 'FAC-0-seed');
    const nested = path.join(main, 'wt', 'FAC-5-n');
    g(main, 'worktree', 'add', '-q', '-b', 'FAC-5-n', nested);
    g(main, 'add', 'wt/FAC-5-n'); // an accidental add records it as a gitlink
    ok(t.run(['start'], {}, undefined, { cwd: main }));
    json(t.run(['new', '--json', '--title', 'N', '--request', 'n', '--reason', 'r'], {}, undefined, { cwd: main }));
    ok(t.run(['report', '--worktree', '.'], { ORCHESTRATOR_SESSION: '1' }, undefined, { cwd: nested }));
    assert.strictEqual(t.row(1).worktree, fs.realpathSync(nested));
    fs.mkdirSync(path.join(main, 'docs'));
    const refused = t.run(['report', '--worktree', path.join(main, 'docs')], { ORCHESTRATOR_SESSION: '1' }, undefined, { cwd: nested });
    assert.match(refused.stderr, new RegExp(`${path.join(main, 'docs').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(in ${main.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\) is the project checkout`));
  } finally { t.cleanup(); }
});

test('a fresh start of a session that never had a worker states its worktree', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.failStart = 'failed'; });
    t.run(['new', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r']);
    t.patchHerdr(s => { s.failStart = null; });
    const { linked: worktree } = gitWorktree(t, 'FAC-41-login-fix');
    t.patchRow(1, { pending: null, worktree });
    assert.strictEqual(t.row(1).launches, 0);
    assert.strictEqual(json(t.run(['resume', 'S1', '--json', '--request', 'start over', '--reason', 'r'])).action, 'started');
    const text = t.herdrState().prompts.at(-1).text;
    assert.ok(text.includes(`This session last reported its worktree at ${worktree}. Check that it still exists and is this session's before working there`));
  } finally { t.cleanup(); }
});

test('status verifies an agentless pane is present; find cannot infer its closure or authorize resume', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const { pane_id } = json(t.run(['new', '--json', '--title', 'Site', '--request', 'initial', '--reason', 'r']));
    const row = t.row(1);
    const worker = t.herdrState().panes[pane_id];
    t.patchHerdr(s => { s.panes[pane_id] = { ...worker, agent: null }; });

    const status = ['status', 'S1'];
    const find = ['find', '--all'];
    const recovery = /recorded pane w1:p1: verify the conversation in Herdr.*close only its pane manually; then run reconcile/;
    const presentText = ok(t.run(status)).stdout;
    assert.match(presentText, /pane present, no verified worker/);
    assert.match(presentText, recovery);
    assert.doesNotMatch(presentText, /tab closed|pane gone/);
    const present = json(t.run([...status, '--json']));
    assert.strictEqual(present.pane_id, pane_id);
    assert.strictEqual(present.live, 'unknown');
    assert.strictEqual(present.pane_state, 'present');
    assert.match(present.note, recovery);

    const trace = t.trace();
    const unverifiedText = ok(t.run(find)).stdout;
    assert.match(unverifiedText, /live state unverified[\s\S]*recorded pane w1:p1 is unverified.*check status S1/);
    assert.doesNotMatch(unverifiedText, /tab closed|pane gone|pane present/);
    const [unverified] = json(t.run([...find, '--json']));
    assert.strictEqual(unverified.pane_id, pane_id);
    assert.strictEqual(unverified.live, 'unknown');
    assert.strictEqual(unverified.pane_state, 'unverified');
    assert.match(unverified.note, /recorded pane w1:p1 is unverified/);
    assert.deepStrictEqual(t.trace().slice(trace.length), [['agent', 'list'], ['agent', 'list']]);

    const refused = t.run(['resume', 'S1', '--request', 'not kept', '--reason', 'r']);
    assert.strictEqual(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /w1:p1.*without a verified worker.*close only its pane manually; then run reconcile/);
    assert.deepStrictEqual(t.row(1), row, 'the open record and queue were not cleared or replaced');
    assert.deepStrictEqual(t.herdrState().panes[pane_id], { ...worker, agent: null });
    assert.deepStrictEqual(t.trace().slice(trace.length + 2), [['pane', 'get', pane_id]], 'no close or replacement RPC');

    t.patchHerdr(s => { delete s.panes[pane_id]; }); // Exact pane_not_found from the fake.
    assert.match(ok(t.run(status)).stdout, /recorded pane gone[\s\S]*Herdr confirms pane w1:p1 is gone; run reconcile/);
    const absent = json(t.run([...status, '--json']));
    assert.strictEqual(absent.pane_id, pane_id);
    assert.strictEqual(absent.pane_state, 'gone');
    assert.strictEqual(absent.live, 'closed');
    assert.strictEqual(json(t.run([...find, '--json']))[0].pane_state, 'unverified', 'the list still cannot confirm absence');

    t.patchHerdr(s => { s.panes[pane_id] = worker; });
    for (const args of [status, find]) {
      assert.match(ok(t.run(args)).stdout, /tab live \(idle\)/);
      const result = json(t.run([...args, '--json']));
      const live = Array.isArray(result) ? result[0] : result;
      assert.strictEqual(live.pane_id, pane_id);
      assert.strictEqual(live.pane_state, 'present');
      assert.strictEqual(live.live, 'idle');
      assert.strictEqual(live.note, undefined);
    }
    assert.deepStrictEqual(t.row(1), row);
  } finally { t.cleanup(); }
});

test('stop never closes a worker pane, even with --force; it can record manual closure', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    const first = json(t.run(['new', '--json', '--title', 'Fix login', '--request', 'fix it', '--reason', 'r', '--persona', 'web-engineer']));
    assert.strictEqual(first.label, 'Fix login · Build');
    assert.strictEqual(t.run(['report'], { ORCHESTRATOR_SESSION: '1' }).status, 2);

    const before = t.row(1);
    for (const status of ['idle', 'working', 'blocked', 'agentless']) {
      t.patchHerdr(s => {
        const pane = s.panes[first.pane_id];
        pane.agent_status = status;
        if (status === 'agentless') pane.agent = null;
      });
      for (const flags of [[], ['--force']]) {
        const refused = t.run(['stop', 'S1', '--json', ...flags]);
        assert.strictEqual(refused.status, 1);
        assert.strictEqual(refused.stdout, '');
        assert.match(refused.stderr, /verify the conversation.*close only its pane manually/);
        assert.deepStrictEqual(t.row(1), before);
      }
    }
    t.patchHerdr(s => { delete s.panes[first.pane_id]; }); // manual closure
    assert.strictEqual(json(t.run(['stop', 'S1', '--json'])).action, 'already closed');
    assert.strictEqual(t.row(1).status, 'open', 'clearing a gone pane does not resolve the work');
    assert.match(ok(t.run(['status', 'S1'])).stdout, /tab closed[\s\S]*events: .*pane-gone/);
    assert.ok(t.trace().every(([, verb]) => verb !== 'close'));
  } finally { t.cleanup(); }
});

// ─── Paths ───────────────────────────────────────────────────────────────────

test('the record, its sidecars, and its companions are kept out of git, also under a custom name', () => {
  const t = setup();
  try {
    const project = path.join(t.dir, 'project');
    fs.mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project });
    const start = db => ok(spawnSync(process.execPath, [CLI, 'start', ...(db ? ['--db', db] : [])], { cwd: project, encoding: 'utf8',
      env: { ...t.env, ORCHESTRATOR_DB: '' } }));
    start();
    start('.brainfab/workers.db');
    for (const f of ['orchestrator.db', 'orchestrator.db-wal', 'orchestrator.db.claude-settings.json', 'workers.db', 'workers.db-wal', 'workers.db-shm', 'workers.db.hook.log']) {
      fs.writeFileSync(path.join(project, '.brainfab', f), fs.existsSync(path.join(project, '.brainfab', f)) ? fs.readFileSync(path.join(project, '.brainfab', f)) : '');
    }
    fs.writeFileSync(path.join(project, '.brainfab', 'notes.txt'), 'x');
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: project, encoding: 'utf8' });
    assert.strictEqual(status.trim(), '?? .brainfab/notes.txt');
  } finally { t.cleanup(); }
});

test('the project root is the main working tree for linked worktrees, submodules, and separate git dirs', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-root-')));
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore' });
  const commit = cwd => g(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  try {
    const main = path.join(dir, 'main');
    fs.mkdirSync(main);
    g(main, 'init', '-q'); commit(main);
    assert.strictEqual(projectRoot(main), main);
    g(main, 'worktree', 'add', '-q', path.join(dir, 'linked'));
    assert.strictEqual(projectRoot(path.join(dir, 'linked')), main, 'a linked worktree shares the main record');

    const lib = path.join(dir, 'lib');
    fs.mkdirSync(lib);
    g(lib, 'init', '-q'); commit(lib);
    g(main, 'submodule', 'add', '-q', lib, 'vendor/lib');
    assert.strictEqual(projectRoot(path.join(main, 'vendor', 'lib')), path.join(main, 'vendor', 'lib'));

    const work = path.join(dir, 'work');
    fs.mkdirSync(work);
    g(dir, 'init', '-q', '--separate-git-dir', path.join(dir, 'store.git'), work); commit(work);
    assert.strictEqual(projectRoot(work), work);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// FAC-102: a pull leaves a pre-rename record in .agent-brain/; it is read there until migrate-db moves it.
test('a record left in .agent-brain/ is used where it is, and migrate-db moves it only when nothing is live', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-migrate-')));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    const legacy = path.join(dir, '.agent-brain', 'orchestrator.db');
    fs.mkdirSync(path.dirname(legacy));
    const db = store.open(legacy);
    const id = store.createSession(db, { title: 'old work', intent: 'kept across the move', harness: 'claude', cwd: dir });
    store.updateSession(db, id, { pane_id: 'w1:p9' });
    db.close();
    fs.writeFileSync(`${legacy}.claude-settings.json`, '{}');
    const env = { ...process.env, HERDR_ENV: '0' };
    for (const key of ['ORCHESTRATOR_DB', 'ORCHESTRATOR_SESSION', 'ORCHESTRATOR_LAUNCH', 'HERDR_PANE_ID']) delete env[key];
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: 'utf8' });

    const found = run('find', '--all', '--json');
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout).map(r => r.title), ['old work']);
    assert.equal(fs.existsSync(path.join(dir, '.brainfab')), false, 'reading the old record creates no new one');

    const busy = run('migrate-db');
    assert.notEqual(busy.status, 0);
    assert.match(busy.stderr, /S1/);
    assert.ok(fs.existsSync(legacy));

    const d = store.open(legacy);
    store.updateSession(d, id, { pane_id: null });
    d.close();
    const moved = run('migrate-db');
    assert.equal(moved.status, 0, moved.stderr);
    assert.equal(fs.existsSync(path.join(dir, '.agent-brain')), false); // FAC-102: the old folder is gone
    const current = path.join(dir, '.brainfab', 'orchestrator.db');
    assert.ok(fs.existsSync(current) && fs.existsSync(`${current}.claude-settings.json`));
    assert.deepEqual(JSON.parse(run('find', '--all', '--json').stdout).map(r => r.title), ['old work']);
    assert.match(run('migrate-db').stdout, /nothing to move/);
    assert.notEqual(spawnSync(process.execPath, [CLI, 'migrate-db'], { cwd: dir, env: { ...env, ORCHESTRATOR_DB: current }, encoding: 'utf8' }).status, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// FAC-102: a launch queued as /brain before the rename goes out under the current command name.
test('a queued pre-rename launch command is sent as /brainfab; other text is unchanged', () => {
  const { claimedPromptText } = require(CLI);
  const queue = { id: 7, pane_id: 'w1:p1', launch_pane_id: 'w1:p1' };
  const old = '/brain backend-engineer [orchestrator S7] Adopt this persona and declare; the brief follows in the next message.';
  assert.strictEqual(claimedPromptText({ id: 1, text: old, queue }), old.replace('/brain ', '/brainfab '));
  const current = old.replace('/brain ', '/brainfab '); // FAC-102
  assert.strictEqual(claimedPromptText({ id: 1, text: current, queue }), current);
  assert.match(claimedPromptText({ id: 2, text: 'about /brain in prose', queue }), /^about \/brain in prose\n/); // FAC-102: prose is left alone
});

test('new --worktree records an assigned linked checkout before launch; other checkouts, a held one and --cwd with it are refused', () => {
  const t = setup();
  try {
    const { main, linked } = gitWorktree(t, 'FAC-12-demo');
    const other = path.join(fs.realpathSync(t.dir), 'other');
    fs.mkdirSync(other);
    const g = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
    g(other, 'init', '-q');
    g(other, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const foreign = path.join(fs.realpathSync(t.dir), 'other-linked');
    g(other, 'worktree', 'add', '-q', '-b', 'x', foreign);
    ok(t.run(['start'], {}, undefined, { cwd: main }));
    const assign = (dir, ...extra) => t.run(['new', '--worktree', dir, ...extra, '--title', 'demo', '--request', 'demo', '--reason', 'r'], {}, undefined, { cwd: main });
    assert.match(assign(main).stderr, /is the project checkout, not a worktree: assign a linked worktree/);
    assert.match(assign(path.join(t.dir, 'nowhere')).stderr, /--worktree needs the path of your git worktree/);
    assert.match(assign(foreign).stderr, /is a worktree of another repository/);
    assert.match(assign(linked, '--cwd', t.dir).stderr, /pass --worktree or --cwd, not both/);
    assert.strictEqual(t.row(1), null, 'a refused assignment creates no session');
    ok(t.run(['new', '--ticket', 'FAC-12', '--worktree', path.join(linked, '.'), '--title', 'demo', '--request', 'demo', '--reason', 'r'], {}, undefined, { cwd: main }));
    const r = t.row(1);
    assert.strictEqual(r.worktree, fs.realpathSync(linked));
    assert.strictEqual(r.cwd, fs.realpathSync(linked));
    assert.strictEqual(r.ticket, 'FAC-12');
    const held = assign(linked);
    assert.strictEqual(held.status, 2);
    assert.match(held.stderr, /already assigned to open session S1/);
    ok(t.run(['new', '--from', 'S1', '--worktree', linked, '--title', 'next', '--request', 'continue', '--reason', 'r'], {}, undefined, { cwd: main }));
    assert.strictEqual(t.row(2).worktree, fs.realpathSync(linked), 'a successor may take over its parent\'s checkout');
  } finally { t.cleanup(); }
});

test('a bound final PR resolves only once GitHub reports that exact PR merged after binding, with no later routed work outstanding', () => {
  const t = setup();
  try {
    const url = 'https://github.com/example/project/pull/19';
    const asked = path.join(t.dir, 'gh-args');
    fs.writeFileSync(path.join(t.dir, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${asked}'\nprintf "%s" "$GH_RESULT"\n`, { mode: 0o755 });
    const gh = result => ({ PATH: `${t.dir}:${process.env.PATH}`, GH_RESULT: result === undefined ? '' : JSON.stringify(result) });
    const reconcile = result => json(t.run(['reconcile', '--json'], gh(result)));
    const mergedNow = (over = {}) => ({ url, state: 'MERGED', mergedAt: new Date(Date.now() + 1000).toISOString(), ...over });
    ok(t.run(['start']));
    ok(t.run(['new', '--title', 'Final PR', '--request', 'deliver A', '--reason', 'r']));

    // Only the current worker launch binds, only an open assignment, only a PR URL.
    assert.strictEqual(t.run(['report', '--finish-on-merge', url], { ORCHESTRATOR_SESSION: '1' }).status, 3);
    for (const bad of ['https://github.com/example/project/issues/19', `${url}/files`, 'example/project#19']) {
      assert.strictEqual(t.run(['report', '--finish-on-merge', bad], t.worker(1)).status, 2, bad);
    }
    assert.strictEqual(t.run(['report', '--finish-on-merge', url, '--resolved'], t.worker(1)).status, 2);
    const bound = json(t.run(['report', '--finish-on-merge', url, '--summary', 'PR open', '--json'], t.worker(1)));
    assert.strictEqual(bound.completion, undefined, 'nothing outstanding: the merge will resolve it');
    assert.strictEqual(t.row(1).completion_pr, url);

    for (const unverified of [undefined, mergedNow({ state: 'OPEN' }), mergedNow({ url: `${url}0` }), mergedNow({ mergedAt: null }),
      mergedNow({ mergedAt: '2020-01-01T00:00:00Z' })]) {
      assert.strictEqual(reconcile(unverified).merge_verified, undefined, JSON.stringify(unverified));
      assert.strictEqual(t.row(1).status, 'open');
    }
    assert.ok(fs.readFileSync(asked, 'utf8').trim().split('\n').every(line => line === `pr view ${url} --json url,state,mergedAt`));

    // Keeping the binding across a status round trip that is not a reopen.
    t.patchRow(1, { status: 'superseded' }); t.patchRow(1, { status: 'open' });
    assert.strictEqual(t.row(1).completion_pr, url);

    // start reports what it resolved; GitHub's canonical spelling may differ in case.
    const started = json(t.run(['start', '--json'], gh(mergedNow({ url: url.replace('example/project', 'Example/Project') }))));
    assert.strictEqual(started.merge_verified, 'S1');
    assert.strictEqual(t.row(1).status, 'resolved');
    reconcile(mergedNow());
    assert.strictEqual(t.events(1).filter(k => k === 'merge-verified').length, 1, 'one verified transition per binding');
    assert.notStrictEqual(t.run(['report', '--finish-on-merge', url], t.worker(1)).status, 0, 'a resolved assignment binds nothing');

    // Reopening clears the binding.
    ok(t.run(['reopen', 'S1']));
    assert.strictEqual(t.row(1).completion_pr, null);
    assert.strictEqual(reconcile(mergedNow()).merge_verified, undefined);
    assert.strictEqual(t.row(1).status, 'open');

    // Work routed after the bound receipt keeps the assignment open until a binding covers it.
    ok(t.run(['new', '--title', 'Two turns', '--request', 'Answer A', '--reason', 'r']));
    const a = promptCalls(t).at(-1)[3];
    ok(t.run(['report', '--finish-on-merge', url, '--prompt-claim', promptReceipt(a)], t.worker(2)));
    assert.strictEqual(json(t.run(['send', 'S2', '--request', 'Answer follow-up B', '--reason', 'r', '--json'])).action, 'sent');
    const b = promptCalls(t).at(-1)[3];
    const stale = json(t.run(['report', '--finish-on-merge', url, '--prompt-claim', promptReceipt(a), '--json'], t.worker(2)));
    assert.strictEqual(stale.completion, 'deferred', 'the worker is told at once that the binding cannot resolve yet');
    assert.match(stale.note, /The binding is saved, but its merge would not resolve the session yet/);
    // The PR merges once, at a fixed time, while B is still outstanding.
    const mergedOnce = mergedNow();
    assert.deepStrictEqual(reconcile(mergedOnce).merge_deferred, ['S2']);
    assert.strictEqual(json(t.run(['start', '--json'], gh(mergedOnce))).merge_deferred, 'S2');
    assert.strictEqual(t.row(2).status, 'open');
    const firstBound = t.row(2).completion_bound_at;
    sleep(1100);
    ok(t.run(['report', '--finish-on-merge', url.replace('example/project', 'Example/Project'), '--prompt-claim', promptReceipt(b)], t.worker(2)));
    assert.strictEqual(t.row(2).completion_bound_at, firstBound, 'binding the same PR again keeps the first binding time');
    const mergedAt = ms => ({ ...mergedOnce, mergedAt: new Date(Date.parse(firstBound) + ms).toISOString() });
    assert.strictEqual(reconcile(mergedAt(-11 * 60_000)).merge_verified, undefined, 'a merge beyond the clock tolerance does not count');
    assert.strictEqual(t.row(2).status, 'open');
    assert.deepStrictEqual(reconcile(mergedOnce).merge_verified, ['S2'], 'the merge between the two bindings counts');
    assert.strictEqual(t.row(2).status, 'resolved');

    // A different PR is a new binding with its own time; within the tolerance it still counts.
    ok(t.run(['new', '--title', 'Changed PR', '--request', 'deliver C', '--reason', 'r']));
    ok(t.run(['report', '--finish-on-merge', url], t.worker(3)));
    const boundA = t.row(3).completion_bound_at;
    sleep(1100);
    ok(t.run(['report', '--finish-on-merge', `${url}0`], t.worker(3)));
    assert.notStrictEqual(t.row(3).completion_bound_at, boundA, 'binding another PR starts a new binding time');
    assert.deepStrictEqual(reconcile({ url: `${url}0`, state: 'MERGED', mergedAt: new Date(Date.parse(t.row(3).completion_bound_at) - 60_000).toISOString() }).merge_verified, ['S3'],
      'a merge within the clock tolerance of the binding counts');
    assert.strictEqual(t.row(3).status, 'resolved');
  } finally { t.cleanup(); }
});

test('a replayed recorder event of the same launch and recorder is recorded once; other recorders and events without one are kept', () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    ok(t.run(['new', '--harness', 'pi', '--title', 'Pi work', '--request', 'work', '--reason', 'r']));
    const launch = t.row(1).launch_token;
    const hook = event => ok(t.run(['hook', 'pi'], { ORCHESTRATOR_SESSION: '1', ORCHESTRATOR_LAUNCH: launch }, JSON.stringify({ kind: 'compact', launch, ...event })));
    const prompts = () => { const d = t.open(); try { return store.promptCount(d, 1); } finally { d.close(); } };
    hook({ recorder: 'r1', seq: 7 }); hook({ recorder: 'r1', seq: 7 });
    assert.strictEqual(t.row(1).compactions, 1);
    hook({ recorder: 'r1', seq: 8 }); hook({ recorder: 'r2', seq: 7 });
    assert.strictEqual(t.row(1).compactions, 3, 'another recorder process numbers from 1 again');
    hook({ seq: 9 }); hook({ seq: 9 }); hook({}); hook({});
    assert.strictEqual(t.row(1).compactions, 7, 'events without a recorder id are each kept');
    const before = prompts();
    hook({ kind: 'prompt', text: 'typed once', recorder: 'r1', seq: 10 }); hook({ kind: 'prompt', text: 'typed once', recorder: 'r1', seq: 10 });
    assert.strictEqual(prompts(), before + 1);
    hook({ kind: 'prompt', text: 'from an old launch', launch: 'older', recorder: 'r1', seq: 10 });
    assert.strictEqual(prompts(), before + 2, 'another launch neither collides nor is deduplicated');
  } finally { t.cleanup(); }
});

test('a handoff is acknowledged before launch; a worker delegates a child; a successor keeps its worker; history keeps it all', async () => {
  const t = setup();
  const history = () => json(t.run(['history', '--json']));
  const gate = path.join(t.dir, 'release');
  const waitFor = async (what, predicate) => {
    for (let i = 0; i < 250; i++) { const h = history(); if (predicate(h)) return h; await new Promise(r => setTimeout(r, 40)); }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(history().handoffs)}`);
  };
  try {
    ok(t.run(['start']));
    // The fake launch cannot finish until the test opens the gate.
    t.patchHerdr(s => { s.onStart = `node -e 'const fs=require("fs"),end=Date.now()+15000;while(!fs.existsSync(${JSON.stringify(gate)})&&Date.now()<end)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25)'`; });
    const args = ['--title', 'Inspect UI', '--request', 'inspect the header', '--reason', 'asked'];
    const receipt = json(t.run(['handoff', 'new', '--worker-name', 'Mira', ...args, '--json']));
    assert.strictEqual(receipt.handoff, 'H1');
    assert.strictEqual(receipt.state, 'queued');
    await waitFor('the runner', h => h.handoffs[0].state === 'running' && h.assignments.length === 1);
    assert.match(t.run(['recover-handoff', 'H1', '--reason', 'check']).stderr, /runner \(pid \d+\) is still running/);
    fs.writeFileSync(gate, 'open');
    const done = await waitFor('delivery', h => h.handoffs[0].state === 'delivered');
    assert.strictEqual(done.handoffs[0].session_id, 1);
    assert.match(done.handoffs[0].outcome, /^S1 · new/);
    assert.ok(done.handoffs[0].decision_id, 'the route records its decision against the handoff');
    assert.ok(done.handoffs.every(h => !('args' in h)), 'history never shows the request');
    const d = t.open();
    try { assert.strictEqual(d.prepare('SELECT args FROM handoffs WHERE id = 1').get().args, null, 'the request is dropped once the runner takes it'); } finally { d.close(); }
    const mira = t.row(1);
    assert.strictEqual(mira.fixed_name, 'Mira');
    assert.match(t.herdrState().prompts.at(-1).text, /You are worker Mira \(W\d+\)\./);

    // Fixed names: unique (case-insensitive), not a generated name, not for a successor.
    assert.match(t.run(['new', '--worker-name', 'mira', ...args]).stderr, /already named mira/);
    assert.match(t.run(['new', '--worker-name', 'Worker 7', ...args]).stderr, /--worker-name is a new worker's fixed name/);
    assert.match(t.run(['new', '--worker-name', 'Ola', '--from', 'S1', ...args]).stderr, /--worker-name is a new worker's fixed name/);

    // A worker delegates only a new child, only from its own current launch; the orchestrator's commands stay its own.
    const me = t.worker(1);
    assert.strictEqual(t.run(['new', ...args], me).status, 3, 'a worker cannot route directly');
    assert.match(t.run(['handoff', 'send', 'S1', '--request', 'x', '--reason', 'r'], me).stderr, /can only delegate a new child/);
    assert.match(t.run(['handoff', 'new', '--from', 'S1', ...args], me).stderr, /can only delegate a new child/);
    assert.strictEqual(t.run(['handoff', 'new', ...args], { ...me, ORCHESTRATOR_LAUNCH: 'stale' }).status, 3);
    assert.strictEqual(t.run(['handoff', 'new', ...args], { HERDR_PANE_ID: 'w1:p9' }).status, 3, 'another pane is not the orchestrator');
    t.patchHerdr(s => { s.panes[mira.pane_id].agent_session = { kind: 'id', value: 'someone-else' }; });
    assert.match(t.run(['handoff', 'new', ...args], me).stderr, /not verified live in its recorded pane/);
    t.patchHerdr(s => { s.panes[mira.pane_id].agent_session = { kind: 'id', value: mira.native_session_id }; });
    assert.strictEqual(json(t.run(['handoff', 'new', '--title', 'Child', '--request', 'check the footer', '--reason', 'split', '--json'], me)).delegated_by, 'S1');
    const child = (await waitFor('the child', h => h.handoffs[1]?.state === 'delivered')).handoffs[1];
    assert.strictEqual(child.delegated_by, 1);
    const c = t.row(child.session_id);
    assert.strictEqual(c.delegated_by, 1);
    assert.strictEqual(c.parent_id, null, 'delegation is not succession');
    assert.notStrictEqual(c.worker_id, mira.worker_id);
    assert.strictEqual(c.fixed_name, `Worker ${c.worker_id}`);
    assert.match(t.herdrState().prompts.at(-1).text, /, delegated by S1\./);

    // A successor keeps the worker and its name; unrelated work does not.
    ok(t.run(['report', '--summary', 'Header inspected', '--resolved'], me));
    t.patchHerdr(s => { delete s.panes[mira.pane_id]; }); // the user closed its tab
    ok(t.run(['reconcile']));
    ok(t.run(['new', '--from', 'S1', '--title', 'Header follow-up', '--request', 'follow up', '--reason', 'related']));
    const next = t.row(3);
    assert.strictEqual(next.worker_id, mira.worker_id);
    assert.strictEqual(next.fixed_name, 'Mira');
    assert.match(t.herdrState().prompts.at(-1).text, /- its status: resolved/);
    ok(t.run(['new', ...args]));
    assert.notStrictEqual(t.row(4).worker_id, mira.worker_id);
    const h = history();
    assert.ok(h.placements.some(p => p.session_id === 1 && p.pane_id === mira.pane_id && p.released_at), 'a closed placement stays in history');
    assert.deepStrictEqual(h.assignments.map(a => [a.session_id, a.predecessor_id, a.delegated_by]), [[1, null, null], [2, null, 1], [3, 1, null], [4, null, null]]);
    assert.match(t.run(['history']).stdout, /S3 · Mira \(W\d+\) · open · follows S1/);
    assert.match(t.run(['history']).stdout, new RegExp(`S1 · pane ${mira.pane_id}.* · released `), 'plain history lists placements too');

    // One unfinished handoff per session; a dead runner's is recovered by hand, never retried.
    const db = t.open();
    let dead;
    try {
      dead = spawnSync(process.execPath, ['-e', '']).pid;
      db.prepare("INSERT INTO handoffs (action, state, session_id, caller_pane, runner_pid, created_at, updated_at) VALUES ('send', 'running', 3, 'w1:p0', ?, 'x', 'x')").run(dead);
    } finally { db.close(); }
    assert.match(t.run(['handoff', 'send', 'S3', '--request', 'more', '--reason', 'r']).stderr, /S3 already has a handoff in progress/);
    assert.strictEqual(t.run(['recover-handoff', 'H3', '--reason', 'x'], { HERDR_PANE_ID: 'w1:p9' }).status, 3);
    ok(t.run(['recover-handoff', 'H3', '--reason', 'runner exited; S3 has no new prompt']));
    assert.strictEqual(history().handoffs[2].state, 'interrupted');
    assert.match(t.run(['recover-handoff', 'H3', '--reason', 'again']).stderr, /not an unfinished handoff/);
    // A runner takes only a queued handoff, and only one queued from its own pane.
    ok(t.run(['run-handoff', 'H3']));
    assert.strictEqual(history().handoffs[2].state, 'interrupted', 'a finished handoff is never run again');
    const q = t.open();
    try { q.prepare("INSERT INTO handoffs (action, state, caller_pane, created_at, updated_at, args) VALUES ('new', 'queued', 'w1:p9', 'x', 'x', '[]')").run(); } finally { q.close(); }
    ok(t.run(['run-handoff', 'H4']));
    assert.strictEqual(history().handoffs[3].state, 'queued', 'another pane\'s handoff is not taken');
    assert.match(t.run(['handoff', 'status', 'S3']).stderr, /needs --ask/);
    assert.match(t.run(['handoff', 'new', ...args, '--db', t.db]).stderr, /--db is not accepted/);
  } finally { t.cleanup(); }
});

test('a handoff that fails records why; a schema v7 record gains workers and placements on upgrade', async () => {
  const t = setup();
  try {
    ok(t.run(['start']));
    t.patchHerdr(s => { s.failTabCreate = true; });
    json(t.run(['handoff', 'new', '--title', 'Doomed', '--request', 'x', '--reason', 'r', '--json']));
    let h;
    for (let i = 0; i < 250; i++) { h = json(t.run(['history', '--json'])).handoffs[0]; if (h.state === 'failed') break; await new Promise(r => setTimeout(r, 40)); }
    assert.strictEqual(h.state, 'failed');
    assert.match(h.outcome, /tab creation/);
  } finally { t.cleanup(); }
  const u = setup();
  try {
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(u.db), { recursive: true });
    const old = new DatabaseSync(u.db);
    for (let v = 1; v <= 7; v++) old.exec(store.MIGRATIONS[v]);
    old.exec('PRAGMA user_version = 7');
    const insert = old.prepare("INSERT INTO sessions (title, intent, harness, cwd, started_at, last_active_at, parent_id, pane_id, tab_id) VALUES ('t', 'i', 'claude', '/x', 'a', 'a', ?, ?, ?)");
    insert.run(null, null, null); insert.run(1, 'w1:p5', 'w1:t5'); insert.run(2, null, null); insert.run(null, null, null);
    old.close();
    const d = u.open();
    try {
      const rows = [1, 2, 3, 4].map(id => store.getSession(d, id));
      assert.deepStrictEqual(rows.map(r => r.worker_id), [1, 1, 1, 4], 'a line of successors shares its root\'s worker');
      assert.deepStrictEqual(rows.map(r => r.fixed_name), ['Worker 1', 'Worker 1', 'Worker 1', 'Worker 4']);
      assert.deepStrictEqual(d.prepare('SELECT session_id, pane_id FROM placement_history').all().map(r => ({ ...r })), [{ session_id: 2, pane_id: 'w1:p5' }]);
      store.updateSession(d, 2, { pane_id: null, tab_id: null });
      assert.ok(d.prepare('SELECT released_at FROM placement_history WHERE session_id = 2').get().released_at);
      const id = store.transaction(d, () => store.createSession(d, { title: 'n', intent: 'i', harness: 'claude', cwd: '/x' }));
      assert.strictEqual(store.getSession(d, id).fixed_name, `Worker ${store.getSession(d, id).worker_id}`);
      assert.notStrictEqual(store.getSession(d, id).worker_id, 4, 'a new worker never reuses a backfilled id');
      // The console reads the lineage and handoffs through these views.
      const consoleRows = [1, 2, 3, 4].map(n => ({ id: n }));
      assert.deepStrictEqual(require('../console/lib/collect/orchestrator').history(d, consoleRows), { workers: true, handoffs: true });
      assert.deepStrictEqual(consoleRows[0].successors, [2]);
    } finally { d.close(); }
  } finally { u.cleanup(); }
});

test('handoffs: arguments are checked when queued; a status ask, a failure and an uncertain start keep what happened; changed callers and owners route nothing', async () => {
  const t = setup();
  const history = () => json(t.run(['history', '--json'])).handoffs;
  const ended = async id => {
    for (let i = 0; i < 250; i++) { const h = history().find(x => x.id === id); if (h && !['queued', 'running'].includes(h.state)) return h; await new Promise(r => setTimeout(r, 40)); }
    throw new Error(`H${id} did not end: ${JSON.stringify(history())}`);
  };
  const args = ['--title', 'Work', '--request', 'do it', '--reason', 'r'];
  try {
    ok(t.run(['start']));
    // Nothing is queued for a route that cannot run.
    assert.match(t.run(['handoff', 'new', '--title', 'x', '--request', 'y']).stderr, /--reason is required/);
    assert.match(t.run(['handoff', 'send', 'S9', '--request', 'y', '--reason', 'r']).stderr, /no session S9/);
    assert.match(t.run(['handoff', 'new', '--worker-name', 'Worker 3', ...args]).stderr, /--worker-name is a new worker's fixed name/);
    assert.deepStrictEqual(history(), []);
    // Text from stdin is the route's own, even when it starts with --.
    json(t.run(['handoff', 'new', '--title', 'Stdin', '--request', '-', '--reason', 'r', '--json'], {}, '--verbose is a word here'));
    assert.strictEqual((await ended(1)).state, 'delivered');
    assert.match(t.herdrState().prompts.at(-1).text, /--verbose is a word here/);

    // A status ask is delivered only when the worker took the probe.
    t.patchHerdr(s => { s.panes[t.row(1).pane_id].agent_status = 'working'; });
    json(t.run(['handoff', 'status', 'S1', '--ask', '--json']));
    const busy = await ended(2);
    assert.strictEqual(busy.state, 'failed');
    assert.match(busy.outcome, /^S1 · asked: no: the worker is working · summary never reported/);
    assert.ok(history().every(h => h.outcome === null || !h.outcome.includes('do it')), 'no request text in outcomes');

    // A start whose pane is left behind is uncertain, with the recovery it printed.
    t.patchHerdr(s => { s.failStart = 'timeout'; s.keepFailedPane = true; });
    json(t.run(['handoff', 'new', ...args, '--json']));
    const unsure = await ended(3);
    assert.strictEqual(unsure.state, 'uncertain');
    assert.strictEqual(unsure.session_id, 2, 'the session is linked as soon as it exists');
    assert.match(unsure.outcome, /S2 is recorded with its brief held, but whether its agent started is uncertain/);
    t.patchHerdr(s => { s.failStart = null; s.keepFailedPane = false; });

    // A queued handoff runs only under the owner claim and the caller it was queued with.
    const queue = (owner_claim, delegated_by = null, opts = { title: 'Late', request: 'late', reason: 'r', json: true, _: [] }) => {
      const d = t.open();
      try {
        return Number(d.prepare(`INSERT INTO handoffs (action, state, delegated_by, caller_pane, owner_claim, created_at, updated_at, args)
          VALUES ('new', 'queued', ?, 'w1:p0', ?, 'x', 'x', ?)`).run(delegated_by, owner_claim, JSON.stringify(opts)).lastInsertRowid);
      } finally { d.close(); }
    };
    const sessions = () => json(t.run(['history', '--json'])).assignments.length;
    const before = sessions();
    const stale = queue('an earlier claim');
    ok(t.run(['run-handoff', `H${stale}`]));
    assert.match(history().find(h => h.id === stale).outcome, /orchestrator changed after this handoff was queued/);
    const claim = t.owner().claim_id;
    const asWorker = queue(claim, 1);
    ok(t.run(['run-handoff', `H${asWorker}`]));
    assert.match(history().find(h => h.id === asWorker).outcome, /caller changed before it ran/);
    assert.strictEqual(sessions(), before, 'neither created a session');

    // Delegation is bounded: Claude or Pi only, one level, a few open children.
    const me = t.worker(1);
    t.patchHerdr(s => { s.panes[t.row(1).pane_id].agent_status = 'idle'; });
    assert.match(t.run(['handoff', 'new', '--harness', 'codex', ...args], me).stderr, /a delegated child runs on/);
    // Delegations still queued count against the bound, so a burst cannot pass it.
    const burst = t.open();
    try {
      const q = burst.prepare("INSERT INTO handoffs (action, state, delegated_by, caller_pane, created_at, updated_at) VALUES ('new', 'queued', 1, 'w1:p1', 'x', 'x')");
      for (let i = 0; i < 3; i++) q.run();
    } finally { burst.close(); }
    assert.match(t.run(['handoff', 'new', ...args], me).stderr, /W1 already has 3 open or queued delegated children/);
    const clear = t.open();
    try { clear.prepare("UPDATE handoffs SET state = 'interrupted' WHERE delegated_by = 1 AND state = 'queued'").run(); } finally { clear.close(); }
    for (let i = 0; i < 3; i++) {
      const r = json(t.run(['handoff', 'new', '--title', `Child ${i}`, '--request', 'child', '--reason', 'r', '--json'], me));
      await ended(Number(r.handoff.slice(1)));
    }
    assert.match(t.run(['handoff', 'new', ...args], me).stderr, /already has 3 open or queued delegated children/);
    const child = json(t.run(['history', '--json'])).assignments.find(a => a.delegated_by === 1);
    assert.match(t.run(['handoff', 'new', ...args], t.worker(child.session_id)).stderr, /is a delegated worker/);
    // A delegation queued past the bound (its queue-time count raced) is refused again when it runs.
    const late = t.open();
    let lateId;
    try {
      lateId = Number(late.prepare(`INSERT INTO handoffs (action, state, delegated_by, caller_pane, owner_claim, created_at, updated_at, args)
        VALUES ('new', 'queued', 1, ?, ?, 'x', 'x', ?)`).run(me.HERDR_PANE_ID, t.owner().claim_id,
        JSON.stringify({ title: 'Late child', request: 'late', reason: 'r', json: true, _: [] })).lastInsertRowid);
    } finally { late.close(); }
    const children = json(t.run(['history', '--json'])).assignments.length;
    ok(t.run(['run-handoff', `H${lateId}`], me));
    const lateEnd = history().find(h => h.id === lateId);
    assert.strictEqual(lateEnd.state, 'failed');
    assert.match(lateEnd.outcome, /W1 already has 3 open or queued delegated children/);
    assert.strictEqual(json(t.run(['history', '--json'])).assignments.length, children, 'no child was created');
    // A child's successor stays one level down and still counts against the bound.
    const next = json(t.run(['new', '--json', '--from', `S${child.session_id}`, '--title', 'Child again', '--request', 'carry on', '--reason', 'r']));
    const successor = Number(next.session.slice(1));
    assert.strictEqual(t.row(child.session_id).status, 'superseded');
    assert.strictEqual(t.row(successor).worker_id, t.row(child.session_id).worker_id);
    assert.match(t.run(['handoff', 'new', ...args], t.worker(successor)).stderr, /is a delegated worker/);
    assert.match(t.run(['handoff', 'new', ...args], me).stderr, /W1 already has 3 open or queued delegated children/);

    // A reused pid: --force, once the owner has checked it is not the runner.
    const d = t.open();
    let held;
    try { held = Number(d.prepare("INSERT INTO handoffs (action, state, caller_pane, runner_pid, created_at, updated_at) VALUES ('new', 'running', 'w1:p0', ?, 'x', 'x')").run(process.pid).lastInsertRowid); } finally { d.close(); }
    assert.match(t.run(['recover-handoff', `H${held}`, '--reason', 'r']).stderr, /add --force/);
    ok(t.run(['recover-handoff', `H${held}`, '--reason', 'pid belongs to the test runner', '--force']));
  } finally { t.cleanup(); }
});
