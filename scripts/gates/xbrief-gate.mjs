#!/usr/bin/env node
/**
 * Zero-dependency fail-closed Code-PR x-brief Gate.
 *
 * Enforces that any change modifying source code includes or references exactly
 * one-or-more active (non-`merged`, non-`superseded`) valid filed x-briefs
 * (`docs/x-briefs/XB-NNN-<slug>.md`) containing non-empty:
 * - ## User Stories
 * - ## Acceptance Criteria
 * - ## Pre-PR Review Log
 * and exactly one well-formed `- **Status:** \`<status>\`` line with a known status.
 * A brief counts when it is in the change set or intentionally referenced: an
 * `(XB-NNN)` group or `XB-NNN:` prefix in the PR title / a commit subject, or an
 * `X-Brief: XB-NNN` / `Refs: XB-NNN` trailer line in the PR body / a commit body.
 *
 * Source classification (any match => source):
 * - repo-specific `xbrief.sourcePrefixes` / `xbrief.sourceExactFiles` from
 *   scripts/gates/gates.config.json (strict schema, fail closed when missing/malformed);
 * - built-in prefixes `scripts/gates/` (gate engines + config) and `.github/workflows/`;
 * - any file with a code extension anywhere in the repo (backstop for new dirs), and
 *   infrastructure/build definitions (Dockerfile, compose files, Makefile, Taskfile,
 *   justfile, Procfile, fly.toml, Terraform/HCL).
 *
 * Fail-closed git handling: the root must be the git top-level, the base ref must
 * resolve, every git call must succeed, renames count as delete + add, and an empty
 * changed-file list is a failure (never a silent docs-only pass).
 * Docs-only changes (non-empty, no source path) pass without an x-brief.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { configErrorFinding, loadGatesConfig } from "./gates-common.mjs";

const XBRIEF_DIR = "docs/x-briefs";
const XBRIEF_FILE_RE = /^docs\/x-briefs\/XB-\d{3,}-[a-z0-9][a-z0-9-]*\.md$/;
const XBRIEF_ENTRY_ID_RE = /^(XB-\d{3,})-.*\.md$/;
const XBRIEF_REF_RE = /\bXB-\d{3,}\b/g;

const BUILTIN_SOURCE_PREFIXES = ["scripts/gates/", ".github/workflows/"];
const SOURCE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|go|py|rs|java|kt|kts|rb|php|cs|swift|c|h|cc|cpp|hpp|sh|bash|zsh|ps1|vue|svelte|astro|sql|proto|graphql)$/i;
// Infrastructure and build definitions count as source wherever they live (SLizard round 2):
// container images and compose stacks, make/task/just runners, process and deploy manifests,
// and Terraform/HCL.
const SOURCE_BASENAME_RE =
  /^(?:(?:Dockerfile|Containerfile)(?:\..+)?|(?:docker-)?compose(?:\.[\w-]+)*\.ya?ml|(?:GNU)?[Mm]akefile|[^/]+\.mk|Taskfile(?:\.[\w-]+)?\.ya?ml|[Jj]ustfile|\.justfile|Procfile(?:\..+)?|fly(?:\.[\w-]+)?\.toml|[^/]+\.(?:tf|tfvars|hcl))$/;

const REQUIRED_SECTIONS = ["User Stories", "Acceptance Criteria", "Pre-PR Review Log"];
const KNOWN_STATUSES = new Set(["draft", "in-progress", "ready-for-pr", "merged", "superseded"]);
const INACTIVE_STATUSES = new Set(["merged", "superseded"]);
const MALFORMED_STATUS = "\u0000malformed";
// A status declaration is any `- **Status:**` list line; its value must be exactly one
// backticked (or bare) token with nothing else on the line, or it is malformed.
const STATUS_DECL_RE = /^\s*[-*]\s*\*\*Status:\*\*(.*)$/i;
const STATUS_VALUE_RE = /^\s*(`?)([a-z0-9][a-z0-9_-]*)\1\s*$/i;

// Intentional x-brief references in PR / commit text. A passing mention in prose
// ("unrelated to XB-001") never counts (SLizard round 2); the accepted deliberate forms
// (SLizard round 3 widened the notation, not the places) are:
// - title / commit subject: an ID group "fix: thing (XB-012)", a prefix "XB-012: thing",
//   or a bracketed prefix "[XB-012] thing";
// - body trailer line: "X-Brief: XB-012", "Refs: XB-012, XB-013", "Refs: [XB-012]",
//   "Refs: [XB-012](docs/x-briefs/XB-012-x.md)", or the PR-template form
//   "- **x-brief:** `XB-012` (`docs/x-briefs/XB-012-x.md`)";
// - body trailer block: a key line with no value ("Refs:") followed by list items that are
//   each one ID token, optionally followed by " — description".
// Each ID token may be wrapped in backticks or brackets and carry a markdown link target;
// IDs are read from the token text only, never from a link target or a parenthetical.
const XB_TOKEN = String.raw`(?:\[\s*)?` + "`?" + String.raw`XB-\d{3,}` + "`?" + String.raw`(?:\s*\])?(?:\([^()\s]*\))?`;
const XB_ID_LIST = String.raw`${XB_TOKEN}(?:(?:\s*[,/&]\s*|\s+and\s+|\s+)${XB_TOKEN})*`;
const REF_GROUP_RE = new RegExp(String.raw`\((${XB_ID_LIST})\)`, "g");
const REF_PREFIX_RE = new RegExp(String.raw`^\s*(?:\[\s*(${XB_ID_LIST})\s*\](?!\()|(${XB_ID_LIST})\s*:)`);
const REF_KEY = String.raw`(?:\*\*|__)?(?:X-?Brief|Brief|Refs?)\s*(?::\s*(?:\*\*|__)?|(?:\*\*|__)\s*:)`;
const REF_TRAILER_RE = new RegExp(
  String.raw`^\s*(?:[-*+]\s+)?${REF_KEY}\s*(${XB_ID_LIST})?\s*(?:\([^()]*\))?\s*\.?\s*$`,
  "i",
);
const REF_LIST_ITEM_RE = new RegExp(String.raw`^\s*[-*+]\s+(${XB_TOKEN})\s*(?:(?:—|–|-|:)\s+\S.*)?$`);

/**
 * True if a repo-relative path counts as source code requiring an x-brief.
 * @param {string} relPath
 * @param {{ xbrief: { sourcePrefixes: readonly string[], sourceExactFiles: readonly string[] } }} config
 */
