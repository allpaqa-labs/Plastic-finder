// Compiles a Go repro as a unit test inside the target package.
import { rt } from "../i18n/index.ts";
import type { ExecOptions, Vm } from "../contracts.ts";
import type { CompiledLanguage } from "./build.ts";

const CODE = "plastic_repro_test.go";
const MAIN = "plastic_main_test.go";
const BINARY = "/repro/plastic-bin";
const PROFILE = "/tmp/plastic-trace";

/** -vet=off prevents style/vet checks from rejecting repro code before it can run. */
export const COVER_FLAGS = ["-vet=off", "-covermode=count"];

/**
 * A panic aborts before coverage profiles are flushed. During tracing, recover panics and fail the test cleanly.
 * Imports are aliased to avoid colliding with identifiers in the target package.
 */
export const mainTest = (name: string) => `package ${name}

import (
	plasticFmt "fmt"
	plasticOs "os"
	plasticDebug "runtime/debug"
	plasticTesting "testing"
)

func TestPlasticMain(t *plasticTesting.T) {
	// Default 1 GB stack limit exceeds VM memory before Go catches infinite recursion.
	plasticDebug.SetMaxStack(200 << 20)
	if plasticOs.Getenv("PLASTIC_TRACE") != "" {
		defer func() {
			if e := recover(); e != nil {
				plasticFmt.Fprintf(plasticOs.Stderr, "panic: %v\\n%s", e, plasticDebug.Stack())
				t.Fail()
			}
		}()
	}
	TestPlastic(t)
}
`;

const folder = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");

/** Finds the enclosing Go module directory and module path for `dir`. */
async function moduleOf(vm: Vm, dir: string, options: ExecOptions): Promise<{ dir: string; path: string } | null> {
  // Read only go.mod directly so we don't have to resolve or download dependencies.
  const script = 'd=$1; while [ ! -f "$d/go.mod" ]; do [ "$d" = / ] && exit 1; d=$(dirname "$d"); done; echo "$d"; sed -n "s/^module[[:space:]]*\\"\\{0,1\\}\\([^[:space:]\\"]*\\).*/\\1/p" "$d/go.mod" | head -1';
  const r = await vm.exec("sh", ["-c", script, "sh", dir], options);
  const [root, path] = r.stdout.trim().split("\n");
  return r.code === 0 && root && path ? { dir: root, path } : null;
}

/** Modules outside an ancestor `go.work` must be built with `GOWORK=off` to compile cleanly. */
export async function workEnv(vm: Vm, dir: string, options: ExecOptions): Promise<string[]> {
  const script = 'w=$(go env GOWORK); [ -z "$w" ] || [ "$w" = off ] || go list -m -f "{{.Dir}}" | grep -qxF "$1"';
  return (await vm.exec("sh", ["-c", script, "sh", dir], { ...options, cwd: dir })).code === 0 ? [] : ["GOWORK=off"];
}

