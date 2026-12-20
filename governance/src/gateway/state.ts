// Runtime state (R3): kill flags, call counters and approval verdicts.
// Read and written on every tool call, never cached by the PEP. Runs inside one Durable Object,
// which processes requests one at a time, so check-and-increment is atomic.

export interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

export interface Approval {
  id: string;
  user: string;
  tool: string;
  args: Record<string, unknown>;
  status: "pending" | "approved" | "denied";
  created_at: string;
  decided_by?: string;
  decided_at?: string;
}

export interface CheckInput {
  user: string;
  tool: string;
  args: Record<string, unknown>;
  callsPerHour: number;
  approvalKey?: string;
  now: number;
}

export type CheckResult =
  | { ok: true; calls: number }
  | { ok: false; reason: "killed" | "limit_reached" | "approval_required" | "approval_denied"; approvalId?: string };

export class StateCore {
  constructor(private storage: Storage) {}

  async check(input: CheckInput): Promise<CheckResult> {
    if ((await this.storage.get<boolean>("kill:*")) || (await this.storage.get<boolean>(`kill:${input.tool}`))) {
      return { ok: false, reason: "killed" };
    }

    if (input.approvalKey) {
      const key = `approval:${input.approvalKey}`;
      const existing = await this.storage.get<Approval>(key);
      if (!existing) {
        await this.storage.put<Approval>(key, {
          id: input.approvalKey,
          user: input.user,
          tool: input.tool,
          args: input.args,
          status: "pending",
          created_at: new Date(input.now).toISOString(),
        });
        return { ok: false, reason: "approval_required", approvalId: input.approvalKey };
      }
      if (existing.status === "pending") return { ok: false, reason: "approval_required", approvalId: existing.id };
      // A verdict is used once.
      await this.storage.delete(key);
      if (existing.status === "denied") return { ok: false, reason: "approval_denied", approvalId: existing.id };
    }

    const hour = Math.floor(input.now / 3_600_000);
    const counterKey = `calls:${input.user}:${hour}`;
    const used = (await this.storage.get<number>(counterKey)) ?? 0;
    if (used >= input.callsPerHour) return { ok: false, reason: "limit_reached" };
    await this.storage.put(counterKey, used + 1);
    return { ok: true, calls: used + 1 };
  }

  async setKill(tool: string, on: boolean): Promise<void> {
    if (on) await this.storage.put(`kill:${tool}`, true);
    else await this.storage.delete(`kill:${tool}`);
  }

  async kills(): Promise<string[]> {
    return [...(await this.storage.list<boolean>({ prefix: "kill:" })).keys()].map((k) => k.slice(5));
  }

  async pending(): Promise<Approval[]> {
    const all = await this.storage.list<Approval>({ prefix: "approval:" });
    return [...all.values()].filter((a) => a.status === "pending");
  }

  async decide(id: string, verdict: "approved" | "denied", by: string, now: number): Promise<Approval | null> {
    const key = `approval:${id}`;
    const a = await this.storage.get<Approval>(key);
    if (!a || a.status !== "pending") return null;
    const updated: Approval = { ...a, status: verdict, decided_by: by, decided_at: new Date(now).toISOString() };
    await this.storage.put(key, updated);
    return updated;
  }
}

/** In-memory storage for tests. */
export class MemoryStorage implements Storage {
  map = new Map<string, unknown>();
  async get<T>(key: string) {
    return this.map.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.map.delete(key);
  }
  async list<T>({ prefix }: { prefix: string }) {
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix))) as Map<string, T>;
  }
}
