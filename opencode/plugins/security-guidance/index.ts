import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Plugin } from "@opencode/plugin";
import { checkPatterns } from "./patterns";

const EDIT_TOOLS = new Set(["edit", "write"]);
const MAX_DIFF_FILES = 30;
const MAX_DIFF_BYTES = 64_000;
const MAX_FILE_BYTES = 16_000;
const MAX_REWAKES = 3;
const GUIDANCE_MAX_BYTES = 8_192;
const GIT_TIMEOUT = 60_000;

const REWAKE_PREFIX =
  "Background security review of the changes in this turn found possible issues — address or " +
  "acknowledge the findings below, then continue with the user's original request or continue " +
  "waiting for their reply. This is supplementary feedback, not a replacement for your previous " +
  "response:\n\n";

const NO_EDIT_RECORD_NOTE_START =
  "Note: this review has no record of this session's edit tools writing ";
const NO_EDIT_RECORD_NOTE_END =
  " since the last prompt. It reviews every change it finds in the checkout, so that change may " +
  "have been made another way: by a shell command, in an earlier turn, or by another process or " +
  "session working in this checkout. If it is not your change, leave the file as it is and tell " +
  "the user about the finding instead of fixing it. If it is your change, handle the finding as usual.";

interface Baseline {
  sha: string | null;
  untracked: Set<string>;
}

interface Turn {
  baseline?: Baseline;
  edited: Set<string>;
  reviewed: boolean;
  rewake: boolean;
  reviewing: boolean;
  consecutive: number;
}

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: GIT_TIMEOUT, maxBuffer: 128 * 1024 * 1024 },
      (error, stdout) => resolve(error ? null : stdout.toString()),
    );
  });
}

async function captureBaseline(cwd: string): Promise<Baseline | undefined> {
  const head = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
  if (head === null) return undefined;
  const [sha, untracked] = await Promise.all([
    git(cwd, ["stash", "create"]),
    git(cwd, ["ls-files", "--others", "--exclude-standard"]),
  ]);
  const untrackedPaths = untracked?.split("\n").filter(Boolean) ?? [];
  return { sha: sha?.trim() || null, untracked: new Set(untrackedPaths) };
}

interface TurnDiff {
  diff: string;
  newPaths: string[];
}

async function buildTurnDiff(
  cwd: string,
  baseline: Baseline,
): Promise<TurnDiff | undefined> {
  const diff = await git(cwd, ["diff", baseline.sha ?? "HEAD"]);
  if (diff === null) return undefined;
  const listed = await git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  const newPaths = (listed?.split("\n").filter(Boolean) ?? []).filter(
    (p) => !baseline.untracked.has(p),
  );
  return { diff, newPaths };
}

function capDiff(diff: string): string {
  const chunks = diff
    .split(/^diff --git /m)
    .slice(1)
    .map((c) => `diff --git ${c}`);
  let text = chunks.slice(0, MAX_DIFF_FILES).join("");
  const omitted = chunks.length - Math.min(chunks.length, MAX_DIFF_FILES);
  if (omitted > 0) text += `\n[${omitted} more changed files omitted]\n`;
  if (text.length > MAX_DIFF_BYTES)
    text = `${text.slice(0, MAX_DIFF_BYTES)}\n[diff truncated]\n`;
  return text;
}

function diffPaths(diff: string): string[] {
  return [...diff.matchAll(/^diff --git \S+ b\/(.+)$/gm)].map((m) => m[1]);
}

async function readCapped(cwd: string, path: string): Promise<string> {
  const content = await readFile(join(cwd, path), "utf8").catch(() => "");
  if (!content) return "";
  return `--- new file: ${path} ---\n${content.slice(0, MAX_FILE_BYTES)}`;
}

function uneditedNote(files: string[]): string {
  const shown = files
    .slice(0, 10)
    .map((f) => JSON.stringify(f))
    .join(", ");
  const more =
    files.length > 10
      ? ` and ${files.length - 10} more of the files above`
      : "";
  return `${NO_EDIT_RECORD_NOTE_START}${shown}${more}${NO_EDIT_RECORD_NOTE_END}`;
}

function reviewPrompt(
  guidance: string,
  material: string,
  note: string,
): string {
  return [
    "You are a security reviewer. Review the following code changes for vulnerabilities introduced by this diff.",
    "Report only issues an attacker could exploit: injection, broken access control or authentication, SSRF, insecure deserialization, weak or misused cryptography, secrets in code, XSS, unsafe file handling.",
    "Ignore style, correctness without security impact, and code the diff only touches incidentally. The diff is your only context; do not speculate about code you cannot see. Only flag what the changed lines themselves do.",
    'Answer with exactly "CLEAN" if there are no such findings. Otherwise list each finding as:',
    "- <file>: <critical|high|medium|low> - <what an attacker can do> - <minimal fix>",
    ...(note ? [note] : []),
    ...(guidance ? [`\nRepo-specific security guidance:\n${guidance}`] : []),
    `\nChanged files:\n\n${material}`,
  ].join("\n");
}

