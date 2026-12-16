// Run with: node --test lib/*.test.mjs
// GitHub's API is replaced by a fake built from a nested object, so these
// tests count exactly which GitHub calls each step makes.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadRepo, loadRepoTree, loadTree, listDir, hasFile, canCrawl, crawlPolicy, EAGER_TREE_MAX_KB } from "./github.js";
import { applyListing, nextCrawlTarget, dirForQuery } from "./client/tree.ts";
import { buildTree } from "./client/files.ts";

const sha = (s) => createHash("sha1").update(s).digest("hex");

// Builds git tree objects (keyed by sha) from { "name": size | { ...folder } }.
function fakeRepo(spec) {
  const trees = new Map();
  const build = (node, path) => {
    const entries = Object.entries(node).map(([name, value]) => {
      const p = path ? `${path}/${name}` : name;
      if (typeof value === "number") return { path: name, type: "blob", sha: sha(`blob:${p}`), size: value };
      return { path: name, type: "tree", sha: build(value, p) };
    });
    const id = sha(`tree:${path}:${JSON.stringify(entries)}`);
    trees.set(id, entries);
    return id;
  };
  const root = build(spec, "");
  return { trees, root };
}

function recursiveEntries(trees, id, prefix = "") {
  const out = [];
  for (const e of trees.get(id)) {
    const p = prefix ? `${prefix}/${e.path}` : e.path;
    out.push({ ...e, path: p });
    if (e.type === "tree") out.push(...recursiveEntries(trees, e.sha, p));
  }
  return out;
}

let repos;
let calls;
let remaining;

beforeEach(() => {
  repos = new Map();
  calls = [];
  remaining = 4000;
});

// Each test registers its own owner/repo, since the module caches are shared.
function serve(name, spec, { sizeKb = 100, truncateAbove = Infinity } = {}) {
  const repo = fakeRepo(spec);
  const commit = sha(`commit:${name}`);
  repos.set(name, { ...repo, commit, sizeKb, truncateAbove });
  return commit;
}

globalThis.fetch = async (url) => {
  const u = new URL(url);
  calls.push(u.pathname + u.search);
  remaining -= 1;
  const json = (body, status = 200) => ({
    ok: status < 400,
    status,
    headers: new Map([
      ["x-ratelimit-remaining", String(remaining)],
      ["x-ratelimit-limit", "60"],
      ["x-ratelimit-reset", "0"],
    ]),
    json: async () => body,
  });
  const m = u.pathname.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
  const repo = m && repos.get(`${m[1]}/${m[2]}`);
  if (!repo) return json({}, 404);
  const rest = m[3] || "";
  if (rest === "") return json({ owner: { login: m[1] }, name: m[2], default_branch: "main", size: repo.sizeKb, topics: [] });
  if (rest === "/branches") return json([{ name: "main", commit: { sha: repo.commit } }]);
  const t = rest.match(/^\/git\/trees\/([0-9a-f]{40})$/);
  if (t) {
    const id = t[1] === repo.commit ? repo.root : t[1];
    if (!repo.trees.has(id)) return json({}, 404);
    if (u.searchParams.get("recursive")) {
      const all = recursiveEntries(repo.trees, id);
      const truncated = all.length > repo.truncateAbove;
      return json({ sha: id, tree: truncated ? all.slice(0, repo.truncateAbove) : all, truncated });
    }
    return json({ sha: id, tree: repo.trees.get(id), truncated: false });
  }
  return json({}, 404);
};

const treeCalls = () => calls.filter((c) => c.includes("/git/trees/"));
const paths = (files) => files.map((f) => f.path).sort();

const SPEC = {
  "README.md": 10,
  "package.json": 20,
  src: { "index.ts": 30, lib: { "util.ts": 5, deep: { "x.ts": 1 } } },
  docs: { "guide.md": 7 },
  node_modules: { pkg: { "index.js": 1 } },
  assets: { "logo.png": 100 },
};

test("a small repo still loads in one recursive call, complete", async () => {
  const commit = serve("o/small", SPEC);
  const meta = await loadRepo("o", "small");
  assert.equal(meta.sha, commit);
  const tree = await loadRepoTree(meta);
  assert.equal(tree.lazy, false);
  assert.equal(tree.complete, true);
  assert.deepEqual(tree.dirs, []);
  assert.deepEqual(paths(tree.files), ["README.md", "docs/guide.md", "package.json", "src/index.ts", "src/lib/deep/x.ts", "src/lib/util.ts"]);
  assert.deepEqual(treeCalls(), [`/repos/o/small/git/trees/${commit}?recursive=1`]);
});

