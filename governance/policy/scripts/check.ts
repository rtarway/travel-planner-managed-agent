// CI check for policy changes: lint and refuse version rollbacks against main.
import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { lint } from "./lib.js";
import type { PolicyBundle } from "../../src/policy/types.js";

const path = process.argv[2] ?? "policy/policy.json";
const bundle = JSON.parse(readFileSync(path, "utf8")) as PolicyBundle;
const errors = lint(bundle);
const base = process.env.BASE_REF;
if (base) {
  try {
    const old = JSON.parse(execSync(`git show ${base}:governance/${path}`, { encoding: "utf8" })) as PolicyBundle;
    const changed = JSON.stringify(old) !== JSON.stringify(bundle);
    if (changed && bundle.version <= old.version) errors.push(`version must increase (base has ${old.version})`);
  } catch {
    // No policy on the base branch yet.
  }
}
if (errors.length) {
  console.error(errors.map((e) => `policy error: ${e}`).join("\n"));
  process.exit(1);
}
console.log(`policy v${bundle.version} ok`);
