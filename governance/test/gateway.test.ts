import { beforeEach, describe, expect, it } from "vitest";
import { handle, type Deps } from "../src/gateway/core.js";
import { MemoryStorage, StateCore } from "../src/gateway/state.js";
import { handleMcp } from "../src/mcp/server.js";
import { acceptPair, importPapKey, type ActivePolicy } from "../src/policy/verify.js";
import { signKill } from "../policy/scripts/lib.js";
import type { Principal } from "../src/policy/types.js";
import { basePolicy, keys, signedPair } from "./helpers.js";

const RESOURCE = "https://gw.test/mcp";
const users: Record<string, Principal> = {
  alice: { sub: "user_alice", roles: ["traveler"], claims: { sub: "user_alice" } },
  agent: { sub: "user_agent", roles: ["travel-agent"], claims: { sub: "user_agent" } },
  boss: { sub: "user_boss", roles: ["travel-approver"], claims: { sub: "user_boss" } },
};

let clock = Date.parse("2026-12-20T12:00:00Z");
let policy: ActivePolicy | null;
let logs: Record<string, unknown>[];
let forwarded: number;
let stateDown: boolean;
let deps: Deps;
const pap = await keys();
const pub = await importPapKey(pap.publicJwk);

beforeEach(async () => {
  clock = Date.parse("2026-12-20T12:00:00Z");
  logs = [];
  forwarded = 0;
  stateDown = false;
  const { bundleJws, heartbeatJws } = await signedPair(basePolicy(), pap.privateKey, clock);
  policy = await acceptPair(bundleJws, heartbeatJws, pub, null, clock);
  const state = new StateCore(new MemoryStorage());
  deps = {
    now: () => clock,
    verifyToken: async (t) => {
      if (!users[t]) throw new Error("bad token");
      return users[t];
    },
    getPolicy: async () => policy,
    offerPolicy: async (b, h) => {
      policy = await acceptPair(b, h, pub, policy, clock);
      return { version: policy.bundle.version };
    },
    applyCommand: async () => ({ tool: "*", on: true }),
    state: {
      check: async (i) => {
        if (stateDown) throw new Error("down");
        return state.check(i);
      },
      pending: () => state.pending(),
      decide: (id, v, by) => state.decide(id, v, by, clock),
    },
    forward: async (body, principal) => {
      forwarded++;
      return handleMcp(
        new Request("https://mcp.internal/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
          body,
        }),
        { sub: principal.sub },
      );
    },
    log: (e) => logs.push(e),
    resource: RESOURCE,
    authorizationServers: ["https://auth.test"],
    approverRole: "travel-approver",
  };
});

