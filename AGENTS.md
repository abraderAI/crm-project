# Agent Instructions

DEFT Evolution CRM (`abraderAI/crm-project`, V1) — a full-stack CRM and community platform: Go REST API (SQLite, OpenAPI) in `api/`, Next.js frontend in `web/`, embeddable chat widget in `widget/`, TypeScript agent in `agent/`, and Docker/Fly deployment config in `docker/` and `fly*.toml`.

## Key Rules

- Use `task` for everything — never run `go test`, `npm test`, etc. directly
- Run `task gates` and `task check` and ensure they fully pass before creating any PR
- TDD: write tests first, watch fail, implement, refactor
- ≥85% test coverage required on all code
- Conventional commits format (https://www.conventionalcommits.org)
- File names use hyphens, not underscores
- Secrets go in `secrets/` with `.example` templates

## `/coding` Workflow & Fail-Closed Gates

Every source-code change follows `.agents/skills/coding/SKILL.md`:

1. **Plan → Refine User Stories → File an x-brief** (`docs/x-briefs/XB-NNN-<slug>.md`) before editing source code (must contain `## User Stories`, `## Acceptance Criteria`, and `## Pre-PR Review Log`).
2. **Durable Code + Fail-Closed CI Tests** wired into `Taskfile.yml` and GitHub Actions (plus `contracts/golden/` fixtures when wire schemas change).
3. **Pre-PR Iterative Adversarial Review Loop** (Reviewer 1 → Skeptic Challenger → P0/P1 Bug Fixer → Reviewer 2, up to 10 cycles) recorded in the x-brief's `## Pre-PR Review Log`.
4. **Local Gates:** Run `task gates` (gate self-tests + Anti-Cheat Test Integrity + Secret & Sandbox Security + Doc & Diagram Hygiene + Code-PR x-brief + Shared Golden Wire Contracts) and `task check` before opening a PR.

## Pre-PR Review Policy

The `/coding` **4-role Iterative Adversarial Review Loop** (`.agents/skills/coding/SKILL.md`, with Reviewer 1 covering all four lenses: A acceptance+tests, B bug hunt, C stealth/secrets/log leaks, D regression+extra scope) is the **single canonical pre-PR review step** across all agent hosts.

## Project Specification

See `docs/SPECIFICATION.md` and the add-on `docs/SPECIFICATION-*.md` files for the implementation plans.
The current phase or task to implement is specified in the GitHub Actions workflow prompt.
