// Gateway PEP on Cloudflare Workers.
// - Validates WorkOS AuthKit access tokens (JWT) against the issuer's JWKS. No token store, no client secrets.
// - PolicyStore (Durable Object): holds the last signed bundle + heartbeat it verified. It has no method that
//   accepts unsigned policy. A 60 s alarm re-checks freshness and pulls from POLICY_URL when one is configured.
// - RuntimeState (Durable Object): kill flags, counters and approvals, read on every call (never cached here).
// - Forwards allowed calls to the MCP server Worker through a service binding (no public route).
import { DurableObject } from "cloudflare:workers";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { handle } from "./core.js";
import { StateCore, type Approval, type CheckInput, type CheckResult, type Storage } from "./state.js";
import { acceptPair, importPapKey, isFresh, PolicyError, verifyCommand, type ActivePolicy } from "../policy/verify.js";
import type { Principal } from "../policy/types.js";
// The PAP public key is compiled into the gateway from the repo, not read from Worker settings, so changing
// the trust anchor takes a reviewed code change, not a dashboard edit.
import papPublicJwk from "../../policy/pap-public.jwk.json";

export interface Env {
  POLICY: DurableObjectNamespace<PolicyStore>;
  STATE: DurableObjectNamespace<RuntimeState>;
  MCP: Fetcher;
  /** Optional URL the PolicyStore pulls {bundle, heartbeat} from every 60 s. */
  POLICY_URL?: string;
  /** WorkOS AuthKit issuer, e.g. https://example-123.authkit.app */
  AUTH_ISSUER: string;
  /** Expected `aud` (comma-separated). Empty = audience not checked (see docs: open question on RFC 8707). */
  AUTH_AUDIENCE?: string;
  /** This gateway's public MCP URL, e.g. https://travel-gw.<sub>.workers.dev/mcp */
  RESOURCE_URL: string;
  APPROVER_ROLE?: string;
  GATEWAY_INTERNAL_SECRET: string;
}

const STORAGE_KEY = "active";

export class PolicyStore extends DurableObject<Env> {
  private keyPromise?: Promise<CryptoKey | Uint8Array>;

  private key() {
    this.keyPromise ??= importPapKey(papPublicJwk);
    return this.keyPromise;
  }

  async get(): Promise<ActivePolicy | null> {
    await this.ensureAlarm();
    return (await this.ctx.storage.get<ActivePolicy>(STORAGE_KEY)) ?? null;
  }

  /** The only way policy changes: a bundle + heartbeat pair signed by the PAP. */
  async offer(bundleJws: string, heartbeatJws: string): Promise<{ version: number }> {
    const current = (await this.ctx.storage.get<ActivePolicy>(STORAGE_KEY)) ?? null;
    const next = await acceptPair(bundleJws, heartbeatJws, await this.key(), current, Date.now());
    await this.ctx.storage.put(STORAGE_KEY, next);
    await this.ensureAlarm();
    return { version: next.bundle.version };
  }

  async alarm() {
    const now = Date.now();
    if (this.env.POLICY_URL) {
      try {
        const res = await fetch(this.env.POLICY_URL, { headers: { accept: "application/json" } });
        if (res.ok) {
          const body = (await res.json()) as { bundle?: string; heartbeat?: string };
          if (body.bundle && body.heartbeat) await this.offer(body.bundle, body.heartbeat);
        }
      } catch (e) {
        console.log(JSON.stringify({ event: "policy_pull_failed", code: e instanceof PolicyError ? e.code : "fetch" }));
      }
    }
    const p = await this.ctx.storage.get<ActivePolicy>(STORAGE_KEY);
    console.log(JSON.stringify({ event: "policy_sync_check", version: p?.bundle.version ?? null, fresh: p ? isFresh(p.heartbeat, now) : false }));
    await this.ctx.storage.setAlarm(now + 60_000);
  }

  private async ensureAlarm() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }
}

