# Harness discovery and the single source of truth

## Rule

Edit each asset **once in this repository**. Build and installed files are outputs, not alternate sources. Prefer a harness's native shared-directory discovery; make an additional copy only when its own discovery path requires it. A directory's existence is not evidence that it needs another copy.

Before changing installation layout, inspect the consumer's tracked files, relevant discovery settings, and the harness's current documentation or implementation. Distinguish existing project files from files introduced by an earlier installer run. Do not invent reference wrappers, symlinks, settings, or a new directory layout without approval.

## Editable sources here

| Content | Source |
|---|---|
| Skills and skill-local support files | `skills/<name>/` |
| Personas | `agents/<name>.md` |
| Shared references | `references/` |
| Document templates | `templates/` |
| Organization, soul, environment example, reviewer models | `project/AGENTS.md`, `project/SOUL.md`, `project/.env.example`, `project/models.json` |
| Selection | `manifest.json` |
| Skill/persona anatomy guides (source-only; not installed) | `docs/skill-anatomy.md`, `docs/persona-anatomy.md` |
| Dev machines: provisioning, scripts, policy (source-only; not installed) | `infra/dev-machines/` |

The anatomy guides describe how maintainers author this brain; consuming projects do not need them. The dev machines are infrastructure a developer chooses to work on, not something an agent decides: their Terraform, scripts, and policy live in `infra/dev-machines/` and nothing installed refers to them, so an agent sets up the same environment wherever it runs. Neither authoring guides nor `infra/` are included in the generated bundle or npm package. Updates prune only previously managed copies, never unmanaged state or variables.

`build/` is ignored, generated output. Consumer-specific documents created from templates remain owned by that project. In installed `AGENTS.md`, the `## This project` section remains project-specific; shared instructions are rebuilt here.

**Existing exception:** slash commands have separately maintained tool-specific source templates (`.claude/commands/`, `.gemini/commands/`, `commands/`, `.pi/prompts/`, `.codex/prompts/`). They are not currently generated from one common command definition. Command validation checks parity, but does not make their bodies single-source. Consolidating them is a separate change requiring approval.

## Skill discovery: copy only where needed

| Harness | Project skill discovery | Installer action |
|---|---|---|
| Codex | `.agents/skills/` | Use shared copies |
| Pi | `.agents/skills/` (also supports `.pi/skills/`) | Use shared copies; do not populate `.pi/skills/` |
| Hermes | `.agents/skills/` and `.hermes/skills/`, after project trust | Use shared copies; do not populate `.hermes/skills/` |
| Gemini CLI | `.agents/skills/` and `.gemini/skills/`; shared alias takes precedence | Use shared copies; do not populate `.gemini/skills/` |
| Claude Code | `.claude/skills/` | Keep full native copies; no direct `.agents/skills/` discovery is documented |

