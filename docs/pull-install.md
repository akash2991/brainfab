# Pull brainfab into a project

From the **consuming repository's root**, run:

```bash
npx brainfab pull
```

Requires Node.js 22.15+ on 22.x, 23.10+ on 23.x, or 24+, plus npm/npx and Git. Review the package source before running it. Pin an npm release with `npx brainfab@7.0.0 pull`. To keep the CLI as a project dev dependency, run `npm install --save-dev brainfab`, then `npx brainfab pull`; npm install alone does not run a pull. `npx` uses the local copy when present, so update the dependency to pull a newer release. For a reviewed GitHub revision, use `npx --yes --package=github:akash2991/brainfab#<revision> brainfab pull`. Rerun the command to update; brainfab itself is never pushed or updated in the background. The one background job it installs is the artifact sync (`documentation` W12): when an agent finishes, it may open a PR with updated artifacts into the branch the agent pushed.

Preview without changing files:

```bash
npx brainfab pull --dry-run
```

## Moving an install made before the rename

<!-- FAC-102: this section names the old folder, command and variables so that readers recognize them. -->
Before 7.0.0, brainfab was published as agent-brain: its state was in `.agent-brain/`, its command was `agent-brain`, its slash commands were `/brain` and `/brain-status`, and its variables began `BRAIN_` or `AGENT_BRAIN_`. The first pull with 7.0.0 or later moves the install:

<!-- FAC-102: the old names, so that readers recognize them. -->

- `.agent-brain/` becomes `.brainfab/`, and the hooks, Pi extensions and Antigravity keys registered in `.claude/settings.json`, `.codex/hooks.json`, `.agents/hooks.json` and `.pi/settings.json` are rewritten in place. A project's own hooks keep their places. Codex asks again to approve the rewritten telemetry hooks.
- `/brain` and `/brain-status` are removed; `/brainfab` and `/brainfab-status` replace them. The template's line naming them in `## This project` is updated; the rest of that section is untouched.
- The orchestrator's record (`orchestrator.db` and its companions) stays in `.agent-brain/`, because running sessions hold it open, and is still found there. When no orchestrator or worker is running, move it with the orchestrator skill's `migrate-db` (`node .claude/skills/orchestrator/scripts/orchestrator.js migrate-db`, or the `.agents/skills/` copy); it refuses while the project has an owner or a session with a tab.
- Files outside the project (`~/.cache/agent-brain`, `~/.local/state/agent-brain`, `~/.config/agent-brain`) are not moved: projects still on an earlier version share them. brainfab keeps using them where they exist.
- `agent-brain` still runs brainfab, and the old variables still work, each with a warning, until a major release after 7.x.

<!-- FAC-102 -->

`pull --dry-run` shows the move without making it. If the pull then refuses, the move is undone. Restart agent sessions running in the project afterwards: they hold the old hook paths. If you put `.agent-brain/guard/bin` on `PATH` for a harness without native hooks (Codex, Gemini CLI, Hermes, OpenCode, Cursor), change it to `.brainfab/guard/bin`: a pull cannot see where you set it, and `pull` and `status` warn while it is there. If Langfuse tracing is on, run `npx brainfab pull --langfuse` once on each machine that works on the project, to install and register the new bootstrap. Commit the move on its own; `git revert` of that commit brings `.agent-brain/` back. A CLI from before 7.0.0 does not find the moved install: its `status` reports none, and its `pull` installs a second copy under `.agent-brain/`, which the next 7.x pull refuses. Pin `pull` and CI's `status --check` to 7.0.0 or later.

## Versions, drift, and the changelog

Brainfab has a semver version. Major means the project must act after pulling; minor adds something; patch fixes or rewords. Each pull records the version it installed in `.brainfab/install-state.json` and installs brainfab's changelog at `.brainfab/CHANGELOG.md`. A root `CHANGELOG.md` is the project's own and is never touched.

See how far the project is from the latest brainfab, without changing anything:

```bash
npx brainfab status
```

```text
installed: 1.2.0
available: 1.4.1
behind: a minor update; run the same CLI with pull instead of status (omit --check) to update

changes since 1.2.0:

1.4.1 - 2026-12-09
  ### Fixed
  - FAC-71 — ...
```

