# Two-Stage Confidence Rubric & Open-Source Etiquette Rules

Use this rubric strictly. When in doubt, **skip** — protecting repository
maintainers' time and the user's GitHub reputation always outweighs PR volume.

## Hard Disqualifiers (Immediate Skip — Score Ignored)

Skip immediately at Stage 1 or Stage 2 if **any** of the following apply:

1. **Repository policy violation**:
   - `CONTRIBUTING.md`, `AI_POLICY.md`, `README.md`, or issue template explicitly prohibits AI/LLM-generated PRs, bot PRs, or unsolicited external PRs.
   - Policy says "must be assigned before opening a PR" / "ask to be assigned first" / "wait for maintainer approval before submitting a PR" (this agent never posts unsolicited claiming comments).
   - Repo is archived, disabled, private, a mirror, or has no recognized open-source license.
2. **Issue already claimed or resolved**:
   - Has an assignee.
   - Has a linked PR, open cross-referenced PR in timeline, or a commenter saying they are working on it / opening a PR.
   - Labeled `wontfix`, `duplicate`, `invalid`, `question`, `discussion`, `rfc`, `blocked`, `needs triage`, `needs design`, `needs more info`, `on hold`, or `bounty` (unless user explicitly allowlists bounties).
3. **Unsafe or unverifiable scope**:
   - Security vulnerability report (should go through private disclosure, not public Draft PRs).
   - Requires modifying `.github/workflows/`, CI secrets, release scripts, auth/crypto primitives, database migrations, or billing/payment code.
   - Requires external paid APIs, Docker, GPU, cloud credentials, or manual GUI testing to reproduce/verify.
   - Required language toolchain or version is unavailable in the local sandbox.
4. **Budget / identity block**:
   - `check-budget` returned `allowed: false`.
   - `gitIdentity.valid` is `false` (invalid email blocks committing/pushing/PR creation).

## Stage 1 — Triage Confidence (0–100, Threshold: `>= 80`)

Score honestly before cloning or investing serious effort:

| Dimension | Max Pts | Full Points | Partial / Zero |
| :--- | :---: | :--- | :--- |
| **Clarity & Reproducibility** | 25 | Exact error trace / minimal repro snippet / expected vs actual behavior clearly stated | Vague report ("sometimes crashes"), screenshot-only, or missing repro steps (0–10) |
| **Scope & Locality** | 25 | Clearly points to a narrow bug/edge case likely fixed in 1–3 files and `<120` lines | Multi-module feature, refactor, or ambiguous design choice (0–10) |
| **Testability & Toolchain** | 20 | Language toolchain installed locally + repo uses standard runnable test suite (pytest, unittest, node test, jest, vitest, etc.) | Unusual build system, native C/Rust deps likely broken, or no tests exist (0–8) |
| **Repo Health & Policy** | 15 | Active repo (recent pushes), welcoming labels (`help wanted`/`good first issue`/`bug`), clear `CONTRIBUTING.md` with no AI/assignment block | Stale repo (>12 months) or unclear contribution rules (0–7) |
| **Low Competition & Alignment** | 15 | 0 assignees, 0 PR references, low comment count (≤10), maintainer confirmed bug is valid | Long debate (>15 comments), mixed opinions, unconfirmed report (0–5) |

**Gate Rule**: Proceed to clone & investigate only if `stage1Score >= 80` AND zero hard disqualifiers exist.

## Stage 2 — Pre-PR Verification Confidence (0–100, Threshold: `>= 90`)

Score honestly **after** reproducing, fixing, testing, and running `audit-diff`:

| Dimension | Max Pts | Full Points | Partial / Zero |
| :--- | :---: | :--- | :--- |
| **Repro-First Evidence** | 25 | Added/located minimal test that deterministically **failed before the fix** for the exact reported reason | Could not reproduce failure directly (0 — automatic skip!) |
| **Root Cause Certainty** | 25 | Understand the exact mechanism; fix directly addresses the root cause with zero guesswork or band-aids | Workaround, broad try/except, or "seems to pass now" (0–10) |
| **Test & Regression Coverage** | 25 | New test **passes** AND existing relevant suite passes (0 new failures); linters/typechecks pass if present | Unrelated test failures you cannot explain, or unable to run existing tests (0–10) |
| **Diff Minimality & Style** | 15 | `audit-diff` passes with 0 blockers; minimal diff matching repo idioms, docstrings, typing, and test layout | Touches unrelated files, noisy formatting, unnecessary abstractions (0–5) |
| **Edge-Case & Safety Review** | 10 | Checked boundary inputs (`None`, empty, unicode, error paths), backwards compatibility, and zero security regressions | Ignored obvious edge cases or altered public API contract silently (0–3) |

**Gate Rule**: Fork, push, and open a **Draft PR** ONLY if:
- `stage2Score >= 90`
- Repro test **failed before** AND **passed after**
- Zero new test regressions
- `audit-diff` returned `pass: true`
- `check-budget` returned `allowed: true` AND `gitIdentity.valid === true`

## Draft PR Body Template

```markdown
## Summary
Brief explanation of the fix for #<number>.

## Root Cause
Clear 2–4 sentence explanation of why the bug occurred.

## Changes Made
- `path/to/file`: what changed and why
- `path/to/test_file`: minimal regression test added

## Reproduction & Verification
- **Before fix**: `<exact test command>` -> failed with `<short actual error>`
- **After fix**: `<exact test command>` -> passed (`<summary>`)
- **Existing tests / checks**: `<exact commands>` -> passed (`<summary>`)

## Confidence & Notes
- Self-assessed verification confidence: `<score>/100`
- Scope: `<files> file(s), +<ins> / -<del>`

Refs #<number>

---
_Disclosure: This Draft PR was prepared with automated AI assistance after verifying the reproduction test and relevant local test suite. Please review carefully and feel free to close if it does not match project preferences._
```
