// Terminal chat with the travel-planner Managed Agent.
//
//   AGENT_ID=agent_... ENVIRONMENT_ID=env_... npx tsx src/chat.ts
//
// Optional env vars:
//   SESSION_ID       resume an earlier trip conversation instead of starting a new one
//   VAULT_IDS        comma-separated vault IDs (API keys / MCP credentials you add later)
//   MAX_SESSION_USD  spend cap for a new session, in dollars (default 10)
//   CONSOLE_WORKSPACE  workspace slug for the Console link (default "default")
//
// Type a message and press Enter at any time, even while the agent is working.
// When the agent asks to run a tool, the next line you type ("y" or "n") answers it.
// Workbooks the agent saves are downloaded into ./outputs. Type "exit" to quit.

import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const AGENT_ID = mustEnv("AGENT_ID");
const ENVIRONMENT_ID = mustEnv("ENVIRONMENT_ID");
const OUTPUT_DIR = path.resolve("outputs");

const client = new Anthropic(); // ANTHROPIC_API_KEY, or an `ant auth login` profile

const seen = new Set<string>(); // event IDs already handled
const answered = new Set<string>(); // tool calls already confirmed or denied
const pendingApprovals: Array<{ id: string; name: string; input: unknown }> = [];
const downloaded = new Set<string>(); // file IDs already saved
let stopped = false;

function mustEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Set ${name} (from claude-lock.json, see README).`);
    process.exit(1);
  }
  return value;
}

async function getSession() {
  if (process.env.SESSION_ID) {
    return client.beta.sessions.retrieve(process.env.SESSION_ID);
  }
  const dollars = Number(process.env.MAX_SESSION_USD ?? "10");
  return client.beta.sessions.create({
    agent: AGENT_ID,
    environment_id: ENVIRONMENT_ID,
    title: `Trip planning ${new Date().toISOString().slice(0, 10)}`,
    // The agent keeps chatting while slow lookups run.
    async_tools: { type: "enabled" },
    budget: {
      type: "limit",
      max_list_cost: { amount: String(Math.round(dollars * 100)), currency: "USD" },
    },
    vault_ids: (process.env.VAULT_IDS ?? "").split(",").map((v) => v.trim()).filter(Boolean),
  });
}

async function send(sessionId: string, events: Anthropic.Beta.Sessions.EventSendParams["events"]) {
  await client.beta.sessions.events.send(sessionId, { events }, { maxRetries: 10 });
}

async function downloadOutputs(sessionId: string) {
  // Files index a second or two after the agent writes them, so check a few times.
  for (let attempt = 0; attempt < 3; attempt++) {
    let found = false;
    for await (const f of client.beta.files.list({ scope_id: sessionId, betas: ["managed-agents-2026-04-01"] })) {
      if (!f.downloadable || downloaded.has(f.id)) continue;
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const resp = await client.beta.files.download(f.id);
      const target = path.join(OUTPUT_DIR, path.basename(f.filename));
      fs.writeFileSync(target, Buffer.from(await resp.arrayBuffer()));
      downloaded.add(f.id);
      found = true;
      console.log(`\n[saved ${target}]`);
    }
    if (found) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function handle(sessionId: string, event: Anthropic.Beta.Sessions.BetaManagedAgentsStreamSessionEvents) {
  if (!("id" in event)) return; // streaming deltas: the full agent.message follows
  if (seen.has(event.id)) return;
  seen.add(event.id);

  switch (event.type) {
    case "agent.message":
      for (const block of event.content) {
        if (block.type === "text") process.stdout.write(`\nAgent: ${block.text}\n`);
      }
      break;
    case "agent.tool_use":
    case "agent.mcp_tool_use":
      if (event.evaluated_permission === "ask" && !answered.has(event.id)) {
        pendingApprovals.push({ id: event.id, name: event.name, input: event.input });
        console.log(`\n[The agent wants to run ${event.name}: ${JSON.stringify(event.input).slice(0, 300)}]`);
        console.log("[Allow it? Type y or n]");
      } else if (event.type === "agent.tool_use" && event.name.startsWith("web_")) {
        console.log(`  · ${event.name}`);
      }
      break;
    case "user.tool_confirmation":
      answered.add(event.tool_use_id);
      break;
    case "session.error":
      console.log(`\n[Session error: ${event.error.message}]`);
      break;
    case "session.status_idle":
      if (event.stop_reason.type === "end_turn") {
        void downloadOutputs(sessionId);
      } else if (event.stop_reason.type === "budget_reached") {
        console.log(`\n[This session reached its spend cap. Raise it in the Console or start a new session.]`);
      } else if (event.stop_reason.type === "retries_exhausted") {
        console.log(`\n[The agent stopped after repeated errors. Check the session in the Console.]`);
      }
      break;
    case "session.status_terminated":
      console.log("\n[Session ended]");
      stopped = true;
      break;
  }
}

// One long-lived reader: reconnects when the stream drops, and replays history so nothing is missed.
async function readEvents(sessionId: string) {
  while (!stopped) {
    try {
      const stream = await client.beta.sessions.events.stream(sessionId);
      for await (const event of client.beta.sessions.events.list(sessionId)) {
        if (event.processed_at) handle(sessionId, event as Anthropic.Beta.Sessions.BetaManagedAgentsStreamSessionEvents);
      }
      for await (const event of stream) {
        handle(sessionId, event);
        if (stopped) return;
      }
    } catch (error) {
      if (error instanceof Anthropic.APIError && [400, 401, 403, 404].includes(error.status ?? 0)) throw error;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function main() {
  const session = await getSession();
  const workspace = process.env.CONSOLE_WORKSPACE ?? "default";
  console.log(`Session ${session.id}`);
  console.log(`Watch it live: https://platform.claude.com/workspaces/${workspace}/agents/sessions/${session.id}`);
  console.log(`Resume later with SESSION_ID=${session.id}\n`);
  console.log("Describe the trip you have in mind (dates, who's going, what kind of experience).\n");

  if (process.env.SESSION_ID) {
    // Don't re-prompt for approvals that were answered in an earlier run.
    for await (const e of client.beta.sessions.events.list(session.id)) {
      if (e.type === "user.tool_confirmation") answered.add(e.tool_use_id);
    }
  }

  const reader = readEvents(session.id).catch((error) => {
    console.error(`\n[Stream failed: ${error}]`);
    process.exit(1);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    if (text === "exit" || stopped) break;

    const approval = pendingApprovals.shift();
    if (approval && /^(y|yes|n|no)$/i.test(text)) {
      const allow = /^y/i.test(text);
      answered.add(approval.id);
      await send(session.id, [{ type: "user.tool_confirmation", tool_use_id: approval.id, result: allow ? "allow" : "deny" }]);
      continue;
    }
    if (approval) pendingApprovals.unshift(approval); // the line was a message, not an answer

    await send(session.id, [{ type: "user.message", content: [{ type: "text", text }] }]);
  }

  rl.close();
  stopped = true;
  void reader;
  console.log(`\nBye. Resume with SESSION_ID=${session.id}`);
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
