import { deps } from "../../src/deps.js";
import { handle } from "../../src/relay.js";

export function GET(req: Request): Promise<Response> {
  return handle(req, deps(), "usage");
}
