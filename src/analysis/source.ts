// Heuristic metrics extracted from source text without full parsing.

import { posix } from "node:path";
import type { FileMetrics } from "../contracts.ts";

export type Kind = "javascript" | "python" | "rust" | "go" | "other";
type Signal = FileMetrics["signals"][number];

const JS_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
// Docs and data files don't get risk signals because keyword matches rarely imply executable logic.
const NOT_CODE = /\.(md|mdx|rst|txt|json|jsonc|lock|csv|tsv|xml|svg|html?|css|scss|toml|ya?ml|ini|map|snap|log)$|(^|\/)(LICENSE|README)[^/]*$/i;

export function kindOf(path: string): Kind {
  if (/\.(pyi?|pyw)$/.test(path)) return "python";
  if (/\.rs$/.test(path)) return "rust";
  if (/\.go$/.test(path)) return "go";
  return /\.([cm]?[jt]s|[jt]sx)$/.test(path) ? "javascript" : "other";
}

export interface Stripped {
  /** Code with comments and string/regex literal bodies blanked out. Preserves original length and line numbers. */
  code: string;
  /** Code with only comments blanked out. */
  noComment: string;
}

const MAX_WASTED_CHARS = 2_000_000;

export function strip(text: string, kind: Kind): Stripped {
  if (kind === "other") return { code: text, noComment: text };
  const code = text.split("");
  const noComment = text.split("");
  const blank = (target: string[], from: number, to: number) => {
    for (let k = from; k < Math.min(to, text.length); k++) if (target[k] !== "\n") target[k] = " ";
  };
  const comment = (from: number, to: number) => (blank(code, from, to), blank(noComment, from, to));
  const lineEnd = (from: number) => {
    const at = text.indexOf("\n", from);
    return at < 0 ? text.length : at;
  };
  // Repeated unclosed quotes can cause quadratic re-scanning. Once wasted work exceeds the cap, jump past the scanned tail.
  let wasted = 0;
  let stopped = 0; // End offset where the previous scan gave up looking for a closing delimiter.
  const afterUnclosed = (from: number) => {
    const end = Math.max(stopped, from + 1);
    wasted += end - from;
    return wasted > MAX_WASTED_CHARS ? end : from + 1;
  };
  /** Index of the closing quote matching `from` on the same line, or -1 if unclosed. */
  const closing = (from: number, quote: string) => {
    let k = from + 1;
    for (; k < text.length && text[k] !== "\n"; k++) {
      if (text[k] === "\\") k++;
      else if (text[k] === quote) return k;
    }
    stopped = k;
    return -1;
  };

  const depths: number[] = []; // Brace nesting depth for each active `${}` inside template literals.
  let last = ""; // Previous significant punctuation or identifier, used to disambiguate regex literals from division.
  let i = 0;
  /** Skips a template literal body, returning the index after closing backtick or `${`. */
  const template = (from: number) => {
    let k = from;
    for (; k < text.length; k++) {
      if (text[k] === "\\") k++;
      else if (text[k] === "`") break;
      else if (text[k] === "$" && text[k + 1] === "{") {
        blank(code, from, k);
        depths.push(0);
        last = "{";
        return k + 2;
      }
    }
    blank(code, from, k);
    last = "`";
    return k + 1;
  };

  /** Index just past a nested Rust block comment. */
  const nestedEnd = (from: number) => {
    let depth = 1;
    let k = from + 2;
    while (k < text.length && depth) {
      const pair = text.slice(k, k + 2);
      if (pair === "/*") depth++, (k += 2);
      else if (pair === "*/") depth--, (k += 2);
      else k++;
    }
    return k;
  };
  /** Blanks out a literal body starting at `from` up to `end` and advances `i` past the closing delimiter. */
  const literal = (from: number, end: number, size = 1) => {
    blank(code, from, end < 0 ? text.length : end);
    i = end < 0 ? text.length : end + size;
  };
  /** Advances one token/character in Rust or Go source. */
  const rustOrGo = (c: string, next: string | undefined) => {
    if (c === "/" && (next === "/" || next === "*")) {
      const at = next === "*" && kind === "go" ? text.indexOf("*/", i + 2) : -1;
      const end = next === "/" ? lineEnd(i) : kind === "rust" ? nestedEnd(i) : at < 0 ? text.length : at + 2;
      comment(i, end);
      i = end;
    } else if (kind === "go" && c === "`") {
      literal(i + 1, text.indexOf("`", i + 1));
    } else if (kind === "go" && (c === '"' || c === "'")) {
      const end = closing(i, c);
      if (end > 0) blank(code, i + 1, end);
      i = end > 0 ? end + 1 : afterUnclosed(i);
    } else if (c === '"') {
      let k = i + 1;
      while (k < text.length && text[k] !== '"') k += text[k] === "\\" ? 2 : 1;
      literal(i + 1, k < text.length ? k : -1);
    } else if (c === "'") {
      // If no closing quote is nearby, treat it as a lifetime (e.g. 'a) instead of a char literal.
      let end = -1;
      if (next === "\\") {
        const at = text.slice(i + 3, i + 12).indexOf("'");
        if (at >= 0) end = i + 3 + at;
      } else {
        const after = i + 1 + String.fromCodePoint(text.codePointAt(i + 1) ?? 0).length;
        if (text[after] === "'") end = after;
      }
      if (end > 0) literal(i + 1, end);
      else i++;
    } else if (/\w/.test(c)) {
      let k = i + 1;
      while (k < text.length && /\w/.test(text[k]!)) k++;
      let quote = k;
      if (kind === "rust" && /^[bc]?r$/.test(text.slice(i, k))) while (quote - k < 255 && text[quote] === "#") quote++;
      else quote = -1;
      if (text[quote] === '"') literal(quote + 1, text.indexOf(`"${"#".repeat(quote - k)}`, quote + 1), quote - k + 1);
      else i = k;
    } else i++;
  };

  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (kind === "rust" || kind === "go") {
      rustOrGo(c, next);
      continue;
    }
    if (kind === "python") {
      if (c === "#") {
        const end = lineEnd(i);
        comment(i, end);
        i = end;
      } else if (c === '"' || c === "'") {
        const triple = c.repeat(3);
        if (text.startsWith(triple, i)) {
          let end = text.indexOf(triple, i + 3);
          while (end > 0 && text[end - 1] === "\\") end = text.indexOf(triple, end + 1);
          if (end < 0) end = text.length;
          blank(code, i + 3, end);
          i = end + 3;
        } else {
          const end = closing(i, c);
          if (end > 0) blank(code, i + 1, end);
          i = end > 0 ? end + 1 : afterUnclosed(i);
        }
      } else i++;
      continue;
    }

    if (c === "/" && next === "/") {
      const end = lineEnd(i);
      comment(i, end);
      i = end;
    } else if (c === "/" && next === "*") {
      const at = text.indexOf("*/", i + 2);
      const end = at < 0 ? text.length : at + 2;
      comment(i, end);
      i = end;
    } else if (c === '"' || c === "'") {
      const end = closing(i, c);
      if (end > 0) blank(code, i + 1, end);
      i = end > 0 ? end + 1 : afterUnclosed(i);
      last = c;
    } else if (c === "`") {
      i = template(i + 1);
    } else if (c === "/" && next !== ">" && /^$|^[(,=:[!&|?{};+\-*%~^}]$|^(return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(last)) {
      let k = i + 1;
      let inClass = false;
      for (; k < text.length && text[k] !== "\n"; k++) {
        // Regex literals cannot span newlines, so don't skip past a backslash at line end.
        if (text[k] === "\\" && text[k + 1] !== "\n") k++;
        else if (text[k] === "[") inClass = true;
        else if (text[k] === "]") inClass = false;
        else if (text[k] === "/" && !inClass) break;
      }
      if (text[k] === "/") {
        blank(code, i + 1, k);
        i = k + 1;
        last = "/re/";
      } else {
        stopped = k;
        i = afterUnclosed(i);
        last = c;
      }
    } else if (/[\w$]/.test(c)) {
      let k = i + 1;
      while (k < text.length && /[\w$]/.test(text[k]!)) k++;
      last = text.slice(i, k);
      i = k;
    } else {
      if (depths.length && c === "{") depths[depths.length - 1]!++;
      if (depths.length && c === "}") {
        if (depths.at(-1) === 0) {
          depths.pop();
          i = template(i + 1);
          continue;
        }
        depths[depths.length - 1]!--;
      }
      if (!/\s/.test(c)) last = c;
      i++;
    }
  }
  return { code: code.join(""), noComment: noComment.join("") };
}

export function complexity(code: string, kind: Kind): number {
  const count = (pattern: RegExp) => code.match(pattern)?.length ?? 0;
  if (kind === "python") return count(/\b(if|elif|for|while|except|and|or)\b/g) + count(/^[ \t]*case[ \t][^=\n\r\u2028\u2029]*:/gm);
  if (kind === "go") return count(/\b(if|for|case)\b|&&|\|\|/g);
  if (kind === "rust") {
    // `||` also introduces zero-arg closures in Rust; count it only when following a value expression (not `move ||`).
    let total = count(/\b(if|while|loop)\b|=>|&&/g) + count(/\|\|(?<=[\w)\]}?"'](?<!\bmove)\s*\|\|)/g);
    // Exclude `impl X for Y` and lifetime bounds `for<'a>` which are not loops.
    let inImpl = false;
    for (const [token] of code.matchAll(/\bimpl\b|\bfor\b(?!\s*<)|[{};]/g)) {
      if (token === "for" && !inImpl) total++;
      inImpl = token === "impl";
    }
    return total;
  }
  if (kind !== "javascript") return 0;
  // Count standalone `?` as ternary only (exclude `?.` optional chaining and TypeScript `a?:` optional props).
  return count(/\b(if|for|while|case|catch)\b/g) + count(/\?\?|&&|\|\||(?<!\?)\?(?![.?:),\]>;=])/g);
}

