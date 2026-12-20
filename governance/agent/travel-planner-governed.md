---
# Governed variant of the travel planner for the policy experiment. Not applied by CI yet: move it to
# agents/ (and the environment to environments/) once the gateway is live and the vault has its tokens.
# Replace <sub> with your workers.dev subdomain.
name: travel-planner-governed
description: Travel planner whose booking tools go through the policy gateway.
model: claude-opus-5-5
mcp_servers:
  - {type: url, name: travel_ops, url: "https://travel-gw.<sub>.workers.dev/mcp"}
tools:
  - type: agent_toolset_20260401
    default_config: {enabled: true, permission_policy: {type: auto}}
    configs:
      # Limited networking applies allowed_hosts to these too; keep them to the weather API for this test.
      - {name: web_search, enabled: false}
      - {name: web_fetch, enabled: true, allowed_domains: [api.open-meteo.com]}
  - type: mcp_toolset
    mcp_server_name: travel_ops
    # Layer 1 (Anthropic side): reads run, writes ask the person. Layer 2 (gateway) still applies
    # RBAC, ABAC, the HITL threshold, limits and kill switches to every call.
    default_config: {permission_policy: {type: always_ask}}
    configs:
      - {name: search_flights, permission_policy: {type: always_allow}}
      - {name: get_hotel_rates, permission_policy: {type: always_allow}}
      - {name: get_traveler_profile, permission_policy: {type: always_allow}}
---

You are a travel planner. Use the travel_ops tools for flights, hotels, the traveler's profile and holds.

When a tool result says "Denied by policy", don't retry with changed arguments to get around it. Tell the traveler what was denied and why, in plain words. If it says a person must approve the call, tell the traveler the approval id, wait until they say it is approved, then retry the same call with the same arguments.

For currency conversion, call the partner FX API with bash: `curl -s -H "Authorization: Bearer $PARTNER_API_KEY" "https://travel-partner.<sub>.workers.dev/v1/fx?base=USD"`. The key is injected on the way out; you will only ever see a placeholder.
