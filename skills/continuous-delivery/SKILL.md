---
name: continuous-delivery
description: How any requirement is planned and shipped, with rule ids L1–L6 — semver and changelogs, "main is always releasable", a progressively usable product (one API at a time, the app works at every point, localhost keeps working after every commit), feature flags and code without an entry point for what is not ready, MVP first however big the scope, and the recorded one-shot override when slicing is impossible. Use when you break a feature into tasks, plan a sprint, decide what to build first, wonder whether to ship behind a flag, cut a release, or the user gives you a large scope — even if they just say "build feature X".
category: delivery
---

# Continuous delivery

## Overview

How any requirement is planned and shipped: `main` is always releasable, the app works at every point, and an MVP ships first however big the scope. The user gets usable increments, always.

## When to Use

- You break a feature into tasks or plan a sprint.
- You decide what to build first.
- You wonder whether to ship behind a flag.
- The user gives you a large scope, even if they just say "build feature X".
- Cutting a release of a surface (backend, web, mobile app): its semver and the changelog (L1).
- NOT for the mechanics of commits, branches, PR size, and merge (`git-workflow-and-versioning`); the agent's environment and how parallel work is set up (`development-setup`); replacing a flow that is in use (`deprecation-and-migration`).

## Rules

| ID | Rule |
| --- | --- |
| L1 | **Semver per surface, and a changelog line for every change.** Backend, web, and the mobile app are each versioned on their own and tagged `<surface>-vX.Y.Z`. A changelog is maintained globally and per service; every merged task adds its line, with its ticket, in the same PR. A release of one surface bumps its version, promotes its Unreleased lines, and tags it. The layout is in "Versions and the changelog" below. |
| L2 | **Every merged change is deployable; `main` is always releasable:** CI is green, migrations are backward compatible for one release, and anything incomplete is behind a flag that defaults off. A change that cannot be deployed on its own is not ready to merge. |
| L3 | **A progressively usable product: the app works at every point.** Create one API, test it, commit it, then the next; never make the product unusable to make progress, however large the scope. Every delivery sprint (a Linear cycle) lands a working product and a demonstrable usable increment toward the full scope. Individual contract, schema, or documentation tickets may be prerequisites, but a cycle of only isolated layers or documents is not a delivered product increment. "Localhost keeps working after every commit" is an explicit acceptance criterion on every task, because historically it was not met. |
| L4 | **Feature flags, and code without an entry point, for what is not ready.** Flags default off. |
| L5 | **An MVP ships first for any requirement, however big; the original scope continues after.** Discovered work is classified before it enters scope; only MVP requirements and MVP blockers enter automatically. |
| L6 | **Where slicing is technically impossible (some migrations), say so on the ticket.** The user may ask for one-shot development, the whole change in one pass with one round of testing, when speed is required: only on an explicit user instruction, recorded in `docs/LEARNINGS.md` and noted on the ticket. |

## Versions and the changelog (L1)

- **Surfaces.** `backend`, `web`, and `mobile`, each with its own `MAJOR.MINOR.PATCH`. Backend modules share the backend version (S2); shared packages (`packages/*`) are not surfaces. A project without one of the three has no section and no tag for it. The tag always carries the prefix, even with one surface, so adding a second needs no renaming.
- **Global changelog**, `docs/CHANGELOG.md` (`templates/CHANGELOG.md`): one section per surface plus `Project`, each with its own `Unreleased`, lines grouped Added / Changed / Fixed / Deprecated / Removed / Security. A change goes under every surface whose users or clients see its effect; a shared-package change goes under each surface that ships the effect. A change that no surface's users see (README, CI, `infra/`, docs) goes under `Project`, which is never versioned or released.
- **Service changelogs.** Each backend module keeps `<module>/docs/CHANGELOG.md` from its first commit, holding only its own lines under the backend's `Unreleased` and version headings. `brainfab-git-check.js` requires an added line in the global changelog, in the nearest changelog above each changed file, and in any changelog the PR touches; it does not notice a module that has none.
- **Release of a surface.** Pick the bump from that surface's `Unreleased` lines (what a bump means, tag mechanics, and mobile build numbers: `git-workflow-and-versioning`). Rename its `Unreleased` to `X.Y.Z - YYYY-MM-DD` in the global changelog and in each backend module's changelog for a backend release, open a new empty `Unreleased` above it, tag, and publish.

## Planning recipe for a large scope

1. Invoke `planning-and-task-breakdown` for scope, design readiness, and decomposition before applying the shipping rules below.
2. Cut the MVP; everything else stays on the ticket as later scope (L5).
3. Order the slices so each leaves the app working; put unfinished paths behind a flag or leave them without an entry point (L3, L4).
4. One API at a time: implement, test, commit, PR (L3).
5. Add the changelog line under Unreleased in each PR; bump the surface's semver when its release is cut (L1).
6. If a slice cannot keep the app working, say so on the ticket; if the user asks for one-shot, record the override in `docs/LEARNINGS.md` (L6).

## Interaction with other skills

- `planning-and-task-breakdown` cuts the scope these rules ship; `development-setup` puts the contract, environment, and parallel work in place before a slice starts.
- `git-workflow-and-versioning` carries the mechanics of commits, PR size, merge, and versioning; `deprecation-and-migration` replaces a flow that is in use.

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "The scope is huge, I'll change everything and make it work at the end." | One API, tested, committed, then the next; the product is never unusable in between (L3). |
| "Localhost is broken but it's mid-task." | Localhost working after every commit is an acceptance criterion; if a step genuinely cannot meet it, say so on the ticket (L3, L6). |
| "The feature isn't ready, so I'll keep it on my branch." | Unfinished work ships behind a flag defaulting off or without an entry point (L4); it never blocks a deployable `main` (L2). |
| "The requirement is too big for an MVP." | An MVP ships first for any requirement, however big (L5). |
| "The user wants speed, so one-shot it." | Only on an explicit user instruction, recorded in `docs/LEARNINGS.md` and on the ticket (L6). |
| "This change can't be deployed alone, but the next one will fix it." | Then it is not ready to merge (L2). |

## Red Flags

- Changes all over the codebase with the product unusable in between; localhost stops working mid-task with nothing said on the ticket (L3, L6).
- Incomplete work reachable by users with no flag, or a flag defaulting on (L4).
- Discovered work entering scope without classification (L5).
- One-shot development with no recorded user instruction (L6).
- A merged task with no changelog line, or a release with no changelog entry listing its tickets (L1).

## Verification

Before a slice merges, confirm:

- [ ] The app works after this change alone; localhost still runs (L3).
- [ ] At delivery-cycle close, the planned usable increment has been exercised end to end; completed prerequisites alone are not reported as a product outcome (L3).
- [ ] CI is green; migrations are backward compatible for one release; incomplete paths are behind a flag defaulting off or have no entry point (L2, L4).
- [ ] The MVP is cut and later scope stays on the ticket (L5).
- [ ] Changelog line added in this PR under each affected surface's `Unreleased`, or `Project`'s when none is affected; the version is bumped when the surface's release is cut (L1).
- [ ] Any slice that cannot keep the app working is stated on the ticket; any one-shot override is recorded in `docs/LEARNINGS.md` (L6).
