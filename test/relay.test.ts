// The whole relay against a fake xAI and the in-memory store: no network, no credits.

import assert from "node:assert/strict";
import { test } from "node:test";
import { configFromEnv, type Env } from "../src/config.js";
import { costMicro, handle, type Deps } from "../src/relay.js";
import { memoryStore, redisStore } from "../src/store.js";
import { issueToken, verifyToken } from "../src/tokens.js";

const BASE_ENV: Env = { ALLOW_MEMORY_STORE: "1", XAI_API_KEY: "xai-test", RELAY_SECRET: "s3cret", INSTALL_MONTHLY_CAP_USD: "1", GLOBAL_MONTHLY_CAP_USD: "3" };

interface Sent { url: string; init: RequestInit; body: Record<string, unknown> }

function setup(env: Env = {}, reply?: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  let clock = new Date("2026-12-21T10:00:00Z");
  const fakeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const s = { url: String(url), init, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    sent.push(s);
    return reply
      ? reply(s)
      : Response.json({
          id: "x1",
          model: s.body.model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 6000, completion_tokens: 400, total_tokens: 6400, prompt_tokens_details: { cached_tokens: 5000 } },
        });
  }) as typeof fetch;
  const deps: Deps = {
    config: configFromEnv({ ...BASE_ENV, ...env }),
    store: memoryStore(() => clock.getTime()),
    fetch: fakeFetch,
    now: () => clock,
  };
  const call = (method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) =>
    handle(
      new Request(`https://relay.test${path}`, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      deps,
    );
  const register = async (headers: Record<string, string> = {}) => {
    const res = await call("POST", "/api/v1/register", { app: "ai-mixer", version: "0.1" }, undefined, headers);
    assert.equal(res.status, 201);
    return ((await res.json()) as { token: string }).token;
  };
  return { deps, sent, call, register, setClock: (d: Date) => (clock = d) };
}

const chatBody = (extra: Record<string, unknown> = {}) => ({ tier: "fast", messages: [{ role: "user", content: "hi" }], ...extra });

test("health reports configuration without secrets", async () => {
  const { call } = setup();
  const res = await call("GET", "/health");
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.store, "memory");
  assert.ok(!JSON.stringify(body).includes("xai-test") && !JSON.stringify(body).includes("s3cret"));

  const bare = setup({ XAI_API_KEY: "", RELAY_SECRET: "" });
  const b2 = (await (await bare.call("GET", "/api/health")).json()) as { ok: boolean; missing: string[] };
  assert.equal(b2.ok, false);
  assert.deepEqual(b2.missing, ["XAI_API_KEY", "RELAY_SECRET"]);
});

test("tokens: issued ones verify, altered ones don't, and a new secret revokes them", () => {
  const { installId, token } = issueToken("a");
  assert.equal(verifyToken("a", token), installId);
  assert.equal(verifyToken("b", token), null);
  assert.equal(verifyToken("a", token.slice(0, -2) + "xx"), null);
  assert.equal(verifyToken("a", "nonsense"), null);
});

test("chat needs a valid install token", async () => {
  const { call, sent } = setup();
  assert.equal((await call("POST", "/v1/chat", chatBody())).status, 401);
  assert.equal((await call("POST", "/v1/chat", chatBody(), "fake.token")).status, 401);
  assert.equal(sent.length, 0);
});

test("chat picks the model from the tier, caps max_tokens and drops unknown fields", async () => {
  const { call, register, sent } = setup({ MAX_TOKENS_CAP: "1000", MODEL_REASONING: "grok-think" });
  const token = await register();
  const res = await call("POST", "/api/v1/chat", chatBody({ tier: "reasoning", max_tokens: 99999, model: "grok-expensive", stream: true, tools: [{ type: "function" }], cache_key: "service-1" }), token);
  assert.equal(res.status, 200);
  const f = sent[0]!;
  assert.equal(f.url, "https://api.x.ai/v1/chat/completions");
  assert.equal(f.body.model, "grok-think");
  assert.equal(f.body.max_tokens, 1000);
  assert.equal(f.body.stream, false);
  assert.deepEqual(f.body.tools, [{ type: "function" }]);
  assert.equal("cache_key" in f.body, false);
  const h = f.init.headers as Record<string, string>;
  assert.equal(h.Authorization, "Bearer xai-test");
  assert.equal(h["x-grok-conv-id"], "service-1");
});

test("chat returns the reply with its cost and records the month's spend", async () => {
  const { call, register } = setup();
  const token = await register();
  const res = await call("POST", "/v1/chat", chatBody(), token);
  const body = (await res.json()) as { choices: unknown[]; relay: { cost_usd: number; month_spent_usd: number } };
  assert.equal(body.choices.length, 1);
  // 1000 fresh × $1.25 + 5000 cached × $0.20 + 400 out × $2.50 per 1M = $0.00325
  assert.equal(body.relay.cost_usd, 0.00325);
  await call("POST", "/v1/chat", chatBody(), token);
  const usage = (await (await call("GET", "/v1/usage", undefined, token)).json()) as { spent_usd: number; month: string };
  assert.equal(usage.spent_usd, 0.0065);
  assert.equal(usage.month, "2026-12");
});

test("reasoning tokens are charged when reported outside completion_tokens, and only once", () => {
  const config = configFromEnv(BASE_ENV);
  const m = config.models.reasoning;
  const separate = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 2100, completion_tokens_details: { reasoning_tokens: 1000 } };
  const included = { prompt_tokens: 1000, completion_tokens: 1100, total_tokens: 2100, completion_tokens_details: { reasoning_tokens: 1000 } };
  assert.equal(costMicro(config, m, separate), costMicro(config, m, included));
  assert.equal(costMicro(config, m, separate), 1250 + 2750);
  // an unknown model is charged at the dearest listed price, never less
  assert.ok(costMicro(config, "mystery", separate) >= costMicro(config, m, separate));
});

