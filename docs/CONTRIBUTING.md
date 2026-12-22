# Contributing

## Workflow

`main` is protected: **nobody pushes or merges to it directly**. Every change goes through a pull request whose CI passes.

1. Create a branch from an up-to-date `main`. The name **must** start with:
   * `feature/` — new functionality, e.g. `feature/openrouter-provider`
   * `bug/` — fixes, e.g. `bug/index-recovery-loop`
2. Commit and push. CI runs on every push to `feature/**` / `bug/**` branches.
3. Open a pull request into `main`. CI runs again for the PR.
4. Merge only when **CI Gate** is green (the merge button is disabled otherwise).

## What CI runs

| Job | What it checks |
|---|---|
| **Branch name policy** | PR head branch matches `feature/*` or `bug/*` |
| **Build & Test (Node 18 / 20 / 22)** | `npm ci` → `npm run compile` (type-check) → `npm run build` → bundle smoke test → `npm test` (unit) → `npm run test:integration` (real [sqry](https://github.com/verivus-oss/sqry), pinned and checksum-verified) |
| **Package VSIX** | `npm run package` succeeds; the `.vsix` is attached to the run as an artifact |
| **CI Gate** | The single *required* check: passes only if every job above succeeded |

Sqry-backed tests cannot be skipped in CI (`LAI_REQUIRE_SQRY=1`).

## Run the same checks locally

```bash
npm ci
npm run compile && npm run build
npm test
SQRY_BIN=$(which sqry) npm run test:integration   # install sqry first: SQRY_VERSION=33.0.1 bash scripts/ci/install-sqry.sh
```

## One-time repository setup (admin)

Rules are stored in GitHub settings, not in the repo. Apply them once:

```bash
gh auth login                       # as a repo admin
bash scripts/ci/protect-main.sh     # creates the "Protect main" and "Branch naming" rulesets
```

Or by hand: **Settings → Rules → Rulesets → New branch ruleset**
* *Protect main*: target the default branch → **Require a pull request before merging**, **Require status checks to pass** (add **CI Gate**, enable *Require branches to be up to date*), **Block force pushes**, **Restrict deletions**.
* *Branch naming*: target **All branches** → **Restrict branch names** → *Must match a given regex pattern*: `^(main|feature/.+|bug/.+)$`.

> The **CI Gate** check only appears in the picker after the workflow has run once (open any PR or push a `feature/*` branch first).

## Notes
* Changing the Node matrix or adding jobs needs no settings change: only `CI Gate` is required, and it lists its dependencies in `.github/workflows/ci.yml`.
* The workflow deliberately has no `paths:` filter: a required check that is skipped by a path filter would block the PR forever.
* Branch names like `dependabot/*` or `renovate/*` are rejected by the naming ruleset; add them to its pattern if you adopt those bots.
