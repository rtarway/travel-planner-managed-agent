# Policy governance experiment (Phase 1)

This folder is the experiment from the plan "Agent policy governance and control plane". It puts a policy
gateway (PEP) in front of an OAuth-protected MCP server, and keeps the policy plane (PAP) separate so that
whoever runs the gateway can't change policy.

## What runs where

| Piece | Where | Holds | Can't do |
|---|---|---|---|
| Policy plane (PAP) | GitHub: `policy/policy.json`, workflow `Policy plane`, environment `policy-plane` | The signing seed `PAP_SEED` | Deploy or configure the gateway |
| Gateway (PEP) `travel-gw` | Cloudflare Worker + 2 Durable Objects, deployed by workflow `Deploy gateway`, environment `gateway-prod` | PAP public key (compiled in), Cloudflare token | Create or change policy: it has no write path, only "accept if signed" |
| Runtime state | Durable Object `RuntimeState` behind the gateway | Kill flags, per-user call counters, approvals | Be skipped: read on every call, never cached |
| MCP server `travel-mcp` | Cloudflare Worker, no public URL, reached only by service binding | Mock flights, hotels, profiles, holds | Be called except through the gateway |
| Authorization server | WorkOS AuthKit (free tier) | Users, roles, signing keys for access tokens | |
| Partner API mock `travel-partner` | Cloudflare Worker | `PARTNER_API_KEY` | |

```
Managed Agents session ──(MCP + OAuth token from vault)──▶ travel-gw /mcp
                                                           │ 1. JWT check (WorkOS JWKS: issuer, audience, expiry)
                                                           │ 2. signed policy fresh? (heartbeat ≤ 90 s old) else deny
                                                           │ 3. RBAC / ABAC / threshold (pure function of policy + call)
                                                           │ 4. RuntimeState: kill, approval, limit (every call)
                                                           ▼
                                                      travel-mcp (service binding)
GitHub "Policy plane" ──signed bundle + heartbeat──▶ travel-gw /policy/notify  (accepted only if signed)
                    ──signed kill command────────▶ travel-gw /control/command
```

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
   Create roles `traveler`, `travel-agent`, `travel-approver` and a couple of test users with those roles.
3. **GitHub** → this repo → Settings → Environments:
   - `gateway-prod`: secret `CLOUDFLARE_API_TOKEN`; variables `CLOUDFLARE_ACCOUNT_ID`,
     `CLOUDFLARE_WORKERS_SUBDOMAIN` (just the name, without `.workers.dev`), `AUTH_ISSUER` (the AuthKit domain).
     Optional: secret `PARTNER_API_KEY` (any long random string) for the egress test.
   - `policy-plane`: secret `PAP_SEED` (a random string of 32+ characters, from your password manager);
     variable `GATEWAY_URLS` = `https://travel-gw.<subdomain>.workers.dev`.
4. Run the `Policy plane` workflow with action `pubkey`. Commit the printed key to `policy/pap-public.jwk.json`
   (until then the gateway can't verify anything and fails closed).
5. Run `Deploy gateway`, then `Policy plane` with action `heartbeat`.

## Tests

`npm test` runs the local ones (32 tests). Live tests run once the setup is done.

| Test | What | Where |
|---|---|---|
| T1 | MCP compliance: initialize, tools/list, tools/call through the gateway | local + live (MCP Inspector, then the agent) |
| T2 | 401 with RFC 9728 `resource_metadata` challenge; forged token refused | local + live smoke test |
| T3 | OAuth: agent's vault token accepted; expired token refused; WorkOS refresh | live |
| T4 | Decision log ties user (`sub`), tool, policy version, rule and trace id | local + live (Worker logs) |
| T5 | Unlisted tool denied (default deny) | local |
| T6 | RBAC: role filters tools/list and calls | local + live |
| T7 | ABAC: a traveler can only read or hold for themselves | local + live |
| T8 | HITL: hold over $500 waits for a `travel-approver`, verdict used once | local + live |
| T9 | Policy signed by another key, or tampered, is refused | local + live |
| T10 | Rollback / heartbeat replay refused | local |
| T11 | Heartbeat stops → fail closed within 90 s; fresh pair → recovers | local + live (cancel the heartbeat run) |
| T12 | Per-user hourly limit; state outage fails closed | local + live |
| T13 | Egress: sandbox reaches only allowed hosts | live |
| T14 | Credential injection: partner sees the real key, sandbox only a placeholder | live (partner logs `key_matched`) |

## Residual risks (also in the plan's gap analysis)

- Whoever can deploy gateway **code** can bypass the PEP. Signing stops config tampering, not code tampering.
  Mitigation: deploy only from CI on protected `main`, require review on `governance/src/**` and
  `policy/pap-public.jwk.json` (CODEOWNERS), and in a real setup put the PAP in a separate repo and org.
- Single repo admin today owns both planes. Separation here is by environment and secret, not by person.
- Heartbeat runs on GitHub Actions are for the experiment only; a production PAP is a service.
