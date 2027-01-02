---
name: oss-issue-solver
description: >-
  Autonomously discovers public GitHub issues across open-source repositories,
  enforces repository contribution/AI policies, applies a strict two-stage
  confidence gate, reproduces and solves high-confidence issues with minimal
  verified patches, and opens a Draft PR only when all verification and safety
  checks pass. Use when running the autonomous OSS issue-solving workflow,
  checking its ledger/budget, or performing a scheduled issue-hunting run.
---

# Autonomous OSS Issue Solver

End-to-end runbook for finding and solving external GitHub issues **safely,
respectfully, and only at high confidence**. A run that opens **0 Draft PRs**
because nothing cleared the confidence bar is a **successful run**.

## Paths & Tools

Run commands from the agent root directory (the folder containing this `SKILL.md`):

- **Helper CLI**: `node scripts/oss_agent.mjs <command>`
- **GitHub CLI (`gh`)**: use the Antigravity GitHub plugin launcher (`gh.cmd` on Windows, `gh` on macOS/Linux) directly from the shell.
  - If `config.json` sets `"githubAccount"` (non-empty), set `$env:AGY_ACCOUNT = "<githubAccount>"` (PowerShell) or prefix `AGY_ACCOUNT=<githubAccount>` before every `gh` command so the agent always uses that exact account instead of the default.
  - Never wrap `gh` inside a Node script (so credentials stay scoped to direct CLI calls).
  - Never mix `gh` and plain `git` commands on the same shell line (run them as separate commands).
- **Persistent State (gitignored, stored in this folder)**:
  - `config.json` — search filters, rate limits, denylist/allowlist, thresholds, dedicated commit identity, `paused` flag
  - `ledger.json` — persistent history of evaluated/skipped/failed/solved issues & repo cooldowns
  - `checkpoint.json` — exact resume state (active phase, query cursor, remaining shortlist, current issue/worktree/branch/repro command)
  - `memory.json` — persistent learned knowledge (repo trust scores, preferred test commands, auto-blocked repos, bucket rankings, lessons, tuning history, upgrade proposals)
  - `upgrades/` — proposed self-upgrades saved for review/testing before modifying live code
  - `runs/` — dated markdown summary report for every run
  - `worktrees/` — temporary isolated clones (kept while `checkpoint.json` is active on an unfinished issue, cleaned up once resolved/skipped)
- **Confidence Rubric & Etiquette Rules**: [references/confidence-rubric.md](./references/confidence-rubric.md)

## Non-Negotiable Safety Rules

1. **Draft PRs only** — ALWAYS pass `--draft` to `gh pr create`. Never open a ready-for-review PR, never merge, never close issues, and never push to `main`/`master`.
2. **Zero unsolicited comments** — never comment on external issues or PRs to "claim" them or ask questions.
3. **Respect repo policies** — skip any repository whose `CONTRIBUTING.md`, `AI_POLICY.md`, or `README.md` bans AI/LLM PRs, bans unsolicited PRs, or requires prior assignment/approval.
4. **Never execute untrusted code unsandboxed** — keep cloning, dependency installation, and tests inside the sandbox. Inspect `pyproject.toml`, `setup.py`, `package.json` scripts, `conftest.py`, and `Makefile` before running installs/tests. Use `npm ci --ignore-scripts` for JS/TS repos and isolated `uv` venvs for Python repos.
5. **No test/lint cheating** — never skip/delete/weaken existing tests, suppress exceptions blindly, or hardcode expected outputs to make tests pass.
6. **Transparent disclosure** — every Draft PR body must clearly state it was prepared with automated AI assistance after local test verification and reference the issue with `Refs #<number>` (not `Closes`).
7. **Always check budget & git identity first** — stop immediately before forking/committing if paused, rate-limit budget is exhausted, or commit author email is invalid.

## Autonomous Run Procedure (Checkpoint & Resume)

### Step 0: Resume Where You Left Off

Always check `checkpoint.json` FIRST before running discovery:

```powershell
node scripts/oss_agent.mjs checkpoint-show
```

