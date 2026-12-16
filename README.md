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
- Each new session has a $10 spend cap. Change it with `MAX_SESSION_USD=25`.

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
