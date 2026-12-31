# Console

The megafactory's page: one place to see every factory's output, bottleneck, employees and cost.

A **factory** is a project that runs under brainfab. The **megafactory** is this repository: it pulls from every factory registered with it and adds them up. Brainfab is itself a factory and is registered like any other, with `--brainfab`.

The console is source-only. It is never installed into a project, it holds no state of its own, and it changes nothing it reads.

## Run it

```bash
node console/bin/console.js register ~/code/my-project      # once per factory
node console/bin/console.js serve                           # http://localhost:4517
```

Node 22.5 or newer; no dependencies. Inside Sheprd, open it beside the terminals with `sheprd browser open http://localhost:4517`.

| Command | Does |
|---|---|
| `register <path> [--name N] [--repo owner/name] [--linear-team KEY] [--linear-key-from FILE] [--brainfab]` | adds or replaces a factory; what is not given is read from the checkout (GitHub repository from `origin`, Linear team from `.env`) |
| `unregister <id\|path>` | removes it |
| `list` | the registered factories |
| `snapshot` | prints what the page shows, as JSON |
| `serve [--port N]` | serves the page on localhost only |

The registry is `~/.config/brainfab/console/factories.json` (`CONSOLE_HOME` moves it). It holds paths and names, never a credential.

## Where each number comes from

| Shown | Source | Read with |
|---|---|---|
| Agents, their state, tab and persona | the Herdr daemon | `herdr agent list`, `herdr tab list`; an agent belongs to the factory whose checkout or worktree it runs in |
| Pull requests, landed counts, open-to-merge time | GitHub | `gh pr list` |
| Tickets by state, blocked, time in each state, the bottleneck | Linear | the GraphQL API, with `LINEAR_API_KEY` read from the factory's `.env` (or `--linear-key-from`) at collection time |
| Cost, calls and tokens by day, model, persona and ticket | each session's own transcript, for the sessions factory telemetry recorded | Claude Code's `~/.claude/projects/*/<session>.jsonl` and its subagents' files, Pi's `~/.pi/agent/sessions/*/*_<session>.jsonl`; only token counts and the model are read. Claude calls are priced from `lib/prices.json` (list prices), Pi's from its own recorded cost; a model without a price is counted as unpriced |
| Sessions, routing decisions, and which session delegated which | the factory's `.brainfab/orchestrator.db` | `node:sqlite`, read-only |
| Work: waits on a person, prompts, commits, pushes, PRs, test runs, failures, which agent started which | Factory telemetry, written by each harness's hooks (`runtime/telemetry/`) | `runtime/telemetry/read.cjs` over `~/.local/state/brainfab/telemetry/` |

A source that fails is named at the foot of the page; its numbers show as `–`, never as zero. Spend covers only sessions the telemetry hooks recorded: a factory without them shows none, and the page says which.

**Needs you** is a reviewed owner-action list, not a review queue. A local `owner-actions.json` array beside `factories.json` records `factory`, `decision` (deduplication key within the factory), `ticket`, `url`, `updatedAt` (exact Linear revision) and `action` (the owner-only question or task). Include no private prompts, credentials or routine engineering work. Only still-blocked, matching ticket revisions appear; review changed evidence before renewing an entry. Missing, unreadable or unreviewed evidence produces no verified requests. The list is not an exhaustive detector of decisions.

**Where the time went** adds up, per state, the hours each recently updated ticket sat there in the last 7 days. The state with the most hours is marked as the bottleneck. Only the 60 most recently updated tickets per factory are counted.

## Layout

```
bin/console.js      the CLI
server.js           /api/snapshot (cached 30 s), the orchestrator and artifact routes, and the static page; loopback peers and Host only
lib/registry.js     the registered factories
lib/snapshot.js     builds the snapshot and the "needs you" list
lib/collect/        one read-only collector per source
public/             the page: plain HTML, CSS and JavaScript, no build step
test/               node --test console/test/*-test.js
```

## Not here yet

Control (starting, messaging or stopping an agent from the page), scorers, and the learnings inbox. The only thing the page writes is the owner's prompt decisions (`ORCHESTRATOR.md`).
