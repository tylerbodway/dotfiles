// Ported from anthropics/claude-plugins-official security-guidance
// hooks/patterns.py and hooks/crypto_patterns.py (Apache-2.0).

const JS_EXTS = [
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".vue",
  ".svelte",
];
const PY_EXTS = [".py", ".pyi", ".ipynb"];
const DOC_EXTS = [".md", ".mdx", ".txt", ".rst", ".json", ".yaml", ".yml"];

const endsWithAny = (exts: string[]) => (path: string) =>
  exts.some((e) => path.endsWith(e));

const UNSAFE_DESERIALIZATION_REMINDER =
  "⚠️ Security Warning: Loading pickle data (or equivalents: cPickle, cloudpickle, dill, the standard library's .pyc serializer and its load()/loads(), shelve, joblib, pandas.read_pickle, numpy with allow_pickle=True) from untrusted sources allows arbitrary code execution.\n\nFor simple data, prefer JSON or msgspec. For typed objects, prefer a schema-validated deserializer (msgspec.Struct, pydantic, marshmallow) that constructs only declared types.\n\nIf this is safe or is explicitly needed, briefly document that in a comment before continuing.";

const UNSAFE_YAML_LOAD_REMINDER =
  "⚠️ Security Warning: yaml.load() / yaml.unsafe_load() execute arbitrary Python via !!python/object tags.\n\nUse yaml.safe_load() if the file only contains simple data structures (dicts, lists, strings, numbers). If you need typed objects, parse with safe_load and validate the result against a schema (pydantic, msgspec, marshmallow) — never use a custom Loader that constructs arbitrary types.";

const UNSAFE_TORCH_LOAD_REMINDER =
  "⚠️ Security Warning: torch.load() defaults to weights_only=False, which unpickles arbitrary Python objects and allows arbitrary code execution.\n\nIf the file only contains tensors and simple data structures, pass weights_only=True (or set TORCH_FORCE_WEIGHTS_ONLY_LOAD=1).";

// ---------------------------------------------------------------------------
// Shared regex builders
// ---------------------------------------------------------------------------

const CALL_ARGS = (() => {
  const char = String.raw`[^()\x22\x27#]`;
  const string = String.raw`\x22(?:[^\x22\\\n]|\\.){0,300}\x22|\x27(?:[^\x27\\\n]|\\.){0,300}\x27`;
  const comment = String.raw`#[^\n]{0,300}\n`;
  const leaf = `${char}|${string}|${comment}`;
  let group = String.raw`\((?:${leaf}){0,200}\)`;
  for (let i = 0; i < 2; i++)
    group = String.raw`\((?:${leaf}|${group}){0,200}\)`;
  return String.raw`(?:${leaf}|${group}){0,400}`;
})();

const PAGE_FUNCTION_CALL = (() => {
  const selector = String.raw`\x22[^\x22\\\n]{0,300}\x22|\x27[^\x27\\\n]{0,300}\x27|\x60[^\x60$\\]{0,300}\x60`;
  const arrow = String.raw`(?:[\w$]{1,60}|\([^()]{0,200}\))\s{0,20}(?::[^=\n]{0,60})?=>`;
  return String.raw`eval\(\s{0,200}(?:${selector})\s{0,20},\s{0,200}(?:async\b\s{0,20})?(?:function\b|${arrow})`;
})();

const SHELL = String.raw`(?i:\b(?:shell\b(?![\x22\x27]?\s{0,20}:\s{0,20}false)|comspec\b)|[\x22\x27\x60/\\](?:(?:ba|z|da|k|a|fi|c|tc)?sh|cmd|powershell|pwsh)(?:\.exe)?[\x22\x27\x60])`;
const CHILD_PROCESS_EXEC =
  String.raw`child_process\.exec(?!File)` +
  String.raw`|child_process\.execFile(?=[\s\S]{0,400}?${SHELL})` +
  String.raw`|${SHELL}[\s\S]{0,400}?child_process\.execFile`;

// Literal substring replacement: regex text must not see $-expansion semantics.
const replaceAllL = (s: string, from: string, to: string) =>
  s.split(from).join(to);

// ---------------------------------------------------------------------------
// Crypto machinery
// ---------------------------------------------------------------------------

const TEST_FILE = new RegExp(
  String.raw`(?:_test\.go|(?:^|[/\\])(?:test_[^/\\]*|[^/\\]*_tests?|tests?|conftest)\.(?:py|rs)` +
    String.raw`|\.(?:test|spec|cy|stories)\.\w+)$|[/\\](?:__tests__|testdata)[/\\]`,
);

const MAX_NAMES = 40;
const MAX_TEXT = 200_000;
const MAX_SCOPE = 100_000;

const applies =
  (...exts: string[]) =>
  (path: string) =>
    endsWithAny(exts)(path) && !TEST_FILE.test(path);

const CODE = applies(".go", ".py", ".rs", ...JS_EXTS);

const escapeRe = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const name_ = (name: string) =>
  String.raw`(?<![\w$.])${escapeRe(name)}(?![\w$])`;

const indent = (line: string) => line.length - line.trimStart().length;

const shortLines = (text: string) =>
  text
    .split("\n")
    .map((line) => (line.length < 2000 ? line : ""))
    .join("\n");

function withoutRustTests(text: string): string {
  const kept: string[] = [];
  let end: string | null = null;
  let after: string | null = null;
  for (const line of text.split("\n")) {
    if (end !== null) {
      if (line.trimEnd() === end) end = null;
      continue;
    }
    if (
      after !== null &&
      line.startsWith(after + "mod ") &&
      line.trimEnd().endsWith("{")
    ) {
      end = after + "}";
      after = null;
      continue;
    }
    if (line.trim() === "#[cfg(test)]") {
      after = line.slice(0, indent(line));
    } else if (
      line.trim() &&
      !line.trimStart().startsWith("#[") &&
      !line.trimStart().startsWith("//")
    ) {
      after = null;
    }
    kept.push(line);
  }
  return end ? text : kept.join("\n");
}

const prepared =
  (check: (text: string) => boolean) =>
  (text: string): boolean => {
    let t = shortLines(text.slice(0, MAX_TEXT)).replace(
      /[\w$]{100,}/g,
      "_".repeat(20),
    );
    if (t.includes("#[cfg(test)]")) t = withoutRustTests(t);
    return check(shortLines(t.replace(/\n[ \t]{1,80}(?=\.\w)/g, "")));
  };

function scope(text: string, start: number): string {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  text = text.slice(0, start + MAX_SCOPE);
  const end = text.indexOf("\n", start);
  if (end < 0) return text.slice(start);
  const depth = indent(text.slice(lineStart, end));
  let pos = end + 1;
  while (depth && pos < text.length) {
    const found = text.indexOf("\n", pos);
    const nxt = found < 0 ? text.length : found;
    const line = text.slice(pos, nxt);
    if (line.trim() && indent(line) < depth) break;
    pos = nxt + 1;
  }
  return text.slice(start, depth ? pos : undefined);
}

function lineAt(text: string, pos: number): string {
  const end = text.indexOf("\n", pos);
  return text.slice(
    text.lastIndexOf("\n", pos - 1) + 1,
    end < 0 ? text.length : end,
  );
}

const WRAPPED =
  "(?:\\s|&|await\\b|[\\x22\\x27][^\\x22\\x27]*[\\x22\\x27]\\s*\\+|\\x60[^\\x60$]*\\$\\{" +
  "|(?:\\[\\]byte|string|bytes|cmp\\.Or|strings\\.\\w+|hex\\.EncodeToString|base64\\.\\w+\\.EncodeToString|Buffer\\.from" +
  "|new TextEncoder\\(\\)\\.encode|(?:\\w+::)*Nonce::\\w+|rand\\.New|fmt\\.Sprintf\\([^,]*,)\\(?(?<=[(,]))*(?:\\w+(?:\\.|::))*";

interface Assignment {
  name: string;
  start: number;
  end: number;
  matched: string;
}

