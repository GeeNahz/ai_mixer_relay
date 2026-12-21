// Runs the relay on this machine (npm run dev) so the app can use it without Vercel.

import { createServer } from "node:http";
import { deps } from "../src/deps.js";
import { handle } from "../src/relay.js";

const port = Number(process.env.RELAY_PORT || 8787);
// On this machine one process keeps the budgets, so memory is enough.
process.env.ALLOW_MEMORY_STORE ??= "1";

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  headers.set("x-forwarded-for", req.socket.remoteAddress ?? "local");
  const request = new Request(`http://localhost:${port}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
  });
  const response = await handle(request, deps());
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => {
  const d = deps();
  console.log(`AI Mixer relay on http://localhost:${port} (store: ${d.store.kind}, models: ${d.config.models.fast} / ${d.config.models.reasoning})`);
});
