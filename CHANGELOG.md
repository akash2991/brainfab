# Changelog

Every version of the brain a project can install, newest first. The version is `version` in `package.json` and follows semver: major when a project must act, minor when something is added, patch for fixes and rewording. The rules are in the brain repository's `AGENTS.md`, under "Versioning and changelog".

## 3.0.0 - 2026-12-24

### Changed
- FAC-57 — **Upgrade:** move CI and scheduled `agent-brain status --check` invocations pinned to `brain-v2.0.0`, `brain-v2.1.0`, `brain-v2.1.1`, `brain-v2.2.0`, or `brain-v2.3.0` to the same 3.0.0 revision used for `pull`. All five tested readers reject the new managed telemetry paths before comparing versions. To **roll back** instead, revert the standalone upgrade commit containing managed files, install state, and all four native settings, then use the original pre-upgrade CLI pin. If plain `pull --langfuse` refuses a known legacy exporter in your personal Pi profile, remove it deliberately, select a clean profile, or explicitly opt into `--worktree-bootstrap`. If a real POSIX pull refuses a filesystem that cannot preserve executable bits, move the checkout to a filesystem that preserves them before retrying.
- FAC-57 — Set `AGENT_BRAIN_TELEMETRY_DIR` to an absolute path if you override the store. Relative overrides no longer write telemetry and `onboard --check` reports the invalid configuration. The default store is unchanged.

