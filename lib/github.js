import { sharedCache } from "./cache.js";
import { isAnalyzableFile, analyzeRepoLanguages, isExcludedDir } from "./fileFilter.js";

const repoCache = sharedCache("repo", { max: 50, ttl: 10 * 60 * 1000 });
const treeCache = sharedCache("tree", { max: 50, ttl: 60 * 60 * 1000 });
const fileCache = sharedCache("file", { max: 3000, ttl: 60 * 60 * 1000 });
// One `git/trees` response per tree sha. Tree shas are content hashes, so an
// entry stays valid for every commit that shares that folder.
const listingCache = sharedCache("listing", { max: 2000, ttl: 60 * 60 * 1000 });
// The folders of a lazily loaded repo@sha that have been listed so far.
const lazyStores = sharedCache("lazyTree", { max: 50, ttl: 60 * 60 * 1000 });
// GitHub's `size` (KB) per owner/repo, noted by loadRepo.
const repoSizes = sharedCache("repoSize", { max: 500, ttl: 60 * 60 * 1000 });

// Above this size (GitHub's `size`, in KB) a repo opens with its root folder
// only and the rest is listed folder by folder, instead of one recursive
// `git/trees` call that is slow for huge repos and truncated past 100k entries.
export const EAGER_TREE_MAX_KB = 500_000;

// Background listing per repo session: without a token GitHub allows 60 API
// calls an hour, so the crawl takes at most half and leaves the rest for
// folders the user opens. It also stops when GitHub reports few calls left.
const CRAWL_BUDGET = { token: 300, anonymous: 30 };
const CRAWL_RESERVE = 10;

const rate = { limit: null, remaining: null, reset: null };

export function hasToken() {
  const token = process.env.GITHUB_TOKEN;
  return Boolean(token && !token.startsWith("your_github_token"));
}

function githubHeaders() {
  const headers = { Accept: "application/vnd.github+json" };
  if (hasToken()) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

// The last rate limit GitHub reported to this server.
export function rateLimit() {
  return { ...rate };
}

export function crawlPolicy() {
  return { budget: hasToken() ? CRAWL_BUDGET.token : CRAWL_BUDGET.anonymous, reserve: CRAWL_RESERVE };
}

// False when GitHub has reported that only the reserve of calls is left.
export function canCrawl() {
  return rate.remaining === null || rate.remaining > CRAWL_RESERVE;
}

async function gh(path) {
  const res = await fetch(`https://api.github.com${path}`, { headers: githubHeaders() });
  const remaining = res.headers?.get?.("x-ratelimit-remaining");
  if (remaining != null && remaining !== "") {
    rate.remaining = Number(remaining);
    rate.limit = Number(res.headers.get("x-ratelimit-limit")) || null;
    rate.reset = Number(res.headers.get("x-ratelimit-reset")) || null;
  }
  if (!res.ok) {
    if (res.status === 404) throw new Error("Repository or ref not found (private repos need GITHUB_TOKEN)");
    if (res.status === 403 || res.status === 429) {
      throw new Error("GitHub rate limit reached. Add GITHUB_TOKEN to .env to raise it.");
    }
    throw new Error(`GitHub API error ${res.status}`);
  }
  return res.json();
}

export function parseRepoUrl(input) {
  const trimmed = (input || "").trim().replace(/\.git$/, "");
  const match =
    trimmed.match(/github\.com[/:]([\w.-]+)\/([\w.-]+)(?:\/tree\/(.+))?/) ||
    trimmed.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!match) return null;
  return { owner: match[1], repo: match[2], ref: match[3]?.replace(/\/$/, "") };
}

export function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

// Resolves a repo + optional ref to an immutable commit sha, along with
// metadata and branches. Everything downstream is keyed by that sha.
export async function loadRepo(owner, repo, ref) {
  const key = `${owner}/${repo}@${ref || ""}`.toLowerCase();
  return repoCache.wrap(key, async () => {
    const [info, branches] = await Promise.all([
      gh(`/repos/${owner}/${repo}`),
      gh(`/repos/${owner}/${repo}/branches?per_page=100`).catch(() => []),
    ]);
    const selectedRef = ref || info.default_branch;
    let sha = branches.find((b) => b.name === selectedRef)?.commit?.sha;
    if (!sha) {
      const commit = await gh(`/repos/${owner}/${repo}/commits/${encodeURIComponent(selectedRef)}`);
      sha = commit.sha;
    }
    repoSizes.set(`${info.owner.login}/${info.name}`, info.size);
    return {
      owner: info.owner.login,
      repo: info.name,
      ref: selectedRef,
      sha,
      defaultBranch: info.default_branch,
      branches: branches.map((b) => b.name),
      description: info.description,
      stars: info.stargazers_count,
      forks: info.forks_count,
      openIssues: info.open_issues_count,
      license: info.license?.spdx_id || null,
      homepage: info.homepage || null,
      topics: info.topics || [],
      updatedAt: info.pushed_at || info.updated_at,
      sizeKb: info.size,
    };
  });
}