`status` compares the install with brainfab the command was run from, so a fresh registry invocation answers "how far behind the latest npm release" and `brainfab@7.0.0` answers "what would 7.0.0 bring". It also lists brainfab files edited or deleted since the install. Pull normally replaces or restores those files; the recorded telemetry registry must be restored separately if it differs from install state. A project is meant to edit its own part of `AGENTS.md` (the `## This project` section) and of `models.json` (its `artifacts`), and a pull keeps that part, so such an edit is listed apart; an edit anywhere else in those files is listed with the rest, because a pull overwrites it. `status --check` exits 1 when brainfab is not installed, is behind, or has an edit a pull would overwrite or a file missing, for a scheduled job or a CI step. An edit to the project's own part does not fail it. A newer install is not itself a check failure, provided the pinned CLI can read its install state.

`pull` and `pull --dry-run` open with the same comparison (`brainfab: 1.2.0 → 1.4.1 (minor)`) and the changelog sections in between. If the older CLI can read the installed state, it reports `(downgrade)` and lists what it removes, as does `status`; the list comes from the installed changelog, so when that file was edited or deleted the command says it cannot list the removals instead. An install made before brainfab had versions shows as `unversioned`; the next pull gives it one. A brainfab older than 1.0.0 does not know the installed changelog and refuses to pull over a 1.0.0 or later install; to go back that far, revert the pull in Git.

**Upgrading from any release `brain-v2.0.0` through `brain-v3.0.0` to 4.0.0:** update CI and scheduled `brainfab status --check` to the same reviewed 4.0.0 revision used for `pull`. Tests against each of those ten releases verify that their `status --check`, `pull --dry-run`, and `pull` reject the new telemetry paths before comparing versions. Changing the check pin is part of the upgrade, not a rollback.

**Recovering a recorded telemetry install:** if the installed registry is missing, malformed, unsafe to read, or no longer matches install state, pull and dry-run stop before writing. Restore the exact `.brainfab/telemetry/harnesses.json` from the project's last good install, then retry. An interrupted upgrade can leave a new registry on disk while install state still records the previous release; in that case restore the registry that matches the recorded state, not the pending upgrade. Reconcile any other partial changes against the last good install before retrying. The prior registry is needed to find retired hooks that can still run. Do not delete install state or substitute the incoming registry to get past the check. A first install or a 2.x upgrade without a prior telemetry registry does not need this recovery.

**Rolling back is separate:** `pull --dry-run` and `pull` from any of these pins reject a 4.0.0 install instead of downgrading it. Restore the original pre-upgrade installation in Git first.

1. Before upgrading, commit the pre-upgrade managed files, `.brainfab/install-state.json`, and the existing native settings. Keep secrets and user-level trust data out of Git.
2. Commit the upgrade on its own, including the managed assets, install state, and changes to `.claude/settings.json`, `.codex/hooks.json`, `.agents/hooks.json`, and `.pi/settings.json`. Review the commit before proceeding.
3. Run `git revert <upgrade-commit>` to restore the release you actually upgraded from. This restores the tracked files and project-owned hooks (or removes a settings file created by the upgrade). Then verify with that original pin's `status --check` and `pull --dry-run`, and point CI or scheduled checks back to it. If any settings were kept out of Git, restore their pre-upgrade copies separately.

Do not delete only the install state: it would leave telemetry files and hooks behind. A Git revert does not remove events already written to the private telemetry store outside the checkout.

## Optional automatic Langfuse tracing (Pi and Claude Code)

```bash
npx --yes --package=github:akash2991/brainfab#main brainfab pull --langfuse
```

In a reviewed revision containing the first-party runtime, explicitly opts this repository into metadata-only Pi/Claude development-session tracing. Older published revisions still install the leaking official plugins; do not mistake those for the remediation. Requires Node 22+, npm, Pi 1.3.0+, Claude 2.1.304+ and native project approval. Installs managed runtime resources, prepares a private pinned SDK cache, registers a native Pi extension file and Claude hooks, and disables known legacy exporters while preserving unrelated settings. Configure one shared private credential tuple per developer, outside Git; see [setup, privacy, current verification and remaining gates](langfuse-setup.md). Content, reasoning and media are not export fields; labels must be non-secret identifiers. Other harnesses and application runtimes are not instrumented.

