export type AnnotationType = "info" | "function" | "class" | "important" | "warning";

export interface Annotation {
  lineStart: number;
  lineEnd: number;
  annotation: string;
  type: AnnotationType;
}

export interface FileItem {
  path: string;
  size: number;
}

// A folder that is known but not listed yet (huge repos load lazily).
export interface DirItem {
  path: string;
  sha?: string;
}

export interface LanguageStat {
  name: string;
  count: number;
  bytes: number;
  percentage: string;
}

export interface RepoData {
  owner: string;
  repo: string;
  ref: string;
  sha: string;
  defaultBranch: string;
  branches: string[];
  description: string | null;
  stars: number;
  forks: number;
  openIssues: number;
  license: string | null;
  homepage: string | null;
  topics: string[];
  updatedAt: string;
  files: FileItem[];
  truncated: boolean;
  analysis: { languages: LanguageStat[]; totalFiles: number; totalSize: number };
  sizeKb?: number;
  // Lazy trees start with the root folder; `dirs` are the folders not listed yet.
  lazy?: boolean;
  complete?: boolean;
  dirs?: DirItem[];
  // Folders listed one level only, which the crawl lists again with their subtree.
  partial?: string[];
  crawl?: { budget: number; reserve: number };
}

// One folder listing from /api/tree.
export interface DirListing {
  path: string;
  files: FileItem[];
  dirs: DirItem[];
  complete: boolean;
  calls?: number;
  deferred?: boolean;
  rate?: { limit: number | null; remaining: number | null; reset: number | null };
}

export type Loadable<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; error: string };

export type Severity = "critical" | "high" | "medium" | "low";
export type Category = "bug" | "security" | "performance" | "maintainability";

export interface Finding {
  path: string;
  line: number;
  severity: Severity;
  category: Category;
  title: string;
  detail: string;
  fix: string;
}

export interface ScanState {
  status: "idle" | "running" | "done" | "error";
  files: string[];
  total: number;
  done: number;
  findings: Finding[];
  errors: string[];
}

export interface GraphData {
  nodes: string[];
  edges: { from: string; to: string; typeOnly?: boolean }[];
  analyzedFiles: number;
  totalCodeFiles: number;
}

export interface Dependency {
  name: string;
  version: string;
}

export interface Manifest {
  path: string;
  ecosystem: string;
  name?: string;
  runtime: Dependency[];
  dev: Dependency[];
}

export interface Selection {
  path: string;
  lineStart: number;
  lineEnd: number;
  text: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  selection?: Selection;
  files?: string[];
  error?: boolean;
}

export type Tab =
  | { kind: "file"; path: string }
  | { kind: "overview" }
  | { kind: "graph" }
  | { kind: "scan" };
