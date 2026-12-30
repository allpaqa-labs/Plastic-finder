// Fast AST symbol outline extraction using web-tree-sitter + tree-sitter-wasms.
// Used to inspect function/type/method locations and signatures without reading huge or cross-unit files in full.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import Parser from "web-tree-sitter";

export interface SymbolEntry {
  kind: string;
  name: string;
  signature: string;
  startLine: number;
  endLine: number;
  depth: number;
}

type GrammarName = "javascript" | "typescript" | "tsx" | "python" | "rust" | "go";

const require = createRequire(import.meta.url);
let initPromise: Promise<void> | undefined;
const languageCache = new Map<GrammarName, Promise<Parser.Language | null>>();

function grammarFor(path: string): GrammarName | undefined {
  const lower = path.toLowerCase();
  if (/\.(tsx|jsx)$/.test(lower)) return "tsx";
  if (/\.[cm]?ts$/.test(lower)) return "typescript";
  if (/\.[cm]?js$/.test(lower)) return "javascript";
  if (/\.pyw?$/.test(lower)) return "python";
  if (/\.rs$/.test(lower)) return "rust";
  if (/\.go$/.test(lower)) return "go";
  return undefined;
}

async function loadLanguage(grammar: GrammarName): Promise<Parser.Language | null> {
  const cached = languageCache.get(grammar);
  if (cached) return cached;
  const loader = (async () => {
    try {
      await (initPromise ??= Parser.init());
      const wasmDir = join(dirname(require.resolve("tree-sitter-wasms/package.json")), "out");
      return await Parser.Language.load(join(wasmDir, `tree-sitter-${grammar}.wasm`));
    } catch {
      return null;
    }
  })();
  languageCache.set(grammar, loader);
  return loader;
}

