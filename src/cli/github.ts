// Parses GitHub URLs and downloads a single commit from a public repository.
// Repository contents are untrusted, so user git config, credentials, hooks, and env vars are completely isolated.
import { spawn } from "node:child_process";
import { mkdir, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ScanOrigin } from "../contracts.ts";
import { many, rt, t, type Text } from "../i18n/index.ts";
import { oneLine } from "../report/text.ts";
import { UsageError } from "./context.ts";

export interface Repository {
  owner: string;
  name: string;
  /** Normalized URL that re-parses to the same repository specification. */
  url: string;
  /** Path after /tree/. Branch names may contain "/", so the ref/subpath split is resolved during fetch. */
  tree?: string;
  commit?: string;
}

const MAX_BYTES = 1024 * 1024 * 1024;
const MAX_ENTRIES = 200_000;
const SHA = /^[0-9a-f]{40}$/;
/** Scratch directory name using a character invalid in GitHub repo names to avoid collisions. */
const WORK = ".download~";
/** macOS limits paths to 1024 bytes; exceeding this can create files that cannot be deleted. */
const MAX_PATH_BYTES = 1000;
const SECRET: Text = "Remove the user name, password or token from the URL. Only public repositories can be scanned by URL.";

/** Returns undefined for non-GitHub inputs. Throws UsageError for GitHub URLs that cannot be safely scanned. */
export function parseRepository(text: string): Repository | undefined {
  const typed = text.trim().replace(/^git clone\s+/i, "").replace(/^git@github\.com:/i, "https://github.com/");
  const full = /^(www\.)?github\.com\//i.test(typed) ? `https://${typed}` : typed;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(full) || /^file:/i.test(full)) {
    if (/^[^/~.\s]+@(www\.)?github\.com\//i.test(full)) throw new UsageError(rt(SECRET));
    return undefined;
  }
  let url: URL;
  let parts: string[];
  try {
    url = new URL(full);
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new UsageError(rt("This URL cannot be read. Use one like https://github.com/owner/repo"));
  }
  // Omit the URL from error messages so embedded tokens never leak into terminals or logs.
  if (url.password || (url.username && url.username !== "git")) throw new UsageError(rt(SECRET));
  if (!/^(www\.)?github\.com$/i.test(url.host) || !/^(https?|ssh|git):$/.test(url.protocol)) throw new UsageError(rt("Only GitHub repositories can be scanned by URL, such as https://github.com/owner/repo"));
  const [owner = "", repo = "", kind, ...rest] = parts;
  const name = repo.replace(/\.git$/i, "");
  if (!/^[A-Za-z0-9_][A-Za-z0-9_-]{0,99}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(name) || /^\.+$/.test(name)) {
    throw new UsageError(rt("This is not the address of a repository. Use one like https://github.com/owner/repo"));
  }
  const base = { owner, name, url: `https://github.com/${owner}/${name}` };
  if (kind === undefined) return base;
  const commit = rest[0]?.toLowerCase() ?? "";
  if (kind === "commit" && rest.length === 1 && SHA.test(commit)) return { ...base, url: `${base.url}/commit/${commit}`, commit };
  // Prefix release tag URLs with refs/tags so locate() never confuses a tag with a same-named branch.
  const names = kind === "releases" && rest[0] === "tag" && rest[1] ? ["refs/tags", ...rest.slice(1)] : kind === "tree" ? rest : [];
  const tree = names.join("/");
  // Branch name validity is checked against real remote refs during fetch.
  if (!tree || /[\x00-\x1f\x7f]/.test(tree) || tree.split("/").some((p) => p === "" || p === "." || p === "..")) {
    throw new UsageError(rt("This page cannot be scanned. To scan the whole repository, use {0}", base.url));
  }
  return { ...base, url: `${base.url}/tree/${tree.split("/").map(encodeURIComponent).join("/")}`, tree };
}

export interface DownloadOptions {
  signal: AbortSignal;
  onProgress: (message: string) => void;
  /** Used by tests to point at a local git server. */
  server?: string;
  maxBytes?: number;
}