/** Module names or specifiers longer than this are assumed not to be real. */
const MAX_NAME = 1000;

interface Layout {
  /** Directories containing at least one file. */
  dirs: Set<string>;
  /** Non-test Go files grouped by directory. */
  goDirs: Map<string, string[]>;
  /** Rust crate names mapped to their `src/lib.rs`. */
  crates: Map<string, string>;
}

const layouts = new WeakMap<ReadonlySet<string>, Layout>();

/** Builds the directory/package lookup layout once per file set (cached via WeakMap). */
function layoutOf(all: ReadonlySet<string>): Layout {
  let layout = layouts.get(all);
  if (layout) return layout;
  layout = { dirs: new Set(), goDirs: new Map(), crates: new Map() };
  for (const file of all) {
    for (let dir = posix.dirname(file); dir !== "." && dir !== "/" && !layout.dirs.has(dir); dir = posix.dirname(dir)) layout.dirs.add(dir);
    if (file.endsWith(".go") && !file.endsWith("_test.go")) {
      const dir = posix.dirname(file);
      if (!layout.goDirs.has(dir)) layout.goDirs.set(dir, []);
      layout.goDirs.get(dir)!.push(file);
    }
    const crate = /(?:^|\/)([^/]+)\/src\/lib\.rs$/.exec(file);
    if (crate) layout.crates.set(crate[1]!.replaceAll("-", "_"), file);
  }
  layouts.set(all, layout);
  return layout;
}

