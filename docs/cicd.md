# CI/CD for the agent definitions

The agent and environment are files (`agents/`, `environments/`). CI treats them like infrastructure
as code: **plan on pull requests, apply on merge to main**, with `claude-lock.json` recording the IDs.
GitHub Actions signs in to Anthropic with **Workload Identity Federation**, so no API key is stored in
GitHub.

```
feature branch ──PR──▶ "Plan agents" workflow
                         ├─ type-check chat.ts
                         └─ ant apply --dry-run --force  → plan shown in the job summary
                              │ review + merge
                              ▼
main ──push──▶ "Apply agents" workflow (environment: agents-prod, you approve)
                 ├─ GitHub OIDC token → Anthropic short-lived token (WIF)
                 └─ ant apply --yes --force   → new agent version
```

Each merge that changes the agent creates a new **immutable agent version**. Sessions that are
already running keep their version; new sessions get the latest (or the version you pin).

## One-time setup

### 1. First apply from your laptop

`ant apply` in CI refuses credentials for any organization or workspace other than the one in
`claude-lock.json`, so the lockfile has to exist first:

```sh
ant auth login
ant apply agents/travel-planner.md environments/travel-planner.yaml
git add claude-lock.json && git commit -m "Add claude-lock.json" && git push
```

### 2. Service account and federation rules (Claude Console)

Go to **Workload identity** (platform.claude.com/keys/workload-identity), select **Connect workload**,
then **GitHub Actions**. The wizard registers GitHub's issuer (discovery mode) and creates a service
account. Create two federation rules, both enabled for **one workspace** (the one in the lockfile),
with audience `https://api.anthropic.com`, claim `repository_owner = rtarway`, and a 600-second token
lifetime:

| Rule | `subject_prefix` | Used by |
|---|---|---|
| apply | `repo:rtarway@9452704/travel-planner-managed-agent@1499480741:environment:agents-prod` | Apply agents (merge to main) |
| plan | `repo:rtarway@9452704/travel-planner-managed-agent@1499480741:pull_request` | Plan agents (pull requests) |

The apply job runs in a GitHub environment, which is why its token's subject ends in
`environment:agents-prod` rather than `ref:refs/heads/main`.

This repository's tokens use GitHub's subject format with numeric IDs
(`repo:<owner>@<owner_id>/<repo>@<repo_id>:...`), so the rules must use that form. On the apply rule,
don't require `event_name = push`, so a manual "Run workflow" also matches; on the plan rule, don't
require `ref` or `event_name`. If a sign-in fails, the Workload identity page lists the attempt and the
condition that didn't match.

### 3. GitHub settings

- **Settings → Environments → New environment `agents-prod`:** add yourself as a required reviewer
  and limit deployment branches to `main`. Every apply then waits for your approval.
- **Settings → Secrets and variables → Actions → Variables** (these are IDs, not secrets):
  `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_FEDERATION_RULE_ID` (apply rule),
  `ANTHROPIC_PLAN_FEDERATION_RULE_ID` (plan rule).
- **Settings → Branches:** protect `main`, require a pull request and the "Plan agents" checks.

## Day to day

1. Edit the system prompt or config on a branch and open a PR.
2. Read the plan in the PR's checks (job summary). It shows each field that will change.
3. Merge, approve the `agents-prod` deployment, and CI applies it. There is nothing else to merge.

**Adding a new agent or environment** is the one case that touches the lockfile. On the new branch, run
`ant apply agents/<new file>` on your laptop once, then commit `claude-lock.json` in the same PR. CI skips
files that aren't in the lockfile, so it can't create duplicates.

**Rollback:** revert the commit and merge. The apply creates a new version with the old content. For an
instant rollback without CI, pin new sessions to the previous version
(`agent: {type: "agent", id, version: N}`).

## Things to know

- **One apply at a time.** The workflow uses a concurrency group, because `ant apply` can't detect two
  runs on different machines.
- **CI doesn't update `claude-lock.json`.** It only needs the IDs in it, which never change. The version
  and hash fall behind, so every plan says `edited outside this config`. That is expected.
- **Git is the source of truth.** CI uses `--force`, so the next apply overwrites fields that were edited in
  the Console. The plan on the PR shows what will change: if it lists something the PR didn't touch, someone
  edited the Console. If a resource is archived or deleted outside Git, `--force` creates a replacement whose
  ID CI doesn't record, so recreate it from your laptop and commit the lockfile instead.
- **Plan job permissions:** the plan rule's token can do whatever the service account can, so anyone who
  can push a branch to this repo could edit the workflow to apply. That's fine while only you have push
  access. With collaborators, put the plan job behind its own GitHub environment with reviewers too.
- **Pin the CLI version** (2.21.0 in the workflows) and bump it on purpose.

## Next steps when you need them

- **Staging before production:** a second Anthropic workspace with its own lockfile
  (`ant apply --lock-file claude-lock.staging.json ...`), its own federation rule and a GitHub
  environment `agents-staging`. Apply to staging on merge, then promote to production with a manual
  approval.
- **A quality gate:** after the staging apply, run a short scripted session with a few sample trips and
  check the replies (for example with `/claude-api build-eval`). This costs tokens on every run, so keep
  it small.
- **Deploying the web backend** (Option 2 in `architecture-options.md`) is a separate pipeline: build the
  Cloud Run image and deploy it with GCP's own Workload Identity Federation.
