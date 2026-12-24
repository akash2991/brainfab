# Changelog

Every version of the brain a project can install, newest first. The version is `version` in `package.json` and follows semver: major when a project must act, minor when something is added, patch for fixes and rewording. The rules are in the brain repository's `AGENTS.md`, under "Versioning and changelog".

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
