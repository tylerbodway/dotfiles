// Injects Rex terminal context into each OpenCode session, mirroring the
// SessionStart hook `rex skill setup` installs for Claude Code and Codex.
//
// OpenCode has no session-start hook, so the work splits in two:
//   - this server part registers an `inject` RPC that runs
//     `rex __internal session-start --agent opencode` and stores the output as
//     a session instruction entry, which renders as <context key="rex">.
//   - the tui part runs inside the Rex pane, where REX_BLOCK and REX_SERVER
//     name this pane, and calls inject for the session the TUI is showing.
//
// The server process is a launchd-style service without Rex's environment, so
// it cannot tell which pane a session belongs to on its own; without
// REX_BLOCK the hook prints nothing and injection is skipped.
//
// Loaded via the plugins array in opencode.jsonc with this directory's real
// path: OpenCode drops directory plugins whose entrypoint resolves outside
// the plugin directory, which is what happens when dotbot links this
// directory into ~/.config/opencode/plugins through a symlink.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Plugin } from "@opencode/plugin";
import { RexRpc } from "./rpc";

const exec = promisify(execFile);

// The rex skill stub names the feature flag, so the plugin and the skill
// agree on session naming without a second setting to keep in sync.
function sessionNamingFlag(): string {
  try {
    const skill = join(homedir(), ".agents/skills/rex/skill.md");
    if (existsSync(skill)) {
      const content = readFileSync(skill, "utf8");
      if (content.includes("--feature-session-naming=false")) {
        return "--feature-session-naming=false";
      }
    }
  } catch {}
  return "--feature-session-naming=true";
}

async function rexSessionStart(env: {
  REX_BLOCK?: string;
  REX_SERVER?: string;
}): Promise<string> {
  const merged = { ...process.env, ...env };
  if (!merged.REX_BLOCK && !merged.REX_SERVER) return "";
  try {
    const { stdout } = await exec(
      "rex",
      ["__internal", "session-start", "--agent", "opencode", sessionNamingFlag()],
      { env: merged, timeout: 5000 },
    );
    return stdout.trim();
  } catch {
    return "";
  }
}

export default Plugin.define({
  id: "rex",
  async setup(ctx) {
    await ctx.rpc.register(RexRpc, {
      inject: async (input) => {
        const { sessionID, block, server } = input as {
          sessionID: string;
          block?: string;
          server?: string;
        };

        const content = await rexSessionStart({
          REX_BLOCK: block,
          REX_SERVER: server,
        });
        if (!content) return { injected: false };

        const entries = await ctx.session.instructions.entry
          .list({ sessionID })
          .catch(() => []);
        if (entries.some((entry) => entry.key === "rex")) {
          return { injected: false };
        }

        await ctx.session.instructions.entry.put({
          sessionID,
          key: "rex",
          value: content,
        });
        return { injected: true };
      },
    });
  },
});
