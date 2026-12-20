// Generates the PAP signing key pair. Prints the PUBLIC key to stdout (goes in the gateway config)
// and writes the private key to the file given as the first argument (goes into a GitHub secret).
import { exportJWK, generateKeyPair } from "jose";
import { writeFileSync } from "node:fs";

const out = process.argv[2];
if (!out) throw new Error("usage: keygen <private-key-output-file>");
const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
const pub = await exportJWK(publicKey);
const priv = await exportJWK(privateKey);
writeFileSync(out, JSON.stringify(priv), { mode: 0o600 });
console.log(JSON.stringify(pub));
