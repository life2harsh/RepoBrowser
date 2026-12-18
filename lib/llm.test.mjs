import test from "node:test";
import assert from "node:assert/strict";
import { extractJsonArray, extractJsonArrayWithStats } from "./llm.js";

test("a clean array is returned as is, with nothing dropped", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1},{"a":2}]');
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 0);
});

test("an empty array and a reply with no JSON both give no items", () => {
  assert.deepEqual(extractJsonArrayWithStats("[]"), { items: [], dropped: 0 });
  assert.deepEqual(extractJsonArrayWithStats("Nothing to report."), { items: [], dropped: 0 });
});

test("(c) prose before and after a fenced block still returns every object", () => {
  const reply = 'Here you go:\n```json\n[{"a":1},{"a":2}]\n```\nHope that helps! [see above]';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }, { a: 2 }]);
});

test("(c) prose before and after an unfenced array", () => {
  const reply = 'Sure. [{"a":1},{"a":2}] Let me know if you want more [1].';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 0);
});

test("(b) objects whose text contains braces and quotes are kept whole", () => {
  // The trailing comma makes the whole reply invalid JSON, so the scanner runs.
  const reply = '[{"annotation":"returns {} when empty"},{"annotation":"says \\"hi\\" and uses }{"},]';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [
    { annotation: "returns {} when empty" },
    { annotation: 'says "hi" and uses }{' },
  ]);
  assert.equal(dropped, 0);
});

test("(b) a single unbalanced brace inside a string does not hide the object", () => {
  const reply = '[{"a":"closes with }"},{"a":"opens with {"},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: "closes with }" }, { a: "opens with {" }]);
});

test("(b) a brace between escaped quotes stays inside the string", () => {
  const reply = '[{"a":"he said \\"}\\" and left"},{"a":2},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: 'he said "}" and left' }, { a: 2 }]);
});

test("an escaped backslash before the closing quote ends the string", () => {
  const reply = '[{"path":"C:\\\\"},{"path":"D:\\\\"},]';
  assert.deepEqual(extractJsonArray(reply), [{ path: "C:\\" }, { path: "D:\\" }]);
});

test("(a) an array cut off mid-object returns every complete object", () => {
  const reply = '[{"a":1},{"a":2},{"a":"this one is cut o';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 1);
});

test("(a) a fenced reply that never closes the fence still recovers objects", () => {
  const reply = '```json\n[{"a":1},{"a":2},{"a":3,"b":{"c"';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 1);
});

test("an array cut off right after a complete object drops nothing", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1},{"a":2},');
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 0);
});

test("an object that is balanced but not valid JSON is counted as dropped", () => {
  const { items, dropped } = extractJsonArrayWithStats('[{"a":1}, {a:2}, {"a":3}]');
  assert.deepEqual(items, [{ a: 1 }, { a: 3 }]);
  assert.equal(dropped, 1);
});

test("nested objects stay inside their parent", () => {
  const reply = '[{"a":{"b":{"c":1}}},{"a":2},]';
  assert.deepEqual(extractJsonArray(reply), [{ a: { b: { c: 1 } } }, { a: 2 }]);
});

test("objects with no surrounding array are still found", () => {
  const reply = 'First {"a":1} then {"a":2}.';
  assert.deepEqual(extractJsonArray(reply), [{ a: 1 }, { a: 2 }]);
});

test("extractJsonArray returns the same items as extractJsonArrayWithStats", () => {
  const reply = '[{"a":1},{"a":"cut';
  assert.deepEqual(extractJsonArray(reply), extractJsonArrayWithStats(reply).items);
});

test("a code fence quoted inside an annotation does not cut the reply short", () => {
  const reply = '```json\n[{"annotation":"Use ```js fences in docs"},{"annotation":"```sh\\nnpm i\\n```"},{"annotation":"third"}]\n```';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items.map((i) => i.annotation), ["Use ```js fences in docs", "```sh\nnpm i\n```", "third"]);
  assert.equal(dropped, 0);
});

test("a stray [bracket] in the prose is not mistaken for the array", () => {
  const reply = 'Found [2] issues:\n[{"a":1},{"a":2},{"a":"cut';
  const { items, dropped } = extractJsonArrayWithStats(reply);
  assert.deepEqual(items, [{ a: 1 }, { a: 2 }]);
  assert.equal(dropped, 1);
});

test("objects that come before any bracket in the prose are still found", () => {
  assert.deepEqual(extractJsonArray('{"a":1} {"a":2} (see [note])'), [{ a: 1 }, { a: 2 }]);
});

test("braces in the prose before the array do not swallow it", () => {
  assert.deepEqual(extractJsonArray('Here are the {annotations}:\n[{"a":1},{"a":2}]'), [{ a: 1 }, { a: 2 }]);
});