test("an install stops at its monthly cap, and a new month starts fresh", async () => {
  const { call, register, sent, setClock } = setup({ INSTALL_MONTHLY_CAP_USD: "0.005" });
  const token = await register();
  assert.equal((await call("POST", "/v1/chat", chatBody(), token)).status, 200);
  assert.equal((await call("POST", "/v1/chat", chatBody(), token)).status, 200);
  const res = await call("POST", "/v1/chat", chatBody(), token);
  assert.equal(res.status, 402);
  assert.equal(((await res.json()) as { error: string }).error, "install_budget_reached");
  assert.equal(sent.length, 2);
  setClock(new Date("2027-01-01T00:01:00Z"));
  assert.equal((await call("POST", "/v1/chat", chatBody(), token)).status, 200);
});

test("all installs together stop at the relay's monthly cap", async () => {
  const { call, register } = setup({ GLOBAL_MONTHLY_CAP_USD: "0.005" });
  const a = await register({ "x-forwarded-for": "1.1.1.1" });
  const b = await register({ "x-forwarded-for": "2.2.2.2" });
  assert.equal((await call("POST", "/v1/chat", chatBody(), a)).status, 200);
  assert.equal((await call("POST", "/v1/chat", chatBody(), b)).status, 200);
  const res = await call("POST", "/v1/chat", chatBody(), a);
  assert.equal(((await res.json()) as { error: string }).error, "relay_budget_reached");
});

test("per-minute rate limit", async () => {
  const { call, register } = setup({ REQUESTS_PER_MINUTE: "2", INSTALL_MONTHLY_CAP_USD: "100", GLOBAL_MONTHLY_CAP_USD: "100" });
  const token = await register();
  assert.equal((await call("POST", "/v1/chat", chatBody(), token)).status, 200);
  assert.equal((await call("POST", "/v1/chat", chatBody(), token)).status, 200);
  assert.equal((await call("POST", "/v1/chat", chatBody(), token)).status, 429);
});

test("registration: optional shared secret and a daily limit per network", async () => {
  const locked = setup({ REGISTER_SECRET: "build-42" });
  assert.equal((await locked.call("POST", "/v1/register", { app: "x" })).status, 403);
  assert.equal((await locked.call("POST", "/v1/register", { secret: "build-42" })).status, 201);

  const { call } = setup({ REGISTRATIONS_PER_IP_PER_DAY: "2" });
  const ip = { "x-forwarded-for": "9.9.9.9" };
  assert.equal((await call("POST", "/v1/register", {}, undefined, ip)).status, 201);
  assert.equal((await call("POST", "/v1/register", {}, undefined, ip)).status, 201);
  assert.equal((await call("POST", "/v1/register", {}, undefined, ip)).status, 429);
  assert.equal((await call("POST", "/v1/register", {}, undefined, { "x-forwarded-for": "8.8.8.8" })).status, 201);
});

test("bad requests are refused before anything is sent", async () => {
  const { call, register, sent } = setup();
  const token = await register();
  assert.equal((await call("POST", "/v1/chat", { tier: "turbo", messages: [{}] }, token)).status, 400);
  assert.equal((await call("POST", "/v1/chat", { tier: "fast", messages: [] }, token)).status, 400);
  assert.equal((await call("GET", "/v1/chat", undefined, token)).status, 405);
  assert.equal((await call("GET", "/nope")).status, 404);
  assert.equal(sent.length, 0);
});

test("provider errors are reported and cost nothing", async () => {
  const { call, register } = setup({}, () => new Response("overloaded", { status: 503 }));
  const token = await register();
  const res = await call("POST", "/v1/chat", chatBody(), token);
  assert.equal(res.status, 502);
  assert.equal(((await res.json()) as { provider_status: number }).provider_status, 503);
  const usage = (await (await call("GET", "/v1/usage", undefined, token)).json()) as { spent_usd: number };
  assert.equal(usage.spent_usd, 0);
});

test("kill switch, and no spending without shared storage unless memory is allowed", async () => {
  const off = setup({ RELAY_DISABLED: "1" });
  const t = await off.register();
  assert.equal((await off.call("POST", "/v1/chat", chatBody(), t)).status, 503);
  assert.equal(off.sent.length, 0);

  const vercel = setup({ ALLOW_MEMORY_STORE: "" });
  const res = await vercel.call("POST", "/v1/register", {});
  assert.equal(res.status, 503);
  assert.equal(((await res.json()) as { error: string }).error, "storage_not_configured");
});

test("the Redis store speaks the Upstash REST API", async () => {
  const calls: Array<{ url: string; body: unknown; auth: string }> = [];
  const fakeFetch = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const body = JSON.parse(String(init.body)) as unknown;
    calls.push({ url: String(url), body, auth: (init.headers as Record<string, string>).Authorization ?? "" });
    return String(url).endsWith("/pipeline") ? Response.json([{ result: 7 }, { result: 1 }]) : Response.json({ result: "42" });
  }) as typeof fetch;
  const store = redisStore("https://kv.example/", "tok", fakeFetch);
  assert.equal(await store.incrBy("k", 3, 60), 7);
  assert.equal(await store.get("k"), 42);
  assert.deepEqual(calls[0], { url: "https://kv.example/pipeline", body: [["INCRBY", "k", "3"], ["EXPIRE", "k", "60"]], auth: "Bearer tok" });
  assert.deepEqual(calls[1]!.body, ["GET", "k"]);
});
