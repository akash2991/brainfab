# Changelog

Every version of the brain a project can install, newest first. The version is `version` in `package.json` and follows semver: major when a project must act, minor when something is added, patch for fixes and rewording. The rules are in the brain repository's `AGENTS.md`, under "Versioning and changelog".

## 3.1.0 - 2026-12-24

### Added
- FAC-86 — `/orchestrator new --worktree DIR` assigns an existing linked checkout. The CLI checks that it is a linked worktree, not the project checkout, starts the worker there, and records it with the ticket before launch. `--cwd` cannot be combined with it.
- FAC-86 — `report --finish-on-merge <PR URL> --prompt-claim <receipt>` binds the one GitHub PR whose merge finishes an assignment. `orch start` and `orch reconcile` ask `gh` whether that exact PR is merged. They resolve the session only if no work routed after the bound receipt is outstanding; otherwise they list it under `merge_deferred`. Reopening clears the binding. The check needs `gh` authenticated on the orchestrator's machine; without it, bound sessions stay open.

### Changed
- FAC-86 — The orchestrator record moves to schema v7. The upgrade runs on the first open and needs no action. A process still running a 3.0.0 copy (an old CLI or a Pi process that loaded it) refuses the newer record and fails closed, so restart such processes after pulling. The Pi recorder's replayed events are now recorded once per launch and sequence.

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
