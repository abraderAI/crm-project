# XB-001: Uninstall Directive and Adopt the /coding Workflow with Fail-Closed CI Gates

- **Status:** `ready-for-pr`
- **Owner:** `abraderAI/crm-project`
- **Created:** `2026-12-09`
- **Related Issue / PR:** `TBD`

## Context & Goal

The CRM project was bootstrapped with the Deft Directive framework as a `deft` git submodule (`deftai/directive`), a Directive-generated `PROJECT.md`, an `AGENTS.md` that routes agents into `deft/*.md`, and three Oz agent workflows that re-clone `deftai/directive` before every run. This change removes that install and replaces it with a lightweight, zero-dependency `/coding` workflow skill, a `docs/x-briefs/` pipeline, and four fail-closed CI gates run through `task gates` and a new `Repo Gates` GitHub Actions workflow. It also adds a fifth gate, Shared Golden Wire Contracts: canonical JSON fixtures in `contracts/golden/` for the payloads that cross the Go API ↔ `web/` / `widget/` boundary (RFC 7807 errors, paginated list envelope, chat session, chat message response, chat WebSocket frames), validated by a zero-dependency Node gate, decoded strictly into the real Go structs, and passed through the real TS consumers so wire schemas never drift without codegen. Historical specs, PRDs, `vbrief/`, `history/`, and the product's own `deft` CLI binary are out of scope and unchanged.

## User Stories

- **US-1:** As an engineer or AI coding agent working in the CRM project, I want the Directive submodule, `PROJECT.md` template, and `deft/*.md` routing removed so agents and CI no longer depend on an external framework checkout.
- **US-2:** As a maintainer running the Oz agent workflows (`implement.yml`, `rbac-user-tiers.yml`, `admin-ui-completeness.yml`), I want them to stop cloning `deftai/directive` and instead point agents at `AGENTS.md` and the `/coding` skill so the workflows keep working without the submodule.
- **US-3:** As a maintainer, I want zero-dependency fail-closed gates (`scripts/gates/*.mjs` with `*.test.mjs` self-tests) wired into `task gates`, `task check`, and CI so test bypasses, swallowed exit codes, committed secrets, unsafe sandboxes, broken docs, and missing x-briefs fail loudly.
- **US-4:** As a maintainer, I want the wire payloads shared by the Go API and its TS consumers pinned by golden fixtures that both sides test against so a renamed, added, or removed field fails CI on whichever side drifted.

## Acceptance Criteria