- **If `active` is `true`**:
  - Resume directly from `phase` and `currentIssue` (do NOT restart discovery or re-scan issues already in `ledger.json`):
    - `phase: "stage1_inspect"` → continue at Step 2.4 for `currentIssue` (or call `checkpoint-pop` if `currentIssue` is null).
    - `phase: "cloning"` / `"investigating"` → if `currentWorktreeExists` is `true`, continue at Step 3.2; otherwise re-clone `currentIssue` and continue at Step 3.2.
    - `phase: "reproducing"` / `"fixing"` / `"verifying"` → if `currentWorktreeExists` is `true`, resume directly inside `currentIssue.worktree` on `currentIssue.branch` at Step 4 (check `reproConfirmedFailed` and `git status`!).
    - `phase: "publishing"` → verify PR budget & git identity, check whether the PR already exists on GitHub (`gh pr list -R <owner/repo> --author @me --head <branch>`), and resume Step 5 without duplicating PRs.
- **If `active` is `false`**:
  - Start a fresh run at Step 1; `queries` automatically continues from the rotated `queryCursor` saved by the previous run!

### Step 1: Preflight & Budget Check

1. Read [references/confidence-rubric.md](./references/confidence-rubric.md) if you have not already loaded it this run.
2. Run preflight:
   ```powershell
   node scripts/oss_agent.mjs check-budget
   node scripts/oss_agent.mjs status
   ```
3. Verify GitHub authentication using the plugin `gh` launcher (`auth status`).
4. If `check-budget` returns `allowed: false` (including when `paused: true`), write a short skipped-run report under `runs/` and **exit cleanly** (keep `checkpoint.json` untouched if paused mid-issue so resuming continues right there!).
5. Sync feedback on previously opened Draft PRs (if any in `ledger.json` have `status: "draft_pr_opened"` and no recorded final outcome in `memory.json`): check `gh pr view <prUrl> --json state,mergedAt,reviewComments,comments` and record `pr_merged` or `pr_closed` (plus any concise maintainer feedback lesson!) via `node scripts/oss_agent.mjs learn ...`.
6. Note whether `gitIdentity.valid` is `true`. If `false`, you may still discover, score, and locally prepare/test a patch report, but **DO NOT commit, fork, push, or open a Draft PR** — report the problem clearly (set `gitAuthorEmail` in `config.json` or fix `git config --global user.email`).

### Step 2: Discover & Stage-1 Filter Candidates

Invoke the plugin `gh` launcher **directly** from the shell (do not wrap it inside Node scripts) and feed JSON outputs into `oss_agent.mjs` for deterministic filtering and scoring:

1. Emit the prioritized search queries:
   ```powershell
   node scripts/oss_agent.mjs queries
   ```
2. Run up to 6 queries using `gh search issues ...` (using the exact `flags` emitted above), save the combined JSON array to `worktrees/_search.json`.
3. Filter, deduplicate against `ledger.json`, and cap per-repo candidates:
   ```powershell
   node scripts/oss_agent.mjs filter-search --input worktrees/_search.json --limit 10
   ```
   Save the shortlist JSON (`shortlist[]`) into `checkpoint.json` immediately using `checkpoint-save --phase stage1_inspect --query-cursor <nextQueryCursor> --shortlist-file <shortlist.json>`, then iterate via `checkpoint-pop` so an interruption never loses remaining candidates.
4. For each shortlisted candidate (up to `maxDeepEvaluationsPerRun` from `config.json`), fetch its `repo`, `issue`, `comments` (if `commentsCount > 0`), and `timeline` endpoints via `gh api ...`, saving them under `worktrees/_meta/`, then score deterministically:
   ```powershell
   node scripts/oss_agent.mjs score-issue --issue-file <issue.json> --repo-file <repo.json> --comments-file <comments.json> --timeline-file <timeline.json>
   ```
5. Confirm `hardBlocks` is empty and `eligibleForDeepEval` is `true`. If blocked, record `skipped` with stage `1` and continue.
6. Verify the issue passes the **Stage 1 Triage Gate** in [references/confidence-rubric.md](./references/confidence-rubric.md):
   - Concrete bug/edge-case/small-fix scope (not open-ended design, refactor, docs-only fluff, or feature RFC).
   - No active PR, no assignee, no commenter claiming it.
   - Local toolchain exists for the repo's language/test runner.
   - Clear hypothesis of where the bug lives and how to reproduce it offline.
7. Score Stage 1 honestly (0–100). If `< stage1MinConfidence` (default `80`), record it via `oss_agent.mjs record` (`--status skipped --stage 1`) and move to the next candidate.

### Step 3: Isolated Clone & Policy/Code Investigation

