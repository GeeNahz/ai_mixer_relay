# AI Mixer relay

A small API that sits between AI Mixer installs and xAI, so the xAI key never ships inside the app.
For each request it:

1. checks the install's token (issued by `/v1/register`, signed with `RELAY_SECRET`);
2. checks the per-minute rate limit, the install's monthly budget and the relay's overall monthly budget;
3. forwards the request to xAI with the model for the tier (`fast` or `reasoning`) and `max_tokens` capped;
4. records the cost and returns xAI's reply plus `relay: {cost_usd, month_spent_usd, month_cap_usd}`.

No front end, no SDKs: TypeScript on Vercel Functions, budgets in Upstash Redis over its REST API.

## Endpoints

| Method | Path | Auth | Body → reply |
|---|---|---|---|
| GET | `/api/health` | – | configuration check (never shows secrets) |
| POST | `/api/v1/register` | – | `{app?, version?, secret?}` → `{install_id, token, monthly_cap_usd}` |
| POST | `/api/v1/chat` | `Bearer <token>` | `{tier, messages, tools?, tool_choice?, response_format?, max_tokens?, cache_key?}` → xAI chat completion + `relay` |
| GET | `/api/v1/usage` | `Bearer <token>` | `{month, spent_usd, cap_usd}` |

Refusals are JSON `{error, message}`: 401 bad token, 402 budget reached, 429 rate limited,
502 provider error (costs nothing), 503 not configured / switched off.

## Deploy on Vercel (free Hobby plan)

1. Push this folder to its own GitHub repository.
2. In Vercel: **Add New → Project**, import the repository. Framework preset: **Other**. Leave Build Command and
   Output Directory empty (`vercel.json` sets them; Vercel compiles `api/` itself; `pnpm compile` is only for local tests).
3. **Storage → Marketplace → Upstash (Redis)**, create a free database and connect it to the project.
   That adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`).
   Without it the relay refuses AI requests, because it couldn't keep budgets.
4. **Settings → Environment Variables:**
   - `XAI_API_KEY`: a key made only for this relay. Set a monthly spend limit on the xAI account as well.
   - `RELAY_SECRET`: a long random string (`openssl rand -hex 32`).
   - `ENABLE_EXPERIMENTAL_COREPACK` = `1`: makes Vercel use the pnpm version named in `package.json` (12.x).
     Its default pnpm can't read this lockfile.
   - Optional: `MODEL_FAST`, `MODEL_REASONING` (check the exact ids in the xAI console), `PRICES`, the caps (see `.env.example`).
   - Don't set `ALLOW_MEMORY_STORE` on Vercel.
5. Deploy, then open `https://<your-project>.vercel.app/api/health`. It should say `"ok": true` and `"store": "redis"`.
6. Give that base URL to the AI Mixer app.

Changing a variable needs a redeploy to take effect. `RELAY_DISABLED=1` stops all AI requests at once.
Changing `RELAY_SECRET` signs every install out (they register again).

Vercel's Hobby plan is for personal, non-commercial use: fine for a free test phase. Move to Pro or
another host before charging churches.

## Run it locally

```sh
pnpm install
cp .env.example .env    # fill in XAI_API_KEY and RELAY_SECRET
pnpm dev                # http://localhost:8787 (budgets kept in memory)
```

## Tests

`pnpm test` runs every case against a fake xAI and the in-memory store: no network, no credits.
