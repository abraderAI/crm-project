# x-briefs (`docs/x-briefs/`)

Every source-code pull request in the CRM project starts with a filed **x-brief** in `docs/x-briefs/XB-NNN-<slug>.md` before source code is edited.

## Naming & Lifecycle

- File name: `XB-NNN-<kebab-slug>.md` (3-digit zero-padded sequence, e.g., `XB-001-uninstall-directive-coding-gates.md`).
- Copy [`TEMPLATE.md`](TEMPLATE.md) when creating a new brief.
- Status values: `draft` | `in-progress` | `ready-for-pr` | `merged` | `superseded`.

## Required Sections (Enforced by CI)

The Code-PR x-brief Gate (`scripts/gates/xbrief-gate.mjs`) fails closed on any PR modifying source code unless an x-brief is included or referenced and contains non-empty content under all three required headings:

1. `## User Stories`
2. `## Acceptance Criteria`
3. `## Pre-PR Review Log`

## Workflow

See [`.agents/skills/coding/SKILL.md`](../../.agents/skills/coding/SKILL.md) for the full `/coding` pipeline:

1. Plan, refine user stories, and file `docs/x-briefs/XB-NNN-<slug>.md`.
2. Implement durable code and fail-closed regression tests wired into `Taskfile.yml` and CI.
3. Run the Pre-PR Iterative Adversarial Review Loop (Reviewer 1, Skeptic Challenger, P0/P1 Bug Fixer, Reviewer 2; up to 10 cycles) and record each cycle in `## Pre-PR Review Log`.
4. Run `task gates` and `task check`, then open a PR and verify green CI.
