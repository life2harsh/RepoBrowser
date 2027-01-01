import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TTLCache } from "../lib/cache.js";
import { getStorage, RedisStore } from "../lib/storage.js";

const directory = mkdtempSync(join(tmpdir(), "repobrowser-test-"));

process.env.STORAGE_BACKEND = "sqlite";
process.env.SQLITE_PATH = join(directory, "test.sqlite");

const store = getStorage();

test("SQLite stores and retrieves values", async () => {
  await store.set("test-key", { message: "hello" });

  assert.deepEqual(
    await store.get("test-key"),
    { message: "hello" }
  );
});

test("SQLite deletes values", async () => {
  await store.set("delete-key", "value");
  await store.delete("delete-key");

  assert.equal(await store.get("delete-key"), undefined);
});

test("SQLite enforces LRU eviction", async () => {
  const cache = new TTLCache({
    name: "lru-test",
    max: 2,
    ttl: 60000,
  });

  await cache.set("a", "A");
  await cache.set("b", "B");
  await cache.get("a");
  await cache.set("c", "C");

  assert.equal(await cache.get("a"), "A");
  assert.equal(await cache.get("b"), undefined);
  assert.equal(await cache.get("c"), "C");
});

test("SQLite quota increments are atomic", async () => {
  const day = "test-day";
  const visitor = "test-visitor";

  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      store.consumeQuota(day, visitor, 5, 10)
    )
  );

  assert.equal(
    results.filter(result => result.allowed).length,
    5
  );

  assert.deepEqual(
    await store.getQuota(day, visitor),
    { visitorUsed: 5, totalUsed: 5 }
  );
});

test("wrap deduplicates concurrent requests", async () => {
  const cache = new TTLCache({
    name: "dedupe-test",
    max: 10,
    ttl: 60000,
  });

  let calls = 0;

  const fetchData = async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 100));
    return "result";
  };

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      cache.wrap("same-key", fetchData)
    )
  );

  assert.equal(calls, 1);
  assert.deepEqual(results, Array(10).fill("result"));
});

test("wrap treats cache read failures as cache misses", async () => {
  const cache = new TTLCache({ name: "read-failure-test" });

  cache.storage.cacheGet = async () => {
    throw new Error("Redis unavailable");
  };

  let calls = 0;

  const result = await cache.wrap("key", async () => {
    calls++;
    return "fresh result";
  });

  assert.equal(result, "fresh result");
  assert.equal(calls, 1);
});

test("wrap returns computed value when cache write fails", async () => {
  const cache = new TTLCache({ name: "write-failure-test" });

  cache.storage.cacheSet = async () => {
    throw new Error("Redis unavailable");
  };

  const result = await cache.wrap("key", async () => "fresh result");

  assert.equal(result, "fresh result");
});

test("wrap propagates errors from the original function", async () => {
  const cache = new TTLCache({ name: "function-error-test" });

  await assert.rejects(
    cache.wrap("key", async () => {
      throw new Error("Function failed");
    }),
    { message: "Function failed" }
  );
});

test("wrap deduplicates concurrent requests during delayed cache reads", async () => {
  const cache = new TTLCache({ name: "delayed-read-test" });

  let calls = 0;

  cache.storage.cacheGet = async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
    return undefined;
  };

  cache.storage.cacheSet = async () => {};

  const fetchData = async () => {
    calls++;
    return "result";
  };

  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      cache.wrap("same-key", fetchData)
    )
  );

  assert.equal(calls, 1);
  assert.deepEqual(results, Array(10).fill("result"));
});

test("Redis cacheGet preserves empty arrays", async () => {
  let receivedScript;

  const mockRedis = {
    eval: async (script) => {
      receivedScript = script;

      return {
        found: true,
        value: "[]",
      };
    },
  };

  const redisStore = new RedisStore(
    "https://example.upstash.io",
    "test-token",
    mockRedis
  );

  const result = await redisStore.cacheGet(
    "empty-array-test",
    "test-key"
  );

  assert.deepEqual(result, []);
  assert.match(receivedScript, /value\s*=\s*value/);
});

test.after(() => {
  store.db.close();
  rmSync(directory, { recursive: true, force: true });
});