// ---- File tree -------------------------------------------------------------
// Small repos load in one recursive `git/trees` call. Huge ones (or any whose
// recursive tree GitHub truncates) are "lazy": the root folder first, then
// one folder at a time as the user opens or searches them and a budgeted
// background crawl lists the rest. Every consumer gets the files known so far.

// The file tree of a commit: `{ files, dirs, partial, lazy, complete, truncated, analysis }`.
// `dirs` lists the folders that are known but not listed yet, and `partial`
// the folders listed without their subfolders (lazy repos only).
export async function loadTree(owner, repo, sha) {
  const store = lazyStores.get(storeKey(owner, repo, sha));
  if (store) return assemble(store);
  if (repoSizes.get(`${owner}/${repo}`) > EAGER_TREE_MAX_KB) return assemble(await lazyStore(owner, repo, sha));
  return loadFullTree(owner, repo, sha);
}

function loadFullTree(owner, repo, sha) {
  return treeCache.wrap(`${owner}/${repo}@${sha}`, async () => {
    const tree = await gh(`/repos/${owner}/${repo}/git/trees/${sha}?recursive=1`);
    const files = tree.tree
      .filter((item) => item.type === "blob" && isAnalyzableFile(item.path, item.size))
      .map((item) => ({ path: item.path, size: item.size }));
    const truncated = Boolean(tree.truncated);
    return { files, dirs: [], partial: [], lazy: false, complete: !truncated, truncated, analysis: analyzeRepoLanguages(files) };
  });
}

// The tree for the repo route: in full when that is cheap and complete,
// otherwise lazily from the root folder.
export async function loadRepoTree({ owner, repo, sha, sizeKb }) {
  if (!(sizeKb > EAGER_TREE_MAX_KB)) {
    const tree = await loadTree(owner, repo, sha);
    if (tree.complete) return tree;
  }
  return assemble(await lazyStore(owner, repo, sha));
}

function storeKey(owner, repo, sha) {
  return `${owner}/${repo}@${sha}`;
}

async function fetchTree(owner, repo, treeSha, recursive) {
  const key = `${owner}/${repo}:${treeSha}:${recursive ? "r" : "1"}`;
  const cached = listingCache.get(key);
  if (cached) return { tree: cached, calls: 0 };
  const tree = await listingCache.wrap(key, async () => {
    const res = await gh(`/repos/${owner}/${repo}/git/trees/${treeSha}${recursive ? "?recursive=1" : ""}`);
    // Keep only what we use; recursive responses for big folders are large.
    return {
      truncated: Boolean(res.truncated),
      tree: res.tree.map(({ path, type, sha, size }) => ({ path, type, sha, size })),
    };
  });
  return { tree, calls: 1 };
}

function toListing(tree, prefix, recursive) {
  const files = [];
  const dirs = [];
  for (const item of tree.tree) {
    const path = prefix ? `${prefix}/${item.path}` : item.path;
    if (item.type === "blob") {
      if (isAnalyzableFile(path, item.size)) files.push({ path, size: item.size });
    } else if (item.type === "tree" && !isExcludedDir(path)) {
      dirs.push({ path, sha: item.sha });
    }
  }
  return { path: prefix, files, dirs, recursive };
}

async function lazyStore(owner, repo, sha) {
  const key = storeKey(owner, repo, sha);
  let store = lazyStores.get(key);
  if (!store) {
    // A commit sha works as the root tree sha.
    const { tree } = await fetchTree(owner, repo, sha, false);
    store = lazyStores.get(key);
    if (!store) {
      store = { listings: new Map(), assembled: null };
      addListing(store, toListing(tree, "", false));
      lazyStores.set(key, store);
    }
  }
  return store;
}

function addListing(store, listing) {
  store.listings.set(listing.path, listing);
  store.assembled = null;
}

function isInside(path, dir) {
  return dir === "" || path.startsWith(`${dir}/`);
}

function assemble(store) {
  if (store.assembled) return store.assembled;
  const files = new Map();
  const shas = new Map();
  const complete = [];
  for (const listing of store.listings.values()) {
    if (listing.recursive) complete.push(listing.path);
    for (const file of listing.files) files.set(file.path, file);
    for (const dir of listing.dirs) shas.set(dir.path, dir.sha);
  }
  const settled = (path) => complete.some((c) => c !== path && isInside(path, c));
  const dirs = [];
  for (const [path, sha] of shas) {
    if (!store.listings.has(path) && !settled(path)) dirs.push({ path, sha });
  }
  // Folders listed one level only (opened, or on the way to a deep file).
  // The crawl lists them again with their subtree, which is usually one
  // call instead of one per subfolder.
  const partial = [];
  for (const listing of store.listings.values()) {
    if (!listing.recursive && listing.path !== "" && !settled(listing.path)) partial.push(listing.path);
  }
  const list = [...files.values()];
  store.shas = shas;
  store.assembled = {
    files: list,
    dirs,
    partial,
    lazy: true,
    complete: dirs.length === 0,
    truncated: false,
    analysis: analyzeRepoLanguages(list),
  };
  return store.assembled;
}

