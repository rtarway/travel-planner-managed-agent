// Policy-plane (PAP) helpers. Runs only in the policy plane (GitHub Actions), never in the gateway.
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { CompactSign, exportJWK, importJWK, type JWK } from "jose";
import { BUNDLE_TYP, COMMAND_TYP, HEARTBEAT_TYP, MAX_HEARTBEAT_WINDOW_MS, sha256Hex } from "../../src/policy/verify.js";
import type { Heartbeat, KillCommand, PolicyBundle } from "../../src/policy/types.js";

/**
 * The PAP signing key. In GitHub Actions it is derived from the PAP_SEED secret (a long random string the
 * policy owner pastes into the secret form), so the private key is never written down or seen by anyone.
 * PAP_PRIVATE_JWK is accepted for local use.
 */
export async function privateKey(jwkJson = process.env.PAP_PRIVATE_JWK, seed = process.env.PAP_SEED) {
  if (!jwkJson && seed) return keyFromSeed(seed);
  if (!jwkJson) throw new Error("set PAP_SEED (or PAP_PRIVATE_JWK)");
  const jwk = JSON.parse(jwkJson) as JWK;
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.d) throw new Error("PAP_PRIVATE_JWK must be an Ed25519 private JWK");
  return importJWK(jwk, "EdDSA");
}

async function sign(payload: unknown, typ: string, key: CryptoKey | Uint8Array) {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(payload)))
    .setProtectedHeader({ alg: "EdDSA", typ })
    .sign(key);
}

export function signBundle(bundle: PolicyBundle, key: CryptoKey | Uint8Array) {
  return sign(bundle, BUNDLE_TYP, key);
}

export async function signHeartbeat(bundleJws: string, version: number, key: CryptoKey | Uint8Array, now = Date.now(), windowMs = 90_000) {
  if (windowMs > MAX_HEARTBEAT_WINDOW_MS) throw new Error("window longer than the gateway accepts");
  const hb: Heartbeat = {
    bundle_version: version,
    bundle_sha256: await sha256Hex(bundleJws),
    issued_at: new Date(now).toISOString(),
    valid_until: new Date(now + windowMs).toISOString(),
  };
  return sign(hb, HEARTBEAT_TYP, key);
}

export function signKill(tool: string, on: boolean, key: CryptoKey | Uint8Array, now = Date.now()) {
  const cmd: KillCommand = { type: "kill", tool, on, issued_at: new Date(now).toISOString(), nonce: crypto.randomUUID() };
  return sign(cmd, COMMAND_TYP, key);
}

/** Structural checks the PAP runs before signing (the gateway trusts a signed bundle's shape). */
export function lint(bundle: PolicyBundle): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(bundle.version) || bundle.version < 1) errors.push("version must be a positive integer");
  if (bundle.default !== "deny") errors.push('default must be "deny"');
  if (!(bundle.limits?.calls_per_user_per_hour > 0)) errors.push("limits.calls_per_user_per_hour must be > 0");
  for (const [name, rule] of Object.entries(bundle.tools ?? {})) {
    if (typeof rule.enabled !== "boolean") errors.push(`${name}: enabled must be boolean`);
    if (!Array.isArray(rule.roles)) errors.push(`${name}: roles must be a list`);
    if (rule.roles?.includes("*")) errors.push(`${name}: wildcard roles are not allowed`);
    if (rule.approval && !(typeof rule.approval.above === "number" && rule.approval.arg)) errors.push(`${name}: bad approval rule`);
    for (const a of rule.abac ?? []) if (!a.arg || !a.equals_claim) errors.push(`${name}: bad abac rule`);
  }
  return errors;
}

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function nodeKeyFromSeed(seed: string) {
  if (seed.length < 32) throw new Error("PAP_SEED must be at least 32 characters");
  const raw = createHash("sha256").update(`travel-pap-v1:${seed}`).digest();
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" });
}

export function keyFromSeed(seed: string) {
  return nodeKeyFromSeed(seed) as unknown as CryptoKey;
}

/** Public JWK for the seed: safe to print and commit. */
export async function publicJwkFromSeed(seed: string): Promise<JWK> {
  const { kty, crv, x } = await exportJWK(createPublicKey(nodeKeyFromSeed(seed)));
  return { kty, crv, x };
}
