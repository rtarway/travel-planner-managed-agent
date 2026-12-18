# 0001. Agent deploy process while there is one developer

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decided by:** RT
- **Revisit when:** a second developer gets write access to this repo, or the agent gets real users

## Context

Agent and environment definitions (`agents/`, `environments/`) are applied to Anthropic with `ant apply`.
`ant apply` records each resource's ID and last applied version in `claude-lock.json`. That file has to be
committed after every apply, or the next apply refuses to run because it reads the newer version as an edit
made in the Console. Anthropic's CI guide has CI commit it straight to `main`.

When `main` required pull requests, that commit was blocked, and each change needed a second pull request for
the lockfile. We compared three setups:

| | Current (chosen for now) | A. Protected trunk | B. `dev` → `main` with staging |
|---|---|---|---|
| How a change ships | Push to `main` (or PR), approve deploy | PR to `main`, merge, approve deploy | PR to `dev` (staging apply), then PR `dev` → `main`, approve deploy |
| Direct pushes to `main` | Allowed for anyone with write access | Blocked, except the CI bot | Blocked, except the CI bot |
| Plan and typecheck before deploy | Only if you open a PR | Required on every PR | Required on every PR |
| Who writes the lockfile | CI, with the workflow token | CI, with a deploy key or GitHub App on the bypass list | CI, on both branches, with the bypass |
| Tested on a real agent before production | No | No | Yes, a staging agent |
| Extra setup | None | Deploy key or GitHub App, secret, bypass | Option A, plus a second workspace, federation rule and lockfile |

## Decision

Keep the current setup while RT is the only developer and tester:

- `protect-main` blocks only deleting `main` and force pushes.
- A push to `main` that changes `agents/` or `environments/` starts **Apply agents**. It waits for approval
  on the `agents-prod` environment, applies, and commits `claude-lock.json` to `main` (`[skip ci]`).
- Pull requests to `main` still get the typecheck and plan checks, but they are optional.

Move to **option B** when a second developer joins. Option A's protections come first, because B builds on them.

## Consequences

- One step per change (push, approve), and no lockfile pull requests.
- Nothing forces a review or a plan before a deploy. The `agents-prod` approval is the only gate.
- A direct push gets no typecheck of `src/` and no plan preview. Run `ant apply --dry-run agents environments`
  before pushing to see the plan.
- CI commits to `main` after every apply, so run `git pull` before each edit.

## To do when a second developer joins

Tracked in the linked GitHub issue.

1. Create the bypass identity: a deploy key with write access (or a GitHub App), stored as a secret in the
   `agents-prod` environment only.
2. Update `protect-main`: require a pull request and the `typecheck` and `plan` checks, remove the
   repository-admin bypass, and add the deploy key (or app) as the only bypass.
3. Change the apply workflow to push the lockfile with that identity.
4. Create the `dev` branch with the same protection.
5. Create a staging workspace in the Anthropic Console, plus a federation rule for `dev` and a staging lockfile
   (`ant apply --lock-file claude-lock.staging.json`). Run the first staging apply from a laptop.
6. Add a workflow that applies to staging on every merge to `dev`, and commits the staging lockfile to `dev`.
7. Add a required check so that only `dev` can open a pull request into `main`.
8. Run a test change end to end: feature branch → `dev` → try it on the staging agent → `main` → approve.
9. Update `docs/cicd.md` and mark this decision superseded.
