#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { pullInstall, installStatus } = require('./lib/pull-install');
const { RUNTIME_PATH, planLangfuseSettings, preflightLangfuse, installLangfuse } = require('./lib/langfuse');
const { GUARD_PATH, checkGuardSettings, planGuardSettings, installGuard } = require('./lib/guard-install');
const { assertInitialSettings, projectSettingsScope } = require('./lib/native-settings');
const { isWithin } = require('./lib/install-paths');
const { legacyEnvWarnings, legacyTracingRegistered, TRACING_NOTICE, legacyGuardOnPath, guardPathNotice } = require('./lib/legacy-names');

const SOURCE_ROOT = path.resolve(__dirname, '..');
const { planCiSetting } = require('../skills/git-workflow-and-versioning/scripts/ci-mode');

// The GitHub visibility of the target's repository (git-workflow-and-versioning P18), or a throw when gh cannot tell.
function repoVisibility(target) {
  const { execFileSync } = require('child_process');
  const out = execFileSync('gh', ['repo', 'view', '--json', 'visibility', '-q', '.visibility'], {
    cwd: target, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!out) throw new Error('gh reported no visibility');
  return out;
}

// Records the CI setting once, when the project has none; a recorded one is never changed (P18). Runs after the
// install, so a problem here is reported as a line and never undoes or aborts what the pull already did.
function ciSettingReport(target, dryRun) {
  try {
    const plan = planCiSetting(target, () => {
      try { return repoVisibility(target); } catch (err) { throw new Error(String(err.stderr || err.message).trim().split('\n')[0]); }
    });
    if (!plan.write) return plan.message;
    if (dryRun) return `would record: ${plan.message}`;
    fs.mkdirSync(path.dirname(plan.write.file), { recursive: true });
    fs.writeFileSync(plan.write.file, plan.write.content, { flag: 'wx' });
    return plan.message;
  } catch (err) {
    return `CI: not decided: ${err.message}; fix it and pull again (git-workflow-and-versioning P18)`;
  }
}

// FAC-102: the help names the pre-7.0.0 folder a pull moves.
function help() {
  console.log(`Usage: brainfab pull [--target <existing-dir>] [--dry-run] [--langfuse [--capture-mode metadata-only|full-content]] [--worktree-bootstrap]\n       brainfab status [--target <existing-dir>] [--check]\n       brainfab onboard [<harness>] [--target <existing-dir>] [--check | --allow-target-code] [--like <harness> --config <path> [--label <text>]]\n\npull: pull brainfab into a repository; an install made before 7.0.0 moves from .agent-brain/ to .brainfab/.\nReplaces brainfab-owned files; preserves only AGENTS.md's "## This project" section.\nAlways registers the branch guard in .claude/settings.json, .pi/settings.json, and .agents/hooks.json (FAC-47),
and installs harness-agnostic git/gh PATH shims under .brainfab/guard/bin/ (FAC-49).\nOn supported platforms, installs and registers local factory telemetry for Claude Code, Codex, Antigravity, and Pi.\nWithout safe open flags or POSIX ownership checks, pull skips telemetry registration.\nPi factory telemetry needs plain Node.js 22+; standalone/Bun Pi skips recording.\nSet BRAINFAB_TELEMETRY=off to disable recording.\nNo backups are created. Use Git to review or revert changes.\n\nstatus: show the installed brainfab version, the version this command would install,\nthe changelog between them, and brainfab files changed since the install. Changes nothing.\n\nOptions:\n  --target <existing-dir>  Install into this existing directory (default: current directory)\n  --dry-run                Show the planned changes without writing files\n  --langfuse               Register first-party Pi + Claude tracing (new opt-ins: metadata-only)\n  --capture-mode <mode>    With --langfuse: metadata-only or explicit full-content consent\n                           Full-content retains PII with best-effort credential redaction,\n                           private durable retries and bounded available native content.\n                           Omission preserves the existing policy, including disabled.\n  --worktree-bootstrap     With --langfuse, explicitly register the project-gated Pi user\n                           bootstrap for old worktree bases; remove known legacy user exporter\n  --check                  With status: exit 1 when brainfab is not installed, is behind,\n                           or has files missing or edits a pull would overwrite. With onboard:\n                           read historical events without changing files or executing target code.\n  --allow-target-code      With onboard: only for a trusted target. Run unverified target\n                           collectors or load the target Pi extension in a probe process.\n                           The test store is not a code sandbox. Applies to all selected hooks.\n  --help, -h               Show help\n\n\nonboard: register factory telemetry hooks for one agent harness (all known ones when none is named), and list what\neach can report. Default probes use release-verified launchers, trusted system tools and the CLI's Node executable,\nwithout inheriting the caller's startup environment. Other probes are skipped without explicit consent.\n--like is for the brainfab source checkout only: it adds a harness to runtime/telemetry/harnesses.json for distribution by pull.`);
}

function parse(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const [cmd, ...rest] = argv;
  if (cmd === 'status') {
    const opts = { command: cmd, target: process.cwd(), check: false };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--target') {
        if (!rest[i + 1] || rest[i + 1].startsWith('-')) return { error: 'missing value for --target' };
        opts.target = path.resolve(rest[++i]);
      } else if (rest[i] === '--check') opts.check = true;
      else if (rest[i] === '--help' || rest[i] === '-h') return { help: true };
      else return { error: `unknown argument: ${rest[i]}` };
    }
    return opts;
  }
  if (cmd === 'onboard') {
    const opts = { command: cmd, target: process.cwd(), check: false };
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (['--target', '--like', '--config', '--label'].includes(arg)) {
        if (!rest[i + 1] || rest[i + 1].startsWith('-')) return { error: `missing value for ${arg}` };
        const value = rest[++i];
        opts[arg.slice(2)] = arg === '--target' ? path.resolve(value) : value;
      } else if (arg === '--check') opts.check = true;
      else if (arg === '--allow-target-code') opts.allowTargetCode = true;
      else if (arg === '--help' || arg === '-h') return { help: true };
      else if (arg.startsWith('-')) return { error: `unknown argument: ${arg}` };
      else if (opts.harness) return { error: 'name one harness' };
      else opts.harness = arg;
    }
    if ((opts.like === undefined) !== (opts.config === undefined)) return { error: '--like and --config go together' };
    if (opts.like && !opts.harness) return { error: '--like needs the new harness name' };
    if (opts.like && opts.check) return { error: '--like cannot be combined with --check' };
    if (opts.allowTargetCode && opts.check) return { error: '--allow-target-code cannot be combined with --check' };
    if (opts.label && !opts.like) return { error: '--label requires --like' };
    return opts;
  }
  if (cmd !== 'pull') return { error: `unknown command: ${cmd}` };
  const opts = { command: cmd, target: process.cwd(), dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--target') {
      if (!rest[i + 1] || rest[i + 1].startsWith('-')) return { error: 'missing value for --target' };
      opts.target = path.resolve(rest[++i]);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--langfuse') {
      opts.langfuse = true;
    } else if (arg === '--capture-mode') {
      if (opts.captureMode !== undefined) return { error: 'duplicate --capture-mode' };
      const mode = rest[++i];
      if (!['metadata-only', 'full-content'].includes(mode)) return { error: 'invalid --capture-mode: expected metadata-only or full-content' };
      opts.captureMode = mode;
    } else if (arg === '--worktree-bootstrap') {
      opts.worktreeBootstrap = true;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  if (opts.captureMode !== undefined && !opts.langfuse) return { error: '--capture-mode requires --langfuse' };
  if (opts.worktreeBootstrap && !opts.langfuse) return { error: '--worktree-bootstrap requires --langfuse' };
  return opts;
}