export class RuntimeState extends DurableObject<Env> {
  private core = new StateCore(this.ctx.storage as unknown as Storage);
  private keyPromise?: Promise<CryptoKey | Uint8Array>;

  check(input: CheckInput): Promise<CheckResult> {
    return this.core.check(input);
  }
  pending(): Promise<Approval[]> {
    return this.core.pending();
  }
  decide(id: string, verdict: "approved" | "denied", by: string): Promise<Approval | null> {
    return this.core.decide(id, verdict, by, Date.now());
  }

  /** Kill switch: accepted only when signed by the PAP, and each nonce once. */
  async command(jws: string): Promise<{ tool: string; on: boolean }> {
    this.keyPromise ??= importPapKey(papPublicJwk);
    const cmd = await verifyCommand(jws, await this.keyPromise);
    if (cmd.type !== "kill" || typeof cmd.tool !== "string" || typeof cmd.on !== "boolean" || !cmd.nonce) {
      throw new PolicyError("bad_payload", "not a kill command");
    }
    const age = Date.now() - Date.parse(cmd.issued_at);
    if (!(age >= -5_000 && age < 10 * 60_000)) throw new PolicyError("stale", "command too old");
    const seen = `nonce:${cmd.nonce}`;
    if (await this.ctx.storage.get(seen)) throw new PolicyError("replay", "command already applied");
    await this.ctx.storage.put(seen, Date.now());
    await this.core.setKill(cmd.tool, cmd.on);
    return { tool: cmd.tool, on: cmd.on };
  }
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
let jwksIssuer = "";

function rolesFrom(payload: JWTPayload): string[] {
  const out = new Set<string>();
  for (const claim of ["role", "roles", "permissions"]) {
    const v = (payload as Record<string, unknown>)[claim];
    if (typeof v === "string") out.add(v);
    if (Array.isArray(v)) for (const r of v) if (typeof r === "string") out.add(r);
  }
  return [...out];
}

async function verifyToken(env: Env, token: string): Promise<Principal> {
  const issuer = env.AUTH_ISSUER.replace(/\/$/, "");
  if (!jwks || jwksIssuer !== issuer) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/oauth2/jwks`));
    jwksIssuer = issuer;
  }
  const audience = env.AUTH_AUDIENCE?.split(",").map((s) => s.trim()).filter(Boolean);
  const { payload } = await jwtVerify(token, jwks, {
    issuer,
    ...(audience?.length ? { audience } : {}),
    algorithms: ["RS256", "ES256", "EdDSA"],
  });
  if (!payload.sub) throw new Error("token has no subject");
  return { sub: payload.sub, roles: rolesFrom(payload), claims: payload as Record<string, unknown> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const policy = env.POLICY.get(env.POLICY.idFromName("global"));
    const state = env.STATE.get(env.STATE.idFromName("global"));
    const issuer = env.AUTH_ISSUER.replace(/\/$/, "");

    return handle(request, {
      now: () => Date.now(),
      verifyToken: (t) => verifyToken(env, t),
      getPolicy: () => policy.get(),
      offerPolicy: (b, h) => policy.offer(b, h),
      applyCommand: (c) => state.command(c),
      state: {
        check: (i) => state.check(i),
        pending: () => state.pending(),
        decide: (id, v, by) => state.decide(id, v, by),
      },
      forward: (body, principal, headers) =>
        env.MCP.fetch("https://mcp.internal/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: headers.get("accept") ?? "application/json, text/event-stream",
            "mcp-protocol-version": headers.get("mcp-protocol-version") ?? "2025-06-18",
            "x-gateway-auth": env.GATEWAY_INTERNAL_SECRET,
            "x-gateway-user": principal.sub,
          },
          body,
        }),
      log: (entry) => console.log(JSON.stringify(entry)),
      resource: env.RESOURCE_URL,
      authorizationServers: [issuer],
      approverRole: env.APPROVER_ROLE ?? "travel-approver",
    });
  },
};