function* setFrom(
  text: string,
  source: string,
  flags = "",
): Generator<Assignment> {
  let count = 0;
  for (const m of text.matchAll(new RegExp(source, "g" + flags))) {
    if (count++ === MAX_NAMES) return;
    const before = text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index);
    const name = new RegExp(
      String.raw`(?<![\w$.])([A-Za-z_$][\w$]*)(?:, \w+)?(?:\s?:\s?[^=:]{1,60})?\s?:?=(?!=)${WRAPPED}$`,
    ).exec(before);
    if (name)
      yield {
        name: name[1],
        start: m.index,
        end: m.index + m[0].length,
        matched: m[0],
      };
  }
}

const assigned = (text: string, source: string, flags = "") =>
  [...setFrom(text, source, flags)].map((a) => ({
    name: a.name,
    scope: scope(text, a.end),
  }));

const FUNCTION = new RegExp(
  String.raw`\b(?:func|function|def|fn)\s+(?:\([^)]*\)\s*)?([\w$]+)` +
    String.raw`|\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]{1,80})?=\s*(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>)` +
    String.raw`|^\s*(?:(?:public|private|protected|static|override|readonly|async)\s+)*` +
    String.raw`(?!(?:if|for|while|switch|catch|with|function)\b)([\w$]+)\s*` +
    String.raw`(?:=\s*(?:async\s*)?\(|\([^;\n]{0,300}\)\s*(?::[^={\n]{1,80})?\{\s*$)`,
  "g",
);

function* enclosingFunctions(
  text: string,
  pos: number,
): Generator<{ name: string; depth: number }> {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  let depth = indent(text.slice(lineStart, pos) + "x");
  const window = text
    .slice(Math.max(0, lineStart - 8000), lineStart)
    .split("\n");
  for (let i = window.length - 1; i >= 0; i--) {
    if (!depth) break;
    const line = window[i];
    if (!line.trim() || indent(line) >= depth) continue;
    depth = indent(line);
    for (const m of line.matchAll(FUNCTION))
      yield { name: m.slice(1).join(""), depth };
  }
}

function enclosingNames(text: string, pos: number): string[] {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const names = [
    ...text
      .slice(lineStart, pos)
      .matchAll(/([\w$]+)(?:\s?:[^=\n]{1,60})?\s?:?=(?!=)/g),
  ].map((m) => m[1]);
  for (const fn of enclosingFunctions(text, pos)) names.push(fn.name);
  return names;
}

