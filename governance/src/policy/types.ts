// Policy bundle format. Authored and signed only in the policy plane (PAP).
// The gateway (PEP) can verify it with a public key but has no way to create or change it.

export interface AbacRule {
  /** Tool argument to check, e.g. "traveler_id". */
  arg: string;
  /** Token claim the argument must equal, e.g. "sub". */
  equals_claim: string;
}

export interface ApprovalRule {
  /** Numeric tool argument, e.g. "amount_usd". */
  arg: string;
  /** Calls with arg > above need a recorded human approval. */
  above: number;
}

export interface ToolRule {
  enabled: boolean;
  /** Roles that may call the tool. Empty or missing = nobody. */
  roles: string[];
  abac?: AbacRule[];
  approval?: ApprovalRule;
}

export interface PolicyBundle {
  /** Monotonic. The PEP never accepts a lower version than it holds. */
  version: number;
  issued_at: string;
  /** Anything not listed is denied. */
  default: "deny";
  tools: Record<string, ToolRule>;
  /** Extra roles by subject, for IdPs that don't put roles in the token. */
  subjects?: Record<string, string[]>;
  limits: {
    /** Tool calls per user per rolling hour, counted in the runtime-state service. */
    calls_per_user_per_hour: number;
  };
}

/** Signed separately and refreshed every ~30 s by the PAP. Expired heartbeat = fail closed. */
export interface Heartbeat {
  bundle_version: number;
  /** SHA-256 (hex) of the bundle's compact JWS, so a heartbeat can't vouch for a different bundle. */
  bundle_sha256: string;
  issued_at: string;
  valid_until: string;
}

/** Signed runtime command from the PAP (kill switch). */
export interface KillCommand {
  type: "kill";
  /** "*" = every tool. */
  tool: string;
  on: boolean;
  issued_at: string;
  nonce: string;
}

export interface Principal {
  sub: string;
  roles: string[];
  claims: Record<string, unknown>;
}

export type Decision =
  | { effect: "allow"; rule: string }
  | { effect: "deny"; reason: DenyReason; rule: string }
  | { effect: "needs_approval"; rule: string; approvalKey: string };

export type DenyReason =
  | "tool_not_listed"
  | "tool_disabled"
  | "role_not_allowed"
  | "abac_owner_mismatch"
  | "bad_arguments";
