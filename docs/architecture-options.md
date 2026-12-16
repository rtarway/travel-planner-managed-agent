# Architecture options for serving the travel planner to other people

Managed Agents removes the agent loop, tool execution, sandboxes, conversation storage and context
management from your plate. It does not give your end users a sign-in page or a chat UI: someone has
to authenticate people and decide which sessions each person may reach. That thin layer is what you own.

## Who guarantees what

| Concern | Anthropic | You |
|---|---|---|
| Two sessions never share history, context, files or container | Yes: every session has its own ID, event log, context and container | Don't attach the same memory store, vault or file to two users' sessions |
| User A can't read or write user B's session | No: the API only checks your credential, which is workspace level | Yes: store `user -> session IDs` and check ownership on every request |
| Attributing usage to an end customer | Managed Agents sessions currently **ignore** the user-profile header | Tag sessions with `metadata.user_id`; ask Anthropic's account team before serving the public |
| Data retention | Sessions persist until deleted (not eligible for zero data retention) | Delete sessions and files when a user asks, or on a schedule |

So responses can't get intertwined on Anthropic's side: a client only receives events for the
session ID it streams. Mix-ups can only happen in your backend, if it hands a user the wrong session ID.

## How your backend authenticates to Anthropic (no API key needed)

| Method | Where it fits |
|---|---|
| **Workload Identity Federation** (GA) | Your backend on GCP, Azure, AWS, Kubernetes or GitHub Actions. It exchanges the platform's OIDC token for a short-lived Anthropic token as a **service account** scoped to one workspace. Nothing to store or rotate. Set `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID` and `ANTHROPIC_IDENTITY_TOKEN_FILE`; the SDK's zero-argument client does the rest. |
| **Claude Models on Google Cloud (Anthropic managed)** | Same Anthropic-run API, but reached with Google IAM (`roles/claude.user`) and billed through Google Cloud Marketplace. Supports Managed Agents. Needs a separate Anthropic organization created through Google Cloud. |
| **Claude Platform on AWS** | The same idea with AWS IAM and AWS billing. |
| **Developer API key** | Only where the host has no identity provider. Keep it in a secret manager, never in a browser or app. |
| **CLI sign-in** (`ant auth login`) | Your own computer only. |
| **App Attest** | iOS/macOS apps calling Messages directly. Not for Managed Agents. |
| **Claude Platform OAuth + Linked billing** (beta) | Business customers approve your app with their own Claude organization and pay for their usage. A billing model, not a way to avoid a backend. |

Browsers must never hold an Anthropic credential: the docs say to call the API from your back end.

## Option 1: No hosting at all (you and a few teammates)

Invite people to your Anthropic workspace in the Console. Each person runs `ant auth login`, then
`npm run chat`, or opens a session in the Console's session viewer
(`ant beta:sessions connect <session-id> --web`).

- Hosting: none. Fully hands-off.
- Limit: every user needs a Console account in your organization and sees the workspace's sessions.
  Not for the public.

## Option 2: Thin serverless backend on GCP (recommended for real users)

```
Browser (static chat page)
   |  sign in: Firebase Auth / Identity Platform (Google, email, ...)
   v
Cloud Run service (about 150 lines, scales to zero)
   |  Workload Identity Federation -> Anthropic service account token
   |  Firestore: user_id -> [session_id, title, created_at]
   v
Claude Managed Agents  (agent loop, tools, sandbox, history, compaction)
```

Backend endpoints, each checking that the session belongs to the signed-in user:

| Endpoint | Calls |
|---|---|
| `POST /trips` | `sessions.create` with `metadata.user_id`, a `budget`, async tools, the user's memory store and vault. Saves the ID in Firestore. |
| `GET /trips` | Lists the user's sessions from Firestore. |
| `POST /trips/:id/messages` | `events.send` (`user.message` or `user.tool_confirmation`). |
| `GET /trips/:id/stream` | `events.stream`, forwarded to the browser as server-sent events. |
| `GET /trips/:id/files` | `files.list` / `files.download` for the workbook. |
| `DELETE /trips/:id` | `sessions.delete`, for privacy requests. |

- Hosting: one Cloud Run service, Firestore, Firebase Hosting for the page. No servers to patch,
  near-zero cost when idle. Cloud Run's default timeouts allow long-lived SSE; set the request
  timeout to its maximum and let the browser reconnect.
- Per-user personalization: memory store (preferences), vault (their keys or Google account via an
  MCP server), `agent_with_overrides` (model or tools per plan), `budget` (per plan).
- Azure equivalent: Container Apps + Entra ID sign-in + Cosmos DB, with WIF from the managed identity.

## Option 3: Meet users where they already chat

Same thin backend as Option 2, but the front end is a Slack or Teams bot instead of a web page: each
thread maps to one session. You skip building a UI and sign-in (the chat platform does both), but you
still host the bot endpoint.

## Option 4: Self-hosted Managed Agents (not needed here)

You host the Managed Agents service and sandboxes yourself, for data residency or a different
inference provider. Far more to operate; only worth it under compliance requirements. Access is by
request through Anthropic's account team.

## Recommendation

Start with **Option 1** while you test the agent. When others need it, build **Option 2** on Cloud Run
with Workload Identity Federation: it's the smallest amount of infrastructure that gives you per-user
sign-in, per-user session ownership, and no stored secrets. Before opening it to the public, ask
Anthropic about end-customer attribution for Managed Agents, since sessions don't take the
user-profile header yet.

For agent identity, human attribution and audit (NIST agent identity tenets), see
[traceability-nist.md](traceability-nist.md).

For least-privilege, per-user access to your own MCP servers, see
[least-privilege-mcp.md](least-privilege-mcp.md).