const CRED_WORD = String.raw`(?:authoriz|signature|token|secret|api[-_]?key|passw)`;
const NOT_CRED = String.raw`(?![\w.-]*(?:tokens|tokeniz|(?:token|secret|key|password|signature)[-_]?(?:count|limit|budget|usage|type|id|name|version|hint|alg|expir|kind|source|format)|(?:page|next|skip|continuation|sync|resume)[-_]?token))`;
const CRED_KEY = String.raw`(?i:${NOT_CRED}[\w.-]{0,40}?${CRED_WORD}[\w.-]{0,40})`;
const REQ = String.raw`(?<![\w$])(?:(?:c|ctx|context)\.)?req(?:uest)?`;
const RECEIVED = [
  String.raw`\b(?:r|req|request|c|ctx)\.(?:Header(?:\(\))?\.Get|GetHeader|FormValue|PostFormValue|URL\.Query\(\)\.Get)\(\x22${CRED_KEY}\x22\)`,
  String.raw`${REQ}\.(?:headers\.get|META\.get|header|get|query)\([\x22\x27]${CRED_KEY}[\x22\x27](?:,[^)\n]{0,20})?\)`,
  String.raw`${REQ}\.(?:headers|query|cookies|META)(?:\.${CRED_KEY}|\[[\x22\x27]${CRED_KEY}[\x22\x27]\])`,
  String.raw`(?:\bheaders\(\)|(?<!\.)\bheaders|${REQ}\.headers)\.get\((?:\x22${CRED_KEY}\x22|[\w:]{0,20}(?i:AUTHORIZATION))\)`,
].join("|");
const MAC = String.raw`\bcreateHmac\([^;\n]{0,200}\.digest\([^)\n]{0,20}\)|\bhmac\.new\([^\n]{0,200}\.(?:hex)?digest\(\)|\bhex::encode\(\w+\.finalize\(\)\.into_bytes\(\)\)|\bhmac::sign\([^;\n]{0,80}\)`;
const MAC_STARTED = String.raw`\bhmac\.[Nn]ew\(|\bcreateHmac\(`;
const FIXED = String.raw`(?:nil|null|undefined|void 0|None|[Tt]rue|[Ff]alse|-?\d+|\x22[^\x22\n]*\x22|\x27[^\x27\n]*\x27|\x60\x60|Some\(\x22[^\n]*)`;
const EQ = String.raw`\s*[!=]==?(?!=)`;
const COMPARES = /[!=]=|\.Equal|\.equals\(|\.compare\(/;

function compares(text: string, value: string, same: string[] = []): boolean {
  const v = String.raw`(?:${value})(?:\.(?:as_ref|to_string|toString|trim|as_bytes)\([^)\n]{0,20}\))?`;
  const comparison = new RegExp(
    String.raw`(?<!len\()${v}\)*${EQ}(?!\s*${FIXED}(?!\s*\+|[\w.]))\s*(?:\w+\()?(?<right>[\w$]*)` +
      String.raw`|(?<!\S)(?<left>[^\s!=&|]{1,80})${EQ}\s*(?:Some\()?${v}(?![\w$.\[(])` +
      String.raw`|\b(?:bytes\.Equal|strings\.EqualFold|Buffer\.compare)\((?![^;\n]*,\s*\x22[^\x22\n]*\x22\))[^;\n]{0,80}?${v}(?!\[)` +
      String.raw`|${v}\.equals\(`,
  );
  const fixed = new RegExp(String.raw`^(?:${FIXED})$`);
  let pos = 0;
  for (const line of text.split("\n")) {
    if (COMPARES.test(line)) {
      const m = comparison.exec(line);
      const side = m?.groups?.right || m?.groups?.left || "";
      if (
        m &&
        !same.includes(side) &&
        !(m.groups?.left && fixed.test(m.groups.left.replace(/^\(+/, ""))) &&
        !/confirm|repeat|retype/i.test(line) &&
        !enclosingNames(text, pos + m.index).includes("RoundTrip")
      ) {
        return true;
      }
    }
    pos += line.length + 1;
  }
  return false;
}

function cutFrom(text: string, name: string): string[] {
  const cut = String.raw`strings\.(?:TrimPrefix|CutPrefix)\(`;
  const n = name_(name);
  return [
    ...text.matchAll(
      new RegExp(String.raw`(\w+)(?:, \w+)? :?= ${cut}${n}`, "g"),
    ),
    ...text.matchAll(
      new RegExp(String.raw`${n}(?:, \w+)? :?= ${cut}(\w+)`, "g"),
    ),
  ].map((m) => m[1]);
}

const preparedUnsafeCompare = prepared((text) => {
  if (!/(?:hmac|header|query|cookies|FormValue|BasicAuth|META)/i.test(text))
    return false;
  const values = `${MAC}|${RECEIVED}`;
  if (compares(text, values)) return true;
  let budget = MAX_NAMES;
  const take = () => --budget >= 0;
  for (const { name, scope } of assigned(text, values)) {
    if (compares(scope, name_(name), cutFrom(text, name))) return true;
  }
  for (const { name, scope } of assigned(text, MAC_STARTED)) {
    const done = String.raw`${name_(name)}\.(?:Sum|(?:hex)?digest)\([^)\n]{0,20}\)`;
    if (compares(scope, done)) return true;
    for (const { name: mac, scope: rest } of assigned(scope, done)) {
      if (!take()) return false;
      if (compares(rest, name_(mac))) return true;
    }
  }
  for (const m of text.matchAll(/\w+, (\w+), \w+ :?= \w+\.BasicAuth\(\)/g)) {
    if (!take()) return false;
    if (
      m[1] !== "_" &&
      compares(scope(text, m.index + m[0].length), name_(m[1]))
    )
      return true;
  }
  return false;
});

const SECRET_NAME = String.raw`(?:secret|password|passwd|api_?key|csrf\w*|otp|code_?verifier|oauth_?state|(?:csp|oauth|oidc)_?nonce|(?:reset|verification|invite|auth|login)_?code|(?:access|auth|session|refresh|bearer|reset|invite|api|login|verification)_?token|(?:signing|encryption|hmac|mac|aes|private|master)_?key)`;
const NAMED_SECRET = new RegExp(
  String.raw`^(?!is|has|show)\w*${SECRET_NAME}(?:_?bytes)?$`,
  "i",
);
const MAKES_SECRET = new RegExp(
  String.raw`(?:gen|new|make|create|random|mint)\w*${SECRET_NAME}$`,
  "i",
);
const MAKES_TOKEN = new RegExp(
  String.raw`(?:gen|new|make|create|mint)\w*(?:${SECRET_NAME}|token|session_?id)$`,
  "i",
);
const GO_RANDOM = String.raw`\.(?:Int[nN]|Int(?=\(\))|Int(?:31|63|32|64)[nN]?|Uint\w*|Float\w+|Perm)\(`;
const WEAK_RANDOM_SOURCE =
  String.raw`\bMath\.random\(\)|(?<![\w.])m?rand${GO_RANDOM}` +
  String.raw`|(?<![\w.])random\.(?:choices?|sample|rand(?:int|range|bytes|om)|getrandbits|uniform)\(` +
  String.raw`|\bfastrand::\w+\(|\bSmallRng::\w+\(|\w::seed_from_u64\(`;
const NOT_SECRET_LINE = /jitter|backoff|sleep|delay|timeout|\bawait\b|=>\s*\{/i;
const PICKS_ONE =
  /(?:=|:|return)\s*(?:&?[\w.]+(?:\[|\.choose\(|\.get\()|random\.choice\([\w.]*(?i:keys|tokens|secrets|passwords)\))/;
const KEPT = String.raw`(?!\(|\.(?!(?:String|to|join|slice|sub|iter|into|reverse|hex|concat)))`;

function goesOn(expression: string): boolean {
  if (expression.includes(";")) return false;
  const open = (expression.match(/[{([]/g) ?? []).length;
  const close = (expression.match(/[)\]}]/g) ?? []).length;
  if (open > close) return true;
  const lines = expression.split("\n");
  return lines
    .slice(0, -1)
    .every(
      (_, i) =>
        /(\+|\?|:|\||&)$/.test(lines[i].trimEnd()) ||
        /^(\+|\?|:|\||&)/.test(lines[i + 1].trimStart()),
    );
}

function returned(text: string, pos: number, depth: number): boolean {
  const start = text.lastIndexOf("\n", pos - 1) + 1;
  const before = text.slice(Math.max(start - 300, 0), pos).split(/\breturn\b/);
  if (before.length > 1 && goesOn(before[before.length - 1])) return true;
  const found = text.indexOf("\n", pos);
  const end = found < 0 ? text.length : found;
  const rest: string[] = [];
  for (const line of text.slice(end, end + 4000).split("\n")) {
    if (line.trim() && indent(line) <= depth) break;
    rest.push(line);
  }
  const restText = rest.join("\n");
  const held = [
    ...text
      .slice(start, pos)
      .matchAll(
        /([\w$]+)(?:\[[^\]\n]*\])?(?:\s?:[^=\n:]{1,40})?\s?[:+]?=(?!=)|\b([\w$]+)\.(?:push\w*|append|Write\w+)\(/g,
      ),
  ];
  if (held.length === 0) {
    return (
      !restText.replace(/^[\s)\]};,]+|[\s)\]};,]+$/g, "") &&
      !/^\s*(?:if|for|while)\b/.test(text.slice(start, pos))
    );
  }
  for (const name of held[held.length - 1].slice(1).filter(Boolean)) {
    if (
      new RegExp(
        String.raw`\breturn\b[^\n;]*${name_(name)}${KEPT}|\n\s*${name_(name)}(?:\.\w+\([^()\n]*\))*\s*$`,
      ).test(restText)
    ) {
      return true;
    }
    const into = [
      ...restText.matchAll(
        new RegExp(
          String.raw`^\s*(?:(?:const|let|var)\s)?([\w$]+)(?:\[[^\]\n]*\])?\s?[:+]?=(?!=)[^\n]*${name_(name)}`,
          "gm",
        ),
      ),
    ].slice(0, 3);
    for (const m of into) {
      if (
        new RegExp(String.raw`\breturn\b[^\n;]*${name_(m[1])}${KEPT}`).test(
          restText,
        )
      )
        return true;
    }
  }
  return false;
}

const preparedWeakRandom = prepared((text) => {
  let weak = WEAK_RANDOM_SOURCE;
  for (const { name } of setFrom(text, String.raw`rand\.NewSource\(`)) {
    weak += `|${name_(name)}${GO_RANDOM}`;
  }
  let count = 0;
  for (const m of text.matchAll(new RegExp(weak, "g"))) {
    if (count++ === MAX_NAMES) break;
    const start = text.lastIndexOf("\n", m.index - 1) + 1;
    const line = lineAt(text, m.index);
    if (
      NOT_SECRET_LINE.test(line) ||
      (PICKS_ONE.test(line) && !/\]\s*=|\+=/.test(line))
    )
      continue;
    let before = line.slice(0, m.index - start);
    for (let i = 0; i < 3; i++)
      before = before.replace(/\{[^{}]*\}|\([^()]*\)/g, " ");
    const targets = [
      ...before.matchAll(
        /([\w$]+)(?:\[\w+\])?(?:(?:\s?:\s?[\w.<>\[\]| ]{1,40})?\s?[:+]?=(?!=)|\s?:(?!:))/g,
      ),
    ].map((x) => x[1]);
    const asText =
      !m[0].startsWith("Math") || /toString|String\(|floor\(|\$\{/.test(line);
    if (
      asText &&
      targets.length &&
      NAMED_SECRET.test(targets[targets.length - 1])
    )
      return true;
    if (/(?:Key|Secret)::\w+\([^;\n]{0,60}$/.test(before)) return true;
    const makes =
      m[0].startsWith("Math") || m[0].startsWith("random.")
        ? MAKES_SECRET
        : MAKES_TOKEN;
    const names = [
      ...before.matchAll(/([\w$]+)(?:\s?:[^=\n]{1,60})?\s?:?=(?!=)/g),
    ].map((x) => x[1]);
    if (
      names.some((n) => makes.test(n)) ||
      [...enclosingFunctions(text, m.index)].some(
        ({ name, depth: d }) => makes.test(name) && returned(text, m.index, d),
      )
    ) {
      return true;
    }
    if (/^fastrand::fill\(/.test(m[0])) {
      const filled = /^&mut (\w+)/.exec(
        text.slice(m.index + m[0].length, m.index + m[0].length + 80),
      );
      if (filled && NAMED_SECRET.test(filled[1])) return true;
    }
  }
  for (const { name, scope } of assigned(
    text,
    String.raw`rand\.NewSource\(|\bSmallRng::\w+\(|\w::seed_from_u64\(`,
  )) {
    for (const m of scope.matchAll(
      new RegExp(
        String.raw`${name_(name)}\.(?:Read|fill_bytes|fill)\((?:&mut )?(\w+)` +
          String.raw`|(?<!\w)(\w+)(?:: ?\w+)? = ${name_(name)}\.gen`,
        "g",
      ),
    )) {
      if (NAMED_SECRET.test(m[1] || m[2])) return true;
    }
  }
  if (text.includes('"math/rand') && !text.includes('"crypto/rand"')) {
    for (const m of text.matchAll(/(?<![\w.])rand\.Read\((\w+)/g)) {
      if (
        NAMED_SECRET.test(m[1]) ||
        [...enclosingNames(text, m.index)].some((n) => MAKES_TOKEN.test(n))
      ) {
        return true;
      }
    }
  }
  return false;
});

const FIXED_BYTES = [
  String.raw`\bBuffer\.alloc\(\w+(?:, *0)?\)`,
  String.raw`\bBuffer\.from\((?:[\x22\x27][^\x22\x27\n]*[\x22\x27][^)\n]{0,20}|\[[\d, x]+\])\)`,
  String.raw`\bnew Uint8Array\((?:\d+|[A-Z_]+)\)`,
  String.raw`\bmake\(\[\]byte,[^)\n]{1,40}\)+`,
  String.raw`\[\]byte\(\x22[^\x22\n]*\x22\)`,
  String.raw`\[0(?:u8)?; ?\w+\]`,
  String.raw`\bNonce::default\(\)`,
  String.raw`\bb(?:\x22[^\x22\n]+\x22|\x27[^\x27\n]+\x27)(?:\s*\*\s*\w+\b)?`,
  String.raw`\bbytes\((?:\d+|[A-Z_]+)\)`,
].join("|");
const ALL_OF_IT = String.raw`(?!\s*[+*]|\.join)`;
const CIPHER_JS = String.raw`\bcreateCipheriv\(\s*[\x22\x27][\w-]*(?i:gcm|ccm|ctr|chacha20)[\w-]*[\x22\x27],\s*[^,\n]{1,80},\s*`;
const NONCE_CALLS = [
  `${CIPHER_JS}NONCE`,
  String.raw`\.encrypt\(\s*\{(?=[^}]{0,200}(?i:gcm|ctr))(?:[^}]{0,200}?\biv:\s*|[^}]{0,200}?(?<=[{,\s])(?=iv\s*[,}]))NONCE`,
  String.raw`(?<!box)\.Seal\([^,\n]{1,60},\s*NONCE`,
  String.raw`\bcipher\.NewCTR\(\w+,\s*(?!make)NONCE`,
  String.raw`\bmodes\.(?:CTR|GCM)\(\s*NONCE`,
  String.raw`\bAES\.new\([^)\n]{0,80}\bnonce=NONCE(?![^\n]*initial_value)`,
  String.raw`\.(?:encrypt|seal)\w*\(\s*&?(?:\w+::)*Nonce::\w+\(\s*&?NONCE`,
  String.raw`\.(?:encrypt|seal)\w*\(\s*&?NONCE\.into\(\)`,
  String.raw`\.(?:encrypt|seal)\w*\(\s*&?(?=\w*(?i:nonce))NONCE`,
].join("|");
const AEAD_PY = String.raw`\b(?:AESGCM|AESCCM|ChaCha20Poly1305)\(`;
const ONE_MESSAGE_KEY = /(?:hkdf|x25519|ecdh|ephemeral|gcm[-_]?siv)/i;
const PASSWORD_KEY = /(?:argon2|scrypt|pbkdf)/i;
const RANDOM_SALT = new RegExp(
  String.raw`salt\w*(?::[^=\n]{1,40})?\s*:?=[^\n]{0,200}rand|rand[\w.]{0,40}\([^\n]{0,200}salt`,
  "i",
);

const preparedFixedNonce = prepared((text) => {
  if (!/createCipheriv|encrypt|eal\w*\(|NewCTR\(|modes\.|AES\.new/.test(text))
    return false;
  if (
    ONE_MESSAGE_KEY.test(text) ||
    (PASSWORD_KEY.test(text) && RANDOM_SALT.test(text))
  )
    return false;
  let calls = NONCE_CALLS;
  if (new RegExp(AEAD_PY).test(text)) {
    calls += String.raw`|(?<!\))\)\.encrypt\(\s*NONCE(?=\s*,)`;
  }
  const inPlace = replaceAllL(calls, "NONCE", `(${FIXED_BYTES})${ALL_OF_IT}`);
  if (
    new RegExp(
      `${inPlace}|${CIPHER_JS}(?:\x22[^\x22\n]+\x22|\x27[^\x27\n]+\x27)`,
    ).test(text)
  ) {
    return true;
  }
  for (const { name, scope } of assigned(
    text,
    `(${FIXED_BYTES})${ALL_OF_IT}`,
  )) {
    const first = new RegExp(name_(name)).exec(scope);
    const call =
      first &&
      new RegExp(replaceAllL(calls, "NONCE", `${name_(name)}(?!\s*\+)`)).exec(
        scope,
      );
    if (
      call &&
      first &&
      call.index <= first.index &&
      first.index < call.index + call[0].length &&
      !(
        /\b(?:for|while)\b/.test(scope.slice(0, call.index)) &&
        new RegExp(name_(name)).test(scope.slice(call.index + call[0].length))
      )
    ) {
      return true;
    }
  }
  return false;
});

const SIGNS = new RegExp(
  String.raw`^(?!.*(?:assign|design|signup|signal|machine|macro|author(?!i[sz])))\w*(?:sig|mac|verify|expected|auth)`,
  "i",
);
const KEY_VAR = String.raw`[\w.]*(?i:secret(?:_?key)?|(?:signing|hmac|mac|shared)_?key)`;
const HASHED_FIRST = [
  String.raw`\bcreateHash\([\x22\x27](?i:sha-?(?:1|256|512)|md5)[\x22\x27]\)\.update\((?:${KEY_VAR}\s*\+(?!\s*\w*(?i:salt))|\x60\$\{${KEY_VAR}\}[^\x60\n]*\$\{|${KEY_VAR}\)\.update\(|Buffer\.concat\(\[${KEY_VAR},)`,
  String.raw`\b(?:sha256|sha512|sha1|md5)\.Sum\d*\((?:\[\]byte\(${KEY_VAR}\s*\+(?!\s*\w*(?i:salt))|append\((?:\[\]byte\()?${KEY_VAR}\b)`,
  String.raw`\bhashlib\.(?:sha256|sha512|sha1|md5)\((?:\(?${KEY_VAR}(?:\.encode\(\))?\s*\+(?!\s*\w*(?i:salt))|f[\x22\x27]\{${KEY_VAR}\}[^\x22\x27\n]*\{)`,
  String.raw`\b(?:Sha256|Sha512|Sha1|Md5)::(?:new\(\)\.chain_update\(&?${KEY_VAR}\)\.chain_update|new_with_prefix\(&?${KEY_VAR}\)\.chain_update|digest\(&?\[&?${KEY_VAR},)`,
].join("|");
const HASH_STARTED =
  String.raw`\bcreateHash\([\x22\x27](?i:sha-?(?:1|256|512)|md5)[\x22\x27]\)\s*(?:;|$)|\b(?:sha256|sha512|sha1|md5)\.New\(\)` +
  String.raw`|\bhashlib\.(?:sha256|sha512|sha1|md5)\(|\b(?:Sha256|Sha512|Sha1|Md5)::new\(\)\s*;`;

const preparedHashAsMac = prepared((text) => {
  if (
    !new RegExp(String.raw`secret|(?:signing|hmac|mac|shared)_?key`, "i").test(
      text,
    )
  )
    return false;
  for (const m of text.matchAll(new RegExp(HASHED_FIRST, "g"))) {
    if ([...enclosingNames(text, m.index)].some((n) => SIGNS.test(n)))
      return true;
  }
  for (const a of setFrom(text, HASH_STARTED, "m")) {
    const rest = text.slice(a.end, a.end + 400);
    const n = name_(a.name);
    const keyed = String.raw`${n}\.(?:update|write|Write)\((?:\[\]byte\()?&?${KEY_VAR}[^\n+]*\)`;
    const keyedFirst = new RegExp(
      String.raw`${KEY_VAR}(?:\.encode\(\))?\)\s*\n\s*${n}\.update\(`,
    ).exec(rest);
    if (
      (keyedFirst ||
        new RegExp(
          String.raw`[\s;)]*${keyed}[;\s]*${n}\.(?:update|write|Write)\(`,
        ).test(rest)) &&
      [...enclosingNames(text, a.start)].some((x) => SIGNS.test(x))
    ) {
      return true;
    }
  }
  return false;
});

const preparedJwtNotVerified = prepared((text) => {
  if (
    new RegExp(
      String.raw`\bjwt\.(?:verify|decode)\([^;]{0,200}\balgorithms\s*[:=]\s*\[[^\]]{0,100}[\x22\x27]none[\x22\x27]` +
        String.raw`|\bUnsecuredJWT\.decode\(|\bInsecureSkipSignatureCheck:\s*true|\breturn jwt\.UnsafeAllowNoneSignatureType\b` +
        String.raw`|\balgorithms=\[jwt\.get_unverified_header\(`,
    ).test(text)
  ) {
    return true;
  }
  const unchecked = String.raw`\bjwt\.decode\((?:[^()]|\([^()]*\)){0,200}?[\x22\x27]verify_signature[\x22\x27]\s*:\s*False(?:[^()]|\([^()]*\)){0,100}\)(?!\s*(?:\[|\.get\()[\x22\x27](?:exp|iat)[\x22\x27])`;
  const without = text.replace(new RegExp(unchecked, "g"), "");
  if (
    new RegExp(unchecked).test(text) &&
    !new RegExp(
      String.raw`\bjwt\.decode\((?![^\n]{0,200}\bverify(?:_signature[\x22\x27]\s*:|=)\s*False)`,
    ).test(without)
  ) {
    return true;
  }
  for (const { name, scope } of assigned(
    text,
    String.raw`\bjwt\.get_unverified_header\(`,
  )) {
    const used = new RegExp(
      String.raw`\balgorithms=\[${name_(name)}(?:\[|\.get\()`,
    ).exec(scope);
    if (
      used &&
      !new RegExp(String.raw`\b(?:if|assert)\b[^\n]{0,200}\balg`).test(
        scope.slice(0, used.index),
      )
    ) {
      return true;
    }
  }
  return false;
});

const ENV_DEFAULT = [
  String.raw`\bos\.Getenv\(`,
  String.raw`\bprocess\.env(?:\.\w+|\[[\x22\x27]\w+[\x22\x27]\])\s*(?:\|\||\?\?)\s*[\x22\x27]`,
  String.raw`\bos\.(?:getenv|environ\.get)\([\x22\x27]\w+[\x22\x27](?:,\s*[\x22\x27]|\)\s*or\s*[\x22\x27])`,
  String.raw`\benv::var\([^)\n]{1,60}\)\.unwrap_or(?:_default\(\)|\(\x22|\(String::new|_else\(\|_\|\s*(?:\x22|String::))`,
].join("|");
const VERIFY_CALLS = [
  String.raw`\bhmac\.New\(\w[\w.]*,\s*(?:\[\]byte\()?(?:%s)`,
  String.raw`\bsubtle\.ConstantTimeCompare\([^\n]{0,60}?(?:%s)`,
  String.raw`\*jwt\.Token\)[^\n]{0,60}\{\s*return (?:\[\]byte\()?(?:%s)`,
  String.raw`\bcreateHmac\([^,\n]{1,30},\s*(?:%s)`,
  String.raw`\btimingSafeEqual\([^\n]{0,80}?(?:%s)`,
  String.raw`\bjwt(?:\.v|V)erify\(\s*[\w.]+,\s*(?:%s)`,
  String.raw`\bhmac\.(?:new|digest)\((?:bytes\()?(?:%s)`,
  String.raw`\bhmac\.new\([^\n]{0,60}\bkey=(?:%s)`,
  String.raw`\b(?:hmac|secrets)\.compare_digest\([^\n]{0,80}?(?:%s)`,
  String.raw`\bjwt\.decode\(\s*[\w.]+,\s*(?:key=)?(?:%s)`,
  String.raw`::new_from_slice\(\s*&?(?:%s)`,
  String.raw`\bhmac::Key::new\([^,\n]{1,40},\s*&?(?:%s)`,
  String.raw`\bDecodingKey::from_secret\(\s*&?(?:%s)`,
  String.raw`\.ct_eq\(\s*&?(?:%s)`,
].join("|");

function checked(name: string, fallbackIsText: boolean): string {
  const n = name_(name);
  if (fallbackIsText) {
    return String.raw`${n}\s*[!=]==?\s*(?:[\x22\x27](?![\x22\x27])|[A-Z]\w+)|${n}\s+(?:not\s+)?in\b|\.includes\(${n}\)`;
  }
  return (
    String.raw`!\s*${n}|\bnot\s+${n}|${n}\s*[!=]==?\s*(?:[\x22\x27]|\w+[,)\s])|\blen\(\s*${n}|${n}\.(?:is_empty|len|length|byteLength)\b` +
    String.raw`|\bif\s*\(?\s*${n}\s*[:)]|\b(?:assert|bool)\b\s*\(?\s*!?${n}|${n}\s*(?:&&|and\b)|\b(?:if|elif)\s+${n}\s+in\b` +
    String.raw`|TrimSpace\(${n}\)\s*==|${n}\.trim\(\)\.is_empty`
  );
}

const preparedFallbackKey = prepared((text) => {
  if (
    !/(?:hmac|jwt|ConstantTime|timingSafeEqual|compare_digest|ct_eq|DecodingKey)/i.test(
      text,
    )
  )
    return false;
  if (new RegExp(replaceAllL(VERIFY_CALLS, "%s", ENV_DEFAULT)).test(text))
    return true;
  for (const a of setFrom(text, ENV_DEFAULT)) {
    const s = scope(text, a.end);
    const isText =
      /["']$/.test(a.matched) &&
      text.charAt(a.end) !== a.matched.charAt(a.matched.length - 1);
    if (
      new RegExp(replaceAllL(VERIFY_CALLS, "%s", name_(a.name))).test(s) &&
      !new RegExp(checked(a.name, isText)).test(s)
    ) {
      return true;
    }
  }
  return false;
});

const preparedTlsNotChecked = prepared((text) => {
  if (
    new RegExp(
      String.raw`\brejectUnauthorized\s*=\s*false|\.InsecureSkipVerify\s*=\s*true|\.InsecureIgnoreHostKey\(\)|\bset_missing_host_key_policy\([^\n]{0,40}(?:AutoAdd|Warning)Policy\b` +
        String.raw`|NODE_TLS_REJECT_UNAUTHORIZED(?:[\x22\x27]\]\s*=|[\x22\x27]?\s*:)\s*[\x22\x27]0` +
        String.raw`|\bfn verify_server_cert\([^{]{0,600}\{\s*Ok\([\w:]{0,80}ServerCertVerified::assertion\(\)\)\s*\}`,
    ).test(text)
  ) {
    return true;
  }
  return Boolean(
    (!text.includes("use_preconfigured_tls") &&
      new RegExp(
        String.raw`\b(?:tls_)?danger_accept_invalid_(?:certs|hostnames)\(true\)`,
      ).test(text)) ||
    (!text.includes("SslAcceptor") &&
      new RegExp(
        String.raw`\bset_verify\((?:\w+::)*SslVerifyMode::NONE\)`,
      ).test(text)),
  );
});

const PASSWORD = String.raw`(?:\w+\.)*(?i:\w*(?:password|passwd|passphrase|pwd))(?!\w|\.length)`;
const FAST_HASH = [
  String.raw`\bhashlib\.(?:md5|sha\d+)\([^\n)]{0,40}${PASSWORD}`,
  String.raw`\bcreateHash\([\x22\x27](?i:md5|sha-?\d+)[\x22\x27]\)\.update\([^\n)]{0,40}${PASSWORD}`,
  String.raw`\b(?:md5|sha1|sha256|sha512)\.Sum\d*\(\[\]byte\([^\n)]{0,40}${PASSWORD}`,
  String.raw`\b(?:Md5|Sha1|Sha256|Sha512)::digest\(&?[^\n)]{0,40}${PASSWORD}`,
].join("|");
const FAST_KDF = new RegExp(
  String.raw`\bbcrypt\.hash(?:Sync|pw)?\([^,\n]{1,60},\s*[4-9]\s*[,)]|\bgensalt\((?:rounds=)?[4-9]\)` +
    String.raw`|\bbcrypt\.GenerateFromPassword\([^,\n]{1,60},\s*(?:[4-9]|bcrypt\.MinCost)\)` +
    String.raw`|\bpbkdf2(?:Sync|\.Key)?\((?:[^,\n]{1,60},\s*){2}[1-9]\d{0,3}\s*,|\bpbkdf2_hmac\((?:[^,\n]{1,60},\s*){3}[1-9]\d{0,3}\s*[,)]` +
    String.raw`|\bPBKDF2HMAC\([^;]{0,200}\biterations=[1-9]\d{0,3}\b`,
);
const NOT_STORED =
  /(?:bcrypt|argon2|scrypt|pbkdf|pwned|hibp|mysql_native|scram|realm|ConstantTimeCompare|timingSafeEqual|compare_digest|ct_eq)/i;
const IMPORT = /^(?:import|from|use)\b[^\n]*|^[^\n]*\brequire\([^\n]*/gm;

const preparedWeakPasswordHash = prepared((text) => {
  if (FAST_KDF.test(text)) return true;
  const stripped = text.replace(IMPORT, "");
  for (const m of stripped.matchAll(new RegExp(FAST_HASH, "g"))) {
    if (
      !NOT_STORED.test(
        stripped.slice(Math.max(m.index - 300, 0), m.index + m[0].length + 300),
      )
    )
      return true;
  }
  return false;
});

const KEY_TEXT = String.raw`(?:\[\]byte\()?b?(?!.(?:-----BEGIN (?:\w+ )?(?:PUBLIC|CERT)|WebAppData|Bitcoin seed))(?:\x22[^\x22\n]{6,}\x22|\x27[^\x27\n]{6,}\x27)(?!\s*[+%]|\.join)`;
const KEY_CALLS = [
  String.raw`\bjwt\.(?:sign|encode)\(\s*(?:[\w.]+|\{[^}]{0,200}\}),\s*KEY`,
  String.raw`\bjwt\.(?:verify|decode)\(\s*[\w.]+,\s*KEY`,
  String.raw`\bcreateHmac\([^,\n]{1,30},\s*KEY`,
  String.raw`\bcreate(?:C|Dec)ipheriv\([^,\n]{1,40},\s*KEY`,
  String.raw`\bhmac\.new\(\s*KEY`,
  String.raw`\bhmac\.New\(\w[\w.]*,\s*KEY`,
  String.raw`\baes\.NewCipher\(KEY`,
  String.raw`\.SignedString\(KEY`,
  String.raw`\bFernet\(KEY`,
  String.raw`\bAES\.new\(KEY`,
  String.raw`\b(?:AESGCM|ChaCha20Poly1305)\(KEY`,
  String.raw`\b(?:Encoding|Decoding)Key::from_secret\(&?KEY`,
].join("|");

const SET = String.raw`^[ \t]*(?:(?:export|const|let|var|final|static|private|public|readonly|pub)\s+)*(?:self\.|this\.)?%s(?:\s?:\s?[^=\n]{1,40})?\s?:?=(?!=)\s*`;

const preparedKeyInCode = prepared((text) => {
  if (new RegExp(replaceAllL(KEY_CALLS, "KEY", KEY_TEXT)).test(text))
    return true;
  const used = new RegExp(
    replaceAllL(
      KEY_CALLS,
      "KEY",
      String.raw`(?:\[\]byte\()?([A-Za-z_]\w*)(?:\.(?:encode|as_ref|as_bytes)\(\))?(?!\s*=|[\w.(\[])`,
    ),
    "g",
  );
  let count = 0;
  for (const m of text.matchAll(used)) {
    if (count++ === MAX_NAMES) break;
    const name = escapeRe(m.slice(1).filter(Boolean)[0]);
    const before = text.slice(Math.max(m.index - MAX_SCOPE, 0), m.index);
    const sets = [
      ...before.matchAll(new RegExp(replaceAllL(SET, "%s", name), "gm")),
    ];
    const found = sets[sets.length - 1];
    if (!found) continue;
    const rest = before.slice(found.index + found[0].length);
    if (
      new RegExp(`${KEY_TEXT}\\)?\\s*(?:[;\n#]|//|$)`).test(rest) &&
      scope(before, found.index + found[0].length).length === rest.length &&
      !new RegExp(
        String.raw`\b(?:def|func|function|fn)\b[^\n]*\b${name}\b`,
      ).test(rest)
    ) {
      return true;
    }
  }
  return false;
});

const has = (source: string) =>
  prepared((text: string) => new RegExp(source).test(text));

// ---------------------------------------------------------------------------
// Rule list
// ---------------------------------------------------------------------------

type Rule = {
  ruleName: string;
  reminder: string;
  pathFilter?: (path: string) => boolean;
  pathCheck?: (path: string) => boolean;
  substrings?: string[];
  regex?: RegExp;
  check?: (content: string) => boolean;
};

const CRYPTO_PATTERNS: Rule[] = [
  {
    ruleName: "server_not_verified",
    pathFilter: CODE,
    check: preparedTlsNotChecked,
    reminder:
      "⚠️ Security Warning: The server's certificate or SSH host key is not checked, so it can be impersonated. Trust its CA, or check the certificate or host key yourself.",
  },
  {
    ruleName: "timing_unsafe_compare",
    pathFilter: CODE,
    check: preparedUnsafeCompare,
    reminder:
      "⚠️ Security Warning: Comparing a MAC, token or password with an ordinary comparison lets an attacker guess it from response times. Use hmac.Equal or subtle.ConstantTimeCompare (Go), crypto.timingSafeEqual (Node), hmac.compare_digest (Python), or Mac::verify_slice or subtle::ConstantTimeEq (Rust).",
  },
  {
    ruleName: "weak_random_secret",
    pathFilter: CODE,
    check: preparedWeakRandom,
    reminder:
      "⚠️ Security Warning: This secret comes from a predictable random number generator. Use crypto/rand (Go), crypto.randomBytes or crypto.getRandomValues (JavaScript), secrets (Python), or OsRng or getrandom (Rust).",
  },
  {
    ruleName: "broken_cipher",
    pathFilter: CODE,
    check: has(
      String.raw`\b(?:DES3?|ARC[24]|Blowfish|CAST)\.new\(|\balgorithms\.(?:TripleDES|ARC4|Blowfish|IDEA|SEED|CAST5)\(|\b(?:des\.New(?:TripleDES)?|rc4\.New|blowfish\.New(?:Salted)?)Cipher\(|\b(?:Des|TdesEde[23]|Rc4|Blowfish)::new|` +
        String.raw`\bcreateCipheriv\(\s*[\x22\x27](?i:des|rc[24]|bf|blowfish)[\w-]*[\x22\x27]|\bCryptoJS\.(?:mode\.ECB\b|(?:DES|TripleDES|RC4)\.encrypt\()`,
    ),
    reminder:
      "⚠️ Security Warning: ECB, DES, Triple DES, RC2, RC4 and Blowfish are broken. Use AES-GCM or ChaCha20-Poly1305.",
  },
  {
    ruleName: "fixed_nonce",
    pathFilter: CODE,
    check: preparedFixedNonce,
    reminder:
      "⚠️ Security Warning: This nonce is the same for every message, which breaks the encryption once the key is used twice. Use a random value or a counter for each message.",
  },
  {
    ruleName: "hash_as_mac",
    pathFilter: CODE,
    check: preparedHashAsMac,
    reminder:
      "⚠️ Security Warning: Hashing a secret followed by a message lets an attacker forge the hash of a longer message. Use HMAC.",
  },
  {
    ruleName: "jwt_not_verified",
    pathFilter: CODE,
    check: preparedJwtNotVerified,
    reminder:
      '⚠️ Security Warning: This accepts unsigned JWTs, or lets the token choose how it is checked, so tokens can be forged. Verify the signature with a fixed list of algorithms that does not include "none".',
  },
  {
    ruleName: "fallback_verification_key",
    pathFilter: CODE,
    check: preparedFallbackKey,
    reminder:
      "⚠️ Security Warning: This key or token is empty or a known value when its environment variable is not set, so anyone can pass the check. Fail at startup when it is missing.",
  },
  {
    ruleName: "weak_password_hash",
    pathFilter: CODE,
    check: preparedWeakPasswordHash,
    reminder:
      "⚠️ Security Warning: This password hash is fast, so a stolen hash is quickly guessed. Use Argon2id, scrypt or bcrypt with their recommended cost.",
  },
  {
    ruleName: "key_in_code",
    pathFilter: CODE,
    check: preparedKeyInCode,
    reminder:
      "⚠️ Security Warning: This key is written in the code, so anyone who can read the code can use it. Load it from a secret store or the environment, and replace it if it was ever used.",
  },
  {
    ruleName: "weak_key_size",
    pathFilter: CODE,
    check: has(
      String.raw`\bgenerate_private_key\([^)]{0,80}?(?:key_size=|65537,\s*)(?:512|768|1024)\b|\bRSA\.generate\((?:512|768|1024)\b|\brsa\.GenerateKey\([^,\n]{1,40},\s*(?:512|768|1024)\)|\bmodulusLength:\s*(?:512|768|1024)\b|\bRsaPrivateKey::new\([^,\n]{1,40},\s*(?:512|768|1024)\)|\bRsa::generate\((?:512|768|1024)\)`,
    ),
    reminder:
      "⚠️ Security Warning: RSA keys under 2048 bits can be broken. Use at least 2048 bits, or Ed25519.",
  },
  {
    ruleName: "old_tls_version",
    pathFilter: CODE,
    check: has(
      String.raw`\bssl\.PROTOCOL_(?:SSLv[23]|TLSv1(?:_1)?)\b|\bminimum_version\s*=\s*(?:ssl\.)?TLSVersion\.(?:SSLv3|TLSv1(?:_1)?)\b|\bMinVersion:\s*tls\.Version(?:SSL30|TLS1[01])\b|\bminVersion:\s*[\x22\x27]TLSv1(?:\.1)?[\x22\x27]|\bsecureProtocol:\s*[\x22\x27](?:SSLv[23]|TLSv1(?:_1)?)_(?:client_|server_)?method|\bmin_(?:tls|protocol)_version\((?:Some\()?(?:\w+::)+(?:Sslv3|TLS_1_[01]|Tlsv1[01])\b`,
    ),
    reminder:
      "⚠️ Security Warning: TLS 1.1 and older have known weaknesses. Require TLS 1.2 or later.",
  },
];

const SECURITY_PATTERNS: Rule[] = [
  {
    ruleName: "github_actions_workflow",
    pathCheck: (path) =>
      path.includes(".github/workflows/") &&
      (path.endsWith(".yml") || path.endsWith(".yaml")),
    reminder:
      '⚠️ Security Warning: You are editing a GitHub Actions workflow file. Be aware of these security risks:\n\n1. **Command Injection**: Never use untrusted input (like issue titles, PR descriptions, commit messages) directly in run: commands without proper escaping\n2. **Use environment variables**: Instead of ${{ github.event.issue.title }}, use env: with proper quoting\n3. **Review the guide**: https://github.blog/security/vulnerability-research/how-to-catch-github-actions-workflow-injections-before-attackers-do/\n\nExample of UNSAFE pattern to avoid:\nrun: echo "${{ github.event.issue.title }}"\n\nExample of SAFE pattern:\nenv:\n  TITLE: ${{ github.event.issue.title }}\nrun: echo "$TITLE"\n\nOther risky inputs to be careful with:\n- github.event.issue.body\n- github.event.pull_request.title\n- github.event.pull_request.body\n- github.event.comment.body\n- github.event.review.body\n- github.event.review_comment.body\n- github.event.pages.*.page_name\n- github.event.commits.*.message\n- github.event.head_commit.message\n- github.event.head_commit.author.email\n- github.event.head_commit.author.name\n- github.event.commits.*.author.email\n- github.event.commits.*.author.name\n- github.event.pull_request.head.ref\n- github.event.pull_request.head.label\n- github.event.pull_request.head.repo.default_branch\n- github.event.client_payload.* (repository_dispatch events — attacker can set any field)\n\n4. **Ref injection**: Never use untrusted input in `ref:` parameters of `actions/checkout`. For `client_payload.pr_number`, validate it matches `^[0-9]+$` before using in `ref: refs/pull/${{ ... }}/head`\n- github.head_ref',
  },
  {
    ruleName: "child_process_exec",
    pathFilter: endsWithAny(JS_EXTS),
    substrings: ["execSync("],
    regex: new RegExp(
      String.raw`(?<![a-zA-Z0-9_\.])exec\(|${CHILD_PROCESS_EXEC}`,
    ),
    reminder:
      "⚠️ Security Warning: Using child_process.exec() can lead to command injection vulnerabilities.\n\nexec() runs the command string through a shell, so any user input interpolated into it can inject arbitrary commands. Prefer child_process.execFile() (or spawn()) with an argument array instead of building a shell string.\n\nInstead of:\n  exec(`command ${userInput}`)\n\nUse:\n  import { execFile } from 'node:child_process'\n  execFile('command', [userInput], callback)\n\nWhy execFile/spawn with an argument array is safer:\n- No shell is involved, so shell metacharacters in arguments are not interpreted\n- Arguments are passed directly to the program rather than interpolated into a command string\n\nOnly use exec() if you absolutely need shell features and the input is guaranteed to be safe.",
  },
  {
    ruleName: "new_function_injection",
    pathFilter: endsWithAny(JS_EXTS),
    regex: /new Function(?:Constructor|Ctor)?(?![\w$])/,
    reminder:
      "⚠️ Security Warning: Using new Function() with string interpolation is a CODE INJECTION vulnerability. If any variable is concatenated or interpolated into the function body string, an attacker controlling that variable can execute arbitrary code. Use safe alternatives: for property access use obj[key] or array.reduce((o, k) => o[k], root); for computation use a safe expression parser. NEVER interpolate untrusted strings into new Function() bodies.",
  },
  {
    ruleName: "eval_injection",
    pathFilter: (p) => !endsWithAny(DOC_EXTS)(p),
    regex: new RegExp(
      String.raw`(?<![a-zA-Z0-9_\.])(?!(?<=\$)${PAGE_FUNCTION_CALL})eval\(`,
    ),
    reminder:
      "⚠️ Security Warning: eval() executes arbitrary code and is a major security risk. Use JSON.parse() for data, ast.literal_eval() for Python literals, or a safe expression parser. If this is safe or is explicitly needed, briefly document that in a comment before continuing.",
  },
  {
    ruleName: "react_dangerously_set_html",
    pathFilter: endsWithAny(JS_EXTS),
    substrings: ["dangerouslySetInnerHTML"],
    reminder:
      "⚠️ Security Warning: dangerouslySetInnerHTML can lead to XSS vulnerabilities if used with untrusted content. Ensure all content is properly sanitized using an HTML sanitizer library like DOMPurify, or use safe alternatives.",
  },
  {
    ruleName: "document_write_xss",
    pathFilter: endsWithAny(JS_EXTS),
    substrings: ["document.write"],
    reminder:
      "⚠️ Security Warning: document.write() can be exploited for XSS attacks and has performance issues. Use DOM manipulation methods like createElement() and appendChild() instead.",
  },
  {
    ruleName: "innerHTML_xss",
    pathFilter: endsWithAny(JS_EXTS),
    regex: /\.innerHTML\s*\+?=(?!=)/,
    reminder:
      "⚠️ Security Warning: Setting innerHTML with untrusted content can lead to XSS vulnerabilities. Use textContent for plain text or safe DOM methods for HTML content. If you need HTML support, consider using an HTML sanitizer library such as DOMPurify.",
  },
  {
    ruleName: "pickle_deserialization",
    pathFilter: endsWithAny(PY_EXTS),
    regex:
      /(?<![a-zA-Z0-9_])pickle\.(loads?|Unpickler)\b|(?<![a-zA-Z0-9_])pkl_load\(/,
    reminder: UNSAFE_DESERIALIZATION_REMINDER,
  },
  {
    ruleName: "os_system_injection",
    pathFilter: endsWithAny(PY_EXTS),
    regex: /\bos\.system\s*\(/,
    substrings: ["from os import system"],
    reminder:
      "⚠️ Security Warning: os.system() runs a shell and is a command-injection sink. Use subprocess.run([...]) with a list of arguments instead. If this is safe or is explicitly needed, briefly document that in a comment before continuing.",
  },
  {
    ruleName: "python_subprocess_shell",
    regex:
      /subprocess\.(?:run|call|Popen|check_output|check_call)\(.*shell\s*=\s*True/,
    reminder:
      '⚠️ Security Warning: Using subprocess with shell=True enables command injection.\n\nUNSAFE:\n  subprocess.run(f"ls {user_input}", shell=True)\n  subprocess.call("grep " + pattern, shell=True)\n\nSAFE - pass arguments as a list without shell:\n  subprocess.run(["ls", user_input])\n  subprocess.call(["grep", pattern])\n\nWhen arguments are passed as a list without shell=True, special characters cannot be interpreted as shell metacharacters.',
  },
  {
    ruleName: "go_exec_shell_injection",
    regex: /exec\.Command\(\s*"(?:sh|bash|\/bin\/sh|\/bin\/bash)"/,
    reminder:
      '⚠️ Security Warning: Using exec.Command with a shell interpreter (sh/bash) enables command injection.\n\nUNSAFE:\n  exec.Command("sh", "-c", "ping -c 1 " + host)\n  exec.Command("bash", "-c", fmt.Sprintf("df -h %s", path))\n\nSAFE - pass arguments directly without a shell:\n  exec.Command("ping", "-c", "1", host)\n  exec.Command("df", "-h", path)\n\nWhen arguments are passed directly (not through a shell), special characters in user input cannot be interpreted as shell metacharacters. This prevents command injection entirely.\n\nAdditionally, validate user inputs:\n- For hostnames/IPs: use net.ParseIP() or a hostname regex\n- For file paths: use filepath.Clean() and verify the result is within an allowed directory\n- For numeric values: parse to int/float first',
  },
  {
    ruleName: "unsafe_yaml_load",
    regex: new RegExp(
      String.raw`\byaml\.load\s*\((?![^)\n]{0,80}\bC?Safe|${CALL_ARGS}\bC?SafeLoader\b)`,
    ),
    reminder: UNSAFE_YAML_LOAD_REMINDER,
  },
  {
    ruleName: "node_createcipher_no_iv",
    regex: /\bcrypto\.(createCipher|createDecipher)\b/,
    reminder:
      "⚠️ Security Warning: Use crypto.createCipheriv() / createDecipheriv(). createCipher was removed in Node 22 and derives the key insecurely (no IV, MD5-based KDF).",
  },
  {
    ruleName: "aes_ecb_mode",
    regex:
      /\bAES\.MODE_ECB\b|\bmodes\.ECB\s*\(|[\x22\x27]aes-\d+-ecb[\x22\x27]/,
    reminder:
      "⚠️ Security Warning: Use AES-GCM or AES-CBC with HMAC. ECB mode leaks plaintext structure (identical blocks encrypt to identical ciphertext).",
  },
  {
    ruleName: "tls_verification_disabled",
    regex:
      /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*[\x22\x27]?0|ssl\._create_unverified_context|check_hostname\s*=\s*False/,
    reminder:
      "⚠️ Security Warning: Don't disable TLS verification. This allows MITM attacks. For self-signed dev certs, add the CA to your trust store or use a properly-issued cert.",
  },
  {
    ruleName: "marshal_loads",
    regex: /\bmarshal\.loads?\s*\(/,
    reminder: UNSAFE_DESERIALIZATION_REMINDER,
  },
  {
    ruleName: "shelve_open",
    regex: /\bshelve\.open\s*\(/,
    reminder: UNSAFE_DESERIALIZATION_REMINDER,
  },
  {
    ruleName: "xml_unsafe_parse",
    regex:
      /\b(xml\.etree\.ElementTree|ElementTree|ET)\.(parse|fromstring|XML)\s*\(|\bminidom\.(parse|parseString)\s*\(|\bxml\.sax\.(parse|make_parser)\b/,
    reminder:
      "⚠️ Security Warning: Use defusedxml.ElementTree. Python's stdlib XML parsers are vulnerable to XXE (external entity) and billion-laughs attacks by default.",
  },
  {
    ruleName: "pickle_variants_load",
    regex: /\b(cPickle|cloudpickle|dill)\.(load|loads)\s*\(/,
    reminder: UNSAFE_DESERIALIZATION_REMINDER,
  },
  {
    ruleName: "outerHTML_xss",
    pathFilter: endsWithAny(JS_EXTS),
    regex: /\.outerHTML\s*\+?=(?!=)/,
    reminder:
      "⚠️ Security Warning: Use textContent or sanitize with DOMPurify. outerHTML assignment is an XSS sink equivalent to innerHTML.",
  },
  {
    ruleName: "insertAdjacentHTML_xss",
    pathFilter: endsWithAny(JS_EXTS),
    substrings: [".insertAdjacentHTML("],
    reminder:
      "⚠️ Security Warning: Use insertAdjacentText() or sanitize with DOMPurify. insertAdjacentHTML is an XSS sink.",
  },
  {
    ruleName: "script_src_without_sri",
    regex: new RegExp(
      String.raw`<script\s+(?![^>]{0,400}integrity\s*=)` +
        String.raw`[^>]{0,200}src\s*=\s*[\x22\x27](?:https?:)?//` +
        String.raw`[^\x22\x27]{1,300}[\x22\x27]` +
        String.raw`[^>]{0,100}>`,
    ),
    reminder:
      '⚠️ Security Warning: Add integrity="sha384-..." crossorigin="anonymous" to external script tags. Loading scripts without Subresource Integrity exposes you to CDN compromise.',
  },
  {
    ruleName: "torch_unsafe_load",
    regex: new RegExp(
      String.raw`(?:\btorch\.load|\.torch_load)\s*\(` +
        String.raw`(?![^)\n]{0,200}weights_only\s*=\s*True|${CALL_ARGS}\bweights_only\s*=\s*True)`,
    ),
    reminder: UNSAFE_TORCH_LOAD_REMINDER,
  },
  {
    ruleName: "yaml_unsafe_load_variants",
    regex: /(?:\byaml\.unsafe_load|\.yaml_unsafe_load)\s*\(/,
    reminder: UNSAFE_YAML_LOAD_REMINDER,
  },
  {
    ruleName: "pickle_wrapper_load",
    regex: new RegExp(
      String.raw`\bjoblib\.load\s*\(|\b(?:pd|pandas)\.read_pickle\s*\(|\.cloudpickle_load\s*\(` +
        String.raw`|\b(?:np|numpy)\.load\s*\((?:[^)\n]{0,200}|${CALL_ARGS}\b)allow_pickle\s*=\s*True`,
    ),
    reminder: UNSAFE_DESERIALIZATION_REMINDER,
  },
  ...CRYPTO_PATTERNS,
];

function notebookCellSources(content: string): string | null {
  const stripped = content.replace(/^[\ufeff \t\r\n]+/, "");
  if (!stripped.startsWith("{")) return null;
  try {
    const nb = JSON.parse(content.replace(/^[\ufeff]+/, "")) as {
      cells?: { source?: string | string[] }[];
    };
    return (nb.cells ?? [])
      .map((cell) => {
        const source = cell.source ?? "";
        return typeof source === "string" ? source : source.join("");
      })
      .join("\n");
  } catch {
    return null;
  }
}

export interface PatternMatch {
  rule: string;
  reminder: string;
}

export function checkPatterns(path: string, content: string): PatternMatch[] {
  const normalizedPath = path.replace(/^\//, "");
  let text = content;
  if (normalizedPath.endsWith(".ipynb")) {
    const cells = notebookCellSources(content);
    if (cells !== null) text = cells;
  }
  const matches: PatternMatch[] = [];
  for (const pattern of SECURITY_PATTERNS) {
    if (pattern.pathFilter && !pattern.pathFilter(normalizedPath)) continue;
    let matched = false;
    if (
      pattern.pathCheck &&
      pattern.pathCheck(normalizedPath.replace(/\\/g, "/"))
    )
      matched = true;
    if (!matched && pattern.substrings && text) {
      matched = pattern.substrings.some((s) => text.includes(s));
    }
    if (!matched && pattern.check && text) matched = pattern.check(text);
    if (!matched && pattern.regex && text) matched = pattern.regex.test(text);
    if (matched)
      matches.push({ rule: pattern.ruleName, reminder: pattern.reminder });
  }
  return matches;
}