export function isSourceCodePath(relPath, config) {
  if (!config || !config.xbrief) {
    throw new TypeError("isSourceCodePath requires a validated gates config");
  }
  const norm = relPath.split(path.sep).join("/");
  if (config.xbrief.sourceExactFiles.includes(norm)) return true;
  if (BUILTIN_SOURCE_PREFIXES.some((prefix) => norm.startsWith(prefix))) return true;
  if (config.xbrief.sourcePrefixes.some((prefix) => norm.startsWith(prefix))) return true;
  return SOURCE_EXT_RE.test(norm) || SOURCE_BASENAME_RE.test(path.posix.basename(norm));
}

function isMarkdownTableSep(line) {
  const t = line.trim();
  if (!t.includes("|")) return false;
  const cells = t
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isEmptyTableRow(line) {
  const t = line.trim();
  if (!t.includes("|")) return false;
  const cells = t
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => c === "" || c === "-");
}

function hasMeaningfulSectionContent(body) {
  const stripped = body.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const meaningful = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const next = lines[i + 1] ?? "";
    // A bare table header + separator with 0 data rows is not meaningful content.
    if (line.includes("|") && isMarkdownTableSep(next)) {
      i += 1;
      continue;
    }
    if (isMarkdownTableSep(line)) continue;
    if (isEmptyTableRow(line)) continue;
    meaningful.push(line);
  }
  return meaningful.length > 0;
}

/**
 * Return every declared `- **Status:** \`<status>\`` value outside fenced code blocks, lowercased.
 * @param {string} content
 * @returns {string[]}
 */
export function extractXbriefStatuses(content) {
  const statuses = [];
  let fence = null;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fence) {
        fence = { marker, len };
      } else if (fence.marker === marker && len >= fence.len && trimmed.slice(len).trim() === "") {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    const decl = STATUS_DECL_RE.exec(line);
    if (!decl) continue;
    const value = STATUS_VALUE_RE.exec(decl[1]);
    statuses.push(value ? value[2].toLowerCase() : MALFORMED_STATUS);
  }
  return statuses;
}

