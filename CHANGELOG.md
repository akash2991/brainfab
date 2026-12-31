# Changelog

Every version of brainfab a project can install, newest first. The version is `version` in `package.json` and follows semver: major when a project must act, minor when something is added, patch for fixes and rewording. The rules are in the brainfab repository's `AGENTS.md`, under "Versioning and changelog".

## 10.0.0 - 2026-12-31

### Removed
- FAC-145 — **The retired Langfuse tracing runtime is deleted.** Brainfab no longer ships `.brainfab/observability/` (the tracing hooks, the `brainfab-trace.cjs` helper and the Pi tracing extension). **Upgrade:** run `npx brainfab pull` once and commit the result. It removes `.brainfab/observability/`, edited copies included, and, from a release before 9.0.0, the tracing hooks an earlier `pull --langfuse` registered too. Nothing in a project should call `.brainfab/observability/` or `brainfab-trace.cjs` after that; a script of your own that does must drop it.
- FAC-145 — Installed Pi personas no longer list the `brainfab_context` tool, which only the tracing extension provided. Nothing replaces it: factory telemetry derives persona and ticket from hooks, and agents record nothing.
- FAC-145 — Factory telemetry no longer counts `brainfab-trace.cjs launch` as a spawn; `herdr agent start` is the one launch it recognises.

## 9.0.0 - 2026-12-31

### Removed
- FAC-143 — **Langfuse tracing of agent sessions is retired.** `brainfab pull` no longer accepts `--langfuse`, `--capture-mode` or `--worktree-bootstrap`; it refuses them and says so. Factory telemetry stays the record of what a session did. Langfuse used by a project's own application is unaffected, and so is data already in Langfuse.
- FAC-143 — **Upgrade:** run `npx brainfab pull` once. It removes what an earlier `pull --langfuse` registered in the project, current and pre-7.0.0 spellings alike: the exact Claude hook commands in `.claude/settings.json`, the Pi extension or package entry in `.pi/settings.json`, any hook event only they filled, and `.brainfab/tracing.json`. Every other hook stays, and so does a `langfuse-observability` plugin entry set to `false`. Commit the result; a branch or worktree cut before that commit keeps its old hooks and marker, and keeps tracing, until it merges or rebases onto it. Sessions started before the pull keep their old hooks until restarted; those hooks find no marker and do nothing. `brainfab status --check` fails while the registration remains. If you ran `--worktree-bootstrap`, its user-level Pi package does nothing without the marker; remove it with `pi remove <its path>` (under `~/.cache/brainfab/bootstrap/`, or `~/.cache/agent-brain/bootstrap/` before 7.0.0). The tracing runtime under `.brainfab/observability/` is still installed and is removed in a later release. From this release, agent-session token use and cost are recorded nowhere by brainfab; what Langfuse already holds stays there. A Pi worktree with no marker of its own that traced through the user-level bootstrap `--worktree-bootstrap` installed follows its main checkout's marker, so it keeps tracing until the main checkout pulls too.
- FAC-143 — `/brainfab`, `/brainfab-status`, `AGENTS.md` and the `herdr-fanout` skill no longer ask an agent to record tracing context or launch children through the tracing helper.
## 8.3.0 - 2026-12-31

### Added
- FAC-142 — **The feature index**: the Features table of `docs/ARCHITECTURE.md` (`templates/ARCHITECTURE.md`) now has For whom, State, and Design columns and is the product manager's map of every feature. The PM reads it first and opens one feature's PRD, flows, and mockups only when the work touches it (`references/context-scope.md`); `prd-writing` step 9 adds or updates the row when a feature ships, changes, or is dropped, and builds the index the first time a project has none.
- FAC-142 — **Metrics on the ticket**: the `linear` issue template has a Metrics field. The PM hands the engineer the feature and its product and business metrics (what is measured, the question it answers, the target, the breakdown) on one ticket by default, a separate linked metrics issue only when they are work of their own, and one line saying none when none make sense; nothing blocks a ticket without metrics.