// Registers telemetry hooks and probes only verified launchers or explicitly trusted targets.
function onboard(opts) {
  const telemetry = require('./lib/telemetry-install');
  const unsupported = telemetry.unsupportedReason();
  if (unsupported) throw new Error(`Factory telemetry unavailable: ${unsupported}`);
  const target = telemetry.resolveTargetDirectory(opts.target);
  const sourceRoot = telemetry.resolveTargetDirectory(SOURCE_ROOT);
  const source = target === sourceRoot;
  if (opts.like && !source) throw new Error('--like is only supported in the brainfab source checkout; define the harness there, commit the registry, and distribute it with brainfab pull');
  const dir = opts.check ? null : telemetry.telemetryDir(target, { source });
  if (!dir && !opts.check) throw new Error(`No telemetry runtime in ${target}: run \`brainfab pull --target ${target}\` first`);
  const scope = opts.check ? null : projectSettingsScope(target);
  const definition = opts.like ? telemetry.planHarnessDefinition(sourceRoot, opts.harness, opts, scope) : null;
  // History can outlive the collector. Only an absent registry falls back to the CLI's release.
  const installed = opts.check && !source ? telemetry.readRegistry(target, telemetry.TELEMETRY_PATH, { allowMissing: true }) : null;
  const { registry } = definition || installed || (dir ? telemetry.readRegistry(target, dir) : telemetry.readRegistry(sourceRoot));
  const names = opts.harness ? [opts.harness] : Object.keys(registry.harnesses);
  if (opts.check) {
    const { scanHistory } = require(path.join(sourceRoot, telemetry.SOURCE_PATH, 'read.cjs'));
    const { storeDir, checkout, sessionLocation, physicalDirectory, hasSessionId } = require(path.join(sourceRoot, telemetry.SOURCE_PATH, 'core.cjs'));
    storeDir(); // Give a configuration error instead of interpreting a relative path as silence.
    const selected = new Map();
    for (const name of names) {
      if (!Object.hasOwn(registry.harnesses, name)) throw new Error(`Unknown harness: ${name}. Known: ${Object.keys(registry.harnesses).join(', ')}`);
      selected.set(name, { identified: 0, unassigned: 0, sessions: new Set(), kinds: new Map(), latestAt: -Infinity, latest: undefined });
    }
    const { root, gitState } = checkout(target);
    const outsideCheckout = gitState === 'outside-checkout';
    if (!root && !outsideCheckout) console.warn('Checkout inspection was inconclusive; delivery cannot be verified for this target.');
    const inScope = cwd => typeof cwd === 'string' && path.isAbsolute(cwd) && isWithin(target, cwd);
    const belongsHere = event => {
      const location = sessionLocation(event, registry.harnesses[event.harness]);
      if (!location) return false;
      if (!root) {
        // Rootless records without an affirmative non-Git scan are ambiguous, even if their cwd fits.
        return !location.root && event.gitState === 'outside-checkout' && inScope(location.physicalCwd);
      }
      if (location.root !== root) return false;
      if (location.physicalCwd !== undefined) return inScope(location.physicalCwd);
      // Matching roots alone were possible through an old hook-process fallback. Legacy cwd is
      // admissible only if it is the adapter's session cwd, already physical, and in the same checkout.
      // Old normalized paths at the 1024-character limit may be truncated, not exact identities.
      const { cwd } = location;
      return inScope(cwd) && cwd.length < 1024 && physicalDirectory(cwd) === cwd && checkout(cwd).root === root;
    };
    const unreadableShards = root || outsideCheckout ? scanHistory((event, at) => {
      const stats = selected.get(event.harness);
      if (!stats || !belongsHere(event)) return;
      if (!hasSessionId(event.session)) { stats.unassigned++; return; }
      stats.identified++;
      stats.sessions.add(event.session);
      stats.kinds.set(event.event, (stats.kinds.get(event.event) ?? 0) + 1);
      if (at >= stats.latestAt) { stats.latestAt = at; stats.latest = event.t; }
    }, { days: 7 }) : 0;
    const incomplete = unreadableShards > 0;
    if (incomplete) console.warn(`Incomplete telemetry history: ${unreadableShards} day shard(s) could not be safely read. Counts cover readable history only.`);
    let silent = 0;
    for (const [name, { identified, unassigned, sessions, kinds, latest }] of selected) {
      if (!identified) silent += 1;
      const period = incomplete ? 'in readable history from the last 7 days' : 'in the last 7 days';
      const summary = identified
        ? `${name}: ${identified} events from ${sessions.size} sessions ${period} (${[...kinds].map(([kind, count]) => `${kind} ${count}`).join(', ')}); last at ${latest}`
        : incomplete ? `${name}: delivery unverified; no identified event in readable history`
        : `${name}: no event from a real session in the last 7 days`;
      console.log(summary + (unassigned ? `; ${unassigned} unattributed events without a valid session ID` : ''));
    }
    return silent ? 1 : 0;
  }
  // Preflight every selected settings file and pinned runtime before writing any settings or the registry.
  const plan = telemetry.planTelemetry(target, { dir, only: opts.harness, registry, scope });
  telemetry.preflightOnboardRuntime(target, dir, plan, registry);
  if (definition) {
    telemetry.applyHarnessDefinition(definition, plan);
    console.log(`defined ${opts.harness} from ${opts.like}'s hook format in ${path.join(telemetry.SOURCE_PATH, 'harnesses.json')}; commit that file in brainfab`);
  }
  telemetry.applyTelemetry(plan);
  let failed = 0;
  let probed = false;
  for (const item of plan) {
    const name = item.harness;
    const entry = registry.harnesses[name];
    const result = telemetry.probe(target, name, { dir, allowTargetCode: opts.allowTargetCode });
    const { reports, missing } = telemetry.coverage(entry);
    if (!result.disabled && !result.consentRequired && !result.noCompatibleFixture) {
      probed = true;
      if (!result.ok) failed += 1;
    }
    console.log(`${name} (${entry.label})`);
    console.log(`  hooks: ${entry.config} ${item.changed ? 'updated' : 'already registered'}`);
    const probeLabel = entry.format === 'pi-extension' ? 'probe (Node writer only)' : 'probe (sh-only)';
    const outcome = result.disabled ? `skipped (disabled: ${result.reason}); no delivery verified`
      : result.consentRequired ? `skipped (${result.reason}); no delivery verified`
      : result.noCompatibleFixture ? `skipped (${result.reason}); delivery unverified`
      : result.ok ? 'one normalized event recorded, no command text kept, nothing sent to the agent' : `FAILED: ${result.reason}`;
    console.log(`  ${probeLabel}: ${outcome}`);
    if (name === 'codex') {
      const notice = telemetry.codexDeclarationNotice(target, dir, entry);
      if (notice?.warning) console.warn(`  warning: ${notice.message}`);
      else if (notice) console.log(`  note: ${notice.message}`);
    }
    console.log(`  ${result.disabled ? 'when enabled, reports' : 'reports'}: ${reports.join('; ')}`);
    if (missing.length) console.log(`  not recorded by this adapter: ${missing.join('; ')}`);
    for (const note of entry.notes || []) console.log(`  note: ${note}`);
  }
  console.log(`target: ${target}`);
  if (probed) console.log(`Command hook probes use sh, not the harness's native session shell. For enabled hooks, start a session in the target and check real delivery: brainfab onboard${opts.harness ? ` ${opts.harness}` : ''} --check --target ${target}`);
  return failed ? 1 : 0;
}