export const go: CompiledLanguage = {
  async build(vm, { code, place }, options) {
    if (!place.endsWith(".go") || place.endsWith("_test.go")) return { problem: `place must be a .go file that is not a test: ${place}` };
    const name = /^\s*package\s+(\w+)/m.exec(code)?.[1];
    if (!name) return { problem: rt("The code must start with a package clause (the same package as place).") };
    if (!/^func\s+TestPlastic\s*\(/m.test(code)) return { problem: rt("The code must contain one test: func TestPlastic(t *testing.T) { ... }") };
    const dir = `/work/${folder(place)}`.replace(/\/\.$/, "");
    const module = await moduleOf(vm, dir, options);
    if (!module) return { problem: rt("This file does not belong to a module (no go.mod above it).") };
    // Remove existing tests to avoid duplicate TestMain definitions or unrelated compilation failures.
    await vm.exec("sh", ["-c", 'rm -f -- "$1"/*_test.go', "sh", dir], options);
    await vm.writeFile(`${dir}/${CODE}`, code);
    await vm.writeFile(`${dir}/${MAIN}`, mainTest(name));

    const target = dir === module.dir ? "." : `.${dir.slice(module.dir.length)}`;
    const work = await workEnv(vm, module.dir, options);
    const compile = (packages: string) =>
      vm.exec("env", [...work, "go", "test", "-c", ...COVER_FLAGS, `-coverpkg=${packages}`, "-o", BINARY, target], { ...options, cwd: module.dir });
    // If another package in the module fails to compile, fall back to instrumenting only the target package.
    let compiled = await compile("./...");
    if (compiled.code !== 0 && !compiled.timedOut) compiled = await compile(target);
    if (compiled.timedOut) return { problem: rt("Compiling {0} did not finish in time.", place) };
    if (compiled.code !== 0) return { problem: `${rt("Did not compile.")}\n${compiled.stderr.trim().slice(0, 1_500)}` };
    return {
      binary: BINARY,
      args: ["-test.run", "^TestPlasticMain$", "-test.v", "-test.count=1"],
      cwd: dir,
      env: [`PLASTIC_MODULE=${module.path}`, `PLASTIC_ROOT=${module.dir}`],
    };
  },

  async trace(vm, built, options) {
    await vm.exec("sh", ["-c", 'rm -rf "$1" && mkdir -p "$1"', "sh", PROFILE], options);
    const run = (name: string, args: string[]) =>
      vm.exec("env", [...built.env, "PLASTIC_TRACE=1", built.binary, ...args, `-test.coverprofile=${PROFILE}/${name}`], { ...options, cwd: built.cwd });
    const ran = await run("run", built.args);
    // Subtract statements executed during baseline (init and package-level variable initializers) with no tests run.
    await run("base", ["-test.run", "^$"]);
    // If a panic in another goroutine or memory corruption kills the process before flushing, fall back to stderr stack frames.
    const frames = [...ran.stderr.matchAll(/^\t(\/work\/[^\s:]+\.go):(\d+)/gm)].map((m) => `${m[1]}\t${m[2]}`).filter((f) => !f.includes("/plastic_"));
    await vm.writeFile(`${PROFILE}/frames`, frames.map((f) => `${f}\n`).join(""));
    const [module, root] = built.env.map((e) => e.slice(e.indexOf("=") + 1));
    const r = await vm.exec("sh", ["-c", REPORT, "sh", PROFILE, CHANGED, ENCLOSING, module!, root!], options);
    if (r.code !== 0) return null;
    return r.stdout.split("\n").filter(Boolean).map((row) => {
      const [path, line, text = ""] = row.split("\t");
      return `${path}#${/^func\s+(?:\([^)]*\)\s*)?(\w+)/.exec(text)?.[1] ?? "initializer"} (${line})`;
    });
  },
};

const REPORT = `set -e
cd "$1"
[ -s base ] || exit 1
if [ -s run ]; then awk -v module="$4" -v root="$5" "$2" base run > lines; else [ -s frames ] || exit 1; cp frames lines; fi
awk -F "\\t" "$3" lines`;

/** Coverage lines are "<module>/<file>:<startLine>.<col>,<endLine>.<col> <stmts> <count>". Emit file and line for statements whose count exceeds `base`. */
const CHANGED = `
/^mode:/ { file++; next }
file == 1 { before[$1] = $3; next }
$3 + 0 > before[$1] + 0 {
  at = $1; sub(/:[^:]*$/, "", at); line = int(substr($1, length(at) + 2))
  if (substr(at, 1, length(module) + 1) == module "/") print root substr(at, length(module) + 1) "\\t" line
}`;

/** Resolves each hit line to its enclosing function ("file\tline\tsignature"). Under gofmt, functions begin with `func` at column 1. */
const ENCLOSING = `
{ files[$1] = 1; want[$1 "\\t" $2] = 1 }
END {
  for (file in files) {
    n = 0; at = 0; text = ""
    while ((getline line < file) > 0) {
      n++
      if (line ~ /^func[ \\t]/) { at = n; text = line }
      if ((file "\\t" n) in want && !((file "\\t" at) in seen)) { seen[file "\\t" at] = 1; print substr(file, 7) "\\t" at "\\t" substr(text, 1, 200) }
    }
    close(file)
  }
}`;
