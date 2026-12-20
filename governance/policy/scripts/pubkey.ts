// Prints the PAP public key derived from PAP_SEED, and whether it matches the one the gateway is built with.
import { readFileSync } from "node:fs";
import { publicJwkFromSeed } from "./lib.js";

const seed = process.env.PAP_SEED;
if (!seed) throw new Error("PAP_SEED is not set");
const jwk = await publicJwkFromSeed(seed);
console.log(JSON.stringify(jwk));
const pinned = JSON.parse(readFileSync("policy/pap-public.jwk.json", "utf8"));
console.log(pinned.x === jwk.x ? "matches policy/pap-public.jwk.json" : "DOES NOT match policy/pap-public.jwk.json: commit the line above to that file");
