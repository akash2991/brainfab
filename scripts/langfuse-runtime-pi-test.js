'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createController, usageDetails } = require('../runtime/langfuse/pi.js');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function harness(options = {}) {
  const handlers = new Map();
  const records = [];
  const states = new Map();
  const bindings = [];
  let now = 100000;
  let runs = 0;
  let flushes = 0;
  const flow = {
    id: seed => hash(String(seed ?? ++now)).slice(0, 16),
    begin: opts => ({ ...opts, harness: 'pi', traceId: hash(`trace:${++runs}`).slice(0, 32), rootSpanId: hash(`root:${runs}`).slice(0, 16),
      sessionId: opts.nativeSessionId, nativeSessionId: opts.nativeSessionId, runId: String(runs), startedAt: now, skillsInvoked: [], skillsLoaded: [] }),
    session: () => null, resolve: run => run, update: (run, patch) => ({ ...run, ...patch }),
    captureBrainfabCommand: run => run,
    createToolLaunch(run) { return this.store.createLaunch(run, { multiUse: true }); },
    captureSkill: (run, event) => ({ ...run, skillsLoaded: event.success && event.toolName === 'read' ? ['test-driven-development'] : [] }),
    readState: key => states.get(key), writeState: (key, value) => states.set(key, value),
    submit: (run, batch) => records.push(...batch.map(record => structuredClone({ ...record, context: run }))),
    flush: async () => { flushes++; return { accepted: 1 }; },
    store: { createLaunch: (parent, child) => { const binding = { nonce: crypto.randomBytes(16).toString('hex'), parent, ...child }; bindings.push(binding); return binding; } }
  };
  const pi = { on: (name, handler) => { const list = handlers.get(name) || []; list.push(handler); handlers.set(name, list); },
    registerTool: tool => { pi.contextTool = tool; }, getThinkingLevel: () => 'low',
    registerFlag: (name, config) => { assert.equal(name, 'brainfab-tracing'); assert.equal(config.default, false); },
    getFlag: () => options.perRun ?? true };
  const ctx = { cwd: options.cwd || fs.realpathSync(os.tmpdir()), model: { id: 'test-model', provider: 'test-provider' }, thinkingLevel: 'low',
    isProjectTrusted: () => options.trusted !== false,
    sessionManager: { getSessionId: () => '11111111-1111-4111-8111-111111111111' }, hasUI: false };
  const controller = createController(pi, { flow, clock: () => ++now, enabled: options.enabled });
  const emit = async (type, fields = {}) => { for (const handler of handlers.get(type) || []) await handler({ type, ...fields }, ctx); };
  return { pi, flow, records, bindings, states, controller, emit, ctx, get runs() { return runs; }, get flushes() { return flushes; } };
}

const canary = 'sk-lf-BRAINFAB_SYNTHETIC_ONLY_PI_TEST password=NOT_REAL brainfab@example.invalid 000-00-0000';

test('Pi exports metadata/usage only; payloads and arguments never reach records/checkpoints', async () => {
  const h = harness();
  await h.emit('session_start');
  await h.emit('input', { text: canary });
  await h.emit('before_agent_start', { messageType: 'user', prompt: canary });
  await h.emit('before_provider_request');
  await h.emit('message_end', { message: { role: 'assistant', model: 'observed-model', provider: 'test-provider', content: [{ type: 'text', text: canary }], usage: { input: 12, output: 6, reasoning: 2, cacheRead: 3 }, stopReason: 'toolUse' } });
  await h.emit('tool_execution_start', { toolCallId: 'read-1', toolName: 'read', args: { path: '/synthetic/.agents/skills/test-driven-development/SKILL.md', secret: canary } });
  await h.emit('tool_execution_end', { toolCallId: 'read-1', toolName: 'read', result: { content: [{ type: 'text', text: canary }] }, isError: false });
  await h.emit('agent_before_settle', { outcome: 'completed' });
  await h.emit('agent_settled', { aborted: false });
  assert.ok(h.records.some(record => record.type === 'AGENT'));
  const generation = h.records.find(record => record.type === 'GENERATION');
  assert.equal(generation.model, 'observed-model');
  assert.equal(generation.usage.input, 12);
  assert.equal(generation.usage.output, 4);
  assert.equal(generation.usage.output_reasoning_tokens, 2);
  assert.ok(h.records.some(record => record.context.skillsLoaded.includes('test-driven-development')));
  assert.ok(!JSON.stringify(h.records).includes(canary));
  assert.ok(!JSON.stringify([...h.states.values()]).includes(canary));
  assert.equal(h.flushes, 1);
});

