# Autonomous OSS Issue Solver

Public repository for [`dontknowtoknown-creator`](https://github.com/dontknowtoknown-creator) ·
**Public Page:** https://dontknowtoknown-creator.github.io/github-issues-agent/

An autonomous, policy-respectful GitHub issue-solving agent that picks up issues
**only when confident**, verifies minimal fixes with a reproduction test first,
opens **Draft PRs only**, and resumes exactly where it left off using
`checkpoint.json`.

## Web Control Panel (Local)

Double-click `start_dashboard.cmd` (or run `node web/server.mjs`) and open
`http://127.0.0.1:4747` in your browser to operate the agent with buttons:
Pause/Resume, Scan Issues (Live), Preflight Check, Preview Queries, Copy Run
Prompt, Clean Worktrees, Reset Cursor, Clear Checkpoint, Config Editor, Issue
Ledger, and Run Report viewer.

> The public GitHub Pages site (`docs/index.html`) is a static showcase and
> client-side `config.json` generator. Live agent controls run strictly on
> `127.0.0.1:4747` for security.

## Quick Setup

```powershell
git clone https://github.com/dontknowtoknown-creator/github-issues-agent.git
cd github-issues-agent
cp config.example.json config.json   # set gitAuthorName / gitAuthorEmail (gitignored)
node scripts/oss_agent.mjs init
node scripts/oss_agent.mjs status
```

## Layout

- `SKILL.md` — Autonomous end-to-end runbook (checkpoint/resume, triage, solve, Draft PR).
- `references/confidence-rubric.md` — Two-stage confidence rubric & etiquette rules.
- `scripts/oss_agent.mjs` — Zero-dependency Node.js CLI helper (checkpoint, query rotation, policy scan, scoring, diff audit, budget/ledger).
- `web/server.mjs` & `web/index.html` — Zero-dependency local control panel (`127.0.0.1:4747`).
- `start_dashboard.cmd` — Windows one-click launcher for the local dashboard.
- `docs/index.html` — Static GitHub Pages site & interactive `config.json` generator.
- `config.example.json` — Clean template (copy to gitignored `config.json`).
- Runtime-only (gitignored): `config.json`, `ledger.json`, `checkpoint.json`, `memory.json`, `upgrades/`, `runs/`, `worktrees/`.

## Self-Learning & Safe Self-Upgrading

- **Persistent memory (`memory.json`)**: tracks per-repo trust scores, winning test commands, auto-blocked repos (policy bans or repeated unmerged PRs), `(language, label)` success rates, and reusable lessons loaded before evaluating new issues.
- **Bandit-ranked discovery**: `queries` exploits the highest-converting buckets while rotating unexplored ones.
- **Bounded auto-tuning (`auto-tune`)**: adjusts confidence thresholds based on real merge/close rates strictly inside immutable safety floors (`stage1: 75–95`, `stage2: 88–98`) — never lowers safety or disables `--draft` / secret scanning / policy checks.
- **Reviewable code upgrades (`propose-upgrade` / `decide-upgrade`)**: queues improvement proposals under `upgrades/` for approval inside the dashboard's **Learning & Upgrades** tab instead of blindly rewriting live code.

## Quick Commands

```powershell
# Check status, budget, detected toolchains, and git identity
node scripts/oss_agent.mjs status

# Check exact resume checkpoint
node scripts/oss_agent.mjs checkpoint-show

# Print prioritized search queries to run via gh CLI (continues from saved queryCursor)
node scripts/oss_agent.mjs queries

# Filter raw search output JSON against ledger, cooldowns, and per-repo cap
node scripts/oss_agent.mjs filter-search --input worktrees/_search.json --limit 10

# Check weekly/daily PR budget
node scripts/oss_agent.mjs check-budget

# Clean leftover temporary worktrees
node scripts/oss_agent.mjs cleanup-worktrees
```

## Safety Guarantees

- **Strict two-stage gate**: Stage 1 triage `>= 80/100`, Stage 2 post-verification `>= 90/100`.
- **Repro-first**: A regression test must fail before the fix and pass after, with zero new test regressions.
- **Draft PRs only**: Always opens Draft PRs (`--draft`) with `Refs #<num>` and transparent AI-assistance disclosure — never auto-merges or posts unsolicited claiming comments.
- **Policy respect**: Automatically reads `CONTRIBUTING.md`, `AI_POLICY.md`, `AGENTS.md`, and `README.md` to skip repos banning AI/unsolicited PRs or requiring assignment first.
- **Rate limits**: Defaults to max `1` Draft PR per run/day, max `2` per rolling 7 days, and `14`-day cooldown per repository.

## Dedicated Email for This Agent

Set `gitAuthorEmail` (and optionally `gitAuthorName`) in your local
`config.json` to use a separate email just for this agent without changing your
global Git config. The agent applies it locally inside each temporary worktree
before committing. If left empty, it falls back to `git config --global user.email`.
