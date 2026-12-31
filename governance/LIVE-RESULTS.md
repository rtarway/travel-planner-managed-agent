# Live test results (Phase 1)

Gateway `https://travel-gw.rtarway.workers.dev`, policy v2, WorkOS AuthKit staging. Run 2026-12-30 and 2026-12-31
from a Claude Code cloud session with tokens from the WorkOS device flow (no tokens pasted anywhere).

| Test | What happened | Result |
|---|---|---|
| T1 MCP | `initialize` through the gateway returned `travel-ops 0.1.0`; tools/list and tools/call work | Pass |
| T2 OAuth challenge | `/mcp` with no token: 401 + `resource_metadata` pointing at RFC 9728 metadata. Forged HS256 token: 401 `invalid_token` | Pass |
| T3 Real token | Traveler signed in via device flow; token `iss` = AuthKit, `aud` = the gateway's MCP URL (resource indicator), checked against JWKS | Pass |
| T5 Default deny | Unlisted tool → `tool_not_listed`; `resources/list` → -32601 | Pass |
| T6 RBAC | Traveler sees 4 tools (no `cancel_booking`); approver sees none and gets `role_not_allowed` on `search_flights` | Pass |
| T7 ABAC | Own profile allowed; another user's profile → `abac_owner_mismatch` | Pass |
| T8 HITL | $400 hold ran; $742 hold → `approval_required`. Traveler can't list or approve (403). Approver approved; the retry ran once, the next retry needed approval again | Pass after fix (PR 18) |
| T9 Signed policy only | Bundle signed with a random key, opening every tool, rejected; unsigned kill command rejected | Pass (reason code fixed in PR 17) |
| T11 Fail closed | With a valid token but an expired heartbeat, every call → `policy_stale`; a new heartbeat restored service within 30 s | Pass |
| Kill switch | Signed kill on `search_flights` blocked it on the next call; other tools kept working; signed unkill restored it | Pass |
| T12 Limits | Per-user limit 60/hour: call 61 of the hour → `limit_reached` | Pass |
| T4 Decision log | Logged by the gateway (Workers logs); not read from here, since this session has no Cloudflare token | Not checked |
| T13/T14 Egress and key injection | Needs the governed agent session (`scripts/setup-governed-vault.ts`) | Pending |

## Bugs the live tests found

1. Rejection reasons came back as `error`: Durable Object RPC drops the error class. Fixed in PR 17.
2. The approver got 403: `/approvals` read roles only from the token, while the test users' roles come from the
   signed policy's `subjects`. Fixed in PR 18; approvals now also fail closed on stale policy.
3. The first deploy's smoke test hit a 404 while the new Worker was propagating. The smoke test now retries (PR 15).
