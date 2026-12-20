// Pure policy decision: same inputs, same answer. No I/O, no clock, no caching.
import type { Decision, PolicyBundle, Principal } from "./types.js";

export function rolesFor(policy: PolicyBundle, principal: Principal): Set<string> {
  return new Set([...principal.roles, ...(policy.subjects?.[principal.sub] ?? [])]);
}

/** Tools this principal may see in tools/list. */
export function visibleTools(policy: PolicyBundle, principal: Principal): Set<string> {
  const roles = rolesFor(policy, principal);
  const out = new Set<string>();
  for (const [name, rule] of Object.entries(policy.tools)) {
    if (rule.enabled && rule.roles.some((r) => roles.has(r))) out.add(name);
  }
  return out;
}

export async function evaluate(
  policy: PolicyBundle,
  principal: Principal,
  tool: string,
  args: Record<string, unknown>,
): Promise<Decision> {
  const rule = policy.tools[tool];
  const id = `tools.${tool}`;
  if (!rule) return { effect: "deny", reason: "tool_not_listed", rule: "default" };
  if (!rule.enabled) return { effect: "deny", reason: "tool_disabled", rule: `${id}.enabled` };

  const roles = rolesFor(policy, principal);
  if (!rule.roles.some((r) => roles.has(r))) {
    return { effect: "deny", reason: "role_not_allowed", rule: `${id}.roles` };
  }

  for (const [i, abac] of (rule.abac ?? []).entries()) {
    const value = args[abac.arg];
    const claim = principal.claims[abac.equals_claim];
    if (typeof value !== "string" || typeof claim !== "string" || value !== claim) {
      return { effect: "deny", reason: "abac_owner_mismatch", rule: `${id}.abac[${i}]` };
    }
  }

  if (rule.approval) {
    const raw = args[rule.approval.arg];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      return { effect: "deny", reason: "bad_arguments", rule: `${id}.approval` };
    }
    if (raw > rule.approval.above) {
      return { effect: "needs_approval", rule: `${id}.approval`, approvalKey: await approvalKey(principal.sub, tool, args) };
    }
  }

  return { effect: "allow", rule: id };
}

/** Same user + tool + arguments = same approval. Arguments are canonicalized (sorted keys). */
export async function approvalKey(sub: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify([sub, tool, sortKeys(args)]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as object).sort().map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}
