import { exportJWK, generateKeyPair } from "jose";
import { readFileSync } from "node:fs";
import { signBundle, signHeartbeat } from "../policy/scripts/lib.js";
import type { PolicyBundle } from "../src/policy/types.js";

export function basePolicy(): PolicyBundle {
  // The live policy's rules, with a fixed version and no subject mappings, so tests don't change with each publish.
  const live = JSON.parse(readFileSync(new URL("../policy/policy.json", import.meta.url), "utf8")) as PolicyBundle;
  return { ...live, version: 1, subjects: {} };
}

export async function keys() {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  return { publicKey, privateKey, publicJwk: await exportJWK(publicKey), privateJwk: await exportJWK(privateKey) };
}

export async function signedPair(bundle: PolicyBundle, key: CryptoKey, now = Date.now(), windowMs = 90_000) {
  const bundleJws = await signBundle(bundle, key);
  return { bundleJws, heartbeatJws: await signHeartbeat(bundleJws, bundle.version, key, now, windowMs) };
}