### Added
- FAC-57 — `agent-brain pull` installs factory telemetry for Claude Code, Codex, Antigravity and Pi without replacing project-owned settings. Pull and dry-run skip telemetry registration when the platform lacks safe file-open or ownership checks, leaving the base install available. They reject settings that would exceed the read limit after successive merges, before changing any managed files or settings. Hooks record session activity as metadata in a private local store without keeping prompts, commands or tool output. Failure counts require a reported outcome, and prompt gaps do not imply human input. Codex launchers travel with Git checkouts and verify collector bytes against the pins in the approved command before reading hook input. The session directory is for attribution, not authorization. Pinned launchers omit unverified Herdr label lookups. A POSIX-compatible Codex session shell and native hook trust are required. Antigravity continuations do not count as new turns, prompts, or idle gaps. Set `AGENT_BRAIN_TELEMETRY=off` to disable recording. Pane and timing matches are unconfirmed launch candidates, never proof of parentage.
- FAC-57 — `agent-brain onboard [<harness>]` preflights installed runtime pins, reads the registry and target settings from bounded, verified regular descriptors, and refuses to rewrite ambiguous Codex Windows command overrides. Default probes use a trusted system shell and helpers, the CLI's Node executable, and a minimal environment; unverified probes require `--allow-target-code` for a trusted checkout. For linked-worktree Codex it warns about missing or differing main-checkout declarations without writing there. Pull and onboarding preserve Antigravity's native `enabled: false` setting; onboarding skips its probe and reports no delivery verified. Use `--check` to read historical real-session delivery without executing project code; a match requires attributable session location, even at the Git root. A non-Git match also needs positive checkout and event evidence. Use `--like <harness> --config <path>` in the brain source to define a harness with dedicated settings that future pulls will distribute. Reserved installer paths and managed files cannot be used as harness settings.
- FAC-57 — Pi sends minimized events to an ordered, bounded writer process instead of waiting for ACL subprocesses or optional Herdr label lookup in its input callbacks. Claude telemetry leaves normal permission processing in charge if its `PermissionRequest` hook fails. Claude child activity counts without replacing the owner's checkout or ticket. Claude Stop-hook continuations count once, and compaction counts require `PostCompact` completion evidence. Co-installation preserves existing tracing hook positions and avoids rewriting unchanged settings. Hooks with no supported session-location evidence still record activity without guessing a checkout from the process directory. Telemetry skips unsupported Git metadata and records sparse attribution instead of blocking on special files. An inconclusive `HEAD` read does not replace the last observed same-checkout branch or its ticket. Help and status work without initializing telemetry or reading runtime pins. Observed tab tickets remain available as fallbacks even while Git wins, and tab persona changes cannot erase an observed owner persona.
- FAC-57 — `agent-brain pull` stops on native settings or directory identity drift and rechecks optional tracing consent and project, local, and user settings before registration. Protected tracing validates the same absolute Pi profile it passes to Pi subprocesses, plans managed assets after version checks, and builds its cache from the invoking release. `onboard --like` refuses registry or settings drift before reserving a new name, and custom harnesses cannot use Claude's local settings override. Codex registration rejects decoded unpaired Unicode surrogates. Pi uses final settlement from Pi 1.10.0 for completion and prompt-gap metrics. Antigravity measures gaps only after an explicit idle Stop.
- FAC-57 — Protected worktree tracing rejects overlapping Pi settings roles, including unchanged custom harness files and nested paths that do not yet exist, during planning and verifies the resulting profile before claiming bootstrap success. Restarts discard open prompt and permission gaps; Claude and Codex compaction preserves same-process timing and pane occupancy, including for derived adapters. `onboard --check` uses the installed registry without a collector and requires an identified in-scope session per harness. Linked worktrees keep their observed root without guessing an unverified main checkout from Git storage. POSIX pulls reject unsupported executable-bit semantics before changing managed files.
- FAC-57 — Pi factory telemetry runs its writer only on plain Node.js 22 or newer and skips standalone/Bun hosts. The onboarding probe covers the Node writer, not native Pi delivery. Session summaries and tentative launch matches use the harness and session ID together. Pi preserves validated native ID spelling, so case-distinct IDs stay separate; older folded IDs are read as recorded.
- FAC-57 — Telemetry registration refuses unsupported hook formats or non-object settings merges before writing. Summaries ignore malformed act and target lists without losing the rest of the history. Pi silently skips telemetry when its registry or event mapping is invalid.
- FAC-57 — Plain `pull --langfuse` refuses a known legacy Pi exporter in the selected personal profile instead of claiming an empty project delta disables it. Pull keeps and checks initial native settings snapshots across no-op stages without rewriting unchanged files. Pi manual compaction cancels only the pending idle gap.
- FAC-57 — Pull and `onboard` reject malformed telemetry event maps before writing settings, using the Pi adapter's exact event pairs and required shutdown. `--worktree-bootstrap` reports verified personal registration separately from unverified project selection, which project package settings can override.
- FAC-57 — Telemetry preflight rejects unsupported Codex-schema native events and Antigravity's reserved `enabled` flag as a registry event, without changing unrelated project settings. Tracing setup checks consent and unaffected settings around every Pi package change and stops on drift without restoring stale settings.
- FAC-57 — Codex telemetry validates the registry's `sessionEndTimeout` and the generated native handler before writing. The Pi bootstrap checks the refreshed personal profile before another removal and stops if removals make no progress or reach the attempt limit.
- FAC-57 — Preflight refuses differently cased spellings of a shared settings parent before a partial pull. Onboarding skips adapters without a compatible local probe fixture, leaves delivery unverified, and still fails when a supported probe is broken.
- FAC-57 — Pull refuses a staged telemetry registry or pinned runtime that disagrees with its registration plan. Onboarding probes compatible tool-failure mappings without changing target-code consent or its independent release-pin check.
- FAC-57 — Pi failed or aborted compaction clears the pending idle gap without counting a completion or recording compaction content. Pull and onboarding reject incomplete `sessionStart` contracts. Continuation-based prompt summaries and coverage require a usable native `Stop` for invocation-derived prompts and keep direct input signals.
- FAC-57 — Onboarding probes only known native tool payloads, and `onboard --check` distinguishes absent history from unreadable shards and qualifies partial counts. Continuation summaries discard pending invocation and attempt evidence on an owner restart while preserving uncertainty and measured activity.
- FAC-57 — Telemetry preflight requires the built-in Pi adapter's native settings path and accepts optional registry notes only as an array of strings. Probe validation still rejects retained command text but does not mistake verified checkout path metadata for a leak.
- FAC-57 — `onboard --check` streams bounded lines and aggregates only selected in-scope evidence, even when a day contains unrelated traffic. Shared-session Claude child events still count as activity but cannot change the owner's pane occupancy or tentative launch matches.
- FAC-57 — Shared-session child spawns count as tool activity but do not supply owner launch evidence. Pull and dry-run reject managed files, including install state, that a bound settings path needs as a directory. Tracing also refuses apparently external Pi profiles that alias the target, including profiles with not-yet-created directories. Plain setup and bootstrap require a personal Pi profile separate from project settings roles.
- FAC-57 — `onboard --check` and session summaries require a recognized stored version and event kind. Supported historical kinds still count as delivery without changing what they mean for metrics. Linked worktree attribution reads a v2/v3 index for main-checkout evidence only after verifying an ordinary SHA-1 repository format. Other or unknown formats keep the observed checkout without a main-checkout guess.
- FAC-57 — Pull requires manual reconciliation of retired pinned hook declarations before replacing the registry, without moving project hook approval positions. If the recorded registry is missing or damaged, restore it from the last good install before retrying. Pi summaries omit prompt gaps if input is not mapped; compactions count the canonical completion rather than the native event name.
- FAC-57 — Protected worktree bootstrap binds the selected personal Pi profile's placement, reconciles the legacy exporter and verifies the bootstrap before writing new project tracing registrations or consent.
- FAC-57 — `agent-brain status` and pre-state-write conflicts tell you how to restore a recorded telemetry registry, including after an interrupted upgrade. Child-tagged turn failures no longer change the owner's failure count or prompt gap.

