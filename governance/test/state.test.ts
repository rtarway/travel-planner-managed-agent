import { describe, expect, it } from "vitest";
import { MemoryStorage, StateCore } from "../src/gateway/state.js";

const now = Date.parse("2026-12-20T12:00:00Z");
const input = (over: object = {}) => ({ user: "u1", tool: "search_flights", args: {}, callsPerHour: 3, now, ...over });

describe("runtime state (R3)", () => {
  it("T12 counts every call and stops at the limit", async () => {
    const s = new StateCore(new MemoryStorage());
    for (let i = 1; i <= 3; i++) expect(await s.check(input())).toEqual({ ok: true, calls: i });
    expect(await s.check(input())).toEqual({ ok: false, reason: "limit_reached" });
    expect(await s.check(input({ user: "u2" }))).toEqual({ ok: true, calls: 1 });
    expect(await s.check(input({ now: now + 3_600_000 }))).toEqual({ ok: true, calls: 1 });
  });
  it("kill switch blocks one tool or all tools, on the next call", async () => {
    const s = new StateCore(new MemoryStorage());
    await s.setKill("hold_booking", true);
    expect(await s.check(input({ tool: "hold_booking" }))).toMatchObject({ reason: "killed" });
    expect(await s.check(input())).toMatchObject({ ok: true });
    await s.setKill("*", true);
    expect(await s.check(input())).toMatchObject({ reason: "killed" });
    await s.setKill("*", false);
    await s.setKill("hold_booking", false);
    expect(await s.check(input({ tool: "hold_booking" }))).toMatchObject({ ok: true });
  });
  it("T8 approvals: pending until decided, a verdict is used once", async () => {
    const s = new StateCore(new MemoryStorage());
    const call = input({ tool: "hold_booking", approvalKey: "k1" });
    expect(await s.check(call)).toEqual({ ok: false, reason: "approval_required", approvalId: "k1" });
    expect(await s.check(call)).toMatchObject({ reason: "approval_required" });
    expect((await s.pending()).map((a) => a.id)).toEqual(["k1"]);
    expect(await s.decide("k1", "approved", "approver", now)).toMatchObject({ status: "approved", decided_by: "approver" });
    expect(await s.decide("k1", "denied", "approver", now)).toBeNull();
    expect(await s.check(call)).toMatchObject({ ok: true });
    expect(await s.check(call)).toMatchObject({ reason: "approval_required" });
    await s.decide("k1", "denied", "approver", now);
    expect(await s.check(call)).toMatchObject({ reason: "approval_denied" });
  });
});
