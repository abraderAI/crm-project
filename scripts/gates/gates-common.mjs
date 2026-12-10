/**
 * Shared zero-dependency helpers for the fail-closed repo gates.
 *
 * 1. `gates.config.json` loading with a strict schema. Every repo-specific
 *    setting lives in `scripts/gates/gates.config.json`; the gate engines are
 *    byte-identical across repos. A missing, unparsable, or malformed config
 *    is a gate failure (fail closed), never a silent default.
 * 2. A repository walker that follows symlinks safely: symlinked files and
 *    directories inside the repo are scanned under their link path, while
 *    dangling links and links escaping the repo root are reported as findings
 *    instead of being skipped.
 */

import fs from "node:fs";
import path from "node:path";

export const GATES_CONFIG_REL = "scripts/gates/gates.config.json";
export const GATES_CONFIG_SCHEMA_VERSION = 1;

/**
 * Directory names skipped at any depth by every walking gate. These are
 * dependency, VCS, cache, and build-output directories that are never committed
 * source. Repo-specific additions go in `gates.config.json`.
 */
export const BASELINE_SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  "playwright-report",
  "test-results",
]);

/**
 * Schema: section -> key -> path kind.
 * - "prefix": repo-relative directory prefix ending in "/"
 * - "file":   repo-relative file path (no trailing "/")
 * - "dir":    repo-relative directory path (no trailing "/")
 */
const SCHEMA = {
  xbrief: {
    sourcePrefixes: { kind: "prefix", minItems: 1 },
    sourceExactFiles: { kind: "file", minItems: 0 },
    // Top-level dirs that hold tracked code but are deliberately not source (docs examples,
    // archives, generated output). Not used for classification (the code-extension backstop
    // still applies there); the repo config sanity test requires every code-bearing top-level
    // dir to be a source prefix or listed here, so a new code dir is a visible decision.
    nonSourceDirs: { kind: "dir", minItems: 0 },
  },
  docHygiene: {
    fixedDocFiles: { kind: "file", minItems: 1 },
    fixedDocDirs: { kind: "dir", minItems: 0 },
  },
  securitySandbox: {
    extraSkipDirs: { kind: "dir", minItems: 0 },
    generatedDirs: { kind: "dir", minItems: 0 },
  },
  testIntegrity: {
    extraSkipDirs: { kind: "dir", minItems: 0 },
  },
};

