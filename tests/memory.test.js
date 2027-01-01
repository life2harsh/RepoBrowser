import { test } from "node:test";
import assert from "node:assert/strict";
import { TTLCache } from "../lib/cache.js";
import { getStorage } from "../lib/storage.js";

process.env.STORAGE_BACKEND = "memory";

const store = getStorage();

test("Memory stores and retrieves values", async () => {
  await store.set("memory-key", { message: "hello" });

  assert.deepEqual(
    await store.get("memory-key"),
    { message: "hello" }
  );
});

test("Memory deletes values", async () => {
  await store.set("delete-key", "value");
  await store.delete("delete-key");

  assert.equal(await store.get("delete-key"), undefined);
});

test("Memory expires values after their TTL", async () => {
  await store.set("expiry-key", "temporary", 10);

  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(await store.get("expiry-key"), undefined);
});

test("Memory cache enforces LRU eviction", async () => {
  const cache = new TTLCache({
    name: "memory-lru-test",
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

test("Memory quota enforcement works", async () => {
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      store.consumeQuota("memory-test-day", "visitor", 2, 3)
    )
  );

  assert.equal(
    results.filter(result => result.allowed).length,
    2
  );

  assert.deepEqual(
    await store.getQuota("memory-test-day", "visitor"),
    { visitorUsed: 2, totalUsed: 2 }
  );
});
