import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);

const MEMORY_KEY = "__repoBrowserStorage";
const QUOTA_TTL = 60 * 60 * 24 * 2;

class MemoryStore {
  constructor() {
    this.data = globalThis[MEMORY_KEY] ??= new Map();
    this.usage = globalThis.__repoBrowserStorageDemoUsage ??= new Map();
    this.lru = globalThis.__repoBrowserCacheLRU ??= new Map();
  }

  async get(key) {
    const entry = this.data.get(key);
    if (!entry) return undefined;

    if (entry.expires && Date.now() >= entry.expires) {
      this.data.delete(key);
      return undefined;
    }

    return entry.value;
  }

  async set(key, value, ttl) {
    this.data.set(key, {
      value,
      expires: ttl ? Date.now() + ttl : 0,
    });
    return value;
  }

  async delete(key) {
    this.data.delete(key);
  }

  async cacheGet(namespace, key) {
    const value = await this.get(key);
    let keys = this.lru.get(namespace);

    if (!keys) {
      keys = new Map();
      this.lru.set(namespace, keys);
    }

    if (value === undefined) {
      keys.delete(key);
      return undefined;
    }

    keys.delete(key);
    keys.set(key, true);

    return value;
  }

  async cacheSet(namespace, key, value, ttl, max) {
    await this.set(key, value, ttl);

    let keys = this.lru.get(namespace);

    if (!keys) {
      keys = new Map();
      this.lru.set(namespace, keys);
    }

    keys.delete(key);
    keys.set(key, true);

    while (keys.size > max) {
      const oldestKey = keys.keys().next().value;
      keys.delete(oldestKey);
      await this.delete(oldestKey);
    }

    return value;
  }

  async consumeQuota(day, visitor, perVisitor, total) {
    const current = this.usage.get(day) ?? {
      total: 0,
      visitors: new Map(),
    };

    const used = current.visitors.get(visitor) ?? 0;

    if (used >= perVisitor || current.total >= total) {
      return {
        allowed: false,
        visitorUsed: used,
        totalUsed: current.total,
      };
    }

    current.visitors.set(visitor, used + 1);
    current.total++;
    this.usage.set(day, current);

    return {
      allowed: true,
      visitorUsed: used + 1,
      totalUsed: current.total,
    };
  }

  async getQuota(day, visitor) {
    const current = this.usage.get(day) ?? {
      total: 0,
      visitors: new Map(),
    };

    return {
      visitorUsed: current.visitors.get(visitor) ?? 0,
      totalUsed: current.total,
    };
  }
}

class SQLiteStore {
  constructor(path) {
    const Database = require("better-sqlite3");
    const filename = resolve(path || ".data/repobrowser.sqlite");

    mkdirSync(dirname(filename), { recursive: true });

    this.db = new Database(filename);
    this.db.pragma("journal_mode = WAL");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS storage (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        expires INTEGER
      );

      CREATE TABLE IF NOT EXISTS cache_lru (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        accessed_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      );

      CREATE INDEX IF NOT EXISTS idx_cache_lru_access
      ON cache_lru(namespace, accessed_at);

      CREATE TABLE IF NOT EXISTS daily_usage (
        day TEXT NOT NULL,
        visitor TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, visitor)
      );