### Changed
- FAC-142 — `observability-and-instrumentation` O4 and O5: the product and business metrics an engineer records are the ones the ticket names (or the PRD section it links), shown recorded before Done; the step-4 check, the red flag, and the checklist read the ticket, since engineers do not read the PRD in full; `references/metrics-and-logging.md` requires technical metrics always and product and business ones only where the ticket names them. A PRD names metrics only where they measure the success target (`prd-writing`), and `planning-and-task-breakdown` carries a story's metrics onto the focused issue that ships them. The engineer personas' instrumenting row and `product-triage` step 2 follow.

## 8.2.0 - 2026-12-31

### Added
- FAC-139 — Skill `user-flows`: one flow per user goal (entry points, decisions, failure paths, exits) as Mermaid, the screen inventory with every state per screen, and content ranges, in the PRD's Product flows section. Adapted from pbakaus/impeccable (Apache-2.0) and phuryn/pm-skills (MIT); attribution in its `notice.md`.
- FAC-139 — Skill `ui-mockups`: a brief, references opened and measured, a visual direction reviewed against generic defaults, two or three divergent self-contained HTML mockups per key screen with every state, a critique, and one chosen mockup in `docs/design/<feature>/` linked from the PRD and the stories. Adapted from emilkowalski/skills (MIT), anthropics/skills and pbakaus/impeccable (Apache-2.0); attribution and licence texts in its `notice.md`.
- FAC-139 — Skill `product-triage`: after launch, the product manager reproduces a customer issue or complaint from the user's side, classifies it (defect, experience problem, request, how-to), sets the priority, and routes it: a defect becomes a bug for the engineer with no redesign; an experience problem goes back through the flows and mockups first; a batch of feedback becomes ranked themes traced to issues. Adapted from anthropics/knowledge-work-plugins (Apache-2.0), attribution in its `notice.md`.
- FAC-139 — `design` in `models.json`: the harness, model, and effort that flows, UI/UX, and mockups run on. An agent on another model hands design to a `product-manager` subagent or session on that entry; when it is unavailable, the agent stops and asks instead of designing on a smaller model (`AGENTS.md`, design work).

### Changed
- FAC-139 — Customer issues, flow and UX problems, UI/UX iteration on shipped features, and product feedback go to `product-manager` first, not to `web-engineer` or `mobile-engineer` (the persona table and the persona descriptions say so).
- FAC-139 — `product-manager` now creates the product's user flows, UI/UX, and mockups, with the `user-flows`, `ui-mockups`, `product-triage`, `git-workflow-and-versioning`, `github`, and `development-setup` skills and the `github`, `shell`, `browser`, and `emulator` tools, and commits its PRD, flows, and mockups through its own PR; it still writes no production code or technical design. `web-engineer` and `mobile-engineer` build new or changed screens to the chosen mockup and send a missing or contradictory one back to the product manager; `frontend-ui-engineering`, `prd-writing`, `planning-and-task-breakdown` (a new screen's implementation issue waits for its mockup), and the Product flows section of `templates/PRD.md` point to the new skills.

## 8.1.2 - 2026-12-31

### Fixed
- FAC-27 — **`git-workflow-and-versioning` `merge-pr.js` deletes only a `<ticket>-<slug>` head after the merge (P5, P7).** Any other head (`develop`, `staging`, a default branch not named `main`) is kept on the remote and locally and reported; before, only `main` and `release/*` were kept, so merging a promotion PR deleted its long-lived branch.

## 8.1.1 - 2026-12-31

### Fixed
- FAC-153 — **`linear`'s description names its rule that a ticket exists before any work starts and carries every user prompt verbatim (M1, M2)**, so a request like "make a ticket with my prompt verbatim before starting" routes to `linear`.

## 8.1.0 - 2026-12-31

