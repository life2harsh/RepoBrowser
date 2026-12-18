// Run with: node --test lib/
//
// Each layout below is checked twice: against the files we expect by hand, and against
// TypeScript itself. For the second check the layout is written to a temp folder, TypeScript's
// language service picks the project for each file (the way an editor does), and
// ts.resolveModuleName says where each import goes. The import graph must agree.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { buildImportGraph } from "./deps.js";
import { loadConfigs, createConfigLookup } from "./tsconfig.js";
import { MONOREPO, VITE, EXTENDS_CHAIN, OWNERSHIP } from "./tsconfig.fixtures.mjs";

const json = (value) => JSON.stringify(value, null, 2);

let ts = null;
try {
  ts = createRequire(import.meta.url)("typescript");
} catch {
  // TypeScript is a dev dependency; without it only the hand-written expectations run.
}

const CONFIG = /(^|\/)(tsconfig[\w.-]*|jsconfig[\w.-]*|package)\.json$/;
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

// Mirrors app/api/graph/route.js: configs are found from the code files, not by filename.
async function graphFor(layout) {
  const all = Object.keys(layout);
  const code = all.filter((p) => CODE.test(p) && !CONFIG.test(p));
  const configs = await loadConfigs(all, code, async (paths) => new Map(paths.filter((p) => p in layout).map((p) => [p, layout[p]])));
  const contents = new Map(code.map((p) => [p, layout[p]]));
  return { graph: buildImportGraph(contents, undefined, configs), configs };
}

const target = (g, from) => g.edges.filter((e) => e.from === from).map((e) => e.to);