      CREATE TABLE IF NOT EXISTS daily_totals (
        day TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0
      );
    `);

    this.read = this.db.prepare(
      "SELECT value, expires FROM storage WHERE key = ?"
    );

    this.write = this.db.prepare(`
      INSERT INTO storage (key, value, expires)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        expires = excluded.expires
    `);

    this.remove = this.db.prepare(
      "DELETE FROM storage WHERE key = ?"
    );
  }

  async get(key) {
    const row = this.read.get(key);

    if (!row) return undefined;

    if (row.expires && Date.now() >= row.expires) {
      this.remove.run(key);
      return undefined;
    }

    return JSON.parse(row.value);
  }

  async set(key, value, ttl) {
    this.write.run(
      key,
      JSON.stringify(value),
      ttl ? Date.now() + ttl : null
    );

    return value;
  }

  async delete(key) {
    this.remove.run(key);
    this.db.prepare(
      "DELETE FROM cache_lru WHERE key = ?"
    ).run(key);
  }

  async cacheGet(namespace, key) {
    const read = this.db.transaction(() => {
      const row = this.read.get(key);

      if (!row) {
        this.db.prepare(
          "DELETE FROM cache_lru WHERE namespace = ? AND key = ?"
        ).run(namespace, key);

        return undefined;
      }

      if (row.expires && Date.now() >= row.expires) {
        this.remove.run(key);

        this.db.prepare(
          "DELETE FROM cache_lru WHERE namespace = ? AND key = ?"
        ).run(namespace, key);

        return undefined;
      }

      const nextAccess = this.db.prepare(`
        SELECT MAX(accessed_at) AS latest
        FROM cache_lru
        WHERE namespace = ?
      `).get(namespace).latest;

      const accessedAt = Math.max(
        Date.now(),
        (nextAccess ?? 0) + 1
      );

      this.db.prepare(`
        INSERT INTO cache_lru (namespace, key, accessed_at)
        VALUES (?, ?, ?)
        ON CONFLICT(namespace, key)
        DO UPDATE SET accessed_at = excluded.accessed_at
        `).run(namespace, key, accessedAt);

      return JSON.parse(row.value);
    });

    return read.immediate();
  }

  async cacheSet(namespace, key, value, ttl, max) {
    const write = this.db.transaction(() => {
      this.write.run(
        key,
        JSON.stringify(value),
        ttl ? Date.now() + ttl : null
      );

      const nextAccess = this.db.prepare(`
        SELECT MAX(accessed_at) AS latest
        FROM cache_lru
        WHERE namespace = ?
        `).get(namespace).latest;

        const accessedAt = Math.max(
          Date.now(),
          (nextAccess ?? 0) + 1
        );

        this.db.prepare(`
          INSERT INTO cache_lru (namespace, key, accessed_at)
          VALUES (?, ?, ?)
          ON CONFLICT(namespace, key)
          DO UPDATE SET accessed_at = excluded.accessed_at
          `).run(namespace, key, accessedAt);

      const evicted = this.db.prepare(`
        SELECT key FROM cache_lru
        WHERE namespace = ?
        ORDER BY accessed_at DESC, key DESC
        LIMIT -1 OFFSET ?
      `).all(namespace, Math.max(0, max));

      const removeLru = this.db.prepare(`
        DELETE FROM cache_lru
        WHERE namespace = ? AND key = ?
      `);

      for (const entry of evicted) {
        removeLru.run(namespace, entry.key);
        this.remove.run(entry.key);
      }
    });

    write.immediate();
    return value;
  }

  async consumeQuota(day, visitor, perVisitor, total) {
    const consume = this.db.transaction(() => {
      const visitorRow = this.db.prepare(
        "SELECT count FROM daily_usage WHERE day = ? AND visitor = ?"
      ).get(day, visitor);

      const totalRow = this.db.prepare(
        "SELECT count FROM daily_totals WHERE day = ?"
      ).get(day);

      const visitorUsed = visitorRow?.count ?? 0;
      const totalUsed = totalRow?.count ?? 0;

      if (visitorUsed >= perVisitor || totalUsed >= total) {
        return {
          allowed: false,
          visitorUsed,
          totalUsed,
        };
      }

      this.db.prepare(`
        INSERT INTO daily_usage (day, visitor, count)
        VALUES (?, ?, 1)
        ON CONFLICT(day, visitor) DO UPDATE SET count = count + 1
      `).run(day, visitor);

      this.db.prepare(`
        INSERT INTO daily_totals (day, count)
        VALUES (?, 1)
        ON CONFLICT(day) DO UPDATE SET count = count + 1
      `).run(day);

      return {
        allowed: true,
        visitorUsed: visitorUsed + 1,
        totalUsed: totalUsed + 1,
      };
    });

    return consume.immediate();
  }

  async getQuota(day, visitor) {
    const visitorRow = this.db.prepare(
      "SELECT count FROM daily_usage WHERE day = ? AND visitor = ?"
    ).get(day, visitor);

    const totalRow = this.db.prepare(
      "SELECT count FROM daily_totals WHERE day = ?"
    ).get(day);

    return {
      visitorUsed: visitorRow?.count ?? 0,
      totalUsed: totalRow?.count ?? 0,
    };
  }
}

export class RedisStore {
  constructor(url, token, redisClient) {
    if (redisClient) {
      this.redis = redisClient;
      return;
    }

    const { Redis } = require("@upstash/redis");
    this.redis = new Redis({ url, token });
  }

  async get(key) {
    const value = await this.redis.get(key);
    return value ?? undefined;
  }

  async set(key, value, ttl) {
    if (ttl) {
      await this.redis.set(key, value, { px: ttl });
    } else {
      await this.redis.set(key, value);
    }

    return value;
  }

  async delete(key) {
    await this.redis.del(key);
  }

  async cacheGet(namespace, key) {
    const lruKey = `repobrowser:cache:lru:${namespace}`;
    const sequenceKey = `repobrowser:cache:sequence:${namespace}`;

    const script = `
      local value = redis.call("GET", KEYS[1])

