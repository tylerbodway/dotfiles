// `ticket_start`: one call to begin work on a ticket.
//
// Fetches the ticket with its comments, assigns it to the user, and moves
// Linear issues to their team's started status. Anything that is not a Linear
// or GitHub issue reference is returned as a plain task with no side effects.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Plugin } from "@opencode/plugin";

const exec = promisify(execFile);

const LINEAR_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const LINEAR_URL = /^https:\/\/linear\.app\/[^/]+\/issue\/[A-Za-z][A-Za-z0-9]*-\d+(\/.*)?$/;
const GITHUB_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+\/?$/;
const GITHUB_NUMBER = /^#?(\d+)$/;

async function run(command: string, args: string[], cwd: string, signal: AbortSignal) {
  try {
    const { stdout } = await exec(command, args, {
      cwd,
      signal,
      env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.trim();
  } catch (error) {
    const { stdout = "", stderr = "", message } = error as {
      stdout?: string;
      stderr?: string;
      message: string;
    };
    const output = `${stdout}\n${stderr}`.trim() || message;
    throw new Error(`\`${[command, ...args].join(" ")}\` failed:\n${output}`);
  }
}

export default Plugin.define({
  id: "ticket",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "ticket_start",
        description:
          "Start work on a ticket. Pass a Linear ID or URL (GRP-123), a GitHub issue URL, " +
          "or a GitHub issue number (#45) for the repository of the current directory. " +
          "Returns the ticket with its comments, assigns it to the user, and moves a Linear " +
          "issue to its started status. Any other text is returned unchanged as a plain task.",
        input: {
          type: "object",
          properties: { ref: { type: "string" } },
          required: ["ref"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const ref = (input as { ref: string }).ref.trim();
          const { signal } = context;
          const session = await ctx.session.get({ sessionID: context.sessionID });
          const cwd = session.location.directory;

          if (LINEAR_ID.test(ref) || LINEAR_URL.test(ref)) {
            const linear = (...args: string[]) => run("linear", [...args, "--no-input"], cwd, signal);
            const issue = await linear("issue", "view", ref, "--no-pager", "--no-download");
            await linear("issue", "update", ref, "--assignee", "@me");
            await linear("issue", "start", ref);
            return {
              content: `${issue}\n\nAssigned to you. Status moved to started unless it already was started or closed.`,
            };
          }

          const number = GITHUB_NUMBER.exec(ref)?.[1];
          if (number || GITHUB_URL.test(ref)) {
            const target = number ?? ref;
            const gh = (...args: string[]) => run("gh", ["issue", ...args], cwd, signal);
            // Without a TTY, `--comments` prints only the comments, so fetch both.
            const issue = await gh("view", target);
            const comments = await gh("view", target, "--comments");
            await gh("edit", target, "--add-assignee", "@me");
            return { content: `${issue}\n\nComments:\n${comments}\n\nAssigned to you.` };
          }

          return { content: ref };
        },
      });
    });
  },
});
