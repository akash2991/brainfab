---
name: github
description: How to operate GitHub through the GitHub MCP server or the gh CLI — the server setup, and the call for each organisation action (find or create a branch or PR, raise a PR with the template, link it to the ticket, request a reviewer, post inline review comments and a verdict, resolve threads, check CI status with gh, read CI checks, merge a PR with a merge commit and delete the branch, tag and publish a release). Use when a persona needs to read or change anything on GitHub — a PR, a review, a check, a merge, a release — after the git workflow rules have decided what to do.
category: tools
---

# GitHub

## Overview

The tool skill for GitHub. It says how to reach GitHub and which call performs each organisation action; it carries no rules of its own. What to do and when is `git-workflow-and-versioning` and, for a review, the reviewer (`../../references/merge-and-review.md`); state lives in the tracker. Prefer the GitHub MCP server when the tool has it; the `gh` CLI is the equivalent fallback in any tool with a shell.

## When to Use

- Any read or write on GitHub: a branch, a PR, a review, a check, a merge, a release.
- NOT for deciding whether or how to commit, branch, split, merge, or version: `git-workflow-and-versioning`.
- NOT for deciding what a review says: the code-reviewer persona and `../../references/merge-and-review.md`.
- NOT for tracking work: states, blockers, and reports live in the tracker.

## Setup

The server entry is in this skill's `mcp.json` and in `../../references/tool-auth.md`, which ships to projects. It works as it is in Claude Code and Pi; other tools build the header from `GITHUB_PAT` in their own variable syntax. Tools with only a global config and the CLI fallbacks are in `../../references/tool-auth.md`. Verify with a read-only call before writing anything.

## Operation mapping

| Organisation action | MCP | `gh` |
|---|---|---|
| Find the branch or PR for a ticket (before creating one) | `list_pull_requests` / `search_pull_requests` with the ticket id | `gh pr list --search "<ticket>"` |
| Create branch `<ticket>-<slug>` | `create_branch` | `git switch -c <ticket>-<slug>` |
| Raise a PR with the template, ready for review (never a draft), its body opening with a `Key: value` block that carries exactly one `Blast-radius:` line (`git-workflow-and-versioning` P17) | `create_pull_request` with `draft: false` | `GH_PROMPT_DISABLED=1 gh pr create --repo github.com/<owner>/<repo> --head <current-branch> --base <base> --title "<ticket>: <goal>" --body-file <template>` (no `--draft`) |
| Link PR and ticket | title starts with the ticket id; PR URL on the ticket's `PR:` line (`linear`) | same |
| Request a reviewer | `request_reviewers` | `gh pr edit --add-reviewer <login>` |
| Inline comment at a line (`linear`) | `create_pending_pull_request_review` + `add_comment_to_pending_review` | `gh api repos/{owner}/{repo}/pulls/{n}/comments` |
| Verdict | `submit_pending_pull_request_review` with `APPROVE`, `REQUEST_CHANGES`, or `COMMENT` | `gh pr review --approve` / `--request-changes` / `--comment` |
| Verdict when the reviewer shares the author's GitHub account (GitHub refuses the approval; `git-workflow-and-versioning` P17) | `submit_pending_pull_request_review` with `COMMENT`, the body opening with `Reviewer: <assignment name>` and `Verdict: APPROVE` (or `REQUEST CHANGES`) on consecutive lines, then a blank line, then the review | `gh pr review --comment --body-file <review>` with the same opening lines. Only the agent that posted the review (or a replacement under the same assignment name) fixes its opening lines, keeping the verdict it meant; the PR's author never edits another agent's verdict (`git-workflow-and-versioning` P17). The id `merge-pr.js` prints is a GraphQL node id: `gh api graphql -f query='mutation($id:ID!,$b:String!){updatePullRequestReview(input:{pullRequestReviewId:$id,body:$b}){clientMutationId}}' -f id=<PRR_…> -f b="$(cat <review>)"`. On an account that is not the author's, one reviewer may switch between a native review and a named comment verdict; with several named reviewers on that account, each clears its own request with its named verdict. |
| Reply to and resolve a thread (the author replies in the thread or with `gh pr comment`, never with a submitted review) | reply comment, then resolve the thread | `gh api graphql` `resolveReviewThread` after the reply |
| CI status | `get_pull_request_status` | `gh pr checks` |
| Run a PR's checks locally when CI is off or GitHub did not start a job for billing (`git-workflow-and-versioning` P18) | none | `git-workflow-and-versioning`'s `scripts/local-checks.js <pr>` on a clean checkout of the PR head; it posts the result on the PR, which `merge-pr.js` reads |
| Merge: merge commit with the ticket id, delete the branch | Do not call `merge_pull_request` directly: it skips the gate | `git-workflow-and-versioning`'s `scripts/merge-pr.js <pr>`, which refuses a draft, checks the blast radius, CI (or, under P18, the local-checks record), outstanding change requests, and (for a high PR, or with `--require-review`) the approval on the inspected head, prints the review that passed the gate, merges with a merge commit, and removes the branch |
| Tag and release a surface, `<surface>-vX.Y.Z` | `create_release` | `git tag -a <surface>-vX.Y.Z -m "<Surface> X.Y.Z" && git push origin <surface>-vX.Y.Z && gh release create <surface>-vX.Y.Z --notes-file <changelog entry>` |