      if not value then
        redis.call("ZREM", KEYS[2], KEYS[1])
        return cjson.encode({found = false})
      end

      local sequence = redis.call("INCR", KEYS[3])
      redis.call("ZADD", KEYS[2], sequence, KEYS[1])

      return cjson.encode({
        found = true,
        value = value
      })
    `;

    const result = await this.redis.eval(
      script,
      [key, lruKey, sequenceKey],
      []
    );

    return result?.found
      ? JSON.parse(result.value)
      : undefined;
  }

  async cacheSet(namespace, key, value, ttl, max) {
    const lruKey = `repobrowser:cache:lru:${namespace}`;
    const sequenceKey = `repobrowser:cache:sequence:${namespace}`;

    const serializedValue = JSON.stringify(value);

    if (serializedValue === undefined) {
      throw new TypeError("Cache values must be JSON-serializable");
    }

    const script = `
      local currentKey = ARGV[1]
      local encodedValue = ARGV[2]
      local ttl = tonumber(ARGV[3])
      local maxItems = math.max(0, tonumber(ARGV[4]) or 0)

      if ttl and ttl > 0 then
        redis.call("SET", currentKey, encodedValue, "PX", ttl)
      else
        redis.call("SET", currentKey, encodedValue)
      end

      local sequence = redis.call("INCR", KEYS[2])
      redis.call("ZADD", KEYS[1], sequence, currentKey)

      while redis.call("ZCARD", KEYS[1]) > maxItems do
        local oldest = redis.call("ZRANGE", KEYS[1], 0, 0)

        if #oldest == 0 then
          break
        end

        local oldestKey = oldest[1]

        redis.call("ZREM", KEYS[1], oldestKey)
        redis.call("DEL", oldestKey)
      end

      return redis.call("ZCARD", KEYS[1])
    `;

    await this.redis.eval(
      script,
      [lruKey, sequenceKey],
      [key, serializedValue, ttl || 0, Math.max(0, max)]
    );

    return value;
  }

  async consumeQuota(day, visitor, perVisitor, total) {
    const script = `
      local visitorUsed = tonumber(redis.call("GET", KEYS[1]) or "0")
      local totalUsed = tonumber(redis.call("GET", KEYS[2]) or "0")
      local perVisitor = tonumber(ARGV[1])
      local totalLimit = tonumber(ARGV[2])
      local ttl = tonumber(ARGV[3])

      if visitorUsed >= perVisitor or totalUsed >= totalLimit then
        return {0, visitorUsed, totalUsed}
      end

      visitorUsed = redis.call("INCR", KEYS[1])
      totalUsed = redis.call("INCR", KEYS[2])

      redis.call("EXPIRE", KEYS[1], ttl)
      redis.call("EXPIRE", KEYS[2], ttl)

      return {1, visitorUsed, totalUsed}
    `;

    const result = await this.redis.eval(
      script,
      [
        `repobrowser:quota:${day}:visitor:${visitor}`,
        `repobrowser:quota:${day}:total`,
      ],
      [perVisitor, total, QUOTA_TTL]
    );

    return {
      allowed: Number(result[0]) === 1,
      visitorUsed: Number(result[1]),
      totalUsed: Number(result[2]),
    };
  }

  async getQuota(day, visitor) {
    const [visitorUsed, totalUsed] = await Promise.all([
      this.redis.get(`repobrowser:quota:${day}:visitor:${visitor}`),
      this.redis.get(`repobrowser:quota:${day}:total`),
    ]);

    return {
      visitorUsed: Number(visitorUsed ?? 0),
      totalUsed: Number(totalUsed ?? 0),
    };
  }
}

export function getStorage() {
  const backend = (process.env.STORAGE_BACKEND || "memory").toLowerCase();

  const config = [
    backend,
    process.env.SQLITE_PATH || "",
    process.env.UPSTASH_REDIS_REST_URL || "",
  ].join(":");

  const instances = globalThis.__repoBrowserStorageInstances ??= new Map();

  if (instances.has(config)) {
    return instances.get(config);
  }

  let store;

  if (backend === "memory") {
    store = new MemoryStore();
  } else if (backend === "sqlite" || backend === "file") {
    store = new SQLiteStore(process.env.SQLITE_PATH);
  } else if (backend === "redis" || backend === "upstash") {
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;

    if (!url || !token) {
      throw new Error(
        "Redis storage requires UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN"
      );
    }

    store = new RedisStore(url, token);
  } else {
    throw new Error(`Unknown STORAGE_BACKEND: ${backend}`);
  }

  instances.set(config, store);
  return store;
}
