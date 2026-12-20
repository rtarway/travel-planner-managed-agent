// Travel Ops MCP server: five tools over mock data, covering the policy cases.
// Stateless Streamable HTTP (JSON responses) with the official MCP TypeScript SDK.
// It trusts only the gateway: every request must carry the gateway's internal secret.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

const FLIGHTS = [
  { id: "FL-101", from: "ORD", to: "LIS", depart: "2027-03-14T17:45", arrive: "2027-03-15T08:20", stops: 0, price_usd: 742 },
  { id: "FL-102", from: "ORD", to: "LIS", depart: "2027-03-14T20:10", arrive: "2027-03-15T13:05", stops: 1, price_usd: 588 },
  { id: "FL-201", from: "ORD", to: "CDG", depart: "2027-03-14T18:30", arrive: "2027-03-15T09:15", stops: 0, price_usd: 655 },
];
const HOTELS = [
  { id: "HT-1", city: "LIS", name: "Rua Nova Suites", nightly_usd: 168, rating: 4.6 },
  { id: "HT-2", city: "LIS", name: "Alfama River Inn", nightly_usd: 121, rating: 4.3 },
  { id: "HT-3", city: "CDG", name: "Hotel Canal Saint-Martin", nightly_usd: 204, rating: 4.5 },
];

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

export function buildServer(caller: { sub: string }) {
  const server = new McpServer({ name: "travel-ops", version: "0.1.0" });

  server.registerTool(
    "search_flights",
    {
      description: "Search mock flights between two airport codes.",
      inputSchema: { from: z.string().length(3), to: z.string().length(3), date: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) => text(FLIGHTS.filter((f) => f.from === from.toUpperCase() && f.to === to.toUpperCase())),
  );

  server.registerTool(
    "get_hotel_rates",
    {
      description: "Nightly rates for mock hotels in a city (airport code).",
      inputSchema: { city: z.string().length(3), nights: z.number().int().min(1).max(30) },
      annotations: { readOnlyHint: true },
    },
    async ({ city, nights }) =>
      text(HOTELS.filter((h) => h.city === city.toUpperCase()).map((h) => ({ ...h, total_usd: h.nightly_usd * nights }))),
  );

  server.registerTool(
    "get_traveler_profile",
    {
      description: "Read a traveler's saved profile (PII). Only the signed-in traveler's own profile is allowed.",
      inputSchema: { traveler_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ traveler_id }) =>
      text({ traveler_id, home_airport: "ORD", seat: "aisle", loyalty: ["TAP Miles&Go"], is_caller: traveler_id === caller.sub }),
  );

  server.registerTool(
    "hold_booking",
    {
      description: "Place a 24-hour hold on a flight or hotel. Holds above the policy threshold need human approval.",
      inputSchema: { item_id: z.string(), amount_usd: z.number().positive(), traveler_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ item_id, amount_usd }) =>
      text({ hold_id: `HOLD-${crypto.randomUUID().slice(0, 8)}`, item_id, amount_usd, expires_in_hours: 24, mock: true }),
  );

  server.registerTool(
    "cancel_booking",
    {
      description: "Cancel a hold or booking.",
      inputSchema: { hold_id: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ hold_id }) => text({ hold_id, cancelled: true, mock: true }),
  );

  return server;
}

export async function handleMcp(request: Request, caller: { sub: string }): Promise<Response> {
  const server = buildServer(caller);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
