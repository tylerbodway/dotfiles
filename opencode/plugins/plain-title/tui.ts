import { Plugin } from "@opencode/plugin/tui"

// Owns the terminal title: the bare session subject, no "OC | " prefix.
// Requires terminal.title: false in cli.json so the built-in title stands down.
const MAX_TITLE = 40
const ROUTE_POLL_INTERVAL = 250
const DEFAULT_TITLE = "OpenCode"

export default Plugin.define({
  id: "plain-title",
  setup(context) {
    const { renderer, data } = context

    function currentSessionID(): string | undefined {
      try {
        const route = context.ui.router.current()
        if (route.type === "session") return route.sessionID
      } catch {}
      return undefined
    }

    function resolveTitle(): string {
      const id = currentSessionID()
      if (!id) return DEFAULT_TITLE
      return data.session.get(id)?.title || DEFAULT_TITLE
    }

    let lastTitle = ""
    function render(explicitTitle?: string) {
      const title = explicitTitle ?? resolveTitle()
      lastTitle = title
      renderer.setTerminalTitle(
        title.length > MAX_TITLE ? title.slice(0, 37) + "..." : title,
      )
    }

    const stops = [
      data.on("session.created", (event) => {
        render(event.data?.title)
      }),
      data.on("session.renamed", (event) => {
        if (event.data.sessionID && event.data.sessionID !== currentSessionID())
          return
        render(event.data.title)
      }),
    ]

    // The router has no change subscription, so poll for navigation
    // (home, tab switch) that emits no session event.
    function routeKey(): string {
      const id = currentSessionID()
      return id ? `session:${id}` : "home"
    }
    let lastRouteKey = routeKey()
    const poll = setInterval(() => {
      const key = routeKey()
      const title = resolveTitle()
      if (key === lastRouteKey && title === lastTitle) return
      lastRouteKey = key
      render(title)
    }, ROUTE_POLL_INTERVAL)

    render()

    return () => {
      for (const stop of stops) stop()
      clearInterval(poll)
      renderer.setTerminalTitle("")
    }
  },
})
