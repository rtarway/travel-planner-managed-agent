# 0001: CI/CD process while there is one developer

- **Status:** accepted, 2026-12-18
- **Decided by:** RT (rtarway)
- **Revisit:** before anyone else gets write access (issue #8)

## Context

`ant apply` records each resource's ID, version and hash in `claude-lock.json`. Anthropic's CI guide has
the apply job commit the updated lockfile to `main` after every apply. A `main` branch that only accepts
pull requests blocks that commit, which caused an extra lockfile pull request after every change.

Options considered:

- **A.** Protect `main`. CI never updates the lockfile, because it only needs the resource IDs, which never
  change, and applies with `--force`. This overwrites Console edits, lets the lockfile's version go out of
  date, and needs a laptop apply for each new resource.
- **B.** Protect `main`. CI commits the lockfile through a bypass that only CI holds, such as a GitHub App
  or deploy key. This is Anthropic's documented flow with full protection, but you have to look after
  that credential.
- **C.** Feature branch → `dev` → `main`, with `dev` applying to a separate test agent and workspace. This
  means two pull requests per change and a second workspace to run.

## Decision

Keep the current setup while RT is the only developer and tester. Move to **B** when other developers
join. The current setup is B without the branch protection: the same workflows and the same lockfile
commit by CI.

| | Current setup | A | B (target) |
|---|---|---|---|
| Change reaches `main` | Pull request or direct push | Pull request only | Pull request only |
| Checks before merge (`typecheck`, `plan`) | On pull requests, not enforced | Required | Required |
| Deploy gate | RT approves `agents-prod` | Same | Same, no self-approval |
| `claude-lock.json` | CI commits it to `main` | Never updated by CI | CI commits it through its bypass |
| Console edits | Next apply stops (`refusing to apply`) | Overwritten | Next apply stops |
| Extra credential | None | None | GitHub App or deploy key |
| Moving to B | Add protection and the bypass | Change the workflows back as well | n/a |

## What this means today

- To change the agent, edit the files and push to `main`, or open a pull request to get the plan and
  checks first. RT approves the deploy, and CI applies it and commits the lockfile.
- Run `git pull` before the next change, because CI adds a lockfile commit to `main` after each apply.
- A direct push skips the plan and checks. Run `ant apply --dry-run` locally first to see what will change.
- `main` can't be deleted or force-pushed, which also protects CI's lockfile commits.
- RT can approve their own deploys, and as an admin can bypass the `agents-prod` approval. That's
  acceptable for one person, and issue #8 turns both off.
