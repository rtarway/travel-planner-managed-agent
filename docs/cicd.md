# CI/CD for the agent definitions

The agent and environment are files (`agents/`, `environments/`). CI treats them like infrastructure
as code: **plan on pull requests, apply on merge to main**, with `claude-lock.json` recording the IDs.
GitHub Actions signs in to Anthropic with **Workload Identity Federation**, so no API key is stored in
GitHub.

```
feature branch ──PR──▶ "Plan agents" workflow
                         ├─ type-check chat.ts
                         └─ ant apply --dry-run  → plan shown in the job summary
                              │ review + merge
                              ▼
main ──push──▶ "Apply agents" workflow (environment: agents-prod, you approve)
                 ├─ GitHub OIDC token → Anthropic short-lived token (WIF)
                 ├─ ant apply --yes agents environments   → new agent version
                 └─ commit claude-lock.json [skip ci]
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
- **Lockfile deploy key**, so the apply job can push `claude-lock.json` straight to `main`:
  1. On your laptop: `ssh-keygen -t ed25519 -N "" -C lockfile-bot -f lockfile_key`
  2. **Settings → Deploy keys → Add deploy key:** title `lockfile-bot`, paste `lockfile_key.pub`, tick
     **Allow write access**.
  3. **Settings → Environments → agents-prod → Environment secrets:** add `LOCKFILE_DEPLOY_KEY` with the
     contents of `lockfile_key` (the private key). Then delete both key files from your laptop.
  4. **Settings → Rules → Rulesets → protect-main → Bypass list → Add bypass:** choose **Deploy keys**,
     mode **Always allow**.

  The key lives only in the `agents-prod` environment, so only an approved apply run can use it.
- **Settings → Actions → General:** tick **Allow GitHub Actions to create and approve pull requests**. The
  apply job falls back to a lockfile pull request if the direct push is refused.

## Day to day

1. Edit the system prompt or config on a branch and open a PR.
2. Read the plan in the PR's checks (job summary). It shows each field that will change.
3. Merge, approve the `agents-prod` deployment, and CI applies it and pushes the updated
   `claude-lock.json` to `main`. (If that push is refused, CI opens a small lockfile pull request instead:
   merge it before the next apply.)

**Rollback:** revert the commit and merge. The apply creates a new version with the old content. For an
instant rollback without CI, pin new sessions to the previous version
(`agent: {type: "agent", id, version: N}`).

## Things to know

- **One apply at a time.** The workflow uses a concurrency group, because `ant apply` can't detect two
  runs on different machines.
- **Edits made in the Console** make the next apply stop with `refusing to apply`. Move the change into
  the files instead. Use `--force` only after checking what it would overwrite.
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
