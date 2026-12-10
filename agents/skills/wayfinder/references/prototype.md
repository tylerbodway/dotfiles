# Prototype

A prototype is **throwaway code that answers a question**. The question decides the shape. Pick the branch from the ticket's question; if genuinely ambiguous and the user isn't reachable, default to whichever better matches the surrounding code (a backend module → logic; a page or component → UI) and state the assumption at the top of the prototype.

## Rules for both branches

1. **Throwaway from day one, and clearly marked as such.** Locate the code close to where it will really be used so context is obvious, but name it so a casual reader sees it's a prototype, not production.
2. **Trivial to run.** One command, or one double-click. No thinking required to start it.
3. **No persistence by default.** State lives in memory. Persistence is the thing the prototype is _checking_, not something it depends on.
4. **Skip the polish.** No tests, no error handling beyond what makes it runnable, no abstractions. The point is to learn something fast.
5. **Surface the state.** After every action (logic) or variant switch (UI), render the full relevant state so the change is visible.
6. **Capture it when done.** Fold the validated decision into the real code, commit the prototype itself to a throwaway branch out of main, and link the branch from the ticket. Main keeps only the validated decision.

## Branch: logic / state model

A single self-contained HTML file — no framework, no bundler, no server; opens by double-click — that lets anyone drive the state model by clicking buttons, written so a non-developer can feel the model for themselves.

- State the question in a visible intro at the top of the demo, so a wrong-question prototype can be caught.
- Put the logic in one `<script>` block as a pure, liftable module — a reducer, an explicit state machine, a set of pure functions, or a small class with a clear method surface, whichever fits the question. No DOM inside it: the page calls in, nothing flows back. This is what makes the validated module lift into the real codebase once the question is answered.
- Write the page in domain language, not code-speak: a readable current-state panel (labelled fields, not a JSON dump) re-rendered on every click, free-play buttons for every action, and a few guided scenario tabs (the happy path, a tricky edge case, an attempt at something illegal), each with real clickable steps that reset to a known initial state.
- Clean typography and generous spacing; nothing that competes with the state and the buttons. When done, the validated module lifts into the real code and the HTML shell rides along to the throwaway branch.

## Branch: what it should look like

Generate 3–5 **radically different** UI variants on a single route, switchable from a floating bottom bar: left arrow, variant label (e.g. `B (Sidebar layout)`), right arrow. Cycling updates a `?variant=` URL param so a variant is shareable and reload-stable; arrow keys also cycle; the bar is visually distinct from the page and hidden in production builds.

- Prefer hosting the variants on an **existing page** (real header, real data, real density): the existing data fetching stays and only the rendered subtree swaps per `?variant=`. A throwaway route of its own is a vacuum where every variant looks fine. Only create a new `/prototype/<name>` route when the thing genuinely has no page to embed in.
- Variants must differ **structurally** — layout, information hierarchy, primary affordance — not just colours or copy. Three tweaked card grids is wallpaper. Cap at 5; more stops being radically different.
- The interesting feedback is usually "I want the header from B with the sidebar from C": that's the actual design.
- When done, fold the winner into the real code **rewritten properly** (prototype code was written under no-tests, minimal-error-handling constraints), drop the losers and the switcher from main, and put the full variant set on the throwaway branch.
