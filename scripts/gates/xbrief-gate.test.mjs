import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  extractXbriefStatus,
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
        prTitle: "feat(gates): implement XB-001",
      });
      assert.equal(byTitle.ok, true);
      assert.deepEqual(byTitle.briefFiles, [briefRel]);

      const byBody = run(tmp, {
        changedFiles: ["api/internal/a.go"],
        prBody: "Implements XB-001",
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
      git(["commit", "-q", "-m", "feat: implement XB-001 feature"]);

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
        prBody: "Follow-up to XB-001",
      });
      assert.equal(onlyMerged.ok, false);
      assert.equal(onlyMerged.findings[0].rule, "xbrief-inactive-status");

      // Mentioning merged XB-001 alongside active XB-002 MUST pass
      const withActive = run(tmp, {
        changedFiles: ["web/src/a.ts"],
        prBody: "Follows up on XB-001; implements XB-002",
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
    // A status line inside a fenced example does not count.
    const fenced = `${VALID_BRIEF}\n\n\`\`\`md\n- **Status:** \`merged\`\n\`\`\`\n`;
    assert.deepEqual(validateXbriefContent("docs/x-briefs/XB-001-a.md", fenced), []);
    assert.equal(extractXbriefStatus(fenced), "in-progress");

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-xb-conflict-"));
    try {
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/XB-001-a.md"), conflicting);
      const res = run(tmp, { changedFiles: ["web/a.ts"], prBody: "XB-001" });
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
      const unique = run(tmp, { changedFiles: ["web/a.ts"], prBody: "XB-001" });
      assert.equal(unique.ok, true);
      assert.deepEqual(unique.briefFiles, ["docs/x-briefs/XB-001-alpha.md"]);

      fs.writeFileSync(
        path.join(tmp, "docs/x-briefs/XB-001-beta.md"),
        VALID_BRIEF.replace("`in-progress`", "`merged`"),
      );
      for (const opts of [
        { changedFiles: ["web/a.ts"], prBody: "XB-001" },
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

  it("fails closed on a missing base ref, a subdirectory root, and an empty diff; counts renames and non-ASCII paths (SLizard: git base / deleted-file handling)", () => {
    const { tmp, git } = initTempGitRepo();
    try {
      const missingBase = run(tmp, { baseRef: "origin/does-not-exist" });
      assert.equal(missingBase.ok, false);
      assert.equal(missingBase.findings[0].rule, "git-base-missing");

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