test('Bash carries only an exact non-secret launch nonce; original command is not checkpointed', async () => {
  const h = harness();
  await h.emit('before_agent_start', { messageType: 'user', prompt: canary });
  const input = { command: `printf '%s' '${canary}'` };
  await h.emit('tool_call', { toolName: 'bash', input });
  assert.ok(input.command.startsWith(`export BRAINFAB_TRACE_LAUNCH_ID='${h.bindings[0].nonce}'\n`));
  assert.ok(input.command.endsWith(`printf '%s' '${canary}'`));
  assert.ok(!JSON.stringify([...h.states.values(), ...h.bindings]).includes(canary));
});

test('Herdr result binds exact child IDs and a custom continuation reuses its original parent', async () => {
  const h = harness();
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'synthetic task' });
  const parent = [...h.controller.getRoots().values()][0].run;
  await h.emit('tool_execution_start', { toolName: 'subagent', toolCallId: 'dispatch-1', args: { task: canary } });
  const details = { id: 'launch-1', name: 'synthetic-test', agent: 'backend-engineer', sessionFile: '/synthetic/child.jsonl', status: 'started' };
  await h.emit('tool_execution_end', { toolName: 'subagent', toolCallId: 'dispatch-1', isError: false, result: { details } });
  assert.equal(h.bindings[0].launchId, 'launch-1');
  assert.equal(h.bindings[0].sessionFile, undefined, 'a resumed invocation may reuse the transcript but not its original parent capability');
  assert.equal(h.bindings[0].parent.rootSpanId, parent.rootSpanId);
  await h.emit('agent_settled', { aborted: false });
  await h.emit('before_agent_start', { messageType: 'custom', message: { customType: 'subagent_result', details } });
  await h.emit('before_provider_request');
  await h.emit('message_end', { message: { role: 'assistant', model: 'test-model', stopReason: 'stop', usage: { input: 1, output: 1 } } });
  await h.emit('agent_before_settle', { outcome: 'completed' });
  await h.emit('agent_settled', { aborted: false });
  assert.equal(h.runs, 1);
  assert.ok(!h.records.some(record => record.type === 'TOOL' && record.toolName === 'subagent'));
  assert.equal(h.records.at(-1).id, parent.rootSpanId);
  assert.equal(h.records.at(-1).outcome, 'completed');
});

test('abort and reload do not falsely label unfinished work as completed', async () => {
  const h = harness();
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'test' });
  await h.emit('before_provider_request');
  await h.emit('agent_settled', { aborted: true });
  assert.equal(h.records.at(-1).outcome, 'aborted');
  await h.emit('tool_execution_start', { toolName: 'read', toolCallId: 'unfinished', args: { path: canary } });
  await h.emit('session_shutdown', { reason: 'reload' });
  assert.ok(h.records.some(record => record.type === 'TOOL' && record.outcome === 'interrupted'));
  assert.ok(h.records.some(record => record.type === 'GENERATION' && record.outcome === 'aborted'));
  assert.equal(h.flushes, 2);
  assert.equal(h.controller.getRoots().size, 0);
});

test('nested tool calls use their actual tool parent rather than the generation', async () => {
  const h = harness();
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'test' });
  await h.emit('tool_execution_start', { toolName: 'codemode', toolCallId: 'code' });
  await h.emit('tool_execution_start', { toolName: 'read', toolCallId: 'code/1', parentToolCallId: 'code' });
  await h.emit('tool_execution_end', { toolName: 'read', toolCallId: 'code/1', result: {}, isError: false });
  await h.emit('tool_execution_end', { toolName: 'codemode', toolCallId: 'code', result: {}, isError: false });
  const child = h.records.find(record => record.type === 'TOOL' && record.toolName === 'read');
  const parent = h.records.find(record => record.type === 'TOOL' && record.toolName === 'codemode');
  assert.equal(child.parentId, parent.id);
});

test('native subagent error envelopes are failures without exporting their contents', async () => {
  const h = harness();
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'test' });
  await h.emit('tool_execution_start', { toolName: 'subagent', toolCallId: 'launch' });
  await h.emit('tool_execution_end', { toolName: 'subagent', toolCallId: 'launch', isError: false, result: { details: { error: canary } } });
  assert.equal(h.records.find(record => record.type === 'TOOL').outcome, 'error');
  assert.equal(JSON.stringify(h.records).includes(canary), false);
});

