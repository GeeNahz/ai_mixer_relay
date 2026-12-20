// Everything the relay can be told, read from environment variables (see .env.example).

/** USD per 1M tokens: [input, cached input, output]. */
export type Price = [number, number, number];
export type Prices = Record<string, Price>;

export interface Config {
  xaiKey: string;
  xaiBase: string;
  relaySecret: string;
  registerSecret: string;
  models: { fast: string; reasoning: string };
  prices: Prices;
  installCapUsd: number;
  globalCapUsd: number;
  maxTokensCap: number;
  perMinute: number;
  registrationsPerIpPerDay: number;
  disabled: boolean;
  /** On Vercel, refuse to serve AI requests unless budgets live in shared storage. */
  requireSharedStore: boolean;
}

export type Env = Record<string, string | undefined>;

const DEFAULT_FAST = "grok-4.20-0309-non-reasoning";
const DEFAULT_REASONING = "grok-4.20-0309-reasoning";

function num(v: string | undefined, fallback: number): number {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function prices(v: string | undefined, fast: string, reasoning: string): Prices {
  const fallback: Prices = { [fast]: [1.25, 0.2, 2.5], [reasoning]: [1.25, 0.2, 2.5] };
  if (!v || v.trim() === "") return fallback;
  try {
    const parsed = JSON.parse(v) as unknown;
    if (!parsed || typeof parsed !== "object") return fallback;
    const out: Prices = {};
    for (const [model, p] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(p) && p.length === 3 && p.every((x) => typeof x === "number" && x >= 0)) {
        out[model] = p as Price;
      }
    }
    return Object.keys(out).length ? out : fallback;
  } catch {
    return fallback;
  }
}

export function configFromEnv(env: Env): Config {
  const fast = env.MODEL_FAST?.trim() || DEFAULT_FAST;
  const reasoning = env.MODEL_REASONING?.trim() || DEFAULT_REASONING;
  return {
    xaiKey: env.XAI_API_KEY?.trim() ?? "",
    xaiBase: (env.XAI_BASE_URL?.trim() || "https://api.x.ai/v1").replace(/\/+$/, ""),
    relaySecret: env.RELAY_SECRET?.trim() ?? "",
    registerSecret: env.REGISTER_SECRET?.trim() ?? "",
    models: { fast, reasoning },
    prices: prices(env.PRICES, fast, reasoning),
    installCapUsd: num(env.INSTALL_MONTHLY_CAP_USD, 5),
    globalCapUsd: num(env.GLOBAL_MONTHLY_CAP_USD, 20),
    maxTokensCap: Math.max(1, Math.floor(num(env.MAX_TOKENS_CAP, 4000))),
    perMinute: Math.max(1, Math.floor(num(env.REQUESTS_PER_MINUTE, 30))),
    registrationsPerIpPerDay: Math.max(1, Math.floor(num(env.REGISTRATIONS_PER_IP_PER_DAY, 5))),
    disabled: env.RELAY_DISABLED === "1" || env.RELAY_DISABLED === "true",
    requireSharedStore: env.VERCEL === "1" && env.ALLOW_MEMORY_STORE !== "1",
  };
}

/** Price for a model; an unknown model is charged at the most expensive listed rates (never under-count). */
export function priceFor(config: Config, model: string): Price {
  const p = config.prices[model];
  if (p) return p;
  const all = Object.values(config.prices);
  return [
    Math.max(0, ...all.map((x) => x[0])),
    Math.max(0, ...all.map((x) => x[1])),
    Math.max(0, ...all.map((x) => x[2])),
  ];
}
