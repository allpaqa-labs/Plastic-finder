// Safely copies the target directory into a host staging directory.
// Target files are untrusted: never follow symlinks, and verify after opening that each file really lies inside the target.
// Hard links pointing outside the target cannot be detected here, but creating them requires access to the target file and Git cannot distribute them.
import { rt } from "../i18n/index.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { ExcludedPath, SourceFile } from "../contracts.ts";

export interface CopyResult {
  files: SourceFile[];
  excluded: ExcludedPath[];
  /** When Rust or Go is present, directory mirroring binary files with the same layout (passed only to build VMs for compile-time embedding). Otherwise null. */
  assets: string | null;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LOCKFILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_ENTRIES = 200_000;

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "uv.lock"]);
const DEPENDENCY_DIRS = new Set([
  "node_modules", "bower_components", ".pnpm-store", ".yarn", ".next", ".nuxt", ".turbo",
  ".venv", "venv", "__pycache__", "site-packages", ".tox", ".nox", ".eggs", ".mypy_cache", ".pytest_cache", ".ruff_cache",
]);
const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".gcloud"]);
const SECRET_FILES = new Set([
  ".npmrc", ".yarnrc.yml", ".pypirc", "pip.conf", "credentials.toml", ".netrc", "_netrc", ".git-credentials", ".pgpass", ".my.cnf", ".htpasswd",
  ".dockercfg", "credentials", "credentials.json", "secrets.json", "secrets.yml", "secrets.yaml", "secrets.toml",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
]);
const SECRET_PATTERN = /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|tfstate)$|^service[-_]?account.*\.json$|^client_secret.*\.json$/;
/** Matches files like `production.env.local` or `app.env.production`, without catching source files like `config.env.ts`. */
const NAMED_ENV = /\.env\.(local|dev|develop|development|prod|production|live|preprod|stg|stage|staging|test|testing|qa|uat|ci|e2e|preview|sandbox|demo)(\.local)?$/;
/** Archives and databases often hold personal data, so exclude them from build assets too. */
const DATA_FILE = /\.(db|sqlite3?|mdb|realm|dump|rdb|bak|zip|gz|tgz|bz2|xz|7z|rar)$/i;
const PRIVATE_KEY = /^\s*-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function isSecretName(name: string): boolean {
  const lower = name.toLowerCase(); // macOS filesystems are often case-insensitive.
  if (lower.startsWith(".env") || lower.endsWith(".env")) {
    return !/\.(example|sample|template)$/.test(lower) && !/^(example|sample|template)\.env$/.test(lower);
  }
  return SECRET_FILES.has(lower) || SECRET_PATTERN.test(lower) || NAMED_ENV.test(lower);
}

const samePath = (a: string, b: string) => a.normalize("NFC") === b.normalize("NFC");

/** Returns file contents only if opened as a regular file inside `path` without traversing a symlink. */
export async function readInside(path: string, limit: number): Promise<{ data: Buffer; executable: boolean } | "too_large" | "special"> {
  // O_NONBLOCK prevents blocking if the path is swapped with a FIFO right before open().
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return "special";
    // O_NOFOLLOW only checks the final path component; re-check realpath and inode/dev after opening to catch swapped parent dirs.
    const now = await lstat(path, { bigint: true });
    if (!samePath(await realpath(path), path) || now.ino !== opened.ino || now.dev !== opened.dev) return "special";
    if (opened.size > BigInt(limit)) return "too_large";
    const buffer = Buffer.alloc(Number(opened.size));
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { data: buffer.subarray(0, length), executable: (opened.mode & 0o111n) !== 0n };
  } finally {
    await handle.close();
  }
}

function countLines(data: Buffer): number {
  let lines = 0;
  for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1)) lines++;
  return data.length > 0 && data[data.length - 1] !== 10 ? lines + 1 : lines;
}