/**
 * Extract intentional XB-NNN references from a title/subject line and a body.
 * @param {string} subject PR title or commit subject
 * @param {string} body PR body or commit body
 * @returns {string[]}
 */
export function extractIntentionalXbriefRefs(subject, body) {
  const lists = [];
  const firstLine = (subject || "").split(/\r?\n/)[0];
  for (const m of firstLine.matchAll(REF_GROUP_RE)) lists.push(m[1]);
  const prefix = REF_PREFIX_RE.exec(firstLine);
  if (prefix) lists.push(prefix[1] ?? prefix[2]);
  let inBlock = false;
  for (const line of (body || "").split(/\r?\n/)) {
    if (inBlock) {
      const item = REF_LIST_ITEM_RE.exec(line);
      if (item) {
        lists.push(item[1]);
        continue;
      }
      inBlock = false;
    }
    const trailer = REF_TRAILER_RE.exec(line);
    if (!trailer) continue;
    if (trailer[1]) lists.push(trailer[1]);
    else inBlock = true;
  }
  const ids = new Set();
  for (const list of lists) {
    // Drop markdown link targets so only the visible ID text counts.
    for (const m of list.replace(/\([^()]*\)/g, " ").matchAll(XBRIEF_REF_RE)) ids.add(m[0]);
  }
  return [...ids];
}

/**
 * The single declared status, or null when it is missing or declared more than once.
 * @param {string} content
 * @returns {string | null}
 */
export function extractXbriefStatus(content) {
  const statuses = extractXbriefStatuses(content);
  return statuses.length === 1 ? statuses[0] : null;
}

/**
 * Validate the structure and required non-empty sections of an x-brief markdown file.
 * @param {string} relPath
 * @param {string} content
 */
export function validateXbriefContent(relPath, content) {
  const findings = [];
  if (!XBRIEF_FILE_RE.test(relPath)) {
    findings.push({
      file: relPath,
      rule: "xbrief-filename",
      message: "x-brief path must match docs/x-briefs/XB-NNN-<kebab-slug>.md",
    });
  }

  const lines = content.split(/\r?\n/);
  const sections = new Map();
  let currentHeading = null;
  let currentBody = [];
  let fence = null;

  const flush = () => {
    if (currentHeading !== null) {
      sections.set(currentHeading, currentBody.join("\n").trim());
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      if (!fence) {
        fence = { marker, len };
      } else if (
        fence.marker === marker &&
        len >= fence.len &&
        trimmed.slice(len).trim() === ""
      ) {
        fence = null;
      }
      if (currentHeading !== null) {
        currentBody.push(line);
      }
      continue;
    }

    if (!fence) {
      const h2 = /^##\s+(.+?)\s*#*$/.exec(line);
      if (h2) {
        flush();
        currentHeading = h2[1].trim();
        currentBody = [];
        continue;
      }
    }

    if (currentHeading !== null) {
      currentBody.push(line);
    }
  }
  flush();

  for (const required of REQUIRED_SECTIONS) {
    if (!sections.has(required)) {
      findings.push({
        file: relPath,
        rule: "xbrief-missing-section",
        message: `Missing required section '## ${required}'`,
      });
      continue;
    }
    const body = sections.get(required) || "";
    if (!hasMeaningfulSectionContent(body)) {
      findings.push({
        file: relPath,
        rule: "xbrief-empty-section",
        message: `Required section '## ${required}' is empty`,
      });
    }
  }

  const statuses = extractXbriefStatuses(content);
  if (statuses.length === 0) {
    findings.push({
      file: relPath,
      rule: "xbrief-missing-status",
      message: "Missing '- **Status:** `<status>`' line",
    });
  } else if (statuses.length > 1) {
    findings.push({
      file: relPath,
      rule: "xbrief-ambiguous-status",
      message: `Status declared ${statuses.length} times (${statuses.map((x) => (x === MALFORMED_STATUS ? "<malformed>" : x)).join(", ")}) — keep exactly one`,
    });
  } else if (statuses[0] === MALFORMED_STATUS) {
    findings.push({
      file: relPath,
      rule: "xbrief-malformed-status",
      message: "Status line must be exactly '- **Status:** `<status>`' with nothing else on the line",
    });
  } else if (!KNOWN_STATUSES.has(statuses[0])) {
    findings.push({
      file: relPath,
      rule: "xbrief-unknown-status",
      message: `Unknown status '${statuses[0]}' (expected one of: ${[...KNOWN_STATUSES].join(", ")})`,
    });
  }

  return findings;
}

