import { describe, expect, it } from "vitest";
import { acceptPair, importPapKey, isFresh } from "../src/policy/verify.js";
import { signBundle, signHeartbeat, signKill } from "../policy/scripts/lib.js";
import { basePolicy, keys, signedPair } from "./helpers.js";

describe("signed policy (R2, R4)", async () => {
  const pap = await keys();
  const attacker = await keys();
  const pub = await importPapKey(pap.publicJwk);
  const now = Date.parse("2026-12-20T12:00:00Z");

  it("refuses a private key as the PEP key", async () => {
    await expect(importPapKey(pap.privateJwk)).rejects.toMatchObject({ code: "bad_key" });
  });
  it("accepts a pair signed by the PAP", async () => {
    const { bundleJws, heartbeatJws } = await signedPair(basePolicy(), pap.privateKey, now);
    expect((await acceptPair(bundleJws, heartbeatJws, pub, null, now)).bundle.version).toBe(1);
  });
  it("T9 rejects policy signed by any other key (a gateway admin can't mint policy)", async () => {
    const { bundleJws, heartbeatJws } = await signedPair(basePolicy(), attacker.privateKey, now);
    await expect(acceptPair(bundleJws, heartbeatJws, pub, null, now)).rejects.toMatchObject({ code: "bad_signature" });
  });
  it("T9 rejects a tampered bundle", async () => {
    const { bundleJws, heartbeatJws } = await signedPair(basePolicy(), pap.privateKey, now);
    const [h, , s] = bundleJws.split(".");
    const evil = Buffer.from(JSON.stringify({ ...basePolicy(), limits: { calls_per_user_per_hour: 1e9 } })).toString("base64url");
    await expect(acceptPair(`${h}.${evil}.${s}`, heartbeatJws, pub, null, now)).rejects.toMatchObject({ code: "bad_signature" });
  });
  it("rejects a heartbeat that vouches for a different bundle", async () => {
    const a = await signedPair(basePolicy(), pap.privateKey, now);
    const other = await signBundle({ ...basePolicy(), issued_at: "2026-12-21T00:00:00Z" }, pap.privateKey);
    await expect(acceptPair(other, a.heartbeatJws, pub, null, now)).rejects.toMatchObject({ code: "mismatch" });
  });
  it("rejects a kill command used as a heartbeat (typ check)", async () => {
    const b = await signBundle(basePolicy(), pap.privateKey);
    await expect(acceptPair(b, await signKill("*", true, pap.privateKey), pub, null, now)).rejects.toMatchObject({ code: "bad_type" });
  });
  it("T10 rejects rollback to an older version", async () => {
    const v2 = await signedPair({ ...basePolicy(), version: 2 }, pap.privateKey, now);
    const held = await acceptPair(v2.bundleJws, v2.heartbeatJws, pub, null, now);
    const v1 = await signedPair(basePolicy(), pap.privateKey, now + 1000);
    await expect(acceptPair(v1.bundleJws, v1.heartbeatJws, pub, held, now + 1000)).rejects.toMatchObject({ code: "rollback" });
  });
  it("T10 rejects replay of an older heartbeat for the same version", async () => {
    const bundleJws = await signBundle(basePolicy(), pap.privateKey);
    const old = await signHeartbeat(bundleJws, 1, pap.privateKey, now);
    const newer = await signHeartbeat(bundleJws, 1, pap.privateKey, now + 30_000);
    const held = await acceptPair(bundleJws, newer, pub, null, now + 30_000);
    await expect(acceptPair(bundleJws, old, pub, held, now + 31_000)).rejects.toMatchObject({ code: "rollback" });
  });
  it("T11 heartbeat freshness: usable inside its window, not after", async () => {
    const { bundleJws, heartbeatJws } = await signedPair(basePolicy(), pap.privateKey, now, 90_000);
    const held = await acceptPair(bundleJws, heartbeatJws, pub, null, now);
    expect(isFresh(held.heartbeat, now + 89_000)).toBe(true);
    expect(isFresh(held.heartbeat, now + 90_000)).toBe(false);
    await expect(acceptPair(bundleJws, heartbeatJws, pub, null, now + 91_000)).rejects.toMatchObject({ code: "stale" });
  });
  it("caps the window: a heartbeat claiming a day of validity is never fresh", () => {
    const hb = { bundle_version: 1, bundle_sha256: "", issued_at: new Date(now).toISOString(), valid_until: new Date(now + 86_400_000).toISOString() };
    expect(isFresh(hb, now + 1000)).toBe(false);
  });
});

describe("seed-derived PAP key", async () => {
  const { keyFromSeed, publicJwkFromSeed } = await import("../policy/scripts/lib.js");
  it("signs with the seed key and verifies with its public key; other seeds fail", async () => {
    const seed = "a".repeat(40);
    const pub = await importPapKey(await publicJwkFromSeed(seed));
    const { bundleJws, heartbeatJws } = await signedPair(basePolicy(), keyFromSeed(seed));
    expect((await acceptPair(bundleJws, heartbeatJws, pub, null, Date.now())).bundle.version).toBe(1);
    const other = await signedPair(basePolicy(), keyFromSeed("b".repeat(40)));
    await expect(acceptPair(other.bundleJws, other.heartbeatJws, pub, null, Date.now())).rejects.toMatchObject({ code: "bad_signature" });
  });
  it("refuses short seeds", () => {
    expect(() => keyFromSeed("short")).toThrow();
  });
});

describe("policyErrorCode", async () => {
  const { PolicyError, policyErrorCode } = await import("../src/policy/verify.js");
  it("reads the code from a PolicyError and from a plain Error carrying its message", () => {
    const e = new PolicyError("bad_signature", "signature check failed");
    expect(policyErrorCode(e)).toBe("bad_signature");
    expect(policyErrorCode(new Error(e.message))).toBe("bad_signature");
    expect(policyErrorCode(new Error("boom"))).toBe("error");
  });
});