function goImports({ code, noComment }: Stripped, all: ReadonlySet<string>, found: Set<string>): void {
  const { goDirs } = layoutOf(all);
  const seen = new Set<string>();
  for (const match of code.matchAll(/\bimport\b\s*(?:\([^()]*\)|(?:[\w.]+\s*)?"[^"\n]*")/g)) {
    for (const quoted of match[0].matchAll(/"[^"\n]*"/g)) {
      const start = match.index + quoted.index + 1;
      if (quoted[0].length > MAX_NAME) continue;
      const parts = noComment.slice(start, start + quoted[0].length - 2).split("/");
      if (parts.length > 32) continue;
      // Longest matching directory suffix. For dotless paths, ignore a final-segment-only match to avoid matching stdlib packages.
      const last = parts[0]!.includes(".") ? parts.length : parts.length - 1;
      for (let from = 0; from < last; from++) {
        const dir = parts.slice(from).join("/");
        if (!goDirs.has(dir)) continue;
        if (!seen.has(dir)) for (const file of goDirs.get(dir)!) found.add(file);
        seen.add(dir);
        break;
      }
    }
  }
}

function rustImports(path: string, { code, noComment }: Stripped, all: ReadonlySet<string>, found: Set<string>): void {
  const { dirs, crates } = layoutOf(all);
  const dir = posix.dirname(path);
  // Directory where child modules of this file live.
  const ownFolder = /(^|\/)(lib|main|mod)\.rs$/.test(path) || /(^|\/)(src\/bin|tests|benches|examples)$/.test(dir);
  const modDir = ownFolder ? dir : posix.join(dir, posix.basename(path, ".rs"));
  const first = (...names: string[]) => names.find((name) => all.has(name));
  const add = (file: string | undefined) => file && found.add(file);

  const explicit = new Set<string>();
  const attribute = /#\[path\s*=\s*"([^"\n]{1,1000})"\]\s*(?:pub(?:\([^()\n]{0,100}\))?\s+)?mod\s+(\w+)\s*;/g;
  for (const match of noComment.matchAll(attribute)) {
    if (code[match.index] !== "#") continue;
    explicit.add(match[2]!);
    add(first(posix.join(dir, match[1]!)));
  }
  for (const match of code.matchAll(/\bmod[ \t]+(\w+)\s*;/g)) {
    const name = match[1]!;
    if (name.length > MAX_NAME || explicit.has(name)) continue;
    add(first(posix.join(modDir, `${name}.rs`), posix.join(modDir, name, "mod.rs")));
  }

  let root: string | undefined = dir;
  while (!first(posix.join(root, "src/lib.rs"), posix.join(root, "src/main.rs"))) {
    if (root === "." || root === "/") {
      root = undefined;
      break;
    }
    root = posix.dirname(root);
  }

  /** Resolves `a::b::C` to the deepest matching module file that exists in the target. */
  const resolve = (parts: string[], inline: boolean) => {
    const head = parts[0]!;
    let base: string;
    let from = 1;
    if (head === "crate") {
      if (root === undefined) return;
      base = posix.join(root, "src");
    } else if (head === "self") base = modDir;
    else if (head === "super") {
      while (parts[from] === "super") from++;
      // Inside an inline `mod`, the first `super` refers to this file's own module rather than its parent dir.
      base = modDir;
      for (let level = inline ? 1 : 0; level < from; level++) base = posix.dirname(base);
    } else return add(crates.get(head));
    let at = base;
    let hit: string | undefined;
    for (; from < parts.length; from++) {
      at = posix.join(at, parts[from]!);
      hit = first(`${at}.rs`, `${at}/mod.rs`) ?? hit;
      if (!dirs.has(at)) break;
    }
    add(hit ?? first(`${base}.rs`, ...["mod.rs", "lib.rs", "main.rs"].map((name) => posix.join(base, name))));
  };

  const inlineAt = /\bmod[ \t]+\w+\s*\{/.exec(code)?.index ?? Infinity;
  let offset = 0;
  // Splitting by `;` avoids superlinear backtracking if many `use` statements lack semicolons.
  for (const statement of code.split(";")) {
    const at = offset;
    offset += statement.length + 1;
    const use = /\buse\s+/.exec(statement);
    if (!use) continue;
    let body = statement.slice(use.index + use[0].length);
    if (body.length > MAX_NAME) continue;
    body = body.replace(/\s+as\s+\w+/g, "").replace(/\s+/g, "").replace(/^::/, "");
    const group = /^((?:\w+::)*)\{([^{}]*)\}$/.exec(body);
    const items = group ? group[2]!.split(",").filter(Boolean).map((item) => group[1]! + item) : [body];
    for (const item of items) {
      const name = item.replace(/(::(\*|self))+$/, "");
      if (/^\w+(::\w+)*$/.test(name)) resolve(name.split("::"), at + use.index > inlineAt);
    }
  }
}

/** Returns the set of target files imported by `path`. */
export function imports(path: string, source: Stripped, kind: Kind, all: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  const dir = posix.dirname(path);
  if (kind === "javascript") {
    const { code, noComment } = source;
    for (const match of code.matchAll(/(?<![.\w$])(?:from|import|require\s*\(|import\s*\()\s*(["'`])/g)) {
      const start = match.index + match[0].length;
      const end = code.indexOf(match[1]!, start);
      if (end < 0 || end - start > MAX_NAME) continue;
      const spec = noComment.slice(start, end).split(/[?#]/, 1)[0]!;
      if (!/^\.\.?(\/|$)/.test(spec)) continue;
      const base = posix.join(dir, spec).replace(/\/$/, "");
      // TypeScript ESM code often imports `.ts`/`.tsx` files using `.js`/`.jsx` extensions.
      const js = /\.([cm]?)js(x?)$/.exec(base);
      const swapped = js
        ? (js[2] ? ["tsx"] : js[1] ? [`${js[1]}ts`] : ["ts", "tsx"]).map((ext) => `${base.slice(0, js.index)}.${ext}`)
        : [];
      const index = JS_EXTS.map((ext) => posix.join(base, `index${ext}`));
      // "." and ".." refer to the directory's index file.
      const candidates = /(^|\/)\.\.?\/?$/.test(spec) ? index : [base, ...swapped, ...JS_EXTS.map((ext) => base + ext), ...index];
      const hit = candidates.find((candidate) => all.has(candidate));
      if (hit) found.add(hit);
    }
  } else if (kind === "python") {
    const code = source.code.replace(/\\\r?\n/g, " ");
    /** Looks up "a.b" under `roots` and records it in `found`. Returns whether it matched. */
    const add = (module: string, roots: string[]) => {
      const parts = module.split(".").filter(Boolean).join("/");
      for (const root of roots) {
        const base = posix.join(root, parts);
        const init = posix.join(base, "__init__.py");
        const hit = (parts ? [`${base}.py`, `${base}.pyi`, init] : [init]).find((name) => all.has(name));
        if (hit) return found.add(hit), true;
      }
      return false;
    };
    const names = (list: string) => list.split(",").map((item) => item.trim().split(/\s+/)[0]!).filter((name) => name.length <= MAX_NAME && /^[\p{L}\p{N}_.]+$/u.test(name));
    for (const match of code.matchAll(/^[ \t]*import[ \t]+([^\n;]+)/gm)) {
      for (const name of names(match[1]!)) add(name, ["", "src"]);
    }
    // Keep character classes disjoint to avoid quadratic backtracking on failed matches.
    // Disallowing "(" inside parens ensures unclosed parens stop scanning at the next "(".
    const fromImport =
      /^[ \t]*from[ \t]+(?:(\.+)([\p{L}\p{N}_][\p{L}\p{N}_.]*)?|([\p{L}\p{N}_][\p{L}\p{N}_.]*))[ \t]+import\b[ \t]*(\([^()]*\)|[^\n;]+)/gmu;
    for (const match of code.matchAll(fromImport)) {
      const dots = match[1] ?? "";
      const module = match[2] ?? match[3] ?? "";
      const list = match[4]!;
      if (dots.length > MAX_NAME || module.length > MAX_NAME) continue;
      let base = dir;
      for (let level = 1; level < dots.length; level++) base = posix.dirname(base);
      const roots = dots ? [base] : ["", "src"];
      const items = [...new Set(names(list.replace(/[()]/g, " ")))];
      // If an imported name is a submodule, record it; otherwise assume the parent module itself is imported.
      let body = items.length === 0;
      for (const item of items) if (!add(module ? `${module}.${item}` : item, roots)) body = true;
      if (body && (module || dots)) add(module, roots);
    }
  } else if (kind === "rust") rustImports(path, source, all, found);
  else if (kind === "go") goImports(source, all, found);
  found.delete(path);
  return found;
}

export function isTestPath(path: string): boolean {
  const kind = kindOf(path);
  if (kind === "javascript") return /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[^./]+$/.test(path);
  if (kind === "python") return /(^|\/)tests?\/|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.pyi?$/.test(path);
  if (kind === "rust") return /(^|\/)(tests|benches)\/|(^|\/)([^/]*_)?tests?\.rs$/.test(path);
  if (kind === "go") return /_test\.go$|(^|\/)testdata\//.test(path);
  return false;
}

/** Rust unit tests are commonly written inline inside the source file being tested. */
export function hasInlineTest(code: string, kind: Kind): boolean {
  return kind === "rust" && /#\[(\w+::)*test\b/.test(code);
}

/** Normalized filename stem for matching tests to sources; null for generic names like `index`. */
export function stem(path: string): string | null {
  const kind = kindOf(path);
  let name = posix.basename(path).replace(/\.[^.]+$/, "").replace(/\.(test|spec)$/, "").replace(/^test_|_test$/g, "");
  if (kind === "rust") name = /^(lib|main|mod)$/.test(name) ? "" : name.replace(/_tests$/, "");
  return name === "index" || name === "__init__" || name === "" ? null : `${kind}:${name}`;
}

const SIGNALS: Array<[Signal, RegExp[]]> = [
  ["input", [
    /\breq(uest)?\.(body|query|params|headers|cookies|args|form|json|GET|POST|data|values|files)\b/,
    /\bprocess\.(argv|stdin)\b|\bsys\.(argv|stdin)\b|(?<![.\w])input\(|\bargparse\b|\breadline\b|\bsearchParams\b|\bformData\b|\bmulter\b/,
    /\benv::args(_os)?\b|\bclap::|\buse clap\b|\bio::stdin\(|\bweb::(Json|Query|Path|Form)\b|\baxum::extract\b|\b(Query|Path|Form|Json)\(\w+\): *(Query|Path|Form|Json)</,
    /\.URL\.Query\(\)|\.(FormValue|PostFormValue|ShouldBind\w*|BindJSON)\(|\bos\.(Args|Stdin)\b|\bflag\.(Parse|String|Int|Bool)(Var)?\(/,
  ]],
  ["auth", [
    /passw(or)?d|authenticat|authori[sz]|\bauth\b|\bauth_|\blog_?in\b|\bjwt|oauth|\bbearer\b|\bapi_?key\b|\baccess_?token\b|\bsession_?(id|token)\b|csrf|bcrypt/i,
    /[a-z]Auth(?![a-z])/,
    /\b[Aa]rgon2::|golang\.org\/x\/crypto\//,
  ]],
  ["database", [
    /\bSELECT\b[\s\S]{0,200}?\bFROM\b|\b(INSERT\s+INTO|DELETE\s+FROM|CREATE\s+TABLE|UPDATE\s+\w+\s+SET)\b/,
    /["'`]\s*(select\s[\s\S]{0,200}?\sfrom|insert\s+into|delete\s+from|update\s+\w+\s+set)\s/i,
    /\b(sqlite3?|psycopg2?|sqlalchemy|mongoose|mongodb|prisma|sequelize|knex|typeorm|pymysql|mysql2?|redis)\b|\.execute(many)?\(|\b(db|conn|cursor|pool)\.(query|run|prepare)\(/i,
    /\b(sqlx|diesel|rusqlite)::|"database\/sql"|"gorm\.io\/|\bgorm\.Open\(|"github\.com\/jmoiron\/sqlx"/,
  ]],
  ["filesystem", [
    /["'](node:)?fs(\/promises)?["']|\b(readFile|writeFile|appendFile|unlink|mkdir|readdir|createReadStream|createWriteStream|realpath|lstat)(Sync)?\b|\b(rmSync|existsSync)\b|\bpath\.(resolve|relative|normalize)\(/,
    /(?<![.\w])open\(|\bshutil\b|\bpathlib\b|\bos\.(remove|unlink|rename|makedirs|mkdir|rmdir|path)\b/,
    /\bstd::fs\b|\bfs::(read|write|create|remove|rename|copy|canonicalize)\w*\(|\bFile::(open|create)\(|\bOpenOptions::new\b|\.canonicalize\(/,
    /\b(os\.(Open|OpenFile|Create|ReadFile|WriteFile|Remove|RemoveAll|Mkdir|MkdirAll|ReadDir|Rename)|ioutil\.(ReadFile|WriteFile)|filepath\.(EvalSymlinks|Rel|Clean))\(/,
  ]],
  ["process", [/\bchild_process\b|\b(execSync|execFile|execFileSync|spawnSync)\(|(?<![.\w])spawn\(|\bsubprocess\b|\bos\.(system|popen|exec\w*)\(|(?<![.\w])eval\(|\bnew Function\b/,
    /\bCommand::new\(|\bprocess::Command\b|"os\/exec"|\bexec\.Command(Context)?\(|\bsyscall\.Exec\(/,
  ]],
  ["network", [
    /(?<![.\w])fetch\(|\baxios\b|["'](node:)?(https?|net|tls|dgram)["']|\bXMLHttpRequest\b|\bWebSocket\b|\bcreateServer\b|["'](express|fastify|koa|hono)["']/,
    /\brequests\.(get|post|put|patch|delete|request|Session)\b|\b(httpx|urllib|aiohttp|flask|fastapi)\b|\bsocket\.|\bhttp\.client\b|\b(app|router)\.(get|post|put|patch|delete)\(/,
    /\b(reqwest|hyper|axum|actix_web|warp|tonic)::|\buse (reqwest|hyper|axum|actix_web|warp|tonic)\b|\b(TcpListener|TcpStream|UdpSocket)::/,
    /"net\/(http|rpc|smtp)"|\bhttp\.(ListenAndServe(TLS)?|Get|Post|HandleFunc|NewRequest(WithContext)?)\(|\bnet\.(Listen|Dial)\w*\(/,
  ]],
];

export function signals(path: string, noComment: string): Signal[] {
  if (NOT_CODE.test(path)) return [];
  return SIGNALS.filter(([, patterns]) => patterns.some((pattern) => pattern.test(noComment))).map(([name]) => name);
}
