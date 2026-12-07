---
name: implement
description: Implement a piece of work based on a plan, spec, or issue.
---

1. Call `ticket_start` with the ticket reference from the user's input (an ID, URL, `#n`, or the plain task).

2. Create a worktree with `worktree_create`, move the session into it, and `git switch -c tb/<short-slug>/<id>` (lowercase id; omit `/<id>` for plain-text tasks).

3. Break the work into commit-sized tasks, use the `git-commits` skill.

4. Implement each task, use the `tdd` skill where possible.

5. Repeat until the requirements are satisfied.
