import test from "node:test";
import assert from "node:assert/strict";
import { priority, selectGraphFiles } from "./filePriority.js";

const files = (...paths) => paths.map((path) => ({ path, size: 500 }));

test("prioritizes source directories and other source before tests at the 600-file cap", () => {
  const earlyTests = Array.from({ length: 600 }, (_, index) => `tests/unit/unit-${index}.ts`);
  const preferred = Array.from({ length: 599 }, (_, index) => `src/feature-${index}.ts`);
  const otherSource = "tools/cli.ts";
  const selected = selectGraphFiles(files(...earlyTests, otherSource, ...preferred), 600);

  assert.deepEqual(selected.paths, [...preferred, otherSource]);
  assert.deepEqual(selected.skippedFolders, ["tests"]);
  assert.deepEqual(selected.partialFolders, []);
});

test("recognizes nested tests and language-specific test names while retaining ordinary names", () => {
  const tests = [
    "src/nested/__tests__/helper.ts",
    "extensions/vscode-api-tests/src/server.ts",
    "pkg/Tests/main.ts",
    "src/client.spec.ts",
    "internal/store/cache_test.go",
    "app/tests.py",
    "src/worker/test_job.py",
    "src/worker/job_test.py",
  ];
  const ordinary = ["src/contest.ts", "src/worker/testing_utils.py", "internal/store/latest.go"];
  const candidates = files(...tests, ...ordinary);

  const sourcePaths = selectGraphFiles(candidates, ordinary.length).paths;
  const allPaths = selectGraphFiles(candidates, candidates.length).paths;
  assert.deepEqual(new Set(sourcePaths), new Set(ordinary));
  assert.deepEqual(allPaths.slice(0, ordinary.length), sourcePaths);
  assert.deepEqual(new Set(allPaths.slice(ordinary.length)), new Set(tests));
});

test("prefers package code over sample apps and integration fixtures with their own src", () => {
  const candidates = files("sample/shop/src/main.ts", "integration/login/src/server.ts", "packages/core/utils.ts");
  assert.deepEqual(selectGraphFiles(candidates, 1).paths, ["packages/core/utils.ts"]);
});

test("excludes generated, minified, and declaration files even with spare capacity", () => {
  const candidates = files(
    "src/generated/deep/client.ts",
    "src/client.generated.ts",
    "pkg/__generated__/user.ts",
    "pkg/model.pb.go",
    "generated.ts",
    "src/widget.min.js",
    "src/global.d.ts",
    "src/handwritten.ts",
    "src/regenerated.ts",
    "src/admin.ts",
  );

  assert.deepEqual(new Set(selectGraphFiles(candidates, candidates.length).paths), new Set([
    "src/handwritten.ts", "src/regenerated.ts", "src/admin.ts",
  ]));
});

test("reports only the first missing folder even when no files qualify", () => {
  assert.deepEqual(selectGraphFiles(files("lib/generated/a.ts", "lib/types.d.ts", "root.d.ts"), 600), {
    paths: [],
    skippedFolders: ["/", "lib"],
    partialFolders: [],
  });
});

test("distinguishes root files from a directory named (root)", () => {
  const selected = selectGraphFiles(files("(root)/app.ts", "types.d.ts"), 600);
  assert.deepEqual(selected.skippedFolders, ["/"]);
  assert.deepEqual(selected.partialFolders, []);
});

test("preserves equal-priority input order across the cap without mutating the input", () => {
  const candidates = Object.freeze(files("lib/zeta.ts", "lib/alpha.ts", "lib/beta.ts").map(Object.freeze));
  const expected = ["lib/zeta.ts", "lib/alpha.ts"];

  assert.deepEqual(selectGraphFiles(candidates, 2).paths, expected);
  assert.deepEqual(selectGraphFiles(candidates, 2).paths, expected);
  assert.deepEqual(candidates.map(({ path }) => path), [...expected, "lib/beta.ts"]);
});

test("reports fully omitted branches and folders with omitted direct files separately", () => {
  const candidates = files(
    "types.d.ts",
    "root.ts",
    "src/main.ts",
    "src/types.d.ts",
    "src/nested/worker.ts",
    "src/nested/spec/deep/worker.ts",
    "tests/unit/deep/test.ts",
    "generated/schema/client.ts",
  );

  assert.deepEqual(selectGraphFiles(candidates, 3), {
    paths: ["src/main.ts", "src/nested/worker.ts", "root.ts"],
    skippedFolders: ["generated", "src/nested/spec", "tests"],
    partialFolders: ["/", "src"],
  });
});

test("keeps the scan score for entry points, tiny files, tests, and generated files", () => {
  assert.equal(priority("src/api/index.ts", 300), 7.1);
  assert.equal(priority("src/api/index.ts", 299), 3.1);
  assert.equal(priority("internal/__tests__/auth.spec.ts", 300), -1.9);
  assert.equal(priority("src/generated/api.min.js", 299), -7.9);
});
