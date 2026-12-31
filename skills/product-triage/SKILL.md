---
name: product-triage
description: "Triages what users report after a product ships: a customer issue, a complaint about a flow, a UI/UX annoyance, a feature request, or a batch of product feedback. Reproduces it from the user's side, classifies it as a defect, an experience problem, a request, or a how-to, sets the priority, finds duplicates, and routes it: a defect becomes a bug for the engineer with no redesign; an experience problem goes back through the flows and mockups before an engineer builds it; a batch becomes ranked themes with evidence. Use when a customer reports a problem or users complain, a user says a flow is confusing or broken, support or feedback arrives, someone asks to iterate on the UX or UI of a feature after launch, or feedback needs sorting into what to fix first."
category: process
---

# Product Triage

## Overview

After launch, most of what users report is not a crash: a step they could not find, a word they misread, a flow that works as designed but was designed wrong. If that goes straight to an engineer, the engineer guesses at the product decision; if a real defect goes back into design, it waits for no reason. This skill sorts each report by what the user actually hit, decides who acts on it, and sets the priority, so the product manager owns the experience and the engineer gets a ticket that says what to build.

## When to Use

- A customer issue, support ticket, complaint, or bug report from a user arrives.
- Someone says a shipped flow is confusing, slow to use, or "feels wrong", or asks to iterate on its UI/UX.
- A batch of feedback (support tickets, interview notes, reviews, survey answers) needs sorting into what to do.
- NOT for a defect found by an engineer, a test, or CI: that goes straight to the engineer (`debugging-and-error-recovery`). NOT for a new idea with no user report behind it: `idea-refine`.

## Process

### One report

1. **Record it.** File it in Linear's `Triage` with the user's words verbatim (`linear` M2), redacting personal data the issue's audience must not see. Search for a duplicate first: by symptom, by product area, and in open bugs and requests. A duplicate is linked and its new evidence (another user, another device) is added; it can raise the original's priority.
2. **Reproduce it from the user's side.** Find the feature in the feature index (the Features table of `docs/ARCHITECTURE.md`), then open only what its row links: the feature's PRD, flows, and mockup. Follow the same path the user took on the shipped product, in the browser or the app, at their viewport and state when known. Record what happened, what they expected, and whether a workaround exists. If you cannot reproduce it, say what you tried and ask the reporter one precise question; do not guess.
3. **Classify by what the user hit**, not by the words they used:

   | Class | It is | Signals |
   |---|---|---|
   | **Defect** | the product does not do what the agreed flow, mockup, or acceptance criteria say: a crash, an error, wrong or lost data, a broken state | "used to work", "error", "wrong amount", the flow says X and the product does Y |
   | **Experience problem** | the product does what was agreed, and what was agreed is wrong for the user: they cannot find it, misread it, take too many steps, or give up | "couldn't find", "confusing", "didn't know", repeated how-to questions on one screen |
   | **Request** | a capability the product does not have | "would be great if", "can it also" |
   | **How-to** | the product works and the user needs to know how | "how do I"; one-off, not a pattern |

   A security or data-exposure report is a defect at the top priority, whatever else it is. When one report is both a defect and an experience problem, the defect is filed first.
4. **Set the priority** on Linear's scale: **Urgent** (users cannot use the product, data is lost or exposed), **High** (a core flow is blocked for many users, no workaround), **Medium** (a flow is impaired and a workaround exists, or one team is affected), **Low** (cosmetic, a minor annoyance, a request, a how-to). Raise it one step when the same problem is reported by several users, a workaround stops working, or the scope grows.
5. **Route it, and do only your part:**
   - **Defect** → a `bug` issue (`linear`, its `templates/bug.md`) with the reproduction, expected versus actual, and the flow or criterion it breaks, assigned to the engineer persona for that surface. Do not redesign anything: the agreed flow stands.
   - **Experience problem** → decide what the experience should be. Update the flow (`user-flows`) and the mockup (`ui-mockups`, on the `design` model), and the PRD when behaviour changes. Then hand the engineer an implementation issue that names the updated mockup and the states to match, `blocked by` the design issue. Small copy or layout fixes inside existing patterns can name the change in the issue without a new mockup.
   - **Request** → the backlog as a request (`linear`, its `templates/request.md`), grouped with similar ones; it enters a PRD phase when its theme is ranked high enough.
   - **How-to** → answer it; if the same question recurs on one screen, it is an experience problem.
6. **Close the loop.** The issue records the class, the priority and its reason, who acts, and the reply sent to the reporter when there is a channel.

### A batch of feedback

1. Read everything before grouping. For each item note the user's words, what they did, the pain, and the segment.
2. Group into themes; count how many distinct users support each; judge the impact on the PRD's success target.
3. Rank by frequency × impact. A rare theme with high impact (data loss, a blocked payment) ranks high anyway.
4. For each theme: one-sentence finding, verbatim quotes with their source, frequency, impact, confidence (high, medium, low), and its class from the table above.
5. Each ranked theme becomes issues through the single-report routing above. Write the synthesis on the Linear project as a project update or a linked document, never as a second backlog.

## Interaction with other skills

- `linear` holds every report, its class, and its priority; its `templates/bug.md` and `templates/request.md` are the bodies.
- `user-flows` and `ui-mockups` carry an experience fix; the engineer persona builds it with `frontend-ui-engineering`.
- `debugging-and-error-recovery` is the engineer's, for the defect this skill files.

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "It's a UI complaint, send it to the web engineer." | The engineer would have to decide what the experience should be. That decision is the product manager's; the engineer builds it. |
| "The user says it's a bug, so it's a bug." | Users call anything that surprised them a bug. Reproduce it and compare with the agreed flow. |
| "While we're fixing this crash, let's rework the screen." | A defect is fixed against the agreed flow. A redesign is its own decision with its own mockup. |
| "One user complained, so let's change it." | One report is a data point. Check for duplicates and a pattern before redesigning. |
| "I'll skip reproducing it, the report is clear." | Reports describe what users thought happened. The reproduction decides the class. |

## Red Flags

- An experience problem handed to an engineer with no updated flow or mockup.
- A defect that turned into a redesign.
- A report with no verbatim quote, no reproduction note, or no priority reason.
- Duplicates filed as new issues instead of linked.
- A feedback synthesis kept outside Linear.

## Verification

- [ ] Every report is in Linear verbatim, with duplicates linked.
- [ ] Each has a reproduction note (or what was tried), a class, a priority with its reason, and who acts.
- [ ] Defects are `bug` issues for the engineer with no design change; experience problems have an updated flow or mockup before their implementation issue is ready.
- [ ] A batch has ranked themes with quotes, frequency, impact, and confidence, each traced to issues.

## Sources

Adapted, with changes, from `ticket-triage` and `synthesize-research` in [anthropics/knowledge-work-plugins](https://github.com/anthropics/knowledge-work-plugins) (Apache-2.0). Commit and licence text are in [notice.md](notice.md).
