import { Plugin } from "@opencode/plugin"
import { checkPatterns } from "./patterns"

const EDIT_TOOLS = new Set(["edit", "write"])

export default Plugin.define({
  id: "security-guidance",
  async setup(ctx) {
    const shown = new Set<string>()

    await ctx.tool.hook("execute.after", (event) => {
      if (event.status !== "completed") return
      const tool = event.tool.toLowerCase()
      if (!EDIT_TOOLS.has(tool)) return
      const input = event.input as Record<string, unknown>
      const path = typeof input.path === "string" ? input.path : undefined
      if (!path) return
      const content = tool === "write" ? input.content : input.newString
      if (typeof content !== "string") return

      let matches
      try {
        matches = checkPatterns(path, content)
      } catch (e) {
        console.error("[security-guidance]", e)
        return
      }
      const fresh = matches.filter((m) => {
        const key = `${event.sessionID}\u0000${path}\u0000${m.rule}`
        if (shown.has(key)) return false
        shown.add(key)
        return true
      })
      if (fresh.length === 0) return

      const rules = fresh.map((m) => m.rule).join(", ")
      const note = `\n\n---\nsecurity-guidance: security pattern(s) matched in ${path} (${rules}):\n\n${fresh
        .map((m) => m.reminder)
        .join("\n\n")}`
      const prev = event.result.content
      event.result = {
        ...event.result,
        content:
          typeof prev === "string"
            ? prev + note
            : Array.isArray(prev)
              ? [...prev, { type: "text", text: note }]
              : note,
      }
    })
  },
})
