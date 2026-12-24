# Using brainfab with Codex

This repository is also a [Codex plugin](https://developers.openai.com/codex/plugins/build). The same root-level `skills/` directory used by Claude Code is consumed by Codex, so no files are copied or duplicated.

## Install

```bash
codex plugin marketplace add akash2991/brainfab
codex plugin add brainfab@brainfab
```

> Requires Codex CLI v0.122 or later. On older releases the command was `codex marketplace add`. See the [Codex CLI docs](https://developers.openai.com/codex/cli).

The first command registers this repository as the `brainfab` marketplace. The second command installs and enables the `brainfab` plugin from that marketplace. Start a new Codex session after installation so the skills are discovered.

Local clones work too:

```bash
codex plugin marketplace add /path/to/your/clone
codex plugin add brainfab@brainfab
```

## Usage

After install, invoke a skill in Codex chat with `@` (e.g. `@spec-driven-development`) or just describe the task and let Codex pick the right skill. The skills under `skills/` are available.

[Codex uses progressive disclosure](https://developers.openai.com/codex/skills): it starts with each skill's `name` and `description`, chooses skills on demand, then loads the full `SKILL.md` only when selected. Do not also paste `using-brainfab/SKILL.md` into `AGENTS.md`, a system prompt, or other always-on context: that stacks the pack's meta-router on Codex's native router and adds unnecessary routing work. The meta-skill can remain installed with the pack; the warning is specifically against preloading its full instructions.

## How it works

- `.codex-plugin/plugin.json` — Codex plugin manifest at the repo root. Points `skills` at `./skills/` and provides the metadata required by Codex.
- `.agents/plugins/marketplace.json` — marketplace entry declaring the repo root (`./`) as the plugin source.
- `skills/<name>/SKILL.md` — unchanged. Codex and Claude Code share the same `name` + `description` frontmatter format, so one file serves both platforms.

Slash commands in `.claude/commands/` and personas in `agents/` stay Claude Code-specific. The `SessionStart` script under `hooks/` is a standalone helper for hosts without native skill routing and is not wired by either plugin. On Codex, invoke the underlying skill directly instead of the slash command (e.g. `@spec-driven-development` instead of `/spec`).

## Install brainfab into a project

Codex reads `AGENTS.md` from the project root, skills from `.agents/skills/`, and custom prompts from `~/.codex/prompts/` only (prompts are not read from the repository). Brainfab's `/brainfab`, `/brainfab-status`, and `/orchestrator` prompts ship in `.codex/prompts/` in the same format Codex expects (`description` and `argument-hint` front matter, `$ARGUMENTS` for the arguments); copy them into the home directory.

From the consuming project's root:

```bash
npx --yes --package=github:akash2991/brainfab#main brainfab pull
```

The pull installs full personas in `.agents/agents/`, full skills in `.agents/skills/`, and the complete brainfab and references. Rerun to update, or add `--dry-run` to preview. See [Pull installation](pull-install.md) for prerequisites, pinning, and update behavior.

The pull also registers [local factory telemetry](../runtime/telemetry/README.md) in `.codex/hooks.json`. Review those commands and trust the hooks in Codex if you want events recorded; the installer does not grant trust. The launcher verifies the runtime digests carried in the approved command before reading hook input; the turn directory can locate files but cannot authorize them. Pinned hooks omit optional Herdr label lookup rather than resolving a helper from the checkout, `PATH`, or a path override. Rerun `pull` to replace any older unpinned command, then review and approve the updated hook in Codex. The launcher needs a POSIX-compatible **Codex session shell**. It does not support PowerShell as the session shell, even if `sh` is installed. `brainfab onboard codex` checks installed bytes before writing settings. Its local probe uses a trusted system `/bin/sh` and helpers, the CLI's Node executable, and a minimal environment. It fails closed if those tools cannot be established, and does not test the native session shell. Codex 0.172.0 reads a linked worktree's hook declaration from the corresponding `.codex` layer in the main checkout. Review and approve the declaration there, and install its matching runtime in the worktree. Onboarding warns if that declaration is missing, different, or unreadable; it never edits the main checkout or approves hooks. `brainfab onboard codex --check` reads historical delivery without executing target code. A Git-root match also needs an in-scope session directory; neither a root-only record nor Codex tool cwd can establish delivery.

The installer never writes outside the project. To enable Codex's global custom prompts, explicitly copy the installed local prompts after reviewing them:

```bash
mkdir -p ~/.codex/prompts
cp -n .codex/prompts/brainfab*.md .codex/prompts/orchestrator.md ~/.codex/prompts/
```

`cp -n` preserves existing global prompts. Compare and update them manually if you already have older versions. Restart Codex after installation.

Then in the project:

```
/prompts:brainfab backend-engineer fix the login timeout
/prompts:brainfab-status
```

Codex runs subagents itself; the prompts only tell the main agent to show the plan and ask for each subagent's model, harness, and effort before starting one. MCP servers for Linear and GitHub go in `~/.codex/config.toml`; see [references/tool-auth.md](../references/tool-auth.md).
