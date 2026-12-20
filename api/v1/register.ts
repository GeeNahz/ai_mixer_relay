import { deps } from "../../src/deps.js";
import { handle } from "../../src/relay.js";

export function POST(req: Request): Promise<Response> {
  return handle(req, deps(), "register");
}