With the checkout's guard `bin` first on `PATH`, the explicit, noninteractive CLI form above starts W12 after success for the current pushed same-repository head. Implicit repo/head, fork heads, unsupported flags or bypassing the shim are not automatic triggers.

After creating a code PR through MCP, the web UI, or an unwrapped `gh`, take `base_repo`, `head_repo`, `head_ref` and `head_sha` from **that PR at creation** (GitHub fields `base.repo.full_name`, `head.repo.full_name`, `head.ref`, `head.sha`). Use `owner/name` for both repositories, the exact head branch name and the full pushed commit SHA; do not infer them from the current checkout. From the root of a trusted local checkout of that same-repository PR, run:

```sh
node .agents/skills/documentation/scripts/artifact-sync.js handoff "$base_repo" "$head_repo" "$head_ref" "$head_sha"
```

In Brainfab use `skills/documentation/scripts/artifact-sync.js` instead. The command refuses forks, mismatched `origin` fetch/push repositories, or a checkout whose branch, `HEAD`, or `origin` tracking tip does not match. It returns once a local helper starts, without waiting for a busy lock or the model; the printed log records the outcome. Duplicate handoffs do not schedule a second run for the same head. If the identity, trusted checkout, or script is unavailable, or the handoff is refused, report that it did not run. Do not substitute the agent-finish `hook`. Creating a PR on GitHub alone cannot start a local agent.

## Interaction with other skills

- `git-workflow-and-versioning` decides what to do and when; this skill only performs it on GitHub.
- `linear` holds the ticket the PR links to and the state a merge moves.

## Common Rationalizations

| Rationalization | Reality |
|---|---|
| "I'll open a fresh PR, it's faster than finding the old one." | Read before write: one PR per ticket. Search by ticket id first. |
| "I'll put the review in one summary comment." | Findings go inline at the line, then one submitted review carries the verdict; the summary is what goes on the ticket. |
| "Squash keeps history tidy." | The merge method is `merge`; a squash loses the commit ids quoted in review threads. |
| "I'll resolve the thread, I fixed it." | Reply with the commit reference, then resolve, so the reviewer can verify. |

## Red Flags

- Two open PRs for one ticket.
- A PR title without the ticket id, or a PR body not from the template.
- A verdict posted as a plain comment instead of a submitted review.
- A thread resolved with no reply.
- A merge with method squash or rebase.
- A release with a tag but no GitHub release, or the reverse.

## Verification

- [ ] The MCP server or `gh` answered a read-only call before any write.
- [ ] Every write above was done with the mapped call, and the PR URL is on the ticket.
- [ ] The merge used a merge commit and the branch is gone on the remote.
