// Creates the vault for the governed travel planner, on your laptop. Run once per test user:
//
//   ant auth login            # or set ANTHROPIC_API_KEY
//   npx tsx scripts/setup-governed-vault.ts
//
// 1. Signs you in to WorkOS AuthKit with the device flow (open the printed link, sign in as the traveler).
// 2. Creates a vault holding that user's token as an mcp_oauth credential for the gateway URL, with a
//    refresh block so Anthropic renews it, and (optional) PARTNER_API_KEY as an environment_variable
//    credential that is only substituted for the partner host.
// 3. Prints VAULT_IDS for `npm run chat`.
// Tokens and the key go straight from WorkOS / your keyboard to Anthropic's vault; nothing is printed or saved.
import Anthropic from "@anthropic-ai/sdk";
import readline from "node:readline";

const AUTHKIT = process.env.AUTH_ISSUER ?? "https://terrific-ruby-86-staging.authkit.app";
const CLIENT_ID = process.env.OAUTH_CLIENT_ID ?? "client_01MB64B8AR33TANT8TWBHE0NEK"; // public client (no secret)
const GATEWAY_MCP = process.env.GATEWAY_MCP_URL ?? "https://travel-gw.rtarway.workers.dev/mcp";
const PARTNER_HOST = process.env.PARTNER_HOST ?? "travel-partner.rtarway.workers.dev";

async function form(url: string, body: Record<string, string>) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function deviceSignIn() {
  const start = await form(`${AUTHKIT}/oauth2/device_authorization`, {
    client_id: CLIENT_ID,
    scope: "openid profile email offline_access",
    resource: GATEWAY_MCP,
  });
  if (start.status !== 200) throw new Error(`device authorization failed: ${JSON.stringify(start.json)}`);
  console.log(`\nOpen ${start.json.verification_uri_complete}\nand sign in as the test user (code ${start.json.user_code}). Use a private window to pick a different user.\n`);
  const until = Date.now() + start.json.expires_in * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, (start.json.interval ?? 5) * 1000));
    const t = await form(`${AUTHKIT}/oauth2/token`, {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: start.json.device_code,
      client_id: CLIENT_ID,
    });
    if (t.status === 200) return t.json as { access_token: string; refresh_token: string; expires_in: number };
    if (!["authorization_pending", "slow_down"].includes(t.json.error)) throw new Error(`sign-in failed: ${t.json.error}`);
  }
  throw new Error("sign-in code expired, run again");
}

function subjectOf(jwt: string): string {
  return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).sub;
}

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    out._writeToOutput = (s: string) => { if (s.includes(question)) process.stdout.write(s); };
    rl.question(question, (a) => { rl.close(); process.stdout.write("\n"); resolve(a.trim()); });
  });
}

const tokens = await deviceSignIn();
const sub = subjectOf(tokens.access_token);
console.log(`Signed in as ${sub}`);

const client = new Anthropic();
const vault = await client.beta.vaults.create({ display_name: `travel-governed ${sub}` });
await client.beta.vaults.credentials.create(vault.id, {
  display_name: "Travel gateway (WorkOS)",
  auth: {
    type: "mcp_oauth",
    mcp_server_url: GATEWAY_MCP,
    access_token: tokens.access_token,
    expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
    refresh: {
      client_id: CLIENT_ID,
      refresh_token: tokens.refresh_token,
      token_endpoint: `${AUTHKIT}/oauth2/token`,
      token_endpoint_auth: { type: "none" },
      resource: GATEWAY_MCP,
    },
  },
});

const partnerKey = await askHidden("PARTNER_API_KEY (same value as the GitHub secret; Enter to skip): ");
if (partnerKey) {
  await client.beta.vaults.credentials.create(vault.id, {
    display_name: "Partner FX API key",
    auth: {
      type: "environment_variable",
      secret_name: "PARTNER_API_KEY",
      secret_value: partnerKey,
      networking: { type: "limited", allowed_hosts: [PARTNER_HOST] },
      injection_location: { header: true, body: false },
    },
  });
}

console.log(`\nVault ready. Chat with:\n  VAULT_IDS=${vault.id} AGENT_ID=<governed agent id> ENVIRONMENT_ID=<governed env id> npm run chat`);
console.log(`Tell the agent your traveler ID: ${sub}`);
