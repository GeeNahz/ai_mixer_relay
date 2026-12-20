// Counters for budgets and rate limits. Upstash Redis (over its REST API, no SDK) on Vercel;
// an in-memory map for local runs and tests.

import type { Env } from "./config.js";

export interface Store {
  readonly kind: "redis" | "memory";
  /** Adds n to key (creating it at 0), sets it to expire after ttlSeconds, returns the new value. */
  incrBy(key: string, n: number, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<number>;
}

export function memoryStore(now: () => number = Date.now): Store {
  const data = new Map<string, { v: number; exp: number }>();
  const live = (key: string) => {
    const e = data.get(key);
    if (e && e.exp <= now()) data.delete(key);
    return data.get(key);
  };
  return {
    kind: "memory",
    async incrBy(key, n, ttlSeconds) {
      const v = (live(key)?.v ?? 0) + n;
      data.set(key, { v, exp: now() + ttlSeconds * 1000 });
      return v;
    },
    async get(key) {
      return live(key)?.v ?? 0;
    },
  };
}

export function redisStore(url: string, token: string, fetchFn: typeof fetch = fetch): Store {
  const base = url.replace(/\/+$/, "");
  const call = async (path: string, body: unknown): Promise<unknown> => {
    const res = await fetchFn(base + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`storage error ${res.status}`);
    return res.json();
  };
  return {
    kind: "redis",
    async incrBy(key, n, ttlSeconds) {
      const out = (await call("/pipeline", [
        ["INCRBY", key, String(n)],
        ["EXPIRE", key, String(ttlSeconds)],
      ])) as Array<{ result?: unknown; error?: string }>;
      const first = out[0];
      if (!first || first.error) throw new Error(`storage error ${first?.error ?? "no reply"}`);
      return Number(first.result);
    },
    async get(key) {
      const out = (await call("", ["GET", key])) as { result?: unknown };
      return out.result == null ? 0 : Number(out.result);
    },
  };
}

/** Redis when the Vercel Marketplace (KV_*) or Upstash (UPSTASH_*) variables are set, else memory. */
export function storeFromEnv(env: Env): Store {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? redisStore(url, token) : memoryStore();
}
