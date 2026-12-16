"use client";

import { memo, useEffect, useMemo, useState } from "react";
import { buildTree, fileIcon, dirname, type TreeNode } from "@/lib/client/files";
import { dirForQuery } from "@/lib/client/tree";
import type { DirItem, FileItem, Severity } from "@/lib/client/types";
import { ChevronRight, Folder, Search } from "../icons";

interface Props {
  files: FileItem[];
  // Lazily loaded repos: folders not listed yet, and how to list one.
  dirs?: DirItem[];
  loadingDirs?: Set<string>;
  failedDirs?: Set<string>;
  onExpandDir?: (path: string) => void;
  activePath: string | null;
  problems: Map<string, { count: number; worst: Severity }>;
  onOpen: (path: string) => void;
}

const SEV_COLOR: Record<Severity, string> = {
  critical: "bg-sev-critical",
  high: "bg-sev-high",
  medium: "bg-sev-medium",
  low: "bg-sev-low",
};

function ProblemBadge({ info }: { info?: { count: number; worst: Severity } }) {
  if (!info) return null;
  return (
    <span className="ml-auto flex items-center gap-1 text-[10px] text-fg-2 tabular-nums" title={`${info.count} problem(s), worst: ${info.worst}`}>
      <span className={`size-1.5 rounded-full ${SEV_COLOR[info.worst]}`} />
      {info.count}
    </span>
  );
}

const NO_DIRS: DirItem[] = [];

function FileTree({ files, dirs = NO_DIRS, loadingDirs, failedDirs, onExpandDir, activePath, problems, onOpen }: Props) {
  const tree = useMemo(() => buildTree(files, dirs), [files, dirs]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [revealed, setRevealed] = useState<string | null>(null);

  // Reveal the active file by expanding its ancestors (adjusting state during render).
  if (activePath !== revealed) {
    setRevealed(activePath);
    if (activePath) {
      const next = new Set(expanded);
      for (let dir = dirname(activePath); dir; dir = dirname(dir)) next.add(dir);
      if (next.size !== expanded.size) setExpanded(next);
    }
  }

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const terms = q.split(/\s+/);
    return files
      .filter((f) => terms.every((t) => f.path.toLowerCase().includes(t)))
      .sort((a, b) => a.path.length - b.path.length)
      .slice(0, 300);
  }, [files, query]);

  // A filter typed as a path lists the folders on it that are not loaded yet.
  const needed = useMemo(() => dirForQuery(query, dirs), [query, dirs]);
  useEffect(() => {
    if (!needed || !onExpandDir || failedDirs?.has(needed)) return;
    const timer = setTimeout(() => onExpandDir(needed), 250);
    return () => clearTimeout(timer);
  }, [needed, onExpandDir, failedDirs]);

  // Open folders that are not listed yet get listed (also when opened by
  // revealing the active file).
  useEffect(() => {
    if (!onExpandDir) return;
    for (const { path } of dirs) {
      if (expanded.has(path) && !loadingDirs?.has(path) && !failedDirs?.has(path)) onExpandDir(path);
    }
  }, [expanded, dirs, loadingDirs, failedDirs, onExpandDir]);

  const toggle = (node: TreeNode) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(node.path)) next.delete(node.path);
      else next.add(node.path);
      return next;
    });
  };

  const renderNode = (node: TreeNode, depth: number): React.ReactNode => {
    const pad = { paddingLeft: 8 + depth * 12 };
    if (node.children) {
      const open = expanded.has(node.path);
      return (
        <div key={node.path}>
          <button
            onClick={() => toggle(node)}
            style={pad}
            className="w-full flex items-center gap-1.5 h-7 pr-2 text-left text-[13px] text-fg-2 hover:bg-white/[0.04] hover:text-fg"
            aria-expanded={open}
          >
            <ChevronRight size={13} className={`shrink-0 text-muted transition-transform ${open ? "rotate-90" : ""}`} />
            <Folder size={14} className="shrink-0 text-muted" />
            <span className="truncate">{node.name}</span>
          </button>
          {open && node.children.map((c) => renderNode(c, depth + 1))}
          {open && node.pending && (
            <div style={{ paddingLeft: 8 + (depth + 1) * 12 + 19 }} className="h-7 flex items-center text-[12px] text-muted">
              {failedDirs?.has(node.path) ? (
                <button onClick={() => onExpandDir?.(node.path)} className="underline hover:text-fg-2">
                  Couldn&apos;t load this folder. Retry
                </button>
              ) : (
                "Loading…"
              )}
            </div>
          )}
        </div>
      );
    }
    const active = node.path === activePath;
    return (
      <button
        key={node.path}
        onClick={() => onOpen(node.path)}
        style={{ paddingLeft: 8 + depth * 12 + 19 }}
        title={node.path}
        className={`w-full flex items-center gap-2 h-7 pr-2 text-left text-[13px] ${
          active ? "bg-accent/15 text-fg" : "text-fg-2 hover:bg-white/[0.04] hover:text-fg"
        }`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={fileIcon(node.path)} alt="" className="size-3.5 object-contain shrink-0" />
        <span className="truncate">{node.name}</span>
        <ProblemBadge info={problems.get(node.path)} />
      </button>
    );
  };

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="p-2 border-b border-line">
        <label className="flex items-center gap-2 px-2 h-8 rounded-md bg-panel-2 border border-line focus-within:border-accent/60">
          <Search size={14} className="text-muted shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter files"
            className="w-full bg-transparent text-[13px] text-fg placeholder:text-muted outline-none"
            aria-label="Filter files"
          />
        </label>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto py-1" role="tree">
        {matches
          ? matches.map((f) => (
              <button
                key={f.path}
                onClick={() => onOpen(f.path)}
                className={`w-full flex items-center gap-2 h-7 px-3 text-left text-[13px] ${
                  f.path === activePath ? "bg-accent/15 text-fg" : "text-fg-2 hover:bg-white/[0.04]"
                }`}
                title={f.path}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={fileIcon(f.path)} alt="" className="size-3.5 object-contain shrink-0" />
                <span className="truncate">
                  {f.path.split("/").pop()}
                  <span className="text-muted ml-1.5 text-xs">{dirname(f.path)}</span>
                </span>
                <ProblemBadge info={problems.get(f.path)} />
              </button>
            ))
          : tree.map((n) => renderNode(n, 0))}
        {matches?.length === 0 && <p className="px-3 py-4 text-sm text-muted">No files match.</p>}
      </div>
    </div>
  );
}

export default memo(FileTree);
