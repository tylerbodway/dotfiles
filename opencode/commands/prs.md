---
name: prs
description: Sweep all open PRs into one triaged report — review requests, replies to your past reviews, and your own PRs awaiting action.
---

# PRs

Sweep every open PR across your repos and produce one triaged report. If the user passes a repo or org as an argument, scope the sweep to it; otherwise cover everything.

## Process

### 1. Gather the PRs

Find your GitHub username (`gh api user --jq .login`), then collect three lists with `gh search prs` — it searches across every repo you can access:

- **Review requests** — `gh search prs -- "user-review-requested:@me" --state=open --limit 100`. These are PRs requested of you personally. Don't use `--review-requested=@me`: it also matches requests to your teams.
- **Replies** — `gh search prs --reviewed-by=@me --state=open --limit 100`, excluding your own PRs. GitHub clears your review request once you submit, so these PRs won't appear under review requests. For each, find comments or reviews that arrived after your last non-pending review. Those are replies you haven't addressed. PRs with no new activity are skipped entirely.
- **Authored** — `gh search prs --author=@me --state=open --limit 100`. For each, check status (failing checks, unresolved threads, review decision) and surface only PRs awaiting action by you:
  - Open threads awaiting your reply
  - Failing checks
  - Ready to merge — green checks, no unresolved threads, and a **human** approval. A bot review does not count as ready to merge.

Resolve **ownership scope** once per repo, before dispatching. Some repos have scoped CODEOWNERS where your team owns only part of the codebase. For each repo, check for a CODEOWNERS file (`gh api repos/<owner>/<repo>/contents/.github/CODEOWNERS`). If present, resolve your teams once (`gh api user/teams --jq '.[].slug'`) and determine which paths you own: for each changed file, the last matching CODEOWNERS pattern wins, and the file is in scope if your login or any of your teams appears in that pattern's owners. Skip PRs whose changed files all fall outside your scope; pass the owned paths into the dispatch prompt for the rest.

### 2. Dispatch a review subagent per PR

For each PR awaiting review, dispatch one subagent in parallel. The subagent has fresh context: paste the dispatch prompt in full, with the PR URL filled in and the per-PR template from the report format appended.

<dispatch-prompt>

Load the `code-review` skill and review PR <url> — pass the URL, not the number, so it works without the repo checked out.

Read all PR code through the `gh` CLI: `gh pr diff <url>` for the diff, `gh api repos/<owner>/<repo>/contents/<path>?ref=<pr-branch>` to read full files. Never create or switch branches in the user's working checkout.

Scoped review: this repo's CODEOWNERS limits my team's ownership. Review only the changed files under these owned paths: <owned paths>. Skip feedback on anything outside them — no comments on files my team doesn't own, even if the diff touches them.

Review the PR's changes as the skill directs, then report as a single markdown block matching the per-PR template exactly.

</dispatch-prompt>

### 3. Aggregate the report

Assemble the report from the subagent outputs. Order the reviewed PRs by recommendation: 🛑 first, then 💬, then ✅. Omit any section that ends up empty.

## Report format

<per-pr-template>

### [#1234](https://github.com/owner/repo/pull/1234) <PR title>

**Author:** <name>
**Repo:** <owner/name>

<2-sentence summary: what changed and why>

**Recommendation:** <✅ Approve | 💬 Comment | 🛑 Request Changes>

1. 🔴 **<one-line headline>.**

   <1–2 sentences of concrete detail: the scenario, the impact, or the change to make.>

   > `<path/to/file:line>`

2. 🟡 **<one-line headline>.**
   ...

</per-pr-template>

Recommendations:

- ✅ **Approve** — safe to merge even with potential improvements, follow-ups, or clarifications.
- 💬 **Comment** — not quite ready to merge; needs author input.
- 🛑 **Request Changes** — dangerous implications if merged; specific changes to make.

Feedback categories: 🔴 blocker · 🟠 major · 🟡 minor or nit · 🔵 clarification or discussion.

At most 5 points per PR — batch them thematically or cut the non-essentials. Keep each point concise; the user will ask for elaboration when needed.

The two remaining sections are one-liners:

- Replies to my reviews: `- [#1234](<url>) <title> — <who replied> asked <one-line question>`
- My PRs awaiting action: `- [#1234](<url>) <title> — <status>`
