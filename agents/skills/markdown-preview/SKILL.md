---
name: markdown-preview
description: >-
  Markdown preview: whenever you build or edit a Markdown artifact (.md file),
  open it with the mddog CLI in a Rex pane split right of this session, so the
  user can read the rendered result while you work.
---

Preview the Markdown artifact in a terminal pane beside this session.

## Steps

1. Name the artifact: the `.md` file just built or edited. State your pick in
   one line. If `$REX_BLOCK` is unset, this session has no Rex pane — say so
   and stop.

2. Refresh means replace: mdd's view is static, so a fresh split is the
   refresh. If this session already has a preview pane open, close it first
   with the block ID saved in step 3:

   ```sh
   rex block close <preview-id>
   ```

3. Split right of this pane, backgrounded so typing stays in the session:

   ```sh
   rex split -b "$REX_BLOCK" --split=right --ratio 50 --label <file>.md --focus=false --json -- mdd <path>
   ```

   Save `.block_ids[0]` as the preview pane's ID.

4. Verify the render: `rex capture -b <preview-id> --trim` shows the document,
   with mdd's status bar naming the file. Report what is showing. If mdd
   failed — missing file, render error — fix the cause and reopen.
