import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  extractCallArgs,
  runTestIntegrityGate,
  scanCiConfigFile,
  scanGoTestFile,
  scanJsTestFile,
  scanPythonTestFile,
} from "./test-integrity-gate.mjs";

// Self-tests never read a repo's real gates.config.json: they inject this fixture config.
const CONFIG = {
  schemaVersion: 1,
  xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [], nonSourceDirs: [] },
  docHygiene: { fixedDocFiles: ["README.md"], fixedDocDirs: [] },
  securitySandbox: { extraSkipDirs: [], generatedDirs: [] },
  testIntegrity: { extraSkipDirs: [] },
};

/**
 * Build a JS fixture from marker lines so this self-test never contains a literal
 * skipped/focused test call (the gate scans this file like any other test file):
 * `~` becomes "." and `^` is removed: `it~skip(` becomes the it-dot-skip call and `x^it(`
 * the x-prefixed it call. (Comments here never spell those calls out either, so line-based
 * reviewers do not read this file as adding disabled tests.)
 * @param {string[]} lines
 */
const js = (lines) => lines.join("\n").replace(/~/g, ".").replace(/\^/g, "");

describe("test-integrity-gate", () => {
  it("passes clean JS/TS test files and ignores comments and domain .skip() calls", () => {
    const clean = js([
      "// Do not use it~skip() in tests",
      'import { describe, it, expect } from "vitest";',
      'describe("widget", () => {',
      '  it("works", () => {',
      '    steps~skip("dast", "no url");',
      "    expect(true).toBe(true);",
      "  });",
      "});",
    ]);
    assert.deepEqual(scanJsTestFile("web/src/a.test.ts", clean), []);
  });

  it("fails closed on skip, only, xit, xdescribe, fixme, and an unconditional true skip", () => {
    const bad = js([
      'describe~only("suite", () => {',
      '  it~skip("skipped", () => {});',
      '  x^it("x-skipped", () => {});',
      '  test~fixme("broken", () => {});',
      '  test~skip("skipped test", () => {});',
      '  test~skip(true, "unconditional");',
      "});",
    ]);
    const findings = scanJsTestFile("web/e2e/bad.spec.ts", bad);
    assert.equal(findings.length, 6);
  });

  it("catches inline block-comment prefixes, URLs with //, multiline Playwright skips, and chained modifiers (P0-6/P1-5)", () => {
    const tricky = js([
      '/* comment */ it~skip("hidden after block comment", () => {});',
      'const u = "https://example.com"; test~skip("after url", () => {});',
      "test~skip(",
      '  "multiline skipped",',
      "  () => {},",
      ");",
      'it~concurrent~skip("concurrent skip", () => {});',
      'describe~sequential~only("seq only", () => {});',
      'test~serial~fixme("serial fixme", () => {});',
      'test~each([1, 2])~skip("each skip", () => {});',
      'test~for([1, 2])~only("for only", () => {});',
      'it~todo("unimplemented");',
      'it~skipIf(process.env.CI)("cond skip", () => {});',
      'test~runIf(false)("cond run", () => {});',
      "const routes = `",
      "  /api/*",
      "  src/*",
      "`;",
      'it~skip("after multiline template with /*", () => {});',
    ]);
    const findings = scanJsTestFile("web/src/tricky.test.ts", tricky);
    assert.equal(findings.length, 12);

    // Same-line valid conditional Playwright skip followed by an unconditional skip MUST fail (P2-2)
    const sameLineBypass = js([
      'test~skip(skipReason !== null, "ok"); test~skip("hidden unconditional", () => {});',
    ]);
    const sameLineFindings = scanJsTestFile("web/e2e/bypass.spec.ts", sameLineBypass);
    assert.equal(sameLineFindings.length, 1);
    assert.equal(sameLineFindings[0].rule, "js-test-skip-or-only");
  });

  it("allows conditional Playwright env skip guards in *.spec.ts including multiline and URLs", () => {
    const e2e = js([
      'test.describe("signed in", () => {',
      "  const skipReason = clerkSignInSkipReason();",
      '  test~skip(skipReason !== null, skipReason ?? "https://docs.example.com");',
      "  test~skip(",
      "    browserName === 'webkit',",
      '    "unsupported in webkit",',
      "  );",
      "});",
    ]);
    assert.deepEqual(scanJsTestFile("web/e2e/desk.spec.ts", e2e), []);
  });

  it("allows Go fuzz corpus pruning and justified env skips, rejects bare, multiline, method-receiver, and overly broad skips (P0-6/P1-5)", () => {
    const goSrc = [
      "package foo",
      "func FuzzInput(f *testing.F) {",
      "  f.Fuzz(func(t *testing.T, s string) {",
      '    if s == "" { t.Skip() }',
      "  })",
      "}",
      "func TestA(t *testing.T) {",
      '  t.Skip("TEST_DATABASE_URL not set")',
      "  // skip-ok: external hardware needed",
      '  t.Skip("custom reason")',
      "  t.Skip()",
      '  t.Skip("setup failed")',
      '  /* comment */ s.T().Skip("broken")',
      "  t.Skip(",
      '    "requires foo",',
      "  )",
      '  t.Skip("wrong environment for https://example.com")',
      '  t.Skip("TEST_DATABASE_URL not set"); t.Skip("hidden second skip")',
      "}",
    ].join("\n");
    const findings = scanGoTestFile("api/internal/foo/foo_test.go", goSrc);
    assert.equal(findings.length, 6);
    assert.deepEqual(
      findings.map((f) => [f.line, f.rule]),
      [
        [11, "go-bare-skip"],
        [12, "go-unjustified-skip"],
        [13, "go-unjustified-skip"],
        [14, "go-unjustified-skip"],
        [17, "go-unjustified-skip"],
        [18, "go-unjustified-skip"],
      ],
    );
  });

  it("scans Python test files and blocks unannotated pytest/unittest skips (MISSED P1-D)", () => {
    const pySrc = [
      '"""Docstring mentioning pytest.skip() should be ignored."""',
      "# Comment mentioning @pytest.mark.skip should be ignored",
      "import pytest",
      "import unittest",
      "",
      "@pytest.mark.skip(reason='flaky')",
      "def test_one():",
      "    pass",
      "",
      "@pytest.mark.skipif(True, reason='nope')",
      "def test_two():",
      "    pass",
      "",
      "@unittest.skip('later')",
      "def test_three():",
      "    pass",
      "",
      "def test_four():",
      '    pytest.skip("inline")',
      "",
      'pytestmark = pytest.mark.skip(reason="flaky module")',
      'PARAM = pytest.param(1, marks=pytest.mark.skip(reason="broken case"))',
      "",
      "# skip-ok: requires GPU driver",
      "@pytest.mark.skip(reason='gpu only')",
      "def test_allowed_prev():",
      "    pass",
      "",
      "def test_allowed_inline():",
      '    pytest.skip("gpu")  # skip-ok: requires GPU driver',
    ].join("\n");
    const findings = scanPythonTestFile("voice-agent/tests/test_sample.py", pySrc);
    assert.equal(findings.length, 6);
    assert.deepEqual(
      findings.map((f) => [f.line, f.rule]),
      [
        [6, "python-test-skip"],
        [10, "python-test-skip"],
        [14, "python-test-skip"],
        [19, "python-test-skip"],
        [21, "python-test-skip"],
        [22, "python-test-skip"],
      ],
    );
  });

  it("blocks continue-on-error: true and all POSIX exit-swallowing idioms including grep bypasses and quoted # (P0-5)", () => {
    const yml = [
      "jobs:",
      "  test:",
      "    steps:",
      "      - name: safe grep",
      "        run: grep -v '^$' file > out || true",
      "      - name: safe piped grep",
      '        run: tail -n +2 "$tmp" | grep -v "^$" >"$clean" || true',
      "      - name: safe git rev-parse",
      '        run: BASE="$(git rev-parse "${GITHUB_SHA}^" 2>/dev/null || true)"',
      "      - name: allowed continue",
      "        # allow-continue-on-error: informational annotation upload",
      "        continue-on-error: true",
      "      - name: cheated continue",
      "        continue-on-error: true",
      "      - name: cheated || true",
      "        run: npm test || true",
      "      - name: cheated chained grep bypass",
      "        run: npm test && grep foo bar || true",
      "      - name: cheated --grep flag bypass",
      "        run: npx playwright test --grep @smoke || true",
      "      - name: cheated || :",
      "        run: npm test || :",
      "      - name: cheated ; :",
      "        run: npm test; :",
      "      - name: cheated || exit 0",
      "        run: npm test || exit 0",
      "      - name: cheated ; exit 0",
      "        run: npm test; exit 0",
      "      - name: cheated quoted hash before || true",
      '        run: echo "foo # bar" && npm test || true',
      "      - name: cheated quoted shell wrappers and YAML-quoted commands (P1-NEW-1)",
      '        run: bash -c "npm test || true"',
      "        run: sh -c 'go test ./... || exit 0'",
      '        run: bash -c "npm test || :"',
      '        run: bash -c "grep foo || true"',
      '        - "npm test || true"',
      '      - continue-on-error: "true"',
      "        continue-on-error: 'true'",
    ].join("\n");
    const findings = scanCiConfigFile(".github/workflows/ci.yml", yml);
    assert.equal(findings.length, 16);
    assert.equal(
      findings.filter((f) => f.rule === "ci-continue-on-error").length,
      3,
    );
    assert.equal(
      findings.filter((f) => f.rule === "ci-swallowed-exit").length,
      13,
    );
  });

  it("fails closed when run on an empty directory or unreadable file and scans python tests via runTestIntegrityGate", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ti-"));
    try {
      const empty = runTestIntegrityGate(tmp, { config: CONFIG });
      assert.equal(empty.ok, false);
      assert.equal(empty.findings[0].rule, "empty-scan");

      const missing = runTestIntegrityGate(tmp, { config: CONFIG, files: ["web/src/missing.test.ts"] });
      assert.equal(missing.ok, false);
      assert.equal(missing.findings[0].rule, "unreadable-file");

      fs.mkdirSync(path.join(tmp, "evobot/tests"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "evobot/tests/test_bot.py"),
        "import pytest\ndef test_x():\n    pytest.skip('bad')\n",
      );
      const pyRes = runTestIntegrityGate(tmp, { config: CONFIG });
      assert.equal(pyRes.ok, false);
      assert.equal(pyRes.findings[0].rule, "python-test-skip");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("catches skip/only modifiers split across lines and after line comments (SLizard: multiline skip detection)", () => {
    const split = js([
      'it',
      '  ~skip("next-line skip", () => {});',
      'describe // trailing comment',
      '  ~only("next-line only", () => {});',
      'test',
      '  ~each([1])',
      '  ~skip("each then skip", () => {});',
      'x^it',
      '  ("x on next line", () => {});',
      'test',
      '  ~skip("bare playwright skip", () => {});',
    ]);
    assert.deepEqual(
      scanJsTestFile("web/src/split.test.ts", split).map((f) => [f.line, f.rule]),
      [
        [1, "js-describe-or-it-skip"],
        [3, "js-test-only-or-fixme"],
        [5, "js-chained-test-skip"],
        [8, "js-x-or-f-test"],
        [10, "js-test-skip-or-only"],
      ],
    );
    // Negatives: domain objects named like test APIs split across lines are not tests.
    const domain = js(["const submit = steps", "  ~skip('dast');", "fit", "  ~ness = 1;"]);
    assert.deepEqual(scanJsTestFile("web/src/domain.test.ts", domain), []);
  });

  it("treats constant-true Playwright skip conditions as unconditional and ignores env names in the message (SLizard: conditional skip misclassification)", () => {
    for (const cond of [
      "Boolean(process.env.RUN_LOGIN_TESTS) || true",
      "(process.env.CI || true)",
      "browserName === 'webkit' || !0",
      "isMobile || 1",
      "true",
    ]) {
      const src = js([`test~skip(${cond}, "always skipped");`]);
      assert.deepEqual(
        scanJsTestFile("web/e2e/login.spec.ts", src).map((f) => f.rule),
        ["js-test-skip-or-only"],
        cond,
      );
    }
    // A non-env condition cannot borrow an env name from the message string.
    const borrowed = js(['test~skip(someFlag, "needs process.env.FOO");']);
    assert.deepEqual(scanJsTestFile("web/e2e/b.spec.ts", borrowed).map((f) => f.rule), ["js-test-skip-or-only"]);

    // Real conditional guards still pass, including multiline and `&&` combinations.
    const ok = js([
      'test~skip(!process.env.RUN_LOGIN_TESTS, "set RUN_LOGIN_TESTS");',
      "test~skip(",
      "  process.env.CI === 'true' && browserName === 'webkit',",
      '  "webkit flaky on CI",',
      ");",
      'test~skip(true, "documented"); // skip-ok: blocked by upstream bug #123',
    ]);
    assert.deepEqual(scanJsTestFile("web/e2e/ok.spec.ts", ok), []);
  });

  it("requires an env/browser guard that can evaluate to false: a specific env var, a browserName comparison (SLizard round 2: env-text exemption)", () => {
    // Always-true or env-free conditions that merely mention guard names are unconditional.
    for (const cond of [
      "typeof process.env === 'object'",
      "Boolean(process.env)",
      "Object.keys(process.env).length >= 0",
      "!!browserName",
      "browserName",
      "Boolean(browserName)",
    ]) {
      const src = js([`test~skip(${cond}, "always skipped");`]);
      assert.deepEqual(scanJsTestFile("web/e2e/env.spec.ts", src).map((f) => f.rule), ["js-test-skip-or-only"], cond);
    }
    // Specific env variables and browserName comparisons stay allowed.
    for (const cond of [
      "!process.env.RUN_LOGIN_TESTS",
      "process.env?.CI === 'true'",
      'process.env["E2E_BASE_URL"] === undefined',
      "browserName !== 'chromium'",
      "TARGET_BROWSER === browserName",
      "['webkit', 'firefox'].includes(browserName)",
      "isMobile",
      "skipReason !== null",
    ]) {
      const src = js([`test~skip(${cond}, "guarded");`]);
      assert.deepEqual(scanJsTestFile("web/e2e/env.spec.ts", src), [], cond);
    }
  });

  it("extracts call arguments across escaped quotes in every string kind, including template literals", () => {
    // An escaped backtick inside a template literal does not close it, so a `)` inside the
    // template is not taken as the end of the call.
    assert.equal(extractCallArgs(["f(a, `x \\` ) y`) + z"], 0, 1), "a, `x \\` ) y`");
    assert.equal(extractCallArgs(['f(a, "x \\" ) y") + z'], 0, 1), 'a, "x \\" ) y"');
    assert.equal(extractCallArgs(["f(a, 'x \\' ) y') + z"], 0, 1), "a, 'x \\' ) y'");
    // Multiline template argument.
    assert.equal(extractCallArgs(["f(cond, `line1", "line2 \\` )`)"], 0, 1), "cond, `line1 line2 \\` )`");
    // Negative: a plain backslash before a non-quote and unescaped closers behave normally.
    assert.equal(extractCallArgs(["f(a, `x\\n`) + g(b)"], 0, 1), "a, `x\\n`");
  });

  it("blocks node:test option skips and runtime context skips, allowing { skip: false } and unrelated skip keys", () => {
    const bad = js([
      'it("a", { s^kip: true }, () => {});',
      "test('b', { t^odo: 'later' }, () => {});",
      'describe("c", { o^nly: true }, () => {});',
      "it(name, { timeout: 5, s^kip: process.env.CI }, () => {});",
      'test("d", (t) => { t~skip("nope"); });',
    ]);
    assert.deepEqual(
      scanJsTestFile("scripts/x.test.mjs", bad).map((f) => [f.line, f.rule]),
      [
        [1, "js-node-test-option-skip"],
        [2, "js-node-test-option-skip"],
        [3, "js-node-test-option-skip"],
        [4, "js-node-test-option-skip"],
        [5, "js-context-skip"],
      ],
    );
    const ok = js([
      'it("a", { s^kip: false }, () => {});',
      'it("b", { timeout: 1000 }, () => {});',
      "const page = await db.find({ s^kip: 10, take: 5 });",
    ]);
    assert.deepEqual(scanJsTestFile("scripts/y.test.mjs", ok), []);
  });

  it("scans tracked symlinked test files and fails closed on dangling or escaping symlinks (SLizard: symlink scan bypass)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ti-link-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ti-outside-"));
    try {
      fs.mkdirSync(path.join(tmp, "web/src"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "fixtures-src"));
      fs.writeFileSync(path.join(tmp, "web/src/ok.test.ts"), 'it("ok", () => {});\n');
      // The target's own name is not a test file, so only the symlink path classifies it.
      fs.writeFileSync(path.join(tmp, "fixtures-src/impl.txt"), js(['describe~skip("hidden", () => {});']));
      fs.symlinkSync("../../fixtures-src/impl.txt", path.join(tmp, "web/src/linked.test.ts"));
      const linked = runTestIntegrityGate(tmp, { config: CONFIG });
      assert.deepEqual(linked.findings.map((f) => [f.file, f.rule]), [["web/src/linked.test.ts", "js-describe-or-it-skip"]]);

      fs.rmSync(path.join(tmp, "fixtures-src/impl.txt"));
      fs.writeFileSync(path.join(outside, "ext.test.ts"), js(['it~skip("x", () => {});']));
      fs.symlinkSync(path.join(outside, "ext.test.ts"), path.join(tmp, "web/src/escape.test.ts"));
      const res = runTestIntegrityGate(tmp, { config: CONFIG });
      assert.deepEqual(res.findings.map((f) => [f.file, f.rule]).sort(), [
        ["web/src/escape.test.ts", "symlink-escape"],
        ["web/src/linked.test.ts", "broken-symlink"],
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("fails closed on missing/malformed gates.config.json and honors testIntegrity.extraSkipDirs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ti-cfg-"));
    try {
      fs.mkdirSync(path.join(tmp, "vendor-tests"));
      fs.writeFileSync(path.join(tmp, "vendor-tests/a.test.ts"), js(['it~skip("x", () => {});']));
      fs.writeFileSync(path.join(tmp, "Taskfile.yml"), "version: '3'\n");
      assert.equal(runTestIntegrityGate(tmp).findings[0].rule, "gates-config-invalid");
      assert.equal(
        runTestIntegrityGate(tmp, { config: { ...CONFIG, testIntegrity: { extraSkipDirs: ["/abs"] } } }).findings[0].rule,
        "gates-config-invalid",
      );
      assert.equal(runTestIntegrityGate(tmp, { config: CONFIG }).ok, false);
      const skipped = runTestIntegrityGate(tmp, {
        config: { ...CONFIG, testIntegrity: { extraSkipDirs: ["vendor-tests"] } },
      });
      assert.equal(skipped.ok, true);
      assert.equal(skipped.scannedCount, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("scans its own engine and self-test with no path exemption and finds nothing", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const res = runTestIntegrityGate(path.resolve(here, "../.."), {
      config: CONFIG,
      files: [path.join(here, "test-integrity-gate.test.mjs")],
    });
    assert.deepEqual(res.findings, []);
    assert.equal(res.scannedCount, 1);
  });

  it("refuses explicit --files targets outside the repository root, also via symlink, without reading them (SLizard round 3)", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ti-out-"));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-ti-root-"));
    try {
      // The outside file would be a finding if it were scanned.
      fs.writeFileSync(path.join(outside, "leak.test.ts"), js(['it~only("x", () => {});']));
      fs.mkdirSync(path.join(tmp, "web/src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "web/src/ok.test.ts"), js(['it("x", () => {});']));
      fs.symlinkSync(path.join(outside, "leak.test.ts"), path.join(tmp, "web/src/link.test.ts"));
      const run = (files) => runTestIntegrityGate(tmp, { config: CONFIG, files });
      const rulesOf = (res) => res.findings.map((f) => f.rule);

      const abs = run([path.join(outside, "leak.test.ts")]);
      assert.deepEqual(rulesOf(abs), ["target-outside-root"]);
      assert.equal(abs.scannedCount, 0);
      assert.deepEqual(rulesOf(run([`../${path.basename(outside)}/leak.test.ts`])), ["target-outside-root"]);
      assert.deepEqual(rulesOf(run(["web/../../x.test.ts"])), ["target-outside-root"]);
      const viaLink = run(["web/src/link.test.ts"]);
      assert.deepEqual(rulesOf(viaLink), ["symlink-escape"]);
      assert.equal(viaLink.scannedCount, 0);

      // Negative: in-root relative, absolute, real-path absolute, and ./-prefixed targets scan normally.
      for (const files of [
        ["web/src/ok.test.ts"],
        [path.join(tmp, "web/src/ok.test.ts")],
        [path.join(fs.realpathSync(tmp), "web/src/ok.test.ts")],
        ["./web/src/ok.test.ts"],
      ]) {
        const ok = run(files);
        assert.deepEqual(ok.findings, [], String(files));
        assert.equal(ok.scannedCount, 1);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("parses node:test options as a balanced argument: multiline, nested, shorthand, quoted, options-first (SLizard round 4)", () => {
    const flagged = [
      'it("a",\n  { s^kip: true },\n  () => {});',
      'it("a", {\n  timeout: 5,\n  s^kip: "flaky",\n}, () => {});',
      'it("a", { timeout: 5, retry: { n: 1 }, s^kip: true }, () => {});',
      'it(name("a"), { t^odo: true }, () => {});',
      'it("a" + b, { o^nly: true }, () => {});',
      "const s^kip = true;\nit(\"a\", { s^kip }, () => {});",
      'it("a", { "s^kip": true }, () => {});',
      "test({ s^kip: true }, () => {});",
      'describe(\n  "suite",\n  {\n    s^kip: process.env.CI,\n  },\n  () => {},\n);',
    ];
    for (const src of flagged) {
      const rulesFound = scanJsTestFile("scripts/x.test.mjs", js([src])).map((f) => f.rule);
      assert.ok(rulesFound.includes("js-node-test-option-skip"), `${src} -> ${rulesFound}`);
    }
    const clean = [
      'it("a", { s^kip: false }, () => {});',
      'it("a", {\n  timeout: 5,\n  o^nly: false,\n}, () => {});',
      'it("a", { timeout: 5 }, () => {});',
      'it("a", { ...opts }, () => {});',
      "expect(x).toEqual({ s^kip: true });",
      "re.test({ s^kip: true });",
      'it("a", () => { run({ s^kip: true }); });',
    ];
    for (const src of clean) {
      assert.deepEqual(scanJsTestFile("scripts/x.test.mjs", js([src])), [], src);
    }
  });

  it("is not blinded by regex literals containing comment or quote characters, or by unquoted URLs (SLizard round 4)", () => {
    for (const hider of ["const re = /a\\/*b/;", "const re = /[/*]/g;", "const q = /'/;", "const el = <a>see https://x.dev/docs</a>;"]) {
      const src = js([hider, 'it~skip("hidden", () => {});']);
      assert.deepEqual(scanJsTestFile("web/src/a.test.tsx", src).map((f) => f.line), [2], hider);
    }
    // Negative: a real comment still hides its text; division is not a regex.
    const realComment = js(["const n = a / b; // it~skip( in a comment", "/* it~only( */ const m = 1;"]);
    assert.deepEqual(scanJsTestFile("web/src/b.test.ts", realComment), []);
  });

  it("detects Python skips split across lines, runtime skipTest / SkipTest, and bare skip imports (SLizard round 4)", () => {
    const flagged = [
      ["@pytest.mark.\\", "    skip(reason='x')", "def test_a():", "    pass"],
      ["def test_a():", "    (pytest", "        .skip('later'))"],
      ["@pytest.mark.skipif(", "    sys.platform == 'win32',", "    reason='x',", ")", "def test_a():", "    pass"],
      ["class T(unittest.TestCase):", "    def test_a(self):", "        self.skipTest('x')"],
      ["def test_a():", "    raise unittest.SkipTest('x')"],
      ["from pytest import skip", "def test_a():", "    skip('x')"],
      ["from unittest import TestCase, skipIf"],
    ];
    for (const lines of flagged) {
      const found = scanPythonTestFile("tests/test_a.py", lines.join("\n"));
      assert.equal(found.length, 1, `${lines.join(" / ")} -> ${JSON.stringify(found)}`);
      assert.equal(found[0].rule, "python-test-skip");
    }
    // Annotated on the line before, or on a line the split match spans: allowed.
    const ok = [
      ["# skip-ok: needs GPU", "@pytest.mark.\\", "    skip(reason='gpu')", "def test_a():", "    pass"],
      ["def test_a():", "    (pytest", "        .skip('gpu'))  # skip-ok: needs GPU"],
      ["def test_skip_logic():", "    skipped = compute()", "    assert not skipped"],
      ["# pytest.skip('x') in a comment", "def test_a():", "    pass"],
    ];
    for (const lines of ok) {
      assert.deepEqual(scanPythonTestFile("tests/test_a.py", lines.join("\n")), [], lines.join(" / "));
    }
  });

  it("lets only read-only git/gh queries feed a pipe that ends in || true (SLizard round 4: mutating pipe sources)", () => {
    const run = (cmd) => scanCiConfigFile(".github/workflows/ci.yml", `      - run: ${cmd}`).map((f) => f.rule);
    for (const bad of [
      "git push origin HEAD | grep -q done || true",
      "git -c user.name=x commit -m y | cat || true",
      "gh pr merge 12 --squash | grep merged || true",
      "gh release create v1 | tail -1 || true",
      "gh api -X POST repos/o/r/labels -f name=x | grep id || true",
      "gh api repos/o/r/issues --field title=x | grep id || true",
      "sed -i s/a/b/ f.txt | grep b || true",
      "find . -name '*.tmp' -delete | grep x || true",
      "npm test | grep ok || true",
    ]) {
      assert.deepEqual(run(bad), ["ci-swallowed-exit"], bad);
    }
    for (const good of [
      "git log --oneline origin/main..HEAD | grep -q fixup || true",
      "git diff --name-only HEAD~1 | grep -E '\\.md$' || true",
      "git -C sub rev-parse HEAD | cut -c1-7 | grep x || true",
      "gh pr view 12 --json labels | grep -q bug || true",
      "gh api repos/o/r/pulls/12 | grep -q merged || true",
      "find . -name '*.md' | grep docs || true",
    ]) {
      assert.deepEqual(run(good), [], good);
    }
  });
});
