# XB-NNN: Short Imperative Title

- **Status:** `in-progress`
- **Owner:** `<name or handle>`
- **Created:** `YYYY-MM-DD`
- **Related Issue / PR:** `#NNN` (or `TBD`)

## Context & Goal

Describe the user or system problem, scope boundary, and desired outcome in 2-4 sentences.

## User Stories

- **US-1:** As a `<role>`, I want `<capability>` so that `<measurable outcome>`.
- **US-2:** As a `<role>`, I want `<guardrail or failure behavior>` so that `<safety/reliability invariant>`.

## Acceptance Criteria

- [ ] AC-1: `<specific, testable behavior or invariant>`
- [ ] AC-2: `<fail-closed edge case and automated regression test>`
- [ ] AC-3: `task gates` and `task check` pass with zero skipped or weakened tests.

## Guardrails & Non-Goals

- **Guardrails:** Fail-closed boundaries, auth/RBAC invariants, deterministic cleanup, and no unverified bypasses.
- **Non-Goals:** Explicitly list out-of-scope follow-ups.

## Verification Plan

- Unit / negative tests: `<commands>`
- Integration / E2E tests: `<commands>`
- Gates: `task gates`

## Pre-PR Review Log

| Cycle | Reviewer 1 | Skeptic Challenger | P0/P1 Fixes Applied | Reviewer 2 Verdict |
|---|---|---|---|---|
| 1 | Pending | Pending | None | Pending |
