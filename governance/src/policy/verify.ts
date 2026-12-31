// Verification only. The PEP holds the PAP's public key; signing code lives in policy/scripts.
import { compactVerify, importJWK, type JWK } from "jose";
import type { Heartbeat, KillCommand, PolicyBundle } from "./types.js";

export const BUNDLE_TYP = "travel-policy+jws";
export const HEARTBEAT_TYP = "travel-heartbeat+jws";
export const COMMAND_TYP = "travel-command+jws";

/** Heartbeats may not claim a validity window longer than this, whatever the PAP signs. */
export const MAX_HEARTBEAT_WINDOW_MS = 120_000;

export class PolicyError extends Error {
  constructor(public code: string, message: string) {
    // The code also goes in the message: Durable Object RPC passes only the message across the boundary.
    super(`[${code}] ${message}`);
  }
}

/** Reads a PolicyError code, also from an error that crossed an RPC boundary as a plain Error. */
export function policyErrorCode(e: unknown): string {
  if (e instanceof PolicyError) return e.code;
  const m = e instanceof Error ? /^\[([a-z_]+)\]/.exec(e.message) : null;
  return m ? m[1] : "error";
}

export async function importPapKey(jwk: JWK | string) {
  const key = typeof jwk === "string" ? (JSON.parse(jwk) as JWK) : jwk;
  if (key.kty !== "OKP" || key.crv !== "Ed25519" || "d" in key) {
    throw new PolicyError("bad_key", "PEP must be given the PAP's Ed25519 public key only");
  }
  return importJWK(key, "EdDSA");
}

async function verifyTyped<T>(jws: string, key: CryptoKey | Uint8Array, typ: string): Promise<T> {
  let result;
  try {
    result = await compactVerify(jws, key, { algorithms: ["EdDSA"] });
  } catch {
    throw new PolicyError("bad_signature", "signature check failed");
  }
  if (result.protectedHeader.typ !== typ) throw new PolicyError("bad_type", `expected ${typ}`);
  try {
    return JSON.parse(new TextDecoder().decode(result.payload)) as T;
  } catch {
    throw new PolicyError("bad_payload", "payload is not JSON");
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function verifyBundle(jws: string, key: CryptoKey | Uint8Array) {
  return verifyTyped<PolicyBundle>(jws, key, BUNDLE_TYP);
}

export function verifyHeartbeat(jws: string, key: CryptoKey | Uint8Array) {
  return verifyTyped<Heartbeat>(jws, key, HEARTBEAT_TYP);
}

export function verifyCommand(jws: string, key: CryptoKey | Uint8Array) {
  return verifyTyped<KillCommand>(jws, key, COMMAND_TYP);
}

export interface ActivePolicy {
  bundleJws: string;
  bundle: PolicyBundle;
  heartbeatJws: string;
  heartbeat: Heartbeat;
}

/**
 * Verifies a bundle + heartbeat pair and that they belong together.
 * Returns the pair if it may replace `current`; throws otherwise.
 */
export async function acceptPair(
  bundleJws: string,
  heartbeatJws: string,
  key: CryptoKey | Uint8Array,
  current: ActivePolicy | null,
  now: number,
): Promise<ActivePolicy> {
  const bundle = await verifyBundle(bundleJws, key);
  const heartbeat = await verifyHeartbeat(heartbeatJws, key);
  if (heartbeat.bundle_version !== bundle.version) throw new PolicyError("mismatch", "heartbeat names another version");
  if (heartbeat.bundle_sha256 !== (await sha256Hex(bundleJws))) throw new PolicyError("mismatch", "heartbeat names another bundle");
  if (current && bundle.version < current.bundle.version) throw new PolicyError("rollback", "older version than the one held");
  if (current && bundle.version === current.bundle.version && Date.parse(heartbeat.valid_until) < Date.parse(current.heartbeat.valid_until)) {
    throw new PolicyError("rollback", "older heartbeat than the one held");
  }
  if (!isFresh(heartbeat, now)) throw new PolicyError("stale", "heartbeat already expired");
  return { bundleJws, bundle, heartbeatJws, heartbeat };
}

/** Fail closed: a heartbeat is usable only inside its signed window, capped at MAX_HEARTBEAT_WINDOW_MS. */
export function isFresh(hb: Heartbeat, now: number): boolean {
  const issued = Date.parse(hb.issued_at);
  const until = Date.parse(hb.valid_until);
  if (!Number.isFinite(issued) || !Number.isFinite(until)) return false;
  if (until - issued > MAX_HEARTBEAT_WINDOW_MS) return false;
  return issued - 5_000 <= now && now < until;
}