`--dry-run --langfuse` describes registration without invoking CLIs or downloading SDKs. Preflight catches missing/old CLIs, malformed settings, unsafe paths and known conflicting legacy overrides before brainfab writes. Protected tracing resolves `PI_CODING_AGENT_DIR` once: relative paths use the target directory, `~` uses the home directory, and ambiguous forms are rejected. Validation and the Pi subprocesses use that same absolute profile. If a path appears external but an existing ancestor resolves inside the target, pull and dry-run refuse it even when the rest of the path does not exist yet. Use a path under the canonical target so managed-file conflicts can be checked, or choose a genuinely external profile. Both plain setup and bootstrap require the selected personal Pi settings to be separate from project settings roles, even if the files do not exist yet. In particular, do not select the target's `.pi` as the personal profile. After version checks and SDK preparation, the CLI rechecks the tracing marker and every settings file used to assess legacy exporters: Pi and Claude project settings, Claude's local override, and both user settings files. This includes absent files and inputs that need no write. A new opt-out or settings edit causes a conflict, not a stale registration or an enablement claim. Managed files are planned after the version checks and verified before install state is recorded. SDK/native setup follows the asset pull and can leave partial state. With `--worktree-bootstrap`, setup retains the selected profile's resolved directory and ancestor identities, including a not-yet-created suffix. It checks that placement before each Pi mutation and before accepting the refreshed settings. The selected profile's legacy exporter must be removed and its bootstrap verified before the new project tracing extension, Claude hooks, or marker are written. On failure the base install and any completed personal profile changes can remain, but setup does not newly activate project tracing. Cache manifests and bootstrap scripts come from the invoking brainfab release, never from the target checkout; changed cache manifests are not marked ready. Inspect any error and retry. Review executable resources and make your own native trust decision. Commit the project settings and non-secret `.brainfab/tracing.json` marker; restart both harnesses. Ordinary pulls preserve those native declarations. No credentials or trust grants are copied. Only the additional explicit `--worktree-bootstrap` flag changes native Pi user package registration for project-gated old-base worktree discovery, removing a known legacy user exporter if present. Registration/readiness/transport acceptance are not verified ingestion.

## Ownership and updates

**This repository is the source of truth for brainfab files.** Skills, personas, references, templates, commands, `SOUL.md`, `.env.example`, and `models.json` are replaced with the source version, even if existing copies differ. There are no backups or local-override lists: use Git to review and revert changes. Files previously installed by the tool but no longer supplied by brainfab are removed, including edited copies. One exception: an edited `review-models.json` (renamed `models.json`) stops the pull, so you can see what you changed before deleting it.

**Only `AGENTS.md` and `models.json` are patched:** shared sections come from the current brainfab, while the existing `## This project` instructions are preserved. `models.json` takes brainfab's models and keeps the project's own `artifacts` map (`documentation` W12). Exact links to relocated brainfab files are adjusted to their tool-local paths; custom project paths are left alone. An initial install without `AGENTS.md` uses the source template. If an existing file lacks that heading or contains it more than once, the pull stops before changing files; identify the project-specific section rather than guessing which instructions to keep.

Application code, the project's `README.md`, and real `.env` files are untouched. Default pull does not write global settings or configure credentials/MCP servers. It merges branch-guard and artifact-sync hooks into `.claude/settings.json`, `.pi/settings.json`, and `.agents/hooks.json` (Antigravity), and installs `git`/`gh` PATH shims at `.brainfab/guard/bin/` ([harness layout](harness-layout.md)).

Default pull also installs [factory telemetry](../runtime/telemetry/README.md) and, on supported platforms, registers its four adapters in those three files and `.codex/hooks.json`. If safe file-open flags or POSIX ownership checks are unavailable (including on Windows), both pull and dry-run report that telemetry registration is skipped. The base install still works. Dry-run and pull check the actual serialized size of each planned native settings write, including successive merges and optional tracing, before changing the target. Later stages reuse each file's first observed bytes and directory binding or the exact projection of an earlier planned write. Pull refuses settings drift even when the first stage plans no write. Unchanged native settings are not rewritten. The pull itself does not record sessions. When a harness subsequently delivers events, the adapter writes local metadata to the user's private store. See the linked README for the store path, what is kept, and `BRAINFAB_TELEMETRY=off`. Codex requires native hook trust and a POSIX-compatible session shell. Its command verifies the release runtime before it can receive native hook input. Review and approve updated commands in Codex after pulling new runtime pins. Its launcher does not support a PowerShell session shell, even with `sh` installed; onboarding probes the command under `sh` only. Factory telemetry does not export to Langfuse.

The explicit `--langfuse` option merges native project tracing declarations; `--worktree-bootstrap` additionally opts into native Pi user package registration. Settings and the tracing opt-in marker stay outside brainfab's replace/prune manifest; runtime files under `.brainfab/observability/` are managed. Authentication remains a separate step described in `references/tool-auth.md`.

Installing hooks does not put any application documents under sync. Add entries to the project's root `models.json` → `artifacts`; a new install starts with `[]`, and later pulls preserve that list. Verify the installed reader with `node .agents/skills/documentation/scripts/artifact-sync.js context --path <repo-relative-doc>`. An unknown source revision is a reason to check the code, not to wait for a model. The check runs locally; PRs created in the web UI do not remotely start an installed hook.

