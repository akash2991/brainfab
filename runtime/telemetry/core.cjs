'use strict';

// Factory telemetry: one event shape for every harness, written by hooks and plain code only.
//
// A harness's native hook payload goes in; one metadata-only line comes out, appended to a local JSON-lines file.
// Nothing here prints to the agent, asks it for anything, or stores what it read, wrote or ran: a shell command is
// reduced to the kinds of act it contains (test, commit, push, ...) and the Herdr panes it addresses, a prompt to its
// length. Persona, ticket and project are derived from the checkout, the branch and the Herdr tab label.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const SCHEMA = 1;
// Recorder defaults use the native registry (injected by pinned launchers). Importing location
// helpers for the installer must not initialize it: the CLI reads registries through preflight.
let registry;
const nativeRegistry = () => registry ??= require('./harnesses.json');
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const hasSessionId = session => typeof session === 'string' && ID.test(session);
const NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const PERSONA = /^[a-z][a-z0-9-]{0,79}$/;
const TICKET = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9}-[1-9]\d{0,5})(?![A-Za-z0-9])/;
const PANE = /^[A-Za-z0-9_.:-]{1,120}$/;
const MAX_LINE = 3500;
const MAX_GIT_METADATA = 4096;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9 ._:/()[\]-]{0,127}$/;
const PI_INPUT_SOURCES = new Set(['interactive', 'extension', 'rpc']);

// A conservative lexer for simple shell commands. Never execute or expand anything. Unsupported shell structure
// (including substitutions and redirections/heredocs) discards classification rather than searching its contents.
function shellCommands(command) {
  const commands = [];
  let args = [], value = '', quote = '', started = false, dynamic = false, split = false, compound = false;
  const word = () => {
    if (started) args.push({ value, dynamic, split });
    value = ''; started = false; dynamic = false; split = false;
  };
  const end = () => { word(); if (args.length) commands.push(args); args = []; };
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (c === quote) quote = ''; else value += c;
    } else if (c === '\\' && (!quote || ['$', '`', '"', '\\', '\n'].includes(next))) {
      if (next === undefined) return null;
      i += 1;
      if (next !== '\n') { value += next; started = true; }
    } else if (c === quote) quote = '';
    else if (!quote && (c === '"' || c === "'")) { quote = c; started = true; }
    else if (c === '$') {
      if (['(', '"', "'", '['].includes(next)) return null;
      if (next === '{') {
        const variable = /^\{[A-Za-z_]\w*\}/.exec(command.slice(i + 1));
        if (!variable) return null;
        value += variable[0];
        i += variable[0].length;
      }
      value += '$'; started = true; dynamic = true; split ||= !quote;
    } else if (c === '`' || (!quote && '<>(){}'.includes(c))) return null;
    else if (!quote && c === '#' && !started) {
      end();
      i = command.indexOf('\n', i);
      if (i === -1) break;
    } else if (!quote && ';|&\n'.includes(c)) {
      if (c !== '\n') compound = true;
      end();
    } else if (!quote && (c === ' ' || c === '\t')) word();
    else {
      value += c; started = true;
      if (!quote && '*?[~!'.includes(c)) { dynamic = true; split = true; }
    }
  }
  if (quote) return null;
  end();
  return { commands, direct: !compound && commands.length === 1 };
}

const act = body => new RegExp(`^(?:${body})(?: |$)`);
const ACTS = [
  ['test', act(String.raw`(?:npm|pnpm|yarn|bun) (?:run )?test|node --test|(?:npx )?(?:jest|vitest|playwright test|mocha)|pytest|python3? -m (?:pytest|unittest)|go test|cargo test|(?:bundle exec )?rspec|mvn (?:\S+ )*test|(?:\.\/)?gradlew? (?:\S+ )*test|swift test|make (?:test|check)`)],
  ['pr.create', act(String.raw`gh pr create`)],
  ['pr.merge', act(String.raw`gh pr merge|node \S*merge-pr\.js`)],
];
// Git handles global options before dispatching its first non-option token (git.c handle_options).
// Query flags and unknown forms are not evidence of a subcommand. Only long options below accept '='.
const GIT_SWITCHES = new Set(['-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects', '--no-lazy-fetch',
  '--no-optional-locks', '--no-advice', '--literal-pathspecs', '--no-literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs']);
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source']);

function gitAct(args) {
  for (let i = 0; i < args.length; i++) {
    const { value, dynamic, split } = args[i];
    if (dynamic || split) return undefined;
    if (!value.startsWith('-')) return value === 'commit' || value === 'push' ? value : undefined;
    if (GIT_SWITCHES.has(value)) continue;
    if (GIT_VALUE_OPTIONS.has(value)) {
      const argument = args[++i];
      if (!argument || argument.dynamic || argument.split) return undefined;
      continue;
    }
    const equals = value.indexOf('=');
    if (equals !== -1 && value.startsWith('--')) {
      const option = value.slice(0, equals);
      if (GIT_VALUE_OPTIONS.has(option) || option === '--exec-path') continue;
    }
    return undefined;
  }
  return undefined;
}

const WRAPPERS = new Set(['sudo', 'time', 'exec', 'command', 'env', 'nice']);
const HERDR_KINDS = new Map([['pi', 'pi'], ['claude', 'claude'], ['codex', 'codex'], ['agy', 'antigravity']]);
const START_OPTIONS = new Set(['--pane', '--kind', '--timeout']);
const TRACE_OPTIONS = new Set(['--pane', '--actor', '--harness', '--name', '--cwd', '--model', '--effort', '--persona', '--ticket', '--timeout']);

