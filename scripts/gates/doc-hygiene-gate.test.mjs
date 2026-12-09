import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { runDocHygieneGate, scanMarkdownFile } from "./doc-hygiene-gate.mjs";

// Self-tests never read a repo's real gates.config.json: each test injects the doc lists
// it needs through this builder.
function cfg(fixedDocFiles = ["README.md"], fixedDocDirs = []) {
  return {
    schemaVersion: 1,
    xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [], nonSourceDirs: [] },
    docHygiene: { fixedDocFiles, fixedDocDirs },
    securitySandbox: { extraSkipDirs: [], generatedDirs: [] },
    testIntegrity: { extraSkipDirs: [] },
  };
}

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gate-doc-"));
}

function initTempGitRepo() {
  const tmp = makeTempRepo();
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
  return { tmp, git };
}

describe("doc-hygiene-gate", () => {
  it("passes clean markdown with valid tables, pipes inside code spans, multi-backtick spans, Mermaid, query/root-relative links, anchors, and SKILL frontmatter", () => {
    const tmp = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, ".agents/skills/demo"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "target.md"), "# Target Heading\n\nHello.\n");
      fs.writeFileSync(path.join(tmp, "docs/guide.md"), "# Guide\n");
      const skill = [
        "---",
        "name: demo",
        "description: Demo skill",
        "---",
        "",
        "# Demo Skill",
        "",
        "See [target](../../../target.md?plain=1#target-heading), [root](/docs/guide.md#guide), and [local](#section-one).",
        "Inline multi-backtick span ``[not a link](./missing.md) and `inner` `` is ignored.",
        "",
        "## Section One",
        "",
        "| Expr | Notes |",
        "|---|---|",
        "| `a | b` | ``c | d`` |",
        "",
        "```mermaid",
        "flowchart LR",
        '  A["Start"] --> B["End"]',
        "```",
        "",
      ].join("\n");
      const rel = ".agents/skills/demo/SKILL.md";
      fs.writeFileSync(path.join(tmp, rel), skill);
      assert.deepEqual(scanMarkdownFile(tmp, rel, skill), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on unbalanced code fences, bad GFM table columns, raw HTML in Mermaid, and conflict markers", () => {
    const tmp = makeTempRepo();
    try {
      const bad = [
        "# Broken Doc",
        "",
        "| A | B |",
        "|---|---|",
        "| only-one |",
        "",
        "```mermaid",
        "flowchart TD",
        '  A["Line 1<br/>Line 2"] --> B["End"]',
        "```",
        "",
        "<<<<<<< HEAD",
        "foo",
        "=======",
        "bar",
        ">>>>>>> branch",
        "",
        "```ts",
        "const x = 1;",
      ].join("\n");
      const findings = scanMarkdownFile(tmp, "docs/bad.md", bad);
      const rules = findings.map((f) => f.rule);
      assert.ok(rules.includes("gfm-table-columns"));
      assert.ok(rules.includes("mermaid-raw-html"));
      assert.ok(rules.includes("merge-conflict-marker"));
      assert.ok(rules.includes("unbalanced-code-fence"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on broken relative links, broken anchors, malformed URIs, path traversal, and directory anchors (P1-4)", () => {
    const tmp = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, "docs/sub"), { recursive: true });
      const md = [
        "# Real Heading",
        "",
        "Broken file: [missing](./nope.md)",
        "Broken anchor: [bad](#does-not-exist)",
        "Malformed URI: [bad-uri](./foo%E0%A4%A.md)",
        "Path traversal: [escape](../../etc/passwd)",
        "Root traversal: [root-escape](/../../etc/passwd)",
        "Directory anchor: [dir-anchor](./docs/sub#some-heading)",
      ].join("\n");
      const findings = scanMarkdownFile(tmp, "README.md", md);
      assert.deepEqual(
        findings.map((f) => f.rule),
        [
          "broken-relative-link",
          "broken-anchor-link",
          "malformed-link-uri",
          "path-traversal-link",
          "path-traversal-link",
          "broken-anchor-link",
        ],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on SKILL.md missing YAML frontmatter, empty quoted fields, or comment-only fields (P1-4)", () => {
    const tmp = makeTempRepo();
    try {
      const noFm = "# Missing Frontmatter\n";
      assert.equal(
        scanMarkdownFile(tmp, ".agents/skills/bad/SKILL.md", noFm)[0].rule,
        "skill-frontmatter-missing",
      );

      const missingDesc = "---\nname: bad\n---\n# Body\n";
      assert.equal(
        scanMarkdownFile(tmp, ".agents/skills/bad/SKILL.md", missingDesc)[0].rule,
        "skill-frontmatter-description",
      );

      const emptyQuotedAndComment = [
        "---",
        'name: ""',
        "description: # comment only",
        "---",
        "# Body",
      ].join("\n");
      const findings = scanMarkdownFile(
        tmp,
        ".agents/skills/bad/SKILL.md",
        emptyQuotedAndComment,
      );
      assert.deepEqual(
        findings.map((f) => f.rule),
        ["skill-frontmatter-name", "skill-frontmatter-description"],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on invalid --base ref and scans uncommitted/untracked working-tree markdown files (P0-7)", () => {
    const { tmp } = initTempGitRepo();
    try {
      // Invalid --base ref MUST fail closed with git-diff-failed
      const badBase = runDocHygieneGate(tmp, { config: cfg(), baseRef: "refs/heads/does-not-exist" });
      assert.equal(badBase.ok, false);
      assert.equal(badBase.findings[0].rule, "git-diff-failed");

      // Untracked markdown file with a broken link is caught in default local mode
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/untracked.md"), "# Draft\n\n[broken](./missing.md)\n");
      const localRes = runDocHygieneGate(tmp, { config: cfg() });
      assert.equal(localRes.ok, false);
      assert.equal(localRes.findings[0].file, "docs/untracked.md");
      assert.equal(localRes.findings[0].rule, "broken-relative-link");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when no markdown files exist, when config is missing/malformed, and when a configured doc is missing or mis-cased", () => {
    const tmp = makeTempRepo();
    try {
      const res = runDocHygieneGate(tmp, { config: cfg(), files: ["src/a.ts"] });
      assert.equal(res.ok, false);
      assert.equal(res.findings[0].rule, "empty-scan");

      assert.equal(runDocHygieneGate(tmp).findings[0].rule, "gates-config-invalid");
      assert.equal(
        runDocHygieneGate(tmp, { config: cfg([]) }).findings[0].rule,
        "gates-config-invalid",
      );
      assert.equal(
        runDocHygieneGate(tmp, { config: cfg(["docs/"]) }).findings[0].rule,
        "gates-config-invalid",
      );

      // Configured fixed doc / dir missing -> fail closed (never silently dropped).
      const missing = runDocHygieneGate(tmp, { config: cfg(["README.md"], ["docs/x-briefs"]) });
      assert.deepEqual(
        missing.findings.map((f) => [f.file, f.rule]),
        [
          ["README.md", "missing-fixed-doc"],
          ["docs/x-briefs", "missing-fixed-doc-dir"],
        ],
      );

      // Exact case is required even on case-insensitive filesystems (PR template naming).
      fs.mkdirSync(path.join(tmp, ".github"));
      fs.writeFileSync(path.join(tmp, ".github/PULL_REQUEST_TEMPLATE.md"), "## Checklist\n");
      const wrongCase = runDocHygieneGate(tmp, { config: cfg([".github/pull_request_template.md"]) });
      assert.deepEqual(wrongCase.findings.map((f) => f.rule), ["missing-fixed-doc"]);
      const rightCase = runDocHygieneGate(tmp, { config: cfg([".github/PULL_REQUEST_TEMPLATE.md"]) });
      assert.equal(rightCase.ok, true, JSON.stringify(rightCase.findings));
      assert.equal(rightCase.scannedCount, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("discovers and validates cross-harness instruction files, .cursor/rules/*.mdc, and symlinked .claude/skills/*/SKILL.md", () => {
    const tmp = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, ".agents/skills/coding"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".claude/skills/coding"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".cursor/rules"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".github"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "docker"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "docs/x-briefs"), { recursive: true });

      fs.writeFileSync(path.join(tmp, "AGENTS.md"), "# Project\n");
      fs.writeFileSync(path.join(tmp, "docs/x-briefs/TEMPLATE.md"), "# Template\n");
      fs.writeFileSync(
        path.join(tmp, ".agents/skills/coding/SKILL.md"),
        [
          "---",
          "name: coding",
          "description: Portable coding skill",
          "---",
          "",
          "# Coding",
          "",
          "See [template](../../../docs/x-briefs/TEMPLATE.md).",
        ].join("\n"),
      );
      fs.symlinkSync(
        "../../../.agents/skills/coding/SKILL.md",
        path.join(tmp, ".claude/skills/coding/SKILL.md"),
      );
      fs.writeFileSync(
        path.join(tmp, "CLAUDE.md"),
        "# Claude\n\nSee [AGENTS.md](AGENTS.md) and [skill](.agents/skills/coding/SKILL.md).\n",
      );
      fs.writeFileSync(
        path.join(tmp, ".cursor/rules/coding-workflow.mdc"),
        [
          "---",
          "description: Route Cursor agents through AGENTS.md",
          "alwaysApply: true",
          "---",
          "",
          "# Cursor Rule",
          "",
          "See [AGENTS.md](../../AGENTS.md).",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmp, ".github/copilot-instructions.md"),
        "# Copilot\n\nSee [AGENTS.md](../AGENTS.md).\n",
      );
      fs.writeFileSync(
        path.join(tmp, ".github/pull_request_template.md"),
        "## Checklist\n\n- [ ] `task gates`\n",
      );
      fs.writeFileSync(
        path.join(tmp, "docker/console-agent-instructions.md"),
        "# Console\n\nFollow `AGENTS.md`.\n",
      );

      const res = runDocHygieneGate(tmp, {
        config: cfg(
          [
            "AGENTS.md",
            "CLAUDE.md",
            ".github/copilot-instructions.md",
            ".github/pull_request_template.md",
            "docker/console-agent-instructions.md",
          ],
          ["docs/x-briefs", ".agents/skills", ".claude/skills", ".cursor/rules"],
        ),
      });
      assert.equal(res.ok, true, JSON.stringify(res.findings));
      // AGENTS.md, CLAUDE.md, .github/copilot-instructions.md, .github/pull_request_template.md,
      // docker/console-agent-instructions.md, docs/x-briefs/TEMPLATE.md,
      // .agents/skills/coding/SKILL.md, .claude/skills/coding/SKILL.md, .cursor/rules/coding-workflow.mdc
      assert.equal(res.scannedCount, 9);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on broken skill symlinks, root-escaping symlinks, invalid .cursor/rules/*.mdc frontmatter, and broken links in cross-harness docs", () => {
    const tmp = makeTempRepo();
    const outside = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, ".claude/skills/coding"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".claude/skills/escape"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".cursor/rules"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".github"), { recursive: true });
      fs.writeFileSync(path.join(outside, "secret.md"), "---\nname: x\ndescription: x\n---\n# Secret\n");

      // Broken relative symlink (wrong depth: ../../ instead of ../../../)
      fs.symlinkSync(
        "../../.agents/skills/coding/SKILL.md",
        path.join(tmp, ".claude/skills/coding/SKILL.md"),
      );
      // Symlink escaping repo root
      fs.symlinkSync(
        path.join(outside, "secret.md"),
        path.join(tmp, ".claude/skills/escape/SKILL.md"),
      );
      // Cursor rule missing YAML frontmatter description
      fs.writeFileSync(
        path.join(tmp, ".cursor/rules/bad.mdc"),
        "---\nalwaysApply: true\n---\n# Missing description\n",
      );
      // CLAUDE.md with a broken relative link
      fs.writeFileSync(
        path.join(tmp, "CLAUDE.md"),
        "# Claude\n\nSee [missing](./DOES_NOT_EXIST.md).\n",
      );
      // Copilot instructions with a broken relative link
      fs.writeFileSync(
        path.join(tmp, ".github/copilot-instructions.md"),
        "# Copilot\n\nSee [missing](../NOPE.md).\n",
      );

      const res = runDocHygieneGate(tmp, {
        config: cfg(["CLAUDE.md", ".github/copilot-instructions.md"], [".claude/skills", ".cursor/rules"]),
      });
      assert.equal(res.ok, false);
      const byFileRule = res.findings.map((f) => `${f.file}:${f.rule}`);
      assert.ok(byFileRule.includes(".claude/skills/coding/SKILL.md:broken-symlink"), JSON.stringify(byFileRule));
      assert.ok(byFileRule.includes(".claude/skills/escape/SKILL.md:symlink-escape"), JSON.stringify(byFileRule));
      assert.ok(byFileRule.includes(".cursor/rules/bad.mdc:cursor-rule-frontmatter-description"), JSON.stringify(byFileRule));
      assert.ok(byFileRule.includes("CLAUDE.md:broken-relative-link"), JSON.stringify(byFileRule));
      assert.ok(byFileRule.includes(".github/copilot-instructions.md:broken-relative-link"), JSON.stringify(byFileRule));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("validates nested .cursor/rules/**/*.mdc files fail-closed and rejects missing/unclosed frontmatter and invalid .claude/skills SKILL.md (P1-1, P1-3)", () => {
    const tmp = makeTempRepo();
    try {
      fs.mkdirSync(path.join(tmp, ".cursor/rules/sub"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".claude/skills/bad-missing"), { recursive: true });
      fs.mkdirSync(path.join(tmp, ".claude/skills/bad-fields"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "docs/x-briefs/dir-target"), { recursive: true });

      // Nested valid .mdc (without alwaysApply) should pass
      fs.writeFileSync(
        path.join(tmp, ".cursor/rules/sub/good.mdc"),
        "---\ndescription: Valid nested rule\n---\n# Good\n",
      );
      // Nested invalid .mdc missing description
      fs.writeFileSync(
        path.join(tmp, ".cursor/rules/sub/bad.mdc"),
        "---\nalwaysApply: true\n---\n# Bad nested rule\n",
      );
      // .mdc missing frontmatter entirely
      fs.writeFileSync(path.join(tmp, ".cursor/rules/no-fm.mdc"), "# No frontmatter\n");
      // .mdc with unclosed frontmatter
      fs.writeFileSync(
        path.join(tmp, ".cursor/rules/unclosed.mdc"),
        "---\ndescription: Unclosed\n# Still open\n",
      );
      // Invalid .claude/skills/*/SKILL.md frontmatter cases
      fs.writeFileSync(
        path.join(tmp, ".claude/skills/bad-missing/SKILL.md"),
        "# Missing frontmatter\n",
      );
      fs.writeFileSync(
        path.join(tmp, ".claude/skills/bad-fields/SKILL.md"),
        '---\nname: ""\ndescription: null\n---\n# Empty fields\n',
      );
      // .md symlink pointing to an in-repo directory
      fs.symlinkSync(
        "./dir-target",
        path.join(tmp, "docs/x-briefs/dir-link.md"),
      );

      fs.writeFileSync(path.join(tmp, "README.md"), "# Readme\n");
      const res = runDocHygieneGate(tmp, {
        config: cfg(["README.md"], [".cursor/rules", ".claude/skills", "docs/x-briefs"]),
      });
      assert.equal(res.ok, false);
      const byFileRule = res.findings.map((f) => `${f.file}:${f.rule}`);
      assert.ok(
        !res.findings.some((f) => f.file === ".cursor/rules/sub/good.mdc"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes(".cursor/rules/sub/bad.mdc:cursor-rule-frontmatter-description"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes(".cursor/rules/no-fm.mdc:cursor-rule-frontmatter-missing"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes(".cursor/rules/unclosed.mdc:cursor-rule-frontmatter-unclosed"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes(".claude/skills/bad-missing/SKILL.md:skill-frontmatter-missing"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes(".claude/skills/bad-fields/SKILL.md:skill-frontmatter-name"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes(".claude/skills/bad-fields/SKILL.md:skill-frontmatter-description"),
        JSON.stringify(byFileRule),
      );
      assert.ok(
        byFileRule.includes("docs/x-briefs/dir-link.md:broken-symlink"),
        JSON.stringify(byFileRule),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("handles directory symlinks in configured doc dirs: valid, broken, root-escaping, cyclic, and external --files (P1-2)", () => {
    const tmpValid = makeTempRepo();
    const tmpBad = makeTempRepo();
    const tmpRootEscape = makeTempRepo();
    const outside = makeTempRepo();
    const dirCfg = cfg(["README.md"], [".claude/skills"]);
    const validCfg = cfg(["README.md"], ["docs/x-briefs", ".agents/skills", ".claude/skills"]);
    try {
      for (const t of [tmpValid, tmpBad, tmpRootEscape]) fs.writeFileSync(path.join(t, "README.md"), "# Readme\n");
      // 1. Valid directory symlink .claude/skills/coding -> ../../.agents/skills/coding + cyclic symlink
      fs.mkdirSync(path.join(tmpValid, ".agents/skills/coding"), { recursive: true });
      fs.mkdirSync(path.join(tmpValid, ".claude/skills"), { recursive: true });
      fs.mkdirSync(path.join(tmpValid, "docs/x-briefs"), { recursive: true });
      fs.writeFileSync(path.join(tmpValid, "docs/x-briefs/TEMPLATE.md"), "# Template\n");
      fs.writeFileSync(
        path.join(tmpValid, ".agents/skills/coding/SKILL.md"),
        "---\nname: coding\ndescription: Valid skill\n---\n\nSee [template](../../../docs/x-briefs/TEMPLATE.md).\n",
      );
      fs.symlinkSync(
        "../../.agents/skills/coding",
        path.join(tmpValid, ".claude/skills/coding"),
      );
      // Cyclic directory symlink must not hang or crash
      fs.symlinkSync(".", path.join(tmpValid, ".claude/skills/self-loop"));
      fs.symlinkSync("..", path.join(tmpValid, ".claude/skills/parent-loop"));

      const validRes = runDocHygieneGate(tmpValid, { config: validCfg });
      assert.equal(validRes.ok, true, JSON.stringify(validRes.findings));
      // README.md, docs/x-briefs/TEMPLATE.md, .agents/skills/coding/SKILL.md, .claude/skills/coding/SKILL.md
      assert.equal(validRes.scannedCount, 4);

      // 2. Broken directory symlink & root-escaping directory symlink inside .claude/skills
      fs.mkdirSync(path.join(tmpBad, ".claude/skills"), { recursive: true });
      fs.writeFileSync(path.join(outside, "secret.md"), "# Outside\n");
      fs.symlinkSync("../../missing", path.join(tmpBad, ".claude/skills/bad-dir"));
      fs.symlinkSync(outside, path.join(tmpBad, ".claude/skills/escape-dir"));

      const badRes = runDocHygieneGate(tmpBad, { config: dirCfg });
      assert.equal(badRes.ok, false);
      const badRules = badRes.findings.map((f) => `${f.file}:${f.rule}`);
      assert.ok(badRules.includes(".claude/skills/bad-dir:broken-symlink"), JSON.stringify(badRules));
      assert.ok(badRules.includes(".claude/skills/escape-dir:symlink-escape"), JSON.stringify(badRules));

      // 3. Root-escaping directory symlink directly at .claude/skills + external --files paths
      fs.mkdirSync(path.join(tmpRootEscape, ".claude"), { recursive: true });
      fs.symlinkSync(outside, path.join(tmpRootEscape, ".claude/skills"));

      const rootEscRes = runDocHygieneGate(tmpRootEscape, { config: dirCfg });
      assert.equal(rootEscRes.ok, false);
      assert.ok(
        rootEscRes.findings.some((f) => f.file === ".claude/skills" && f.rule === "symlink-escape"),
        JSON.stringify(rootEscRes.findings),
      );

      // Passing a file under a symlinked ancestor via --files still fails closed with symlink-escape
      const ancestorEscRes = runDocHygieneGate(tmpRootEscape, {
        config: dirCfg,
        files: [".claude/skills/secret.md"],
      });
      assert.equal(ancestorEscRes.ok, false);
      assert.equal(ancestorEscRes.findings[0].rule, "symlink-escape");

      // Passing external relative or absolute --files paths fails closed with target-outside-root
      // (the same rule as security-sandbox and test-integrity).
      const relOutsidePath = path.relative(tmpValid, path.join(outside, "secret.md"));
      const relFilesRes = runDocHygieneGate(tmpValid, { config: dirCfg, files: [relOutsidePath] });
      assert.equal(relFilesRes.ok, false);
      assert.equal(relFilesRes.findings[0].rule, "target-outside-root");

      const absFilesRes = runDocHygieneGate(tmpValid, {
        config: dirCfg,
        files: [path.join(outside, "secret.md")],
      });
      assert.equal(absFilesRes.ok, false);
      assert.equal(absFilesRes.findings[0].rule, "target-outside-root");
    } finally {
      fs.rmSync(tmpValid, { recursive: true, force: true });
      fs.rmSync(tmpBad, { recursive: true, force: true });
      fs.rmSync(tmpRootEscape, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("allows legitimate '..notes.md' links while failing closed on relative links to root-escaping symlinks (P1-4)", () => {
    const tmp = makeTempRepo();
    const outside = makeTempRepo();
    try {
      fs.writeFileSync(path.join(tmp, "..notes.md"), "# Dot Notes\n\nValid.\n");
      fs.writeFileSync(path.join(outside, "secret.md"), "# Secret Heading\n");
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(tmp, "escape-link.md"));

      const goodMd = "# Index\n\nSee [dot notes](./..notes.md#dot-notes) and [root](/..notes.md).\n";
      assert.deepEqual(scanMarkdownFile(tmp, "README.md", goodMd), []);

      // Also ensure runDocHygieneGate accepts ..notes.md directly
      const dotFileRes = runDocHygieneGate(tmp, { config: cfg(), files: ["..notes.md"] });
      assert.equal(dotFileRes.ok, true, JSON.stringify(dotFileRes.findings));

      const badMd = "# Index\n\nSee [secret](./escape-link.md#secret-heading).\n";
      const badFindings = scanMarkdownFile(tmp, "README.md", badMd);
      assert.deepEqual(
        badFindings.map((f) => f.rule),
        ["symlink-escape"],
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("catches git working-tree .mdc files, typechange to broken symlink (T), and renamed broken markdown (R) (P1-3, P1-5)", () => {
    const { tmp, git } = initTempGitRepo();
    try {
      // Commit a clean tracked doc and a tracked doc that will be renamed
      fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "docs/typechange.md"), "# Tracked\n");
      fs.writeFileSync(path.join(tmp, "docs/old-broken.md"), "# Old\n\n[missing](./does-not-exist.md)\n");
      git(["add", "docs/typechange.md", "docs/old-broken.md"]);
      git(["commit", "-q", "-m", "add docs"]);
      git(["branch", "base-ref"]);

      // 1. Untracked invalid .mdc discovered via git working tree
      fs.writeFileSync(path.join(tmp, "docs/draft.mdc"), "# Draft\n\n[broken](./nope.md)\n");
      const wtMdcRes = runDocHygieneGate(tmp, { config: cfg() });
      assert.equal(wtMdcRes.ok, false);
      assert.ok(
        wtMdcRes.findings.some((f) => f.file === "docs/draft.mdc" && f.rule === "broken-relative-link"),
        JSON.stringify(wtMdcRes.findings),
      );
      fs.rmSync(path.join(tmp, "docs/draft.mdc"));

      // 2. Replace tracked .md with broken symlink (git diff status T) + rename tracked broken .md (status R)
      fs.rmSync(path.join(tmp, "docs/typechange.md"));
      fs.symlinkSync("./missing-target.md", path.join(tmp, "docs/typechange.md"));
      git(["mv", "docs/old-broken.md", "docs/renamed-broken.md"]);

      // Working-tree mode catches both T and R
      const wtRes = runDocHygieneGate(tmp, { config: cfg() });
      assert.equal(wtRes.ok, false);
      const wtRules = wtRes.findings.map((f) => `${f.file}:${f.rule}`);
      assert.ok(wtRules.includes("docs/typechange.md:broken-symlink"), JSON.stringify(wtRules));
      assert.ok(wtRules.includes("docs/renamed-broken.md:broken-relative-link"), JSON.stringify(wtRules));

      // Committed --base diff mode also catches both T and R via --diff-filter=ACMRT
      git(["add", "docs/typechange.md"]);
      git(["commit", "-q", "-m", "typechange and rename"]);
      const baseRes = runDocHygieneGate(tmp, { config: cfg(), baseRef: "base-ref" });
      assert.equal(baseRes.ok, false);
      const baseRules = baseRes.findings.map((f) => `${f.file}:${f.rule}`);
      assert.ok(baseRules.includes("docs/typechange.md:broken-symlink"), JSON.stringify(baseRules));
      assert.ok(baseRules.includes("docs/renamed-broken.md:broken-relative-link"), JSON.stringify(baseRules));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
