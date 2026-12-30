---
name: user-flows
description: "Designs how a user moves through the product: one flow per user goal from entry to exit with every decision and failure path, the screen inventory those flows need, and every state each screen must show, drawn as Mermaid in the PRD's Product flows section and checked against the stories. Use when a PRD's stories need their flows designed, before mockups are made, when a new screen or journey is added, when engineers ask what happens on a path the PRD does not show, or when the user asks for a user flow, a journey map, or a screen list."
category: design
---

# User Flows

## Overview

A story says what a user can do; a flow says how they get there, what they see on the way, and what happens when something goes wrong. Most rework in a UI comes from a path nobody drew: the empty list on first run, the expired session halfway through checkout, the user who arrives from an email link instead of the home page. This skill draws those paths before anyone mocks up or builds a screen, so the mockups (`ui-mockups`) and the engineers both work from the same map.

This work runs on the `design` entry in `models.json` at the project root, never on a smaller model; when the session is not on it, hand the work to a session or subagent that is, and when that model is unavailable, stop and ask (project `AGENTS.md`, design work).

## When to Use

- A PRD's stories are written and its Product flows section is empty or a sentence.
- A feature adds a screen, a step, or a new way in (a link, a notification, a deep link).
- An engineer or reviewer asks "what happens when…" and the PRD has no answer.
- The user asks for a user flow, a journey map, a sitemap, or a list of screens.
- NOT for the requirements themselves: `prd-writing`. NOT for what the screens look like: `ui-mockups`. NOT for a vague idea that has no stories yet: `idea-refine` or `interview-me` first.

## Process

1. **Read the inputs.** The PRD's target user, stories, and acceptance criteria; the project `docs/PRD.md` for the product's existing screens and navigation; any existing flows in `docs/design/`. A flow that contradicts an acceptance criterion is a PRD question, not a flow choice.
2. **Write the brief, three to five lines.** Who arrives, in what situation and state of mind; the one thing they must get done; what success looks like to them; what must stay untouched. If one of these is unknown and changes the flow, ask the user (two or three questions per round, then wait); otherwise state your reading and continue.
3. **One flow per user goal.** Name it by the goal ("Save a cart for later"), not the screen. For each:
   - **Entry points**: every way in (home, search, a notification, an email link, a deep link, a return after login), and what the user already knows at each.
   - **Steps**: each screen or system action in order; a step that waits on the server says what the user sees while it waits.
   - **Decisions**: each branch with its condition in the user's terms (signed in or not, has items or not, permission granted or not).
   - **Failure paths**: validation failure, network loss, a timeout, a permission denied, a conflict with another device, and where each leaves the user. A failure that ends the flow says how the user gets back.
   - **Exits**: where the user lands when done, when they cancel, and when they leave midway and come back (is their progress kept?).
4. **Draw it.** A Mermaid `flowchart` per flow: screens as rectangles, decisions as diamonds, system actions as rounded boxes, failure edges labelled. Keep each chart to one goal; link flows by name instead of growing one chart.
5. **The screen inventory.** One row per screen the flows touch: its name, its one job, the flows that use it, whether it is new or changed, and its states. Every screen lists the states it can be in, at minimum: first use / empty, loading, populated (typical and maximum content), error, success or confirmation, and no permission when access is restricted. A state the screen cannot reach is written as "n/a" with why.
6. **Content ranges.** For each screen, the realistic minimum, typical, and maximum of the content it shows (items in a list, length of a name, size of a number). Mockups use these; layouts break on the maximum.
7. **When the journey crosses channels** (an email, a notification, a support contact, a second device), add a journey table: stage, touchpoint, what the user does, what they think, the pain point, the opportunity. Mark the moment the user first gets value and the points where they are most likely to drop off.
8. **Check against the stories.** Every story's acceptance criteria are reachable on a drawn path; every drawn path serves a story or is cut. A path no story needs is scope creep; a criterion no path reaches is a missing flow.
9. **Publish.** The flows, the inventory, and any journey table go in the PRD's Product flows section. When they outgrow it (more than three flows or ten screens), they go in `docs/design/<feature>/flows.md`, linked from the PRD and from each story's ticket. They count once merged with no open question (`documentation` W3).

## Interaction with other skills

- Upstream: `prd-writing` supplies the stories and acceptance criteria; `idea-refine` and `interview-me` settle intent first.
- Downstream: `ui-mockups` designs the screens this inventory names, in every state listed; the engineer personas build them.
- Alongside: `documentation` for where the files live and how they are rendered.

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "The happy path is the flow; errors are details." | The error and empty paths are where users get stuck and where engineers guess. Draw them. |
| "The mockup will show the flow." | A mockup shows a screen. The order, the branches, and the ways back are only on the flow. |
| "Everyone enters from the home page." | Users arrive from links, notifications, and after login. Each entry knows different things. |
| "Loading and empty states are obvious." | Every engineer builds a different obvious. List them per screen. |
| "One big chart shows everything." | A chart with every goal is unreadable; one goal per chart, linked by name. |

## Red Flags

- A flow with no failure edge, or a failure edge that ends nowhere.
- A screen in the inventory with only its populated state.
- A flow named after a screen instead of a user goal.
- An acceptance criterion no drawn path reaches, or a path no story needs.
- Content ranges missing, so the mockups use one tidy example.

## Verification

- [ ] One Mermaid flow per user goal, each with entry points, decisions, failure paths, and exits.
- [ ] A screen inventory: every screen with its job, flows, new or changed, and every state (or "n/a" with why).
- [ ] Content ranges for every screen that shows variable content.
- [ ] Every story's acceptance criteria are reachable on a drawn path; no path without a story.
- [ ] Published in the PRD's Product flows section or `docs/design/<feature>/flows.md`, linked from the PRD and the tickets.

## Sources

Adapted, with changes, from the `shape` brief in [pbakaus/impeccable](https://github.com/pbakaus/impeccable) (Apache-2.0) and `customer-journey-map` in [phuryn/pm-skills](https://github.com/phuryn/pm-skills) (MIT). Commits, copyright, and licence texts are in [notice.md](notice.md).