// Validate only the supported static CLI shapes; a valid shape is not evidence of a native session ID.
// Herdr accepts --flag=value. Brainfab trace's launch parser accepts only separate option/value pairs.
// Forwarded native argv is opaque (it could reopen a saved session), so don't extract a target from it.
function launchTarget(args, trace) {
  const options = trace ? TRACE_OPTIONS : START_OPTIONS;
  const flags = new Map(), names = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.dynamic || arg.split) return undefined;
    if (!arg.value.startsWith('-')) { names.push(arg.value); continue; }
    const eq = arg.value.indexOf('=');
    if (trace && eq !== -1) return undefined;
    const flag = eq < 0 ? arg.value : arg.value.slice(0, eq);
    if (!options.has(flag) || flags.has(flag)) return undefined;
    const slot = eq < 0 ? args[++i] : { value: arg.value.slice(eq + 1) };
    if (!slot?.value || slot.dynamic || slot.split || slot.value.startsWith('--')) return undefined;
    flags.set(flag, slot.value);
  }
  const pane = flags.get('--pane') || '';
  if (!PANE.test(pane) || pane.startsWith('-')) return undefined;
  const timeout = flags.get('--timeout');
  if (timeout && (!/^\d+$/.test(timeout) || +timeout < (trace ? 1000 : 1) || +timeout > (trace ? 60000 : 300000))) return undefined;
  if (!trace) {
    const harness = HERDR_KINDS.get(flags.get('--kind'));
    return harness && names.length === 1 && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(names[0]) ? { pane, harness } : undefined;
  }
  const harness = flags.get('--harness');
  if (names.length || !['pi', 'claude'].includes(harness) || !/^[a-z][a-z0-9_-]{0,31}$/.test(flags.get('--name') || '')) return undefined;
  const matches = (flag, regex) => !flags.has(flag) || regex.test(flags.get(flag));
  if (!matches('--actor', /^[A-Za-z0-9_-]{32,128}$/) || !matches('--persona', /^[a-z][a-z0-9-]{0,79}$/) ||
    !matches('--ticket', /^[A-Z][A-Z0-9]{1,15}-[1-9]\d*$/) || !matches('--effort', /^(off|minimal|low|medium|high|xhigh|max)$/) ||
    !matches('--model', /^(?!.*(?:[sp]k-|:\/\/))[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)) return undefined;
  return { pane, harness };
}

function pick(object, keys, accept = value => value !== undefined && value !== null && value !== '') {
  for (const key of keys) {
    let value = object;
    for (const part of key.split('.')) value = value && typeof value === 'object' ? value[part] : undefined;
    if (accept(value)) return value;
  }
  return undefined;
}

const text = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : undefined);

function classify(command) {
  if (typeof command !== 'string' || !command) return {};
  const shell = shellCommands(command);
  if (!shell) return {};
  const acts = new Set();
  let launch;
  for (const words of shell.commands) {
    let start = 0;
    while (start < words.length && ((!words[start].dynamic && WRAPPERS.has(words[start].value)) || /^[A-Za-z_]\w*=/.test(words[start].value))) start += 1;
    const argv = words.slice(start);
    if (!argv.length || argv[0].dynamic) continue;
    // Static act patterns see spaces between argv slots only, never whitespace embedded inside one.
    const shape = argv.map(arg => arg.value.replace(/\s/g, '\0')).join(' ');
    for (const [kind, pattern] of ACTS) if (pattern.test(shape)) acts.add(kind);
    const [cmd, sub, verb, ...rest] = argv;
    if (cmd.value === 'git') {
      const kind = gitAct(argv.slice(1));
      if (kind) acts.add(kind);
    }
    // Only a standalone invocation supplies a tentative launch target. Prompt commands are counted
    // as attempts only; neither their arguments nor a generic tool outcome confirm a dispatch.
    const standalone = shell.direct && start === 0;
    if (cmd.value === 'herdr' && !sub?.dynamic && sub?.value === 'agent' && !verb?.dynamic) {
      if (verb?.value === 'start') {
        acts.add('spawn');
        if (standalone) launch = launchTarget(rest, false);
      } else if (verb?.value === 'prompt') acts.add('dispatch');
    } else if (cmd.value === 'node' && /(?:^|\/)brainfab-trace\.cjs$/.test(sub?.value || '') && !sub.split && !verb?.dynamic && verb?.value === 'launch') {
      acts.add('spawn');
      if (standalone) launch = launchTarget(rest, true);
    }
  }
  const ordered = ['test', 'commit', 'push', 'pr.create', 'pr.merge', 'spawn', 'dispatch'].filter(kind => acts.has(kind));
  return {
    ...(ordered.length ? { acts: ordered } : {}),
    ...(launch ? { targets: [launch.pane], launchHarness: launch.harness } : {}),
  };
}

function physicalDirectory(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
  try {
    const resolved = fs.realpathSync.native(cwd);
    return fs.statSync(resolved).isDirectory() ? resolved : undefined;
  } catch { return undefined; }
}

// The checkout a directory belongs to, read from the files git keeps, without starting git.
function checkout(cwd) {
  if (typeof cwd !== 'string' || !cwd) return {};
  return checkoutAt(physicalDirectory(path.isAbsolute(cwd) ? cwd : path.resolve(cwd)));
}

