import { getStorage } from "./storage.js";

// Persistent TTL cache with backend-managed LRU eviction.
export class TTLCache {
  constructor({ name = "default", max = 500, ttl = 3600000 } = {}) {
    this.name = name;
    this.max = max;
    this.ttl = ttl;
    this.storage = getStorage();

    // Deduplicates concurrent requests within this process.
    this.pending = new Map();
  }

  storageKey(key) {
    return `cache:${this.name}:${key}`;
  }

  async get(key) {
    return this.storage.cacheGet(
      this.name,
      this.storageKey(key)
    );
  }

  async set(key, value) {
    await this.storage.cacheSet(
      this.name,
      this.storageKey(key),
      value,
      this.ttl,
      this.max
    );
    return value;
  }

  async wrap(key, fn, shouldCache) {
    if (this.pending.has(key)) {
      return this.pending.get(key);
    }

    const promise = (async () => {
      try {
        let hit;

        try {
          hit = await this.get(key);
        } catch (error) {
          console.warn(`[cache:${this.name}] Read failed:`, error);
          // Cache read failures should behave like cache misses.
        }

        if (hit !== undefined) {
          return hit;
        }

        const value = await fn();
        if (shouldCache && !shouldCache(value)) return value;

        try {
          await this.set(key, value);
        } catch (error) {
          console.warn(`[cache:${this.name}] Write failed:`, error);
          // Cache write failures should not break successful requests.
        }

        return value;
      } finally {
        this.pending.delete(key);
      }
    })();

    this.pending.set(key, promise);

    return promise;
  }
}

// Survive Next.js dev-server hot reloads.
export function sharedCache(name, options = {}) {
  const caches = globalThis.__repoBrowserCaches ??= {};

  if (!caches[name]) {
    caches[name] = new TTLCache({
      ...options,
      name,
    });
  }

  return caches[name];
}
