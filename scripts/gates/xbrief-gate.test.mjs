import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  extractXbriefStatus,
  extractIntentionalXbriefRefs,
  extractXbriefStatuses,
  isSourceCodePath,
  runXbriefGate,
  validateXbriefContent,
} from "./xbrief-gate.mjs";
import { validateGatesConfig } from "./gates-common.mjs";

// Self-tests never read a repo's real gates.config.json: they inject this fixture config.
const CONFIG = validateGatesConfig({
  schemaVersion: 1,
  xbrief: {
    sourcePrefixes: ["web/", "api/", "contracts/", ".cursor/"],
    sourceExactFiles: ["Taskfile.yml", "package.json"],
    nonSourceDirs: [],
  },
  docHygiene: { fixedDocFiles: ["README.md"], fixedDocDirs: [] },
  securitySandbox: { extraSkipDirs: [], generatedDirs: [] },
  testIntegrity: { extraSkipDirs: [] },
});
const run = (root, opts = {}) => runXbriefGate(root, { config: CONFIG, ...opts });

const VALID_BRIEF = [
  "# XB-001: Example",
  "",
  "- **Status:** `in-progress`",
  "",
  "## User Stories",
  "- As a user, I want X.",
  "",
  "## Acceptance Criteria",
  "- [ ] AC-1: Works.",
  "",
  "## Pre-PR Review Log",
  "| Cycle | Reviewer 1 | Skeptic | Fixes | Reviewer 2 |",
  "|---|---|---|---|---|",
  "| 1 | Clean | Clean | None | Pass |",
].join("\n");

function initTempGitRepo() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-git-"));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: tmp,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
      stdio: ["ignore", "pipe", "ignore"],
    });
  git(["init", "-q"]);
  git(["config", "commit.gpgsign", "false"]);
  fs.writeFileSync(path.join(tmp, "README.md"), "# Init\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "init"]);
  git(["branch", "-M", "main"]);
  git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return { tmp, git };
}

