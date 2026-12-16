"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { postJson } from "./api";
import { analyzeRepoLanguages } from "../fileFilter.js";
import { applyListing, nextCrawlTarget } from "./tree";
import type { DirListing, RepoData } from "./types";

export interface TreeLoader {
  // Folders being listed right now, and folders whose listing failed.
  loading: Set<string>;
  failed: Set<string>;
  // "crawling" while the background crawl runs; "paused" when it stopped to
  // stay inside GitHub's rate limit; "done" when every folder is listed.
  crawl: "idle" | "crawling" | "paused" | "done";
  loadDir: (path: string) => Promise<void>;
}

const IDLE: TreeLoader = { loading: new Set(), failed: new Set(), crawl: "idle", loadDir: async () => {} };

// Keeps a lazily loaded repo's file list growing: folders the user opens or
// searches are listed at once, and a background crawl lists the rest within
// the budget the server gives (small without a GitHub token).
export function useRepoTree(repo: RepoData | null, setRepo: (update: (prev: RepoData | null) => RepoData | null) => void): TreeLoader {
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const [crawl, setCrawl] = useState<TreeLoader["crawl"]>("idle");
  // The current repo for async work started earlier (the crawl loop).
  const latest = useRef(repo);
  useLayoutEffect(() => {
    latest.current = repo;
  });
  const inFlight = useRef(new Map<string, Promise<void>>());

  const id = repo?.lazy ? `${repo.owner}/${repo.repo}@${repo.sha}` : null;

  const merge = useCallback(
    (sha: string, listing: DirListing) => {
      setRepo((prev) => {
        if (!prev || prev.sha !== sha || !prev.lazy) return prev;
        const current = { files: prev.files, dirs: prev.dirs ?? [], partial: prev.partial ?? [] };
        const next = applyListing(current, listing);
        if (next === current) return prev;
        return {
          ...prev,
          files: next.files,
          dirs: next.dirs,
          partial: next.partial,
          complete: next.dirs.length === 0,
          analysis: next.files === prev.files ? prev.analysis : analyzeRepoLanguages(next.files),
        };
      });
    },
    [setRepo],
  );

  const request = useCallback(
    async (path: string, opts: { recursive?: boolean; background?: boolean } = {}) => {
      const r = latest.current;
      if (!r) throw new Error("No repository");
      const listing = await postJson<DirListing>("/api/tree", { owner: r.owner, repo: r.repo, sha: r.sha, path, ...opts });
      if (!listing.deferred) merge(r.sha, listing);
      return listing;
    },
    [merge],
  );

  const loadDir = useCallback(
    (path: string) => {
      const running = inFlight.current.get(path);
      if (running) return running;
      setLoading((s) => new Set(s).add(path));
      const job = request(path)
        .then(() => setFailed((s) => (s.has(path) ? new Set([...s].filter((p) => p !== path)) : s)))
        .catch(() => setFailed((s) => new Set(s).add(path)))
        .finally(() => {
          inFlight.current.delete(path);
          setLoading((s) => {
            const next = new Set(s);
            next.delete(path);
            return next;
          });
        });
      inFlight.current.set(path, job);
      return job;
    },
    [request],
  );

  // Background crawl, once per repo@sha. Each step lists the shallowest
  // pending folder with its whole subtree (one call when GitHub does not
  // truncate it) and counts the GitHub calls the server reports.
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    (async () => {
      setLoading(new Set());
      setFailed(new Set());
      const budget = latest.current?.crawl?.budget ?? 0;
      // Folders this crawl already listed (and, for whole subtrees, everything
      // inside them), so a render that has not caught up yet is not re-listed.
      const skip = new Set<string>();
      const subtrees: string[] = [];
      let used = 0;
      setCrawl("crawling");
      while (!cancelled) {
        const r = latest.current;
        if (!r || !r.lazy) return;
        const inDone = (p: string) => subtrees.some((t) => p === t || p.startsWith(`${t}/`));
        const dirs = (r.dirs ?? []).filter((d) => !inDone(d.path));
        const partial = (r.partial ?? []).filter((p) => !inDone(p));
        const target = nextCrawlTarget(dirs, skip, partial);
        if (target === null) {
          setCrawl(dirs.length ? "paused" : "done");
          return;
        }
        if (used >= budget) {
          setCrawl("paused");
          return;
        }
        try {
          const listing = await request(target, { recursive: true, background: true });
          if (listing.deferred) {
            setCrawl("paused");
            return;
          }
          used += listing.calls ?? 1;
          skip.add(target);
          if (listing.complete) subtrees.push(target);
        } catch {
          // Leave this folder for the user to open; stop on a rate limit.
          skip.add(target);
          used += 1;
        }
        // Let React commit the merged listing before picking the next folder.
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [id, request]);

  if (!repo?.lazy) return IDLE;
  return { loading, failed, crawl, loadDir };
}