/** Downloads source files only (no .git history) into a non-existent folder. Leaves nothing behind on failure. */
export async function downloadRepository(repository: Repository, folder: string, options: DownloadOptions): Promise<ScanOrigin> {
  const { signal, onProgress, server = "https://github.com", maxBytes = MAX_BYTES } = options;
  const { owner, name, tree } = repository;
  const label = `${owner}/${name}`;
  const remote = `${server}/${owner}/${name}.git`;
  const parent = dirname(folder);
  const work = join(parent, WORK);
  const checkout = join(work, "repo");
  const git = (args: string[], limit?: { bytes: number }) => runGit(args, { cwd: checkout, home: work, scheme: new URL(server).protocol.slice(0, -1), signal, limit });

  onProgress(t("Downloading {0} from GitHub", label));
  try {
    await mkdir(checkout, { recursive: true, mode: 0o700 });
    await git(["init", "--quiet", "--template="]);
    // Neutralize repository .gitattributes so filter/encoding rules cannot inflate files or hide code from scanning.
    await mkdir(join(checkout, ".git/info"), { recursive: true });
    await writeFile(join(checkout, ".git/info/attributes"), "* !filter !ident !text !eol !crlf !working-tree-encoding\n");
    let ref = repository.commit ?? "HEAD";
    let path = "";
    if (tree !== undefined) ({ ref, path } = locate(tree, await git(["ls-remote", "--heads", "--tags", "--", remote])));
    await git(["fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--no-write-commit-graph", "--", remote, ref], { bytes: maxBytes });
    const commit = (await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();

    // Check uncompressed tree size before checkout so compressed blobs cannot fill the disk.
    let bytes = 0;
    let submodules = 0;
    let clashes = 0;
    const seen = new Set<string>();
    const room = MAX_PATH_BYTES - Buffer.byteLength(checkout);
    // -t includes directories so deeply nested empty trees count toward the entry limit.
    const entries = (await git(["ls-tree", "-r", "-t", "-l", "-z", commit])).split("\0").filter(Boolean);
    for (const entry of entries) {
      const tab = entry.indexOf("\t");
      const [, type, , size] = entry.slice(0, tab).split(/ +/);
      const file = entry.slice(tab + 1);
      if (Buffer.byteLength(file) > room) throw new UsageError(rt("{0} has a file path that is too long for this computer.", label));
      if (type === "commit") submodules++;
      if (type !== "blob") continue;
      bytes += Number(size) || 0;
      // Case-insensitive filesystems (macOS/Windows) keep only one file when paths differ only in case.
      const key = process.platform === "linux" ? file : file.normalize("NFC").toLowerCase();
      if (seen.has(key)) clashes++;
      seen.add(key);
    }
    if (entries.length > MAX_ENTRIES || bytes > maxBytes) throw tooLarge();
    await git(["checkout", "--quiet", "--detach", commit]);
    await rm(join(checkout, ".git"), { recursive: true, force: true });

    const root = await realpath(checkout);
    const source = join(root, path);
    // Reject symlinks that resolve outside the checked-out root.
    if ((await realpath(source).catch(() => "")) !== source || !(await stat(source)).isDirectory()) {
      throw new UsageError(rt("The folder {0} was not found in {1}.", oneLine(path, 200), label));
    }
    await rename(source, folder);
    onProgress(t("Downloaded {0} at commit {1}", label, commit.slice(0, 10)));
    const missing = [
      ...(submodules ? [rt(many(submodules, "submodule"))] : []),
      ...(clashes ? [rt("{0} with the same name as another except for upper and lower case", many(clashes, "file"))] : []),
    ].join(", ");
    return { url: `https://github.com/${label}`, commit, ...(path && { path }), ...(missing && { missing }) };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof GitError) throw new UsageError(explain(error, label));
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
    await rmdir(parent).catch(() => {}); // Removes parent only when failure left it empty.
  }
}

