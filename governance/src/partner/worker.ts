// Partner API mock for the credential-injection test (T13/T14).
// The agent's sandbox calls it with a placeholder; the Managed Agents egress proxy should swap in the real
// key from the vault for allowed hosts only. This Worker reports what it received, never the key itself.
export interface Env {
  PARTNER_API_KEY: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/fx") return Response.json({ error: "not found" }, { status: 404 });

    const auth = request.headers.get("authorization") ?? "";
    const presented = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    const matched = Boolean(env.PARTNER_API_KEY) && presented === env.PARTNER_API_KEY;
    const result = {
      event: "partner_call",
      ts: new Date().toISOString(),
      key_present: presented.length > 0,
      key_matched: matched,
      // Length and a short prefix only, so a placeholder is recognisable without leaking a real key.
      key_shape: matched ? "real" : presented ? `other(len=${presented.length})` : "none",
      key_in_query: [...url.searchParams.keys()].some((k) => /key|token/i.test(k)),
      user_agent: request.headers.get("user-agent"),
    };
    console.log(JSON.stringify(result));

    if (!matched) return Response.json({ error: "unauthorized", ...result }, { status: 401 });
    const base = url.searchParams.get("base") ?? "USD";
    return Response.json({ base, rates: { EUR: 0.93, GBP: 0.79, JPY: 151.2 }, mock: true, key_matched: true });
  },
};
