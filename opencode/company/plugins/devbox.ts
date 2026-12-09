// Runs agent shell commands inside the devbox environment of the project
// they run in.
//
// Agent shells load no rc files and no direnv, so commands in a devbox
// project (and its pco-box worktrees) get Homebrew Ruby instead of the pinned
// one. This evaluates what the project's .envrc would (`devbox shellenv`,
// including the init hook that runs `box app-env`) and injects the result
// into the command's environment. Commands themselves are not rewritten.
//
// Loaded only for ~/Code via ~/Code/.opencode/plugins (see install.conf.yaml).
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Plugin } from "@opencode/plugin";

const exec = promisify(execFile);

// The init hook can print to stdout, so the environment is read from `env -0`
// after the hook's output is sent to stderr.
const SCRIPT = `
out=$(devbox shellenv --init-hook --install --no-refresh-alias) || exit 1
eval "$out" >&2
env -0
`;

function devboxRoot(directory: string) {
  for (let dir = directory; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "devbox.json"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

// Devbox state inherited from another project (e.g. the main checkout, when
// the session runs in a worktree) would otherwise leak into this one.
function cleanEnv(env: Record<string, string | undefined>) {
  const clean = { ...env };
  if (clean.DEVBOX_INIT_PATH) clean.PATH = clean.DEVBOX_INIT_PATH;
  for (const key of Object.keys(clean)) {
    if (/^(__)?DEVBOX_|^(GEM_HOME|GEM_PATH|GEMRC)$/.test(key)) delete clean[key];
  }
  return clean;
}

export default Plugin.define({
  id: "devbox",
  async setup(ctx) {
    await ctx.shell.hook("create.before", async (event) => {
      const root = devboxRoot(event.cwd);
      if (!root) return;

      try {
        const { stdout } = await exec(event.shell, ["-c", SCRIPT], {
          cwd: root,
          env: cleanEnv(event.env) as NodeJS.ProcessEnv,
          signal: AbortSignal.timeout(60_000),
          maxBuffer: 64 * 1024 * 1024,
        });
        const env = Object.fromEntries(
          stdout
            .split("\0")
            .filter((entry) => entry.includes("="))
            .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
        );
        if (!env.PATH) return;

        for (const key of Object.keys(event.env)) delete event.env[key];
        Object.assign(event.env, env);
      } catch {}
    });
  },
});