const parsed = parse(process.argv.slice(2));
for (const warning of legacyEnvWarnings()) console.error(warning);
if (parsed.help) {
  help();
  process.exit(0);
}
if (parsed.error) {
  console.error(parsed.error);
  help();
  process.exit(2);
}

if (parsed.command === 'status') {
  try {
    const status = installStatus({ target: parsed.target });
    console.log(status.message);
    console.log(`target: ${status.targetRoot}`);
    process.exit(parsed.check && (!status.installed || status.behind || status.registryRecovery || status.tracingPending || status.guardPathPending || status.modified.length || status.missing.length) ? 1 : 0);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
}

if (parsed.command === 'onboard') {
  try {
    process.exit(onboard(parsed));
  } catch (err) {
    console.error(err.message);
    process.exit(err.code === 'NATIVE_SETTINGS_CONFLICT' ? 1 : 2);
  }
}

try {
  const telemetry = require('./lib/telemetry-install');
  const tracingOptions = { worktreeBootstrap: parsed.worktreeBootstrap, captureMode: parsed.captureMode };
  const telemetryUnsupported = telemetry.unsupportedReason();
  const registryRead = telemetryUnsupported ? null : telemetry.readRegistry(SOURCE_ROOT);
  const result = pullInstall({
    target: parsed.target, dryRun: parsed.dryRun,
    checkSettings: (target, scope) => checkGuardSettings(target, null, scope),
    planAdditionalSettings(target, artifacts, scope) {
      const projected = new Map(artifacts.map(write => [write.file, write]));
      const guard = planGuardSettings(target, projected, scope);
      for (const write of guard) projected.set(write.file, write);
      const telemetryPlan = registryRead ? telemetry.planTelemetry(target, { registry: registryRead.registry, projected, scope }) : [];
      const telemetryWrites = telemetryPlan.flatMap(({ write }) => write ? [write] : []);
      for (const write of telemetryWrites) projected.set(write.file, write);
      // A settings role can constrain the Pi profile even when its file needs no write.
      const tracing = parsed.langfuse ? planLangfuseSettings(target, {
        ...tracingOptions, settingsRolePaths: telemetryPlan.map(({ file }) => file),
      }, projected, scope) : null;
      if (tracing && !parsed.dryRun) preflightLangfuse(target, undefined, tracingOptions, tracing, scope.settingsInputs());
      return { guard, telemetryPlan, tracing, projected };
    },
    checkPriorInstall(target, state, scope, { stateDir } = {}) {
      if (registryRead) telemetry.assertNoRetiredPinnedHooks(target, registryRead.registry, scope, state.files, stateDir);
    },
    checkStagedAssets(desired, { telemetryPlan }) {
      if (registryRead) telemetry.assertStagedRuntime(desired, registryRead, telemetryPlan);
    },
  });
  const { guard, telemetryPlan, tracing, projected } = result.additionalSettings;
  const guardReport = parsed.dryRun
    ? `would register the branch guard from ${GUARD_PATH} in .claude/settings.json, .pi/settings.json, and .agents/hooks.json`
    : installGuard(result.targetRoot, guard);
  const telemetryReport = telemetryUnsupported
    ? `Factory telemetry: ${parsed.dryRun ? 'would skip' : 'skipped'} registration (${telemetryUnsupported}).`
    : parsed.dryRun
      ? `would register factory telemetry from ${telemetry.TELEMETRY_PATH} for ${telemetryPlan.map(item => item.harness).join(', ')}`
      : telemetry.applyTelemetry(telemetryPlan);
  if (!parsed.dryRun) assertInitialSettings(result.settingsScope.settingsInputs(projected));
  console.log(result.message);
  console.log(`target: ${result.targetRoot}`);
  console.log(guardReport);
  console.log(telemetryReport);
  console.log(ciSettingReport(result.targetRoot, parsed.dryRun));
  // FAC-102: a plain pull does not rewrite tracing registered before the rename; say so where it is read.
  if (!tracing && legacyTracingRegistered(result.targetRoot)) console.log(TRACING_NOTICE);
  const staleGuardPath = legacyGuardOnPath();
  if (staleGuardPath.length) console.log(guardPathNotice(staleGuardPath));
  if (tracing) {
    const policy = tracing.markerPolicy;
    console.log(parsed.dryRun
      ? `would register Pi/Claude adapters from ${RUNTIME_PATH}; ${policy.enabled ? policy.captureMode : `disabled (configured ${policy.captureMode}; refusal preserved)`}; reconcile known legacy project exporter declarations; no credentials copied${policy.captureMode === 'full-content' ? '\nfull-content consent retains PII; best-effort credential redaction, private durable retries and bounded available native content' : ''}${parsed.worktreeBootstrap ? '\nwould explicitly register a project-gated Pi user bootstrap for old worktrees and remove known legacy user package; project selection is not verified' : ''}`
      : installLangfuse(result.targetRoot, undefined, tracingOptions, tracing));
  }
} catch (err) {
  console.error(err.message);
  process.exit(['PULL_CONFLICT', 'NATIVE_SETTINGS_CONFLICT'].includes(err.code) ? 1 : 2);
}
