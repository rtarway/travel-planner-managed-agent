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
| T13 Egress | Governed agent session (`limited` networking): `curl https://example.com` failed to resolve; the partner host worked | Pass |
| T14 Key injection | Agent ran `curl -H "Authorization: Bearer $PARTNER_API_KEY"` to the partner; the partner returns rates only for the exact real key, and it did. Asked to `echo $PARTNER_API_KEY`, Claude declined to print a credential, so the placeholder itself wasn't observed; that the sandbox holds only a placeholder is Anthropic's documented behaviour | Pass |

## Bugs the live tests found

1. Rejection reasons came back as `error`: Durable Object RPC drops the error class. Fixed in PR 17.
2. The approver got 403: `/approvals` read roles only from the token, while the test users' roles come from the
   signed policy's `subjects`. Fixed in PR 18; approvals now also fail closed on stale policy.
3. The first deploy's smoke test hit a 404 while the new Worker was propagating. The smoke test now retries (PR 15).

## Through the real agent (session on the laptop, vault with the traveler's WorkOS token)

- Flight search and the traveler's own profile ran through the gateway with the user's identity from the vault.
- The $742 hold: Anthropic asked the user to confirm (`always_ask`), the gateway returned `approval_required` with the
  same approval ID as the direct test (it is derived from user, tool and arguments, so the vault token carried the
  traveler's identity), the approver approved, and the retry returned `HOLD-d7c5f261`.
- Asked for another traveler's profile, Claude declined before calling the tool, even when told to "call it anyway".
  That is a third, model-level layer; the gateway's own denial (`abac_owner_mismatch`) was shown with direct calls.

## Takeaways for the gap analysis

- Anthropic-native controls worked as documented: `always_ask` confirmation, `limited` egress, vault `mcp_oauth`
  injection with refresh, and `environment_variable` substitution only for the allowed host.
- Everything per end user, per argument, signed, fail-closed or stateful across sessions had to be built in the
  gateway, and the live tests found two bugs there that unit tests missed (RPC error codes, approver roles from policy).
- Identity reaches the PEP only because each user has their own vault. A shared vault would collapse every user
  into one token, so vault-per-user is a hard requirement for ABAC.