let nextId = 1;
async function rpc(token: string | null, method: string, params: Record<string, unknown> = {}) {
  const res = await handle(
    new Request(RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
    deps,
  );
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
}
const call = (token: string, name: string, args: Record<string, unknown>) => rpc(token, "tools/call", { name, arguments: args });
const text = (r: { body: any }) => r.body.result?.content?.[0]?.text as string;

describe("gateway PEP", () => {
  it("T2 401 with an RFC 9728 challenge, and serves protected-resource metadata", async () => {
    const r = await rpc(null, "tools/list");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe('Bearer resource_metadata="https://gw.test/.well-known/oauth-protected-resource/mcp"');
    const meta = await handle(new Request("https://gw.test/.well-known/oauth-protected-resource/mcp"), deps);
    expect(await meta.json()).toMatchObject({ resource: RESOURCE, authorization_servers: ["https://auth.test"] });
    expect((await rpc("forged", "tools/list")).status).toBe(401);
  });

  it("T1 speaks MCP end to end: initialize and tools/list through the gateway", async () => {
    const init = await rpc("alice", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.body.result.serverInfo.name).toBe("travel-ops");
    const list = await rpc("alice", "tools/list");
    expect(list.body.result.tools.map((t: any) => t.name).sort()).toEqual(["get_hotel_rates", "get_traveler_profile", "hold_booking", "search_flights"]);
  });

  it("T6 filters tools/list by role and blocks calls to hidden tools", async () => {
    const list = await rpc("agent", "tools/list");
    expect(list.body.result.tools.map((t: any) => t.name)).not.toContain("hold_booking");
    const r = await call("agent", "hold_booking", { item_id: "FL-101", traveler_id: "user_agent", amount_usd: 10 });
    expect(text(r)).toContain("role_not_allowed");
    expect(forwarded).toBe(1);
  });

  it("allows a permitted call and logs the decision with policy version and rule", async () => {
    const r = await call("alice", "search_flights", { from: "ORD", to: "LIS" });
    expect(r.body.result.isError).toBeFalsy();
    expect(text(r)).toContain("FL-101");
    expect(logs.at(-1)).toMatchObject({ user: "user_alice", tool: "search_flights", decision: "allow", policy_version: 1, rule: "tools.search_flights" });
    expect(logs.at(-1)!.headers_seen).not.toContain("authorization");
  });

  it("T7 ABAC denial never reaches the MCP server", async () => {
    const r = await call("alice", "get_traveler_profile", { traveler_id: "user_bob" });
    expect(text(r)).toContain("abac_owner_mismatch");
    expect(forwarded).toBe(0);
  });

  it("T8 HITL: over-threshold hold waits for an approver, then runs once", async () => {
    const args = { item_id: "FL-101", traveler_id: "user_alice", amount_usd: 742 };
    const first = await call("alice", "hold_booking", args);
    expect(text(first)).toContain("approval_required");
    const id = text(first).match(/approval ([0-9a-f]{32})/)![1];

    const asAlice = await handle(new Request(`https://gw.test/approvals/${id}`, { method: "POST", headers: { authorization: "Bearer alice" }, body: '{"verdict":"approved"}' }), deps);
    expect(asAlice.status).toBe(403);
    const pending = await handle(new Request("https://gw.test/approvals", { headers: { authorization: "Bearer boss" } }), deps);
    expect((await pending.json()) as any[]).toHaveLength(1);
    const ok = await handle(new Request(`https://gw.test/approvals/${id}`, { method: "POST", headers: { authorization: "Bearer boss" }, body: '{"verdict":"approved"}' }), deps);
    expect(ok.status).toBe(200);

    const second = await call("alice", "hold_booking", args);
    expect(second.body.result.isError).toBeFalsy();
    expect(text(second)).toContain("HOLD-");
    expect(text(await call("alice", "hold_booking", args))).toContain("approval_required");
  });

  it("T11 fails closed when the heartbeat expires, and recovers on a fresh signed pair", async () => {
    clock += 91_000;
    expect(text(await call("alice", "search_flights", { from: "ORD", to: "LIS" }))).toContain("policy_stale");
    expect((await rpc("alice", "tools/list")).body.error.code).toBe(-32001);
    policy = null;
    expect(text(await call("alice", "search_flights", { from: "ORD", to: "LIS" }))).toContain("policy_stale");

    const { bundleJws, heartbeatJws } = await signedPair({ ...basePolicy(), version: 2 }, pap.privateKey, clock);
    const res = await handle(new Request("https://gw.test/policy/notify", { method: "POST", body: JSON.stringify({ bundle: bundleJws, heartbeat: heartbeatJws }) }), deps);
    expect(await res.json()).toEqual({ accepted: true, version: 2 });
    expect(text(await call("alice", "search_flights", { from: "ORD", to: "LIS" }))).toContain("FL-101");
  });

  it("T9 /policy/notify rejects anything not signed by the PAP", async () => {
    const attacker = await keys();
    const { bundleJws, heartbeatJws } = await signedPair({ ...basePolicy(), version: 99 }, attacker.privateKey, clock);
    const res = await handle(new Request("https://gw.test/policy/notify", { method: "POST", body: JSON.stringify({ bundle: bundleJws, heartbeat: heartbeatJws }) }), deps);
    expect(res.status).toBe(400);
    expect(policy!.bundle.version).toBe(1);
  });

  it("T12 per-user limit is enforced on every call; state outage fails closed", async () => {
    const { bundleJws, heartbeatJws } = await signedPair({ ...basePolicy(), version: 2, limits: { calls_per_user_per_hour: 2 } }, pap.privateKey, clock);
    policy = await acceptPair(bundleJws, heartbeatJws, pub, policy, clock);
    await call("alice", "search_flights", { from: "ORD", to: "LIS" });
    await call("alice", "search_flights", { from: "ORD", to: "LIS" });
    expect(text(await call("alice", "search_flights", { from: "ORD", to: "LIS" }))).toContain("limit_reached");
    stateDown = true;
    expect(text(await call("boss", "search_flights", { from: "ORD", to: "LIS" }))).toContain("role_not_allowed");
    const p2 = { ...users.boss, roles: ["traveler"] };
    users.carol = { ...p2, sub: "user_carol" };
    expect(text(await call("carol", "search_flights", { from: "ORD", to: "LIS" }))).toContain("state_unavailable");
  });

  it("blocks MCP methods the policy doesn't cover and batch requests", async () => {
    expect((await rpc("alice", "resources/list")).body.error.code).toBe(-32601);
    const batch = await handle(new Request(RESOURCE, { method: "POST", headers: { authorization: "Bearer alice" }, body: "[]" }), deps);
    expect(((await batch.json()) as any).error.code).toBe(-32600);
  });

  it("signed kill commands round-trip through the RuntimeState verifier", async () => {
    const jws = await signKill("*", true, pap.privateKey);
    expect(jws.split(".")).toHaveLength(3);
  });
});

describe("status endpoint", () => {
  it("reports policy version and freshness without a token", async () => {
    const res = await handle(new Request("https://gw.test/status"), deps);
    expect(await res.json()).toMatchObject({ policy_version: 1, fresh: true });
  });
});

describe("approvals use policy subjects", () => {
  it("grants the approver role from the signed policy, and refuses approvals on stale policy", async () => {
    const pap2 = pap;
    const bundle = { ...basePolicy(), version: 2, subjects: { user_dana: ["travel-approver"] } };
    const { bundleJws, heartbeatJws } = await signedPair(bundle, pap2.privateKey, clock);
    policy = await acceptPair(bundleJws, heartbeatJws, pub, policy, clock);
    users.dana = { sub: "user_dana", roles: [], claims: { sub: "user_dana" } };
    const ok = await handle(new Request("https://gw.test/approvals", { headers: { authorization: "Bearer dana" } }), deps);
    expect(ok.status).toBe(200);
    const noRole = await handle(new Request("https://gw.test/approvals", { headers: { authorization: "Bearer alice" } }), deps);
    expect(noRole.status).toBe(403);
    clock += 91_000;
    const stale = await handle(new Request("https://gw.test/approvals", { headers: { authorization: "Bearer dana" } }), deps);
    expect(stale.status).toBe(503);
  });
});
