// The relay: register an install, forward its AI requests to xAI within its budget, report usage.
//
//   GET  /health        – is it configured? (no secrets)
//   POST /v1/register   – {app?, version?, secret?} → {install_id, token}
//   POST /v1/chat       – Bearer token; {tier: "fast"|"reasoning", messages, tools?, ...} → xAI reply + {relay: cost}
//   GET  /v1/usage      – Bearer token → this install's spend this month
//
// Paths work with or without a leading /api (Vercel serves the files under api/).

import { priceFor, type Config } from "./config.js";
import type { Store } from "./store.js";
import { issueToken, verifyToken } from "./tokens.js";

export interface Deps {
  config: Config;
  store: Store;
  fetch: typeof fetch;
  now: () => Date;
}

export type Route = "health" | "register" | "chat" | "usage";

const MAX_BODY_BYTES = 512 * 1024;
const MONTH_TTL = 40 * 24 * 3600;
const DAY_TTL = 26 * 3600;
const MICRO = 1_000_000;
/** Request fields passed on to xAI as given; anything else is dropped. */
const PASS_THROUGH = ["tools", "tool_choice", "response_format", "parallel_tool_calls", "temperature", "seed"] as const;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

const fail = (status: number, error: string, message: string, extra: Record<string, unknown> = {}) =>
  json(status, { error, message, ...extra });

const usd = (micro: number) => Math.round(micro) / MICRO;

export function routeOf(req: Request): Route | null {
  const path = new URL(req.url).pathname.replace(/^\/api(?=\/)/, "").replace(/\/+$/, "") || "/";
  const routes: Record<string, Route> = { "/": "health", "/health": "health", "/v1/register": "register", "/v1/chat": "chat", "/v1/usage": "usage" };
  return routes[path] ?? null;
}

export async function handle(req: Request, deps: Deps, route: Route | null = routeOf(req)): Promise<Response> {
  try {
    switch (route) {
      case "health":
        return req.method === "GET" ? health(deps) : fail(405, "method_not_allowed", "Use GET.");
      case "register":
        return req.method === "POST" ? await register(req, deps) : fail(405, "method_not_allowed", "Use POST.");
      case "chat":
        return req.method === "POST" ? await chat(req, deps) : fail(405, "method_not_allowed", "Use POST.");
      case "usage":
        return req.method === "GET" ? await usage(req, deps) : fail(405, "method_not_allowed", "Use GET.");
      default:
        return fail(404, "not_found", "Unknown path.");
    }
  } catch (e) {
    console.error("relay error", e);
    return fail(500, "relay_error", "The relay hit an unexpected error.");
  }
}

function missing(config: Config): string[] {
  const out: string[] = [];
  if (!config.xaiKey) out.push("XAI_API_KEY");
  if (!config.relaySecret) out.push("RELAY_SECRET");
  return out;
}

function health({ config, store }: Deps): Response {
  const notSet = missing(config);
  const storeOk = !(config.requireSharedStore && store.kind === "memory");
  return json(200, {
    ok: notSet.length === 0 && storeOk && !config.disabled,
    service: "ai-mixer-relay",
    models: config.models,
    store: store.kind,
    store_ok: storeOk,
    disabled: config.disabled,
    missing: notSet,
    install_monthly_cap_usd: config.installCapUsd,
  });
}

/** Refuses when the relay can't safely spend money; null when it can. */
function notReady({ config, store }: Deps): Response | null {
  const notSet = missing(config);
  if (notSet.length) return fail(503, "relay_not_configured", `Set ${notSet.join(" and ")} on the relay.`);
  if (config.requireSharedStore && store.kind === "memory")
    return fail(503, "storage_not_configured", "Add Upstash Redis to the relay so budgets are kept.");
  return null;
}

async function readJson(req: Request): Promise<Record<string, unknown> | Response> {
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return fail(413, "too_large", "Request body is too large.");
  try {
    const body = text.trim() === "" ? {} : (JSON.parse(text) as unknown);
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : fail(400, "bad_request", "Send a JSON object.");
  } catch {
    return fail(400, "bad_request", "Body is not valid JSON.");
  }
}

function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || req.headers.get("x-real-ip") || "unknown";
}

function installOf(req: Request, config: Config): string | null {
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  return m?.[1] ? verifyToken(config.relaySecret, m[1]) : null;
}

const month = (d: Date) => d.toISOString().slice(0, 7);
const day = (d: Date) => d.toISOString().slice(0, 10);
const minute = (d: Date) => d.toISOString().slice(0, 16);

async function register(req: Request, deps: Deps): Promise<Response> {
  const blocked = notReady(deps);
  if (blocked) return blocked;
  const body = await readJson(req);
  if (body instanceof Response) return body;
  const { config, store, now } = deps;

  if (config.registerSecret && body.secret !== config.registerSecret)
    return fail(403, "forbidden", "This app build is not allowed to register.");

  const count = await store.incrBy(`reg:${day(now())}:${clientIp(req)}`, 1, DAY_TTL);
  if (count > config.registrationsPerIpPerDay)
    return fail(429, "too_many_registrations", "Too many new installs from this network today.");

  const { installId, token } = issueToken(config.relaySecret);
  console.log("registered", installId, String(body.app ?? ""), String(body.version ?? ""));
  return json(201, { install_id: installId, token, monthly_cap_usd: config.installCapUsd });
}

