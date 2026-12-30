import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { type DownloadOptions, downloadRepository, parseRepository, removeStaleDownloads } from "../src/cli/github.ts";

const root = mkdtempSync(join(tmpdir(), "plastic-github-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("GitHubのURLを、いろいろな書き方から読み取る", () => {
  const url = "https://github.com/harttle/liquid.js";
  for (const text of [url, `${url}/`, `${url}.git`, ` ${url}?tab=readme#top `, "http://www.github.com/harttle/liquid.js", "github.com/harttle/liquid.js", "GitHub.com/harttle/liquid.js", "git@github.com:harttle/liquid.js.git", "ssh://git@github.com/harttle/liquid.js.git"]) {
    assert.deepEqual(parseRepository(text), { owner: "harttle", name: "liquid.js", url }, text);
  }
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(parseRepository(`${url}/commit/${sha}`), { owner: "harttle", name: "liquid.js", url: `${url}/commit/${sha}`, commit: sha });
  assert.equal(parseRepository(`${url}/tree/feature/%E6%97%A5%E6%9C%AC/src/`)?.tree, "feature/日本/src");
  assert.equal(parseRepository(`${url}/releases/tag/v1.0`)?.tree, "refs/tags/v1.0");
  assert.equal(parseRepository(`git clone ${url}.git`)?.url, url);
  for (const [path, tree] of [["main/app/%5Bslug%5D", "main/app/[slug]"], ["main/My%20Folder", "main/My Folder"], ["main/-x/~a", "main/-x/~a"]]) assert.equal(parseRepository(`${url}/tree/${path}`)?.tree, tree);
  for (const text of [url, `${url}/commit/${sha}`, `${url}/tree/a/b%23c%25`, `${url}/releases/tag/v1`]) assert.equal(parseRepository(parseRepository(text)!.url)?.url, parseRepository(text)!.url, "読み直しても同じ");
});

test("フォルダの場所はURLとして扱わない", () => {
  for (const text of ["", ".", "/srv/github.com/a/b", "~/x", "github.com", "a/b", "file:///srv/x", "C:\\x"]) assert.equal(parseRepository(text), undefined, text);
});

test("調べられないURLは、理由を伝えて断る。URLの中の秘密は繰り返さない", () => {
  const no = (text: string, reason: RegExp) =>
    assert.throws(() => parseRepository(text), (e: Error) => (assert.match(e.message, reason), assert.doesNotMatch(e.message, /s3cret/), true), text);
  for (const text of ["https://s3cret@github.com/a/b", "https://u:s3cret@github.com/a/b", "x-access-token:s3cret@github.com/a/b", "git clone https://s3cret@github.com/a/b"]) no(text, /Remove the user name/);
  for (const text of ["https://gitlab.com/a/b", "https://github.com.evil.example/a/b", "https://github.com:8443/a/b", "ftp://github.com/a/b", "https://127.0.0.1/a/b"]) no(text, /Only GitHub/);
  for (const text of ["https://github.com/a", "https://github.com/", "https://github.com/-a/b", "https://github.com/a/..", "https://github.com/a/%2e%2e", "https://github.com/a/b%2Fc", "https://github.com/a/.git"]) no(text, /not the address of a repository/);
  for (const page of ["pull/3", "blob/main/a.ts", "issues", "tree", "releases", "releases/tag", "tree/a%2F..%2Fb", "tree/a%0ab", "commit/abc"]) no(`https://github.com/a/b/${page}`, /cannot be scanned.*github\.com\/a\/b$/);
  no("https://github.com/a/%zz", /cannot be read/);
});

// ───── Downloading (uses a local git repository in place of GitHub) ─────

const server = join(root, "server");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();

function publish(name: string, fill: (dir: string) => void): string {
  const dir = join(server, "me", `${name}.git`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "uploadpack.allowAnySHA1InWant", "true");
  fill(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "1");
  return dir;
}

let count = 0;
async function download(url: string, options: Partial<DownloadOptions> = {}) {
  const repository = parseRepository(`https://github.com/me/${url}`)!;
  const place = join(root, `out-${count++}`);
  const folder = join(place, "source", repository.name);
  const notes: string[] = [];
  const run = downloadRepository(repository, folder, { signal: new AbortController().signal, onProgress: (n) => notes.push(n), server: `file://${server}`, ...options });
  return { run, folder, place, notes };
}