function dirname(path) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

export function isSafePath(path) {
  return typeof path === "string" && !path.startsWith("/") && !path.split("/").some((p) => p === ".." || p === ".");
}

// The tree sha of a folder, listing its ancestors when they are not known yet.
async function dirSha(owner, repo, sha, store, path) {
  if (path === "") return { sha, calls: 0 };
  assemble(store);
  if (store.shas.has(path)) return { sha: store.shas.get(path), calls: 0 };
  const parent = await dirSha(owner, repo, sha, store, dirname(path));
  let calls = parent.calls;
  if (!store.listings.has(dirname(path))) {
    const { tree, calls: c } = await fetchTree(owner, repo, parent.sha, false);
    calls += c;
    addListing(store, toListing(tree, dirname(path), false));
    assemble(store);
  }
  const found = store.shas.get(path);
  if (!found) throw Object.assign(new Error(`Folder not found: ${path}`), { status: 404 });
  return { sha: found, calls };
}

// Lists one folder of a lazy repo. With `recursive`, the whole subtree comes
// in one call when GitHub does not truncate it; otherwise only the folder's
// own entries, and its subfolders stay to be listed. Returns the entries and
// how many GitHub API calls it took (0 when cached).
export async function listDir(owner, repo, sha, path, { recursive = false } = {}) {
  if (!isSafePath(path) || isExcludedDir(path)) throw Object.assign(new Error("Invalid folder"), { status: 400 });
  const store = await lazyStore(owner, repo, sha);
  const resolved = await dirSha(owner, repo, sha, store, path);
  let calls = resolved.calls;
  let listing;
  if (recursive) {
    const { tree, calls: c } = await fetchTree(owner, repo, resolved.sha, true);
    calls += c;
    if (!tree.truncated) listing = toListing(tree, path, true);
  }
  if (!listing) {
    const { tree, calls: c } = await fetchTree(owner, repo, resolved.sha, false);
    calls += c;
    listing = toListing(tree, path, false);
  }
  if (!store.listings.get(path)?.recursive) addListing(store, listing);
  return {
    path,
    files: listing.files,
    dirs: listing.recursive ? [] : listing.dirs,
    complete: listing.recursive,
    calls,
  };
}

// Whether `path` is a file we serve in this commit. In a lazy repo the
// file's folder is listed if it has not been yet.
export async function hasFile(owner, repo, sha, path) {
  if (!path || !isSafePath(path)) return false;
  const tree = await loadTree(owner, repo, sha);
  if (tree.files.some((f) => f.path === path)) return true;
  if (!tree.lazy) return false;
  try {
    const { files } = await listDir(owner, repo, sha, dirname(path));
    return files.some((f) => f.path === path);
  } catch {
    return false;
  }
}

export async function loadFile(owner, repo, sha, path) {
  return fileCache.wrap(`${owner}/${repo}@${sha}:${path}`, async () => {
    const { Authorization } = githubHeaders();
    const res = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${encodePath(path)}`, {
      headers: Authorization ? { Authorization } : {},
    });
    if (!res.ok) throw new Error(`Could not fetch ${path} (${res.status})`);
    return res.text();
  });
}

// Fetches many files with bounded concurrency. Failed files are skipped.
export async function loadFiles(owner, repo, sha, paths, concurrency = 12) {
  const result = new Map();
  let index = 0;
  async function worker() {
    while (index < paths.length) {
      const path = paths[index++];
      try {
        result.set(path, await loadFile(owner, repo, sha, path));
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
  return result;
}

const CODE_EXTENSIONS = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "vue", "svelte", "py", "java", "kt", "kts", "scala",
  "go", "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "php", "rb", "swift", "dart", "lua",
  "sh", "bash", "sql", "ex", "exs", "erl", "hs", "ml", "clj", "r", "m", "zig",
]);

export function isCodeFile(path) {
  return CODE_EXTENSIONS.has(path.split(".").pop()?.toLowerCase());
}

export function withLineNumbers(content, maxChars = 120000) {
  const text = content.length > maxChars ? content.slice(0, maxChars) : content;
  return text
    .split("\n")
    .map((line, i) => `${i + 1}| ${line}`)
    .join("\n");
}

// Parses a request body of the shape { owner, repo, sha } and validates it.
export function repoParams(body) {
  const { owner, repo, sha } = body || {};
  const valid = /^[\w.-]+$/;
  if (!valid.test(owner || "") || !valid.test(repo || "") || !/^[0-9a-f]{40}$/i.test(sha || "")) {
    throw Object.assign(new Error("Missing or invalid owner/repo/sha"), { status: 400 });
  }
  return { owner, repo, sha };
}
