---
description: Adopt one persona for this session, optionally named in the arguments, and declare persona, skills, tools, model, harness, and effort before working
argument-hint: [persona] [request]
---

Read `AGENTS.md`. If `$ARGUMENTS` starts with a persona name from `agents/`, adopt that persona; the rest is the request. Otherwise classify the request in `$ARGUMENTS` (or ask for it) and adopt exactly one persona from `agents/`.

Read the persona file. Load its skills (the `skills:` line, or the `Skills` line under its heading) from `skills/<name>/SKILL.md` as their triggers match, and its tools (the labels in the `Tools` line under its heading, or its `tools:`). Declare before any work:

```
Persona: <name>
Skills: <loaded now>
Tools: <in use>
Model: <the model you are running as>
Harness: <the tool running you>
Effort: <thinking effort>
```

Re-declare whenever you add a skill or tool. Every unit of work has a Linear ticket (`linear` M1, ticket anatomy) before it starts. Ensure the main agent's visible runtime name is `<ticket>-<slug> (<persona>)` with a worktree, or `<ticket> <scope> (<persona>)` without one. For long-running or out-of-persona work, or parallel hands, start subagents: show the plan (name, persona, scope, ticket, type), ensure each subagent's visible runtime name follows the same form with its own worktree and persona, and ask the user for its model, harness, and effort first, except a `code-reviewer` that `git-workflow-and-versioning` P17 sends to review (and each re-review restart), which starts on the `code-reviewer` entry in `models.json` at the project root (`AGENTS.md` says when). Give a subagent its persona and scope only; it loads its own skills and tools. Never hold two personalities.