test("1つのコミットのコードだけを取得し、更新履歴も作業用のフォルダも残さない", async () => {
  const dir = publish("app", (d) => {
    mkdirSync(join(d, "src"));
    writeFileSync(join(d, "src/a.ts"), "1\n");
  });
  const first = git(dir, "rev-parse", "HEAD");
  git(dir, "tag", "v1");
  git(dir, "checkout", "-qb", "feature/x");
  writeFileSync(join(dir, "src/a.ts"), "2\n");
  git(dir, "commit", "-qam", "2");
  const second = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "main");

  // Branch and tag sharing the same name (tests ref disambiguation between /tree/ and /releases/tag/)
  const both = publish("both", (d) => writeFileSync(join(d, "a.ts"), "tag\n"));
  const bothTag = git(both, "rev-parse", "HEAD");
  git(both, "tag", "v1");
  writeFileSync(join(both, "a.ts"), "branch\n");
  git(both, "commit", "-qam", "2");
  git(both, "branch", "v1");
  const bothBranch = git(both, "rev-parse", "HEAD");
  const odd = git(publish(".download", (d) => {
    mkdirSync(join(d, "my [x] ~dir"));
    writeFileSync(join(d, "my [x] ~dir/a.ts"), "odd\n");
  }), "rev-parse", "HEAD");
  const contents = { [first]: "1\n", [second]: "2\n", [bothTag]: "tag\n", [bothBranch]: "branch\n", [odd]: "odd\n" };

  for (const [url, commit, file, path] of [
    ["app", first, "src/a.ts"], ["app/tree/v1", first, "src/a.ts"], ["app/releases/tag/v1", first, "src/a.ts"], [`app/commit/${second}`, second, "src/a.ts"], [`app/tree/${second}`, second, "src/a.ts"],
    ["app/tree/refs/heads/main", first, "src/a.ts"], ["both/tree/v1", bothBranch, "a.ts"], ["both/releases/tag/v1", bothTag, "a.ts"], [".download/tree/main/my [x] ~dir", odd, "a.ts", "my [x] ~dir"],
    ["app/tree/feature/x", second, "src/a.ts"], ["app/tree/feature/x/src", second, "a.ts", "src"],
  ] as const) {
    const d = await download(url);
    assert.deepEqual(await d.run, { url: `https://github.com/me/${url.split("/")[0]}`, commit, ...(path && { path }) }, url);
    assert.equal(readFileSync(join(d.folder, file), "utf8"), contents[commit], url);
    assert.deepEqual(readdirSync(join(d.place, "source")), [url.split("/")[0]]);
    assert.equal(existsSync(join(d.folder, ".git")), false);
    assert.match(d.notes.join("\n"), /^Downloading me\/\S+ from GitHub\nDownloaded me\/\S+ at commit [0-9a-f]{10}$/);
  }
});

test("見つからないときや取得に失敗したときは、読める理由を伝え、何も残さない", async () => {
  publish("small", (d) => {
    writeFileSync(join(d, "a.ts"), "x".repeat(5000));
    symlinkSync("/etc", join(d, "out"));
  });
  for (const [url, reason, options] of [
    ["missing", /could not be downloaded|was not found on GitHub/],
    ["small/tree/nope", /No branch, tag or full commit ID matches nope/],
    [`small/commit/${"0".repeat(40)}`, /commit or branch was not found|could not be downloaded/],
    ["small/tree/main/nope", /folder nope was not found/],
    ["small/tree/main/a.ts", /folder a\.ts was not found/],
    ["small/tree/main/out", /folder out was not found/],
    ["small", /too large/, { maxBytes: 1000 }],
  ] as [string, RegExp, Partial<DownloadOptions>?][]) {
    const d = await download(url, options);
    await assert.rejects(d.run, reason, url);
    assert.deepEqual(readdirSync(d.place), [], url);
  }
  const stopped = new AbortController();
  const d = await download("small", { signal: stopped.signal });
  stopped.abort(new Error("Interrupted by the user"));
  await assert.rejects(d.run, /Interrupted by the user/);
  assert.deepEqual(existsSync(d.place) ? readdirSync(d.place) : [], []);
});