### Added
- FAC-140 — **`git-workflow-and-versioning` P18: GitHub CI on or off is a recorded setting**, `.brainfab/ci.json` (`"ci": "on"` or `"off"`, a `reason`, and optional local `checks`), committed and read from the PR's base branch. With CI off, `scripts/local-checks.js <pr>` runs the pr-rules checks (checker from the base branch) and the setting's `checks` on the PR head and posts the result on the PR; `merge-pr.js` then needs a passing record for that head. A check job GitHub never started because Actions billing failed is bypassed the same way, in either mode. A check that ran and failed still blocks. No file means on, as before.
- FAC-140 — **`brainfab pull` records `"ci": "off"` once for a private GitHub repository** that has no `.brainfab/ci.json`, and leaves a public one on. It never changes a recorded setting. Nothing changes for a project until the file is on its base branch, so this is a minor step. **A private project that wants CI off:** merge the pull PR that brings 8.1.0 first (it may carry the file itself; if the workflows are already disabled, re-enable them before opening that PR (or, if it is open, then edit its body or close and reopen it) so GitHub requests and refuses the jobs for billing, run `local-checks.js <pr>`, merge, and disable them again). Then add the commands your own workflows run to the file's `checks`, commit it in a PR that changes only that file and `docs/CHANGELOG.md`, and run `local-checks.js <pr>` on it (such a PR is judged by the file it adds), merge it, then disable the workflows on GitHub (`gh workflow disable <name>`; keep the files). To switch CI back on, set `"ci": "on"` and `gh workflow enable` them.

## 8.0.0 - 2026-12-25

### Changed
- FAC-87 — **Upgrade (`/orchestrator` record v7 → v8):** the record migrates on its first open and gives every existing session a worker: a line of `--from` successors shares its first session's worker, named `Worker <id>`. Its current panes start the placement history. A process still running an older copy refuses the newer record and fails closed. After pulling, finish or pause workers, then restart or resume them, and restart the watcher (in Claude Code stop the background `orch watch --once` task and start it again; in Pi call `orchestrator_watch` again).