// Optional attribution: inspect the open descriptor before reading it, even if lstat saw a
// regular file. Use a single bounded read and reject path identity or byte-count mismatches.
// Only a missing path (e.g. commondir in a main checkout) is distinct from an unsupported file.
function readGitBytes(file, observed, prefix = false) {
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
  if (!O_NOFOLLOW || !O_NONBLOCK) throw new Error('Cannot safely open Git metadata');
  if (!observed) {
    try { observed = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  const supported = stat => stat.isFile() && stat.size > 0 && (prefix || stat.size <= MAX_GIT_METADATA);
  if (!supported(observed)) throw new Error('Unsupported Git metadata');
  const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!supported(stat) || stat.dev !== observed.dev || stat.ino !== observed.ino || stat.size !== observed.size) {
      throw new Error('Unsupported opened Git metadata');
    }
    const truncated = prefix && stat.size > MAX_GIT_METADATA;
    const expected = truncated ? MAX_GIT_METADATA : stat.size;
    const body = Buffer.alloc(truncated ? expected : expected + 1);
    const size = fs.readSync(fd, body, 0, body.length, 0);
    if (size !== expected) throw new Error('Incomplete or changed Git metadata');
    return body.subarray(0, size);
  } finally { fs.closeSync(fd); }
}

function readGitMetadata(file, observed) {
  const bytes = readGitBytes(file, observed);
  if (bytes === null) return null;
  const line = bytes.toString('utf8').replace(/\r?\n$/, '');
  if (!line || /[\r\n\0]/.test(line)) throw new Error('Unsupported Git metadata line');
  return line;
}