export default Plugin.define({
  id: "security-guidance",
  async setup(ctx) {
    const shown = new Set<string>();
    const turns = new Map<string, Turn>();
    const turnFor = (sessionID: string): Turn => {
      let turn = turns.get(sessionID);
      if (!turn)
        turns.set(
          sessionID,
          (turn = {
            edited: new Set(),
            reviewed: false,
            rewake: false,
            reviewing: false,
            consecutive: 0,
          }),
        );
      return turn;
    };

    const guidance = (
      await Promise.all([
        readFile(
          join(ctx.location.directory, ".opencode", "security-guidance.md"),
          "utf8",
        ).catch(() => ""),
        readFile(
          join(homedir(), ".config", "opencode", "security-guidance.md"),
          "utf8",
        ).catch(() => ""),
      ])
    )
      .join("\n")
      .trim()
      .slice(0, GUIDANCE_MAX_BYTES);

    let reviewerModel: { providerID: string; id: string } | undefined;
    const resolveModel = async () => {
      if (reviewerModel) return reviewerModel;
      const env = process.env.SECURITY_REVIEW_MODEL;
      if (env) {
        const slash = env.indexOf("/");
        if (slash > 0 && slash < env.length - 1) {
          reviewerModel = {
            providerID: env.slice(0, slash),
            id: env.slice(slash + 1),
          };
          return reviewerModel;
        }
      }
      const fallback = await ctx.model.default();
      if (fallback)
        reviewerModel = {
          providerID: fallback.providerID,
          id: fallback.modelID,
        };
      return reviewerModel;
    };

    const consume = (turn: Turn) => {
      turn.reviewed = true;
      turn.edited.clear();
    };

    const runReview = async (sessionID: string, turn: Turn) => {
      const [info, model] = await Promise.all([
        ctx.session.get({ sessionID }).catch(() => undefined),
        resolveModel(),
      ]);
      if (!info || info.parentID || !model || !turn.baseline) return;
      if (turn.consecutive >= MAX_REWAKES) {
        consume(turn);
        return;
      }
      const data = await buildTurnDiff(info.location.directory, turn.baseline);
      if (!data) return;
      const material = [
        capDiff(data.diff),
        ...(await Promise.all(
          data.newPaths
            .slice(0, MAX_DIFF_FILES)
            .map((p) => readCapped(info.location.directory, p)),
        )),
      ]
        .filter(Boolean)
        .join("\n");
      const unedited = [
        ...diffPaths(data.diff),
        ...data.newPaths.slice(0, MAX_DIFF_FILES),
      ].filter((p, i, all) => all.indexOf(p) === i && !turn.edited.has(p));
      const note =
        material.trim() && unedited.length ? uneditedNote(unedited) : "";
      consume(turn);
      if (!material.trim()) return;

      const review = await ctx.experimental.generate.text({
        model,
        prompt: reviewPrompt(guidance, material, note),
      });
      const findings = review?.text?.trim();
      if (!findings || /^clean\b/i.test(findings)) return;

      turn.consecutive++;
      turn.rewake = true;
      await ctx.session.prompt({ sessionID, text: REWAKE_PREFIX + findings });
    };

    await ctx.session.hook("prompt", async (event) => {
      const info = await ctx.session
        .get({ sessionID: event.sessionID })
        .catch(() => undefined);
      if (!info || info.parentID) return;
      const turn = turnFor(event.sessionID);
      const isRewake = turn.rewake;
      turn.rewake = false;
      if (!isRewake) {
        turn.consecutive = 0;
        if (turn.edited.size > 0 && turn.baseline && !turn.reviewed) return;
      }
      turn.baseline = await captureBaseline(info.location.directory);
      turn.edited.clear();
      turn.reviewed = false;
    });

    await ctx.session.hook("experimental.idle", (event) => {
      const turn = turns.get(event.sessionID);
      if (!turn?.baseline || turn.reviewed || turn.reviewing) return;
      turn.reviewing = true;
      void runReview(event.sessionID, turn)
        .catch((e) => console.error("[security-guidance]", e))
        .finally(() => {
          turn.reviewing = false;
        });
    });

    await ctx.tool.hook("execute.after", (event) => {
      if (event.status !== "completed") return;
      const tool = event.tool.toLowerCase();
      if (!EDIT_TOOLS.has(tool)) return;
      const input = event.input as Record<string, unknown>;
      const path = typeof input.path === "string" ? input.path : undefined;
      if (!path) return;
      turnFor(event.sessionID).edited.add(path);
      const content = tool === "write" ? input.content : input.newString;
      if (typeof content !== "string") return;

      let matches;
      try {
        matches = checkPatterns(path, content);
      } catch (e) {
        console.error("[security-guidance]", e);
        return;
      }
      const fresh = matches.filter((m) => {
        const key = `${event.sessionID}\u0000${path}\u0000${m.rule}`;
        if (shown.has(key)) return false;
        shown.add(key);
        return true;
      });
      if (fresh.length === 0) return;

      const rules = fresh.map((m) => m.rule).join(", ");
      const note = `\n\n---\nsecurity-guidance: security pattern(s) matched in ${path} (${rules}):\n\n${fresh
        .map((m) => m.reminder)
        .join("\n\n")}`;
      const prev = event.result.content;
      event.result = {
        ...event.result,
        content:
          typeof prev === "string"
            ? prev + note
            : Array.isArray(prev)
              ? [...prev, { type: "text", text: note }]
              : note,
      };
    });
  },
});
