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

const generated = /(^|[/._-])generated[/.]|(^|\/)__generated__\/|\.(min|gen)\.|\.d\.ts$|\.pb(\.gw)?\.go$|\.g\.(cs|dart)$/i;
const testFolder = /(^|[/_-])(tests?|specs?|e2e)\/|(^|\/)(__tests__|__fixtures__|testdata|test-fixtures|test-utils)\//i;
const testSourceSet = /(^|\/)src\/(\w+Tests?|testShared|testFixtures)\//;
const testFile = /(^|[._-])(tests?|spec|e2e|cy)\.|^test_.+\.py$/i;

function graphRank(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (testFolder.test(path) || testSourceSet.test(path) || testFile.test(name)) return 3;
  if (/^integration\/|(^|\/)(examples?|samples?|docs?|fixtures?)\//i.test(path)) return 2;
  return /(^|\/)(src|lib|app|pkg)\//i.test(path) ? 0 : 1;
}

function folders(path) {
  const dirs = [];
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) {
    dirs.push(path.slice(0, i));
  }
  return dirs.length ? dirs : ["/"];
}

export function selectGraphFiles(files, limit) {
  return files
    .filter(({ path }) => !generated.test(path))
    .map(({ path, size }) => ({ path, rank: graphRank(path), score: priority(path, size) }))
    .sort((a, b) => a.rank - b.rank || b.score - a.score)
    .slice(0, limit)
    .map((f) => f.path);
}

export function graphContents(files, loaded) {
  const contents = new Map();
  // Import resolution uses the first match, so keep tree order regardless of download order.
  for (const { path } of files) {
    if (!loaded.has(path)) continue;
    const text = loaded.get(path);
    if (path.endsWith(".go")) {
      const header = text.slice(0, 4096).split(/^package\s/m, 1)[0];
      if (/^\/\/ Code generated .* DO NOT EDIT\.\r?$/m.test(header)) continue;
    }
    contents.set(path, text);
  }
  return contents;
}

export function folderCoverage(files, contents) {
  const covered = new Set();
  for (const path of contents.keys()) {
    for (const dir of folders(path)) covered.add(dir);
  }

  const skipped = new Set();
  const partial = new Set();
  for (const { path } of files) {
    if (contents.has(path)) continue;
    for (const dir of folders(path)) {
      if (!covered.has(dir)) {
        skipped.add(dir);
        break;
      }
      partial.add(dir);
    }
  }
  return { skippedFolders: [...skipped].sort(), partialFolders: [...partial].sort() };
}