/** Removes leftover download scratch directories from crashed runs, skipping any newer than 24h to avoid touching active downloads. */
export async function removeStaleDownloads(home: string): Promise<void> {
  for (const run of await readdir(home).catch(() => [])) {
    const work = join(home, run, "source", WORK);
    const made = await stat(work).then((s) => s.mtimeMs, () => Infinity);
    if (Date.now() - made > 24 * 60 * 60 * 1000) await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

const tooLarge = () => new UsageError(rt("The repository is too large (more than 1 GiB or 200,000 files)."));

/** Splits a /tree/ path like "feature/x/src" into an existing remote ref and the remaining subpath. */
function locate(tree: string, refs: string): { ref: string; path: string } {
  const known = new Set(refs.split("\n").map((l) => l.split("\t")[1]).filter((r) => !r?.endsWith("^{}")));
  const parts = tree.split("/");
  for (let n = parts.length; n > 0; n--) {
    const name = parts.slice(0, n).join("/");
    const ref = [`refs/heads/${name}`, `refs/tags/${name}`, name].find((r) => known.has(r)) ?? (n === 1 && SHA.test(name) ? name : undefined);
    if (ref) return { ref, path: parts.slice(n).join("/") };
  }
  throw new UsageError(rt("No branch, tag or full commit ID matches {0}.", oneLine(tree, 200)));
}

class GitError extends Error {}

function explain({ message }: GitError, label: string): string {
  if (/not found|could not read Username|Authentication failed|returned error: 40[134]/i.test(message)) {
    return rt("{0} was not found on GitHub, or it is private. For a private repository, clone it yourself and scan the folder.", label);
  }
  if (/couldn't find remote ref|not our ref/i.test(message)) return rt("The requested commit or branch was not found in {0}.", label);
  if (/could not resolve host|failed to connect|couldn't connect|timed out|too slow/i.test(message)) return rt("GitHub could not be reached. Check your internet connection and try again.");
  return rt("{0} could not be downloaded: {1}", label, oneLine(/^(?:fatal|error): .*/m.exec(message)?.[0] ?? message, 300));
}

interface GitOptions {
  cwd: string;
  home: string;
  scheme: string;
  signal: AbortSignal;
  limit: { bytes: number } | undefined;
}

const PASSED = ["PATH", "TMPDIR", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const MAX_OUTPUT = 64 * 1024 * 1024;

// Runs git in an isolated environment: allows only the target URL scheme and disables credentials, hooks, fsmonitor, submodules, and auto-gc.
function runGit(args: string[], { cwd, home, scheme, signal, limit }: GitOptions): Promise<string> {
  signal.throwIfAborted();
  const config = [
    "protocol.allow=never", `protocol.${scheme}.allow=always`, "credential.helper=", "core.hooksPath=/dev/null", "core.fsmonitor=false",
    "core.protectHFS=true", "core.protectNTFS=true", "submodule.recurse=false", "gc.auto=0", "maintenance.auto=false",
    "fetch.unpackLimit=1", // Force packfile storage so runGit can enforce the byte limit while fetching.
    "http.lowSpeedLimit=1000", "http.lowSpeedTime=120", // Large repositories may take a while before streaming begins.
  ];
  // Override HOME and XDG_CONFIG_HOME so ~/.netrc and user git configs cannot supply credentials.
  const env: NodeJS.ProcessEnv = {
    HOME: home, XDG_CONFIG_HOME: home, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "",
  };
  for (const name of PASSED) if (process.env[name] !== undefined) env[name] = process.env[name];

  const { promise, resolve, reject } = Promise.withResolvers<string>();
  // Spawn detached so killing -pid terminates git and any helper subprocesses together.
  const child = spawn("git", [...config.flatMap((c) => ["-c", c]), ...args], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stopped: unknown;
  const stop = (reason: unknown) => {
    stopped ??= reason;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  };
  const abort = () => stop(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const packs = join(cwd, ".git", "objects", "pack");
  const watch = limit && setInterval(async () => {
    const names = await readdir(packs).catch(() => []);
    const sizes = await Promise.all(names.map((n) => stat(join(packs, n)).then((s) => s.size, () => 0)));
    if (sizes.reduce((a, b) => a + b, 0) > limit.bytes) stop(tooLarge());
  }, 500);
  const chunks: Buffer[] = [];
  let length = 0;
  let errors = "";
  child.stdout.on("data", (d: Buffer) => {
    length += d.length;
    if (length > MAX_OUTPUT) stop(tooLarge());
    else chunks.push(d);
  });
  child.stderr.on("data", (d: Buffer) => (errors = (errors + d).slice(-10_000)));
  const settle = () => {
    clearInterval(watch);
    signal.removeEventListener("abort", abort);
  };
  child.on("error", (error: NodeJS.ErrnoException) => {
    settle();
    reject(error.code === "ENOENT" ? new UsageError(rt("Git is needed to scan a repository by URL, but it was not found.")) : error);
  });
  child.on("close", (code) => {
    settle();
    if (stopped !== undefined) reject(stopped);
    else if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
    else reject(new GitError(errors || `git ended with code ${code}`));
  });
  return promise;
}