async function usage(req: Request, deps: Deps): Promise<Response> {
  const blocked = notReady(deps);
  if (blocked) return blocked;
  const id = installOf(req, deps.config);
  if (!id) return fail(401, "unauthorized", "Missing or invalid install token.");
  const m = month(deps.now());
  const spent = await deps.store.get(`spend:${m}:${id}`);
  return json(200, { month: m, spent_usd: usd(spent), cap_usd: deps.config.installCapUsd });
}

interface XaiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

/** Cost in micro-USD. Reasoning tokens are added when the provider reports them outside completion_tokens. */
export function costMicro(config: Config, model: string, u: XaiUsage | undefined): number {
  if (!u) return 0;
  const [pin, pcached, pout] = priceFor(config, model);
  const prompt = u.prompt_tokens ?? 0;
  const cached = Math.min(prompt, u.prompt_tokens_details?.cached_tokens ?? 0);
  const completion = u.completion_tokens ?? 0;
  const reasoning = u.completion_tokens_details?.reasoning_tokens ?? 0;
  const separate = reasoning > 0 && (u.total_tokens ?? 0) >= prompt + completion + reasoning;
  const out = completion + (separate ? reasoning : 0);
  // prices are per 1M tokens and we count micro-USD, so the factors cancel
  return Math.ceil((prompt - cached) * pin + cached * pcached + out * pout);
}

async function chat(req: Request, deps: Deps): Promise<Response> {
  const { config, store, now } = deps;
  if (config.disabled) return fail(503, "relay_disabled", "The AI is switched off for now.");
  const blocked = notReady(deps);
  if (blocked) return blocked;

  const id = installOf(req, config);
  if (!id) return fail(401, "unauthorized", "Missing or invalid install token.");

  const body = await readJson(req);
  if (body instanceof Response) return body;

  const tier = body.tier;
  if (tier !== "fast" && tier !== "reasoning") return fail(400, "bad_request", 'tier must be "fast" or "reasoning".');
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 400)
    return fail(400, "bad_request", "messages must be a non-empty list.");

  const t = now();
  const m = month(t);
  const hits = await store.incrBy(`rate:${minute(t)}:${id}`, 1, 120);
  if (hits > config.perMinute) return fail(429, "rate_limited", "Too many AI requests this minute.", { retry_after_s: 60 });

  const [mine, all] = await Promise.all([store.get(`spend:${m}:${id}`), store.get(`spend:${m}:all`)]);
  if (mine >= config.installCapUsd * MICRO)
    return fail(402, "install_budget_reached", "This install has used its AI budget for the month.", { cap_usd: config.installCapUsd });
  if (all >= config.globalCapUsd * MICRO)
    return fail(402, "relay_budget_reached", "The AI budget for this month is used up.");

  const model = tier === "reasoning" ? config.models.reasoning : config.models.fast;
  const asked = typeof body.max_tokens === "number" && body.max_tokens > 0 ? Math.floor(body.max_tokens) : config.maxTokensCap;
  const forward: Record<string, unknown> = { model, messages, max_tokens: Math.min(asked, config.maxTokensCap), stream: false };
  for (const k of PASS_THROUGH) if (body[k] !== undefined) forward[k] = body[k];

  const headers: Record<string, string> = { Authorization: `Bearer ${config.xaiKey}`, "Content-Type": "application/json" };
  // Same id on every call of one conversation helps the provider reuse its prompt cache.
  if (typeof body.cache_key === "string" && body.cache_key.length <= 128) headers["x-grok-conv-id"] = body.cache_key;

  let res: Response;
  try {
    res = await deps.fetch(`${config.xaiBase}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(forward),
      signal: AbortSignal.timeout(55_000),
    });
  } catch (e) {
    console.error("provider unreachable", e);
    return fail(502, "provider_unreachable", "Could not reach the AI provider.");
  }

  const text = await res.text();
  if (!res.ok) {
    console.error("provider error", res.status, text.slice(0, 500));
    const status = res.status === 429 ? 429 : 502;
    return fail(status, "provider_error", "The AI provider refused the request.", { provider_status: res.status, detail: text.slice(0, 500) });
  }

  let reply: Record<string, unknown>;
  try {
    reply = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return fail(502, "provider_error", "The AI provider sent an unreadable reply.");
  }

  const cost = costMicro(config, model, reply.usage as XaiUsage | undefined);
  const [mineAfter] = await Promise.all([
    store.incrBy(`spend:${m}:${id}`, cost, MONTH_TTL),
    store.incrBy(`spend:${m}:all`, cost, MONTH_TTL),
  ]);

  return json(200, {
    ...reply,
    relay: { tier, model, cost_usd: usd(cost), month_spent_usd: usd(mineAfter), month_cap_usd: config.installCapUsd },
  });
}
