// Runs inside the prepare VM where /work contains manifests only. Never runs install lifecycle scripts.
// Prints the result JSON on the final line of stdout.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const MAX_ROOTS = 5;
const COMMON = ["--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"];
const notes = [];
let ready = true;

const npm = (cwd, args) => {
  const r = spawnSync("npm", [...args, ...COMMON], { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  return { ok: r.status === 0, error: `${r.stderr ?? ""}`.replace(/\s+/g, " ").trim().slice(0, 400) };
};

/** Directories containing `package.json`; workspace members are installed via their workspace root. */
const roots = [];
(function walk(dir) {
  if (existsSync(join(dir, "package.json"))) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) ?? {};
    } catch {
      ready = false;
      notes.push(`${relative("/work", dir) || "."}/package.json could not be read.`);
      pkg = {};
    }
    const needs = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].some(
      (k) => Object.keys(pkg[k] ?? {}).length > 0,
    );
    const workspaces = pkg.workspaces || existsSync(join(dir, "pnpm-workspace.yaml"));
    if (needs || workspaces) roots.push(dir);
    if (workspaces) return;
  }
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(join(dir, e.name));
})("/work");

if (roots.length > MAX_ROOTS) {
  // Shallowest dirs come first; skipping extras (e.g. examples) isn't treated as a hard failure.
  const skipped = roots.slice(MAX_ROOTS).map((dir) => relative("/work", dir));
  notes.push(`There are many package.json files, so dependencies were not fetched for: ${skipped.join(", ").slice(0, 300)}`);
}
for (const dir of roots.slice(0, MAX_ROOTS)) {
  const name = relative("/work", dir) || ".";
  const locked = existsSync(join(dir, "package-lock.json")) || existsSync(join(dir, "npm-shrinkwrap.json"));
  if (!locked && existsSync(join(dir, "pnpm-lock.yaml"))) notes.push(`${name}: pnpm-lock.yaml was not used; dependencies were fetched from package.json. Versions may differ.`);
  const attempts = [...(locked ? [["ci"]] : []), ["install", "--no-package-lock"], ["install", "--no-package-lock", "--legacy-peer-deps"]];
  let result;
  let used;
  for (used of attempts) if ((result = npm(dir, used)).ok) break;
  if (!result.ok) {
    ready = false;
    notes.push(`${name}: could not fetch npm dependencies: ${result.error}`);
  } else if (locked && used[0] !== "ci") {
    notes.push(`${name}: could not fetch exactly as in the lock file, so dependencies were fetched from package.json.`);
  }
}

// Needed for TypeScript features Node doesn't run natively (tsconfig path aliases, extensionless imports, enums, etc.).
let tsx = false;
if (process.argv.includes("--tsx")) {
  tsx = npm("/deps", ["install", "--prefix", "/deps/tools", "tsx@4.23.16"]).ok;
  if (!tsx) notes.push("Could not fetch tsx, so TypeScript runs with only the features built into Node.js.");
}
// Linter used for planning hints only. Kept apart so that it cannot affect tsx.
if (!npm("/deps", ["install", "--prefix", "/deps/lint", "oxlint@1.100.0"]).ok) notes.push("Could not fetch oxlint, so the JavaScript code is not linted before planning.");
console.log(`\n${JSON.stringify({ ready, notes, tsx })}`);
