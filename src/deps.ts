// One set of dependencies per running function instance (so the in-memory store survives between calls).

import { configFromEnv } from "./config.js";
import type { Deps } from "./relay.js";
import { storeFromEnv } from "./store.js";

let cached: Deps | undefined;

export function deps(): Deps {
  if (!cached) {
    cached = {
      config: configFromEnv(process.env),
      store: storeFromEnv(process.env),
      fetch: globalThis.fetch.bind(globalThis),
      now: () => new Date(),
    };
  }
  return cached;
}