- [x] AC-1: The `deft` submodule and `.gitmodules`, `PROJECT.md`, the `deft/` `.dockerignore` entry, and the `deft/*.md` routing in `AGENTS.md` are removed; the genuine project rules in `AGENTS.md` are kept.
- [x] AC-2: `implement.yml`, `rbac-user-tiers.yml`, and `admin-ui-completeness.yml` no longer init or clone `deftai/directive`, and their agent prompts reference `AGENTS.md` and `.agents/skills/coding/SKILL.md` instead of "the deft files it references".
- [x] AC-3: `.agents/skills/coding/SKILL.md` exists with valid frontmatter; `.claude/skills/coding/SKILL.md` is a relative symlink to it; `.cursor/rules/coding-workflow.mdc`, `.github/copilot-instructions.md`, `.github/pull_request_template.md`, `CLAUDE.md`, and `AGENTS.md` route agents to it.
- [x] AC-4: `scripts/gates/` contains `test-integrity-gate.mjs`, `security-sandbox-gate.mjs`, `doc-hygiene-gate.mjs`, and `xbrief-gate.mjs`, each with a `.test.mjs` suite; `xbrief-gate.mjs` classifies `api/`, `web/`, `widget/`, `agent/`, `scripts/`, `contracts/`, `docker/`, `.cursor/`, `.github/workflows/`, `Taskfile.yml`, and `fly*.toml` as source.
- [x] AC-5: `Taskfile.yml` exposes `gates:test`, per-gate tasks, `gates`, and `verify:gates`, and `task check` runs `gates` first.
- [x] AC-6: `.github/workflows/repo-gates.yml` runs all gate self-tests and gates on every PR and push to `main` on `ubuntu-latest` with `timeout-minutes`, pinned action SHAs, and `contents: read` permissions.
- [x] AC-7: Pre-existing gate violations are resolved without weakening any gate: malformed `||`-prefixed GFM table rows in `README.md` are fixed, and the conditional `test.skip` in `web/e2e/io-channels.spec.ts` (widget bundle not built) carries an explicit `// skip-ok:` justification.
- [x] AC-8: `contracts/golden/` holds `problem-details.json`, `list-response.json`, `chat-session.json`, `chat-message-response.json`, and `ws-chat-frame.json` (each exactly `{contract, version, cases:[{name, payload}]}` with canonical and optional-field-absent edge cases) plus a `README.md` citing each contract's Go producer and TS consumer.
- [x] AC-9: `scripts/gates/wire-contracts-gate.mjs` fails closed on a missing/empty dir, malformed JSON, unknown contract, unknown envelope/case/payload keys, duplicate case names, and per-contract schema violations; `wire-contracts-gate.test.mjs` has positive and negative self-tests for every validator and source-sync checks against `widget/src/chat.ts`, `widget/src/widget.ts`, and `api/internal/channel/chat`.
- [x] AC-10: Both sides are enforced against the same fixtures: `api/internal/contracts/golden_test.go` decodes every case with `DisallowUnknownFields` into the real Go structs and requires a lossless re-encode (and byte-equal output from the `apierrors` helpers); `web/src/lib/wire-contracts.test.ts` and `widget/src/wire-contracts.test.ts` pass every case through the real `parseResponse`, `createSession`/`loadSession`, `sendMessage`, and `connectWebSocket` consumers with exhaustive `satisfies Record<keyof T, true>` key checks. The web `ProblemDetail` type gains the `errors` field the Go producer already emits.
- [x] AC-11: `task gates:wire-contracts` (Node gate + `go test -race ./internal/contracts/...`) runs inside `task gates`, and `repo-gates.yml` runs the Node and Go `-race` wire-contract steps with a pinned `actions/setup-go`.

## Guardrails & Non-Goals

- **Guardrails:**
  - Zero third-party dependencies added for gates.
  - No gate rule is weakened to make existing content pass.
  - The product's own `deft` CLI (`api/cmd/cli`, `task cli:build`) is unchanged.
- **Non-Goals:**
  - Removing or migrating `vbrief/`, `history/`, `docs/PRD*.md`, `docs/SPECIFICATION*.md`, or `docs/postmortem-vbrief-failures.md`.
  - Pinning third-party actions or hardening the existing Oz agent workflows beyond removing the Directive checkout.

## Verification Plan

- Gate self-tests: `node --test scripts/gates/*.test.mjs`
- Unified gates: `task gates`
- Wire contracts: `task gates:wire-contracts`; consumer tests via `task web:test` / `task widget:test`
- Repo checks: `task check`

## Pre-PR Review Log