/**
 * Index every docs/x-briefs/XB-NNN-*.md entry by ID.
 * @param {string} rootDir
 * @returns {Map<string, string[]>}
 */
function indexXbriefsById(rootDir) {
  const index = new Map();
  const dir = path.join(rootDir, XBRIEF_DIR);
  if (!fs.existsSync(dir)) return index;
  for (const entry of fs.readdirSync(dir).sort()) {
    const m = XBRIEF_ENTRY_ID_RE.exec(entry);
    if (!m) continue;
    const list = index.get(m[1]) ?? [];
    list.push(`${XBRIEF_DIR}/${entry}`);
    index.set(m[1], list);
  }
  return index;
}

/**
 * A brief must be a regular file whose real path is inside the repository's real
 * `docs/x-briefs/` directory (SLizard round 3): a symlink named like a brief may point at a
 * file elsewhere in or outside the repo, and that file must never satisfy the gate.
 * Returns a finding, or null when the placement is fine. A missing path returns null so the
 * reader reports it as `unreadable-file`.
 * @param {string} rootDir
 * @param {string} relPath
 */
function briefPlacementFinding(rootDir, relPath) {
  const full = path.join(rootDir, relPath);
  let lst;
  try {
    lst = fs.lstatSync(full);
  } catch {
    return null;
  }
  const fail = (message) => ({ file: relPath, rule: "xbrief-not-regular-file", message });
  let real;
  let dirReal;
  try {
    real = fs.realpathSync(full);
    dirReal = fs.realpathSync(path.join(rootDir, XBRIEF_DIR));
  } catch {
    return fail("Fail-closed: x-brief symlink does not resolve");
  }
  const rel = path.relative(dirReal, real);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    return fail(`Fail-closed: x-brief must be a file directly inside ${XBRIEF_DIR}/; '${relPath}' resolves elsewhere`);
  }
  if (!fs.statSync(real).isFile()) {
    return fail(`Fail-closed: x-brief '${relPath}' is not a regular file`);
  }
  if (lst.isSymbolicLink() && real !== path.join(dirReal, path.basename(relPath))) {
    // An in-directory alias (XB-009-x.md -> XB-001-y.md) would let one brief satisfy two IDs.
    return fail(`Fail-closed: x-brief '${relPath}' is a symlink to another file; commit the brief itself`);
  }
  return null;
}

function idOfBrief(relPath) {
  const m = XBRIEF_ENTRY_ID_RE.exec(path.posix.basename(relPath));
  return m ? m[1] : null;
}