## 2.3.0 - 2026-12-21

### Added
- FAC-76 — Install from the public npm `brainfab` package with `npx brainfab pull`, or run the same CLI after a project-local npm install. The `agent-brain` bin and existing `.agent-brain/` installs keep working.

## 2.2.0 - 2026-12-21

### Added
- FAC-75 — Owner-facing updates lead with outcomes and keep technical evidence on the PR or ticket unless requested or needed to act. Antigravity reads the guidance from the existing project instructions.

## 2.1.1 - 2026-12-21

### Fixed
- FAC-72 — `/orchestrator` labels newly created worker tabs with the confirmed ticket, short assignment, and known role. Later reports update the record for the next creation without relabeling live tabs or changing DS2 native names and child headers.

## 2.1.0 - 2026-12-16

### Added
- FAC-71 — Run scout’s bounded, report-only `brownfield-adoption` health check through an owner-provisioned isolated runner, manually or on an approved schedule.

## 2.0.0 - 2026-12-16

### Added
- FAC-69 — Documentation W12: check a mapped document or rendering against the reader's checkout with `artifact-sync.js context --path`, and schedule the existing background sync after supported local code PR creation rather than waiting for agent finish. Pull installs read-time freshness warnings for Claude `PostToolUse` on `Read` and Pi `tool_result` on `read`. A newer PR handoff can wait in the background for an older sync on its branch, without delaying `gh` or agent-finish hooks.

### Changed
- FAC-69 — W12 now skips mappings it cannot verify. Recursive globs can be blocked by symlinks or submodule contents (a directly mapped gitlink covers only the pointer). Checkout-converted bytes, including CRLF or hydrated LFS files, and mappings over the 128 MiB aggregate byte-check limit can also block updates. Eligible siblings can still publish. **Upgrade:** run `artifact-sync.js due`, narrow or split affected mappings, map real Git paths, and use checkout bytes matching the blobs. A sparse checkout with shared sparse settings can stop the whole run: use a full checkout or worktree-local sparse settings. Until an inspection lands, verify affected behavior in code.

## 1.1.1 - 2026-12-14

### Fixed
- FAC-61 — Updated repository install URLs to `akash2991/brainfab` (including the generated bundle README in `scripts/lib/build-brain.js`).

## 1.1.0 - 2026-12-14

### Added
- FAC-47 — Antigravity (`agy`) branch guard support: `runtime/guard/agy-hook.cjs` is installed under `.agent-brain/guard/` and registered automatically on `agent-brain pull` in `.agents/hooks.json` (`agent-brain-branch-guard` `PreToolUse` on `run_command|manage_task`).
- FAC-49 — Harness-agnostic `git` and `gh` PATH shims (`runtime/guard/exec-guard.cjs` and `.agent-brain/guard/bin/{git,gh}`) enforcing the same branch-guard rules for any agent or shell when prepended to `PATH`, while verified `merge-pr.js`, `agent-env.js`, and `artifact-sync.js` cleanup calls bypass the shim cleanly.
- FAC-39 — Antigravity (`agy`) artifact sync (`documentation` W12) support: `agent-brain pull` registers the `Stop` hook in `.agents/hooks.json` (`agent-brain-artifact-sync`), and `artifact-sync.js` + `validate-models.js` now support running `artifact-sync` on `agy` alongside `claude` and `pi`.

### Fixed
- FAC-47 — `runtime/guard/guard.cjs` now applies one execution-aware allowlist across `-c`, `--config-env`, and `GIT_CONFIG_*` (allowing data-valued keys like `http.extraHeader`, `user.*`, `color.*` and explicitly trusted `credential.helper` forms such as `!gh auth git-credential`, `store`, or `""`, while failing closed on execution-bearing keys, aliases/includes, malformed encodings, splitting/multiword expansions, and short boolean `gh pr merge -d=true` flags).

## 1.0.0 - 2026-11-28

### Added
- FAC-52 — The brain has a version and this changelog. `agent-brain pull` records the version in `.agent-brain/install-state.json`, installs the changelog at `.agent-brain/CHANGELOG.md`, and prints the versions and the changes between them. `agent-brain status` shows the installed version, how far it is behind, and the brain files edited since the install. Everything the brain shipped before this is the 1.0.0 baseline.
