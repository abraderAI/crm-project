# Claude Code Instructions

[AGENTS.md](AGENTS.md) is the single source of truth for the CRM project's repository rules, layout, and commands. Read it before making changes.

## `/coding` Workflow & Fail-Closed Gates

Follow [`.agents/skills/coding/SKILL.md`](.agents/skills/coding/SKILL.md) (also exposed as `/coding` via `.claude/skills/coding/SKILL.md`) for every source-code change:

1. **File an x-brief first** in [`docs/x-briefs/`](docs/x-briefs/README.md) (`XB-NNN-<slug>.md` from [`docs/x-briefs/TEMPLATE.md`](docs/x-briefs/TEMPLATE.md)) with `## User Stories`, `## Acceptance Criteria`, and `## Pre-PR Review Log`.
2. **Write durable code + fail-closed CI tests** (no skipped/weakened tests, no swallowed errors; update `contracts/golden/` when wire schemas change).
3. **Run the 4-role Pre-PR Iterative Adversarial Review Loop** (Reviewer 1 -> Skeptic Challenger -> P0/P1 Bug Fixer -> Reviewer 2, up to 10 cycles) and log each cycle in the x-brief.
4. **Verify locally before opening a PR:** run `task gates` and `task check`.