test('shutdown does not extend a completed actor span into idle time', async () => {
  const h = harness();
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'test' });
  await h.emit('before_provider_request');
  await h.emit('message_end', { message: { role: 'assistant', stopReason: 'stop', model: 'test-model', usage: {} } });
  await h.emit('agent_settled', { aborted: false });
  const endTime = h.records.filter(record => record.type === 'AGENT').at(-1).endTime;
  await h.emit('session_shutdown', { reason: 'exit' });
  assert.equal(h.records.filter(record => record.type === 'AGENT').at(-1).endTime, endTime);
});

test('reasoning counts never create negative output usage', () => {
  assert.equal(usageDetails({ output: 1, reasoning: 2 }).output, 1);
  assert.equal(usageDetails({ output: 1, reasoning: 2 }).output_reasoning_tokens, undefined);
});

function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'brainfab-pi-policy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  return root;
}
function marker(root, declaration = { schema: 1, enabled: true, captureMode: 'metadata-only' }) {
  const file = path.join(root, '.brainfab/tracing.json');
  fs.mkdirSync(path.join(root, '.brainfab/observability'), { recursive: true });
  fs.writeFileSync(path.join(root, '.brainfab/observability/pi.js'), '// never executed by injected flow');
  fs.writeFileSync(file, typeof declaration === 'string' ? declaration : JSON.stringify(declaration));
  return file;
}
async function exercise(h) {
  await h.emit('session_start');
  await h.emit('input', { text: canary });
  await h.emit('before_agent_start', { messageType: 'user', prompt: canary });
  await h.emit('before_provider_request');
  await h.emit('tool_execution_start', { toolName: 'read', toolCallId: 'read-1' });
  await h.emit('tool_execution_end', { toolName: 'read', toolCallId: 'read-1' });
  await h.emit('agent_settled', { aborted: false });
}
async function refused(h, label) {
  assert.equal(h.controller.start(h.ctx), false, label);
  await exercise(h);
  const result = await h.controller.getContextTool().execute('probe', {}, undefined, undefined, h.ctx);
  assert.equal(result.details, undefined, label);
  await h.emit('session_shutdown');
  assert.equal(h.runs, 0, label);
  assert.equal(h.records.length, 0, label);
  assert.equal(h.states.size, 0, label);
  assert.equal(h.flushes, 0, label);
}

test('direct controller requires applicable cwd opt-in or a strict explicit per-run boolean', async t => {
  const root = project(t);
  for (const perRun of [false, 'true', 1]) await refused(harness({ cwd: root, perRun }), `absent / perRun=${perRun}`);
  const explicit = harness({ cwd: root, perRun: true });
  await exercise(explicit);
  assert.equal(explicit.runs, 1, 'trusted explicit-resource probe is allowed without settings or marker');
  marker(root);
  const nested = path.join(root, 'nested/deeper'); fs.mkdirSync(nested, { recursive: true });
  const automatic = harness({ cwd: nested, perRun: false });
  await exercise(automatic);
  assert.equal(automatic.runs, 1, 'cwd may inherit applicable enabled root');
  await refused(harness({ cwd: nested, perRun: true, enabled: false }), 'controller disable remains stronger');
});

test('direct controller honors root/intermediate/cwd refusals even with explicit per-run authorization', async t => {
  const root = project(t);
  const nested = path.join(root, 'nested'); const leaf = path.join(nested, 'deeper');
  fs.mkdirSync(leaf, { recursive: true });
  const enabled = { schema: 1, enabled: true, captureMode: 'metadata-only' };
  for (const declarationRoot of [root, nested, leaf]) {
    marker(root, enabled);
    for (const [name, declaration] of [
      ['disabled', { ...enabled, enabled: false }], ['malformed', '{'], ['invalid value', 'null'],
      ['invalid schema', { ...enabled, schema: 2 }], ['invalid mode', { ...enabled, captureMode: 'content' }],
      ['invalid runtime', { ...enabled, runtime: '../escape' }], ['oversized', ' '.repeat(4097)]
    ]) {
      marker(declarationRoot, declaration);
      for (const cwd of new Set([declarationRoot, leaf])) for (const perRun of [false, true]) {
        await refused(harness({ cwd, perRun }), `${name} / ${path.relative(root, declarationRoot)} / perRun=${perRun}`);
      }
    }
    const file = marker(declarationRoot);
    const open = fs.openSync;
    fs.openSync = function (target, ...args) {
      if (target === file) throw Object.assign(new Error('synthetic unreadable marker'), { code: 'EACCES' });
      return open.call(this, target, ...args);
    };
    try {
      for (const perRun of [false, true]) await refused(harness({ cwd: leaf, perRun }), 'unreadable declaration');
    } finally { fs.openSync = open; }
    fs.rmSync(file);
    fs.symlinkSync(path.join(root, 'missing-marker'), file);
    for (const perRun of [false, true]) await refused(harness({ cwd: leaf, perRun }), 'dangling marker link is refusal, not absence');
    fs.rmSync(file);
  }
});