// Only infer SHA-1 for an explicit repository format 0 in the common config. Accept a
// simple, single-line subset of Git config; don't follow includes or guess at extensions,
// continuations, repeated versions, or an unreadable/unsupported repository format.
function hasSha1IndexLayout(common) {
  const bytes = readGitBytes(path.join(common, 'config'));
  if (!bytes) return false;
  const config = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/[\\\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(config)) return false;
  let section, version;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.replace(/^[ \t]+|[ \t]+$/g, '');
    if (!line || /^[#;]/.test(line)) continue;
    const header = /^\[([a-z][a-z0-9-]*)(?:[ \t]+("[^"\r]*"))?\](?:[ \t]*[#;][^\r]*)?$/i.exec(line);
    if (header) {
      const name = header[1].toLowerCase();
      if (['extensions', 'include', 'includeif'].includes(name)) return false;
      section = header[2] ? '' : name;
      continue;
    }
    const item = /^([a-z][a-z0-9-]*)(?:[ \t]*=[ \t]*("[^"\r]*"|[^"\r#;]*?))?(?:[ \t]*[#;][^\r]*)?$/i.exec(line);
    if (section === undefined || !item) return false;
    if (section === 'core' && item[1].toLowerCase() === 'repositoryformatversion') {
      if (version !== undefined || item[2]?.replace(/[ \t]+$/, '') !== '0') return false;
      version = 0;
    }
  }
  return version === 0;
}

// A common storage directory named .git is not enough to identify its parent as a checkout.
// Look for a tracked regular file whose on-disk identity matches the main Git index's cached
// stat data. Inspect at most eight entries in the bounded SHA-1 v2/v3 index prefix; read no file contents.
function linkedProject(common) {
  if (path.basename(common) !== '.git') return undefined;
  const root = path.dirname(common);
  if (root.split(path.sep).some(part => part.toLowerCase() === '.git')) return undefined;
  try {
    if (physicalDirectory(root) !== root || !fs.lstatSync(common).isDirectory() || !hasSha1IndexLayout(common)) return undefined;
    const index = readGitBytes(path.join(common, 'index'), undefined, true);
    if (!index || index.length < 12 || index.toString('ascii', 0, 4) !== 'DIRC') return undefined;
    const version = index.readUInt32BE(4);
    if (version !== 2 && version !== 3) return undefined;
    const count = Math.min(index.readUInt32BE(8), 8);
    const flagsOffset = 40 + 20; // Stat fields plus the verified SHA-1 object-ID width.
    for (let i = 0, offset = 12; i < count && offset + flagsOffset + 2 < index.length; i += 1) {
      const flags = index.readUInt16BE(offset + flagsOffset);
      const extended = (flags & 0x4000) !== 0;
      if (extended && version === 2) break;
      const nameStart = offset + flagsOffset + (extended ? 4 : 2);
      const end = index.indexOf(0, nameStart);
      if (end < 0 || end - nameStart !== (flags & 0xfff)) break;
      const entry = offset;
      offset += Math.ceil((end + 1 - offset) / 8) * 8;
      if ((flags & 0x3000) || ![0o100644, 0o100755].includes(index.readUInt32BE(entry + 24))) continue;
      const parts = new TextDecoder('utf-8', { fatal: true }).decode(index.subarray(nameStart, end)).split('/');
      if (parts.length > 40 || parts.some(part => !part || ['.', '..', '.git'].includes(part.toLowerCase()) || /[\\\x00-\x1f]/.test(part))) continue;
      const file = path.join(root, ...parts);
      if (physicalDirectory(path.dirname(file)) !== path.dirname(file)) continue;
      let stat;
      try { stat = fs.lstatSync(file, { bigint: true }); } catch { continue; }
      const inode = index.readUInt32BE(entry + 20);
      if (inode && stat.isFile() && stat.nlink === 1n && Number(stat.ino & 0xffffffffn) === inode &&
          Number(stat.dev & 0xffffffffn) === index.readUInt32BE(entry + 16)) return root;
    }
  } catch { /* No bounded, verified witness for the main checkout. */ }
  return undefined;
}

function checkoutAt(dir) {
  for (let depth = 0; dir && depth < 40; depth += 1) {
    const dot = path.join(dir, '.git');
    let stat;
    try { stat = fs.lstatSync(dot); }
    catch (error) { if (error.code !== 'ENOENT') return {}; }
    if (stat) {
      try {
        let gitDir = dot;
        if (stat.isFile()) {
          const pointer = readGitMetadata(dot, stat);
          if (!pointer.startsWith('gitdir: ') || !pointer.slice(8)) return { root: dir };
          gitDir = path.resolve(dir, pointer.slice(8));
          if (!fs.lstatSync(gitDir).isDirectory()) return { root: dir };
        } else if (!stat.isDirectory()) return { root: dir };
        const commonPointer = readGitMetadata(path.join(gitDir, 'commondir'));
        const common = commonPointer === null ? null : path.resolve(gitDir, commonPointer);
        const head = readGitMetadata(path.join(gitDir, 'HEAD')) || '';
        const ref = /^ref:[ \t]*refs\/heads\/(.+)$/.exec(head)?.[1];
        // A missing or unsupported HEAD is not evidence of detachment. Recognize the
        // detached object-ID form without keeping it or reading the object database.
        // A submodule or a checkout with a separate Git dir can have a .git pointer but
        // no commondir. Its metadata path is not another checkout.
        const branch = ref && !/[\x00-\x20\x7f~^:?*\\\[]|\.\.|@\{|\.$/.test(ref) &&
          ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')) ? ref.slice(0, 200) : null;
        const detached = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head);
        if (branch || detached) {
          const project = common === null ? dir : linkedProject(common);
          return { root: dir, ...(project ? { project } : {}), ...(branch ? { branch } : { gitState: 'detached' }) };
        }
        return { root: dir };
      } catch { return { root: dir }; }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return { gitState: 'outside-checkout' };
    dir = parent;
  }
  return {};
}

// Words that look like a ticket key in a branch name and are not one (`release-2026`, `node-22`, `fix-12`).
const NOT_A_TEAM = new Set(['ALPHA', 'BETA', 'BUG', 'BUILD', 'DAY', 'ES', 'FEAT', 'FIX', 'HOTFIX', 'HTTP', 'IPV', 'ISSUE', 'NODE', 'PART', 'PHASE', 'PR', 'PYTHON', 'RC', 'RELEASE', 'ROUND', 'SHA', 'STEP', 'TEST', 'UTF', 'VERSION', 'WEEK']);

// The first ticket-shaped token (`TEAM-123`) in a branch, worktree or tab name. A heuristic: the event records
// which name it came from.
function ticketIn(value) {
  if (typeof value !== 'string') return undefined;
  for (const match of value.matchAll(new RegExp(TICKET.source, 'g'))) {
    const ticket = match[1].toUpperCase();
    if (!NOT_A_TEAM.has(ticket.slice(0, ticket.lastIndexOf('-')))) return ticket;
  }
  return undefined;
}

function personaFile(root, name) {
  if (!root || !PERSONA.test(name || '')) return false;
  return ['.agents/agents', '.claude/agents', 'agents'].some(dir => {
    try { return fs.statSync(path.join(root, dir, `${name}.md`)).isFile(); } catch { return false; }
  });
}

// The Herdr tab label of the pane this process runs in: the one human-visible name an agent has (`<ticket> <work>
// (<persona>)`). Only eligible command-hook adapters use it on starts or prompts. A timeout requests
// termination but does not bound when the synchronous call returns.
function tabLabel(env, run = execFileSync) {
  if (env.HERDR_ENV !== '1' || !PANE.test(env.HERDR_TAB_ID || '')) return undefined;
  try {
    const out = run(env.HERDR_BIN_PATH || 'herdr', ['tab', 'get', env.HERDR_TAB_ID], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
    const label = JSON.parse(out)?.result?.tab?.label;
    return typeof label === 'string' ? label.slice(0, 200) : undefined;
  } catch { return undefined; }
}

// Keep the helper-execution policy aligned with the installer, including generated adapters.
function usesPinnedLauncher(harness, entry) {
  return entry?.format === 'claude-hooks' &&
    (entry.layout === 'installation' || harness === 'codex' || entry.hookSchema === 'codex-0.172.0');
}

function usesProcessSessionCwd(harness, entry) {
  return harness === 'codex' || (entry?.format === 'claude-hooks' && entry.hookSchema === 'codex-0.172.0' && entry.sessionCwd === 'process');
}

// Older Codex records conflated tool cwd and session cwd. They still count as activity but cannot prove location.
function sessionLocation(event, entry = nativeRegistry().harnesses[event.harness]) {
  const fromProcess = usesProcessSessionCwd(event.harness, entry);
  const cwd = fromProcess ? event.sessionCwd : event.cwd;
  if (fromProcess && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) return null;
  return { cwd, root: event.root, physicalCwd: event.physicalCwd };
}

function derive(event, { env = process.env, run, entry = nativeRegistry().harnesses[event.harness] } = {}) {
  const out = {};
  const location = sessionLocation(event, entry);
  const physical = location?.physicalCwd;
  const place = checkoutAt(typeof physical === 'string' && path.isAbsolute(physical) ? physical : physicalDirectory(location?.cwd));
  if (place.root) out.root = place.root;
  if (place.project) out.project = place.project;
  if (place.branch) out.branch = place.branch;
  if (place.gitState === 'detached' || (event.physicalCwd && place.gitState === 'outside-checkout')) out.gitState = place.gitState;
  for (const [key, variable] of [['pane', 'HERDR_PANE_ID'], ['tab', 'HERDR_TAB_ID'], ['workspace', 'HERDR_WORKSPACE_ID']]) {
    if (PANE.test(env[variable] || '')) out[key] = env[variable];
  }
  // Pi runs inline and must not wait for a helper's exit. Pinned adapters likewise cannot
  // authorize an optional executable through cwd, PATH, or a path override.
  const lookupTab = event.harness !== 'pi' && entry?.format !== 'pi-extension' && !usesPinnedLauncher(event.harness, entry);
  const label = lookupTab && ['session.start', 'prompt'].includes(event.event) ? tabLabel(env, run) : undefined;
  const tabTicket = ticketIn(label);
  if (label !== undefined && !tabTicket) out.tabTicketless = true;
  const sources = [['branch', ticketIn(place.branch)], ['worktree', ticketIn(place.root && path.basename(place.root))], ['tab', tabTicket]];
  for (const [source, ticket] of sources) {
    if (ticket) { out.ticket = ticket; out.ticketFrom = source; break; }
  }
  if (out.tab && tabTicket && out.ticketFrom !== 'tab') out.tabTicket = tabTicket;
  const tabPersona = /\(([a-z][a-z0-9-]{0,79})\)\s*$/.exec(label || '')?.[1];
  if (label !== undefined && !tabPersona) out.tabPersonaMissing = true;
  if (personaFile(place.root, event.agentType)) { out.persona = event.agentType; out.personaFrom = 'agent-type'; }
  else if (tabPersona) { out.persona = tabPersona; out.personaFrom = 'tab'; }
  return out;
}

// Exact paths inside the native envelope: neither metadata aliases nor inherited properties establish tool input.
function nativeField(object, key) {
  if (typeof key !== 'string') return undefined;
  for (const part of key.split('.')) {
    if (!object || typeof object !== 'object' || Array.isArray(object) || !Object.hasOwn(object, part)) return undefined;
    object = object[part];
  }
  return object;
}

function shellCommand(payload, shell) {
  if (!Array.isArray(shell?.tools)) return undefined;
  const tool = nativeField(payload, shell.name);
  if (!shell.tools.includes(tool)) return undefined;
  const args = nativeField(payload, shell.input);
  if (tool === 'Monitor' && args && Object.hasOwn(args, 'ws')) return undefined; // WebSocket mode is not shell input.
  return nativeField(args, shell.argument);
}

function allowedToolMetadata(entry, tool) {
  const tools = entry?.toolMetadata?.tools;
  return tools && typeof tool === 'string' && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
}

function nativeCwd(payload, entry) {
  const cwd = nativeField(payload, 'cwd');
  if (typeof cwd === 'string' && path.isAbsolute(cwd)) return cwd;
  if (entry?.format !== 'antigravity-hooks') return undefined;
  const workspaces = nativeField(payload, 'workspacePaths');
  if (Array.isArray(workspaces) && workspaces.length === 1 && Object.hasOwn(workspaces, 0) &&
      typeof workspaces[0] === 'string' && path.isAbsolute(workspaces[0])) return workspaces[0];
  return undefined;
}

function hasToolOutcomeSignal(entry) {
  return ['event', 'isError', 'error-string'].includes(entry?.toolOutcome);
}

// A native payload, in any registered harness's spelling, as one event. Returns null for an event the harness's
// entry does not map, so an unknown event is dropped instead of guessed.
function normalize(harness, payload, entry = nativeRegistry().harnesses[harness]) {
  if (!entry || !payload || typeof payload !== 'object') return null;
  const native = pick(payload, ['hook_event_name', 'hookEventName', 'event']);
  const kind = typeof native === 'string' && Object.hasOwn(entry.events, native) ? entry.events[native] : undefined;
  if (!kind) return null;
  const event = { v: SCHEMA, event: kind, harness };
  const set = (key, value, pattern) => { const clean = text(value, pattern); if (clean) event[key] = clean; };
  set('session', pick(payload, ['session_id', 'sessionId', 'conversationId']), ID);
  set('turn', pick(payload, ['turn_id', 'turnId']), ID);
  set('agentId', pick(payload, ['agent_id', 'agentId']), ID);
  set('agentType', pick(payload, ['agent_type', 'agentType']), NAME);
  set('model', pick(payload, ['model', 'modelName', 'model.id'], value => text(value, MODEL)), MODEL);
  if (kind === 'prompt' && entry.promptSource === 'pi-input') {
    if (PI_INPUT_SOURCES.has(payload.source)) event.source = payload.source;
    const idle = nativeField(payload, 'inputIdle');
    if (typeof idle === 'boolean') event.inputIdle = idle;
  } else set('source', payload.source, NAME);
  if (harness === 'pi' && native === 'agent_settled' && kind === 'run.settled') {
    const aborted = nativeField(payload, 'aborted');
    if (typeof aborted === 'boolean') event.aborted = aborted;
  }
  set('reason', pick(payload, ['reason']), NAME);
  if (kind === 'session.start' && entry.sessionStart) {
    const { field, fresh, reopen } = entry.sessionStart;
    const signal = nativeField(payload, field);
    if (fresh.includes(signal)) event.sessionOrigin = 'fresh';
    else if (reopen.includes(signal)) event.sessionOrigin = 'reopen';
  }
  set('notice', pick(payload, ['notification_type', 'notificationType']), NAME);
  const cwd = nativeCwd(payload, entry);
  if (cwd && cwd.length <= 1024) event.cwd = cwd;
  const prompt = pick(payload, ['prompt', 'text', 'lastUserInput']);
  if (kind === 'prompt' && typeof prompt === 'string') event.promptChars = prompt.length;
  if (kind === 'invoke' && Number.isInteger(payload.invocationNum)) event.invocation = payload.invocationNum;
  if (entry.stopHookContinuations === true && native === 'Stop' && kind === 'turn.end') {
    const active = nativeField(payload, 'stop_hook_active');
    if (typeof active === 'boolean') event.stopHookActive = active;
  }
  if (entry.stopContinuations === true && native === 'Stop' && kind === 'turn.end') {
    const executionNum = nativeField(payload, 'executionNum');
    const continuationActive = nativeField(payload, 'continuationActive');
    const fullyIdle = nativeField(payload, 'fullyIdle');
    if (Number.isSafeInteger(executionNum) && executionNum >= 0) event.executionNum = executionNum;
    if (typeof continuationActive === 'boolean') event.continuationActive = continuationActive;
    if (typeof fullyIdle === 'boolean') event.fullyIdle = fullyIdle;
  }
  if (kind === 'tool' || kind === 'tool.fail' || kind === 'permission') {
    set('tool', pick(payload, ['tool_name', 'toolName', 'toolCall.name']), NAME);
    set('toolId', pick(payload, ['tool_use_id', 'toolCallId', 'toolCall.id']), ID);
    if (kind !== 'permission') {
      const metadata = entry.toolMetadata;
      const fields = allowedToolMetadata(entry, nativeField(payload, metadata?.name));
      if (fields) {
        const args = nativeField(payload, metadata.input);
        for (const key of ['skill', 'subagent']) set(key, nativeField(args, fields[key]), NAME);
      }
      Object.assign(event, classify(shellCommand(payload, entry.shell)));
      event.event = 'tool';
      // Record only the harness-reported status, never result text or a presumed subprocess exit code.
      // Pi's isError is the final agent-visible status, after any tool_result overrides.
      if (entry.toolOutcome === 'event') event.ok = kind !== 'tool.fail';
      if (entry.toolOutcome === 'isError' && typeof payload.isError === 'boolean') event.ok = !payload.isError;
      if (entry.toolOutcome === 'error-string' && kind === 'tool' && Object.hasOwn(payload, 'error') && typeof payload.error === 'string') {
        event.ok = payload.error === '';
      }
    }
  }
  return event;
}

function storeDir(env = process.env) {
  // migration (FAC-102): AGENT_BRAIN_TELEMETRY_DIR was the pre-7.0.0 name, read until a major release after 7.x.
  const override = env.BRAINFAB_TELEMETRY_DIR ?? env.AGENT_BRAIN_TELEMETRY_DIR;
  if (!override) {
    // FAC-102: shared with projects still on an earlier version, so never moved: the new store when it exists, otherwise the pre-7.0.0 one when
    // that exists (migration), otherwise the new one.
    const home = env.HOME || os.homedir();
    const current = path.resolve(home, '.local', 'state', 'brainfab', 'telemetry');
    const legacy = path.resolve(home, '.local', 'state', 'agent-brain', 'telemetry');
    return fs.existsSync(current) || !fs.existsSync(legacy) ? current : legacy;
  }
  if (typeof override !== 'string' || !path.isAbsolute(override)) throw new Error('BRAINFAB_TELEMETRY_DIR must be an absolute path (or unset for the default store)');
  return path.normalize(override);
}

function storeFile(now, env = process.env) {
  return path.join(storeDir(env), `events-${new Date(now).toISOString().slice(0, 10)}.jsonl`);
}

// Darwin ACLs can grant access even with private POSIX mode bits. Use the native filesec APIs via
// the system JXA bridge: unlike parsing `ls -le`, this distinguishes an absent ACL from a failed
// query. Only deny ACEs can be accepted: they grant no rights beyond the POSIX modes we check.
// Never change the ACL. The shard check queries the opened descriptor.
const DARWIN_ACL_CHECK = `
ObjC.import('Foundation');
ObjC.bindFunction('filesec_init', ['void *', []]);
ObjC.bindFunction('filesec_free', ['void', ['void *']]);
ObjC.bindFunction('lstatx_np', ['int', ['char *', 'void *', 'void *']]);
ObjC.bindFunction('fstatx_np', ['int', ['int', 'void *', 'void *']]);
ObjC.bindFunction('filesec_query_property', ['int', ['void *', 'int', 'int *']]);
ObjC.bindFunction('filesec_get_property', ['int', ['void *', 'int', 'int *']]);
const getInteger = $.filesec_get_property;
ObjC.bindFunction('filesec_get_property', ['int', ['void *', 'int', 'void **']]);
const getPointer = $.filesec_get_property;
ObjC.bindFunction('acl_get_entry', ['int', ['void *', 'int', 'void **']]);
ObjC.bindFunction('acl_get_tag_type', ['int', ['void *', 'int *']]);
ObjC.bindFunction('acl_free', ['int', ['void *']]);
ObjC.bindFunction('memcmp', ['int', ['void **', 'void **', 'unsigned long']]);

function denyOnly(sec) {
  const acl = Ref();
  if (getPointer(sec, 5, acl) !== 0 || !acl[0]) return false;
  try {
    const last = Ref(), entry = Ref(), tag = Ref();
    // <sys/acl.h>: ACL_LAST_ENTRY=-2, ACL_FIRST_ENTRY=0, ACL_NEXT_ENTRY=-1,
    // ACL_EXTENDED_DENY=2, ACL_MAX_ENTRIES=128. A failed NEXT is not evidence of the end.
    if ($.acl_get_entry(acl[0], -2, last) !== 0) return false;
    for (let i = 0; i < 128; i++) {
      if ($.acl_get_entry(acl[0], i === 0 ? 0 : -1, entry) !== 0 ||
          $.acl_get_tag_type(entry[0], tag) !== 0 || tag[0] !== 2) return false;
      // Compare the two pointer slots, not the ACE bytes: different entries may have identical contents.
      if ($.memcmp(entry, last, 8) === 0) return true; // Both supported Darwin architectures use 64-bit pointers.
    }
    return false;
  } finally { $.acl_free(acl[0]); }
}

function run(args) {
  const scope = args.shift();
  const uid = Number(args.shift());
  const descriptor = scope === 'descriptor';
  // This scratch buffer is larger than Darwin's 64-bit struct stat. Only filesec is interpreted.
  const buffer = $.NSMutableData.dataWithLength(512);
  const verify = (path, i) => {
    const sec = $.filesec_init();
    if (!sec) return false;
    try {
      const status = descriptor ? $.fstatx_np(3, buffer.mutableBytes, sec) : $.lstatx_np(path, buffer.mutableBytes, sec);
      if (status !== 0) return false;
      const owner = Ref(), mode = Ref(), acl = Ref();
      // <sys/fcntl.h>: FILESEC_OWNER=1, FILESEC_MODE=4, FILESEC_ACL=5. Check POSIX permissions
      // from this same stat, so a path cannot change between a mode check and an ACL check.
      if (getInteger(sec, 1, owner) !== 0 || getInteger(sec, 4, mode) !== 0 ||
          $.filesec_query_property(sec, 5, acl) !== 0 || (acl[0] !== 0 && !denyOnly(sec))) return false;
      // Darwin mode_t is 16 bits on both supported architectures; the bridge supplies room for an int.
      const bits = mode[0] & 0xffff;
      const type = bits & 0o170000;
      const ownedByUser = (owner[0] >>> 0) === uid;
      if (descriptor) return type === 0o100000 && ownedByUser && !(bits & 0o7177);
      if (type !== 0o040000) return false;
      if (scope === 'store' && i === args.length - 1) return ownedByUser && !(bits & 0o7077);
      return (ownedByUser || owner[0] === 0) && (!(bits & 0o022) || (bits & 0o1000) !== 0);
    } finally { $.filesec_free(sec); }
  };
  return (descriptor ? verify() : args.length && args.every(verify)) ? 'verified-private' : 'unverified';
}`;

function verifyDarwinPermissions(scope, uid, paths, fd) {
  if (process.platform !== 'darwin') return true;
  const io = ['pipe', 'pipe', 'pipe'];
  if (scope === 'descriptor') io.push(fd); // Inherit the already-open shard as descriptor 3.
  const result = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-', scope, String(uid), ...paths], {
    input: DARWIN_ACL_CHECK, stdio: io, encoding: 'utf8', env: { LC_ALL: 'C' }, timeout: 1500, maxBuffer: 4096,
  });
  return !result.error && result.status === 0 && !result.stderr && result.stdout === 'verified-private\n';
}

function safeParent(dir, uid, create, verifyACL = true, allowMissing = false) {
  // Resolve system aliases such as macOS /var, then check the canonical chain top-down. Other users must not be
  // able to swap a component before open; a root/user-owned sticky directory (such as /tmp) protects its children.
  let real;
  try { real = fs.realpathSync(dir); } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    if (!create || error.code !== 'ENOENT') throw error;
    real = path.join(safeParent(path.dirname(dir), uid, create).real, path.basename(dir));
    try { fs.mkdirSync(real, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const { root } = path.parse(real);
  let current = root;
  const dirs = [];
  for (const part of ['', ...real.slice(root.length).split('/').filter(Boolean)]) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) && !(stat.mode & 0o1000))) throw new Error('Unsafe telemetry ancestor');
    dirs.push(current);
  }
  if (verifyACL && !verifyDarwinPermissions('ancestors', uid, dirs)) throw new Error('Unverified telemetry ancestor permissions');
  return { real, dirs };
}

const ABSENT_SHARD = Symbol('absent telemetry shard');

function readStatIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function withStoreFile(now, env, write, use) {
  const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY, O_APPEND, O_CREAT } = fs.constants;
  if (!O_NOFOLLOW || !O_NONBLOCK || !process.geteuid) return null;
  const uid = process.geteuid();
  const file = storeFile(now, env);
  const requestedDir = path.dirname(file);
  const parent = safeParent(path.dirname(requestedDir), uid, write, false, !write);
  if (!parent) return ABSENT_SHARD;
  const dir = path.join(parent.real, path.basename(requestedDir));
  const shard = path.join(dir, path.basename(file));
  if (write && !fs.existsSync(dir)) {
    if (!verifyDarwinPermissions('ancestors', uid, parent.dirs)) return null;
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  const ds = write ? fs.lstatSync(dir) : readStatIfPresent(dir);
  if (!ds) return ABSENT_SHARD;
  if (!ds.isDirectory() || ds.uid !== uid || (ds.mode & 0o7077)) return null;
  // Missing shards are normal. Once a shard is observed, even an ENOENT during open
  // is a failed read, not evidence that there was no history for the day.
  if (!write) {
    const observed = readStatIfPresent(shard);
    if (!observed) return ABSENT_SHARD;
    if (!observed.isFile()) return null;
  }
  if (!verifyDarwinPermissions('store', uid, [...parent.dirs, dir])) return null;
  const fd = fs.openSync(shard, O_NOFOLLOW | O_NONBLOCK | (write ? O_WRONLY | O_APPEND | O_CREAT : O_RDONLY), 0o600);
  try {
    if (!verifyDarwinPermissions('descriptor', uid, [], fd)) return null;
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7177)) return null;
    return use(fd, stat);
  } finally { fs.closeSync(fd); }
}

// One append per event. A line is short enough to land whole, so there is no lock, queue or background process.
function append(event, { env = process.env, now = Date.now() } = {}) {
  try {
    const line = `${JSON.stringify({ t: new Date(now).toISOString(), ...event })}\n`;
    const size = Buffer.byteLength(line);
    if (size > MAX_LINE) return false;
    return withStoreFile(now, env, true, fd => fs.writeSync(fd, line) === size) === true;
  } catch { return false; }
}

function readDayStatus(now, env) {
  try {
    const body = withStoreFile(now, env, false, fd => fs.readFileSync(fd, 'utf8'));
    if (body === ABSENT_SHARD) return { status: 'absent' };
    if (typeof body === 'string') return { status: 'read', body };
  } catch { /* Unsafe, changed or otherwise unreadable. */ }
  return { status: 'unreadable' };
}

function readDay(now, env) {
  return readDayStatus(now, env).body ?? null;
}

// Read only from the verified descriptor, up to its observed size. Buffer raw bytes so
// a UTF-8 character split across chunks is decoded once, after a whole line is assembled.
function visitDayLines(now, env, visit) {
  try {
    const result = withStoreFile(now, env, false, (fd, stat) => {
      let remaining = stat.size;
      if (!Number.isSafeInteger(remaining) || remaining < 0) return false;
      const chunk = Buffer.allocUnsafe(16 * 1024);
      const line = Buffer.allocUnsafe(MAX_LINE - 1); // The writer's limit includes the newline.
      let length = 0, oversized = false;
      const emit = () => {
        if (!oversized && length) visit(line.toString('utf8', 0, length));
        length = 0;
        oversized = false;
      };
      while (remaining > 0) {
        const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
        if (count === 0) return false; // An observed shard was truncated during the scan.
        remaining -= count;
        const bytes = chunk.subarray(0, count);
        for (let start = 0; start < count;) {
          const newline = bytes.indexOf(0x0a, start);
          const end = newline < 0 ? count : newline;
          if (!oversized) {
            if (end - start > line.length - length) oversized = true;
            else length += bytes.copy(line, length, start, end);
          }
          if (newline >= 0) emit();
          start = end + 1;
        }
      }
      emit(); // Older valid records without a trailing newline are still readable.
      return true;
    });
    if (result === ABSENT_SHARD) return 'absent';
    if (result === true) return 'read';
  } catch { /* Unsafe, changed or otherwise unreadable; already visited lines remain evidence. */ }
  return 'unreadable';
}

// Minimize metadata before it is persisted or handed off. Never throws into a harness callback.
function prepareRecord(harness, payload, options = {}) {
  try {
    const env = options.env || process.env;
    if (/^(off|0|false)$/i.test(env.BRAINFAB_TELEMETRY ?? env.AGENT_BRAIN_TELEMETRY /* migration (FAC-102) */ ?? '')) return null;
    const entry = options.entry || nativeRegistry().harnesses[harness];
    const event = normalize(harness, payload, entry);
    if (!event) return null;
    // In Codex the hook process runs in the session cwd; stdin cwd may be the tool's execution directory.
    if (usesProcessSessionCwd(harness, entry)) event.sessionCwd = process.cwd();
    const physicalCwd = physicalDirectory(event.sessionCwd || nativeCwd(payload, entry));
    if (physicalCwd) event.physicalCwd = physicalCwd;
    Object.assign(event, derive(event, { ...options, entry }));
    return event;
  } catch { return null; }
}

function record(harness, payload, options = {}) {
  const event = prepareRecord(harness, payload, options);
  return event && append(event, options) ? event : null;
}

module.exports = { SCHEMA, get REGISTRY() { return nativeRegistry(); }, classify, checkout, ticketIn, derive, normalize, storeDir, storeFile, append, readDay, readDayStatus, visitDayLines, prepareRecord, record, sessionLocation, physicalDirectory, hasSessionId, hasToolOutcomeSignal, allowedToolMetadata, usesPinnedLauncher };
