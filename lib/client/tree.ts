// Pure helpers for lazily loaded file trees: merging folder listings into the
// known files, choosing what the background crawl lists next, and which
// folder a search needs. No React or network code, so they can be tested alone.
import type { DirItem, DirListing, FileItem } from "./types";

export interface LazyTree {
  files: FileItem[];
  // Folders known but not listed yet.
  dirs: DirItem[];
  // Folders listed one level only (their subfolders are in `dirs` or listed).
  partial?: string[];
}

function isInside(path: string, dir: string) {
  return dir === "" || path.startsWith(`${dir}/`);
}

// Adds one folder listing. A complete (recursive) listing also settles every
// pending folder inside it. Returns the same object when nothing changed.
export function applyListing(tree: LazyTree, listing: DirListing): LazyTree {
  const known = new Set(tree.files.map((f) => f.path));
  const added = listing.files.filter((f) => !known.has(f.path));
  const settled = (d: DirItem) => d.path === listing.path || (listing.complete && isInside(d.path, listing.path));
  const dirs = tree.dirs.filter((d) => !settled(d));
  const pending = new Set(dirs.map((d) => d.path));
  // A folder listed without its subtree leaves its subfolders pending.
  for (const d of listing.dirs) {
    if (!pending.has(d.path)) {
      dirs.push(d);
      pending.add(d.path);
    }
  }
  const before = tree.partial ?? [];
  let partial = listing.complete ? before.filter((p) => p !== listing.path && !isInside(p, listing.path)) : before;
  if (!listing.complete && listing.path !== "" && !partial.includes(listing.path)) partial = [...partial, listing.path];
  const sameDirs = dirs.length === tree.dirs.length && dirs.every((d, i) => d === tree.dirs[i]);
  if (!added.length && sameDirs && partial.length === before.length) return tree;
  return { files: added.length ? [...tree.files, ...added] : tree.files, dirs: sameDirs ? tree.dirs : dirs, partial };
}

// The next folder for the background crawl: the shallowest one not listed
// with its subtree yet (pending, or listed one level only), so a few
// recursive calls cover the top-level folders first.
export function nextCrawlTarget(dirs: DirItem[], skip: Set<string> = new Set(), partial: string[] = []): string | null {
  let best: string | null = null;
  let bestDepth = Infinity;
  for (const path of [...dirs.map((d) => d.path), ...partial]) {
    if (skip.has(path)) continue;
    const depth = path.split("/").length;
    if (depth < bestDepth || (depth === bestDepth && best !== null && path < best)) {
      best = path;
      bestDepth = depth;
    }
  }
  return best;
}

// For a search typed as a path ("drivers/net/e1000"), the deepest pending
// folder on that path, which has to be listed before the search can match
// anything below it. Null when the query is not a path or nothing is pending.
export function dirForQuery(query: string, dirs: DirItem[]): string | null {
  const q = query.trim().replace(/^\.?\//, "").toLowerCase();
  if (!q.includes("/")) return null;
  const parts = q.split("/");
  const pending = new Map(dirs.map((d) => [d.path.toLowerCase(), d.path]));
  // Every prefix of whole segments, plus the full query (a folder name may be complete).
  for (let i = parts.length; i >= 1; i--) {
    const hit = pending.get(parts.slice(0, i).join("/"));
    if (hit) return hit;
  }
  return null;
}
