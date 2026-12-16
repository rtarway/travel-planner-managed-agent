# Least privilege for agent tool calls: a read-only hotel-price MCP server

Goal: the travel planner can call your hotel-price MCP server with **read-only** access, and every
call carries **the end user's identity** plus the agent's, never one shared client-credentials token.

## The idea in one picture

```
User ──signs in──▶ Your backend ──token exchange──▶ Your auth server
                        │                              issues per-user, per-trip token:
                        │                                sub   = user_123          (the human)
                        │                                act   = travel-planner-agent (the agent)
                        │                                aud   = https://hotels-mcp.example.com/mcp
                        │                                scope = hotels:read
                        │                                exp   = 15 min, refresh bound to the trip
                        ▼
              Anthropic vault (one per user)  ◀── mcp_oauth credential (access + refresh token)
                        │
   session (vault_ids = [that user's vault])
                        │  agent calls search_hotels
                        ▼
   Anthropic MCP proxy adds the user's token ──▶ Your MCP server
                                                   checks iss, aud, exp, scope, sub, act
                                                   runs read-only tools only, logs sub + act + jti
```

The sandbox and the model never see the token: Anthropic's MCP proxy adds it to each request after
the call leaves the agent.

## Five layers of least privilege

### 1. A per-user, delegated token (your auth server)

Don't use client credentials. Mint a token **for the user, on behalf of the agent**:

- **Recommended (you own the IdP and the MCP server): OAuth 2.0 Token Exchange (RFC 8693).** When the
  user starts a trip, your backend exchanges the user's sign-in token (`subject_token`) for a new token
  with:
  - `sub` = the user
  - `act` = `{ "sub": "travel-planner-agent" }`, which records that the agent acts for the user
  - `aud` / `resource` = the MCP server URL (RFC 8707), so the token is useless anywhere else
  - `scope` = `hotels:read` only
  - a short lifetime, and a trip or mandate ID claim that links it to the audit record in
    [traceability-nist.md](traceability-nist.md)
- **If the MCP server belongs to someone else, or you want explicit consent:** use an authorization
  code flow with PKCE, where the user approves "Travel planner: read hotel prices" on a consent screen.

Either way, the token is per user, read-only, short-lived, and limited to one server.

### 2. Per-user vaults (Anthropic)

- One vault per user, holding an `mcp_oauth` credential for that user's token. Each credential
  matches one MCP server URL and works only there.
- Attach only that user's vault when you create their session (`vault_ids` can only be set at
  create time, so it can't be swapped mid-session).
- Anthropic refreshes the token by posting a `refresh_token` grant to your token endpoint. The
  credential pins the refresh `scope` to `hotels:read` and the `resource` to the MCP URL, so a refresh
  can't widen access. Use a **public client** (`token_endpoint_auth: none`) dedicated to agent refreshes,
  so no client secret is involved and your auth server can tell agent refreshes apart.
- Bind refresh tokens to the trip: rotate them on each use, expire them when the trip ends, and revoke
  them (and archive the credential) when the user signs out or the session is deleted. For the
  tightest setup, skip the refresh token and give each session one access token that lasts as long as
  the trip.

```ts
// Backend: called when a user starts a trip, after it has minted their delegated token
// (type-checked against @anthropic-ai/sdk 1.20.0)
const vault = await client.beta.vaults.create({ display_name: `user-${userId}`, metadata: { user_id: userId } });
await client.beta.vaults.credentials.create(vault.id, {
  display_name: "Hotel prices (read-only)",
  metadata: { user_id: userId },
  auth: {
    type: "mcp_oauth",
    mcp_server_url: "https://hotels-mcp.example.com/mcp",
    access_token: t.access_token,
    expires_at: t.expires_at,
    refresh: {
      token_endpoint: "https://auth.example.com/oauth/token",
      client_id: "travel-planner-agent",      // public client, used only for agent refreshes
      refresh_token: t.refresh_token,
      token_endpoint_auth: { type: "none" },
      scope: "hotels:read",                   // refresh can't widen scope
      resource: "https://hotels-mcp.example.com/mcp",
    },
  },
});
// then: sessions.create({ ..., vault_ids: [vault.id] })
```

A vault holds up to 20 active credentials, which is plenty for one user's MCP servers and keys.

### 3. Only the read tools on the agent (Anthropic agent config)

Allowlist tools by name, so a write tool the server might add later is off until you enable it:

```yaml
mcp_servers:
  - {type: url, name: hotels, url: https://hotels-mcp.example.com/mcp}
tools:
  - type: mcp_toolset
    mcp_server_name: hotels
    default_config: {enabled: false}            # everything off by default
    configs:
      - {name: search_hotels,  enabled: true, permission_policy: {type: always_allow}}
      - {name: get_hotel_rates, enabled: true, permission_policy: {type: always_allow}}
```

`always_allow` is fine here because these tools only read. Any future tool with side effects (holds,
bookings) gets `always_ask`, so the user approves each call.

### 4. Network limits (Anthropic environment)

Move the environment to `limited` networking with `allow_mcp_servers: true`, plus only the hosts the
agent really needs. The sandbox then can't reach your auth server or anything else directly.

### 5. Enforce it on the MCP server (your code: the real boundary)

The agent-side settings are defense in depth. The MCP server must enforce everything itself:

- Validate the JWT on every request: signature, `iss`, `aud` equal to this server's URL, `exp`, and
  `scope` containing `hotels:read`. Reject tokens without `sub` (no user) or without `act` (no agent).
- Filter `tools/list` by scope, so a read-only token doesn't even see write tools, and check scope again
  inside each tool handler.
- Publish OAuth Protected Resource Metadata (RFC 9728) and return `401` with `WWW-Authenticate` on a bad
  token, as the MCP authorization spec expects.
- Rate-limit and set quotas per `sub`, so one user's agent can't exhaust the upstream hotel platforms.
- Log `sub`, `act`, `jti`, the trip ID, the tool and its arguments for each call. These lines join your
  backend's audit trail, so every hotel lookup traces to both the agent and the human.
- Don't pass the user's token on to the upstream hotel platforms. Use the MCP server's own narrowly
  scoped keys for those, and keep the user's identity in your logs.

## What this does and doesn't prevent

- **It prevents** one user's agent reading data as another user, a stolen token being used on another
  service or for writes, the model ever handling a secret, and long-lived standing access.
- **It doesn't prevent** the agent making unwanted *read* calls within the user's own scope, for example
  if a web page it reads contains a prompt injection. Rate limits, per-user quotas and the audit log
  cover that.
