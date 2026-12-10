# XB-002: Harden Repo Gates for SLizard Round 4

- **Status:** `in-progress`
- **Owner:** `TBD`
- **Created:** `2026-12-09`
- **Related Issue / PR:** follow-up to crm-project PR (XB-001); `TBD`

## Context & Goal

SLizard round 4 reviewed the merged gate kit and found ways a change could slip past the fail-closed gates. A regex literal containing `/*` or a quote, or an unquoted `https://` in markup, made the comment stripper hide the rest of a file. Text files with "binary" extensions were never scanned for secrets. Some node:test option skips and multi-line Python skips were missed. Mutating `git`/`gh` commands could feed a CI pipe that ends in `|| true`. A failed `git log` counted as "no x-brief references". The goal is to close each confirmed gap in the shared engines, with positive and negative self-tests, without weakening any rule.

## User Stories

- **US-1:** As a reviewer, I want the secret, sandbox, and test-integrity scanners to read code the way a JS lexer does (regex literals, `scheme://` URLs) so that no construct can blind the scan of the lines after it.
- **US-2:** As a maintainer, I want secrets found in any text file whatever its extension, and skipped tests found however they are formatted, so that the gates cannot be dodged by renaming a file or splitting a line.
- **US-3:** As a CI owner, I want only read-only commands allowed to feed an exit-swallowing pipe, and git failures in the x-brief gate reported with an actionable message, so that the gates fail closed instead of silently passing.

## Acceptance Criteria

- [x] AC-1: The shared `stripCodeCommentsLine` lexer (`gates-common.mjs`, used by security-sandbox and test-integrity) treats `/re/` regex literals and `scheme://` URLs as code; real `//` and `/* */` comments still hide their text, and division is unchanged.
- [x] AC-2: Binary files are recognized by content (NUL byte in the first 8 KiB, or non-UTF-8 bytes under a usually-binary extension); only lockfiles are skipped by path, so a text `.db`/`.bin`/`.pdf` with a live key fails the security gate.
- [x] AC-3: node:test `describe`/`it`/`test`/`suite` options are parsed as a balanced argument (multi-line, nested, shorthand, quoted key, options-first); Python skips split across lines, `self.skipTest`, `raise SkipTest`, and bare `from pytest import skip` imports are flagged unless annotated `# skip-ok:`.
- [x] AC-4: A pipe that ends in `|| true` may be fed only by read-only `git`/`gh` queries and filters (no `sed -i`, `find -delete/-exec`); mutating `git push`, `gh pr merge`, or `gh api -X POST` are flagged.
- [x] AC-5: The x-brief gate fails with `git-log-failed` when commit messages cannot be read, and `git-base-missing` / `git-diff-failed` say how to fetch the base locally and in CI and name a shallow checkout.
- [ ] AC-7: `task gates` and `task check` pass with zero skipped or weakened tests.

## Guardrails & Non-Goals

- **Guardrails:** Every change tightens a rule; nothing is relaxed to pass. Each fix has a positive and a negative self-test, and fixtures are built at runtime so the engines scan their own tests with no exemptions.
- **Non-Goals:** No product code changes. The final-segment `gh pr edit` / `gh label create` exceptions stay (idempotent metadata operations). There is no base-ref fallback: CI already checks out with `fetch-depth: 0` and passes `--base "$BASE_SHA"`.

## Verification Plan

- Unit / negative tests: `node --test scripts/gates/*.test.mjs`
- Integration / E2E tests: each gate run on the real tree (`node scripts/gates/<gate>.mjs`)
- Gates: `task gates` (`node scripts/gates/xbrief-gate.mjs --base origin/main` references this brief)

## Pre-PR Review Log

| Cycle | Reviewer 1 | Skeptic Challenger | P0/P1 Fixes Applied | Reviewer 2 Verdict |
|---|---|---|---|---|
| 1 | SLizard round 4 on the merged gate PRs: 8 P1 findings triaged with file/line evidence; 5 confirmed, 1 confirmed and broader than stated (node:test options), 2 partly confirmed (CI pipe allowlist, base-ref resolution) | Re-checked the rejected parts: the final `gh pr edit` / `gh label create` exceptions are anchored and cannot hide a test or push failure; CI already uses `fetch-depth: 0` with the PR base SHA, so only the message needed fixing | Shared regex/URL-aware lexer; content-based binary detection; parsed node:test options; multi-line and runtime Python skips; read-only pipe sources; `git-log-failed` and actionable base-ref messages; positive and negative self-tests for each | PASS (0 P0, 0 P1; `node --test scripts/gates/*.test.mjs` and every gate green) |