test('direct controller honors global kill switches and native trust, with markers and explicit opt-in', async t => {
  const root = project(t);
  for (const declared of [false, true]) {
    if (declared) marker(root);
    for (const name of ['BRAINFAB_TRACING_ENABLED', 'LANGFUSE_TRACING_ENABLED']) {
      const original = process.env[name];
      try {
        for (const value of ['false', '0', 'FALSE']) {
          process.env[name] = value;
          await refused(harness({ cwd: root, perRun: true }), `${name}=${value}`);
        }
      } finally { if (original === undefined) delete process.env[name]; else process.env[name] = original; }
    }
    await refused(harness({ cwd: root, perRun: true, trusted: false }), 'trust refusal');
    const unknown = harness({ cwd: root, perRun: true }); delete unknown.ctx.isProjectTrusted;
    await refused(unknown, 'missing trust API fails closed');
  }
});

test('policy is checked at the actual event/tool cwd and refusal added after startup stops capture', async t => {
  const root = project(t); marker(root);
  const nested = path.join(root, 'nested'); fs.mkdirSync(nested);
  const h = harness({ cwd: root, perRun: true });
  assert.equal(h.controller.start(h.ctx), true);
  marker(nested, { schema: 1, enabled: false, captureMode: 'metadata-only' });
  h.ctx.cwd = nested;
  await refused(h, 'event cwd refusal overrides runtime root opt-in');
  const later = harness({ cwd: root, perRun: true });
  await exercise(later);
  const before = [later.runs, later.records.length, later.states.size, later.flushes];
  marker(root, '{');
  await exercise(later);
  await later.controller.getContextTool().execute('probe', {}, undefined, undefined, later.ctx);
  await later.emit('session_shutdown');
  assert.deepEqual([later.runs, later.records.length, later.states.size, later.flushes], before, 'no flush/checkpoint/export after refusal');
  assert.equal(later.controller.getRoots().size, 0, 'refused shutdown still releases in-memory controller');
});

test('a turn and a shutdown deliver even when capture is refused at capacity', async () => {
  const h = harness();
  await h.emit('session_start');
  await h.emit('input', { text: 'synthetic' });
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'synthetic' });
  // A full outbox or adapter cap refuses new records; only delivery frees it.
  h.flow.submit = () => { throw new Error('Tracing checkpoint capacity exceeded'); };
  await h.emit('agent_before_settle', { outcome: 'completed' });
  await h.emit('agent_settled', { aborted: false });
  assert.equal(h.flushes, 1, 'agent_settled delivers after a refused capture');
  await h.emit('session_shutdown');
  assert.equal(h.flushes, 2, 'session_shutdown delivers after a refused capture');
});

test('a turn delivers even when capture is refused before its root exists', async () => {
  const h = harness();
  // The adapter cap refuses the first root: no run state exists for the turn.
  h.flow.begin = () => { throw new Error('Tracing checkpoint capacity exceeded'); };
  await h.emit('session_start');
  await h.emit('input', { text: 'synthetic' });
  await h.emit('before_agent_start', { messageType: 'user', prompt: 'synthetic' });
  await h.emit('agent_before_settle', { outcome: 'completed' });
  await h.emit('agent_settled', { aborted: false });
  assert.equal(h.runs, 0, 'no root was created');
  assert.equal(h.flushes, 1, 'agent_settled still delivers what is queued');
});

