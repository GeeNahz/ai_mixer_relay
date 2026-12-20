// Install tokens: "<install id>.<HMAC of the id>". Stateless to check; changing RELAY_SECRET revokes all.

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const sign = (secret: string, id: string) =>
  createHmac("sha256", secret).update(`install:${id}`).digest("base64url");

export function issueToken(secret: string): { installId: string; token: string } {
  const installId = randomUUID();
  return { installId, token: `${installId}.${sign(secret, installId)}` };
}

/** The install id when the token is genuine, else null. */
export function verifyToken(secret: string, token: string): string | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const id = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(secret, id));
  return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
}