Commit or stash your work before pulling. Do not edit installed files or run another pull concurrently. On POSIX systems, a real pull uses a disposable file to check that each destination filesystem can set and clear executable bits before changing any managed files. If the check fails, move the checkout to a filesystem that preserves those bits. Dry-run does not create probe files. Both dry-run and real pull reject managed file paths, including install state, that a native settings path needs as directories, even when those paths are absent or differ only in case. Planned settings writes check the root and parent directory identities before creating directories, staging or replacing a file. They also check the exact predecessor, including absence or an earlier installer write. An initially absent directory may be created by the installer; an unexpected directory is a conflict. These checks cannot make pathname operations atomic with validation, and earlier writes can remain after a conflict.

## Installed layout

- Root `AGENTS.md`, `SOUL.md`, `.env.example`, and `models.json`.
- Shared skill copies in `.agents/skills/` for Pi, Codex, Gemini, and Hermes; native copies in `.claude/skills/` for Claude. Both come from the same `skills/` source, selected by `manifest.json`.
- Full persona copies in `.agents/agents/`, `.claude/agents/`, `.gemini/agents/`, and `.pi/agents/`. The `.claude/`, `.gemini/`, and `.pi/` copies carry native tool names in place of the labels ([harness layout](harness-layout.md#persona-tools-labels-in-the-source-native-names-in-harness-copies)).
- One root `references/` and `templates/` directory. Installed Markdown links to those shared files gain the extra `../` needed for the tool directory; source Markdown is unchanged. Skill-local references/templates stay with their skill, and per-project runtime scripts are copied with it. Account-wide Terraform provisioning sources, generated state, local tfvars, and provider caches are excluded.
- Skill/persona anatomy guides are source-repository authoring documentation and are not installed. Project documents are not generated from templates automatically.
- `/brainfab`, `/brainfab-status`, and `/orchestrator` commands for the supported tools.
- Commands and the shared portion of `AGENTS.md` point directly to the installed tool directories. Only relative Markdown links to shared root references/templates are rebased; there are no wrappers, symlinks, or shared root `skills/` or `agents/` copies.
- `.brainfab/ci.json`, written once when the project has none and its GitHub repository is private or internal (read with `gh repo view`, dry-run included): `"ci": "off"`, so PR checks run locally (`git-workflow-and-versioning` P18). Nothing is written for a public repository or when the visibility cannot be read. It is the project's own: commit it in a PR that changes only that file and `docs/CHANGELOG.md`, list your workflows' commands in its `checks`, and a pull never changes it.
- `.brainfab/install-state.json`, recording the installed brainfab version and files for repeatable updates and removal of retired files, and `.brainfab/CHANGELOG.md`, brainfab's changelog. Keep both in Git with the installed content.

Previously managed anatomy guides and the dev-machine files that used to ship with `development-setup` (its Terraform, `cloud.md`, and the cloud scripts) are pruned on update. Unmanaged files, including local Terraform state and variables, are not removed.

Old copy-based installations are replaced directly without hash-based reconciliation. Redundant managed skill copies under `.pi/`, `.hermes/`, and `.gemini/` are removed in favor of `.agents/skills/`, even if those folders already exist. Unrelated skills and harness settings are left alone. Hermes requires project trust before loading shared project skills; the installer does not grant it. An install made by the earlier wrapper-based version is migrated automatically: wrappers become full copies and only previously managed root skill/persona files are removed. Empty directories left by those managed files are removed; unrelated files remain. Unlisted files are not swept up or deleted. Symlink/nonregular destinations and source/target overlap are refused to prevent writes outside the intended project. The one overlap exception is the CLI's own package at the consumer's canonical `node_modules/brainfab` path; `node_modules` is never a managed destination.

The source repository's contributor-facing root `AGENTS.md` is never installed: the organization's shared instructions come from `project/AGENTS.md`. Start a new agent session after pulling. See [pi setup](pi-setup.md) and [Codex setup](codex-setup.md); Codex global prompts still require an explicit copy.

The verified discovery rules, settings audit, editable source locations, and remaining command-template duplication are recorded in [Harness layout](harness-layout.md). Check that contract before changing where files are installed.

## Test locally before pushing the installer

From the consuming repo:

```bash
node /absolute/path/to/brainfab/scripts/brainfab.js pull --dry-run
node /absolute/path/to/brainfab/scripts/brainfab.js pull
```

The consumer must be outside the source checkout. `--target /absolute/path/to/consumer` is available for an explicit existing directory.

`node scripts/build-brainfab.js` remains a maintainer command for inspecting the assembled `build/` bundle, not a prerequisite for consumer installation.
