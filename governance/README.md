# Policy governance experiment (Phase 1)

This folder is the experiment from the plan "Agent policy governance and control plane". It puts a policy
gateway (PEP) in front of an OAuth-protected MCP server, and keeps the policy plane (PAP) separate so that
whoever runs the gateway can't change policy.

![Governance architecture: what Anthropic provides and what you bring](../docs/governance-architecture.svg)

## What Anthropic provides vs. what you bring

**Anthropic provides (you configure it, you don't run it):**

| Piece | What it does here | You configure it in |
|---|---|---|
| Agent loop and model | Runs the conversation and picks tools | `agents/travel-planner-governed.md` |
| Container | bash, files, skills. Sees only placeholders for secrets | the environment |
| Egress proxy | Lets the container reach only `allowed_hosts`. Swaps a vault secret into requests to that secret's hosts | `environments/travel-planner-governed.yaml`, the vault |
| MCP proxy | Calls your MCP server URL with the user's OAuth token from the vault, and refreshes it | `mcp_servers` in the agent, the vault |
| Vault | Write-only store for the user's token and the partner key | Console or API |
| Native controls | Tool on/off, `always_ask` on write tools, session budget, interrupt | agent config, session create |

**You bring (Anthropic has no equivalent):**

| Piece | Where | Why you need it |
|---|---|---|
| Policy gateway `travel-gw` (PEP) | Cloudflare Worker | Decides each tool call by end user, role, arguments and amount; fails closed without fresh signed policy |
| Runtime state | Durable Objects inside the gateway | Kill switches, per-user limits, approval verdicts, read on every call |
| MCP server `travel-mcp` | Cloudflare Worker, no public URL | The tools. Reached only through the gateway |
| Authorization server | WorkOS AuthKit | Who the user is and their roles; issues the token the gateway checks |
| Policy plane (PAP) | GitHub: `policy/policy.json` + `Policy plane` workflow | Where policy is reviewed and signed. The gateway can only verify |
| Partner API mock `travel-partner` | Cloudflare Worker | Stands in for an outside API in the credential-injection test |

In a real deployment the gateway, MCP server and identity provider would be your company's own;
Cloudflare and WorkOS are just free stand-ins for this experiment.

## Request flow

1. Claude decides to call `hold_booking` for $742.
2. Anthropic's MCP proxy sends the call to `travel-gw` with the traveler's WorkOS token.
3. The gateway checks the token against WorkOS's keys, checks that its signed policy is fresh, applies
   role, owner and threshold rules, then asks runtime state about kill switches, limits and approvals.
4. Over $500 it answers "approval required". An approver approves through `/approvals`; on retry the
   gateway forwards the call to `travel-mcp` over the service binding.
5. Every decision is logged with user, tool, policy version, rule and trace id.

Separately, anything the agent's container sends out (curl to the partner API) goes through Anthropic's
egress proxy, which enforces `allowed_hosts` and injects `PARTNER_API_KEY`.

## Requirements mapping

- **R2 structural policy, sub-second, fail closed.** A merge to `policy/policy.json` signs the bundle and pushes it
  to every gateway in one request (sub-second). The gateway keeps the last verified bundle plus a signed
  heartbeat that names the bundle's hash and is valid for 90 s (the gateway refuses windows over 120 s). No
  fresh heartbeat, no tool calls. Older versions and older heartbeats are refused (no rollback or replay).
- **R3 runtime stats in the hot path.** Every `tools/call` goes to `RuntimeState` for kill switches, the per-user
  hourly limit and approval verdicts. If that check can't run, the call is denied.
- **R4 the gateway admin can't change policy.** The gateway only verifies Ed25519 signatures (typed JWS:
  `travel-policy+jws`, `travel-heartbeat+jws`, `travel-command+jws`). The public key is compiled into the
  build from `policy/pap-public.jwk.json`, so swapping it is a reviewed code change, not a dashboard edit.
  The private key never exists outside the policy workflow run: it is derived from `PAP_SEED`.

## Changes from the plan

1. **One Cloudflare account, policy plane in GitHub.** The plan had a second Cloudflare account for the PAP.
2. **Push, plus optional pull.** GitHub can't run a server, so the PAP pushes a heartbeat every 30 s while a
   `heartbeat` run of the `Policy plane` workflow is going (up to 340 minutes per run). The gateway's
   60 s alarm re-checks freshness and pulls from `POLICY_URL` when one is set (a real PAP endpoint later).
   Outside a heartbeat run the gateway fails closed, which is the intended behaviour.
3. **WorkOS issues JWTs, the gateway checks them against the JWKS.** No token store or client secret in the
   gateway, so it stays stateless.
