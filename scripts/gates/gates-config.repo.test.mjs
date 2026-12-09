import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadGatesConfig, walkRepoFiles } from "./gates-common.mjs";
import { isSourceCodePath } from "./xbrief-gate.mjs";

// The engine self-tests inject synthetic configs on purpose. This file is the other half
// (SLizard round 3): it checks THIS repo's real scripts/gates/gates.config.json against
// THIS repo's tracked tree, so a stale, mistyped, or incomplete source layout fails here.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Tracked files (git) when the root is a git top-level, else every walked file. */
function repoFiles() {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (fs.realpathSync(top) === fs.realpathSync(repoRoot)) {
      const out = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
      return out.split("\0").filter((f) => f.length > 0);
    }
  } catch {
    // Not a git checkout (e.g. the canonical kit): fall back to the walker below.
  }
  return walkRepoFiles(repoRoot).files.map((f) => f.relPath);
}

const loaded = loadGatesConfig(repoRoot);
const files = repoFiles();
const under = (dir) => (f) => f.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
// Built-in classification only (code extensions, infra basenames, gate/workflow prefixes).
const BACKSTOP_ONLY = { xbrief: { sourcePrefixes: [], sourceExactFiles: [] } };

describe("gates.config.json matches this repository", () => {
  it("loads under the strict schema", () => {
    assert.equal(loaded.error, undefined, loaded.error && loaded.error.message);
  });

  it("names only source prefixes, exact files, and non-source dirs that exist with files", () => {
    const { sourcePrefixes, sourceExactFiles, nonSourceDirs } = loaded.config.xbrief;
    for (const prefix of sourcePrefixes) {
      assert.ok(files.some(under(prefix)), `xbrief.sourcePrefixes '${prefix}' matches no file`);
    }
    for (const file of sourceExactFiles) {
      assert.ok(files.includes(file), `xbrief.sourceExactFiles '${file}' does not exist`);
    }
    for (const dir of nonSourceDirs) {
      assert.ok(files.some(under(dir)), `xbrief.nonSourceDirs '${dir}' matches no file`);
      assert.ok(
        !sourcePrefixes.some((p) => p.startsWith(`${dir}/`) || `${dir}/`.startsWith(p)),
        `xbrief.nonSourceDirs '${dir}' overlaps a source prefix`,
      );
    }
  });

  it("classifies every file under a configured source prefix as source, data and config files included", () => {
    const { config } = loaded;
    for (const prefix of config.xbrief.sourcePrefixes) {
      for (const f of files.filter(under(prefix))) {
        assert.equal(isSourceCodePath(f, config), true, f);
      }
    }
    for (const f of config.xbrief.sourceExactFiles) assert.equal(isSourceCodePath(f, config), true, f);
  });

  it("puts every code file outside the source prefixes in a declared non-source dir", () => {
    const { sourcePrefixes, nonSourceDirs } = loaded.config.xbrief;
    const undeclared = new Set();
    for (const f of files) {
      if (!f.includes("/")) continue; // root files: sourceExactFiles / backstop
      if (f.startsWith("scripts/gates/") || f.startsWith(".github/workflows/")) continue; // built-in source
      if (!isSourceCodePath(f, BACKSTOP_ONLY)) continue; // not code
      if (sourcePrefixes.some((p) => f.startsWith(p))) continue;
      if (nonSourceDirs.some((d) => under(d)(f))) continue;
      undeclared.add(f.split("/")[0]);
    }
    assert.deepEqual(
      [...undeclared].sort(),
      [],
      "these top-level dirs hold code but are neither xbrief.sourcePrefixes nor xbrief.nonSourceDirs; add each to one of them",
    );
  });
});