export class GatesConfigError extends Error {
  /**
   * @param {string[]} problems
   * @param {string} source
   */
  constructor(problems, source) {
    super(`Invalid gates config (${source}): ${problems.join("; ")}`);
    this.name = "GatesConfigError";
    this.problems = problems;
    this.source = source;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function pathProblem(value, kind) {
  if (typeof value !== "string") return "must be a string";
  if (value.length === 0) return "must be non-empty";
  if (value !== value.trim()) return "must not have leading/trailing whitespace";
  if (value.includes("\\")) return "must use '/' separators";
  if (value.startsWith("/")) return "must be repo-relative (no leading '/')";
  if (/[*?[\]{}]/.test(value)) return "must be a literal path (no glob characters)";
  const body = kind === "prefix" ? value.slice(0, -1) : value;
  if (kind === "prefix" && !value.endsWith("/")) return "directory prefix must end with '/'";
  if (kind !== "prefix" && value.endsWith("/")) return "must not end with '/'";
  const segments = body.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return "must not contain empty, '.', or '..' segments";
  }
  return null;
}

/**
 * Validate a raw parsed config object. Throws GatesConfigError listing every problem.
 * Returns a deeply frozen normalized copy.
 * @param {unknown} raw
 * @param {string} [source]
 */
export function validateGatesConfig(raw, source = "injected") {
  const problems = [];
  if (!isPlainObject(raw)) {
    throw new GatesConfigError(["top level must be a JSON object"], source);
  }
  const allowedTop = new Set(["schemaVersion", ...Object.keys(SCHEMA)]);
  for (const key of Object.keys(raw)) {
    if (!allowedTop.has(key)) problems.push(`unknown top-level key '${key}'`);
  }
  if (raw.schemaVersion !== GATES_CONFIG_SCHEMA_VERSION) {
    problems.push(`schemaVersion must be ${GATES_CONFIG_SCHEMA_VERSION}`);
  }

  const out = { schemaVersion: GATES_CONFIG_SCHEMA_VERSION };
  for (const [section, keys] of Object.entries(SCHEMA)) {
    const sec = raw[section];
    if (!isPlainObject(sec)) {
      problems.push(`'${section}' must be an object`);
      continue;
    }
    for (const key of Object.keys(sec)) {
      if (!(key in keys)) problems.push(`unknown key '${section}.${key}'`);
    }
    out[section] = {};
    for (const [key, spec] of Object.entries(keys)) {
      const arr = sec[key];
      const where = `${section}.${key}`;
      if (!Array.isArray(arr)) {
        problems.push(`'${where}' must be an array`);
        continue;
      }
      if (arr.length < spec.minItems) {
        problems.push(`'${where}' must have at least ${spec.minItems} entr${spec.minItems === 1 ? "y" : "ies"}`);
      }
      const seen = new Set();
      arr.forEach((value, idx) => {
        const p = pathProblem(value, spec.kind);
        if (p) {
          problems.push(`'${where}[${idx}]' ${p}`);
          return;
        }
        if (seen.has(value)) problems.push(`'${where}' has duplicate entry '${value}'`);
        seen.add(value);
      });
      out[section][key] = Object.freeze([...arr]);
    }
    Object.freeze(out[section]);
  }

  if (problems.length > 0) throw new GatesConfigError(problems, source);
  return Object.freeze(out);
}

/**
 * Load and validate the gates config. Never throws: returns `{ config }` on
 * success or `{ error }` (a GatesConfigError) on any failure.
 * `options.config` injects a config object (used by self-tests) instead of reading
 * `<rootDir>/scripts/gates/gates.config.json`.
 * @param {string} rootDir
 * @param {{ config?: unknown }} [options]
 */
export function loadGatesConfig(rootDir, options = {}) {
  if (options.config !== undefined) {
    try {
      return { config: validateGatesConfig(options.config, "injected") };
    } catch (err) {
      return { error: err };
    }
  }
  const fullPath = path.join(rootDir, GATES_CONFIG_REL);
  let text;
  try {
    text = fs.readFileSync(fullPath, "utf8");
  } catch (err) {
    return {
      error: new GatesConfigError(
        [`cannot read config: ${err instanceof Error ? err.message : String(err)}`],
        GATES_CONFIG_REL,
      ),
    };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      error: new GatesConfigError(
        [`invalid JSON: ${err instanceof Error ? err.message : String(err)}`],
        GATES_CONFIG_REL,
      ),
    };
  }
  try {
    return { config: validateGatesConfig(raw, GATES_CONFIG_REL) };
  } catch (err) {
    return { error: err };
  }
}

/**
 * Convert a config load error into a standard gate finding.
 * @param {Error} err
 */
export function configErrorFinding(err) {
  return {
    file: GATES_CONFIG_REL,
    line: 1,
    rule: "gates-config-invalid",
    message: `Fail-closed: ${err.message}`,
  };
}

function escapesRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * Walk every file under `rootDir`, following symlinks that stay inside the repo.
 * Directories are skipped when their name is in BASELINE_SKIP_DIR_NAMES or their
 * repo-relative path is in `skipRelDirs`. Real directories are always walked under
 * their real path; a symlinked directory is walked additionally under its link path
 * (so a link can never hide or reclassify the real files), and only cycles (a link to
 * one of its own ancestors) are cut.
 * @param {string} rootDir
 * @param {{ skipRelDirs?: Iterable<string> }} [options]
 * @returns {{ files: Array<{ fullPath: string, relPath: string, isSymlink: boolean }>, findings: Array<{file: string, line: number, rule: string, message: string}> }}
 */
