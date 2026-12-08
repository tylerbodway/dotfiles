import { Plugin } from "@opencode/plugin";

const CURL_COMMAND =
  /(?:^|[\s;&|(`])(?:[^\s;&|<>()`]+\/)?curl(?:$|[\s;&|)`<>])/m;

const DENIAL_MESSAGE =
  "curl is blocked. Use `get <url>` instead. It only makes GET requests. " +
  "If `get` cannot do what you need, do not work around it: tell the user what you need " +
  "and why, and propose the one-line edit to `get`. Then wait. " +
  "If this was a false positive (the word curl in a string or commit message), " +
  "tell the user and ask them to run the command themselves.";

function hasCurl(command: string): boolean {
  const stripped = command.replace(/['"\\`]/g, "");
  return CURL_COMMAND.test(stripped);
}

export default Plugin.define({
  id: "no-curl",
  async setup(ctx) {
    await ctx.permission.hook("evaluate", async (event) => {
      if (event.action !== "shell" || event.effect === "deny") return;

      const commands = [
        ...event.resources,
        typeof event.metadata?.command === "string"
          ? event.metadata.command
          : undefined,
      ].filter((cmd): cmd is string => typeof cmd === "string");

      if (commands.some(hasCurl)) {
        event.effect = "deny";
        event.message = DENIAL_MESSAGE;
      }
    });
  },
});