const firstLine = (text: string, max = 140): string => {
  const line = text.split("\n", 1)[0]!.trim().replace(/\s+/g, " ");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function fieldName(node: Parser.SyntaxNode, field: string): string | undefined {
  return node.childForFieldName(field)?.text.trim();
}

function walkJsTs(node: Parser.SyntaxNode, out: SymbolEntry[], depth: number) {
  for (const child of node.namedChildren) {
    const target = child.type === "export_statement" ? (child.childForFieldName("declaration") ?? child.namedChildren[0]) : child;
    if (!target) continue;
    const startLine = child.startPosition.row + 1;
    const endLine = child.endPosition.row + 1;
    switch (target.type) {
      case "function_declaration":
      case "generator_function_declaration": {
        const name = fieldName(target, "name") ?? "(anonymous)";
        out.push({ kind: "fn", name, signature: firstLine(target.text), startLine, endLine, depth });
        break;
      }
      case "class_declaration":
      case "abstract_class_declaration": {
        const name = fieldName(target, "name") ?? "(anonymous)";
        out.push({ kind: "class", name, signature: firstLine(target.text), startLine, endLine, depth });
        const body = target.childForFieldName("body");
        if (body) walkJsTsClassBody(body, out, depth + 1);
        break;
      }
      case "interface_declaration":
      case "type_alias_declaration":
      case "enum_declaration": {
        const name = fieldName(target, "name") ?? "(anonymous)";
        const kind = target.type === "interface_declaration" ? "interface" : target.type === "enum_declaration" ? "enum" : "type";
        out.push({ kind, name, signature: firstLine(target.text), startLine, endLine, depth });
        break;
      }
      case "lexical_declaration":
      case "variable_declaration": {
        for (const decl of target.namedChildren) {
          if (decl.type !== "variable_declarator") continue;
          const name = fieldName(decl, "name");
          const value = decl.childForFieldName("value");
          if (!name || !value) continue;
          if (value.type === "arrow_function" || value.type === "function_expression" || value.type === "function") {
            out.push({ kind: "fn", name, signature: firstLine(decl.text), startLine: decl.startPosition.row + 1, endLine: decl.endPosition.row + 1, depth });
          }
        }
        break;
      }
    }
  }
}

function walkJsTsClassBody(body: Parser.SyntaxNode, out: SymbolEntry[], depth: number) {
  for (const member of body.namedChildren) {
    if (member.type === "method_definition" || member.type === "public_field_definition" || member.type === "field_definition") {
      const value = member.childForFieldName("value");
      if (member.type !== "method_definition" && value?.type !== "arrow_function" && value?.type !== "function_expression") continue;
      const name = fieldName(member, "name") ?? "(method)";
      out.push({
        kind: "method",
        name,
        signature: firstLine(member.text),
        startLine: member.startPosition.row + 1,
        endLine: member.endPosition.row + 1,
        depth,
      });
    }
  }
}

function walkPython(node: Parser.SyntaxNode, out: SymbolEntry[], depth: number) {
  for (const child of node.namedChildren) {
    const target = child.type === "decorated_definition" ? child.childForFieldName("definition") : child;
    if (!target) continue;
    const startLine = child.startPosition.row + 1;
    const endLine = child.endPosition.row + 1;
    if (target.type === "function_definition") {
      const name = fieldName(target, "name") ?? "(fn)";
      out.push({ kind: depth > 0 ? "method" : "def", name, signature: firstLine(target.text), startLine, endLine, depth });
    } else if (target.type === "class_definition") {
      const name = fieldName(target, "name") ?? "(class)";
      out.push({ kind: "class", name, signature: firstLine(target.text), startLine, endLine, depth });
      const body = target.childForFieldName("body");
      if (body) walkPython(body, out, depth + 1);
    }
  }
}

function walkRust(node: Parser.SyntaxNode, out: SymbolEntry[], depth: number) {
  for (const child of node.namedChildren) {
    const startLine = child.startPosition.row + 1;
    const endLine = child.endPosition.row + 1;
    switch (child.type) {
      case "function_item":
      case "function_signature_item": {
        const name = fieldName(child, "name") ?? "(fn)";
        out.push({ kind: depth > 0 ? "method" : "fn", name, signature: firstLine(child.text), startLine, endLine, depth });
        break;
      }
      case "struct_item":
      case "enum_item":
      case "trait_item":
      case "type_item":
      case "const_item":
      case "macro_definition": {
        const name = fieldName(child, "name") ?? "(item)";
        const kind = child.type.replace("_item", "").replace("_definition", "");
        out.push({ kind, name, signature: firstLine(child.text), startLine, endLine, depth });
        if (child.type === "trait_item") {
          const body = child.childForFieldName("body");
          if (body) walkRust(body, out, depth + 1);
        }
        break;
      }
      case "impl_item": {
        const type = fieldName(child, "type") ?? "";
        const trait = fieldName(child, "trait");
        const name = trait ? `${trait} for ${type}` : type || "(impl)";
        out.push({ kind: "impl", name, signature: firstLine(child.text), startLine, endLine, depth });
        const body = child.childForFieldName("body");
        if (body) walkRust(body, out, depth + 1);
        break;
      }
      case "mod_item": {
        const name = fieldName(child, "name") ?? "(mod)";
        out.push({ kind: "mod", name, signature: firstLine(child.text), startLine, endLine, depth });
        const body = child.childForFieldName("body");
        if (body && depth < 1) walkRust(body, out, depth + 1);
        break;
      }
    }
  }
}

function walkGo(node: Parser.SyntaxNode, out: SymbolEntry[], depth: number) {
  for (const child of node.namedChildren) {
    const startLine = child.startPosition.row + 1;
    const endLine = child.endPosition.row + 1;
    if (child.type === "function_declaration") {
      const name = fieldName(child, "name") ?? "(func)";
      out.push({ kind: "func", name, signature: firstLine(child.text), startLine, endLine, depth });
    } else if (child.type === "method_declaration") {
      const name = fieldName(child, "name") ?? "(method)";
      out.push({ kind: "method", name, signature: firstLine(child.text), startLine, endLine, depth });
    } else if (child.type === "type_declaration") {
      for (const spec of child.namedChildren) {
        if (spec.type !== "type_spec") continue;
        const name = fieldName(spec, "name") ?? "(type)";
        out.push({ kind: "type", name, signature: firstLine(spec.text), startLine: spec.startPosition.row + 1, endLine: spec.endPosition.row + 1, depth });
      }
    }
  }
}

/** Lightweight regex fallback for languages without a tree-sitter grammar. */
function fallbackOutline(text: string): SymbolEntry[] {
  const out: SymbolEntry[] = [];
  const pattern = /^\s*(?:(?:pub(?:\([^)]*\))?|export|default|async|static|private|protected|public|abstract|override|final)\s+)*(class|interface|struct|enum|trait|def|func|function|fn|module|type)\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = pattern.exec(lines[i]!);
    if (!m) continue;
    out.push({ kind: m[1]!, name: m[2]!, signature: firstLine(lines[i]!), startLine: i + 1, endLine: i + 1, depth: 0 });
  }
  return out;
}

/** Extracts a symbol outline from file contents using tree-sitter AST when supported, otherwise regex fallback. */
export async function extractOutline(path: string, text: string): Promise<SymbolEntry[]> {
  const grammar = grammarFor(path);
  if (grammar) {
    const lang = await loadLanguage(grammar);
    if (lang) {
      const parser = new Parser();
      try {
        parser.setLanguage(lang);
        const tree = parser.parse(text);
        try {
          const out: SymbolEntry[] = [];
          if (grammar === "javascript" || grammar === "typescript" || grammar === "tsx") walkJsTs(tree.rootNode, out, 0);
          else if (grammar === "python") walkPython(tree.rootNode, out, 0);
          else if (grammar === "rust") walkRust(tree.rootNode, out, 0);
          else if (grammar === "go") walkGo(tree.rootNode, out, 0);
          return out;
        } finally {
          tree.delete();
        }
      } finally {
        parser.delete();
      }
    }
  }
  return fallbackOutline(text);
}

/** Formats symbol entries as a compact one-symbol-per-line table for agents. */
export function formatOutline(entries: readonly SymbolEntry[]): string {
  return entries
    .map((e) => {
      const range = e.endLine > e.startLine ? `L${e.startLine}-L${e.endLine}` : `L${e.startLine}`;
      const indent = "  ".repeat(e.depth);
      return `${range.padEnd(13)} ${indent}${e.kind} ${e.signature}`;
    })
    .join("\n");
}