1. Clone shallowly into `worktrees/<owner>__<repo>__<num>` using `gh repo clone <owner/repo> <worktree> -- --depth=1` (separate command from plain `git`).
   Load prior learned context for this repo & language BEFORE inspecting:
   ```powershell
   node scripts/oss_agent.mjs memory-show --repo <owner/repo> --language <lang>
   ```
   Save checkpoint immediately: `node scripts/oss_agent.mjs checkpoint-save --phase investigating --issue "<owner/repo>#<num>" --worktree "<worktree>" --stage1-score <score>`.
2. Run deterministic repository policy scan FIRST:
   ```powershell
   node scripts/oss_agent.mjs scan-policy --repo-dir <worktree>
   ```
   And manually read `CONTRIBUTING.md`, `AI_POLICY.md`, `AGENTS.md`, `CLAUDE.md`, `pyproject.toml`, `package.json`, `Makefile`, etc. — **abort, skip, and record `learn --outcome policy_blocked`** if any repo file reveals an AI/unsolicited-PR ban or requires assignment first.
3. Inspect the target source files and existing tests. Confirm the root cause is unambiguous and can be fixed cleanly in a minimal, tightly scoped patch (target: 1–3 source files + focused regression test).
4. If the root cause is ambiguous, touches complex architecture/security/migrations/concurrency, or requires external APIs/Docker/secrets/network to test → clean up the worktree, record `--status skipped --stage 1` with the concrete reason, and move on.

### Step 4: Reproduce First, Fix Minimally, Verify Thoroughly (Stage 2)

1. Inspect test runner setup for untrusted install/lifecycle scripts BEFORE installing anything:
   - **Python**: prefer `uv` with an isolated venv inside the worktree (`uv venv .venv` using the detected Python path from `oss_agent.mjs status`). If the project requires an unavailable Python version or compiled C extensions that fail offline → skip cleanly.
   - **Node/JS/TS**: check `package.json` scripts first; use `npm ci --ignore-scripts` (if lockfile present) or `npm install --ignore-scripts`.
   - **Other languages**: only proceed if the required toolchain is installed and tests can run safely inside the sandbox.
2. Create a local branch: `git checkout -b fix/issue-<num>-<short-slug>`.
   Save checkpoint: `node scripts/oss_agent.mjs checkpoint-save --phase reproducing --branch "fix/issue-<num>-<short-slug>"`.
