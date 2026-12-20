# pi Setup

[pi](https://github.com/badlogic/pi-mono) reads `AGENTS.md` from the project root, skills from `.agents/skills/` (already installed with the brain; also `~/.agents/skills/`), and prompt templates from `.pi/prompts/` (or `~/.pi/agent/prompts/`). A prompt template is a Markdown file whose name is the slash command; `$@` is replaced by the arguments. Do not copy skills into `.pi/skills/`.

## Install into a project

Run from the consuming project's root:

```bash
npx --yes --package=github:akash2991/brainfab#main agent-brain pull
```

This installs the complete brain, including full personas in `.pi/agents/`, full skills in `.agents/skills/`, and commands in `.pi/prompts/`. Rerun to update, or add `--dry-run` to preview. See [Pull installation](pull-install.md) for prerequisites, pinning, and update behavior.

Review the installed resources before granting project trust. Start a new pi session or run `/reload` after updating skills and prompts. Then in the project:

```
/brain backend-engineer fix the login timeout
/brain-status
/orchestrator
```

## Subagent names

pi-herdr-agents tells the model to name each child `<task>-<role>[-n]` from a fixed list of roles. The brain's naming rule, `development-setup` DS2, takes precedence. Pi's subagent name is free text, so the name is passed as given.

## Automatic Langfuse tracing

Opt in when importing the brain into each consuming repository:

```bash
npx --yes --package=github:akash2991/brainfab#main agent-brain pull --langfuse
```

This registers a first-party Pi extension and Claude Code hooks for Langfuse tracing. It requires both CLIs, the pinned SDK dependencies installed by the flag, per-developer credentials, and project approval. Without the flag, a pull does not opt into Langfuse export. It still registers Pi and three other [factory telemetry adapters](../runtime/telemetry/README.md): subsequent delivered hook events record metadata locally. Pi factory telemetry supports plain Node.js 22+ and skips recording on standalone/Bun Pi. The onboarding Node writer probe does not verify native Pi delivery. See the telemetry guide for the store path and `AGENT_BRAIN_TELEMETRY=off`.

See [Langfuse setup](langfuse-setup.md) for the single shared installation contract, credential configuration, privacy/disable controls, verification, and upstream limitations. Pi's private credential file is not automatically shared with Claude.

## MCP

pi's MCP adapter reads the project `.mcp.json`; Linear needs `"auth": "oauth"` there. See [references/tool-auth.md](../references/tool-auth.md).
