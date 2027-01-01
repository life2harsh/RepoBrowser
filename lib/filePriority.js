// Prefers entry points and code that handles input, auth, data or money.
export function priority(path, size) {
  const p = path.toLowerCase();
  let score = 0;
  if (/(^|\/)(test|tests|__tests__|spec|e2e|fixtures?|examples?|docs?)\//.test(p) || /\.(test|spec)\./.test(p)) score -= 6;
  if (/\.d\.ts$|\.min\.|generated|migrations?\//.test(p)) score -= 8;
  if (/(api|route|controller|handler|server|auth|login|session|token|crypto|db|database|query|sql|model|payment|upload|middleware|security|admin)/.test(p)) score += 4;
  if (/(^|\/)(main|index|app|server|cli)\.\w+$/.test(p)) score += 3;
  if (/^(src|lib|app|cmd|internal|pkg)\//.test(p)) score += 1;
  if (size < 300) score -= 4;
  score -= p.split("/").length * 0.3;
  return score;
}

const generated = /\.d\.ts$|\.(min|gen)\.|(^|[/.])generated[/.]|(^|\/)__generated__\/|\.pb\.go$/i;
const testFolder = /(^|[\/_-])(tests?|specs?|e2e)\/|(^|\/)(__tests__|fixtures?|testdata)\//;
const testFile = /(^|[._])(tests?|spec)\.|^test_.+\.py$/;

function graphRank(path) {
  if (testFolder.test(path) || testFile.test(path.slice(path.lastIndexOf("/") + 1))) return 3;
  if (/^(examples?|samples?|docs?|integration)\//.test(path)) return 2;
  return /(^|\/)(src|lib|app|pkg)\//.test(path) ? 0 : 1;
}

function folders(path) {
  const dirs = [];
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    dirs.push(path.slice(0, i));
  }
  return dirs.length ? dirs : ["/"];
}

export function selectGraphFiles(files, limit) {
  const paths = files
    .filter(({ path }) => !generated.test(path))
    .map(({ path, size }) => ({ path, rank: graphRank(path.toLowerCase()), score: priority(path, size) }))
    .sort((a, b) => a.rank - b.rank || b.score - a.score)
    .slice(0, limit)
    .map((f) => f.path);

  const selected = new Set(paths);
  const covered = new Set();
  for (const path of paths) {
    for (const dir of folders(path)) covered.add(dir);
  }

  const skipped = new Set();
  const partial = new Set();
  for (const { path } of files) {
    if (selected.has(path)) continue;
    const dirs = folders(path);
    const missing = dirs.find((dir) => !covered.has(dir));
    if (missing) skipped.add(missing);
    else partial.add(dirs.at(-1));
  }
  return { paths, skippedFolders: [...skipped].sort(), partialFolders: [...partial].sort() };
}
