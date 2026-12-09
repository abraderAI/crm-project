---
name: coding
description: Structured zero-dependency engineering pipeline for the DEFT Evolution CRM project (crm-project) — Plan, Refine User Stories, file a docs/x-briefs/XB-NNN-<slug>.md brief, write durable code with fail-closed CI regression tests, run the 4-role iterative adversarial pre-PR review loop (up to 10 cycles), and pass task gates + task check before opening a PR.
---

# `/coding` Workflow Skill

Follow this pipeline for every source-code change in `crm-project`. Do not skip stages, weaken tests, or bypass fail-closed gates.

> **Using `pi.dev` / `pi-coding-agent` (`py-dev`)?** Trust this repository (`/trust` or `--approve`) so `.agents/skills/` loads automatically.

## Stage 1: Plan -> Refine User Stories -> File an x-brief

Before editing any source code (`api/`, `web/`, `widget/`, `agent/`, `scripts/`, `docker/`, `.cursor/`, `.github/workflows/`, `Taskfile.yml`, `fly.toml`, `fly.web.toml`):

1. Inspect the relevant code, specs (`docs/SPECIFICATION*.md`), and tests so the plan rests on verified facts.
2. Refine clear **User Stories** (`US-1`, `US-2`, ...) and testable **Acceptance Criteria** (`AC-1`, `AC-2`, ...), including negative/fail-closed edge cases.
3. Determine the next sequential ID in `docs/x-briefs/` and create `docs/x-briefs/XB-NNN-<kebab-slug>.md` from [`docs/x-briefs/TEMPLATE.md`](../../../docs/x-briefs/TEMPLATE.md).
4. Ensure all three CI-enforced sections are populated:
   - `## User Stories`
   - `## Acceptance Criteria`
   - `## Pre-PR Review Log`

## Stage 2: Durable Code + Fail-Closed CI Tests

1. Write durable, explicit production code:
   - Explicit error handling (never silent catch blocks or swallowed errors).
   - Strict boundary validation and fail-closed defaults on auth, RBAC, iframe sandboxes, and user-facing inputs.
   - Deterministic cleanup for timers, event listeners, AbortControllers, WebSockets, and temp files.
2. Write fail-closed automated tests:
   - Deterministic offline mocks (no flaky external network calls).
   - Positive **and** negative regression tests proving future regressions fail loudly.
   - Never use `.skip`, `.only`, `xit`, `xdescribe`, `test.fixme`, bare `t.Skip()`, `continue-on-error: true`, or swallowed `|| true` in test/lint/build steps.
   - Wire domain-specific regression tests (Go `-race` and fuzz tests, Vitest, Playwright, AST/static checks, golden wire contracts) into `Taskfile.yml` and CI.
3. Update or add shared golden wire fixtures in `contracts/golden/` whenever backend/frontend wire payloads change (Go API ↔ `web/` / `widget/`), and keep the Node gate validator, the Go `api/internal/contracts/golden_test.go` test, and the TS consumer tests (`web/src/lib/wire-contracts.test.ts`, `widget/src/wire-contracts.test.ts`) in sync.

## Stage 3: Pre-PR Iterative Adversarial Review Loop (Max 10 Cycles)

Before pushing or opening a PR, run the 4-role adversarial review loop using isolated subagents (a read-only review subagent such as `research` / `Explore` for review roles, and a write fixer subagent such as `self` / `general-purpose` — or the main session when subagents are unavailable — for the fixer role). Track `cycle = 1..10`:

1. **Reviewer 1 (read-only review subagent, e.g., `research` / `Explore`):**
   - Audits the full diff (`git diff origin/main...HEAD` plus untracked files) against the filed `docs/x-briefs/XB-NNN-*.md` brief and repo guardrails across all four lenses:
     - **A — Acceptance & Tests:** Every x-brief AC is met and covered by tests that fail without the change.
     - **B — Bug Hunt:** Off-by-one, nulls, races, swallowed errors, wrong defaults, broken types, inverted conditions.
     - **C — Stealth, Secrets & Log Leaks:** Tokens/keys/PII, unsafe sandboxes/CSP, log/error leaks, debug leftovers.
     - **D — Regression & Scope:** Regressions, weakened/skipped tests, out-of-scope drift.
   - Classifies every finding as `P0` (security, data loss, crash, broken auth/RBAC, broken CI gate), `P1` (functional bug, race/leak, missing fail-closed validation, weak/cheated test, AC gap), or `P2` (minor polish/maintainability).
2. **Skeptic Challenger (read-only review subagent, e.g., `research` / `Explore`):**
   - Challenges every Reviewer 1 finding with file/line evidence to weed out false positives.
   - Independently hunts the full diff for any **missed P0/P1 bugs**, edge cases, or security holes.
   - Outputs the adjudicated list of **Confirmed P0/P1** findings and **Rejected** findings with rationale.
3. **P0/P1 Bug Fixer (write fixer subagent, e.g., `self` / `general-purpose`, or the main session when subagents are unavailable — only if any confirmed P0/P1 exists):**
   - Fixes the root cause of every confirmed P0 and P1 finding.
   - Adds fail-closed regression tests covering each fix.
   - Re-runs relevant unit tests and `task gates`.
4. **Reviewer 2 (read-only review subagent, e.g., `research` / `Explore`):**
   - Verifies every P0/P1 fix is complete, durable, and covered by regression tests.
   - Audits the updated diff for newly introduced regressions.
   - **Exit condition:** Zero remaining P0 or P1 findings.
   - **Loop condition:** If any P0 or P1 remains, increment `cycle` and restart at Reviewer 1. If `cycle === 10` and P0/P1 items still remain, **stop and prompt a human** to decide whether to continue additional cycles or push to PR.
5. **Log every cycle** in the x-brief's `## Pre-PR Review Log` table before pushing.

## Stage 4: Unified Local Gate -> GitHub PR -> Green CI

1. Run `task gates` (gate self-tests + Anti-Cheat Test Integrity + Secret & Sandbox Security + Doc & Diagram Hygiene + Code-PR x-brief + Shared Golden Wire Contracts Node/Go).
2. Run `task check` (Go fmt/lint/test/coverage + web fmt/lint/typecheck/coverage + widget build/coverage; note exact commands run if any step cannot run locally).
3. Update the x-brief status to `ready-for-pr`, commit cleanly, push, open the GitHub PR referencing `XB-NNN`, and watch CI until green.
