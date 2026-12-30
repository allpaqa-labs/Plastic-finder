// Static checks over repro source text. Token-based and linear-time (no full AST parse), returning true only when confident.
// Model-generated inputs can be long, so every pass scans sequentially in O(n) time.
import type { Language } from "../contracts.ts";
import { isCompiled } from "../languages/index.ts";
import { compiledFailsUnconditionally } from "./compiled.ts";

type Kinds = Record<string, Record<string, "function" | "value">>;

interface Token {
  text: string;
  /** String or regex literal. Contents stay in `text` but are never treated as identifiers. */
  literal?: true;
}

const WORD = /[\p{L}\p{N}_$]+/uy;
const OPERATOR = /=>|\.\.\.|\?\.|\?\?|&&|\|\||[=!]==?|[<>+\-*/%&|^:]=|./suy;
const BEFORE_REGEX = /^(?:[(,=:[!&|?{};+\-*%<>~^\n]|=>|&&|\|\||\?\?|[=!]==?|return|typeof|case|await|void)$/;

function tokenize(language: Language, code: string, depth = 0): Token[] {
  const tokens: Token[] = [];
  const js = language === "javascript";
  /** Stack of open `{` counts inside nested template literal `${ ... }` expressions. */
  const templates: number[] = [];
  let at = 0;

  /** Starts just after the opening quote; advances past closing quote and returns literal body. */
  const readString = (quote: string, multiline: boolean): string => {
    const start = at;
    for (; at < code.length; at++) {
      if (code[at] === "\\") at++;
      else if (!multiline && code[at] === "\n") return code.slice(start, at);
      else if (code.startsWith(quote, at)) {
        at += quote.length;
        return code.slice(start, at - quote.length);
      }
    }
    return code.slice(start);
  };
  const readTemplate = () => {
    for (; at < code.length; at++) {
      if (code[at] === "\\") at++;
      else if (code[at] === "`") return void at++;
      else if (code[at] === "$" && code[at + 1] === "{") {
        at += 2;
        return void templates.push(0);
      }
    }
  };
  const readRegex = () => {
    for (let inClass = false; at < code.length && code[at] !== "\n"; at++) {
      if (code[at] === "\\") at++;
      else if (code[at] === "[") inClass = true;
      else if (code[at] === "]") inClass = false;
      else if (code[at] === "/" && !inClass) return void at++;
    }
  };

  while (at < code.length) {
    const c = code[at]!;
    if (c === "\n") {
      tokens.push({ text: "\n" });
      at++;
    } else if (c.trim() === "") {
      at++;
    } else if (js ? code.startsWith("//", at) : c === "#") {
      const end = code.indexOf("\n", at);
      at = end === -1 ? code.length : end;
    } else if (js && code.startsWith("/*", at)) {
      const end = code.indexOf("*/", at + 2);
      at = end === -1 ? code.length : end + 2;
    } else if (js && c === "`") {
      at++;
      tokens.push({ text: "", literal: true });
      readTemplate();
    } else if (js && c === "/" && BEFORE_REGEX.test(tokens.at(-1)?.text ?? "\n") && !tokens.at(-1)?.literal) {
      at++;
      readRegex();
      tokens.push({ text: "", literal: true });
    } else if (c === '"' || c === "'") {
      const triple = !js && code.startsWith(c.repeat(3), at);
      const formatted = !js && /^(f|fr|rf)$/i.test(tokens.at(-1)?.text ?? "");
      at += triple ? 3 : 1;
      const text = readString(triple ? c.repeat(3) : c, triple);
      tokens.push({ text, literal: true });
      if (formatted && depth < 3) {
        // Expressions inside Python f-string `{ ... }` braces are tokenized too.
        for (let open = text.indexOf("{"); open !== -1; ) {
          const close = text.indexOf("}", open);
          if (close === -1) break;
          if (text[open + 1] !== "{") tokens.push(...tokenize(language, text.slice(open + 1, close), depth + 1).filter((t) => t.text !== "\n"));
          open = text.indexOf("{", close);
        }
      }
    } else {
      const pattern = /[\p{L}\p{N}_$]/u.test(c) ? WORD : OPERATOR;
      pattern.lastIndex = at;
      const text = pattern.exec(code)?.[0] ?? c;
      at += text.length;
      if (templates.length > 0 && text === "{") templates[templates.length - 1]!++;
      if (templates.length > 0 && text === "}" && templates[templates.length - 1]!-- === 0) {
        templates.pop();
        readTemplate();
      } else {
        tokens.push({ text });
      }
    }
  }
  return tokens;
}

const is = (token: Token | undefined, ...texts: string[]) => token !== undefined && !token.literal && texts.includes(token.text);
const isName = (token: Token | undefined) => token !== undefined && !token.literal && /^[\p{L}_$]/u.test(token.text);

interface Binding {
  local: string;
  /** Exported name in the target module, or null for a namespace/module import. */
  exported: string | null;
}

/** Splits bindings imported from the target from the remaining body tokens. */
function splitImports(language: Language, tokens: Token[], loaded: readonly string[]): { bindings: Binding[]; body: Token[] } {
  return language === "javascript" ? splitJs(tokens) : splitPython(tokens, loaded);
}

function splitJs(tokens: Token[]) {
  const bindings: Binding[] = [];
  const body: Token[] = [];
  const ours = (t: Token) => /^(\.|\/work\/|file:\/\/\/work\/)/.test(t.text);
  /** Parses a named import/destructuring list like `{ a, b as c, d: e = 1 }`. */
  const named = (list: Token[]) => {
    for (const part of split(list.filter((t) => t.text !== "\n"), ",")) {
      const p = is(part[0], "type") && part.length > 1 && !is(part[1], "as", ":") ? part.slice(1) : part;
      if (!isName(p[0])) continue;
      bindings.push({ local: is(p[1], "as", ":") && isName(p[2]) ? p[2]!.text : p[0]!.text, exported: p[0]!.text });
    }
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (is(t, "import") && !is(tokens[i - 1], ".") && !is(tokens[i + 1], "(", ".")) {
      let end = i + 1;
      while (end < tokens.length && !tokens[end]!.literal && !is(tokens[end], "import", "(", ";")) end++;
      if (tokens[end]?.literal && ours(tokens[end]!)) {
        const clause = tokens.slice(i + 1, end).filter((x) => x.text !== "\n");
        const open = clause.findIndex((x) => is(x, "{"));
        if (open !== -1) named(clause.slice(open + 1).filter((x) => !is(x, "}", "from")));
        for (const part of split(open === -1 ? clause : clause.slice(0, open), ",")) {
          if (is(part[0], "*") && is(part[1], "as") && isName(part[2])) bindings.push({ local: part[2]!.text, exported: null });
          else if (isName(part[0]) && !is(part[0], "from")) bindings.push({ local: part[0]!.text, exported: "default" });
        }
        i = end;
        continue;
      }
    } else if (is(t, "const", "let", "var")) {
      let end = i + 1;
      if (is(tokens[end], "{")) while (end < tokens.length && !is(tokens[end], "}", "const", "let", "var", ";")) end++;
      const pattern = tokens.slice(i + 1, end + 1);
      let j = end + 1;
      if (is(tokens[j++], "=")) {
        if (is(tokens[j], "await")) j++;
        const call = is(tokens[j], "import", "require") && is(tokens[j + 1], "(") && tokens[j + 2]?.literal && is(tokens[j + 3], ")");
        if (call && ours(tokens[j + 2]!) && !is(tokens[j + 4], ".", "[", "?.")) {
          if (is(pattern[0], "{")) named(pattern.slice(1, -1));
          else if (isName(pattern[0])) bindings.push({ local: pattern[0]!.text, exported: null });
          i = j + 3;
          continue;
        }
      }
    }
    body.push(t);
  }
  return { bindings, body };
}

function splitPython(tokens: Token[], loaded: readonly string[]) {
  const bindings: Binding[] = [];
  const body: Token[] = [];
  const parts = new Set(loaded.flatMap((f) => f.replace(/\.py$/, "").split("/")));
  const ours = (path: Token[]) => path.some((t) => parts.has(t.text));
  for (let i = 0; i < tokens.length; i++) {
    const starts = i === 0 || is(tokens[i - 1], "\n", ";", ":");
    if (!starts || !is(tokens[i], "from", "import")) {
      body.push(tokens[i]!);
      continue;
    }
    let end = i;
    for (let open = false; end < tokens.length && (open || !is(tokens[end], "\n", ";")); end++) {
      if (is(tokens[end], "(")) open = true;
      if (is(tokens[end], ")")) open = false;
    }
    const statement = tokens.slice(i, end).filter((t) => !is(t, "\n", "(", ")", "\\"));
    const from = is(tokens[i], "from") ? statement.findIndex((t) => is(t, "import")) : 0;
    const module = statement.slice(1, Math.max(from, 1));
    for (const part of split(statement.slice(from + 1), ",")) {
      const as = part.findIndex((t) => is(t, "as"));
      const path = as === -1 ? part : part.slice(0, as);
      if (path.length === 0 || !ours(from > 0 ? module : path)) continue;
      const name = path.map((t) => t.text).join("");
      const local = as === -1 ? name : (part[as + 1]?.text ?? name);
      bindings.push({ local, exported: from > 0 && !parts.has(name) ? name : null });
    }
    i = end - 1;
  }
  return { bindings, body };
}

function split(tokens: Token[], separator: string): Token[][] {
  const out: Token[][] = [[]];
  for (const t of tokens) {
    if (is(t, separator)) out.push([]);
    else out.at(-1)!.push(t);
  }
  return out;
}

const BRANCH = {
  javascript: new Set(["if", "switch", "while", "for", "catch", "function", "expect", "ok", "rejects", "throws", "=>", "?", "&&", "||", "??"]),
  python: new Set(["if", "while", "for", "except", "assert", "with", "and", "or", "match", "def", "lambda"]),
};
const isAssertion = (text: string) => /^assert|(?:[eE]qual|[mM]atch)$/.test(text);

/** True if the repro has no conditional branches yet unconditionally fails regardless of target behavior. */
export function failsUnconditionally(language: Language, code: string): boolean {
  if (isCompiled(language)) return compiledFailsUnconditionally(language, code);
  const tokens = tokenize(language, code);
  const branches = BRANCH[language as keyof typeof BRANCH];
  if (tokens.some((t) => !t.literal && (branches.has(t.text) || (language === "javascript" && isAssertion(t.text))))) return false;
  const nonzero = (t: Token | undefined) => t !== undefined && !is(t, "0", ")") && (language === "python" || /^[1-9]/.test(t.text));
  return tokens.some((t, i) => {
    if (is(t, language === "javascript" ? "throw" : "raise")) return true;
    if (is(t, "exit", "_exit") && is(tokens[i + 1], "(")) return nonzero(tokens[i + 2]);
    return is(t, "exitCode") && is(tokens[i + 1], "=") && nonzero(tokens[i + 2]);
  });
}

/** True if JS code relies on CommonJS `require()` with no ESM `import`/`export`. */
export function isCommonJs(code: string): boolean {
  const tokens = tokenize("javascript", code);
  const has = (test: (t: Token, i: number) => boolean) => tokens.some(test);
  return has((t, i) => is(t, "require") && is(tokens[i + 1], "(")) && !has((t, i) => is(t, "export") || (is(t, "import") && !is(tokens[i + 1], "(")));
}

/** True if the repro explicitly raises/throws exception `name` (`throw new X` / `raise X`). */
export function throwsItself(language: Language, code: string, name: string): boolean {
  const tokens = tokenize(language, code);
  return tokens.some((t, i) => (is(t, "throw") && is(tokens[i + 1], "new") && is(tokens[i + 2], name)) || (is(t, "raise") && is(tokens[i + 1], name)));
}

/**
 * True if a value exported by the target (constant, regex, lookup table — not a function) participates in a condition.
 * Bare references or logging don't count; unparseable shapes conservatively return false.
 */
export function valueDecides(language: Language, code: string, exports: Kinds): boolean {
  const { bindings, body } = splitImports(language, tokenize(language, code), Object.keys(exports));
  const kinds = new Map<string, "function" | "value">();
  for (const [name, kind] of Object.values(exports).flatMap((e) => Object.entries(e))) {
    if (kinds.get(name) !== "function") kinds.set(name, kind);
  }
  /** Identifiers bound directly to target values, and namespace bindings (whose `.prop` access yields a value). */
  const values = new Set(bindings.filter((b) => b.exported !== null && kinds.get(b.exported) === "value").map((b) => b.local));
  const modules = new Set(bindings.filter((b) => b.exported === null).map((b) => b.local));
  if (values.size === 0 && modules.size === 0) return false;

  const mentionsAt = (i: number): boolean => {
    if (!isName(body[i]) || is(body[i - 1], ".", "?.", "void", "typeof")) return false;
    if (values.has(body[i]!.text)) return true;
    let path = body[i]!.text;
    for (let j = i; j < i + 16 && is(body[j + 1], ".") && isName(body[j + 2]); j += 2) {
      const member = body[j + 2]!.text;
      if (modules.has(path) && kinds.get(member) === "value") return true;
      path += `.${member}`;
    }
    return false;
  };

  // Propagate taint linearly to variables assigned from target values in a single forward pass.
  let assigned: string[] = [];
  let found = false;
  let nesting = 0;
  const finish = () => {
    if (found) for (const name of assigned) values.add(name);
    assigned = [];
    found = false;
  };
  for (const [i, t] of body.entries()) {
    if (is(t, "(", "[")) nesting++;
    if (is(t, ")", "]")) nesting = Math.max(0, nesting - 1);
    if (is(t, ";") || (is(t, "\n") && nesting === 0)) finish();
    else if (nesting === 0 && is(t, "const", "let", "var") && isName(body[i + 1])) assigned.push(body[i + 1]!.text);
    else if (nesting === 0 && is(t, "=") && isName(body[i - 1]) && !is(body[i - 2], ".", ":")) assigned.push(body[i - 1]!.text);
    else found ||= mentionsAt(i);
  }
  finish();

  /** Prefix sum: count of target value mentions strictly before index `i`. */
  const mentions = [0];
  for (const i of body.keys()) mentions.push(mentions[i]! + (mentionsAt(i) ? 1 : 0));
  return conditions(language, body).some(([from, to]) => mentions[to]! > mentions[from]!);
}

/** Token index ranges `[start, end)` corresponding to conditional expressions. */
function conditions(language: Language, body: Token[]): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  if (language === "python") {
    // Scan backwards, tracking the closest terminator at each nesting depth.
    const ends = new Map<number, number>();
    let depth = 0;
    for (let i = body.length - 1; i >= 0; i--) {
      if (is(body[i], ")", "]", "}")) ends.set(depth++, i);
      else if (is(body[i], "(", "[", "{")) depth--;
      else if (is(body[i], "\n", ":", "else", ";")) ends.set(depth, i);
      else if (is(body[i], "if", "elif", "while", "assert")) found.push([i, Math.max(i, Math.min(ends.get(depth) ?? body.length, ends.get(depth - 1) ?? body.length))]);
    }
    return found;
  }
  const opened: number[] = [];
  let start = 0;
  for (const [i, t] of body.entries()) {
    if (is(t, "(")) opened.push(i);
    else if (is(t, ")") && opened.length > 0) {
      const open = opened.pop()!;
      const name = body[open - 1];
      if (is(name, "if", "while", "switch", "expect", "ok") || (name && !name.literal && isAssertion(name.text))) found.push([open, i]);
    } else if (is(t, ";", "{", "}", "\n")) start = i;
    else if (is(t, "?", "&&", "||")) found.push([start, i]);
  }
  return found;
}
