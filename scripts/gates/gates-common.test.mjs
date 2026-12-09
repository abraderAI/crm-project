import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  GATES_CONFIG_REL,
  GatesConfigError,
  loadGatesConfig,
  toRepoRel,
  validateGatesConfig,
  walkRepoFiles,
} from "./gates-common.mjs";

// A synthetic config; self-tests never read a repo's real gates.config.json.
function valid() {
  return {
    schemaVersion: 1,
    xbrief: { sourcePrefixes: ["src/", ".cursor/"], sourceExactFiles: ["Taskfile.yml"], nonSourceDirs: [] },
    docHygiene: { fixedDocFiles: ["README.md", ".github/PULL_REQUEST_TEMPLATE.md"], fixedDocDirs: ["docs/x-briefs"] },
    securitySandbox: { extraSkipDirs: ["data"], generatedDirs: ["dist-app"] },
    testIntegrity: { extraSkipDirs: [] },
  };
}

function withTmp(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-common-"));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function problemsOf(raw) {
  try {
    validateGatesConfig(raw);
  } catch (err) {
    assert.ok(err instanceof GatesConfigError);
    return err.problems;
  }
  return [];
}

describe("gates-common", () => {
  it("accepts a valid config and returns a deeply frozen copy", () => {
    const cfg = validateGatesConfig(valid());
    assert.deepEqual(cfg, valid());
    assert.ok(Object.isFrozen(cfg));
    assert.ok(Object.isFrozen(cfg.xbrief));
    assert.ok(Object.isFrozen(cfg.xbrief.sourcePrefixes));
  });

  it("rejects every malformed shape with a specific problem (strict schema)", () => {
    const cases = [
      [null, /top level must be a JSON object/],
      [[], /top level must be a JSON object/],
      [{ ...valid(), schemaVersion: 2 }, /schemaVersion must be 1/],
      [{ ...valid(), extra: true }, /unknown top-level key 'extra'/],
      [{ ...valid(), xbrief: undefined }, /'xbrief' must be an object/],
      [{ ...valid(), xbrief: { ...valid().xbrief, sourceDirs: [] } }, /unknown key 'xbrief.sourceDirs'/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [] } }, /'xbrief.nonSourceDirs' must be an array/],
      [{ ...valid(), xbrief: { ...valid().xbrief, nonSourceDirs: ["docs/"] } }, /must not end with '\/'/],
      [{ ...valid(), xbrief: { sourcePrefixes: "src/", sourceExactFiles: [], nonSourceDirs: [] } }, /'xbrief.sourcePrefixes' must be an array/],
      [{ ...valid(), xbrief: { sourcePrefixes: [], sourceExactFiles: [], nonSourceDirs: [] } }, /at least 1 entry/],
      [{ ...valid(), docHygiene: { fixedDocFiles: [], fixedDocDirs: [] } }, /at least 1 entry/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src"], sourceExactFiles: [], nonSourceDirs: [] } }, /must end with '\/'/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["/src/"], sourceExactFiles: [], nonSourceDirs: [] } }, /repo-relative/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["../src/"], sourceExactFiles: [], nonSourceDirs: [] } }, /'\.\.' segments/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/**/"], sourceExactFiles: [], nonSourceDirs: [] } }, /no glob/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src\\x/"], sourceExactFiles: [], nonSourceDirs: [] } }, /'\/' separators/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/", "src/"], sourceExactFiles: [], nonSourceDirs: [] } }, /duplicate entry 'src\/'/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: ["docs/"], nonSourceDirs: [] } }, /must not end with '\/'/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [""], nonSourceDirs: [] } }, /must be non-empty/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [" a"], nonSourceDirs: [] } }, /whitespace/],
      [{ ...valid(), xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [7], nonSourceDirs: [] } }, /must be a string/],
      [{ ...valid(), securitySandbox: { extraSkipDirs: ["a//b"], generatedDirs: [] } }, /empty, '\.', or '\.\.' segments/],
      [{ ...valid(), securitySandbox: { extraSkipDirs: ["./a"], generatedDirs: [] } }, /empty, '\.', or '\.\.' segments/],
      [{ ...valid(), testIntegrity: {} }, /'testIntegrity.extraSkipDirs' must be an array/],
    ];
    for (const [raw, re] of cases) {
      const problems = problemsOf(raw);
      assert.ok(problems.some((p) => re.test(p)), `${JSON.stringify(raw)} -> ${JSON.stringify(problems)}`);
    }
  });

  it("loads from <root>/scripts/gates/gates.config.json and fails closed when missing, unparsable, or invalid", () => {
    withTmp((tmp) => {
      const missing = loadGatesConfig(tmp);
      assert.ok(missing.error instanceof GatesConfigError);
      assert.match(missing.error.message, /cannot read config/);

      fs.mkdirSync(path.join(tmp, "scripts/gates"), { recursive: true });
      const file = path.join(tmp, GATES_CONFIG_REL);
      fs.writeFileSync(file, "{ nope");
      assert.match(loadGatesConfig(tmp).error.message, /invalid JSON/);

      fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1 }));
      assert.ok(loadGatesConfig(tmp).error instanceof GatesConfigError);

      fs.writeFileSync(file, JSON.stringify(valid()));
      assert.deepEqual(loadGatesConfig(tmp).config, valid());

      // Injected config wins over the file and is validated just as strictly.
      assert.ok(loadGatesConfig(tmp, { config: { schemaVersion: 1 } }).error instanceof GatesConfigError);
    });
  });

  it("walks files, skips baseline and configured dirs, follows in-repo symlinks, and reports dangling/escaping/cyclic links safely", () => {
    withTmp((tmp) => {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gate-common-out-"));
      try {
        fs.mkdirSync(path.join(tmp, "src/data"), { recursive: true });
        fs.mkdirSync(path.join(tmp, "data"));
        fs.mkdirSync(path.join(tmp, "node_modules/x"), { recursive: true });
        fs.writeFileSync(path.join(tmp, "src/a.ts"), "a");
        fs.writeFileSync(path.join(tmp, "src/data/b.ts"), "b");
        fs.writeFileSync(path.join(tmp, "data/c.json"), "c");
        fs.writeFileSync(path.join(tmp, "node_modules/x/d.js"), "d");
        fs.writeFileSync(path.join(outside, "e.txt"), "e");
        fs.symlinkSync("src/a.ts", path.join(tmp, "link-a.ts"));
        fs.symlinkSync("src", path.join(tmp, "link-src"));
        fs.symlinkSync(".", path.join(tmp, "src/self"));
        fs.symlinkSync("missing.ts", path.join(tmp, "dangling.ts"));
        fs.symlinkSync(path.join(outside, "e.txt"), path.join(tmp, "escape.txt"));
        fs.symlinkSync("data", path.join(tmp, "data-link"));

        const res = walkRepoFiles(tmp, { skipRelDirs: ["data"] });
        // Real files are always reported under their real path, and additionally under any
        // in-repo symlinked directory; the src/self -> . cycle is cut.
        assert.deepEqual(res.files.map((f) => f.relPath).sort(), [
          "data-link/c.json",
          "link-a.ts",
          "link-src/a.ts",
          "link-src/data/b.ts",
          "src/a.ts",
          "src/data/b.ts",
        ]);
        assert.equal(res.files.find((f) => f.relPath === "link-a.ts").isSymlink, true);
        assert.deepEqual(res.findings.map((f) => [f.file, f.rule]).sort(), [
          ["dangling.ts", "broken-symlink"],
          ["escape.txt", "symlink-escape"],
        ]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it("normalizes explicit paths to POSIX repo-relative form", () => {
    assert.equal(toRepoRel("/repo", "./scripts/gates/x.mjs"), "scripts/gates/x.mjs");
    assert.equal(toRepoRel("/repo", "/repo/src/a.ts"), "src/a.ts");
  });
});
