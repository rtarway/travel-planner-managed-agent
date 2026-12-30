import { describe, expect, it } from "vitest";
import { evaluate, visibleTools, approvalKey } from "../src/policy/evaluate.js";
import { basePolicy } from "./helpers.js";

const alice = { sub: "user_alice", roles: ["traveler"], claims: { sub: "user_alice" } };
const agent = { sub: "user_agent", roles: ["travel-agent"], claims: { sub: "user_agent" } };
const nobody = { sub: "user_x", roles: [], claims: { sub: "user_x" } };

describe("evaluate (structural policy, R2)", () => {
  const p = basePolicy();
  it("T5 denies tools not in the policy (default deny)", async () => {
    expect(await evaluate(p, alice, "delete_everything", {})).toMatchObject({ effect: "deny", reason: "tool_not_listed" });
  });
  it("denies disabled tools", async () => {
    expect(await evaluate(p, agent, "cancel_booking", { hold_id: "H1" })).toMatchObject({ effect: "deny", reason: "tool_disabled" });
  });
  it("T6 RBAC: travel-agent cannot hold bookings, no role sees nothing", async () => {
    expect(await evaluate(p, agent, "hold_booking", { traveler_id: "user_agent", amount_usd: 10 })).toMatchObject({ reason: "role_not_allowed" });
    expect(visibleTools(p, nobody).size).toBe(0);
    expect([...visibleTools(p, alice)].sort()).toEqual(["get_hotel_rates", "get_traveler_profile", "hold_booking", "search_flights"]);
  });
  it("T7 ABAC: a traveler can only read their own profile", async () => {
    expect(await evaluate(p, alice, "get_traveler_profile", { traveler_id: "user_alice" })).toMatchObject({ effect: "allow" });
    expect(await evaluate(p, alice, "get_traveler_profile", { traveler_id: "user_bob" })).toMatchObject({ reason: "abac_owner_mismatch" });
  });
  it("T8 HITL threshold: above 500 USD needs approval, at or below is allowed", async () => {
    expect(await evaluate(p, alice, "hold_booking", { item_id: "FL-101", traveler_id: "user_alice", amount_usd: 500 })).toMatchObject({ effect: "allow" });
    const d = await evaluate(p, alice, "hold_booking", { item_id: "FL-101", traveler_id: "user_alice", amount_usd: 742 });
    expect(d).toMatchObject({ effect: "needs_approval" });
  });
  it("rejects non-numeric threshold arguments instead of skipping the check", async () => {
    expect(await evaluate(p, alice, "hold_booking", { traveler_id: "user_alice", amount_usd: "9999" })).toMatchObject({ reason: "bad_arguments" });
  });
  it("subjects map adds roles from policy", async () => {
    const q = { ...p, subjects: { user_x: ["traveler"] } };
    expect(await evaluate(q, nobody, "search_flights", {})).toMatchObject({ effect: "allow" });
  });
  it("approval key ignores argument order", async () => {
    expect(await approvalKey("u", "t", { a: 1, b: 2 })).toBe(await approvalKey("u", "t", { b: 2, a: 1 }));
  });
});

describe("live policy subjects", () => {
  it("maps each WorkOS test user to exactly one known role", async () => {
    const { readFileSync } = await import("node:fs");
    const live = JSON.parse(readFileSync(new URL("../policy/policy.json", import.meta.url), "utf8"));
    const known = new Set(["traveler", "travel-agent", "travel-approver"]);
    for (const [sub, roles] of Object.entries(live.subjects ?? {}) as [string, string[]][]) {
      expect(sub).toMatch(/^user_[0-9A-Z]{26}$/);
      expect(roles.every((r) => known.has(r))).toBe(true);
    }
  });
});
