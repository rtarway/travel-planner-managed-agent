# Travel planner (Claude Managed Agent)

A chat agent that plans a whole vacation: destination ideas, when to leave home, flights, hotels,
restaurants and a day-by-day plan checked against weather and closures. It delivers the final
plan as an Excel workbook.

```
agents/travel-planner.md          agent config (frontmatter) + system prompt (body)
environments/travel-planner.yaml  the hosted container it runs in
src/chat.ts                       terminal chat client (TypeScript)
vaults/travel-planner.yaml        (optional) holds API keys / MCP credentials you add later
claude-lock.json                  written by `ant apply`; holds the IDs. Keep it next to these files.
```

![Architecture: what runs on your computer, in Anthropic's cloud, and on the public internet](docs/architecture.svg)

Only `chat.ts` runs on your computer while you chat. The agent loop, web search and fetch, the sandbox
that builds the workbook, and your vault keys all live in Anthropic's cloud. Dashed boxes are optional
services you can add later.

## What you write vs. what Anthropic runs

With Managed Agents you don't write an agent loop. The repo holds about 270 lines, and most of it
is configuration and the prompt.

| You supply | File | What it is |
|---|---|---|
| Agent definition | `agents/travel-planner.md` | YAML config (model, tools, skills) plus the system prompt. Declarative, no code. |
| Environment | `environments/travel-planner.yaml` | Container type and network access. 7 lines. |
| Client | `src/chat.ts` | About 190 lines: start or resume a session, send what the user types, read the event stream (reconnecting if it drops), answer tool approvals, download the workbook. |
| Credentials (later) | vault | API keys and MCP tokens, stored by Anthropic. |
| Custom tools (none here) | your code | Only if the agent must call your own systems. You'd write the handler, and the client runs it when the agent asks. |

**Anthropic runs (you write none of this):**

- **The agent loop:** calling the model, running the tools it picks, feeding results back, and repeating until it has an answer or needs the user.
- **Tool execution:** the sandbox container (bash, files), web search and fetch, the xlsx skill.
- **Conversation state:** the full history lives in the session on Anthropic's side. The client keeps no message list, which is why `SESSION_ID=... npm run chat` resumes a trip.
- **Context management:** prompt caching of the repeated history, and automatic compaction (condensing older history) when a long session nears the context limit. You don't truncate or summarize anything.
- **Safety and limits:** checking each tool call under the `auto` permission policy, enforcing the session's spend cap, and putting vault keys into outgoing requests so the sandbox never sees them.

**What you can still tune:** the system prompt (the biggest lever on quality), which tools and skills
are on, `max_content_tokens` on web fetch (set to 50,000 here, so one large page can't flood the
context), the model, and the per-session budget.

## How it works under the hood

### 1. What `ant apply` does

`ant apply` reads the agent and environment files, compares them with the IDs in
`claude-lock.json`, and calls the Managed Agents API:

- **First run:** `POST /v1/agents` and `POST /v1/environments` create the two resources in your
  Anthropic workspace. Their IDs are written to `claude-lock.json`.
- **Later runs:** if the agent file changed, it updates the agent, which creates a new **immutable
  version** (1, 2, 3...). Old versions are kept, and sessions already running stay on the version
  they started with.

On Anthropic's side this only **stores configuration**: the prompt, model, tool settings and
container template. No container starts, no model runs, and nothing is billed until a session starts.
Agents and environments belong to your workspace, so only API keys or sign-ins for that workspace can
use them.

### 2. What happens when a session starts

1. **`sessions.create`** (in `chat.ts`) names the agent, the environment, and any vaults. Anthropic
   resolves the agent to its latest version (or one you pin), checks the settings, and returns a
   session ID (`sesn_...`). The session gets its own isolated container from the environment template,
   with its own files and network rules.
2. **You send a message** (`user.message` event). Each event is stored in the session's event log.
3. **Anthropic's orchestration layer runs the agent loop.** It builds the model's context (system
   prompt, skill descriptions, the session's history), calls Claude, and runs each tool call the
   model makes: shell and file tools in the container, web search and fetch on Anthropic's servers.
   It records each call and result as events, then calls Claude again, until Claude replies or needs
   you. The loop runs in Anthropic's cloud, not in the container and not on your computer.
4. **Events stream back** to `chat.ts` over server-sent events. When the turn ends, the session
   goes `idle` and waits for the next message. The container and history stay, so you can resume
   later with `SESSION_ID`.
5. **Context upkeep happens on their side:** the repeated history is prompt-cached, and older history
   is compacted when the session nears the context limit.

Billing is model tokens plus session runtime, capped here by the session `budget`.

### 3. Can I give `chat.ts` to other people?

Not as it is, to people outside your workspace. `chat.ts` calls the API with whatever Anthropic
credential is on the machine, and the agent and environment IDs only work in your workspace.
**Never ship your API key inside the client.**

- **Teammates in your Anthropic organization:** give them access to the workspace in the Console.
  They run `ant auth login` and use the same `AGENT_ID` and `ENVIRONMENT_ID`.
- **Anyone else:** run a small backend you host. It holds your API key, signs your users in,
  creates and streams sessions for them, and relays events. The logic in `chat.ts` moves there, and
  users get a web or mobile chat page. The agent and environment stay the same.

**What each user can personalize** (all set when their session is created):

| Setting | How | Example |
|---|---|---|
| Preferences that persist across trips | a memory store per user, attached as a resource | home airport, dietary needs, loyalty programs, past trips |
| Their own API keys or accounts | a vault per user (`vault_ids`) | their SerpApi key, their Google account through a Sheets MCP server |
| Context for this trip | `initial_events`, or a `system.message` event between turns | "Home: Austin, currency USD, prefers aisle seats" |
| Model, prompt, tools or skills | `agent` as `agent_with_overrides` (this session only) | a cheaper model for a free tier, no web fetch |
| Spend | `budget` | $2 cap for a free tier |
| Labels for your own tracking | `title`, `metadata` | `{"user_id": "u_123"}` |

### 4. How sessions stay separate

- **Each session is its own object:** its own ID, event log, conversation history, context window,
  and container. The agent loop for a session only reads that session's events, so two sessions
  never see each other's messages or files, even for the same user and the same agent.
- **A client only gets the events for the session ID it streams.** `chat.ts` streams one session.
- **Nothing is shared unless you attach it:** the same memory store, vault or file on two sessions
  is the only way they share anything.
- **Same user, several trips:** create one session per trip, store the IDs, and resume one by ID.
- **Many users: access control is your job.** Anthropic checks the API key, which is workspace
  level, not who your end users are. Your backend must keep a user-to-session mapping and only stream
  or send to sessions that belong to the signed-in user. `metadata.user_id` on each session helps you
  audit that.

For serving the agent to other people (auth options, a thin backend on GCP, how sessions stay
separate per user), see [docs/architecture-options.md](docs/architecture-options.md).

CI/CD: pull requests print an `ant apply` plan, and merges to `main` apply it through GitHub Actions
with Workload Identity Federation. See [docs/cicd.md](docs/cicd.md).

## 1. Sign in

```sh
ant auth login        # browser sign-in to a Claude Console account; or export ANTHROPIC_API_KEY
```

You need the `ant` CLI 2.18.0 or later (`ant --version`). Install: `brew install anthropics/tap/ant`,
or a release from https://github.com/anthropics/anthropic-cli/releases.

If you run these from Claude Code and it warns that its own `/login` is expiring or has ended, run
`/login` first. Otherwise Claude Code can switch to this Console sign-in, which bills the
conversation to the Console organization.

## 2. Create the agent and environment (once)

From this folder:

```sh
ant apply --dry-run -v agents/travel-planner.md environments/travel-planner.yaml   # shows the plan, changes nothing
ant apply agents/travel-planner.md environments/travel-planner.yaml                # asks, then creates
```

Run the second command again after any edit to these files: the agent gets a new version.

Copy the IDs out of `claude-lock.json`:

```sh
export AGENT_ID=$(jq -r '.resources["./agents/travel-planner.md"].id' claude-lock.json)
export ENVIRONMENT_ID=$(jq -r '.resources["./environments/travel-planner.yaml"].id' claude-lock.json)
```

## 3. Chat with it

```sh
npm install
npm run chat
```

- Type at any time, even while it's researching. It asks follow-up questions when it needs them.
- If it asks to run a tool, your next line (`y` or `n`) answers that.
- The workbook lands in `./outputs/` when it's done.
- The client prints a Console link where you can watch every search and tool call live.
- Resume a conversation later with `SESSION_ID=sesn_... npm run chat`.
- Each new session has a $5 spend cap. Change it with `MAX_SESSION_USD=10`. When a session hits it,
  the agent pauses and the client says so.
- The cap is per session. To cap total spend across all sessions, set a spend limit for the workspace
  in the Claude Console (Settings, then Limits), and leave auto-reload off for prepaid credits.

## Settings you might change

| What | Where |
|---|---|
| Async tools (agent keeps chatting while lookups run; can add some cost) | `async_tools` in `src/chat.ts`. Set `{ type: "disabled" }` to turn them off. |
| Web search / fetch | `configs` in `agents/travel-planner.md` |
| Model | `model:` in `agents/travel-planner.md` (`claude-fable-5-2` for the most capable, at a higher price) |

## Adding API keys later (flights, hotels, maps)

Keys go in a vault: Anthropic stores them and swaps them into outgoing requests, so the agent's
sandbox only ever sees a placeholder. Example for SerpApi (Google Flights and Hotels):

```sh
ant apply vaults/travel-planner.yaml          # once: creates the vault, ID goes into claude-lock.json
VAULT_ID=$(jq -r '.resources["./vaults/travel-planner.yaml"].id' claude-lock.json)

read -rs CMA_SERPAPI_KEY && export CMA_SERPAPI_KEY   # paste at the silent prompt, so it stays out of shell history
jq -n -f /dev/stdin <<'JQ' | ant beta:vaults:credentials create --vault-id "$VAULT_ID"
{
  display_name: "SerpApi",
  auth: {
    type: "environment_variable",
    secret_name: "SERPAPI_API_KEY",
    secret_value: (env.CMA_SERPAPI_KEY // error("CMA_SERPAPI_KEY is not set")),
    networking: {type: "limited", allowed_hosts: ["serpapi.com"]}
  }
}
JQ

VAULT_IDS=$VAULT_ID npm run chat
```

The system prompt already tells the agent to prefer an API whose key is set over scraping pages.
For a new provider, add one line to the prompt naming the API and its environment variable, then
`ant apply agents/travel-planner.md`.

## Adding an MCP server later (including Google Sheets)

1. Uncomment `mcp_servers` in `agents/travel-planner.md`, set the server's URL, and add a
   `mcp_toolset` entry for it under `tools` (calls to it ask for your approval by default).
2. Add its credential to the vault (`type: mcp_oauth` or `static_bearer`, keyed by the server's URL).
3. `ant apply agents/travel-planner.md`, then start a session with `VAULT_IDS`.

For Google Sheets output, add a Google Drive/Sheets MCP server this way and change the
"The workbook" section of the prompt to create a Sheet instead of saving an `.xlsx` file.

## Policy governance experiment

`governance/` puts a policy gateway in front of an OAuth-protected MCP server and keeps policy signing in a
separate plane, to test enterprise controls (RBAC/ABAC, approval thresholds, kill switches, fail-closed
policy, egress and credential injection) around Managed Agents. Setup and tests: [governance/README.md](governance/README.md).

![Governance architecture](docs/governance-architecture.svg)

Summary deck for audiences (work in progress, updated each phase): [docs/deck](docs/deck/README.md).

## Watching what the agent does (observability)

- **No setup:** open [Sessions](https://platform.claude.com/sessions) in the Console for every session's
  transcript, tool calls, cost against its budget and output files. From a terminal:
  `ant beta:sessions:events stream --session-id sesn_...`.
- **OpenTelemetry:** add a destination under
  [Settings → OpenTelemetry](https://platform.claude.com/settings/opentelemetry) (admin role) and Anthropic
  sends a span for each agent turn, model request and tool call to your tool. Langfuse's free plan works well
  for a first look. Start with **Metadata only**; **Full content** sends conversations to that provider.

Setup steps, how to read a session's trace, and the gaps to plan for in an enterprise deployment:
[docs/observability.md](docs/observability.md).
