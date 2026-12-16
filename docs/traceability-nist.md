# Traceability: agent identity and the human behind each action

How Option 2 in [architecture-options.md](architecture-options.md) lines up with NIST's current work on
AI agent identity, what Managed Agents gives you, the gaps, and the changes that close the gaps.

## What "the NIST standard" is today (December 2026)

There is no final, binding NIST standard for AI agent identity yet. The relevant work is:

- **CAISI AI Agent Standards Initiative** (launched February 17, 2026): standards, protocols and research
  on agent security and identity.
- **NCCoE "Software and AI Agent Identity and Authorization"** project: concept paper February 2026,
  summary of comments September 29, 2026. A draft project description is next, with no date given.
- **"Design Tenets for Agent Identity Management Systems"** (NIST Cybersecurity Insights blog,
  October 27, 2026): ten proposed tenets that will guide NCCoE demonstrations. This is the most specific
  guidance on your question.
- **NIST AI RMF 1.0 and the Generative AI Profile (AI 600-1)**: voluntary risk-management frameworks
  (govern, map, measure, manage), with no agent-specific technical controls.
- **SP 800-53 overlays for AI (COSAiS)**: single-agent and multi-agent overlays are announced but not
  published.

So you can align with the proposed tenets, but you can't be "certified" against them yet.

## Tenet-by-tenet

| NIST tenet (proposed) | What Managed Agents gives you | Gap | What Option 2 adds |
|---|---|---|---|
| 1. Distinct agent identity, bound to an approved configuration | Each agent has an ID and immutable, numbered versions. Each run is a session with its own ID and container. | It's a resource ID, not a cryptographic credential. The agent runs as an Anthropic-managed service account that carries no identifier (`execution_identity`; an AWS IAM role is the other option). Outbound web requests aren't signed with an agent identity. | **Pin the agent version** at session create, so each session is bound to a reviewed configuration. Record `agent_id`, `version` and `environment_id` with every session. |
| 2. Link the agent to the human who started it; narrow authority at each hop | `metadata` on the session (free text). Sub-agents can only narrow web-domain lists, never widen them. | Anthropic doesn't know your end user. The user-profile header is ignored by Managed Agents sessions. The backend calls Anthropic as one service account for all users. | The backend binds the user's verified identity (IdP `sub`) to the session in its own record and in `metadata.user_id`. For actions in outside systems, use **the user's own OAuth token** through a vault MCP credential, so the downstream system sees the human. |
| 3. Least and zero standing privilege | Vault keys never enter the sandbox; they're added at egress, only for the hosts you list. Per-tool allow/deny. Network can be limited. | Vault keys are long-lived. The current environment allows any host. | One vault per user, with narrowly scoped keys. Move to `limited` networking once you know which APIs it needs. |
| 4. Short-lived, revocable authorization | Workload Identity Federation gives the backend short-lived tokens with no stored secret. | Access is checked when a session is created, not on every step. | Keep sessions short-lived. Interrupt and delete a user's sessions when their access is revoked. |
| 5. Human-in-the-loop triggers | `always_ask` per tool; `auto` pauses calls it can't decide. The approval is recorded as an event. | The approval event records allow or deny, not *which person* approved. | The backend sends approvals only from the session's owner, and logs the approver's identity next to the event ID. Use `always_ask` for anything with side effects (bookings, payments). |
| 6. Signed mandates from the task originator | None built in. | | When a trip starts, the backend writes a mandate record (user, scope such as "plan only, no bookings", budget, expiry), signs or hashes it, and passes the text to the session. Store the hash in `metadata`. |
| 7. Separate policy from reasoning | Permission policies, domain lists, networking and budget are enforced by the platform, outside the model. | | Keep rules in config and the backend, not in the prompt. |
| 8. Deterministic final access decisions | `always_allow`, `always_ask`, domain lists, networking and budgets are deterministic. | The `auto` policy is a model-based evaluation, so it's not deterministic. | For tools with real side effects, use `always_ask` plus a rule in the backend instead of `auto`. |
| 9. Continuous monitoring | Console session viewer, per-session usage and cost, OpenTelemetry tracing of turns, model requests and tool calls, and `evaluated_permission` with a reason on each tool call. | | Send traces to Cloud Logging or your SIEM. Alert on denied calls, spend spikes and unusual hosts. |
| 10. Tamper-evident evidence, held independently of the agent | The full event log is stored server-side per session. | It's held by Anthropic in your workspace, and anyone with workspace access can delete it. That isn't independent or tamper-evident. | After each turn, the backend copies the session's events into **append-only storage** you control (a GCS bucket with a locked retention policy, or Azure immutable blobs), hash-chained, along with the user and mandate record. |

## The audit record to keep for every action

The backend writes one line per event into the append-only store. Together, these lines answer "who,
acting for whom, under which configuration and authority, did what":

```
timestamp | user_id (IdP sub) | backend service account (WIF) | session_id
| agent_id + version | environment_id | mandate_hash | event_id | event type
| tool name + input | evaluated_permission + reason | approver_id (if any) | result | prev_hash
```

## Gaps you can't close today

- **No per-agent cryptographic credential** is issued by Anthropic. Agent identity is the agent and
  session IDs plus your own records.
- **The end user isn't known to Anthropic.** All sessions arrive as your service account. Attribution to
  the human lives in your backend's records.
- **Retention conflicts:** deleting a session for a privacy request removes Anthropic's copy, but your
  evidence copy remains. Decide and document your retention rule.

## Changes this implies for the code

1. `sessions.create` pins `agent: {type: "agent", id, version}` instead of "latest", and sets
   `metadata: {user_id, mandate_hash}`.
2. The backend exports `events.list` to append-only storage after each turn.
3. Approvals come only from the session's owner and are logged with their identity.
4. Any future side-effecting tool (bookings, writing to the user's Google Sheet) uses `always_ask` and
   the user's own OAuth credential.

None of this is needed in the single-developer setup that exists today. It belongs in the Option 2
backend.

Sources: NIST Cybersecurity Insights, "Design Tenets for Agent Identity Management Systems" (as
summarized by the Cloud Security Alliance); NCCoE Agentic AI Identity and Authorization project
resource hub (pages.nist.gov/nccoe-ai-identity); Claude Managed Agents documentation.