function git(rootDir, args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function splitNul(out) {
  return out.split("\0").filter((s) => s.length > 0);
}

/**
 * Compute changed files (committed vs base, plus staged/unstaged/untracked) fail-closed.
 * Returns `{ files }` or `{ finding }`.
 * @param {string} rootDir
 * @param {string} baseRef
 */
function getGitChangedFiles(rootDir, baseRef) {
  const fail = (rule, message) => ({ finding: { file: ".", rule, message } });
  let toplevel;
  try {
    toplevel = git(rootDir, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return fail("git-diff-failed", `Fail-closed: '${rootDir}' is not inside a git work tree`);
  }
  if (fs.realpathSync(toplevel) !== fs.realpathSync(rootDir)) {
    return fail(
      "git-root-mismatch",
      `Fail-closed: --root must be the git top-level ('${toplevel}'), not a subdirectory, so changed paths are classified correctly`,
    );
  }
  try {
    git(rootDir, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
  } catch {
    return fail("git-base-missing", `Fail-closed: base ref '${baseRef}' does not resolve to a commit. ${baseRefHint(rootDir)}`);
  }
  const files = new Set();
  try {
    // -z: no path quoting (non-ASCII paths stay classifiable); --no-renames: a move out of a
    // source dir reports the deleted source path too.
    for (const f of splitNul(git(rootDir, ["diff", "-z", "--no-renames", "--name-only", `${baseRef}...HEAD`]))) files.add(f);
    for (const f of splitNul(git(rootDir, ["diff", "-z", "--no-renames", "--name-only", "HEAD"]))) files.add(f);
    for (const f of splitNul(git(rootDir, ["ls-files", "-z", "--others", "--exclude-standard"]))) files.add(f);
  } catch (err) {
    return fail(
      "git-diff-failed",
      `Fail-closed: unable to compute changed files against '${baseRef}': ${err instanceof Error ? err.message.split("\n")[0] : String(err)}. ${baseRefHint(rootDir)}`,
    );
  }
  return { files: [...files] };
}

/**
 * Commit subjects and bodies on the branch (`base..HEAD`). Fails closed (SLizard round 4):
 * a git error is returned as `{ error }` so the gate reports it instead of silently
 * treating the commits as carrying no references.
 * @returns {{ commits: Array<{ subject: string, body: string }> } | { error: string }}
 */
function getGitCommits(rootDir, baseRef) {
  let out;
  try {
    out = git(rootDir, ["log", "-z", "--format=%s%x1f%b", `${baseRef}..HEAD`]);
  } catch (err) {
    return { error: err instanceof Error ? err.message.split("\n")[0] : String(err) };
  }
  return {
    commits: splitNul(out).map((rec) => {
      const [subject, body = ""] = rec.split("\x1f");
      return { subject: subject.trim(), body };
    }),
  };
}

/**
 * An actionable hint for a base ref that cannot be used: shallow clones and missing
 * remote-tracking refs are the usual causes.
 * @param {string} rootDir
 */
function baseRefHint(rootDir) {
  let shallow = false;
  try {
    shallow = git(rootDir, ["rev-parse", "--is-shallow-repository"]).trim() === "true";
  } catch {
    // Older git without --is-shallow-repository: no shallow hint.
  }
  return [
    shallow ? "This checkout is shallow, so the base commit or the merge base is missing." : "",
    "Locally: `git fetch origin main` (or pass --base <ref>).",
    "In CI: actions/checkout with `fetch-depth: 0` and `--base \"$BASE_SHA\"` (the PR base SHA).",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Run the Code-PR x-brief gate.
 * @param {string} rootDir
 * @param {{ changedFiles?: string[], baseRef?: string, prTitle?: string, prBody?: string, config?: unknown }} [options]
 */
export function runXbriefGate(rootDir, options = {}) {
  const failed = (findings) => ({ ok: false, requiresXbrief: true, briefFiles: [], findings });
  const loaded = loadGatesConfig(rootDir, options);
  if (loaded.error) return failed([configErrorFinding(loaded.error)]);
  const { config } = loaded;

  const findings = [];
  const explicitFilesMode = Array.isArray(options.changedFiles);
  let changedFiles = options.changedFiles;
  const resolvedBaseRef = explicitFilesMode ? options.baseRef : options.baseRef || "origin/main";

  if (!explicitFilesMode) {
    const detected = getGitChangedFiles(rootDir, resolvedBaseRef);
    if (detected.finding) return failed([detected.finding]);
    changedFiles = detected.files;
  }

  const normalized = changedFiles.map((f) => f.split(path.sep).join("/")).filter((f) => f.length > 0);
  if (normalized.length === 0) {
    return failed([
      {
        file: ".",
        rule: "no-changed-files",
        message: `Fail-closed: no changed files detected${resolvedBaseRef ? ` against '${resolvedBaseRef}'` : ""} — refusing to treat an empty change set as docs-only`,
      },
    ]);
  }

  const sourceChanged = normalized.some((f) => isSourceCodePath(f, config));
  if (!sourceChanged) {
    return { ok: true, requiresXbrief: false, briefFiles: [], findings: [] };
  }

  const index = indexXbriefsById(rootDir);
  const candidateBriefs = new Set();
  for (const f of normalized) {
    if (!XBRIEF_FILE_RE.test(f)) continue;
    // In git-diff mode, a deleted x-brief is not a candidate (deleting an old brief must not
    // error), while explicit --files still fails closed on a missing path.
    if (!explicitFilesMode && !fs.existsSync(path.join(rootDir, f))) continue;
    candidateBriefs.add(f);
  }

  // Also resolve intentional XB-NNN references (title/subject group or prefix, body trailer)
  // from the PR title/body and the branch's commit messages. Passing mentions do not count.
  const refIds = new Set(extractIntentionalXbriefRefs(options.prTitle || "", options.prBody || ""));
  let commits = [];
  if (resolvedBaseRef) {
    const log = getGitCommits(rootDir, resolvedBaseRef);
    if (log.error) {
      return failed([
        {
          file: ".",
          rule: "git-log-failed",
          message: `Fail-closed: unable to read commit messages in '${resolvedBaseRef}..HEAD' for x-brief references: ${log.error}. ${baseRefHint(rootDir)}`,
        },
      ]);
    }
    commits = log.commits;
  }
  for (const { subject, body } of commits) {
    for (const id of extractIntentionalXbriefRefs(subject, body)) refIds.add(id);
  }
  for (const id of refIds) {
    for (const resolved of index.get(id) ?? []) candidateBriefs.add(resolved);
  }

  if (candidateBriefs.size === 0) {
    findings.push({
      file: `${XBRIEF_DIR}/`,
      rule: "xbrief-required",
      message: "Source code was modified without a filed or referenced docs/x-briefs/XB-NNN-<slug>.md brief",
    });
    return failed(findings);
  }

  // Every XB-NNN must map to exactly one file, or references are ambiguous.
  const reportedDupes = new Set();
  for (const relPath of candidateBriefs) {
    const id = idOfBrief(relPath);
    const owners = id ? index.get(id) ?? [] : [];
    if (owners.length > 1 && !reportedDupes.has(id)) {
      reportedDupes.add(id);
      findings.push({
        file: owners[0],
        rule: "xbrief-duplicate-id",
        message: `${id} is used by ${owners.length} briefs (${owners.join(", ")}) — IDs must be unique`,
      });
    }
  }

  const validBriefs = [];
  const activeValidBriefs = [];
  for (const relPath of [...candidateBriefs].sort()) {
    const placement = briefPlacementFinding(rootDir, relPath);
    if (placement) {
      findings.push(placement);
      continue;
    }
    let content;
    try {
      content = fs.readFileSync(path.join(rootDir, relPath), "utf8");
    } catch (err) {
      findings.push({
        file: relPath,
        rule: "unreadable-file",
        message: `Failed to read x-brief: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    const briefFindings = validateXbriefContent(relPath, content);
    if (briefFindings.length > 0) {
      findings.push(...briefFindings);
      continue;
    }
    validBriefs.push(relPath);
    if (!INACTIVE_STATUSES.has(extractXbriefStatus(content))) activeValidBriefs.push(relPath);
  }

  if (validBriefs.length > 0 && activeValidBriefs.length === 0) {
    findings.push({
      file: validBriefs[0],
      rule: "xbrief-inactive-status",
      message: `Referenced x-brief(s) are already merged or superseded (${validBriefs.join(", ")}) — file or reference an active x-brief`,
    });
  }

  return {
    ok: findings.length === 0 && activeValidBriefs.length > 0,
    requiresXbrief: true,
    briefFiles: activeValidBriefs,
    findings,
  };
}

function main(argv) {
  let rootDir = process.cwd();
  let baseRef = "origin/main";
  let prTitle = process.env.PR_TITLE || "";
  let prBody = process.env.PR_BODY || "";
  let explicitFiles;

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--base" && argv[i + 1]) {
      baseRef = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--pr-title" && argv[i + 1]) {
      prTitle = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--pr-body" && argv[i + 1]) {
      prBody = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--files") {
      explicitFiles = argv.slice(i + 1);
      break;
    }
  }

  const result = runXbriefGate(rootDir, {
    ...(explicitFiles ? { changedFiles: explicitFiles } : { baseRef }),
    prTitle,
    prBody,
  });

  if (!result.ok) {
    console.error(`xbrief-gate: FAILED (${result.findings.length} finding(s))`);
    for (const f of result.findings) {
      console.error(`  ${f.file} [${f.rule}] ${f.message}`);
    }
    process.exit(1);
  }
  if (!result.requiresXbrief) {
    console.log("xbrief-gate: ok (docs-only change; no x-brief required)");
  } else {
    console.log(`xbrief-gate: ok (validated ${result.briefFiles.join(", ")})`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