describe("xbrief-gate", () => {
  it("classifies source paths from injected config, built-in gate/workflow prefixes, and a code-extension backstop", () => {
    assert.equal(isSourceCodePath("web/src/app/page.tsx", CONFIG), true);
    assert.equal(isSourceCodePath("api/internal/auth/auth.go", CONFIG), true);
    assert.equal(isSourceCodePath("contracts/golden/problem-details.json", CONFIG), true);
    assert.equal(isSourceCodePath(".cursor/install.sh", CONFIG), true);
    assert.equal(isSourceCodePath("Taskfile.yml", CONFIG), true);
    // Built-in: the gate engines and their config are always source, whatever the repo config says.
    assert.equal(isSourceCodePath("scripts/gates/gates.config.json", CONFIG), true);
    assert.equal(isSourceCodePath(".github/workflows/repo-gates.yml", CONFIG), true);
    // Backstop (SLizard: source-path coverage gap): code outside configured prefixes is still source.
    assert.equal(isSourceCodePath("voice-agent/main.py", CONFIG), true);
    assert.equal(isSourceCodePath("newsvc/handler.rs", CONFIG), true);
    assert.equal(isSourceCodePath("docker/Dockerfile.prod", CONFIG), true);
    // Infrastructure / build definitions are source wherever they live (SLizard round 2).
    for (const infra of [
      "docker-compose.yml",
      "deploy/docker-compose.prod.yaml",
      "compose.yaml",
      "compose.override.yml",
      "Makefile",
      "tools/GNUmakefile",
      "mk/rules.mk",
      "Containerfile",
      "svc/Taskfile.yml",
      "justfile",
      "Procfile",
      "fly.toml",
      "fly.staging.toml",
      "infra/main.tf",
      "infra/prod.tfvars",
      "infra/backend.hcl",
    ]) {
      assert.equal(isSourceCodePath(infra, CONFIG), true, infra);
    }
    for (const notInfra of ["docs/compose-guide.md", "docker/README.md", "makefile-notes.txt", "config/app.toml", "data/compose.json"]) {
      assert.equal(isSourceCodePath(notInfra, CONFIG), false, notInfra);
    }
    // Docs and assets are not source.
    assert.equal(isSourceCodePath("docs/README.md", CONFIG), false);
    assert.equal(isSourceCodePath("README.md", CONFIG), false);
    assert.equal(isSourceCodePath("assets/logo.png", CONFIG), false);
    assert.equal(isSourceCodePath("xbrief/plan.xbrief.json", CONFIG), false);
    assert.throws(() => isSourceCodePath("web/a.ts"), TypeError);
  });

  it("fails closed when gates.config.json is missing or malformed", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-cfg-"));
    try {
      const missing = runXbriefGate(tmp, { changedFiles: ["README.md"] });
      assert.equal(missing.ok, false);
      assert.equal(missing.findings[0].rule, "gates-config-invalid");
      const bad = runXbriefGate(tmp, {
        changedFiles: ["README.md"],
        config: { schemaVersion: 1, xbrief: { sourcePrefixes: [] } },
      });
      assert.equal(bad.ok, false);
      assert.equal(bad.findings[0].rule, "gates-config-invalid");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes docs-only changes without requiring an x-brief", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-"));
    try {
      const res = run(tmp, { changedFiles: ["README.md", "docs/notes.md"] });
      assert.equal(res.ok, true);
      assert.equal(res.requiresXbrief, false);

      // An empty change set is never a docs-only pass (SLizard: git base handling).
      const empty = run(tmp, { changedFiles: [] });
      assert.equal(empty.ok, false);
      assert.equal(empty.findings[0].rule, "no-changed-files");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when source code changes without a filed or referenced x-brief", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-"));
    try {
      const res = run(tmp, { changedFiles: ["web/src/components/foo.tsx"] });
      assert.equal(res.ok, false);
      assert.equal(res.findings[0].rule, "xbrief-required");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes when source code changes include or reference an active x-brief via prTitle, prBody, or commit messages (P1-3)", () => {
    const { tmp, git } = initTempGitRepo();
    try {
      const briefRel = "docs/x-briefs/XB-001-example.md";
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, briefRel), VALID_BRIEF);

      const direct = run(tmp, {
        changedFiles: ["web/src/a.ts", briefRel],
      });
      assert.equal(direct.ok, true);
      assert.deepEqual(direct.briefFiles, [briefRel]);

      const byTitle = run(tmp, {
        changedFiles: ["api/internal/a.go"],
        prTitle: "feat(gates): implement brief (XB-001)",
      });
      assert.equal(byTitle.ok, true);
      assert.deepEqual(byTitle.briefFiles, [briefRel]);

      const byBody = run(tmp, {
        changedFiles: ["api/internal/a.go"],
        prBody: "Implements the brief.\n\nX-Brief: XB-001",
      });
      assert.equal(byBody.ok, true);
      assert.deepEqual(byBody.briefFiles, [briefRel]);

      // Default baseRef ("origin/main") resolves XB-001 from git commit messages without explicit options.baseRef
      fs.mkdirSync(path.join(tmp, "web/src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "web/src/a.ts"), "export const x = 1;\n");
      git(["add", "docs/x-briefs/XB-001-example.md"]);
      git(["commit", "-q", "-m", "docs: add brief"]);
      git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
      git(["add", "web/src/a.ts"]);
      git(["commit", "-q", "-m", "feat: implement feature (XB-001)"]);

      const fromCommitDefaultBase = run(tmp);
      assert.equal(fromCommitDefaultBase.ok, true);
      assert.deepEqual(fromCommitDefaultBase.briefFiles, [briefRel]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks spoofed headings inside code fences, multiline HTML-comment-only sections, and header-only empty tables (P1-3)", () => {
    const spoofedFence = [
      "# XB-002: Spoof",
      "```markdown",
      "## User Stories",
      "- fake",
      "## Acceptance Criteria",
      "- fake",
      "## Pre-PR Review Log",
      "- fake",
      "```",
    ].join("\n");
    const spoofFindings = validateXbriefContent("docs/x-briefs/XB-002-spoof.md", spoofedFence);
    assert.deepEqual(
      spoofFindings.map((f) => f.rule),
      [
        "xbrief-missing-section",
        "xbrief-missing-section",
        "xbrief-missing-section",
        "xbrief-missing-status",
      ],
    );

    const multilineCommentAndEmptyTable = [
      "# XB-003: Hollow",
      "",
      "- **Status:** `draft`",
      "",
      "## User Stories",
      "<!--",
      "  placeholder comment line",
      "-->",
      "",
      "## Acceptance Criteria",
      "- [ ] AC-1: Real criterion",
      "",
      "## Pre-PR Review Log",
      "| Cycle | Reviewer 1 | Skeptic | Fixes | Reviewer 2 |",
      "|---|---|---|---|---|",
      "|   |   |   |   |   |",
    ].join("\n");
    const hollowFindings = validateXbriefContent(
      "docs/x-briefs/XB-003-hollow.md",
      multilineCommentAndEmptyTable,
    );
    assert.equal(hollowFindings.length, 2);
    assert.deepEqual(
      hollowFindings.map((f) => f.rule),
      ["xbrief-empty-section", "xbrief-empty-section"],
    );
  });

  it("counts only intentional PR/commit references, never passing mentions (SLizard round 2: unvalidated commit-message refs)", () => {
    // Positive: subject/title group or prefix, body trailers.
    assert.deepEqual(extractIntentionalXbriefRefs("fix: thing (XB-012)", ""), ["XB-012"]);
    assert.deepEqual(extractIntentionalXbriefRefs("feat: a (XB-012, XB-013)", ""), ["XB-012", "XB-013"]);
    assert.deepEqual(extractIntentionalXbriefRefs("XB-012: thing", ""), ["XB-012"]);
    assert.deepEqual(extractIntentionalXbriefRefs("", "Body text.\n\nX-Brief: XB-012\nRefs: XB-013"), ["XB-012", "XB-013"]);
    // Negative: passing mentions in a subject or body, and trailers with trailing prose.
    assert.deepEqual(extractIntentionalXbriefRefs("fix: unrelated to XB-012", ""), []);
    assert.deepEqual(extractIntentionalXbriefRefs("", "Unrelated to XB-012.\nSee XB-013 for context"), []);
    assert.deepEqual(extractIntentionalXbriefRefs("", "Refs: XB-012 was the old plan"), []);
    // Only the title/subject line is searched for groups.
    assert.deepEqual(extractIntentionalXbriefRefs("fix: thing\n(XB-012)", ""), []);

    const { tmp, git } = initTempGitRepo();
    try {
      const briefRel = "docs/x-briefs/XB-001-example.md";
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, briefRel), VALID_BRIEF);
      git(["add", briefRel]);
      git(["commit", "-q", "-m", "docs: add brief (XB-001)"]);
      git(["update-ref", "refs/remotes/origin/main", "HEAD"]);

      // A commit that only mentions the active brief in passing no longer satisfies the gate.
      fs.mkdirSync(path.join(tmp, "web/src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "web/src/a.ts"), "export const x = 1;\n");
      git(["add", "web/src/a.ts"]);
      git(["commit", "-q", "-m", "feat: unrelated change", "-m", "Not part of XB-001."]);
      const mention = run(tmp);
      assert.equal(mention.ok, false);
      assert.deepEqual(mention.findings.map((f) => f.rule), ["xbrief-required"]);
      assert.equal(run(tmp, { prBody: "Touches the same area as XB-001" }).ok, false);

      // A trailer in a later commit body is intentional and counts.
      fs.writeFileSync(path.join(tmp, "web/src/b.ts"), "export const y = 2;\n");
      git(["add", "web/src/b.ts"]);
      git(["commit", "-q", "-m", "feat: follow-up", "-m", "X-Brief: XB-001"]);
      assert.deepEqual(run(tmp).briefFiles, [briefRel]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("accepts bracketed, linked, template, and list-block reference notations while still ignoring prose (SLizard round 3)", () => {
    const cases = [
      ["", "- **x-brief:** `XB-012` (`docs/x-briefs/XB-012-x.md`)", ["XB-012"]],
      ["", "Refs: [XB-012]", ["XB-012"]],
      ["", "Refs: [XB-012](docs/x-briefs/XB-012-x.md), `XB-013`", ["XB-012", "XB-013"]],
      ["", "**X-Brief**: XB-012 and XB-013", ["XB-012", "XB-013"]],
      ["", "Refs:\n- XB-012\n- [XB-013](docs/x-briefs/XB-013-y.md)\n* `XB-014` — gate work", ["XB-012", "XB-013", "XB-014"]],
      ["[XB-012] fix the thing", "", ["XB-012"]],
      // IDs come from the visible token only, never from a link target.
      ["", "Refs: [XB-012](docs/x-briefs/XB-099-other.md)", ["XB-012"]],
    ];
    for (const [subject, body, want] of cases) {
      assert.deepEqual(extractIntentionalXbriefRefs(subject, body), want, body || subject);
    }
    // Prose and out-of-block forms never count.
    const prose = [
      ["", "See [XB-012](docs/x-briefs/XB-012-x.md) for background.", []],
      ["", "- XB-012", []], // a list item outside a trailer block
      ["", "Refs:\n- XB-012 is related", []], // list item with prose
      ["", "Refs:\nXB-012", []], // not a list item
      ["", "Refs:\n- XB-012\n\n- XB-013", ["XB-012"]], // a blank line ends the block
      ["", "- **x-brief:** `XB-NNN` (`docs/x-briefs/XB-NNN-<slug>.md`) — or `N/A (docs-only PR)`", []],
      ["fix [XB-012](x) wording", "", []],
    ];
    for (const [subject, body, want] of prose) {
      assert.deepEqual(extractIntentionalXbriefRefs(subject, body), want, body || subject);
    }
  });

  it("rejects a brief that is a symlink to a file outside docs/x-briefs or to another brief (SLizard round 3)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-link-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-out-"));
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "notes"));
      fs.writeFileSync(path.join(outside, "brief.md"), VALID_BRIEF);
      fs.writeFileSync(path.join(tmp, "notes/brief.md"), VALID_BRIEF);
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-real.md"), VALID_BRIEF);
      const brief = (name) => `docs/x-briefs/${name}`;
      fs.symlinkSync(path.join(outside, "brief.md"), path.join(tmp, brief("XB-002-out.md")));
      fs.symlinkSync(path.join(tmp, "notes/brief.md"), path.join(tmp, brief("XB-003-in-repo.md")));
      fs.symlinkSync(path.join(tmp, brief("XB-001-real.md")), path.join(tmp, brief("XB-004-alias.md")));
      for (const name of ["XB-002-out.md", "XB-003-in-repo.md", "XB-004-alias.md"]) {
        const res = run(tmp, { changedFiles: ["web/a.ts", brief(name)] });
        assert.equal(res.ok, false, name);
        assert.deepEqual(res.findings.map((f) => f.rule), ["xbrief-not-regular-file"], name);
        const byRef = run(tmp, { changedFiles: ["web/a.ts"], prBody: `X-Brief: ${name.slice(0, 6)}` });
        assert.equal(byRef.ok, false, name);
      }
      // Negative: the real brief passes, by path and by reference.
      assert.equal(run(tmp, { changedFiles: ["web/a.ts", brief("XB-001-real.md")] }).ok, true);
      assert.equal(run(tmp, { changedFiles: ["web/a.ts"], prBody: "X-Brief: XB-001" }).ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("enforces active brief status while allowing references to an older merged brief alongside an active one (P1-3)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-status-"));
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      const mergedBrief = VALID_BRIEF.replace("`in-progress`", "`merged`");
      const supersededBrief = VALID_BRIEF.replace("`in-progress`", "`superseded`");
      const activeBrief = VALID_BRIEF.replace("# XB-001", "# XB-002");

      assert.equal(extractXbriefStatus(mergedBrief), "merged");
      assert.equal(extractXbriefStatus(supersededBrief), "superseded");
      assert.equal(extractXbriefStatus(activeBrief), "in-progress");

      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-old.md"), mergedBrief);
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-002-new.md"), activeBrief);

      // Referencing ONLY an already-merged brief MUST fail closed
      const onlyMerged = run(tmp, {
        changedFiles: ["web/src/a.ts"],
        prBody: "Refs: XB-001",
      });
      assert.equal(onlyMerged.ok, false);
      assert.equal(onlyMerged.findings[0].rule, "xbrief-inactive-status");

      // Mentioning merged XB-001 alongside active XB-002 MUST pass
      const withActive = run(tmp, {
        changedFiles: ["web/src/a.ts"],
        prBody: "Refs: XB-001, XB-002",
      });
      assert.equal(withActive.ok, true);
      assert.deepEqual(withActive.briefFiles, ["docs/x-briefs/XB-002-new.md"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles deleted x-briefs cleanly in git mode while failing closed for explicit missing --files (MISSED P1-C)", () => {
    const { tmp, git } = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "web/src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-old.md"), VALID_BRIEF);
      fs.writeFileSync(path.join(tmp, "web/src/a.ts"), "export const a = 1;\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "baseline"]);
      git(["update-ref", "refs/remotes/origin/main", "HEAD"]);

      // Delete old brief + modify source + add active new brief -> passes cleanly
      fs.rmSync(path.join(tmp, "docs/x-briefs/XB-001-old.md"));
      fs.writeFileSync(path.join(tmp, "web/src/a.ts"), "export const a = 2;\n");
      fs.writeFileSync(
        path.join(tmp, "docs/x-briefs/XB-002-new.md"),
        VALID_BRIEF.replace("# XB-001", "# XB-002"),
      );
      const resWithNew = run(tmp, { baseRef: "origin/main" });
      assert.equal(resWithNew.ok, true);
      assert.deepEqual(resWithNew.briefFiles, ["docs/x-briefs/XB-002-new.md"]);

      // Delete old brief + modify source WITHOUT any replacement brief -> xbrief-required
      fs.rmSync(path.join(tmp, "docs/x-briefs/XB-002-new.md"));
      const resNoBrief = run(tmp, { baseRef: "origin/main" });
      assert.equal(resNoBrief.ok, false);
      assert.equal(resNoBrief.findings[0].rule, "xbrief-required");

      // Explicit --files pointing to a nonexistent brief still fails closed with unreadable-file
      const explicitMissing = run(tmp, {
        changedFiles: ["web/src/a.ts", "docs/x-briefs/XB-999-missing.md"],
      });
      assert.equal(explicitMissing.ok, false);
      assert.equal(explicitMissing.findings[0].rule, "unreadable-file");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("requires exactly one known status line and rejects conflicting statuses (SLizard: conflicting status)", () => {
    const conflicting = VALID_BRIEF.replace(
      "- **Status:** `in-progress`",
      "- **Status:** `in-progress`\n- **Status:** `merged`",
    );
    assert.deepEqual(extractXbriefStatuses(conflicting), ["in-progress", "merged"]);
    assert.equal(extractXbriefStatus(conflicting), null);
    assert.deepEqual(
      validateXbriefContent("docs/x-briefs/XB-001-a.md", conflicting).map((f) => f.rule),
      ["xbrief-ambiguous-status"],
    );

    const missing = VALID_BRIEF.replace("- **Status:** `in-progress`\n", "");
    assert.deepEqual(
      validateXbriefContent("docs/x-briefs/XB-001-a.md", missing).map((f) => f.rule),
      ["xbrief-missing-status"],
    );
    const unknown = VALID_BRIEF.replace("`in-progress`", "`done`");
    assert.deepEqual(
      validateXbriefContent("docs/x-briefs/XB-001-a.md", unknown).map((f) => f.rule),
      ["xbrief-unknown-status"],
    );
    // Malformed status lines (extra text, unbalanced backticks, empty) fail (SLizard round 2).
    for (const bad of [
      "- **Status:** `merged` but actually still draft",
      "- **Status:** `ready-for-pr` (updated today)",
      "- **Status:** `draft",
      "- **Status:**",
      "- **Status:** in progress",
    ]) {
      const malformed = VALID_BRIEF.replace("- **Status:** `in-progress`", bad);
      assert.deepEqual(
        validateXbriefContent("docs/x-briefs/XB-001-a.md", malformed).map((f) => f.rule),
        ["xbrief-malformed-status"],
        bad,
      );
      assert.equal(extractXbriefStatus(malformed) === "merged", false, bad);
    }
    // Well-formed variants still parse.
    for (const [good, want] of [
      ["- **Status:** `merged`  ", "merged"],
      ["- **Status:** draft", "draft"],
      ["* **Status:** `ready-for-pr`", "ready-for-pr"],
    ]) {
      const ok = VALID_BRIEF.replace("- **Status:** `in-progress`", good);
      assert.deepEqual(validateXbriefContent("docs/x-briefs/XB-001-a.md", ok), [], good);
      assert.equal(extractXbriefStatus(ok), want);
    }
    // A malformed line next to a valid one is ambiguous, never silently ignored.
    assert.deepEqual(
      validateXbriefContent(
        "docs/x-briefs/XB-001-a.md",
        VALID_BRIEF.replace("- **Status:** `in-progress`", "- **Status:** `in-progress`\n- **Status:** `merged` maybe"),
      ).map((f) => f.rule),
      ["xbrief-ambiguous-status"],
    );
    // A status line inside a fenced example does not count.
    const fenced = `${VALID_BRIEF}\n\n\`\`\`md\n- **Status:** \`merged\`\n\`\`\`\n`;
    assert.deepEqual(validateXbriefContent("docs/x-briefs/XB-001-a.md", fenced), []);
    assert.equal(extractXbriefStatus(fenced), "in-progress");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-conflict-"));
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-a.md"), conflicting);
      const res = run(tmp, { changedFiles: ["web/a.ts"], prBody: "X-Brief: XB-001" });
      assert.equal(res.ok, false);
      assert.deepEqual(res.findings.map((f) => f.rule), ["xbrief-ambiguous-status"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on duplicate XB-NNN IDs instead of picking the first match (SLizard: ambiguous brief resolution)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-dup-"));
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-alpha.md"), VALID_BRIEF);
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-0010-other.md"), VALID_BRIEF);
      const unique = run(tmp, { changedFiles: ["web/a.ts"], prBody: "X-Brief: XB-001" });
      assert.equal(unique.ok, true);
      assert.deepEqual(unique.briefFiles, ["docs/x-briefs/XB-001-alpha.md"]);

      fs.writeFileSync(
        path.join(tmp, "docs/x-briefs/XB-001-beta.md"),
        VALID_BRIEF.replace("`in-progress`", "`merged`"),
      );
      for (const opts of [
        { changedFiles: ["web/a.ts"], prBody: "X-Brief: XB-001" },
        { changedFiles: ["web/a.ts", "docs/x-briefs/XB-001-alpha.md"] },
      ]) {
        const dup = run(tmp, opts);
        assert.equal(dup.ok, false);
        assert.ok(dup.findings.some((f) => f.rule === "xbrief-duplicate-id"), JSON.stringify(dup.findings));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed with git-log-failed when commit messages cannot be read, and names a shallow checkout (SLizard round 4)", () => {
    const { tmp, git } = initTempGitRepo();
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-example.md"), VALID_BRIEF);
      // Explicit files with an unusable base: the commit-log lookup fails, and that is a
      // finding, never a silent "no references".
      const res = run(tmp, { changedFiles: ["web/a.ts"], baseRef: "origin/nope", prBody: "X-Brief: XB-001" });
      assert.equal(res.ok, false);
      assert.deepEqual(res.findings.map((f) => f.rule), ["git-log-failed"]);
      assert.match(res.findings[0].message, /origin\/nope\.\.HEAD/);
      // Negative: a readable log with no references does not produce git-log-failed.
      const fine = run(tmp, { changedFiles: ["web/a.ts"], baseRef: "origin/main", prBody: "X-Brief: XB-001" });
      assert.equal(fine.ok, true, JSON.stringify(fine.findings));

      // A shallow clone whose base commit is missing gets the shallow hint.
      git(["commit", "-q", "--allow-empty", "-m", "second"]);
      git(["commit", "-q", "--allow-empty", "-m", "third"]);
      const shallow = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-shallow-"));
      try {
        execFileSync("git", ["clone", "-q", "--depth", "1", `file://${tmp}`, shallow], { stdio: "ignore" });
        const sres = runXbriefGate(shallow, { config: CONFIG, baseRef: "HEAD~2" });
        assert.equal(sres.findings[0].rule, "git-base-missing");
        assert.match(sres.findings[0].message, /shallow/);
      } finally {
        fs.rmSync(shallow, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on a missing base ref, a subdirectory root, and an empty diff; counts renames and non-ASCII paths (SLizard: git base / deleted-file handling)", () => {
    const { tmp, git } = initTempGitRepo();
    try {
      const missingBase = run(tmp, { baseRef: "origin/does-not-exist" });
      assert.equal(missingBase.ok, false);
      assert.equal(missingBase.findings[0].rule, "git-base-missing");
      // Actionable (SLizard round 4): says how to get the base locally and in CI.
      assert.match(missingBase.findings[0].message, /git fetch origin main/);
      assert.match(missingBase.findings[0].message, /fetch-depth: 0/);

      // Clean tree at the base: nothing changed -> fail closed, not docs-only.
      const empty = run(tmp, { baseRef: "origin/main" });
      assert.equal(empty.ok, false);
      assert.equal(empty.findings[0].rule, "no-changed-files");

      fs.mkdirSync(path.join(tmp, "web/src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "web/src/a.ts"), "export const a = 1;\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "add source"]);
      git(["update-ref", "refs/remotes/origin/main", "HEAD"]);

      const sub = run(path.join(tmp, "web"), { baseRef: "origin/main" });
      assert.equal(sub.ok, false);
      assert.equal(sub.findings[0].rule, "git-root-mismatch");

      // Moving source into docs/ must still count the deleted source path.
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
      git(["mv", "web/src/a.ts", "docs/a.md"]);
      git(["commit", "-q", "-m", "move"]);
      const moved = run(tmp, { baseRef: "origin/main" });
      assert.equal(moved.ok, false);
      assert.equal(moved.requiresXbrief, true);
      assert.equal(moved.findings[0].rule, "xbrief-required");

      // Non-ASCII source paths are not quoted into unclassifiable strings.
      git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
      fs.writeFileSync(path.join(tmp, "web/src/caf\u00e9.ts"), "export const c = 1;\n");
      const unicode = run(tmp, { baseRef: "origin/main" });
      assert.equal(unicode.ok, false);
      assert.equal(unicode.findings[0].rule, "xbrief-required");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