test("a huge repo opens with its root folder in one non-recursive call", async () => {
  const commit = serve("o/huge", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  const tree = await loadRepoTree(await loadRepo("o", "huge"));
  assert.equal(tree.lazy, true);
  assert.equal(tree.complete, false);
  assert.deepEqual(paths(tree.files), ["README.md", "package.json"]);
  // node_modules is never listed; assets is (it is a folder, its images are filtered).
  assert.deepEqual(tree.dirs.map((d) => d.path).sort(), ["assets", "docs", "src"]);
  assert.deepEqual(treeCalls(), [`/repos/o/huge/git/trees/${commit}`]);
  // The other routes see the same tree without new calls.
  calls = [];
  assert.equal((await loadTree("o", "huge", commit)).files.length, 2);
  assert.deepEqual(calls, []);
});

test("a repo whose recursive tree GitHub truncates falls back to lazy loading", async () => {
  const commit = serve("o/trunc", SPEC, { truncateAbove: 5 });
  const tree = await loadRepoTree(await loadRepo("o", "trunc"));
  assert.equal(tree.lazy, true);
  assert.deepEqual(paths(tree.files), ["README.md", "package.json"]);
  assert.deepEqual(treeCalls(), [`/repos/o/trunc/git/trees/${commit}?recursive=1`, `/repos/o/trunc/git/trees/${commit}`]);
});

test("listing a folder recursively settles its whole subtree in one call, then caches it", async () => {
  const commit = serve("o/sub", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  await loadRepoTree(await loadRepo("o", "sub"));
  calls = [];
  const listing = await listDir("o", "sub", commit, "src", { recursive: true });
  assert.equal(listing.complete, true);
  assert.equal(listing.calls, 1);
  assert.deepEqual(listing.dirs, []);
  assert.deepEqual(paths(listing.files), ["src/index.ts", "src/lib/deep/x.ts", "src/lib/util.ts"]);
  const tree = await loadTree("o", "sub", commit);
  assert.deepEqual(tree.dirs.map((d) => d.path).sort(), ["assets", "docs"]);
  assert.ok(tree.files.some((f) => f.path === "src/lib/deep/x.ts"));
  assert.equal((await listDir("o", "sub", commit, "src", { recursive: true })).calls, 0);
});

test("a subtree GitHub truncates is listed one level instead, leaving its subfolders pending", async () => {
  const commit = serve("o/bigsub", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1, truncateAbove: 3 });
  await loadRepoTree(await loadRepo("o", "bigsub"));
  const listing = await listDir("o", "bigsub", commit, "src", { recursive: true });
  assert.equal(listing.complete, false);
  assert.equal(listing.calls, 2);
  assert.deepEqual(paths(listing.files), ["src/index.ts"]);
  assert.deepEqual(listing.dirs.map((d) => d.path), ["src/lib"]);
  const tree = await loadTree("o", "bigsub", commit);
  assert.ok(tree.dirs.some((d) => d.path === "src/lib"));
  assert.ok(!tree.dirs.some((d) => d.path === "src"));
});

test("a deep folder that is not known yet is reached by listing its ancestors", async () => {
  const commit = serve("o/walk", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  await loadRepoTree(await loadRepo("o", "walk"));
  const listing = await listDir("o", "walk", commit, "src/lib/deep");
  // src and src/lib are listed to find the folder, then the folder itself.
  assert.equal(listing.calls, 3);
  assert.deepEqual(paths(listing.files), ["src/lib/deep/x.ts"]);
  // The folders on the way were listed one level only; the crawl can redo them whole.
  const walked = await loadTree("o", "walk", commit);
  assert.deepEqual(walked.partial.sort(), ["src", "src/lib", "src/lib/deep"]);
  const whole = await listDir("o", "walk", commit, "src", { recursive: true });
  assert.equal(whole.complete, true);
  assert.deepEqual((await loadTree("o", "walk", commit)).partial, []);
  await assert.rejects(listDir("o", "walk", commit, "src/nope"), /Folder not found/);
  await assert.rejects(listDir("o", "walk", commit, "../etc"), /Invalid folder/);
  await assert.rejects(listDir("o", "walk", commit, "node_modules/pkg"), /Invalid folder/);
});

test("hasFile finds files in folders that are not listed yet, and only real ones", async () => {
  const commit = serve("o/has", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  await loadRepoTree(await loadRepo("o", "has"));
  assert.equal(await hasFile("o", "has", commit, "src/lib/deep/x.ts"), true);
  assert.equal(await hasFile("o", "has", commit, "src/lib/deep/missing.ts"), false);
  assert.equal(await hasFile("o", "has", commit, "README.md"), true);
  assert.equal(await hasFile("o", "has", commit, "../README.md"), false);
  assert.equal(await hasFile("o", "has", commit, "node_modules/pkg/index.js"), false);
  assert.equal(await hasFile("o", "has", commit, "assets/logo.png"), false);
});

test("the crawl budget is small without a token, and stops near the rate limit", async () => {
  delete process.env.GITHUB_TOKEN;
  assert.deepEqual(crawlPolicy(), { budget: 30, reserve: 10 });
  const commit = serve("o/rate", SPEC, { sizeKb: EAGER_TREE_MAX_KB + 1 });
  remaining = 50;
  await loadRepoTree(await loadRepo("o", "rate"));
  assert.equal(canCrawl(), true);
  remaining = 10;
  await listDir("o", "rate", commit, "docs");
  assert.equal(canCrawl(), false);
  remaining = 4000;
  await listDir("o", "rate", commit, "assets");
  assert.equal(canCrawl(), true);
});

// ---- Client helpers ---------------------------------------------------------

test("applyListing merges files and settles folders", () => {
  const start = { files: [{ path: "README.md", size: 1 }], dirs: [{ path: "src" }, { path: "src/lib" }, { path: "docs" }] };
  const flat = applyListing(start, { path: "docs", files: [{ path: "docs/a.md", size: 1 }], dirs: [{ path: "docs/img" }], complete: false });
  assert.deepEqual(paths(flat.files), ["README.md", "docs/a.md"]);
  assert.deepEqual(flat.dirs.map((d) => d.path), ["src", "src/lib", "docs/img"]);
  const whole = applyListing(flat, { path: "src", files: [{ path: "src/lib/x.ts", size: 1 }], dirs: [], complete: true });
  assert.deepEqual(whole.dirs.map((d) => d.path), ["docs/img"]);
  // Re-applying the same listing changes nothing.
  assert.equal(applyListing(whole, { path: "src", files: [{ path: "src/lib/x.ts", size: 1 }], dirs: [], complete: true }), whole);
});

test("the crawl takes the shallowest pending folder first", () => {
  const dirs = [{ path: "b/c" }, { path: "z" }, { path: "a" }, { path: "a/b/c" }];
  assert.equal(nextCrawlTarget(dirs), "a");
  assert.equal(nextCrawlTarget(dirs, new Set(["a"])), "z");
  assert.equal(nextCrawlTarget([]), null);
  // A folder listed one level only is redone whole before its subfolders one by one.
  assert.equal(nextCrawlTarget([{ path: "drivers/net" }, { path: "drivers/gpu" }], new Set(), ["drivers"]), "drivers");
});

test("one-level listings are tracked until a whole-subtree listing covers them", () => {
  let tree = { files: [], dirs: [{ path: "drivers" }], partial: [] };
  tree = applyListing(tree, { path: "drivers", files: [], dirs: [{ path: "drivers/net" }], complete: false });
  tree = applyListing(tree, { path: "drivers/net", files: [{ path: "drivers/net/a.c", size: 1 }], dirs: [{ path: "drivers/net/e1000" }], complete: false });
  assert.deepEqual(tree.partial, ["drivers", "drivers/net"]);
  assert.deepEqual(tree.dirs.map((d) => d.path), ["drivers/net/e1000"]);
  tree = applyListing(tree, { path: "drivers", files: [{ path: "drivers/net/e1000/m.c", size: 1 }], dirs: [], complete: true });
  assert.deepEqual(tree.partial, []);
  assert.deepEqual(tree.dirs, []);
  assert.equal(tree.files.length, 2);
});

test("a path typed in a search names the pending folder to list", () => {
  const dirs = [{ path: "drivers" }, { path: "arch/x86" }];
  assert.equal(dirForQuery("drivers/net/e1000", dirs), "drivers");
  assert.equal(dirForQuery("Arch/X86/", dirs), "arch/x86");
  assert.equal(dirForQuery("arch/x86/kernel/smp.c", dirs), "arch/x86");
  assert.equal(dirForQuery("e1000_main", dirs), null);
  assert.equal(dirForQuery("docs/x", dirs), null);
});

test("buildTree shows pending folders and builds the same tree as before for files", () => {
  const files = [
    { path: "b.ts", size: 1 },
    { path: "src/a.ts", size: 1 },
    { path: "src/lib/c.ts", size: 1 },
  ];
  const tree = buildTree(files, [{ path: "drivers" }, { path: "src/gen" }]);
  assert.deepEqual(
    tree.map((n) => [n.path, !!n.children, !!n.pending]),
    [["drivers", true, true], ["src", true, false], ["b.ts", false, false]],
  );
  const src = tree.find((n) => n.path === "src");
  assert.deepEqual(src.children.map((n) => n.path), ["src/gen", "src/lib", "src/a.ts"]);
  assert.deepEqual(buildTree(files).map((n) => n.path), ["src", "b.ts"]);
});
