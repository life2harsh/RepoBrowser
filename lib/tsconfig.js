// Finds and combines tsconfig.json / jsconfig.json files the way TypeScript does, so the
// import graph resolves path aliases with the settings TypeScript itself would use.
//
// Everything works on a repository snapshot: paths are repo-relative ("" is the root) and
// there is no node_modules, so `extends` can only follow files and workspace packages that
// are in the repo. Anything that can't be followed is reported as a warning, never guessed.

const MAX_EXTENDS_DEPTH = 10;
const CONFIG_NAMES = ["tsconfig.json", "jsconfig.json"];
const TS_EXTS = /\.(d\.[cm]?ts|[cm]?tsx?)$/;
const JS_EXTS = /\.([cm]?jsx?)$/;
// Not TypeScript's own, but their tooling (vue-tsc, svelte-check, astro) uses the same configs.
const FRAMEWORK_EXTS = /\.(vue|svelte|astro)$/;
const DEFAULT_EXCLUDE = ["node_modules", "bower_components", "jspm_packages"];
const CONFIG_DIR = "${configDir}";

function dirname(path) {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

function join(...parts) {
  const out = [];
  for (const seg of parts.filter(Boolean).join("/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === ".." && out.length && out.at(-1) !== "..") out.pop();
    else out.push(seg);
  }
  return out.join("/");
}

const isRelative = (spec) => spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");

// tsconfig/jsconfig files are JSON with comments and trailing commas.
export function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  try {
    const json = JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
    return json && typeof json === "object" && !Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

// --- extends / references targets -------------------------------------------------------

// "@scope/name/sub/path" -> ["@scope/name", "sub/path"]
function splitPackageSpec(spec) {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  return [parts.slice(0, n).join("/"), parts.slice(n).join("/")];
}

function packageExport(exportsField, subpath) {
  if (!exportsField || typeof exportsField !== "object") return null;
  const entry = exportsField[subpath ? `./${subpath}` : "."];
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    for (const key of ["default", "require", "import"]) if (typeof entry[key] === "string") return entry[key];
  }
  return null;
}

// Where an `extends` value points, as candidate repo paths in the order TypeScript tries them.
// Returns null for a package that isn't a workspace package in this repo.
function extendsCandidates(spec, fromDir, packages) {
  if (isRelative(spec)) {
    const path = join(fromDir, spec);
    return spec.endsWith(".json") ? [path] : [path, `${path}.json`];
  }
  if (spec.startsWith("/")) return null;
  const [name, sub] = splitPackageSpec(spec);
  const pkg = packages?.get(name);
  if (!pkg) return null;
  const candidates = [];
  const exported = packageExport(pkg.exports, sub);
  if (exported) candidates.push(join(pkg.dir, exported));
  if (sub) {
    candidates.push(join(pkg.dir, sub));
    if (!sub.endsWith(".json")) candidates.push(join(pkg.dir, `${sub}.json`));
  } else {
    if (typeof pkg.tsconfig === "string") candidates.push(join(pkg.dir, pkg.tsconfig));
    candidates.push(join(pkg.dir, "tsconfig.json"));
  }
  return candidates;
}

// A project reference may name a directory (meaning its tsconfig.json) or a config file.
function referenceCandidates(refPath, fromDir) {
  const path = join(fromDir, refPath);
  return path.endsWith(".json") ? [path] : [join(path, "tsconfig.json"), path];
}

function packageInfo(path, text) {
  const json = parseJsonc(text);
  if (!json || typeof json.name !== "string") return null;
  return { name: json.name, dir: dirname(path), tsconfig: json.tsconfig, exports: json.exports };
}

// --- loading from a repo --------------------------------------------------------------

// Works out which config files the import graph needs and downloads them: the tsconfig.json
// or jsconfig.json in every folder above an analysed file, then whatever those extend or
// reference, following chains until nothing new turns up. Workspace package.json files are
// read only when some config extends a package by name.
//
// fetchTexts(paths) must resolve to a Map of path -> text; missing paths are reported.
export async function loadConfigs(treePaths, codePaths, fetchTexts, { maxConfigs = 200, maxPackages = 400 } = {}) {
  const tree = new Set(treePaths);
  const texts = new Map();
  const warnings = [];
  const requested = new Set();
  let packages = null;

  let queue = new Set();
  const seenDirs = new Set();
  for (const file of codePaths) {
    for (let d = dirname(file); !seenDirs.has(d); d = dirname(d)) {
      seenDirs.add(d);
      for (const name of CONFIG_NAMES) if (tree.has(join(d, name))) queue.add(join(d, name));
      if (d === "") break;
    }
  }

  for (let round = 0; queue.size && round <= MAX_EXTENDS_DEPTH; round++) {
    let batch = [...queue].filter((p) => !requested.has(p));
    if (requested.size + batch.length > maxConfigs) {
      // Shallowest first, so the root and shared base configs are the ones kept.
      batch.sort((a, b) => a.split("/").length - b.split("/").length);
      const keep = Math.max(0, maxConfigs - requested.size);
      warnings.push(`Only ${maxConfigs} tsconfig/jsconfig files were read; ${batch.length - keep} more were skipped`);
      batch = batch.slice(0, keep);
    }
    if (!batch.length) break;
    batch.forEach((p) => requested.add(p));
    const got = await fetchTexts(batch);
    const next = new Set();
    const byName = [];
    for (const path of batch) {
      if (!got.has(path)) {
        warnings.push(`${path} could not be downloaded, so its settings were skipped`);
        continue;
      }
      texts.set(path, got.get(path));
      const json = parseJsonc(got.get(path));
      if (!json) continue;
      const dir = dirname(path);
      for (const spec of [json.extends].flat()) {
        if (typeof spec !== "string") continue;
        if (isRelative(spec)) extendsCandidates(spec, dir).filter((p) => tree.has(p)).slice(0, 1).forEach((p) => next.add(p));
        else byName.push({ spec, dir });
      }
      for (const ref of Array.isArray(json.references) ? json.references : []) {
        if (typeof ref?.path !== "string") continue;
        const hit = referenceCandidates(ref.path, dir).find((p) => tree.has(p));
        if (hit) next.add(hit);
      }
    }
    if (byName.length && !packages) {
      const manifests = treePaths.filter((p) => p === "package.json" || p.endsWith("/package.json")).slice(0, maxPackages);
      const got = manifests.length ? await fetchTexts(manifests) : new Map();
      packages = new Map();
      for (const [path, text] of got) {
        const info = packageInfo(path, text);
        if (info && !packages.has(info.name)) packages.set(info.name, info);
      }
    }
    for (const { spec, dir } of byName) {
      const hit = extendsCandidates(spec, dir, packages)?.find((p) => tree.has(p));
      if (hit) next.add(hit);
    }
    queue = next;
  }
  return { texts, packages: packages ?? new Map(), warnings };
}

// --- matching files against include / exclude ----------------------------------------

const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");

// TypeScript's wildcard rules: `*` and `?` stay within one folder, `**/` spans any number of
// folders, and in include patterns wildcards skip names starting with a dot and the
// node_modules / bower_components / jspm_packages folders.
function globToRegExp(pattern, usage) {
  const comps = pattern.split("/").filter(Boolean);
  const last = comps.at(-1);
  if (usage === "include") {
    // A last segment with no wildcard and no extension names a folder: everything under it.
    if (!last || (!/[*?]/.test(last) && !last.includes("."))) comps.push("**", "*");
    else if (last === "**") comps.push("*");
  } else if (last === "**") {
    comps.pop();
  }
  let re = "";
  comps.forEach((comp, i) => {
    if (comp === "**") {
      re +=
        usage === "include"
          ? "(?:(?!(?:node_modules|bower_components|jspm_packages)/)[^/.][^/]*/)*"
          : "(?:[^/]+/)*";
      return;
    }
    const body = escapeRe(comp).replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
    re += (usage === "include" && /^[*?]/.test(comp) ? "(?!\\.)" : "") + body;
    if (i < comps.length - 1) re += "/";
  });
  return new RegExp(usage === "include" ? `^${re}$` : `^${re}(?:/.*)?$`);
}

// --- combining configs ------------------------------------------------------------------

// texts: Map of config path -> text (from loadConfigs, or given directly in tests).
// packages: Map of workspace package name -> { dir, tsconfig, exports }.
// Returns configFor(file) -> { path, baseUrl, pathsBase, patterns } | null, plus warnings.
export function createConfigLookup(texts = new Map(), packages = new Map()) {
  const warnings = new Set();
  const parsed = new Map();
  const raw = new Map();
  const effective = new Map();
  const byFile = new Map();

  const json = (path) => {
    if (!parsed.has(path)) {
      const value = texts.has(path) ? parseJsonc(texts.get(path)) : null;
      if (texts.has(path) && !value) warnings.add(`${path} is not valid JSON, so its settings were skipped`);
      parsed.set(path, value);
    }
    return parsed.get(path);
  };

  // A config with its `extends` chain merged in, before anything is made relative to the
  // config that is finally used. Each setting remembers the folder of the config that set it.
  const merged = (path, stack = []) => {
    if (raw.has(path)) return raw.get(path);
    const config = json(path);
    if (!config) return null;
    if (stack.includes(path) || stack.length > MAX_EXTENDS_DEPTH) {
      warnings.add(`${stack.at(-1)} extends ${path} in a loop, so that "extends" was skipped`);
      return null;
    }
    const dir = dirname(path);
    const result = { options: {}, files: undefined, include: undefined, exclude: undefined };
    // Later entries of an `extends` array win over earlier ones; the config itself wins over all.
    for (const spec of [config.extends].flat()) {
      if (typeof spec !== "string") continue;
      const target = extendsCandidates(spec, dir, packages)?.find((p) => texts.has(p));
      if (!target) {
        warnings.add(
          isRelative(spec)
            ? `${path} extends "${spec}", which is not in this repo, so its settings were skipped`
            : `Settings from "${spec}" (extended by ${path}) come from an npm package that is not in this repo, so they were skipped`,
        );
        continue;
      }
      const base = merged(target, [...stack, path]);
      if (!base) continue;
      Object.assign(result.options, base.options);
      for (const key of ["files", "include", "exclude"]) if (base[key]) result[key] = base[key];
    }
    const options = config.compilerOptions && typeof config.compilerOptions === "object" ? config.compilerOptions : {};
    for (const [key, value] of Object.entries(options)) {
      if (value === null) delete result.options[key];
      else result.options[key] = { value, dir };
    }
    for (const key of ["files", "include", "exclude"]) {
      if (Array.isArray(config[key])) result[key] = { value: config[key].filter((s) => typeof s === "string"), dir };
    }
    raw.set(path, result);
    return result;
  };

  // The settings of `path` as the config TypeScript actually uses for a file.
  const finalize = (path) => {
    if (effective.has(path)) return effective.get(path);
    const base = merged(path);
    if (!base) {
      effective.set(path, null);
      return null;
    }
    const leafDir = dirname(path);
    // ${configDir} always means the folder of the config in use, even inside a shared base.
    const expand = (value, dir) =>
      value.startsWith(CONFIG_DIR) ? join(leafDir, value.slice(CONFIG_DIR.length)) : join(dir, value);
    const opt = (key) => base.options[key];

    const baseUrl = typeof opt("baseUrl")?.value === "string" ? expand(opt("baseUrl").value, opt("baseUrl").dir) : undefined;
    const pathsOpt = opt("paths")?.value && typeof opt("paths").value === "object" ? opt("paths") : null;
    // Like TypeScript: paths are relative to baseUrl when there is one, else to the config that set them.
    const pathsBase = baseUrl ?? (pathsOpt ? pathsOpt.dir : leafDir);
    const patterns = Object.entries(pathsOpt?.value ?? {})
      .filter(([key, targets]) => Array.isArray(targets) && key.split("*").length <= 2)
      .map(([key, targets]) => {
        const [prefix, suffix = null] = key.split("*");
        return {
          prefix,
          suffix,
          targets: targets
            .filter((t) => typeof t === "string")
            .map((t) => (t.startsWith(CONFIG_DIR) ? join(leafDir, t.slice(CONFIG_DIR.length)) : join(pathsBase, t))),
        };
      });

    const isJsconfig = path.split("/").pop() === "jsconfig.json";
    const allowJs = opt("allowJs") ? opt("allowJs").value === true : isJsconfig;
    const files = base.files ? new Set(base.files.value.map((f) => expand(f, base.files.dir))) : null;
    const includeSpecs = base.include
      ? base.include.value.map((s) => expand(s, base.include.dir))
      : files
        ? []
        : [leafDir ? `${leafDir}/**/*` : "**/*"];
    const excludeSpecs = base.exclude
      ? base.exclude.value.map((s) => expand(s, base.exclude.dir))
      : [
          ...DEFAULT_EXCLUDE.map((d) => join(leafDir, d)),
          ...(typeof opt("outDir")?.value === "string" ? [expand(opt("outDir").value, opt("outDir").dir)] : []),
        ];
    const result = {
      path,
      dir: leafDir,
      baseUrl,
      pathsBase,
      patterns,
      allowJs,
      files,
      include: includeSpecs.map((s) => globToRegExp(s, "include")),
      exclude: excludeSpecs.map((s) => globToRegExp(s, "exclude")),
      references: Array.isArray(json(path).references) ? json(path).references : [],
    };
    effective.set(path, result);
    return result;
  };

  const owns = (config, file) => {
    if (config.files?.has(file)) return true;
    const supported = TS_EXTS.test(file) || FRAMEWORK_EXTS.test(file) || (config.allowJs && JS_EXTS.test(file));
    if (!supported) return false;
    return config.include.some((re) => re.test(file)) && !config.exclude.some((re) => re.test(file));
  };

  // The config itself if it includes the file, else one of its project references (and theirs).
  const ownerFrom = (path, file, seen) => {
    if (seen.has(path)) return null;
    seen.add(path);
    const config = finalize(path);
    if (!config) return null;
    if (owns(config, file)) return config;
    for (const ref of config.references) {
      if (typeof ref?.path !== "string") continue;
      const target = referenceCandidates(ref.path, config.dir).find((p) => texts.has(p));
      if (!target) {
        warnings.add(`${path} references "${ref.path}", which is not in this repo`);
        continue;
      }
      const hit = ownerFrom(target, file, seen);
      if (hit) return hit;
    }
    return null;
  };

  // How TypeScript's language service picks a file's project: the nearest tsconfig.json
  // (or jsconfig.json when a folder has no tsconfig.json), then its references, and since
  // TypeScript 5.6 the next config further up when neither includes the file.
  const configFor = (file) => {
    if (byFile.has(file)) return byFile.get(file);
    let found = null;
    const seen = new Set();
    for (let d = dirname(file); ; d = dirname(d)) {
      const path = CONFIG_NAMES.map((name) => join(d, name)).find((p) => texts.has(p));
      if (path) found = ownerFrom(path, file, seen);
      if (found || d === "") break;
    }
    byFile.set(file, found);
    return found;
  };

  return { configFor, warnings };
}

// Candidate paths for an import, in TypeScript order: an exact key first, then the
// wildcard key with the longest prefix. Targets are already repo-relative.
export function matchPaths(patterns, spec) {
  const exact = patterns.find((p) => p.suffix === null && p.prefix === spec);
  if (exact) return exact.targets;
  let best = null;
  for (const p of patterns) {
    if (p.suffix === null || !spec.startsWith(p.prefix) || !spec.endsWith(p.suffix)) continue;
    if (spec.length < p.prefix.length + p.suffix.length) continue;
    if (!best || p.prefix.length > best.prefix.length) best = p;
  }
  if (!best) return [];
  const star = spec.slice(best.prefix.length, spec.length - best.suffix.length);
  return best.targets.map((t) => t.replace("*", star));
}
