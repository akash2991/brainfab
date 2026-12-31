# Repository changelog

One line for every PR merged into this repository, newest first (`git-workflow-and-versioning` P13). The changelog projects receive, one section per brainfab version, is the root `CHANGELOG.md`.

- FAC-139 — The product manager owns user flows, UI/UX, mockups and post-launch triage: new skills `user-flows`, `ui-mockups` and `product-triage` (adapted from open-source skills, credited in each `notice.md`), the `design` entry in `project/models.json` that design work runs on, and routing of customer issues and product feedback to the product manager first (brainfab 8.2.0).
- FAC-27 — `merge-pr.js` deletes only a `<ticket>-<slug>` head after a merge and keeps every other branch (`develop`, `staging`, a default branch under another name).
- FAC-153 — main's local checks pass again: the telemetry test fixture carries `ci-mode.js` and no longer expects the telemetry line last, the orchestrator lock test ignores a worker's own launch token, and `linear`'s description ranks first for its prompts again (evals 156/164).
- FAC-150 — GitHub CI is off for this repository until billing is set up; `.brainfab/ci.json` lists the steps of `.github/workflows/checks.yml`, which `local-checks.js` runs before every merge.