| Cycle | Reviewer 1 | Skeptic Challenger | P0/P1 Fixes Applied | Reviewer 2 Verdict |
|---|---|---|---|---|
| 1 | Self-review of the uninstall + gates diff: 0 P0; 1 P1 (Oz workflows still told agents to follow "the deft files" after the checkout was removed) | Confirmed the P1; confirmed the workflows are Oz phase pipelines, not Directive-only, so they are kept | Rewrote the prompt line to reference `AGENTS.md` and `.agents/skills/coding/SKILL.md` | PASS (0 P0, 0 P1; gate self-tests and all gates green) |
| 2 | Self-review of the wire-contracts addition: 0 P0; 1 P1 (web `ProblemDetail` lacked the `errors` field the Go `ValidationError` helper emits, so the consumer key check failed on the field-error fixture) | Confirmed the P1 against `api/pkg/errors/errors.go` and `web/src/lib/api-types.ts`; confirmed it is additive and optional | Added `ProblemFieldError` and `errors?` to the web `ProblemDetail` type | PASS (0 P0, 0 P1; injecting an unknown field into a fixture fails the Node gate, Go test, and TS test) |
| 3 | SLizard review response (deftcache#82, deftSE#91, visage-robocar-demo#6): 23 findings triaged with file/line evidence; 13 confirmed, 2 partly confirmed, 8 rejected as false positives | Re-checked each rejection; confirmed real bypasses: CSP unsafe-eval context missed after the token or in camelCase directives, secrets in unlisted extensions, split or property sandbox values, PEM boundaries, empty diff passing as docs-only, conflicting status, duplicate XB IDs, symlinked tests, multiline and constant-true skips | Hardened the four gate engines (now identical across repos; repo values moved to `scripts/gates/gates.config.json` with a strict fail-closed schema; shared `gates-common.mjs`); positive and negative self-tests for every fix; self-test fixtures assembled at runtime so no path exemptions remain | PASS (0 P0, 0 P1; `node --test scripts/gates/*.test.mjs` and every gate green) |
| 4 (SLizard round 2) | SLizard round 2 (visage-robocar-demo#6, DEFTinterfaceVX#477, procompanion#147, deft-visage-pages#94): 22 findings triaged with file/line evidence; 8 confirmed, 14 rejected (2 stale, anchored to pre-hardening lines) | Re-checked each rejection on the current code; confirmed: infra files not classed as source, passing XB mentions in commit text counted as references, permissive status line, real PEM keys allowed in test paths, explicit `--files` targets outside the root scanned, always-true env/browser skip guards, escaped backtick mis-parsed, and in the wire gate invalid documents counted as validated plus symlinked contracts silently skipped | Kit engines: infra basenames are built-in source; only intentional refs count (`(XB-NNN)` / `XB-NNN:` in a title or subject, `X-Brief:` / `Refs:` trailers); strict status line (`xbrief-malformed-status`); PEM body in tests needs `pem-ok:`; `target-outside-root` / `symlink-escape` for explicit targets; guards need a specific `process.env.X` or a `browserName` comparison; positive and negative self-tests for each; shared wire-contracts engine part (identical in each repo): realpath-confined contracts dir, in-root symlinked contracts followed and broken/escaping/non-file entries reported, `validatedCount` counts only clean documents plus new `checkedCount`, 3 engine self-tests; validator registry untouched | PASS (0 P0, 0 P1; `node --test scripts/gates/*.test.mjs` and every gate green) |
| 5 (SLizard round 3) | SLizard round 3 (visage-robocar-demo#6, deftvisage#2607, deft-visage-pages#94, DEFTinterfaceVX#477, procompanion#147): 6 P1 findings triaged with file/line evidence; 5 confirmed, 1 rejected as stated with its underlying gap addressed | Confirmed: test-integrity read explicit `--files` targets outside the root; a brief symlink could resolve outside `docs/x-briefs`; the round-2 reference parser missed the PR-template `x-brief:` line and bracketed/linked/list forms; `csp-ok`/`sandbox-ok`/`pem-ok` inside a string literal exempted a line. The fixture-prefix finding is by design (injected config), but nothing tested the real config | Shared `resolveExplicitTarget` in `gates-common.mjs` (security-sandbox + test-integrity; doc-hygiene already confined, rule aligned to `target-outside-root`); `xbrief-not-regular-file`; wider deliberate reference notation (prose still ignored); annotations honored only in comment text; new `gates-config.repo.test.mjs` checks the real config, with new `xbrief.nonSourceDirs` | PASS (0 P0, 0 P1; `node --test scripts/gates/*.test.mjs` and every gate green) |