export function walkRepoFiles(rootDir, options = {}) {
  const skipRel = new Set(options.skipRelDirs ?? []);
  const files = [];
  const findings = [];
  const rootReal = fs.realpathSync(rootDir);

  const isSkippedDir = (name, rel) => BASELINE_SKIP_DIR_NAMES.has(name) || skipRel.has(rel);

  const walk = (dirFull, dirRel, ancestors) => {
    let entries;
    try {
      entries = fs.readdirSync(dirFull, { withFileTypes: true });
    } catch (err) {
      findings.push({
        file: dirRel || ".",
        line: 1,
        rule: "unreadable-file",
        message: `Unable to read directory: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dirFull, entry.name);
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (isSkippedDir(entry.name, rel)) continue;
        let real;
        try {
          real = fs.realpathSync(full);
        } catch (err) {
          findings.push({
            file: rel,
            line: 1,
            rule: "unreadable-file",
            message: `Unable to resolve directory: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (ancestors.has(real)) continue;
        walk(full, rel, new Set([...ancestors, real]));
      } else if (entry.isSymbolicLink()) {
        let real;
        try {
          real = fs.realpathSync(full);
        } catch (err) {
          findings.push({
            file: rel,
            line: 1,
            rule: "broken-symlink",
            message: `Symlink target does not exist or cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (escapesRoot(rootReal, real)) {
          findings.push({
            file: rel,
            line: 1,
            rule: "symlink-escape",
            message: "Symlink target escapes the repository root and cannot be scanned",
          });
          continue;
        }
        let st;
        try {
          st = fs.statSync(real);
        } catch (err) {
          findings.push({
            file: rel,
            line: 1,
            rule: "broken-symlink",
            message: `Unable to stat symlink target: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (st.isDirectory()) {
          if (isSkippedDir(entry.name, rel)) continue;
          if (ancestors.has(real)) continue; // cycle
          walk(full, rel, new Set([...ancestors, real]));
        } else if (st.isFile()) {
          files.push({ fullPath: full, relPath: rel, isSymlink: true });
        }
      } else if (entry.isFile()) {
        files.push({ fullPath: full, relPath: rel, isSymlink: false });
      }
    }
  };

  walk(rootReal, "", new Set([rootReal]));
  return { files, findings };
}

/**
 * Normalize a user-supplied path to a POSIX repo-relative path.
 * @param {string} rootDir
 * @param {string} f
 */
export function toRepoRel(rootDir, f) {
  const rel = path.isAbsolute(f) ? path.relative(rootDir, f) : f;
  return path.posix.normalize(rel.split(path.sep).join("/").replace(/\\/g, "/"));
}

/**
 * Resolve an explicit `--files` target and confine it to the repository root: a path
 * (relative or absolute) outside the root, or a symlink resolving outside it, is a
 * fail-closed finding and is never read. A missing in-root path is left for the reader
 * to report as `unreadable-file`.
 * @param {string} rootDir
 * @param {string} f
 * @returns {{ fullPath: string, relPath: string, finding?: undefined } | { finding: {file: string, line: number, rule: string, message: string} }}
 */
export function resolveExplicitTarget(rootDir, f) {
  const rootAbs = path.resolve(rootDir);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const fullPath = path.resolve(rootAbs, f);
  const isWithin = (root, p) => {
    const rel = path.relative(root, p);
    return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
  };
  const lexicalRoot = isWithin(rootAbs, fullPath) ? rootAbs : isWithin(rootReal, fullPath) ? rootReal : null;
  if (lexicalRoot === null) {
    return {
      finding: {
        file: f,
        line: 1,
        rule: "target-outside-root",
        message: "Fail-closed: explicit target is outside the repository root and is never scanned",
      },
    };
  }
  const relPath = toRepoRel(lexicalRoot, fullPath);
  if (fs.existsSync(fullPath) && !isWithin(rootReal, fs.realpathSync(fullPath))) {
    return {
      finding: {
        file: relPath,
        line: 1,
        rule: "symlink-escape",
        message: "Fail-closed: explicit target resolves outside the repository root and is never scanned",
      },
    };
  }
  return { fullPath, relPath };
}

// --- Shared C-style lexer (security-sandbox + test-integrity) -------------------------

// A `/` starts a regex literal (not division) after one of these characters or keywords.
const REGEX_PRECEDER_RE = /[(,=:[!&|?{};+\-*%<>~^]$/;
const REGEX_KEYWORD_RE = /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;
// `scheme://` (http://, https://, ws://, file://) is a URL, not a `//` comment.
const URL_SCHEME_BEFORE_RE = /(?:^|[^A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:$/;

/**
 * If `line[start]` opens a regex literal, return the index just past it (flags included),
 * else -1. A literal must close on the same line, outside a character class.
 * @param {string} line
 * @param {number} start
 */
function regexLiteralEnd(line, start) {
  let inClass = false;
  for (let j = start + 1; j < line.length; j += 1) {
    const c = line[j];
    if (c === "\\") {
      j += 1;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "/") {
      if (j === start + 1) return -1; // `//` is a comment, never an empty regex
      let k = j + 1;
      while (k < line.length && /[a-z]/i.test(line[k])) k += 1;
      return k;
    }
  }
  return -1;
}

/**
 * Strip C-style `//` and `/* ... *\/` comments from one line, carrying multi-line state.
 *
 * Tracks block comments (`state.inBlockComment`), JS template literals (`state.inTemplate`),
 * Go raw strings (`state.inRawBacktick`), quoted strings, and (with `allowRegexLiteral`) JS
 * regex literals, so `/[/*]/` or `/a\/*b/` never opens a fake block comment and a `'` in a
 * regex never opens a string (SLizard round 4). `scheme://` URLs (e.g. unquoted `https://`
 * in markup text) are not comments. Code and string characters are emitted verbatim; each
 * comment becomes one space. Comment text is appended to `state.comment` (callers reset it
 * per line) so annotations can be required to sit in real comments.
 * @param {string} line
 * @param {{ inBlockComment: boolean, inTemplate: boolean, inRawBacktick: boolean, comment?: string, prevCode?: string }} state
 * @param {{ allowMarkupApostrophe?: boolean, allowJsTemplate?: boolean, allowGoRawBacktick?: boolean, allowRegexLiteral?: boolean }} opts
 * @returns {string}
 */
export function stripCodeCommentsLine(line, state, opts) {
  if (typeof state.comment !== "string") state.comment = "";
  if (typeof state.prevCode !== "string") state.prevCode = "";
  let out = "";
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        out += " ";
        state.comment += "*/";
        i += 1;
      } else {
        state.comment += ch;
      }
      continue;
    }

    if (state.inRawBacktick) {
      out += ch;
      if (ch === "`") state.inRawBacktick = false;
      continue;
    }

    if (state.inTemplate) {
      out += ch;
      if (ch === "\\" && i + 1 < line.length) {
        out += line[i + 1];
        i += 1;
      } else if (ch === "`") {
        state.inTemplate = false;
      }
      continue;
    }

    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < line.length) {
        out += line[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "`") {
      if (opts.allowGoRawBacktick) state.inRawBacktick = true;
      else if (opts.allowJsTemplate) state.inTemplate = true;
      else quote = "`";
      out += ch;
      continue;
    }
    if (ch === "'") {
      // Avoid treating English contractions in JSX/HTML text (e.g. "Don't") as string starts.
      const prev = i > 0 ? line[i - 1] : "";
      if (!opts.allowMarkupApostrophe || !/[A-Za-z0-9]/.test(prev)) quote = ch;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      if (URL_SCHEME_BEFORE_RE.test(line.slice(0, i))) {
        out += "//";
        i += 1;
        continue;
      }
      state.comment += line.slice(i);
      break;
    }
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      out += " ";
      state.comment += "/*";
      i += 1;
      continue;
    }
    if (ch === "/" && opts.allowRegexLiteral) {
      const before = `${state.prevCode} ${out}`.trimEnd();
      if (before === "" || REGEX_PRECEDER_RE.test(before) || REGEX_KEYWORD_RE.test(before)) {
        const end = regexLiteralEnd(line, i);
        if (end !== -1) {
          out += line.slice(i, end);
          i = end - 1;
          continue;
        }
      }
    }

    out += ch;
  }
  const trimmed = out.trim();
  if (trimmed) state.prevCode = trimmed.slice(-16);
  return out;
}
