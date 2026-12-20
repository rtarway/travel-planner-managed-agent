// MCP server Worker. Not reachable from the internet in production: the gateway calls it through a
// service binding, and it also checks a shared internal secret as a second guard.
import { handleMcp } from "./server.js";

export interface Env {
  GATEWAY_INTERNAL_SECRET: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response("not found", { status: 404 });
    if (!env.GATEWAY_INTERNAL_SECRET || request.headers.get("x-gateway-auth") !== env.GATEWAY_INTERNAL_SECRET) {
      return new Response("forbidden", { status: 403 });
    }
    const sub = request.headers.get("x-gateway-user") ?? "";
    return handleMcp(request, { sub });
  },
};
