# brainfab

This repository is where brainfab is built: the personas in `agents/`, the skills in `skills/`, the conventions as skills with rule ids, the shared references in `references/`, the document templates in `templates/`, and the checks and evals that keep them honest. Agents working here maintain those assets. They do not run under the organization brainfab ships; that is `project/AGENTS.md`, and its way of working and coding conventions are not rules for this repository.

For owner-facing progress and final replies in this repository, follow only [Owner-facing updates](project/AGENTS.md#owner-facing-updates) from the project instructions; the rest of that file does not govern this repository.

## Project structure

```
AGENTS.md        this file: how to work on the repository
CLAUDE.md        points here
project/         files copied as they are to a project's root: AGENTS.md (the organization; the build fills in the installed skills and personas), SOUL.md, .env.example, models.json
models.json      the models for this repository's double-pass review and artifact sync, and its artifact map
agents/          personas, one file per role (docs/persona-anatomy.md)
skills/          the flat skill dump (docs/skill-anatomy.md)
references/      shared checklists and the way-of-working contracts
templates/       documents a project fills in under docs/: ARCHITECTURE, PRD, HLD, LLD, LEARNINGS, ...
manifest.json    which skills and personas make up brainfab
package.json     brainfab's version (`version`) and the list of what a project receives (`files`)
CHANGELOG.md     one section per brainfab version, newest first
scripts/         validators, the eval runner, and build-brainfab.js
infra/           source-only, never installed: dev-machines/ (Terraform, scripts, and policy for the EC2 machines developers work on)
console/         source-only, never installed: the megafactory's page over every registered factory (console/README.md)
.claude/commands/ .gemini/commands/ commands/ .pi/prompts/   slash commands: /brainfab, /brainfab-status, /orchestrator (plus the upstream set in the first three)
evals/           trigger and routing evals; every skill needs a case
docs/            anatomies and per-tool setup guides
```

## Commands

| Purpose | Command |
|---|---|
| Skill anatomy | `node scripts/validate-skills.js` |
| Persona anatomy and manifest | `node scripts/validate-agents.js` |
| Reference links | `node scripts/validate-reference-links.js` |
| Command parity across tools | `node scripts/validate-commands.js` |
| Models and the artifact map are config, never prose | `node scripts/validate-models.js` |
| brainfab is the only name for the product (exceptions listed in the script) | `node scripts/validate-names.js` |
| Artifacts due for a sync on this branch (`documentation` W12) | `node skills/documentation/scripts/artifact-sync.js due` |
| Trigger and routing evals | `node scripts/run-evals.js --min-rank1 80` |
| Brainfab version and changelog | `node scripts/validate-changelog.js --base origin/main` |
| Assemble brainfab from `manifest.json` | `node scripts/build-brainfab.js` → `build/` |
| Register and prove the telemetry hooks for an agent harness (`runtime/telemetry/README.md`) | `node scripts/brainfab.js onboard [<harness>]` |
| Console (the megafactory's page) | `node console/bin/console.js serve`; tests: `node --test console/test/*-test.js` |
| Flow map (which flows are code, agent, or mixed): edit `docs/flow-map.json`, then | `node scripts/build-flow-map.js` → `docs/flow-map.html` |

When gathering context from a document that describes code, check this checkout first: `node skills/documentation/scripts/artifact-sync.js context --path <document>`. Follow `references/context-scope.md` for changed sources or unknown coverage. `due` plans background work against the pushed branch; it is not a freshness check for the document you are reading.

## The interactive flow map is maintained

`docs/flow-map.json` is the source: one entry per flow, each step classified as deterministic, judgment or human, with the script that runs it named when one exists. `docs/flow-map.html` is generated from it by `node scripts/build-flow-map.js` and is the page people read. Whenever a flow changes (a skill's procedure, a rule that becomes or stops being a script, a new script or hook, a step that moves between agent and code), update `docs/flow-map.json` in the same change, rebuild the HTML, and commit both. Never edit the HTML by hand. CI runs `node scripts/build-flow-map.js --check`, so a stale page fails the build. `docs/flow-map.json` is an artifact in `models.json`: when an agent finishes, the artifact sync (`documentation` W12) opens a PR that brings it up to date if the change did not.

## Versioning and changelog

Brainfab has one version: `version` in `package.json`, semver `X.Y.Z`. It is what a project's `.brainfab/install-state.json` records and what `brainfab status` compares, so a project can see how far behind it is and read what changed. `plugin.json` and the `0.6.x` tags are the upstream plugin's version, not brainfab's.

Every change to something a project receives (anything `package.json` `files` lists) moves the version one step and adds that version's section to `CHANGELOG.md`, in the same PR. A change to nothing a project receives (docs, evals, validators, `infra/`) needs neither.

| Step | When | Examples |
|---|---|---|
| Major | a project must act after pulling, or something it relied on is gone | a skill, persona, or rule removed or renumbered; the installed layout moved; a `pull` flag removed or its meaning changed |
| Minor | something is added and nothing a project relied on changes | a new skill, persona, rule, command, template, or `brainfab` option |
| Patch | the same things, working better | rewording, a fixed script, a corrected reference |

A changelog section is `## X.Y.Z - YYYY-MM-DD`, then entries under `### Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, or `Security`. An entry is `- <ticket> — <what changed, for an agent or a person in a project>`: name the skill, rule id, or command, and for a major say what the project must do. Released sections are not rewritten.

`node scripts/validate-changelog.js --base origin/main` enforces this, and CI runs it on every PR: the step, the section, and that the changelog is append-only: untouched when the version does not step, and exactly one new section above `main`'s, which stay as they are, when it does. When `main` moves to the version a branch claimed, or past the one it is on, merge `main` and step again. After the merge, the merging agent tags the merge commit so a project can pin it: `git tag brainfab-vX.Y.Z <merge-commit> && git push origin brainfab-vX.Y.Z`.

## Mandatory double-pass PR review

This gate applies to the brainfab repository itself, not automatically to projects consuming it. Changes here can propagate to every repository that installs or updates from brainfab, so every change—including documentation and instruction changes—must follow this workflow:

1. **Raise the PR.** The authoring agent opens a PR with the changes and verification evidence.
2. **Two independent review passes.** Two separate, fresh agent instances review the same PR revision independently: one for each entry under `independent` in [models.json](models.json), on its harness, model, and effort. Neither reviewer is the author, and neither receives the other's findings before submitting its own. Each submits its findings on the PR, including an explicit no-findings result when applicable.
3. **Third-agent synthesis.** A separate agent on the `synthesis` entry in [models.json](models.json) examines the original PR and both submitted reviews, reconciles conflicting findings, and posts a combined assessment and required fixes on the PR. It does not substitute for either independent pass.
4. **Resolve before merge.** Address the required fixes and record their disposition and verification on the PR. Reviews and synthesis must cover the final revision; changed content must receive the applicable review passes and synthesis before merge.

This is mandatory, including for changes already in progress. Local checks or a single review do not satisfy it. Launch each agent with the exact model identifier from `models.json`, authenticated; if a model there is unavailable or its identifier is unclear, stop at that gate and ask the user rather than substitute another model or claim completion. The models are always the latest available: when a newer one ships, change `models.json` (and `project/models.json` for projects) in its own PR, never the prose here; `node scripts/validate-models.js` flags configured model names and common GPT, Claude and Gemini spellings in either AGENTS.md. Each model family runs on one harness, named in the entry's `harness`: Codex models on `pi`, Claude models on `claude` (Claude Code), Gemini models on `agy` (Antigravity; use an id listed by `agy models` that ends in the configured effort), each with that CLI's exact model id and effort. The `artifact-sync` entry runs on `pi`, `claude`, or `agy`, the harnesses its runner starts. A PR that changes `models.json` is reviewed on the base branch's configuration, unless the owner explicitly approves reviewing it on the proposed one; record that approval on the PR. Do not merge until both independent passes and the third-agent synthesis are complete, except for a pass the owner skips (below).

**Exception: artifact PRs.** A PR opened by the artifact sync (`documentation` W12) skips the two passes and the synthesis only when it is merged with `node skills/documentation/scripts/artifact-sync.js merge --pr <number>`, run in the clone whose sync published it. That command checks the PR's own base and head commits: the same repository, the head branch `<base>-artifacts`, the head commit the sync recorded as published, and changes to the flow map only (`docs/flow-map.json` and `docs/flow-map.html`). It runs `node scripts/build-flow-map.js --check` in a fresh worktree at that head, refuses if GitHub reports any check that is not green, confirms the base and head again, and merges exactly that head. Any other artifact, a Markdown or HTML page or `models.json` included, means the full gate applies. The exemption covers review only, and the code PR it merges into keeps its own final-revision rule.

**Exception: a pass the owner skips.** An `independent` entry in [models.json](models.json) that carries `skipped` is not run and blocks nothing. The skip is the owner's standing decision: `by` is `owner`, `on` is the date of the decision, and `quote` is their words, verbatim. It applies to every PR and every commit until the owner says otherwise, and needs no new permission per PR or commit. From the moment the owner says otherwise, the pass runs again, on the PR that removes the field too. A skip covers the model the owner named: an entry that replaces it with another model family drops the field. Only the owner's own words add, change, or remove a skip, in a PR that quotes them, and at most one independent entry is skipped (`node scripts/validate-models.js` enforces the shape), so one independent pass always runs. Every PR it applies to records "`<label>` review skipped by owner" with the quote and date; never that the pass ran, passed, or approved. The other independent pass, the synthesis (which then examines the one review), the final-revision rule, and every other check still apply.

## Conventions for this repository

- **Single source of truth comes first.** Edit each skill, persona, reference, template, or shared instruction only at its source here; generated and installed copies are outputs. Use native shared discovery before adding copies. Before changing harness layout, inspect existing tracked files/settings and verify the discovery rules in [docs/harness-layout.md](docs/harness-layout.md). Folder presence alone is not a reason to copy. Do not introduce wrappers, symlinks, new layouts, or settings without approval.
- A skill lives at `skills/<kebab>/SKILL.md` with `name`, a `description` that says what it does and then "Use when", an optional `category`, and the sections in [docs/skill-anatomy.md](docs/skill-anatomy.md). A skill copied from elsewhere may keep its own shape until it is refactored after its eval; a skill written here follows the anatomy from the start. Every skill needs `evals/cases/<name>.json`.
- A persona lives at `agents/<kebab>.md` and follows [docs/persona-anatomy.md](docs/persona-anatomy.md). It lists the only skills and tools it may use, and carries no model or effort. Add it to `manifest.json` and to the persona table in `project/AGENTS.md`.
- Never duplicate content between a skill, a persona, and a reference. A skill has an unambiguous "Use when" and may name a related skill and the relation between them (an "Interaction with other skills" section), never cite its rules line by line; the persona says which skills are fetched for which activity. A convention rule is cited by id inside its own skill and from tickets, reviews, and references (`coding-standards` C13); the prefix index lives in `project/AGENTS.md`.
- `Goal.md` and `User.md` are the owner's requirements. Never edit them.
- Before adding a skill, run the pre-flight in [CONTRIBUTING.md](CONTRIBUTING.md).

## Learnings from projects

A project's `docs/LEARNINGS.md`, stamped from `templates/LEARNINGS.md`, is where its agents record what would change a rule, a skill, or a persona: an override the user granted, a correction of what a rule told the agent to do, a gap in a skill, or a workaround around one, at the moment it happens. Ordinary requests and one-off preferences stay on the ticket. That file is written there and read here: it is the input to this repository, and the harness (the personas, skills, conventions, references, and templates) improves from it. Nothing in a note is a rule until it lands here and passes the checks above.

How a note becomes a change:

| Kind | What it points at | What changes here |
|---|---|---|
| `feedback` | the skill, persona, or rule the correction concerns | reword the rule, add the rationalization it defeated, or move the guidance to the persona if it was a routing mistake |
| `gap` | a rule or skill that was silent, ambiguous, or wrong | extend the skill that should have covered it, or write the one that will, with its eval case |
| `workaround` | a missing capability or a tool limitation | the same as a gap: the skill, a reference, or a tool skill's mapping |
| `override` | a rule the user set aside on purpose | if it recurs, the rule was wrong or its stated override condition was; change the rule, never delete the note |

A note that recurs across tickets or projects is the signal to act; a single note is evidence to keep. An agent in a project may make an obvious, small fix to a skill in the same task and reference the note; anything larger waits for the maintainer. Notes are never deleted: they are the record of why a skill changed.
