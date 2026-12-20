// Policy-plane publisher. Commands:
//   publish            sign policy.json + a heartbeat and POST them to every gateway, once
//   heartbeat <mins>   keep re-signing and pushing a heartbeat every 30 s for <mins> minutes
//   kill <tool|*> on|off   sign and send a kill-switch command
// Gateways come from GATEWAY_URLS (comma-separated base URLs). The private key from PAP_PRIVATE_JWK.
import { readFileSync } from "node:fs";
import { lint, privateKey, signBundle, signHeartbeat, signKill } from "./lib.js";
import type { PolicyBundle } from "../../src/policy/types.js";

const gateways: string[] = String(process.env.GATEWAY_URLS ?? "").split(",").map((s: string) => s.trim().replace(/\/$/, "")).filter(Boolean);
if (!gateways.length) throw new Error("GATEWAY_URLS is not set");
const key = await privateKey();
const bundle = JSON.parse(readFileSync(process.env.POLICY_FILE ?? "policy/policy.json", "utf8")) as PolicyBundle;
const errors = lint(bundle);
if (errors.length) throw new Error(errors.join("; "));
const bundleJws = await signBundle(bundle, key);

async function post(path: string, body: unknown) {
  const results = await Promise.all(
    gateways.map(async (g) => {
      const t0 = Date.now();
      try {
        const res = await fetch(`${g}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { gateway: g, status: res.status, ms: Date.now() - t0, body: await res.text() };
      } catch (e) {
        return { gateway: g, status: 0, ms: Date.now() - t0, body: String(e) };
      }
    }),
  );
  for (const r of results) console.log(JSON.stringify(r));
  return results.every((r) => r.status === 200);
}

async function pushHeartbeat() {
  return post("/policy/notify", { bundle: bundleJws, heartbeat: await signHeartbeat(bundleJws, bundle.version, key) });
}

const [cmd, a, b] = process.argv.slice(2);
if (cmd === "publish") {
  if (!(await pushHeartbeat())) process.exit(1);
} else if (cmd === "heartbeat") {
  const until = Date.now() + Number(a ?? 30) * 60_000;
  while (Date.now() < until) {
    await pushHeartbeat();
    await new Promise((r) => setTimeout(r, 30_000));
  }
} else if (cmd === "kill") {
  if (!a || (b !== "on" && b !== "off")) throw new Error("usage: kill <tool|*> on|off");
  if (!(await post("/control/command", { command: await signKill(a, b === "on", key) }))) process.exit(1);
} else {
  throw new Error("usage: sign.ts publish | heartbeat <minutes> | kill <tool|*> on|off");
}
