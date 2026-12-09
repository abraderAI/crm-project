# GitHub Copilot Instructions

[`AGENTS.md`](../AGENTS.md) is the single source of truth for the CRM project's coding standards, layout, and pre-PR policy.

For every source-code change, follow [`.agents/skills/coding/SKILL.md`](../.agents/skills/coding/SKILL.md):

1. File an active x-brief in [`docs/x-briefs/`](../docs/x-briefs/README.md) (`XB-NNN-<slug>.md` from [`docs/x-briefs/TEMPLATE.md`](../docs/x-briefs/TEMPLATE.md)) with `## User Stories`, `## Acceptance Criteria`, and `## Pre-PR Review Log` before editing source code.
2. Write durable code with fail-closed automated tests (never `.skip`, `.only`, `continue-on-error: true`, or swallowed `|| true`) and keep `contracts/golden/` in sync when wire schemas change.
3. Run the 4-role Pre-PR Iterative Adversarial Review Loop (up to 10 cycles) and record it in the x-brief's `## Pre-PR Review Log`.
4. Run `task gates` and `task check` before opening a PR.