// Grid: turn A (which dispatches a child), turn B, then the continuation of
// A when its child's result arrives. Every flow operation this session
// reaches fails from its Nth call on, or in a burst of 1 to 6 calls from the
// Nth (transient failures, then recovery: a burst can span the end of one turn
// and the start of the next, and where it ends decides what recovers). In every cell: the fault was
// injected; no error reaches Pi; each settled turn attempts delivery; no
// record of B shares a trace with a record of A or of A's continuation (each
// phase has its own token count and tool, so ownership is checkable);
// shutdown attempts delivery and leaves no root behind.
// Every starting call is tried. Not covered: full-content capture.
const PHASES = { A: { usage: 101, tool: 'read' }, B: { usage: 202, tool: 'grep' }, C: { usage: 303, tool: 'ls' } };
async function piPhase(h, phase, start) {
  await start();
  await h.emit('before_provider_request');
  await h.emit('message_end', { message: { role: 'assistant', model: 'm', provider: 'p', content: [],
    usage: { input: PHASES[phase].usage, output: 1 }, stopReason: 'toolUse' } });
  await h.emit('tool_execution_start', { toolCallId: `${phase}-1`, toolName: PHASES[phase].tool, args: { path: '/synthetic' } });
  await h.emit('tool_execution_end', { toolCallId: `${phase}-1`, toolName: PHASES[phase].tool, result: { content: [] }, isError: false });
}
const phaseOf = record => Object.keys(PHASES).find(phase => record.type === 'GENERATION'
  ? record.usage?.input === PHASES[phase].usage : record.type === 'TOOL' && record.toolName === PHASES[phase].tool);

// How often this session calls each operation when nothing fails. Cells only
// fail calls that happen, and assert the injection, so this table stays true.
const PI_CALLS = { begin: 2, submit: 11, update: 3, resolve: 1, readState: 1, writeState: 8, captureSkill: 1, flush: 3 };
for (const [method, reached] of Object.entries(PI_CALLS)) {
  for (const kind of ['from', 'burst1', 'burst2', 'burst3', 'burst4', 'burst5', 'burst6']) {
    for (let n = 1; n <= reached; n++) {
      test(`Pi grid: ${method} fails ${kind} call ${n}; delivery continues and nothing is misattributed`, async () => {
        const h = harness();
        const original = h.flow[method];
        let calls = 0;
        h.flow[method] = function (...args) {
          calls++;
          const failing = kind === 'from' ? calls >= n : calls >= n && calls < n + Number(kind.slice(5));
          if (failing) throw new Error('Tracing checkpoint capacity exceeded');
          return original.apply(this, args);
        };
        let flushAttempts = 0;
        const flush = h.flow.flush;
        h.flow.flush = async function (...args) { flushAttempts++; return flush.apply(this, args); };
        const settle = async label => {
          const before = flushAttempts;
          await h.emit('agent_before_settle', { outcome: 'completed' });
          await h.emit('agent_settled', { aborted: false });
          assert.ok(flushAttempts > before, `${label} attempted delivery`);
        };
        const details = { id: 'launch-1', name: 'grid-child', agent: 'backend-engineer', sessionFile: '/synthetic/grid-child.jsonl', status: 'started' };
        await h.emit('session_start');
        await piPhase(h, 'A', async () => {
          await h.emit('input', { text: 'synthetic' });
          await h.emit('before_agent_start', { messageType: 'user', prompt: 'synthetic' });
        });
        await h.emit('tool_execution_start', { toolName: 'subagent', toolCallId: 'dispatch-1', args: { task: 'synthetic' } });
        await h.emit('tool_execution_end', { toolName: 'subagent', toolCallId: 'dispatch-1', isError: false, result: { details } });
        await settle('turn A');
        await piPhase(h, 'B', async () => {
          await h.emit('input', { text: 'synthetic' });
          await h.emit('before_agent_start', { messageType: 'user', prompt: 'synthetic' });
        });
        await settle('turn B');
        await piPhase(h, 'C', () => h.emit('before_agent_start', { messageType: 'custom', message: { customType: 'subagent_result', details } }));
        await settle('the continuation of A');
        assert.ok(calls >= n, `the ${method} fault was injected (${calls} calls)`);
        const traces = { A: new Set(), B: new Set(), C: new Set() };
        for (const record of h.records) { const phase = phaseOf(record); if (phase) traces[phase].add(record.traceId); }
        const borrowed = [...traces.B].filter(trace => traces.A.has(trace) || traces.C.has(trace));
        assert.deepEqual(borrowed, [], 'a record of turn B shares a trace with turn A or its continuation');
        const before = flushAttempts;
        await h.emit('session_shutdown');
        assert.ok(flushAttempts > before, 'shutdown attempted delivery');
        assert.equal(h.controller.getRoots().size, 0, 'shutdown left no root behind');
      });
    }
  }
}