test("取得したコードに、利用者の設定やコマンドを使わせない", async () => {
  const mark = join(root, "ran");
  const home = join(root, "evil-home");
  mkdirSync(join(home, "hooks"), { recursive: true });
  writeFileSync(join(home, "hooks/post-checkout"), `#!/bin/sh\ntouch '${mark}'\n`, { mode: 0o755 });
  writeFileSync(join(home, ".gitconfig"), `[core]\n\thooksPath = ${join(home, "hooks")}\n[filter "x"]\n\tsmudge = touch '${mark}'; cat\n\trequired = true\n`);
  publish("filters", (d) => {
    writeFileSync(join(d, ".gitattributes"), "*.ts filter=x\n");
    writeFileSync(join(d, "a.ts"), "1\n");
  });
  const before = { HOME: process.env.HOME, GIT_DIR: process.env.GIT_DIR, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  Object.assign(process.env, { HOME: home, GIT_DIR: join(root, "elsewhere"), GIT_CONFIG_GLOBAL: join(home, ".gitconfig") });
  try {
    const d = await download("filters");
    await d.run;
    assert.equal(readFileSync(join(d.folder, "a.ts"), "utf8"), "1\n");
  } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  assert.equal(existsSync(mark), false);
});

test("リポジトリの設定で、中身を膨らませたり、調査から隠したりできない", async () => {
  const text = "$Id$\n".repeat(200);
  const dir = publish("attributes", (d) => writeFileSync(join(d, "a.ts"), text));
  const put = (args: string[], input: string) => execFileSync("git", args, { cwd: dir, input, encoding: "utf8" }).trim();
  const attributes = put(["hash-object", "-w", "--stdin"], "*.ts ident working-tree-encoding=UTF-16 eol=crlf\n");
  const id = put(["mktree"], `100644 blob ${attributes}\t.gitattributes\n100644 blob ${git(dir, "rev-parse", "HEAD:a.ts")}\ta.ts\n`);
  git(dir, "branch", "-f", "hostile", git(dir, "commit-tree", id, "-m", "x"));
  const d = await download("attributes/tree/hostile");
  await d.run;
  assert.equal(readFileSync(join(d.folder, "a.ts"), "utf8"), text);
});

test("取得の途中で大きすぎると分かれば、ファイルが少なくても止める", async () => {
  publish("few", (d) => writeFileSync(join(d, "a.bin"), randomBytes(3_000_000)));
  const d = await download("few", { maxBytes: 100_000 });
  const packed: number[] = [];
  const packs = join(d.place, "source/.download~/repo/.git/objects");
  const timer = setInterval(() => existsSync(packs) && packed.push(readdirSync(packs).filter((n) => n.length === 2).length), 1);
  await assert.rejects(d.run, /too large/).finally(() => clearInterval(timer));
  assert.ok(packed.length > 0 && packed.every((n) => n === 0), "ばらばらのファイルでは書かない");
});

test("空のフォルダの入れ子と、長すぎるパスは、書き出す前に断る", async () => {
  const dir = publish("bomb", (d) => writeFileSync(join(d, "a.ts"), "1\n"));
  const tree = (...entries: string[]) => execFileSync("git", ["mktree"], { cwd: dir, input: entries.map((e) => `${e}\n`).join(""), encoding: "utf8" }).trim();
  const point = (branch: string, id: string) => git(dir, "branch", "-f", branch, git(dir, "commit-tree", id, "-m", "x"));
  let id = tree();
  for (let level = 0; level < 9; level++) id = tree(...Array.from({ length: 12 }, (_, i) => `040000 tree ${id}\td${String(i).padStart(2, "0")}`));
  point("bomb", id);
  let long = git(dir, "rev-parse", "HEAD^{tree}");
  for (let level = 0; level < 10; level++) long = tree(`040000 tree ${long}\t${"n".repeat(100)}`);
  point("long", long);
  for (const [url, reason] of [["bomb/tree/bomb", /too large/], ["bomb/tree/long", /path that is too long/]] as const) {
    const d = await download(url);
    const from = performance.now();
    await assert.rejects(d.run, reason);
    assert.ok(performance.now() - from < 10_000);
    assert.deepEqual(readdirSync(d.place), []);
  }
});

test("取得できなかったものを伝える", async () => {
  const dir = publish("partial", (d) => writeFileSync(join(d, "a.ts"), "1\n"));
  const blob = git(dir, "rev-parse", "HEAD:a.ts");
  const input = `100644 blob ${blob}\tA.ts\n100644 blob ${blob}\ta.ts\n160000 commit ${"1".repeat(40)}\tlib\n`;
  const id = execFileSync("git", ["mktree", "--missing"], { cwd: dir, input, encoding: "utf8" }).trim();
  git(dir, "branch", "-f", "partial", git(dir, "commit-tree", id, "-m", "x"));
  const d = await download("partial/tree/partial");
  assert.equal((await d.run).missing, process.platform === "linux" ? "1 submodule" : "1 submodule, 1 file with the same name as another except for upper and lower case");
});

test("強制終了で残った古い取得だけを消す", async () => {
  const home = join(root, "stale");
  const at = (run: string) => join(home, run, "source/.download~");
  for (const run of ["old", "new"]) mkdirSync(join(at(run), "repo"), { recursive: true });
  mkdirSync(join(home, "old/source/app"));
  utimesSync(at("old"), 1, 1);
  await removeStaleDownloads(home);
  assert.deepEqual([readdirSync(join(home, "old/source")), readdirSync(join(home, "new/source"))], [["app"], [".download~"]]);
  await removeStaleDownloads(join(root, "nowhere"));
});