// What TypeScript resolves every non-relative import in the layout to (null = unresolved),
// plus the config it uses for each file.
function typescriptAnswers(layout) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repobrowser-ts-"));
  try {
    for (const [p, text] of Object.entries(layout)) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), text);
    }
    // Link workspace packages into node_modules, as npm/pnpm install does, so TypeScript can
    // follow an extends by package name the same way it does in a developer's checkout.
    for (const [p, text] of Object.entries(layout)) {
      const name = p.endsWith("/package.json") && JSON.parse(text).name;
      if (!name) continue;
      const link = path.join(dir, "node_modules", name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(dir, path.dirname(p)), link, "dir");
    }
    const noop = () => {};
    const host = { ...ts.sys, watchFile: () => ({ close: noop }), watchDirectory: () => ({ close: noop }), setTimeout, clearTimeout, setImmediate, clearImmediate };
    const logger = { close: noop, hasLevel: () => false, loggingEnabled: () => false, perftrc: noop, info: noop, startGroup: noop, endGroup: noop, msg: noop, getLogFileName: () => undefined };
    const service = new ts.server.ProjectService({
      host,
      logger,
      cancellationToken: ts.server.nullCancellationToken,
      useSingleInferredProject: false,
      useInferredProjectPerProjectRoot: false,
      typingsInstaller: ts.server.nullTypingsInstaller,
    });
    const answers = [];
    for (const [file, text] of Object.entries(layout)) {
      if (!CODE.test(file)) continue;
      const abs = path.join(dir, file);
      service.openClientFile(abs);
      const project = service.getScriptInfo(abs).getDefaultProject();
      const configured = project.projectKind === ts.server.ProjectKind.Configured;
      const options = project.getCompilationSettings();
      for (const m of text.matchAll(/from\s*["']([^"'.][^"']*)["']/g)) {
        const hit = ts.resolveModuleName(m[1], abs, options, ts.sys).resolvedModule;
        answers.push({
          file,
          spec: m[1],
          config: configured ? path.relative(dir, project.getProjectName()) : null,
          resolved: hit ? path.relative(dir, hit.resolvedFileName) : null,
        });
      }
    }
    return answers;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function assertMatchesTypeScript(t, layout) {
  if (!ts) return t.skip("typescript is not installed");
  const { configs } = await graphFor(layout);
  const lookup = createConfigLookup(configs.texts, configs.packages);
  const answers = typescriptAnswers(layout);
  assert.ok(answers.length > 0);
  for (const { file, spec, config, resolved } of answers) {
    assert.equal(lookup.configFor(file)?.path ?? null, config, `config TypeScript uses for ${file}`);
    // Resolve this one import on its own, so other imports in the file can't hide a difference.
    const { graph } = await graphFor({ ...layout, [file]: `import x from "${spec}";` });
    const ours = target(graph, file)[0] ?? null;
    const local = resolved && !resolved.startsWith("node_modules/") ? resolved : null;
    assert.equal(ours, local, `${file}: "${spec}" (TypeScript: ${resolved ?? "unresolved"})`);
  }
}


test("monorepo: follows extends by workspace package name and ${configDir}", async () => {
  const { graph } = await graphFor(MONOREPO);
  assert.deepEqual(target(graph, "apps/web/src/app/page.tsx").sort(), [
    "apps/web/src/components/hero.tsx",
    "apps/web/src/env.js",
  ]);
  // The child's own paths replace the shared ones, so docs' @/ goes to content/, not src/.
  assert.deepEqual(target(graph, "apps/docs/src/page.tsx"), ["apps/docs/content/intro.ts"]);
  assert.deepEqual(target(graph, "packages/ui/src/button.tsx"), ["packages/ui/src/lib/cn.ts"]);
  assert.deepEqual(graph.warnings, []);
});

test("monorepo: matches TypeScript", (t) => assertMatchesTypeScript(t, MONOREPO));


test("vite: picks tsconfig.app.json through the solution config's references", async () => {
  const { graph, configs } = await graphFor(VITE);
  assert.deepEqual(target(graph, "src/main.tsx").sort(), ["src/components/App.tsx", "src/lib/index.ts"]);
  const lookup = createConfigLookup(configs.texts);
  assert.equal(lookup.configFor("src/main.tsx").path, "tsconfig.app.json");
  assert.equal(lookup.configFor("vite.config.ts").path, "tsconfig.node.json");
});

test("vite: matches TypeScript", (t) => assertMatchesTypeScript(t, VITE));


test("extends chain: baseUrl from two levels up, extends arrays, replaced paths", async () => {
  const { graph } = await graphFor(EXTENDS_CHAIN);
  assert.deepEqual(target(graph, "packages/api/src/index.ts"), ["shared/log.ts"]);
  // The later extends entry wins, and its paths are relative to the inherited baseUrl.
  assert.deepEqual(target(graph, "packages/worker/main.ts"), ["vendor/shared/log.ts"]);
  // web's own paths replace @shared/*, so that import is unresolved, as in TypeScript.
  assert.deepEqual(target(graph, "packages/web/src/app.ts"), ["packages/web/src/page.ts"]);
});

test("extends chain: matches TypeScript", (t) => assertMatchesTypeScript(t, EXTENDS_CHAIN));


test("ownership: include/exclude and allowJs decide which config a file uses", async () => {
  const { graph } = await graphFor(OWNERSHIP);
  assert.deepEqual(target(graph, "app/src/main.ts"), ["app/src/util.ts"]);
  // Excluded or outside include: TypeScript moves up to the root config.
  assert.deepEqual(target(graph, "app/src/main.spec.ts"), ["lib/util.ts"]);
  assert.deepEqual(target(graph, "app/scripts/seed.ts"), ["lib/util.ts"]);
  // No allowJs anywhere, so no config owns the .js file and the import stays unresolved.
  assert.deepEqual(target(graph, "app/src/legacy.js"), []);
});

test("ownership: matches TypeScript", (t) => assertMatchesTypeScript(t, OWNERSHIP));

test("warns when an extends or reference can't be followed instead of guessing", async () => {
  const { graph } = await graphFor({
    "tsconfig.json": json({ extends: "@tsconfig/node20/tsconfig.json", references: [{ path: "./missing" }], files: [] }),
    "web/tsconfig.json": json({ extends: "../tsconfig.shared.json" }),
    "web/a.ts": 'import b from "./b";',
    "web/b.ts": "export default 1;",
    "broken/tsconfig.json": "{ not json",
    "broken/x.ts": "export const x = 1;",
  });
  assert.deepEqual(target(graph, "web/a.ts"), ["web/b.ts"]);
  const text = graph.warnings.join("\n");
  assert.match(text, /"\.\.\/tsconfig\.shared\.json", which is not in this repo/);
  assert.match(text, /broken\/tsconfig\.json is not valid JSON/);
  assert.match(text, /references "\.\/missing"/);
  assert.match(text, /"@tsconfig\/node20\/tsconfig\.json".*npm package/);
});

test("loadConfigs reads only the configs the code files need", async () => {
  const layout = {
    "tsconfig.json": json({ extends: "./tsconfig.base.json" }),
    "tsconfig.base.json": "{}",
    "tsconfig.unrelated.json": "{}",
    "docs/tsconfig.json": "{}",
    "src/a.ts": "",
    "src/deep/b.ts": "",
  };
  const requested = [];
  const { texts } = await loadConfigs(Object.keys(layout), ["src/a.ts", "src/deep/b.ts"], async (paths) => {
    requested.push(...paths);
    return new Map(paths.map((p) => [p, layout[p]]));
  });
  assert.deepEqual([...texts.keys()].sort(), ["tsconfig.base.json", "tsconfig.json"]);
  assert.deepEqual(requested.sort(), ["tsconfig.base.json", "tsconfig.json"]);
});

test("loadConfigs reports a config that could not be downloaded", async () => {
  const { warnings } = await loadConfigs(["tsconfig.json", "a.ts"], ["a.ts"], async () => new Map());
  assert.match(warnings.join("\n"), /tsconfig\.json could not be downloaded/);
});