Thus the installed skill bodies live only in `.agents/skills/` and `.claude/skills/`. Neither is edited independently; both come from the same source skills. Shared references and document templates live **only at the project root**. Installation rebases relative Markdown links to those shared files (for example `../../references/…` becomes `../../../references/…` inside a tool's skill directory). Source content stays unchanged, and skill-local `references/` links are not rebased. References are supporting documents loaded through links/instructions, not independently auto-discovered harness resources.

Claude supports symlinked skill directories, but introducing symlinks would change the installation contract and portability; the installer does not do that automatically. Additional-directory permissions alone do not redirect Claude skill discovery.

## Personas and commands are different resources

Do not infer persona discovery from skill discovery:

- `.agents/agents/`: common persona documents read by the brain prompts; this is not a claim of universal native subagent discovery.
- `.claude/agents/`: Claude's native project subagents.
- `.gemini/agents/`: Gemini's native project agents.
- `.pi/agents/`: project personas discovered by **pi-herdr-agents**, the extension used here, not Pi core.
- Keep command templates in each harness's documented command/prompt directory. Codex global custom prompts require a separate user-controlled copy; the installer does not write to the home directory.

The installer adjusts command skill paths to `.agents/skills/` except for Claude's `.claude/skills/`. It does not overwrite harness settings, MCP configuration, global configuration, or trust decisions. **Default exception, the artifact sync:** every pull merges one Claude Code command hook on `Stop` and `SubagentStop` (`.claude/skills/documentation/scripts/artifact-sync.js hook`) and a `PostToolUse` hook on `Read` for freshness notes into `.claude/settings.json`, one extension file (`../.agents/skills/documentation/scripts/artifact-sync-pi.js`, handling `agent_end` and `tool_result`) into `.pi/settings.json`, and one Antigravity (`agy`) `Stop` hook (`agent-brain-artifact-sync`) into `.agents/hooks.json` (`documentation` W12). Only those entries are added or replaced; every other key, hook, and extension stays as it was, and an unreadable settings file stops the pull before it changes anything. **Explicit opt-in exception:** a reviewed first-party runtime revision's `agent-brain pull --langfuse` prepares a private pinned SDK cache and merges a native Pi extension-file entry plus Claude command hooks. Runtime sources live only in `runtime/langfuse/`; the build installs an exact allowlist under `.agent-brain/observability/`, outside automatic harness discovery. `.pi/settings.json`, `.claude/settings.json` and the non-secret `.agent-brain/tracing.json` opt-in marker remain outside managed replace/prune state. The flag disables known legacy project exporters; no credentials or saved trust grants are copied. Additional `--worktree-bootstrap` explicitly changes Pi user package registration for a project-gated old-base bootstrap, not global tracing enablement. The authoring repository's own native declarations point directly at source, selected by its marker, rather than keeping a generated runtime copy. Default pull does not register Langfuse tracing. See [Langfuse setup](langfuse-setup.md) for credentials, privacy, verification, and limitations.

**Always-on exception: the branch guard.** Every `agent-brain pull` installs `runtime/guard/` at `.agent-brain/guard/` (including the harness-agnostic `git` and `gh` PATH shims at `.agent-brain/guard/bin/`) and registers it in the project's native settings: one Claude `PreToolUse` hook on `Bash` and `Monitor` (`node "$CLAUDE_PROJECT_DIR/.agent-brain/guard/claude-hook.cjs" || exit 2`) in `.claude/settings.json`, one Pi extension entry (`../.agent-brain/guard/pi.cjs`) in `.pi/settings.json`, and one Antigravity (`agy`) `PreToolUse` hook on `run_command|manage_task` (`agent-brain-branch-guard` running `node ../.agent-brain/guard/agy-hook.cjs || printf ...`) in `.agents/hooks.json`. It keeps every other setting and hook, replaces an earlier guard entry in place, writes nothing when the entries are already there, and refuses an unsafe or invalid settings file before any brain file is written. There is no opt-out: the guard refuses a raw local branch delete, worktree removal, or `gh pr merge --delete-branch` from an agent's shell, so those happen only through `merge-pr.js` and `agent-env.js teardown`, which check the merge and ownership first and run git as child processes (stripping any PATH directory containing the `# agent-brain-guard-shim` marker) that no hook sees. The decision is a deterministic shell parse (or exact argv check in `exec-guard.cjs`) with no model. It refuses the guarded commands when they are written as commands, directly or through a wrapper (`sudo`, `env`, `xargs`, `sh -c`, `eval`, a substitution, git's own `git-branch` programs), and it also refuses `git update-ref` with an all-zero value, a `git push` into a local repository with a delete flag or a `:branch` refspec, and git config set inline (`-c alias.*`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_PARAMETERS`, or opaque dynamic values on execution-bearing keys). A value the shell only knows when the command runs matches anything: as a flag of a guarded command it is a delete flag, and as the subcommand of `git` or `gh` it is a guarded command. Text it cannot read (a parse error, a shell reading stdin, an `eval` or `sh -c` of a variable, a command name in a variable, a line over 50,000 characters) is refused when the rest of the line names a guarded command. On Claude a missing or crashing hook blocks the call (exit 2); on Antigravity an unreadable payload, missing command string, missing guard module, `manage_task` `send_input` call (uninspectable across chunks), or hook startup failure emits a valid `deny` JSON response and exits 0 (allowed calls emit `{"decision":"allow"}`). Note on `agy` artifact sync: `artifact-sync.js` runs `agy -p --mode accept-edits --settings '{"permissions":{"allow":["read_file(*)","edit_file(*)","write_file(*)"],"deny":["command(*)"]}}'`, which permits non-interactive file reads/edits while denying shell commands, and `artifact-sync.js` still enforces the allowed-files boundary deterministically on the resulting commit before pushing (`checkPublication`). For harnesses without native hook registration (Codex, Gemini CLI, Hermes, OpenCode, Cursor) or script/interpreter invocations, prepending the `<repo>/.agent-brain/guard/bin` directory to `PATH` enforces the same `git` and `gh` rules on direct invocations via `exec-guard.cjs` (FAC-49); Git prepends its own `git --exec-path` for pre-configured `.git/config` aliases/filters, so those remain outside the PATH shim's guarantee. The authoring repository registers the source (`runtime/guard/`) directly in `.claude/settings.json`, `.pi/settings.json`, and `.agents/hooks.json`.

**Always-on exception: factory telemetry.** Every `agent-brain pull` installs `runtime/telemetry/` at `.agent-brain/telemetry/` and registers it for each harness in `runtime/telemetry/harnesses.json`, the one place a harness's hook file, hook format and event names are defined: command hooks in `.claude/settings.json`, `.codex/hooks.json` and `.agents/hooks.json` (Antigravity's named hooks, under `agent-brain-telemetry`), and one Pi extension entry (`../.agent-brain/telemetry/pi.cjs`) in `.pi/settings.json`. It creates a harness's hook file when the project has none, keeps every other key, hook and extension, replaces only its own entries in place without reordering tracing, writes nothing when they are already there, and refuses an invalid or unsafe settings file before any brain file is written. The hooks record what a session did as metadata-only lines in the user's `~/.local/state/agent-brain/telemetry/`, print only what the harness requires of a hook that changes nothing, and always exit 0; no instruction, skill, persona or command mentions them, so an agent is neither told nor asked. Command launchers remain quiet if the collector is missing or fails to start. Installed Codex hooks locate candidate files at the checkout-relative install position (including in a sibling worktree or clone), or under a single marked ancestor config outside Git. They run only collector bytes matching the runtime pins in the approved command; location and markers do not confer approval. Codex attribution uses the hook process's session directory rather than the tool directory; Pi uses the extension context's session directory. Claude Code and Antigravity use the native event's cwd when supplied. Checked on 2026-12-06 with one real session each: Claude Code 2.1.337, Antigravity CLI 1.5.25 and Pi 1.6.0 delivered events; Codex CLI 0.172.0 skipped the project's hooks because they were not yet trusted, which only a person can do. Codex lifecycle handling is verified with upstream 0.172.0 schemas and hook fixtures, not trusted live delivery. `agent-brain onboard <harness>` preflights the selected settings and release-pinned runtime before writing. Unverified probes run only with `--allow-target-code` for a trusted checkout; this also applies when onboarding all harnesses. For linked-worktree Codex, the local `sh` probe is separate from the main-checkout declaration that Codex 0.172.0 reads. Onboarding warns about differences without editing the main checkout. `--check --target <dir>` reads historical delivery for that checkout without executing target code. New `--like` definitions are authored only in the brain source and distributed by pull. Registry validation excludes reserved or managed files and file/directory collisions with other settings. The record and its fields are described in [runtime/telemetry/README.md](../runtime/telemetry/README.md).

### Persona tools: labels in the source, native names in harness copies

A persona's `tools:` names the project's labels (`linear`, `shell`, `docker`, ...). Claude Code, Gemini CLI, and Pi read that line as an allowlist of their own tool names, and none of the labels is one. Checked on 2026-10-26: Claude Code 2.1.310 refuses to start the agent ("would be spawned with zero tools"); Gemini CLI 0.65.0's loader rejects the file, because its schema is strict (`tools` must be a YAML list, `skills` is an unknown key); Pi 1.3.0 under pi-herdr-agents 2.0.5 starts the agent with no tools at all.

The installer therefore resolves the labels through `scripts/lib/persona-tools.js`, the one place the mapping lives, when it writes `.claude/agents/`, `.gemini/agents/`, and `.pi/agents/`. The source and `.agents/agents/` keep the labels. A harness copy also gains two lines under its heading, `Tools: <labels>. Reach <labels> through the shell.` and `Skills (load each as the work needs it…): <skills>`, because no harness shows frontmatter to the agent. The `skills:` key itself is dropped from every harness copy: Claude Code and pi-herdr-agents load every listed skill in full when the subagent starts (about 70k tokens for an engineer), and Gemini rejects the key. The persona loads skills as the activity needs them: Claude with its `Skill` tool, Gemini with `activate_skill`, Pi by reading them. `scripts/validate-agents.js` reads frontmatter with the installer's parser and builds every harness copy, so a label the map does not know, a shell-reached label without `shell`, a `tools:` that is not an inline list, a value wrapped onto a second line, or a Gemini copy with a common YAML error (a tab indent, an unclosed quote, an unquoted `: `) fails validation instead of the install; `validate-agents` does not run a full YAML parser.

In outline: every persona gets its harness's file-reading tools, and file-writing tools unless its shell is `shell (read-only)`; `shell` maps to the harness's shell tool; `linear` and `github` map to their MCP servers, and `linear (read)` to the Linear server's read tools by name; `aws`, `browser`, `docker`, `emulator`, `grafana`, `localstack`, `playwright`, and `postgres` map to nothing of their own and are reached with their CLI or HTTP API through the shell.

What the allowlist cannot enforce, and what it takes away:

- **A read-only shell.** No harness scopes its shell tool through this list: Claude Code reduces `Bash(git log:*)` to plain `Bash`, and pi-herdr-agents' documentation says `read,bash` is not read-only. `shell (read-only)` grants a full shell; the persona's text is the only limit. Claude Code's built-in Explore agent works the same way: it denies the edit tools and keeps `Bash`.
- **MCP scope in Pi.** With pi-mcp-adapter, every MCP server is reached through its one `mcp` proxy tool, so a Pi persona with `linear (read)` or `linear` can call any tool of any configured server. With Pi's built-in MCP, the `mcp__` entries remove every other MCP tool, and `codemode` reaches the remaining ones whatever their exposure, so `tool_search` is not granted. The built-in path follows Pi's documentation and code and was not run against an authenticated server.
- **Server names.** The MCP servers must be configured as `linear` and `github`. The same server under another name, such as a claude.ai connector (`mcp__claude_ai_Linear__*`), gives the persona none of its tools.
- **Shell-reached labels** grant nothing beyond the shell; a persona with `shell` reaches every CLI on the machine.
- **Harness utilities are not granted.** The allowlist holds only what the labels name, so a persona started as a subagent has no web fetch or search, to-do list, or question tool (Claude `WebFetch`, `WebSearch`, `TodoWrite`; Gemini `web_fetch`, `google_web_search`, `write_todos`, `ask_user`). Add a label to the map when a persona needs one. `web (read-only)` grants search and page reading (Claude `WebSearch`, `WebFetch`; Gemini `google_web_search`, `web_fetch`) and no file writes. Pi 1.10.0 has no built-in web tool, so its copy gets none from this label, and an extension's tools are not reached because the copy allows only the names listed; with Pi's built-in MCP no web MCP server is reached either, while with pi-mcp-adapter the `mcp` proxy reaches any configured server (see *MCP scope in Pi*), web servers and write tools included. Antigravity reads `.agents/agents/`, which keeps the labels; its web tools are `search_web` and `read_url_content`. Codex has `web_search` when it is enabled (for example with `--search`) and no page reader of its own. On Antigravity and Codex the labels are not enforced: the read-only limit is the persona's text, so run the researcher on Claude Code or Gemini CLI where you can. The web tools can carry data out in a URL; keep the harness's per-domain fetch approval on where the project holds secrets. Claude copies list `Glob` and `Grep` for every persona; Claude Code 2.1.310 drops them when `Bash` is present (the shell searches instead) and keeps them otherwise, so the shell-less product-manager can still list and search files.
- **Unverified names.** The GitHub MCP server did not connect during the check, so `mcp__github` and `mcp_github_*` follow each harness's naming rule but were not observed resolving. Gemini was checked with its loader, not by starting an agent.
- **The Claude plugin route serves the source personas.** `claude --plugin-dir` loads `agents/` with its labels, so Claude Code refuses the personas that have `tools:`; install with `agent-brain pull` to use them.
- **Personas without `tools:`** (the upstream base personas: code-reviewer, test-engineer, security-auditor, web-performance-auditor) are unrestricted in every harness.

### The orchestrator is a session mode, not a persona

`/orchestrator` is a command plus the `orchestrator` skill, not a file in `agents/`. A persona is installed as a native subagent in `.claude/agents/`, `.gemini/agents/`, and `.pi/agents/`, so any agent could start an orchestrator as a subagent, and the orchestrator must never be one. Its workers are separate agents in Herdr tabs.

Workers record their prompts and compactions through hooks the orchestrator passes when it launches each one: Claude's `--settings` JSON and Pi's `-e` extension, both pointing at the installed skill's `scripts/`. Nothing is written to `.claude/settings.json`, `.pi/settings.json`, or any other harness settings. A session started any other way loads none of it. The record, which also says which pane is the orchestrator, lives in `.agent-brain/orchestrator.db` beside its SQLite sidecars and the Claude settings file; the orchestrator excludes that name with a wildcard in the repository's `.git/info/exclude` rather than `.gitignore`.

## Runtime checks versus documentation

A file being copied is not proof that a harness discovers it. Test entry-point discovery separately from a model choosing to use it. Supporting documents (`references/`, `templates/`, project `SOUL.md`) are read on demand through instructions/links, not automatically scanned as skills or personas. Installing another copy does not make them automatic context.

### Installed-loader checks on Freedo

| Resource | Test result | Qualification |
|---|---|---|
| Pi 0.87.1 project instructions | `DefaultResourceLoader.getAgentsFiles()` loaded root `AGENTS.md` | Available even in the untrusted sandbox test |
| Pi project skills | 32 brain skills loaded from `.agents/skills/`, plus the existing `lavish` skill | Real Pi config trusts Freedo; an isolated untrusted loader loaded zero project skills |
| Pi commands | `brain` and `brain-status` loaded from `.pi/prompts/` | Project trust required; both absent in the untrusted sandbox test |
| pi-herdr-agents 2.0.4 personas | Registered `subagents_list` logic found all 9 project personas in `.pi/agents/`, no diagnostics | Installed extension code executed with host import shims in `/tmp`; not a model/subagent execution test |
| Hermes 0.21.2 (`6636b0896c`) project instructions | `build_context_files_prompt(cwd=project, skip_soul=True)` loaded root `AGENTS.md`, organization, and project section | No need to copy AGENTS into `.hermes/` |
| Hermes project skills | Live discovery returned no project roots; isolated trusted configuration found `.agents/skills/` | **Live trust blocker**, not a missing-directory problem; trust was not changed |
| Codex CLI 0.157.1 skills | Native app-server `skills/list` returned all 32 brain skills from `.agents/skills/`, enabled, repo scope, no errors | Temporary `CODEX_HOME`; existing `lavish` also discovered; no model thread/turn created |
| Codex project instructions | Root `AGENTS.md` is its documented native context file; installed binary corroborates discovery precedence | Documentation/static evidence, not a context-injection execution test |
| Codex commands | Repo `.codex/prompts/` is **not** an automatic project command directory | These are staging files for optional user-controlled global installation; custom prompts are deprecated in favor of skills |
| Claude Code 2.1.283 skills, personas, commands | Native stream-JSON `initialize` returned all 32 brain skills, all 9 personas, `brain`, and `brain-status` | Project `.claude/` paths corroborated by installed implementation; hooks/MCP disabled for the probe, no user/model turn, no session persistence |
| Claude project instructions | Freedo's `CLAUDE.md` imports `@AGENTS.md` | Import exists and follows documented loading; initialization metadata does not expose loaded context text, so this is not an injection test |
| Gemini CLI | Not installed on the audit machine; official skill/subagent docs support the paths above | **Documentation only**, no runtime pass claimed; Freedo's `GEMINI.md` imports `@AGENTS.md` |
| Antigravity | No installed CLI found; no native loader test performed | **Unverified**; do not infer discovery from existing `commands/` files or copy more files as a workaround |
| Installed supporting references | All 90 installed skill reference links resolved in Freedo after migration; regression tests also cover root templates and nested Markdown links | Filesystem resolution test, not a claim that a model has read every reference |

Runtime checks used local loader/control APIs with no model calls. Sandbox trust was confined to temporary configuration; no real trust grants were made. Counts and versions are an audit snapshot, not a permanent contract. Static binary searches alone are insufficient: an initial inspection missed Codex's shared-directory support, which its actual `skills/list` response confirmed. The installer therefore does **not** add `.codex/skills/` copies.

Project instructions differ from skills: Pi, Codex, and Hermes can load root `AGENTS.md`; Freedo's Claude/Gemini entry files import it. Preserve those imports rather than copying its full content into each harness. Do not rely on Claude's rollout-gated AGENTS fallback in projects with a `CLAUDE.md`. A fresh installation without an import bridge must use `/brain` to explicitly read AGENTS (or add a reviewed native import); the installer does not silently replace existing context files.

### Repeating the Pi resource check

From a consuming repo, use the installed Pi SDK. Set `PI_ROOT` to its package directory (for example the directory under `npm root -g`), then run:

```bash
PI_ROOT="$(npm root -g)/@earendil-works/pi-coding-agent" node --input-type=module <<'JS'
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { DefaultResourceLoader, SettingsManager } = await import(pathToFileURL(join(process.env.PI_ROOT, 'dist/index.js')));
const cwd = process.cwd();
const agentDir = mkdtempSync(join(tmpdir(), 'brain-discovery-'));
try {
  const settingsManager = SettingsManager.create(cwd, agentDir);
  // In-memory sandbox permission only; never grant real project trust here.
  settingsManager.setProjectTrusted(true);
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noThemes: true });
  await loader.reload();
  console.log({
    skills: loader.getSkills().skills.map(s => s.filePath),
    prompts: loader.getPrompts().prompts.map(p => p.filePath),
    context: loader.getAgentsFiles().agentsFiles.map(f => f.path),
  });
} finally { rmSync(agentDir, { recursive: true, force: true }); }
JS
```

For Hermes, use its installed Python environment with its checkout on `PYTHONPATH`. `agent.skill_utils.get_project_skills_dirs()` tests live skill discovery; `get_untrusted_project_skills_root()` identifies a trust blocker. `agent.prompt_builder.build_context_files_prompt(cwd=project, skip_soul=True)` tests project-context loading. Print paths/counts, not configuration secrets or document contents. Do not change the real trust list to make a test pass.

### Repeating native Codex and Claude discovery

For Codex, run `codex app-server --stdio` with a temporary `CODEX_HOME` and analytics disabled (`-c analytics.enabled=false`). Send newline-delimited JSON-RPC over its stdin, waiting for each response:

```json
{"id":1,"method":"initialize","params":{"clientInfo":{"name":"brain-discovery","version":"1.0.0"},"capabilities":{"experimentalApi":true}}}
{"method":"initialized","params":{}}
{"id":2,"method":"skills/list","params":{"cwds":["/absolute/path/to/project"],"forceReload":true}}
```

Check `result.data[].skills` for paths, `scope: "repo"`, and `enabled: true`, plus an empty `errors` list. No `thread/start` or model turn is necessary. Terminate the server and remove the temporary home when done. Repository `.codex/prompts/` is not evidence of prompt discovery; see [Codex's deprecated custom prompts](https://developers.openai.com/codex/custom-prompts/) and [our Codex setup](codex-setup.md).

For Claude, start in the consuming repository:

```bash
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude --print \
  --input-format stream-json --output-format stream-json --verbose \
  --no-session-persistence --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --settings '{"disableAllHooks":true}'
```

Send this control message, keeping stdin open until its response:

```json
{"type":"control_request","request_id":"discovery-init","request":{"subtype":"initialize"}}
```

Inspect `control_response.response.response.commands` and `.agents`, then terminate. Do **not** send a user prompt: this is a metadata/discovery check, not an inference test. Do not publish the complete response, which can include account metadata. `claude agents` in 2.1.283 lists background sessions, not discovered persona definitions; `doctor` checks installation health, not document loading.

## Evidence checked during the Freedo audit

- Freedo's committed `.pi/skills/` and `.hermes/skills/` contained only the unrelated `lavish` skill, not copies of this brain. The installer must not interpret those folders as a request to duplicate all skills.
- Freedo's `.gemini/settings.json` configures MCP servers, not alternative skill search paths. `CLAUDE.md` and `GEMINI.md` both import the root `AGENTS.md`.
- Freedo's `.claude/settings.local.json` selects enabled MCP servers; it does not redirect skills. Pi's installed packages include pi-herdr-agents.
- The installed Hermes implementation defines `PROJECT_SKILLS_SUBDIRS` as `.hermes/skills` and `.agents/skills`. Discovery requires project trust and must not be disabled in configuration. Freedo was **not trusted at audit time**, so Hermes returned no project skill locations. Copying more files cannot fix a trust decision.
- If the user chooses to trust reviewed project skills, run `hermes skills trust /path/to/project`. Do not grant trust automatically.

Sources to recheck when harness versions change:

- [Pi skills](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/skills.md); installed Pi `docs/skills.md` confirms `.agents/skills/` support.
- [Hermes discovery implementation](https://github.com/NousResearch/hermes-agent/blob/main/agent/skill_utils.py): `PROJECT_SKILLS_SUBDIRS`, `get_project_skills_dirs`.
- [Gemini skills](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md) and [subagents](https://github.com/google-gemini/gemini-cli/blob/main/docs/core/subagents.md).
- [Claude skills](https://code.claude.com/docs/en/skills) and [subagents](https://code.claude.com/docs/en/sub-agents).
- [Codex skills](https://developers.openai.com/codex/skills).
- Installed pi-herdr-agents discovery: project `.pi/agents/`, then user and bundled definitions.

## Migration and guardrails

Only remove redundant copies previously recorded in `.agent-brain/install-state.json`. Leave unrelated or untracked third-party skills (such as `lavish`) and settings alone. A changed layout must pass fresh-install, existing-install migration, shared command path, idempotence, and unrelated-file preservation tests. Keep this document and the installer mapping in sync.
