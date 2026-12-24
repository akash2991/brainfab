---
name: herdr-fanout
description: Fan a task out across parallel sub-agents, each in its own tab of the current Herdr workspace, then collect and synthesize their results. Use when work splits into independent parts that gain from running side by side — multi-file/multi-area review, several design approaches at once, parallel research, or a batch of similar edits. Builds on the `herdr` skill for CLI mechanics. Requires HERDR_ENV=1.
---

# herdr-fanout

Spin up several coding sub-agents at once, **one per tab in the current
workspace**, dispatch an independent slice of the work to each, then wait,
collect, and synthesize. This is the parallel-orchestration layer on top of the
base `herdr` skill: that skill defaults to a single sibling *pane* and avoids
making tabs; this skill deliberately chooses **tab-per-sub-agent** so each agent
gets a full-width terminal and the workspace's tab bar becomes your roster.

Read the `herdr` skill first for the CLI conventions, ID rules, status
semantics, and safety rules — they all apply here and are not repeated.

## Precondition

```bash
test "${HERDR_ENV:-}" = 1
```

If this fails, say you are not inside Herdr and stop.

## When to fan out (and when not to)

Fan out only when the work is genuinely **decomposable into independent
slices** — the whole point is parallelism, and a sub-agent starts cold with none
of your context.

Good fits:

- **Breadth review** — a different area/file/subsystem per agent.
- **Diverse approaches** — N agents each attempt the same problem from a
  different angle, then you compare (an MVP-first vs risk-first vs
  perf-first design panel).
- **Parallel research** — each agent investigates one question or source.
- **Batch edits** — the same mechanical change across many independent targets.

Do **not** fan out when the parts are tightly coupled or must happen in order,
when one slice's output is another's input (that's a pipeline, do it yourself or
sequentially), or when the coordination overhead clearly exceeds the work. Two
or three well-scoped agents usually beat eight thin ones — prefer fewer, each
with a real slice.

Decide the slices before spawning anything. Write them down as a roster: for
each, a **persona**, a **label** (the agent's visible runtime name,
`development-setup` DS2), a **self-contained brief** (a cold agent sees only
what you type), and **what it must return**.

## Spawn one sub-agent per tab

For each slice, create a tab in the *current* workspace and read the pane id
straight from the response — `result.root_pane.pane_id`:

```bash
out=$(herdr tab create --workspace "$HERDR_WORKSPACE_ID" \
      --cwd "$PWD" --label "PROJ-42 auth review (code-reviewer)" --no-focus)
pane=$(printf '%s' "$out" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["root_pane"]["pane_id"])')
```

- **`--no-focus`** always, so the user's focus stays in your pane. The tab bar
  still shows the new tab.
- **`--label`** every tab with the agent's visible runtime name
  (`development-setup` DS2). The labels are your at-a-glance dashboard.
- **`--cwd "$PWD"`** shares this checkout, for read-only slices only. Every
  agent that writes gets its own worktree, `--cwd` set to it, and a name built
  from its basename (`development-setup` DS1, DS2).

If first-party brainfab tracing is enabled for Pi/Claude, start through the exact-lineage helper rather than assuming the daemon inherits your environment:

```bash
node "$HOME/.cache/brainfab/bootstrap/brainfab-trace.cjs" launch \
  --pane "$pane" --harness claude --name "<herdr-agent-name>" \
  --cwd "$PWD" --model "<approved-model-id>" --effort "<approved-effort>" \
  --persona "<adopted-persona>" --ticket "<established-ticket-id>"
```

In Claude, also pass `--actor <current-hook-actor>` using the exact capability supplied to this actor by its hook context. Do not reuse a parent's actor. Pi may use its bound tool environment. For an explicit subprocess rather than a pane, use `brainfab-trace.cjs exec --actor <current-hook-actor> --harness pi|claude -- <native-args>`. Arbitrary Bash commands are not rewritten and do not automatically establish child lineage.

`--name` is the legal Herdr agent handle (for example `proj-42-auth`), not the persona-bearing visible tab label. Keep the visible label separate using the tab-label operation described below; the tracing helper has no extra label flag.

The pane must be yours, at an idle shell, with that exact cwd. Omit persona/ticket options until they are established; never pass secrets or task bodies as context. The helper binds an exact native session ID before startup and supplies supported native adapter arguments, including for older worktree bases. Its acknowledgement is not proof of Langfuse ingestion. If startup is unconfirmed, inspect the existing pane; do not blindly launch a second agent. For stock Pi `subagent` calls, old-base worktree discovery requires the explicitly installed project-gated bootstrap. Other harness kinds remain uninstrumented; do not claim a shared tree for them.

