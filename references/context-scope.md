# Context scope

What each persona reads, and what it does not. Context is finite; every document loaded competes with the one that matters. The rule is not "read less" but **read what you decide with**.

| Persona | Always reads | When the task needs it | Does not read |
|---|---|---|---|
| `product-manager` | the ticket, the overview of `docs/PRD.md`, the feature index (the Features table of `docs/ARCHITECTURE.md`) | one feature's PRD section, flows, and mockups (`docs/design/<feature>/`), and its open issues, when the work touches that feature; `docs/DOMAIN.md` | HLD, LLD, code, and the coding conventions other than the git and environment rules it ships its own PR by |
| an engineer | the ticket, including the product and business metrics it names, the convention skills the task needs, the `docs/` and code of what the task scopes: the whole project, one service, or several | `docs/ARCHITECTURE.md` for how the pieces connect; the PRD section the ticket links; the contract of a service it calls but does not own | code and internals the task does not need, the project PRD in full |
| `scout` | whatever is inside the scope given | | anything outside it |
| `researcher` | the question and its constraints | the project files that frame the question | the project's code and internals beyond that |
| `code-reviewer` | the diff, the ticket, the design section it implements, the review framework in its persona | the contract a change moves | unrelated services |
| `test-engineer` | the story, its acceptance criteria, the service's test strategy | the contract under test | implementation internals it verifies from outside |
| `security-auditor`, `web-performance-auditor` | the surface under audit and its contract | what a finding forces open | everything outside the audit |

Before using a document as evidence of **implemented behavior**, check its coverage in this checkout. From the project root run `node .agents/skills/documentation/scripts/artifact-sync.js context --path <repo-relative-document>` (in Brainfab itself: `node skills/documentation/scripts/artifact-sync.js context --path <repo-relative-document>`). This applies to rendered outputs too. The installed Claude `Read` hook and Pi `read` result attach a warning for mapped stale or unverified artifacts. Shell reads and other harnesses need the explicit command; silence alone is not proof. A document can still describe intent without proving the implementation.

Use the reported source revision, not the date of the file, the branch tip, or an open artifact PR. If mapped sources changed since that revision, read those changes and the relevant current code before relying on the affected sections. If the revision or mapping is unknown, or you cannot run the check, verify the scoped behavior directly in code or ask a persona that can. Do not wait for a background sync or assume a successful job landed here. Older artifacts, manual edits, and sync runs that made no edit do not establish a new inspected revision. A symlink that matches a source glob or can hide a match makes that artifact unverified. With `src/**/*.js`, a tracked or non-ignored untracked link under `src/` can hide a matching file even if its name does not end in `.js`. A link replacing a tracked mapped directory also invalidates coverage. W12 does not search wholly ignored, untracked trees: `current` says nothing about generated dependencies or links there. Narrow the glob or map real source paths. A glob that matches a Git submodule entry selects its commit pointer only. If a glob instead reaches into a submodule (for example, `src/**/*.js` with a submodule at `src/vendor`), the superproject cannot inspect those files: expect `unknown`, not a claim about their contents. A mapping-only edit need not schedule W12; without a pending retry, coverage may stay unknown until a matching source changes and an update lands. If checkout filters materialize different bytes from the committed blob, W12 cannot certify that representation. Each mapping check allows at most 128 MiB in aggregate for materialized sources, the document and its outputs. Over-budget mappings do not stop eligible siblings: narrow or split them. A shared-config sparse checkout, in contrast, can stop the entire sync. Run `artifact-sync.js due` for diagnostics; use a full checkout or worktree-local sparse settings, and verify behavior directly in code until evidence lands. A `current` result means the recorded inspection still matches the mapped files; it cannot prove the map is complete or the text is correct.

Three rules:

1. **Give context, do not point at a directory.** A ticket names the sections to read.
2. **Scope is what the task needs, not a fixed unit.** The whole project, one service, or several; nothing outside it. A task that grows past its scope is split, not read across.
3. **Do not forward a document because you happened to have it open.**

`docs/LEARNINGS.md` is written to, not read.