/** `destination` must be an empty directory. Never writes to the target directory. */
export async function copyProject(targetDir: string, destination: string, signal: AbortSignal): Promise<CopyResult> {
  const root = await realpath(targetDir);
  if (!(await lstat(root)).isDirectory()) throw new Error(rt("Not a folder: {0}", targetDir));
  const files: SourceFile[] = [];
  const excluded: ExcludedPath[] = [];
  const copied = new Set<string>([""]);
  const assets = `${destination}-assets`;
  const embedded = new Set<string>();
  const binaries: string[] = [];
  const links: Array<{ path: string; to: string }> = [];
  let entries = 0;
  let total = 0;

  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    signal.throwIfAborted();
    const from = join(root, dir);
    let children;
    try {
      children = await readdir(from, { withFileTypes: true });
      if (!samePath(await realpath(from), from)) throw new Error("replaced with a link");
    } catch (error) {
      if (dir === "") throw error;
      excluded.push({ path: dir, reason: "special" });
      continue;
    }
    if (dir !== "" && children.some((c) => c.name === "pyvenv.cfg")) {
      excluded.push({ path: dir, reason: "dependency" }); // Virtualenv with a name other than `venv`.
      continue;
    }
    await mkdir(join(destination, dir), { recursive: true });
    copied.add(dir);

    for (const child of children.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      signal.throwIfAborted();
      const { name } = child;
      if (name.toLowerCase() === ".git") continue; // Skip git history.
      if (++entries > MAX_ENTRIES) throw new Error(rt("Too many files (more than {0} entries). Narrow the target.", MAX_ENTRIES));
      const path = dir === "" ? name : `${dir}/${name}`;
      const exclude = (reason: ExcludedPath["reason"]) => void excluded.push({ path, reason });

      if (child.isSymbolicLink()) {
        const to = await realpath(join(root, path)).catch(() => null);
        if (to !== null && (to === root || to.startsWith(root + sep))) {
          links.push({ path, to: relative(root, to).split(sep).join("/") });
        } else {
          exclude("outside_link"); // Treat broken links the same since their target cannot be verified.
        }
      } else if (child.isDirectory()) {
        const lower = name.toLowerCase();
        // `target` next to a `Cargo.toml` is Cargo's build output directory.
        if (DEPENDENCY_DIRS.has(lower) || (name === "target" && children.some((c) => c.name === "Cargo.toml"))) exclude("dependency");
        else if (SECRET_DIRS.has(lower) || lower.startsWith(".env")) exclude("secret");
        else pending.push(path);
      } else if (!child.isFile()) {
        exclude("special");
      } else if (isSecretName(name)) {
        exclude("secret");
      } else {
        const source = await readInside(join(root, path), LOCKFILES.has(name) ? MAX_LOCKFILE_BYTES : MAX_FILE_BYTES).catch(
          () => "special" as const, // Unreadable or swapped after directory listing.
        );
        if (typeof source === "string") {
          exclude(source);
        } else if (source.data.subarray(0, 8000).includes(0)) {
          exclude("binary");
          if (!DATA_FILE.test(name)) binaries.push(path);
        } else if (PRIVATE_KEY.test(source.data.toString("latin1", 0, 200))) {
          exclude("secret");
        } else {
          total += source.data.length;
          if (total > MAX_TOTAL_BYTES) throw new Error(rt("The target is too large (more than 1 GiB in total). Narrow the target."));
          await writeFile(join(destination, path), source.data, { flag: "wx", mode: source.executable ? 0o755 : 0o644 });
          copied.add(path);
          files.push({
            path,
            bytes: source.data.length,
            lines: countLines(source.data),
            hash: createHash("sha256").update(source.data).digest("hex"),
          });
        }
      }
    }
  }

  if (files.some((f) => /\.(rs|go)$/.test(f.path))) {
    for (const path of binaries) {
      signal.throwIfAborted();
      const source = await readInside(join(root, path), MAX_FILE_BYTES).catch(() => "special" as const);
      if (typeof source === "string") continue;
      total += source.data.length;
      if (total > MAX_TOTAL_BYTES) break; // Optional for analysis; stop copying assets if budget is hit.
      await mkdir(dirname(join(assets, path)), { recursive: true });
      await writeFile(join(assets, path), source.data, { flag: "wx", mode: 0o644 });
      embedded.add(path);
    }
  }

  // Recreate only internal symlinks as relative links. Exclude links whose target was excluded.
  for (const { path, to } of links) {
    if (copied.has(to)) {
      await symlink(relative(dirname(path), to) || ".", join(destination, path));
    } else {
      if (embedded.has(to)) {
        await mkdir(dirname(join(assets, path)), { recursive: true });
        await symlink(relative(dirname(path), to), join(assets, path));
      }
      const cover = excluded.find((e) => to === e.path || to.startsWith(`${e.path}/`));
      excluded.push({ path, reason: cover?.reason ?? "special" });
    }
  }
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
  return { files: files.sort(byPath), excluded: excluded.sort(byPath), assets: embedded.size > 0 ? assets : null };
}
