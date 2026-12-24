# Orchestrator

Orchestrator is a tab in the normal brainfab shell: `/#/<factory>/orchestrator` (`/#/all/orchestrator` for every factory). The old `/orchestrator.html` URL forwards to it. It shows the orchestrator conversation as written: every prompt and every reply with its real text, as soon as the harness writes it to the transcript. Rows are newest first: **ID, Prompt, Status, Response, Intent ID**.

## Where the conversation comes from

`lib/orchestrator.js` reads the orchestrator's own transcripts. The sources are every orchestrator session of the project:

- the parent the local manifest names (`parent`),
- the session `.agent-brain/orchestrator.db` names as owner now,
- any Pi or Claude Code session in the project that claimed ownership: a tool call that is exactly `node <orchestrator.js> start` on this project's own database and succeeded. A `start` aimed at another database (`--db`, `ORCHESTRATOR_DB`) or directory, a failed one, or one quoted inside another command claims nothing.

A later orchestrator session is picked up the same way, with no code or config change. Pi transcripts live in `~/.pi/agent/sessions/--<root>--/`, Claude Code transcripts in `~/.claude/projects/<root>/`. Every record must name its own session and a directory inside the project; a transcript with a foreign record is refused and reported as a gap, without affecting the others. To find the claims, the transcripts in the project root's own Pi and Claude Code folders that are owned by you are scanned once for the `start` command; workers that run in their own worktrees live in other folders and are never opened, and only a session that claimed ownership is shown.

Messages typed while the orchestrator is busy (Claude Code stores them as queued commands) are shown like any other prompt. What the person typed is shown without the wrapper text the harness adds: Claude Code slash commands show as `/name args` and Pi skill commands as `/skill:name args`, pasted blocks show their content, system reminders and expanded skill bodies are dropped. Pi prompt templates (such as `/orchestrator` in Pi) are stored already expanded with no marker, so they show as the expanded text. Tool calls, tool results, thinking and subagent records are not prompts. Replies follow the transcript's parent-entry chain to the nearest prompt.

Each prompt has a kind: **owner** (typed by the person), **scheduled** (a scheduled check, such as the orchestrator's ten-minute status check) or **notification** (a task or cross-session notification). By default each run of automatic prompts between two owner prompts collapses into one row ("3 scheduled checks · 1 notification") that can be expanded. **Show** switches to your prompts only or every prompt. Search covers every prompt's full text and its ID.

Known credential shapes (private keys, bearer tokens, `sk-…`, `ghp_…`, `lin_api_…`, AWS and Google keys, JWTs, `password: …` values) are masked where they appear, as `[masked]`; the rest of the message is shown.

## Running it

Start the console with `FACTORY_PRIVATE_PARENT` set to the absolute path of the project's local manifest (an owner-only `0600` file outside Git, in an owner-only `0700` folder reached without a symlink, so decisions can be stored beside it; if the folder is not, every prompt is still shown, the decision controls are replaced by the reason, and the page names it). Each problem reading the conversation is shown on the page as its own line. The manifest names `root` and `parent`, and may carry intent metadata: `topics`, `routes`, `turns[<entry>].topics`, `turns[<entry>].dispatches`, `workerLabels`, `outcomes`. The page subscribes to `/api/orchestrator/changes`, which watches every source transcript and the orchestrator's state folder and sends invalidations only; a new prompt or reply appears without a reload, and a new orchestrator session taking over reconnects the stream to the new set of transcripts.

The prompt API is loopback-only: `server.js` refuses non-loopback peers, foreign Host values, forwarding headers, foreign `Origin` and cross-site fetches. Keep the console off public deployments, reverse proxies and tunnels.

## References and updates

| Record | Full reference | Shorthand |
|---|---|---|
| Prompt | `BF:<session UUID>:<entry ID>` | `prompt:<entry ID>` |
| Intent | `BF:<parent UUID>:I:<intent key>` | `intent:<intent key>` |
| Worker | `BF:<parent UUID>:S:<session number>` | `S<number>` |

Say **"Update on <reference>"**. From the console checkout the orchestrator runs `node console/bin/prompt.js lookup '<reference>'`, which reads `GET /api/orchestrator/lookup?ref=<reference>` on port 4517. Unknown is not complete, and no verified assignment is not proof of no dispatch.

## Decisions and archiving

Status starts at **Not assessed**. **Not resolved** means a human explicitly chose "I think not resolved". The two resolved states name the reporting role. A reply, merged PR or closed ticket never creates a decision.

- Human: open a row's Status control and choose **Resolved**, **I think not resolved**, **Archive** or **Restore**. The write is a same-origin JSON POST on the loopback port; the actor is always recorded as human by the server.
- Agent: after verifying a prompt's whole goal, run `node console/bin/prompt.js resolve-agent '<full prompt ID>'` with the same `FACTORY_PRIVATE_PARENT`. A human decision takes precedence over a later agent mark. Concurrent changes need a refresh before retrying.

Decisions live only in `<manifest>.state/state.sqlite` (`0700` directory, `0600` file), with an append-only history. No prompt text is copied into it, and no action deletes a prompt, closes a tab, resolves a session or changes a ticket.
