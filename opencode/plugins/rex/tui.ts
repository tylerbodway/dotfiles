import { Plugin } from "@opencode/plugin/tui";
import { RexRpc } from "./rpc";

// Runs inside the Rex pane, where REX_BLOCK and REX_SERVER identify it, and
// asks the server part to inject the session-start context for every session
// this TUI shows. The server process itself has no Rex environment.
export default Plugin.define({
  id: "rex",
  setup(context) {
    const block = process.env.REX_BLOCK;
    const server = process.env.REX_SERVER;
    if (!block && !server) return;

    const rex = context.client.rpc(RexRpc);
    const seen = new Set<string>();

    async function inject(sessionID: string) {
      if (seen.has(sessionID)) return;
      seen.add(sessionID);
      try {
        await rex.inject({ sessionID, block, server });
      } catch {
        seen.delete(sessionID);
      }
    }

    function currentSessionID(): string | undefined {
      try {
        const route = context.ui.router.current();
        if (route.type === "session") return route.sessionID;
      } catch {}
      return undefined;
    }

    const initial = currentSessionID();
    if (initial) void inject(initial);

    const stop = context.data.on("session.created", (event) => {
      const sessionID = event.data?.sessionID;
      if (sessionID) void inject(sessionID);
    });

    // The router has no change subscription, so poll for navigation the way
    // plain-title does; new sessions the event missed are caught here too.
    let lastSessionID = initial;
    const poll = setInterval(() => {
      const sessionID = currentSessionID();
      if (sessionID && sessionID !== lastSessionID) {
        lastSessionID = sessionID;
        void inject(sessionID);
      }
    }, 250);

    return () => {
      stop();
      clearInterval(poll);
    };
  },
});
