# Brainfab

Brainfab is one engineer's software factory for coding agents: personas, skills, conventions, and the way of working that every project it is installed in follows. It began as a fork of [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) and keeps its skills, adding more personas, more skills, and the conventions.

```
you ──▶ /brainfab [persona] [request]   the main agent adopts one persona, declares
                                        persona · skills · tools · model · harness · effort,
                                        and starts subagents for long-running work
you ──▶ /brainfab-status                who is running what, on which model
you ──▶ /orchestrator [request]         optional: one agent that never works itself and hands
                                        each request to a new, resumed, or running worker tab
```

## What is here

| Path | What |
|---|---|
| `AGENTS.md` · `CLAUDE.md` | how to work on this repository; `CLAUDE.md` only points at `AGENTS.md` |
| `project/` | files copied as they are to a project's root: `AGENTS.md`, the organization every agent runs under, with the installed skills and personas filled in by the build; `SOUL.md`, how every agent carries itself |
| `agents/` | personas: root, product manager, backend, web, and mobile engineers, scout, researcher, the reviewers |
| `skills/` | the flat skill dump, including the convention skills, each a table of rules with ids, none overridable; `manifest.json` names the ones in brainfab |
| `references/` | ticket anatomy, commit and PR anatomy, review guidelines, the development loop, the documentation map, context scope, the upstream checklists |
| `templates/` | the documents a project fills in: ARCHITECTURE, PRD, HLD, LLD, DOMAIN, ADR, DEVELOPMENT, DEPLOYMENT, CHANGELOG, LEARNINGS |
| `docs/` | skill and persona anatomies, per-tool setup guides |
| `evals/` | trigger and routing evals for every skill |

## Install

In the repository that should use brainfab (Node.js 22.15+, npm, Git):

```bash
npx brainfab pull
```

That installs the skills, personas, references, templates, project instructions, and the `/brainfab` commands. Run it again to update, with `--dry-run` to preview; `npx brainfab status` shows the installed version. Brainfab's own files are replaced on every pull; only the `## This project` section of your `AGENTS.md` is kept. There are no backups: review and revert with Git.

<!-- FAC-102: the migration note names the old folder and command so readers recognize them. -->
An install made before brainfab 7.0.0 (with an `.agent-brain/` folder and the `agent-brain` command) moves to `.brainfab/` on its next pull; restart the agent sessions in that project afterwards; if Langfuse tracing was on, run `npx brainfab pull --langfuse` once on each machine; and if you put `.agent-brain/guard/bin` on `PATH`, change it to `.brainfab/guard/bin`. Details, version pinning, and installing from a checkout: [Pull installation](docs/pull-install.md). Then start a session with `/brainfab`; host notes are in [pi setup](docs/pi-setup.md) and [Codex setup](docs/codex-setup.md).

## Change it

- New skill: `skills/<name>/SKILL.md` per [docs/skill-anatomy.md](docs/skill-anatomy.md), an eval case in `evals/cases/`, a line in `manifest.json`. A skill copied from elsewhere may keep its shape until it is refactored after its eval.
- New persona: `agents/<name>.md` per [docs/persona-anatomy.md](docs/persona-anatomy.md), a line in `manifest.json` and in `project/AGENTS.md`.
- Checks: `node scripts/validate-skills.js`, `validate-agents.js`, `validate-reference-links.js`, `validate-commands.js`, `run-evals.js --min-rank1 95`, and `node --test scripts/brainfab-pull-test.js`.
- Assemble a bundle for inspection: `node scripts/build-brainfab.js` → `build/`. Consumers use the pull command instead of copying that output.

`Goal.md` and `User.md` are the owner's requirements and are never edited by agents.

## Credits

The skill format, most engineering skills, the shared checklists, the slash commands, and the eval framework are from [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills), MIT licensed under the original copyright; see [LICENSE](LICENSE).