If the traced helper already started the agent, only send its brief; do not start a second process in that pane. Otherwise start an agent in that pane and **fire the brief without `--wait`**, so you
can launch the next slice while this one works. **Address the agent by its pane
id**, not a custom name:

```bash
herdr agent start "proj-42-auth" --kind claude --pane "$pane"   # returns when ready
herdr agent prompt "$pane" "<the self-contained brief for this slice>"
```

- **Target by pane id.** A name set at `agent start` is cleared when the agent
  re-registers during init (Claude does this), so a later `agent prompt <name>`
  fails with `agent_not_found`. The pane id is the stable handle. The name arg
  is required and must be a legal Herdr agent name, `[a-z][a-z0-9_-]{0,31}` (a
  pane id such as `w1:p2` is not) and unique among live agents on the Herdr
  server, across workspaces, so derive it from the ticket and the slice
  (`proj-42-auth`), add a round number for a second fan-out on the same ticket
  (`proj-42-auth-2`), and check `herdr agent list` first. The tab label, not the
  agent name, carries the visible runtime name.
- `agent start` returns once Herdr detects the agent ready for input. Omitting
  `--wait` on `agent prompt` submits the task and returns; you collect later. Use
  the `--kind` matching the requested agent (`claude`, `codex`, `pi`, `gemini`,
  `opencode`, …; run `herdr agent` for the list). For genuine independence on a
  review, pick a *different* kind/model per tab.
- **Don't put a self-terminating instruction in a brief** ("…and exit", "quit") —
  the agent quits and its tab vanishes before you can read it.

Keep a table as you go — `{label, tab_id, pane_id}` — parsed from each response,
never guessed, and check each label with `herdr tab get <tab_id>`: they are the
agents' visible names.

## Dispatch briefs that survive cold context

Each sub-agent has none of your conversation. A one-line instruction gets
one-line-quality work. Every brief starts with the persona to adopt, the same
one the tab label shows: `/brainfab <persona>` in a harness whose project install
carries brainfab command (Claude, Gemini, Pi), otherwise "Read
`.agents/agents/<persona>.md`, adopt it, and declare before working", as for
Codex, whose prompts are a manual global install. It then
states: the exact files/paths and how to see them; what the slice is and the
properties that must hold; what it may **not** do (e.g. "do not modify files");
and the exact **return shape** you'll collect (ranked findings with file:line,
or a decision with rationale). Tell each agent to end with a clear,
self-contained summary — that final message is what you read back.

## Wait, collect, synthesize

After firing every brief, loop over your roster (by pane id) and wait each agent
to a settled state, then read its result:

```bash
herdr agent wait "$pane" --timeout 300000
herdr pane read "$pane" --source visible --lines 60      # see the read note below
```

- `agent wait` with no `--until` settles on `idle`/`done`/`blocked` — the same
  states `agent prompt --wait` uses. Loop over the whole roster; the waits are
  independent, so the total wall-clock is the slowest agent, not the sum.
- **Reading TUI agents:** Claude/Codex render on the terminal's *alternate
  screen*, so `--source recent-unwrapped` (scrollback) comes back **blank**. Use
  `--source visible` for the current screen. For a summary longer than one
  screen, don't scrape — tell each agent (in its brief) to write its full result
  to a temp Markdown file and reply with the path, then read the files. For a
  structured collect this file approach is the more reliable default.
- A `blocked` agent is asking for input or hit a permission prompt — inspect with
  `herdr agent get "$pane"` / `herdr pane read "$pane" --source visible`, then
  answer it (`herdr agent prompt "$pane" "<answer>"`) or note it and move on.
- A timeout is not a failure by itself — read the agent and decide.
- Then **synthesize yourself**: merge and de-duplicate across sub-agents,
  reconcile disagreements by going to the source rather than averaging, and
  treat every sub-agent claim as a claim to verify before you relay it. A result
  from an independent cold agent is input, not a verdict.

## Cleanup

You created these tabs, so you may close them — but only after you've read every
transcript, and prefer to leave them for the user to inspect unless they asked
for a clean workspace. When you do clean up, close only tabs from your roster:

```bash
herdr tab close "$tab_id"
```

Never close tabs, panes, or workspaces you did not create. Report the roster
(labels + tab ids) so the user can open any of them.

## Cost and honesty

Each tab is a full agent with its own token spend and its own tab on screen —
fan out where parallel independent work genuinely pays for the overhead, not by
reflex. If you spawned N and only some finished, say so plainly and report what
you actually collected.
