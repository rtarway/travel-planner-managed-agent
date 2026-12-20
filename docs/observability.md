# Observability and telemetry

How to see what the travel planner does on Anthropic's side, how to send it to an observability tool with
OpenTelemetry (OTel), and what an enterprise architect still has to build. Tested on December 18, 2026 with
Langfuse Cloud.

Sources: [Inspect sessions and track usage](https://platform.claude.com/docs/en/managed-agents/session-observability),
[OpenTelemetry overview](https://platform.claude.com/docs/en/manage-claude/opentelemetry),
[API tracing](https://platform.claude.com/docs/en/manage-claude/opentelemetry/api),
[SDK tracing](https://platform.claude.com/docs/en/manage-claude/opentelemetry/sdk),
[span reference](https://platform.claude.com/docs/en/api/opentelemetry/spans).

## What Anthropic gives you

| Capability | Setup | What it shows |
|---|---|---|
| **Console session viewer** ([Sessions](https://platform.claude.com/sessions)) | None (Developer or Admin role) | Every session with status, agent, tokens, cost and creator. Per session: timeline, transcript (thinking, tool calls with inputs and results), raw events as JSON, tool call counts, failures and median duration, files in `/mnt/session/outputs`, cost against the session budget. |
| **`ant` CLI** | None | `ant beta:sessions list`, `ant beta:sessions retrieve --session-id ...` (status and usage), `ant beta:sessions:events stream --session-id ...` (live events), `ant beta:sessions connect ...` (follow a session or open the viewer). |
| **Session `usage` and the `session.usage` event** | None | Cumulative input, output and cache tokens, `active_seconds` (runtime billing), `list_cost`, web search count. Emitted on the stream before each idle. |
| **Usage and Cost pages / Usage and Cost Analytics API** | None (API needs admin credentials) | Org totals, group by agent, session, workspace or account. Counts everything, including requests without spans, usually within 4 hours. |
| **API tracing (OTel)** | Add a destination in the Console (Admin role) | Spans Anthropic emits for every Sessions API request, agent turn, model request, server tool and MCP tool call, compaction and outcome evaluation. |
| **SDK tracing (OTel)** | Register a tracer provider in your code | Client spans from your app (`chat.ts` or a backend): each SDK request, your custom tools, and the `traceparent` that joins your spans to Anthropic's. |

## Set up API tracing (what we did)

1. Create an account on an OTLP backend. Free tiers are enough to experiment:
   [Langfuse](https://langfuse.com/pricing) (LLM-focused trace tree, about 4 MB per trace),
   [Grafana Cloud](https://grafana.com/products/cloud/free-tier/), [Honeycomb](https://honeycomb.io/pricing)
   (about 50 KB per trace, so metadata only). Check current limits on each pricing page.
2. In Langfuse, create a project and copy its public and secret keys.
3. In the Console, open [Settings → OpenTelemetry](https://platform.claude.com/settings/opentelemetry) →
   **Add destination**, choose the provider (Langfuse), pick the region you signed up in, and paste the keys into
   the form. Keys go only into the form, never into chat, Git or tickets.
4. **Span content:** start with **Metadata only** (IDs, timing, status, tokens, tool names). **Full content**
   adds prompts, replies, tool arguments and results, which then live at the provider under its retention rules.
5. **Workspaces:** select the workspace the agent runs in.
6. Save, click **Send test**, then run `npm run chat`. Spans arrive within about a minute with
   `service.name = claude-platform`.

The same destination can be created with the Admin API or `ant organization:telemetry-destinations create`
after `ant auth login --admin`. Use that to keep destinations as code.

### Endpoint requirements

- OTLP/HTTP with protobuf, at a public **HTTPS URL on port 443** with a hostname (no IP). Anthropic pushes to it,
  so a collector on a laptop needs a tunnel or a public gateway.
- Respond within 5 seconds (TLS handshake and headers), 10 seconds total.
- Authenticate deliveries with a request header, not an IP allowlist.
- No redirects: a `3xx` disables the destination, and so do 24 hours of failed deliveries. Spans are dropped
  while it's disabled.
- Up to 10 destinations per organization, 20 headers per destination.

## Reading a session's trace

```
anthropic.sessions.create                     (your request)
anthropic.sessions.events.send                (a user.message)
└─ anthropic.session.turn                     (one agent turn: gen_ai.agent.id, gen_ai.agent.name)
   ├─ anthropic.model_request                 (tokens, model, latency)
   ├─ anthropic.tool_use web_search           (gen_ai.tool.call.arguments, anthropic.tool_result.content*)
   ├─ anthropic.tool_use web_fetch
   ├─ anthropic.tool_use bash                 (the xlsx skill building the workbook)
   ├─ anthropic.compaction                    (when long history is condensed)
   └─ anthropic.model_request
```
\* content attributes only with Full content.

- **Group by `anthropic.session.id`** to see a whole session. A session's spans can be in several traces.
- **Group by `gen_ai.conversation.id`** for one thread, sorted by start time, to read it like a transcript.
- **Count tokens once** by summing `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` on
  `anthropic.model_request`, `anthropic.compaction` and `anthropic.session.outcome_evaluation` spans only.
  Input already includes cache reads and writes.
- Deduplicate by trace ID and span ID, because delivery is at least once.
- Every span has `anthropic.organization.id` and `anthropic.workspace.id`.

## Joining your own traces to Anthropic's

`chat.ts` doesn't emit spans today, so Anthropic's spans start their own traces. With a backend
([architecture option 2](architecture-options.md)) you'd want one trace per user request:

1. Set up [SDK tracing](https://platform.claude.com/docs/en/manage-claude/opentelemetry/sdk) and call the SDK
   inside your own request span. The SDK sends `traceparent`, so Anthropic's turn spans become children of yours.
2. Send `user.id` as W3C baggage with an **opaque ID** (Anthropic drops any value that contains an email address).
   It lands on the API spans and on turns where every message has the same ID.
3. Your MCP servers receive the `traceparent` in `params._meta` of `tools/call`, so their spans nest under the
   agent's tool call ([least-privilege MCP design](least-privilege-mcp.md)).
4. A `traceparent` with the sampled flag off makes Anthropic skip that request's spans. Use this for sampling,
   and remember it also hides those requests from tracing.

## Gaps an enterprise architect has to close

Telemetry from Anthropic answers "what did the agent do, how long did it take, what did it cost". It isn't a
complete audit, monitoring or governance system. These are the gaps, with the usual fix.

| # | Gap | Why it matters | What to build |
|---|---|---|---|
| 1 | **Spans are best effort** (at least once, can be lost, not resent after a destination is disabled) | Traces can't be the system of record for audit or billing. | Treat traces as diagnostics. Keep the audit record from the session event history (`events.list`, durable until you delete the session) and reconcile cost with the Usage and Cost Analytics API. |
| 2 | **Traces only**: no metrics or logs signals, no alerting | No SLO dashboards or pages out of the box. | Derive metrics from spans in the backend (span metrics, for example in Grafana or Datadog): turn latency, error rate, tool failure rate, tokens and cost per session. Alert on `session.error`, budget pauses and destination health. |
| 3 | **End-user identity is opt-in** | Spans name the workspace and agent, not the person. A CLI client signs in as the developer. | A backend that authenticates users and sends an opaque `user.id` in baggage. Keep the `user.id` → person mapping in your own system ([NIST traceability](traceability-nist.md)). |
| 4 | **Agent version isn't a span attribute** (only `gen_ai.agent.id` and name) | You can't tell from a trace which prompt version produced an answer. | Record the session's agent version when you create it (the session object pins it) and add it to your own span or a session metadata store. Join on `anthropic.session.id`. |
| 5 | **Full content sends conversations to a third party** | PII, travel details and documents leave Anthropic and live under the vendor's retention, region and access rules. | Default to Metadata only. If you need content, route through your own OTel Collector (behind your gateway) that redacts, then forwards. Check residency, retention and DPA with the vendor. |
| 6 | **Data retention on Anthropic's side** | Managed Agents isn't eligible for zero data retention or HIPAA. Sessions persist until deleted. Organizations with HIPAA or FERPA terms only get metadata spans. | A retention job that deletes sessions after your policy period, a data classification decision on what may go into the agent, and a separate design for regulated data. |
| 7 | **Destination management is org-level and admin-only** | One misconfigured destination affects every selected workspace. Rotating header credentials needs an admin sign-in or an `org:admin` token (Console API keys can only view and test). | Manage destinations as code with the Admin API under WIF, scope them per workspace, rotate vendor keys on a schedule, and alert when the Delivery state is Failing or Disabled. |
| 8 | **Public push endpoint** | Anthropic must reach your collector over the internet on port 443. | A hardened ingress (gateway or managed collector) with header auth, rate limits and size limits. |
| 9 | **Config and admin changes aren't in traces** | Who changed the prompt, a vault or a destination is invisible in OTel. | Git history plus CI logs for agent changes (WIF ties each apply to the repo and run), and the Console's own records for admin actions. Forward both to your SIEM. |
| 10 | **No sandbox host telemetry** | You see tool calls and results, not process, file or network egress logs inside the container. | Restrict egress (`networking: limited` with `allowed_hosts`), keep secrets in vaults, and alert on unexpected `web_fetch` domains or `bash` patterns from tool spans. |
| 11 | **Cost is list price** | `list_cost` and budgets use public rates, not your negotiated invoice. | Chargeback from the Usage and Cost Analytics API (by workspace, agent, account), with a workspace per team or product. Use session budgets as guardrails, not accounting. |
| 12 | **No quality signal** | Traces show what happened, not whether the plan was good. | An eval pipeline: score sampled traces (Langfuse scores, Braintrust), collect user feedback, and gate prompt changes on evals in CI. |
| 13 | **Security detection** | Prompt injection or tool misuse looks like normal tool calls. | Rules in your SIEM over tool spans (new domains, unusual argument patterns, approval denials), plus the `always_ask` policy for risky tools. |

### Suggested target setup

```
Users ──▶ Your backend (auth, user.id, SDK tracing) ──▶ Anthropic Managed Agents
                 │                                           │ API spans (OTLP/HTTPS)
                 ▼                                           ▼
          Your OTel Collector (redact, sample, route) ◀──────┘
                 │
     ┌───────────┼──────────────────┬───────────────────┐
     ▼           ▼                  ▼                   ▼
 APM / traces  LLM observability   SIEM (security,     Data warehouse
 (latency,     (Langfuse: content, audit, alerts)      (cost, usage API
 errors)       evals, scores)                          reconciliation)
```