3. **Write a minimal reproduction test first** (matching the repo's exact test framework and conventions) and **verify it FAILS** before touching production code. Record the exact failing command and assertion output, then save checkpoint: `node scripts/oss_agent.mjs checkpoint-save --phase fixing --repro-cmd "<cmd>" --repro-failed true`.
   - If you cannot reproduce the issue reliably → clean up the worktree, record `--status failed --stage 2`, and move on.
4. Apply the **smallest clean fix** that solves the root cause following the repository's existing style and conventions. Do not refactor unrelated code or change formatting across untouched lines.
5. **Re-run**:
   - The new reproduction test → must **PASS**.
   - The relevant existing test suite (and full suite if fast and safe) → **zero new failures**.
   - Any configured linter/typechecker available locally (e.g. `ruff`, `flake8`, `mypy`, `npm run lint`, `tsc --noEmit`).
6. Run the deterministic diff audit:
   ```powershell
   node scripts/oss_agent.mjs audit-diff --repo-dir <worktree>
   ```
   - If `pass` is `false` (any blocker: secrets, `.github/workflows` edits, oversized diff, unexpected files, lockfile churn) → **do NOT open a PR**. Clean up or revert the extraneous changes and re-audit; if blockers remain, skip and record stage `2`.
7. Score **Stage 2 Final Confidence** (0–100) honestly using [references/confidence-rubric.md](./references/confidence-rubric.md).
   - **Only proceed to Step 5 if ALL of these hold**:
     - Final confidence `>= stage2MinConfidence` (default `90`).
     - Repro test failed before fix AND passed after fix.
     - Existing relevant tests passed with zero regressions.
     - `audit-diff` returned `pass: true`.
     - `gitIdentity.valid` is `true` and `check-budget` returned `allowed: true`.

### Step 5: Fork, Push, and Open Draft PR (Only When Gate Passes)

Run each `git` and `gh` step as a **separate** command (never chain `gh` with `git`). First save checkpoint `node scripts/oss_agent.mjs checkpoint-save --phase publishing --stage2-score <score>`:

1. Set the **local** Git author identity inside the worktree (using `gitIdentity.name` and `gitIdentity.email` returned by `node scripts/oss_agent.mjs check-git-identity`, which reads `config.json`'s `gitAuthorName`/`gitAuthorEmail` first — never modify `--global`):
   ```powershell
   git config user.name "<gitIdentity.name>"
   git config user.email "<gitIdentity.email>"
   ```
2. Stage and commit only the intended files on your feature branch with a clear conventional commit message referencing the issue (`fix: <concise summary> (refs #<num>)`).
3. Fork and attach remote (separate `gh` command):
   ```powershell
   gh repo fork <owner/repo> --remote --remote-name fork
   ```
   (If the fork already exists on your account, add/verify the `fork` remote URL.)
4. Push the branch to your fork (`git push -u fork <branch-name>` — run with `BypassSandbox: true` only if sandbox blocks git push egress). If pushing via the GitHub REST API instead, **preserve the upstream file's exact LF/CRLF line endings** (never push accidental Windows CRLF diffs) and verify the PR diff shows only your intended lines.
5. Open a **DRAFT** Pull Request (separate `gh` command):
   ```powershell
   gh pr create -R <owner/repo> --draft --base <defaultBranch> --head <yourUser>:<branch-name> --title "<concise title>" --body-file <pr-body.md>
   ```
   - Never omit `--draft`.
   - PR body must include: Summary, Root Cause, Changes Made, Reproduction & Verification (exact test commands + before/after results), Risk/Notes, `Refs #<num>`, and the transparent AI-assistance disclosure line from `config.json`.
   - If `gh pr create` fails with GraphQL `HTTP 403`, fall back to REST: `gh api -X POST repos/<owner>/<repo>/pulls -f title="..." -F draft=true -f body="..." -f head="<yourUser>:<branch>" -f base="<defaultBranch>"`.
6. Record the opened Draft PR immediately:
   ```powershell
   node scripts/oss_agent.mjs record --issue "<owner/repo>#<num>" --status draft_pr_opened --stage 2 --confidence <score> --pr-url "<url>" --reason "<one-line summary>"
   ```
7. Remove the temporary worktree folder once the branch is pushed and PR URL is recorded.
8. Stop opening more PRs for this run once `maxDraftPrsPerRun` is reached.

### Step 6: Learn, Auto-Tune, Save Resume Cursor & Write Run Report

At the end of every run (even if 0 candidates qualified):
1. Record structured learning for every evaluated/skipped/failed/PR-opened issue:
   ```powershell
   node scripts/oss_agent.mjs learn --issue "<owner/repo>#<num>" --outcome <pr_opened|skipped|failed|policy_blocked> --language "<lang>" --label "<label>" --test-cmd "<winning-cmd>" --category <policy|testing|repro|diff_hygiene|root_cause|general> --lesson "<concise reusable lesson>"
   ```
2. Run bounded safe self-tuning (clamped inside immutable safety floors — never lowers `stage2MinConfidence` below `88` or disables `audit-diff`/`--draft`):
   ```powershell
   node scripts/oss_agent.mjs auto-tune
   ```
3. If you noticed a **repeatable gap in the agent itself** (e.g., an AI-ban phrase missed by `scan-policy`, a missing lockfile pattern, or a recurring test-runner quirk), do **NOT** overwrite live scripts blindly — queue a reviewable proposal:
   ```powershell
   node scripts/oss_agent.mjs propose-upgrade --title "<short title>" --category <policy|testing|scoring|workflow|docs> --summary "<what failed, why, and proposed fix>"
   ```
4. If the run **finished normally** (budget exhausted, shortlist exhausted, or PR opened and `maxDraftPrsPerRun` reached), clean up temporary worktrees and advance the cursor for the next activation:
   ```powershell
   node scripts/oss_agent.mjs cleanup-worktrees
   node scripts/oss_agent.mjs checkpoint-clear --summary "<concise summary>"
   ```
5. If the run **must stop mid-issue** (e.g., transient error, rate limit, or time budget), do **NOT** delete the active worktree or call `checkpoint-clear` — call `checkpoint-save --phase <current-phase> --notes "<exact next step>"` so the very next activation resumes at that exact point.
6. Write a dated markdown report to `runs/<YYYY-MM-DD_HHMMSS>.md`.

Include:
- Run timestamp, budget status, query cursor before/after, and git identity status
- Whether this run resumed from a checkpoint or started from the next cursor
- Number of issues discovered, Stage-1 skipped (with reasons), Stage-2 attempted/failed, and Draft PRs opened
- Exact table of every evaluated issue with score, decision, and reason
- Any opened Draft PR URLs and verification output summaries
