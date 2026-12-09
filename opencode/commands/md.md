---
name: md
description: Preview a Markdown document in a Rex pane beside the session
---

1. Pick the document in question:

   - `$ARGUMENTS` given: that is the document — an `@` file mention or a path.
     If it is pasted Markdown content rather than a path, write it to a scratch
     file first.
   - Empty: surmise it from this session — the Markdown file built, edited, or
     discussed most recently. Prefer the most recently modified and say which
     you picked. If nothing qualifies, say so and stop.

2. Load the `markdown-preview` skill and follow it to open the preview beside
   the session.
