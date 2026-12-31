// Gateway PEP core: transport-independent so it can be tested without Cloudflare.
// Stateless: policy comes from the policy store (verified, signed), runtime facts from the state service.
// There is no route that writes policy. Kill commands and policy updates are accepted only when signed by the PAP.
import { evaluate, rolesFor, visibleTools } from "../policy/evaluate.js";
import { isFresh, policyErrorCode, type ActivePolicy } from "../policy/verify.js";
import type { Principal } from "../policy/types.js";
import type { Approval, CheckInput, CheckResult } from "./state.js";

export interface Deps {
  now(): number;
  /** Validates the bearer token (signature, issuer, audience, expiry). Throws if invalid. */
  verifyToken(token: string): Promise<Principal>;
  getPolicy(): Promise<ActivePolicy | null>;
  offerPolicy(bundleJws: string, heartbeatJws: string): Promise<{ version: number }>;
  applyCommand(commandJws: string): Promise<{ tool: string; on: boolean }>;
  state: {
    check(input: CheckInput): Promise<CheckResult>;
    pending(): Promise<Approval[]>;
    decide(id: string, verdict: "approved" | "denied", by: string): Promise<Approval | null>;
  };
  /** Sends an allowed JSON-RPC message to the MCP server. */
  forward(body: string, principal: Principal, headers: Headers): Promise<Response>;
  log(entry: Record<string, unknown>): void;
  resource: string; // e.g. https://gw.example.workers.dev/mcp
  authorizationServers: string[];
  approverRole: string;
}

const PASS_THROUGH = new Set(["initialize", "ping", "notifications/initialized", "notifications/cancelled"]);
const HIDDEN_HEADERS = new Set(["authorization", "cookie", "x-gateway-auth"]);

function json(value: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...extra } });
}

function rpcError(id: unknown, code: number, message: string, data?: unknown) {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
}

function toolDenied(id: unknown, reason: string, detail: string) {
  return json({
    jsonrpc: "2.0",
    id,
    result: { isError: true, content: [{ type: "text", text: `Denied by policy (${reason}). ${detail}` }] },
  });
}

export function metadataUrl(resource: string) {
  const u = new URL(resource);
  return `${u.origin}/.well-known/oauth-protected-resource${u.pathname === "/" ? "" : u.pathname}`;
}