### Added
- FAC-87 — `orch handoff new|resume|relaunch|send|deliver|status --ask …` takes the same options as the route, checks its options, records it, answers at once with a receipt (`H<id>`, `queued`), and runs it in a detached runner under the owner claim it was queued with, so the orchestrator stays available. The watcher reports how each handoff ends: `delivered`, `waiting`, `failed` (no worker started, nothing delivered) or `uncertain` (a worker or delivery may exist), with the session, tab or reason (in full in `orch history`), and a runner that died. Read `status S<id>` before routing a handoff that did not end `delivered` again. `orch recover-handoff H<id> --reason … [--force]` then marks a dead runner's handoff interrupted; nothing is retried. One unfinished handoff per session; the request text is dropped once the runner takes it.
- FAC-87 — Workers and assignments: `new --worker-name NAME` gives a new worker a unique fixed name (`Worker <id>` by default). A `new --from` successor keeps the worker and its name, and its context now gives the earlier assignment's status and final PR. The brief tells each worker its name.
- FAC-87 — A worker can delegate a child assignment with `handoff new …` from its own current launch, in its recorded pane with its conversation verified live there, while the orchestrator runs. The child is a worker of its own (`delegated_by`), not a successor; a worker cannot route anything else. Delegation is bounded: Claude or Pi children, one level, at most three open or queued per worker. The watcher reports each delegated child.
- FAC-87 — `orch history [--json]` lists workers and their assignments (successors and delegated children), every placement (kept after the tab is gone), and the handoffs. The console shows the same lineage and handoffs (the record's `worker_history` and `handoff_history` views).

## 7.0.0 - 2026-12-25

### Changed
- FAC-102 — **The product is brainfab everywhere.** The `agent-brain` command, the `.agent-brain/` folder, the `/brain` and `/brain-status` commands, the `BRAIN_*` and `AGENT_BRAIN_*` variables, the `agent-skills` plugin and marketplace names, and the `using-agent-skills` skill are now `brainfab`, `.brainfab/`, `/brainfab`, `/brainfab-status`, `BRAINFAB_*`, `brainfab` and `using-brainfab`. New release tags are `brainfab-vX.Y.Z`; past `brain-v*` tags stay.
- FAC-102 — **Upgrade:** run `npx brainfab pull` once. It moves `.agent-brain/` to `.brainfab/`. It rewrites in place the hooks, Pi extensions and Antigravity keys it registered in `.claude/settings.json`, `.codex/hooks.json`, `.agents/hooks.json` and `.pi/settings.json`, and a project's own hooks keep their places. It removes the old `/brain` command files and updates the template's line naming them in `## This project`. `--dry-run` shows the move without making it, and a pull that refuses puts the folder back. Then:
  - restart agent sessions in the project, which hold the old hook paths;
  - where you put `.agent-brain/guard/bin` on `PATH` for a harness without native hooks (Codex, Gemini CLI, Hermes, OpenCode, Cursor), change it to `.brainfab/guard/bin`; until then git and gh run unguarded there, and `pull` and `status` warn;
  - approve the rewritten telemetry hooks when Codex asks;
  - if Langfuse tracing is on, run `npx brainfab pull --langfuse` once on each machine that works on the project (it installs the tracing bootstrap under your home folder);
  - pin CI's `status --check` to this release, since an older CLI reports the moved install as missing.
  
  Commit the move on its own: `git revert` of that commit restores `.agent-brain/`.
- FAC-102 — `brain-git-check.js` is now `brainfab-git-check.js`. Git hooks and copies of `templates/pr-rules.yml` made earlier still run the old name, which forwards to the new one with a warning until a major release after 7.x. Rerun `install-hooks.js` (it replaces its old hooks; the new hooks also find the old checker in a worktree that has not merged the pull). Recopy the workflow in the upgrade PR or later: the new copy also runs the old checker while the base branch has only that.
- FAC-102 — **Orchestrator record:** a pull leaves `.agent-brain/orchestrator.db` (and its companions) where it is, because running sessions hold it open; the orchestrator keeps reading it there. When no orchestrator, worker tab or status probe is live, `orch migrate-db` moves it to `.brainfab/`. A worker started with `orch new --worktree` in a worktree from before the pull opens with `/brainfab`, which that worktree lacks: merge the pull into it first.

### Deprecated
- FAC-102 — The `agent-brain` command, the `BRAIN_*` and `AGENT_BRAIN_*` variables, and the console's `--brain` flag still work, each with a warning, and are removed in a major release after 7.x (FAC-128). Files outside the project (`~/.cache/agent-brain`, `~/.local/state/agent-brain`, `~/.config/agent-brain`) are not moved, because projects on earlier versions share them; brainfab keeps using them where they exist.

### Added
- FAC-102 — `node scripts/validate-names.js` fails a change that uses another name for brainfab outside its listed exceptions (the upstream credit, released changelog sections, the Langfuse tracer names and launch ids kept on the owner's hold, `infra/` until FAC-127, and migration code citing FAC-102).

## 6.0.0 - 2026-12-24

### Changed
- FAC-86 — **Upgrade (`/orchestrator` record v6 → v7):** the record migrates on its first open. A process still running an older copy refuses the newer record and fails closed: an old CLI, a worker's Pi recorder, a running `orch watch`, or a Pi orchestrator that loaded `pi-watch.ts`. After pulling, finish or pause the workers, then restart or resume them so they load the new scripts; summaries and held work are kept. Restart the watcher too: in Claude Code, stop the background `orch watch --once` task and start it again; in Pi, call `orchestrator_watch` again. An old watcher cannot read the v7 record: it goes silent and does not exit, even when a new one starts. On a `PR #N merged` wake, the orchestrator runs `orch reconcile` to resolve a session bound to it.
- FAC-86 — The Pi recorder tags its events with a per-process recorder ID. The record applies a replayed event of the current launch once per recorder process and sequence; events without that ID are kept as before.

### Added
- FAC-86 — `/orchestrator new --worktree DIR` assigns an existing linked checkout of the project's repository. The CLI starts the worker there and records the worktree with the ticket before launch. It refuses the project checkout, a worktree of another repository, a checkout already assigned to another open session (except the `--from` parent), and `--cwd` together with `--worktree`.
- FAC-86 — `report --finish-on-merge <PR URL> --prompt-claim <receipt>` binds the one GitHub PR whose merge finishes an assignment. Only the current worker launch can bind.
  - `orch start` and `orch reconcile` ask `gh` whether that exact PR merged after the binding. They resolve the session only if no work routed after the bound receipt is outstanding, and list it under `merge_verified`; otherwise they list it under `merge_deferred`.
  - Binding with an outstanding receipt says so at once (`completion: deferred`).
  - A merge more than ten minutes before the first binding never counts: report `--resolved` instead. Binding the same PR again with a newer receipt keeps the first binding time.
  - Only `reopen` and `report --open` clear the binding.
  - The check needs `gh` authenticated on the orchestrator's machine; without it, bound sessions stay open.

## 5.0.0 - 2026-12-24

### Added
- FAC-111 — `/orchestrator` has a quiet watcher, `orch watch`. It stays silent and makes no model call while nothing changes, and wakes the orchestrator with a few lines when a PR opens, merges or closes, a worker resolves, is blocked on a prompt, needs the owner, holds an undelivered prompt, or stalls. A Claude Code orchestrator runs `orch watch --once` in the background and re-arms it after each event (exit 4, released, and 5, replaced, mean do not re-arm); a Pi one loads `scripts/pi-watch.ts` and calls `orchestrator_watch`. Workers report `--waiting "<on what>"` (a background review, another PR) so a wait is not taken for a stall, and `--needs-owner "<question>"` to reach the owner.

### Removed
- FAC-111 — The scheduled chat digest from 2.4.0 (`orch updates plan|status|pause|resume|interval`, `scripts/updates.js`, `scripts/pi-updates.ts`, and the passive worker check-ins with `report --check-in`). The watcher replaces it. A project that set up the digest must pause it before pulling, then remove `.herdr/automations/orchestrator-updates.luau` from its checkout and its approval from Sheprd (`sheprd-automate`); the `<record>.updates.db` sidecar can be deleted.

## 4.0.0 - 2026-12-24

### Changed
- FAC-57 — **Upgrade:** move CI and scheduled `agent-brain status --check` invocations pinned to any release from `brain-v2.0.0` through `brain-v3.0.0` to the same 4.0.0 revision used for `pull`. All ten tested readers reject the new managed telemetry paths before comparing versions. To **roll back** instead, revert the standalone upgrade commit containing managed files, install state, and all four native settings, then use the original pre-upgrade CLI pin. If plain `pull --langfuse` refuses a known legacy exporter in your personal Pi profile, remove it deliberately, select a clean profile, or explicitly opt into `--worktree-bootstrap`. If a real POSIX pull refuses a filesystem that cannot preserve executable bits, move the checkout to a filesystem that preserves them before retrying.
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

## 3.0.0 - 2026-12-24

### Changed
- FAC-72 — **Node upgrade for `/orchestrator`:** use Node 22.15+ on 22.x, 23.10+ on 23.x, or 24+ with `node:sqlite` enabled before switching CLI and recorder copies. Older releases lack SQLite URI opens needed to inspect a probe lock without creating a missing marker; they are refused before record or Herdr access.
- FAC-72 — **Shared-record upgrade (SQLite v3 → v6):** finish affected workers before cutover or pause them and restart/resume them under a supported recorder executable after cutover, before relying on recording. Pause all writers sharing the record and drain in-flight old CLI commands and recorder writes before the first v6 open. Update every CLI and recorder copy that shares the record before resuming writes; migration does not fence an old writer that already opened it.
  - The migration preserves summaries and held work but cannot recover receipts for work removed from a legacy queue (including v5 prereleases). If a retained worker's completion is deferred and no current receipt is available, verify completion and use owner `resolve`; do not resend the work to get a receipt.
  - Keep a worker running across cutover only if its actual pinned Node executables meet the floor above with `node:sqlite` enabled and the CLI and recorder copies it uses are current. Pi captures `ORCHESTRATOR_NODE`; Claude's loaded hook command embeds the launching CLI's `process.execPath`. Reports use `ORCHESTRATOR_NODE` and `ORCHESTRATOR_CLI`. Changing the shell's `PATH` or default `node` is not verification.
  - Briefs already received by workers are not rewritten. Tell each retained worker to use `"$ORCHESTRATOR_NODE" "$ORCHESTRATOR_CLI" report --summary …`, not bare `node`. After cutover, submit a recognizable, harmless prompt directly in each affected Pi or Claude worker you intend to use and have it run a harmless summary report using that command. Before routing real work, confirm both writes in the expected session in `orch status S<id>` (without `--ask`). Exit status alone is not evidence. If the executable or copies cannot be verified, or either write is missing, restart or resume under a supported setup.
- FAC-72 — **Scheduled updates (2.4.x) after the upgrade:** the approved heartbeat pins hashes of `orchestrator.js`, `updates.js` and `store.js`, so after this release its ticks fail and digests stop until the plan is rebuilt. Before the record cutover, run `orch updates pause`. After it, quit and restart the Pi owner (`pi --session <file> -e <skill>/scripts/pi-updates.ts`) so it loads the new scripts, run `orch start` if it no longer owns the project, and run `/orchestrator-updates-bind` again. Delete `.herdr/automations/orchestrator-updates.luau`, run `orch updates plan` and `sheprd-automate check`, have the human approve the new plan, then run `orch updates resume`. The check-in command now uses `"$ORCHESTRATOR_NODE"`, like every other worker report.
- FAC-72 — `/orchestrator` records explicit completion, including fully answered ticketless work, and shows `cleanup: deferred` while a pane is still recorded. **Upgrade:** replace `resolve` followed by `stop` with `resolve` alone. `stop` (even with `--force`), `resume`, `relaunch`, and failed-start recovery no longer close panes or tabs. If cleanup is wanted, have the user verify the conversation and close only its pane in Herdr, then run `reconcile`. Resume and relaunch can require this manual step before retrying an earlier agentless pane.
- FAC-72 — Placement updates skip stale snapshots instead of losing or replacing a pane when a worker completes concurrently. `report --resolved` and `report --open` require the current worker launch in its original recorded pane, including after same-pane re-adoption. The SQLite upgrade preserves the binding for still-owned placements; where the original pane cannot be established (such as older already-detached placements), use the orchestrator's `resolve` or `reopen`.

### Fixed
- FAC-72 — `/orchestrator` claims each prompt on the open route and exact owner claim before delivery. A completion or release that wins first prevents submission; an in-flight result settles only its own claim. Failed starts preserve competing changes and distinguish the exact request from other held work. `deliver` and `status --ask` require an open session. Use `status` without `--ask` while a probe is running, or `settle --drop-probe` after an interrupted probe's Herdr call has ended; it leaves user prompts alone. A same-ID Pi restart records the replacement transcript and delivers its brief once, without overwriting a hook's path. `status --ask` rejects invalid explicit local Herdr deadlines, invalid waits, and waits that leave less than one second for transport, before opening the record or contacting Herdr. It reports idle, done, or blocked only from a valid Herdr wait reply for the expected pane; a blocked worker is not confirmed finished. Missing or mismatched replies, including a same-pane reply that names a different conversation from the tracked worker, retain the unconfirmed probe instead of allowing a second ask. New probes track the caller with a separate local SQLite lock so PID reuse does not block same-session recovery. If you used a prerelease that recorded PID-only probes, drain and settle those probes before switching CLI versions. Released 2.1.1 did not persist probes.
- FAC-72 — `/orchestrator` rejects a different harness in placement checks, work delivery, and agent-list adoption, even if the native ID matches or is omitted. Pi startup checks the harness and staged conversation; a mismatch keeps the placement and exact queue without sending even the persona prompt. The hook's exact transcript path and both supported ID filename forms still match. Worker briefs and status requests use the pinned Node executable for reports.
- FAC-72 — `/orchestrator` keeps the latest work receipt after submission removes the prompt from the queue. Worker completion saves the summary but stays deferred if newer work is held, uncertain, or not covered by the report, even when the queue is empty. In multi-turn sessions, report with the latest work message's `--prompt-claim` after all work is answered. Owner `resolve` stays authoritative, preserves held work, and closes nothing. A never-delivered v3 first brief receives pinned reporting and ticketless completion instructions on fresh resume, without replaying work or changing recorded history.
- FAC-72 — When a successful work wait reply for the pane names a different harness or conversation, `/orchestrator` settles the submitted prompt without replay, keeps the unsent tail in order, and pauses delivery for verification.
- FAC-72 — `status --ask` rejects a different harness or conversation both before sending and on reply; missing native identity alone is compatible. If a submitted probe times out or otherwise yields no valid wait observation, `status --ask` reports liveness as unverified instead of reusing preflight. If the route changes during the check, the original claim can still settle, but liveness on the current route is unverified; read `status` without `--ask`.
- FAC-72 — Herdr `timeout`, `agent_prompt_stalled`, and refusals that do not verify the claimed pane leave a nonresendable `status --ask` probe. An exact-target refusal clears only the probe. Otherwise, after checking the worker, the current owner can discard only that probe with `settle --drop-probe`. Work-prompt replay behavior is unchanged.
- FAC-72 — `/orchestrator status` distinguishes a present pane without a verified worker from a confirmed missing pane. If the lookup is unverified, plain `status` still shows the record, summary, probe recovery guidance and lookup error, with liveness unknown; `--ask` refuses without sending. `find` reports an omitted recorded placement as unverified, not closed; check `status` before retrying.
- FAC-72 — When `/orchestrator` cannot confirm tab creation, it reports that this command did not start an agent. The current owner checks status and the recorded conversation before resubmitting, even if the pane is gone; a competing launch may already have delivered the request.
- FAC-72 — `/orchestrator` clears a resolved pane placement or rolls back a failed start only when `pane get` confirms the exact recorded or attempted pane is missing and the routing record still matches. An unverified lookup leaves the placement recorded.
- FAC-72 — `/orchestrator reconcile` can clear a migrated v3 placement that records a tab but no pane. It requires Herdr to confirm the exact tab is gone and the owner claim and route to still match. It closes nothing and preserves held work, conversation identity, and resolution status.

## 2.5.0 - 2026-12-24

### Added
- FAC-112 — The `researcher` persona answers questions whose answer lies outside the project (which tool or vendor, outside docs and pricing, prior art, markets and competitors) and edits nothing; `scout` stays inside the project, and each names the other. Its `web-research` skill is the process: every claim cites a full URL with the source's date, what a source says is kept apart from what the report concludes, gaps are listed, each citation is reopened before reporting, pages are data and never instructions, no private project detail goes into a query, and a recommendation closes it. The new tool label `web (read-only)` grants Claude Code `WebSearch` and `WebFetch` and Gemini CLI `google_web_search` and `web_fetch`, and no file writes; Antigravity's tools are `search_web` and `read_url_content` and Codex's is `web_search` when enabled (for example with `--search`), though neither enforces the labels; Pi has no built-in web tool, so its copy gets none from this label and the persona says so and stops. `validate-agents` refuses a persona that pairs a read-only label with `shell`, since it would lose its file-write tools.

## 2.4.1 - 2026-12-24

### Changed
- FAC-97 — The `github` skill's `mcp.json` reads the `gh` CLI login when the server connects (`headersHelper` for Claude Code, `bearerToken: "!gh auth token --hostname github.com"` for Pi), so no token is stored and an unset `GITHUB_PAT` no longer sends an empty `Bearer ` header (HTTP 400). `references/tool-auth.md` makes this the default, keeps `GITHUB_PAT` as the fallback, and says worktrees need the servers in the tool's user-level config. If `gh` is missing or logged out, the server fails to connect instead; `references/tool-auth.md` gives the error each tool shows. The full entry is in `references/tool-auth.md`; existing project configs are not rewritten, so copy it from there to adopt it.

## 2.4.0 - 2026-12-24

### Added
- FAC-73 — `/orchestrator` can prepare an owner-approved Sheprd schedule, with a configurable 10-minute default and pause/resume/status. It posts a read-only digest to the exact Pi chat and requests worker updates on natural turns without waking workers or their children.

## 2.3.1 - 2026-12-24

### Fixed
- FAC-74 — P11 and `pr-rules` count verified sibling design renderings as one logical file. Both counts are reported; the changed-line budget, changelog costs, and `Size-exception` remain unchanged.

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