4. **Signing key from a seed.** This session can't write GitHub secrets, so the key is derived inside the
   workflow from a long random `PAP_SEED` that you paste into the secret form. Nobody sees the private key.

## Setup (all from a phone browser)

1. **Cloudflare**: sign up (free), pick a `workers.dev` subdomain (Workers & Pages → it asks on first visit),
   then My Profile → API Tokens → Create Token → template "Edit Cloudflare Workers". Note your Account ID
   (Workers & Pages overview, right side).
2. **WorkOS**: sign up (free), enable AuthKit. Note the AuthKit domain (`https://<name>.authkit.app`).
   Turn on CIMD and Dynamic Client Registration (Connect → Configuration), and add the Resource Indicator
   `https://travel-gw.<subdomain>.workers.dev/mcp` as the default. Create test users. Roles are assigned in
   `policy/policy.json` under `subjects` (WorkOS user ID → roles), so role changes are reviewed and signed in the
   policy plane. The gateway also accepts a `roles` claim if you add one with a WorkOS JWT template.
3. **GitHub** → this repo → Settings → Environments:
   - `gateway-prod`: secret `CLOUDFLARE_API_TOKEN`; variables `CLOUDFLARE_ACCOUNT_ID`,
     `CLOUDFLARE_WORKERS_SUBDOMAIN` (just the name, without `.workers.dev`), `AUTH_ISSUER` (the AuthKit domain),
     `AUTH_AUDIENCE` (`https://travel-gw.<subdomain>.workers.dev/mcp`).
     Optional: secret `PARTNER_API_KEY` (any long random string) for the egress test.
   - `policy-plane`: secret `PAP_SEED` (a random string of 32+ characters, from your password manager);
     variable `GATEWAY_URLS` = `https://travel-gw.<subdomain>.workers.dev`.
4. Run the `Policy plane` workflow with action `pubkey`. Commit the printed key to `policy/pap-public.jwk.json`
   (until then the gateway can't verify anything and fails closed).
5. Run `Deploy gateway`, then `Policy plane` with action `heartbeat`.
6. Agent: merging `agents/travel-planner-governed.md` and `environments/travel-planner-governed.yaml` creates them
   through the usual apply workflow (IDs land in `claude-lock.json`). On your laptop, `ant auth login`, then
   `npx tsx scripts/setup-governed-vault.ts` signs a test user in and creates their vault. Start a heartbeat run, then
   `VAULT_IDS=... AGENT_ID=... ENVIRONMENT_ID=... npm run chat`.

Live results: [LIVE-RESULTS.md](LIVE-RESULTS.md).

## Tests

`npm test` runs the local ones (38 tests). Live runs were on 2026-12-30 and 31; details in [LIVE-RESULTS.md](LIVE-RESULTS.md).

| Test | What | Where | Result |
|---|---|---|---|
| T1 | MCP compliance: initialize, tools/list, tools/call through the gateway | local + live (MCP Inspector, then the agent) | Pass |
| T2 | 401 with RFC 9728 `resource_metadata` challenge; forged token refused | local + live smoke test | Pass |
| T3 | OAuth: agent's vault token accepted; expired token refused; WorkOS refresh | live | Pass |
| T4 | Decision log ties user (`sub`), tool, policy version, rule and trace id | local + live (Worker logs) | Local pass; live log not read |
| T5 | Unlisted tool denied (default deny) | local | Pass |
| T6 | RBAC: role filters tools/list and calls | local + live | Pass |
| T7 | ABAC: a traveler can only read or hold for themselves | local + live | Pass |
| T8 | HITL: hold over $500 waits for a `travel-approver`, verdict used once | local + live | Pass after fix (PR 18) |
| T9 | Policy signed by another key, or tampered, is refused | local + live | Pass |
| T10 | Rollback / heartbeat replay refused | local | Local pass |
| T11 | Heartbeat stops → fail closed within 90 s; fresh pair → recovers | local + live (cancel the heartbeat run) | Pass |
| T12 | Per-user hourly limit; state outage fails closed | local + live | Pass |
| T13 | Egress: sandbox reaches only allowed hosts | live | Pass |
| T14 | Credential injection: partner sees the real key, sandbox only a placeholder | live (partner logs `key_matched`) | Pass |

## Residual risks (also in the plan's gap analysis)

- Whoever can deploy gateway **code** can bypass the PEP. Signing stops config tampering, not code tampering.
  Mitigation: deploy only from CI on protected `main`, require review on `governance/src/**` and
  `policy/pap-public.jwk.json` (CODEOWNERS), and in a real setup put the PAP in a separate repo and org.
- Single repo admin today owns both planes. Separation here is by environment and secret, not by person.
- Heartbeat runs on GitHub Actions are for the experiment only; a production PAP is a service.