async function principalFrom(req: Request, deps: Deps): Promise<Principal | Response> {
  const header = req.headers.get("authorization") ?? "";
  const challenge = `Bearer resource_metadata="${metadataUrl(deps.resource)}"`;
  if (!header.toLowerCase().startsWith("bearer ")) {
    return json({ error: "unauthorized" }, 401, { "www-authenticate": challenge });
  }
  try {
    return await deps.verifyToken(header.slice(7).trim());
  } catch (e) {
    const reason = e instanceof Error ? e.message : "invalid token";
    return json({ error: "invalid_token", error_description: reason }, 401, {
      "www-authenticate": `${challenge}, error="invalid_token"`,
    });
  }
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (req.method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
    return json({
      resource: deps.resource,
      authorization_servers: deps.authorizationServers,
      bearer_methods_supported: ["header"],
      scopes_supported: ["travel.read", "travel.book"],
    });
  }

  if (req.method === "GET" && (path === "/status" || path === "/healthz")) {
    const p = await deps.getPolicy();
    return json({
      policy_version: p?.bundle.version ?? null,
      heartbeat_valid_until: p?.heartbeat.valid_until ?? null,
      fresh: p ? isFresh(p.heartbeat, deps.now()) : false,
    });
  }

  if (req.method === "POST" && path === "/policy/notify") {
    // Anyone may deliver; only a pair signed by the PAP key is accepted. Nothing else can change policy.
    const body = (await req.json().catch(() => null)) as { bundle?: string; heartbeat?: string } | null;
    if (!body?.bundle || !body.heartbeat) return json({ error: "bundle and heartbeat required" }, 400);
    try {
      const r = await deps.offerPolicy(body.bundle, body.heartbeat);
      deps.log({ event: "policy_accepted", version: r.version });
      return json({ accepted: true, version: r.version });
    } catch (e) {
      const code = policyErrorCode(e);
      deps.log({ event: "policy_rejected", code });
      return json({ accepted: false, code }, 400);
    }
  }

  if (req.method === "POST" && path === "/control/command") {
    const body = (await req.json().catch(() => null)) as { command?: string } | null;
    if (!body?.command) return json({ error: "command required" }, 400);
    try {
      const r = await deps.applyCommand(body.command);
      deps.log({ event: "command_applied", ...r });
      return json({ applied: true, ...r });
    } catch (e) {
      const code = policyErrorCode(e);
      deps.log({ event: "command_rejected", code });
      return json({ applied: false, code }, 400);
    }
  }

  if (path === "/approvals" || path.startsWith("/approvals/")) {
    const who = await principalFrom(req, deps);
    if (who instanceof Response) return who;
    // Approver role comes from the token or the signed policy's subjects, so approvals also fail closed on stale policy.
    const current = await deps.getPolicy();
    if (!current || !isFresh(current.heartbeat, deps.now())) return json({ error: "policy_stale" }, 503);
    if (!rolesFor(current.bundle, who).has(deps.approverRole)) return json({ error: "forbidden" }, 403);
    if (req.method === "GET" && path === "/approvals") return json(await deps.state.pending());
    const id = path.slice("/approvals/".length);
    if (req.method === "POST" && id) {
      const body = (await req.json().catch(() => null)) as { verdict?: string } | null;
      if (body?.verdict !== "approved" && body?.verdict !== "denied") return json({ error: "verdict must be approved or denied" }, 400);
      const a = await deps.state.decide(id, body.verdict, who.sub);
      deps.log({ event: "approval_decided", id, verdict: body.verdict, by: who.sub, found: Boolean(a) });
      return a ? json(a) : json({ error: "no pending approval with that id" }, 404);
    }
    return json({ error: "not found" }, 404);
  }

  if (path !== "/mcp") return json({ error: "not found" }, 404);
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, { allow: "POST" });

  const principal = await principalFrom(req, deps);
  if (principal instanceof Response) return principal;

  const raw = await req.text();
  let msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(raw);
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  if (Array.isArray(msg) || typeof msg?.method !== "string") return rpcError(null, -32600, "single JSON-RPC request required");

  const meta = (msg.params?._meta ?? {}) as Record<string, unknown>;
  const base = {
    ts: new Date(deps.now()).toISOString(),
    user: principal.sub,
    method: msg.method,
    traceparent: (meta.traceparent as string | undefined) ?? req.headers.get("traceparent") ?? undefined,
    headers_seen: [...req.headers.keys()].filter((h) => !HIDDEN_HEADERS.has(h)).sort(),
  };

  if (PASS_THROUGH.has(msg.method)) return deps.forward(raw, principal, req.headers);

  if (msg.method !== "tools/list" && msg.method !== "tools/call") {
    deps.log({ ...base, decision: "deny", reason: "method_not_allowed" });
    return rpcError(msg.id, -32601, "method not allowed by gateway policy");
  }

  // Fail closed: no policy, or a heartbeat outside its signed window, means nothing runs.
  const policy = await deps.getPolicy();
  if (!policy || !isFresh(policy.heartbeat, deps.now())) {
    deps.log({ ...base, decision: "deny", reason: "policy_stale", policy_version: policy?.bundle.version ?? null });
    if (msg.method === "tools/call") return toolDenied(msg.id, "policy_stale", "The gateway has no current signed policy.");
    return rpcError(msg.id, -32001, "policy unavailable");
  }
  const version = policy.bundle.version;

  if (msg.method === "tools/list") {
    const upstream = await deps.forward(raw, principal, req.headers);
    const body = (await upstream.json()) as { result?: { tools?: { name: string }[] } };
    const allowed = visibleTools(policy.bundle, principal);
    if (body.result?.tools) body.result.tools = body.result.tools.filter((t) => allowed.has(t.name));
    deps.log({ ...base, decision: "allow", policy_version: version, visible: [...allowed] });
    return json(body, upstream.status);
  }

  const tool = String(msg.params?.name ?? "");
  const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
  const decision = await evaluate(policy.bundle, principal, tool, args);
  const logged = { ...base, tool, policy_version: version, rule: decision.rule };

  if (decision.effect === "deny") {
    deps.log({ ...logged, decision: "deny", reason: decision.reason });
    return toolDenied(msg.id, decision.reason, "");
  }

  let check: CheckResult;
  try {
    check = await deps.state.check({
      user: principal.sub,
      tool,
      args,
      callsPerHour: policy.bundle.limits.calls_per_user_per_hour,
      approvalKey: decision.effect === "needs_approval" ? decision.approvalKey : undefined,
      now: deps.now(),
    });
  } catch {
    deps.log({ ...logged, decision: "deny", reason: "state_unavailable" });
    return toolDenied(msg.id, "state_unavailable", "Runtime checks could not run.");
  }

  if (!check.ok) {
    deps.log({ ...logged, decision: "deny", reason: check.reason, approval_id: check.approvalId });
    if (check.reason === "approval_required") {
      return toolDenied(
        msg.id,
        "approval_required",
        `A person must approve this call first (approval ${check.approvalId}). Tell the user, then retry the same call with the same arguments after it is approved.`,
      );
    }
    return toolDenied(msg.id, check.reason, "");
  }

  deps.log({ ...logged, decision: "allow", calls_this_hour: check.calls });
  return deps.forward(raw, principal, req.headers);
}
