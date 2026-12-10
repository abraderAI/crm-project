#!/usr/bin/env node
/**
 * Zero-dependency fail-closed Anti-Cheat Test Integrity Gate.
 *
 * Blocks:
 * 1. JS/TS test bypasses: describe.skip, it.skip, suite.skip, .only(, .fixme(,
 *    .todo(, .skipIf(, .runIf(, xit(, xdescribe(, xtest(, fit(, fdescribe(,
 *    chained modifiers (.concurrent/.sequential/.serial/.each/.for/.describe),
 *    and unconditional single-line or multiline test.skip() / test.skip("title", ...) /
 *    test.skip(true, ...).
 *    (In Playwright *.spec.* files, conditional env/browser guards such as
 *    `test.skip(skipReason !== null, ...)` are permitted.)
 * 2. Unjustified Go t.Skip / t.Skipf / t.SkipNow (including method-call receivers
 *    like `s.T().Skip()` and multiline calls) inside Test* functions:
 *    - Always blocks bare Skip() / SkipNow() with no reason.
 *    - Requires either an explicit `// skip-ok: <reason>` annotation (same or
 *      previous line) OR a recognized environment/dependency availability check
 *      in the skip message (e.g., TEST_DATABASE_URL, not set, not installed,
 *      not available, unavailable, postgres, docker, credentials).
 *    - Standard Go fuzz corpus pruning inside `func Fuzz*` / `f.Fuzz(...)` is allowed.
 * 3. Python test skips (`test_*.py`, `*_test.py`):
 *    - Blocks `pytest.skip(`, `@pytest.mark.skip`, `@pytest.mark.skipif`, and
 *      `@unittest.skip*` unless explicitly annotated with `# skip-ok: <reason>`
 *      on the same or preceding line.
 *    JS/TS checks run on the comment-stripped file as one stream, so a modifier on
 *    the next line (`it\n  .skip(...)`) is caught. node:test option skips
 *    (`it("x", { skip: ... })`, `{ todo }`, `{ only }`) and `t.skip()` / `t.todo()`
 *    are blocked too. A Playwright skip whose condition is always true
 *    (`Boolean(process.env.X) || true`) is unconditional, and only the condition
 *    argument (never the message) is checked for an env/browser guard. The guard
 *    must be able to evaluate to false: a specific `process.env.X` (never the bare
 *    `process.env` object) or a `browserName` comparison (never bare `browserName`).
 * 4. Swallowed CI exit codes in .github/workflows/*.yml and Taskfile.yml:
 *    - `continue-on-error: true` without `# allow-continue-on-error: <reason>`
 *    - `|| true`, `; true`, `|| :`, `; :`, `|| exit 0`, `; exit 0` without
 *      `# allow-ignore-exit: <reason>` (except strictly anchored safe non-test
 *      utility queries in the final command segment with no `&&` / `;`).
 * Walks every file including in-repo symlinks (dangling/escaping symlinks are
 * findings). Explicit `--files` targets must stay inside the root, also after symlink
 * resolution (`target-outside-root` / `symlink-escape`). Repo-specific skip dirs come from scripts/gates/gates.config.json
 * (strict schema, fail closed when missing/malformed). The gate scans its own
 * self-test like any other test file: fixtures there are assembled at runtime.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  configErrorFinding,
  loadGatesConfig,
  resolveExplicitTarget,
  stripCodeCommentsLine,
  walkRepoFiles,
} from "./gates-common.mjs";

const JS_TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.*\.(?:[cm]?[jt]sx?)|.*\.(?:test|spec)\.(?:[cm]?[jt]sx?))$/;
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/;

const JS_MOD_STEP =
  "(?:\\s*\\.\\s*(?:describe|concurrent|sequential|serial|each\\s*(?:\\([^)]*\\)|`[^`]*`)|for\\s*\\([^)]*\\)))";
const JS_TRAIL_MOD = "(?:\\s*\\.\\s*(?:concurrent|sequential|serial|each|for))*";

const JS_ALWAYS_FORBIDDEN_PATTERNS = [
  {
    name: "js-test-only-or-fixme",
    re: new RegExp(
      `\\b(?:describe|it|test|suite|context)${JS_MOD_STEP}*\\s*\\.\\s*(?:only|fixme|todo|skipIf|runIf)${JS_TRAIL_MOD}\\s*(?:\\(|\`)`,
    ),
    message:
      "Focused, fixme, todo, or conditional-skip JS/TS test (.only/.fixme/.todo/.skipIf/.runIf) is forbidden",
  },
  {
    name: "js-describe-or-it-skip",
    re: new RegExp(
      `\\b(?:describe|it|suite|context)${JS_MOD_STEP}*\\s*\\.\\s*skip${JS_TRAIL_MOD}\\s*(?:\\(|\`)`,
    ),
    message: "Skipped JS/TS test suite/case (.skip) is forbidden",
  },
  {
    name: "js-chained-test-skip",
    re: new RegExp(`\\btest${JS_MOD_STEP}+\\s*\\.\\s*skip${JS_TRAIL_MOD}\\s*(?:\\(|\`)`),
    message: "Chained skipped JS/TS test (test.*.skip) is forbidden",
  },
  {
    name: "js-chained-test-skip",
    re: /\btest\s*\.\s*skip(?:\s*\.\s*(?:concurrent|sequential|serial|each|for))+\s*(?:\(|`)/,
    message: "Chained skipped JS/TS test (test.skip.*) is forbidden",
  },
  {
    name: "js-x-or-f-test",
    re: /\b(?:xit|xdescribe|xtest|fit|fdescribe)(?:\s*\.\s*(?:each|for|concurrent|sequential|serial))*\s*(?:\(|`)/,
    message: "Skipped or focused JS/TS test (xit/xdescribe/xtest/fit/fdescribe) is forbidden",
  },
  {
    name: "js-context-skip",
    re: /\bt\s*\.\s*(?:skip|todo)\s*\(/,
    message: "Runtime test skip (t.skip() / t.todo()) is forbidden",
  },
];

const PLAYWRIGHT_TEST_SKIP_OPEN_RE = /\btest\s*\.\s*skip\s*\(/g;

// node:test calls whose options object may carry skip/todo/only (SLizard round 4: the
// options are parsed as a balanced argument, not matched by a single-line-ish regex).
const NODE_TEST_CALL_OPEN_RE = /(?<![.\w$])(?:describe|it|test|suite)\s*\(/g;
const NODE_TEST_OPTION_KEYS = new Set(["skip", "todo", "only"]);

/**
 * Return the enabled skip/todo/only key of an object-literal argument, or null. Handles
 * nested values, quoted keys, and shorthand (`{ skip }`); `key: false` is allowed. A spread
 * (`...opts`) cannot be resolved statically and is ignored.
 * @param {string} arg
 */
function enabledNodeTestOption(arg) {
  const t = arg.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  for (const entry of splitTopLevelArgs(t.slice(1, -1))) {
    const m = /^(?:(["'`])([^"'`]*)\1|([A-Za-z_$][\w$]*))\s*(?::\s*([\s\S]*))?$/.exec(entry.trim());
    if (!m) continue;
    const key = m[2] ?? m[3];
    if (!NODE_TEST_OPTION_KEYS.has(key)) continue;
    const value = m[4];
    if (value === undefined) return key; // shorthand `{ skip }`
    if (value.trim() !== "false") return key;
  }
  return null;
}
// An env/browser guard must be able to evaluate to false (SLizard round 2): a specific
// environment variable (`process.env.X`, `process.env["X"]`), not the always-defined
// `process.env` object; `browserName` only inside a comparison or `.includes(...)`, since a
// bare `browserName` is always a non-empty string; or a boolean fixture / skip-reason value.
const PLAYWRIGHT_CONDITIONAL_ENV_RE = new RegExp(
  [
    String.raw`\b(?:skipReason|clerkSignInSkipReason|isMobile|headless)\b`,
    String.raw`\bprocess\s*\.\s*env\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*`,
    String.raw`\bprocess\s*\.\s*env\s*(?:\?\.)?\s*\[`,
    String.raw`\bbrowserName\s*[!=]==?`,
    String.raw`[!=]==?\s*browserName\b`,
    String.raw`\.\s*includes\s*\(\s*browserName\s*\)`,
  ].join("|"),
);
const SKIP_OK_COMMENT_RE = /(?:\/\/|\/\*)\s*skip-ok:\s*\S+/i;

const GO_FUNC_RE = /^func\s+(Fuzz|Test|Benchmark)[A-Za-z0-9_]*\s*\(/;
const GO_SKIP_OPEN_RE = /(?:[a-zA-Z_][a-zA-Z0-9_]*|\))\s*\.\s*(Skip|Skipf|SkipNow)\s*\(/g;
const GO_JUSTIFIED_MSG_RE =
  /(?:not set|not installed|not available|unavailable|TEST_DATABASE_URL|GMAIL_|postgres|docker|credentials|ci-only|linux only|macos only|windows only)/i;

// Python skips, matched over the whole comment/docstring-stripped file with backslash
// continuations joined, so a dotted name or call split across lines inside brackets
// (`@pytest.mark\\n    .skip(...)`, `pytest.skip\\n(...)`) is still one match (SLizard round 4).
// Also covers unittest's runtime `self.skipTest(...)` / `raise SkipTest`, and importing the
// skip helpers under bare names (`from pytest import skip`), which would hide later calls.
const PY_SKIP_RE = new RegExp(
  [
    String.raw`@\s*unittest\s*\.\s*skip(?:If|Unless)?\b`,
    String.raw`\bpytest\s*\.\s*mark\s*\.\s*skip(?:if)?\b`,
    String.raw`\bpytest\s*\.\s*skip\s*\(`,
    String.raw`\.\s*skipTest\s*\(`,
    String.raw`\bSkipTest\s*\(`,
    String.raw`\braise\s+(?:unittest\s*\.\s*)?SkipTest\b`,
    String.raw`\bfrom\s+(?:pytest|unittest)\s+import\s+[^\n]*\b(?:skip|skipIf|skipUnless|SkipTest)\b`,
  ].join("|"),
  "g",
);
const PY_SKIP_OK_COMMENT_RE = /#\s*skip-ok:\s*\S+/i;

const CI_CONTINUE_ON_ERROR_RE = /^\s*(?:-\s*)?continue-on-error\s*:\s*["']?true["']?(?:\s|$|#)/i;
const CI_SWALLOW_EXIT_RE = /(?:\|\||;)\s*(?:true|exit\s+0|:)(?=\s|$|[);&|"'])/;
const CI_ALLOW_CONTINUE_RE = /#\s*allow-continue-on-error:\s*\S+/i;
const CI_ALLOW_IGNORE_EXIT_RE = /#\s*allow-ignore-exit:\s*\S+/i;

const SAFE_PIPE_FILTER_CMDS = new Set([
  "tail",
  "head",
  "cat",
  "sort",
  "uniq",
  "cut",
  "tr",
  "sed",
  "awk",
  "echo",
  "printf",
  "ls",
  "find",
  "wc",
  "grep",
]);

/**
 * Strip `//` and `/* ... *\/` comments across lines with the shared lexer (strings,
 * templates, regex literals, and `scheme://` URLs respected), preserving line count.
 * @param {string} content
 * @param {{ rawBackticks?: boolean }} [opts] Go raw strings instead of JS templates/regexes
 * @returns {string[]}
 */
function stripSlashCommentsLines(content, opts = {}) {
  const state = { inBlockComment: false, inTemplate: false, inRawBacktick: false };
  const lexOpts = {
    allowMarkupApostrophe: false,
    allowJsTemplate: !opts.rawBackticks,
    allowGoRawBacktick: Boolean(opts.rawBackticks),
    allowRegexLiteral: !opts.rawBackticks,
  };
  return content.split(/\r?\n/).map((line) => stripCodeCommentsLine(line, state, lexOpts));
}

/**
 * Extract the argument text inside balanced parentheses starting at `openParenIdx`
 * on `codeLines[startLineIdx]`, spanning multiple lines if needed.
 * @param {string[]} codeLines
 * @param {number} startLineIdx
 * @param {number} openParenIdx
 * @returns {string}
 */
export function extractCallArgs(codeLines, startLineIdx, openParenIdx) {
  let depth = 0;
  let quote = null;
  let buf = "";
  const maxLine = Math.min(codeLines.length - 1, startLineIdx + 25);

  for (let lineIdx = startLineIdx; lineIdx <= maxLine; lineIdx += 1) {
    const line = codeLines[lineIdx];
    const startCol = lineIdx === startLineIdx ? openParenIdx : 0;
    if (lineIdx > startLineIdx && depth > 0) {
      buf += " ";
    }

    for (let col = startCol; col < line.length; col += 1) {
      const ch = line[col];
      if (quote) {
        if (depth > 0) buf += ch;
        // A backslash escapes the next character in every JS string kind, including
        // template literals (`\``), so an escaped quote never closes the string.
        if (ch === "\\" && col + 1 < line.length) {
          col += 1;
          if (depth > 0) buf += line[col];
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }

      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        if (depth > 0) buf += ch;
        continue;
      }

      if (ch === "(") {
        if (depth > 0) buf += ch;
        depth += 1;
        continue;
      }
      if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          return buf.trim();
        }
        if (depth > 0) buf += ch;
        continue;
      }

      if (depth > 0) buf += ch;
    }
  }

  return buf.trim();
}

/**
 * Strip `#` comments from a shell/YAML line ONLY outside single and double quotes.
 * @param {string} line
 */
function stripShellComment(line) {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;|&()]/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Split a shell command by a single unquoted operator (e.g. `|`), respecting quotes.
 * @param {string} str
 */
function splitUnquotedPipes(str) {
  const parts = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === "\\" && i + 1 < str.length) {
        cur += str[i + 1];
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === "|" && str[i + 1] !== "|" && str[i - 1] !== "|") {
      parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur.trim());
  return parts;
}

function hasUnquotedLogicalOrSeq(str) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < str.length) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === ";") return true;
    else if (ch === "&" && str[i + 1] === "&") return true;
    else if (ch === "|" && str[i + 1] === "|") return true;
  }
  return false;
}

// git / gh may feed a pipe only with read-only subcommands (SLizard round 4): a mutating
// `git push | grep -q x || true` or `gh pr merge | ... || true` would swallow the failure.
const READ_ONLY_GIT_RE =
  /^git\s+(?:(?:-C\s+\S+|-c\s+\S+|--no-pager)\s+)*(?:log|diff|show|status|rev-parse|rev-list|ls-files|ls-tree|ls-remote|describe|name-rev|cat-file|merge-base|blame|shortlog|grep|config\s+--get(?:-all|-regexp)?|branch\s+(?:--list|-a|-r|--show-current|--contains)|tag\s+(?:--list|-l|--contains|--points-at))(?:\s|$)/;
const READ_ONLY_GH_RE =
  /^gh\s+(?:(?:pr|issue|release|run|repo|workflow|label)\s+(?:view|list|diff|checks|status)|search\s+\S+|auth\s+status)(?:\s|$)/;
// `gh api` reads only with GET and no request fields.
const GH_API_WRITE_RE = /\s(?:-X|--method)(?:\s+|=)(?!GET\b)|\s(?:-f|-F|--field|--raw-field|--input)(?:\s|=)/;

/**
 * True if a pipe segment that feeds another command is a read-only filter or query.
 * @param {string} seg
 */
function isReadOnlyPipeSource(seg) {
  const t = seg.trim();
  const firstWord = t.split(/\s+/)[0];
  if (firstWord === "git") return READ_ONLY_GIT_RE.test(t);
  if (firstWord === "gh") {
    if (/^gh\s+api(?:\s|$)/.test(t)) return !GH_API_WRITE_RE.test(` ${t}`);
    return READ_ONLY_GH_RE.test(t);
  }
  if (!SAFE_PIPE_FILTER_CMDS.has(firstWord)) return false;
  if (firstWord === "sed" && /\s-(?:[A-Za-z]*i|-in-place)\b/.test(t)) return false;
  if (firstWord === "find" && /\s-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/.test(t)) return false;
  if (firstWord === "awk" && /\bsystem\s*\(|>\s*"/.test(t)) return false;
  return true;
}

/**
 * Strictly verify that a `|| true` usage is an anchored safe non-test utility
 * query in the final command segment with NO `&&` or `;` chaining.
 * Rejects bypasses like `npm test && grep foo bar || true` and
 * `npx playwright test --grep @smoke || true`.
 * @param {string} codeOnly
 */
function isSafeCiUtilityOrTrue(codeOnly) {
  let cmd = codeOnly.trim();
  // Strip YAML `run:` or `- run:` prefix when single-line
  cmd = cmd.replace(/^(?:-\s*)?run\s*:\s*/, "").trim();

  // Unwrap simple command substitution assignment: VAR=$( ... || true ) or VAR="$( ... || true )"
  const subMatch = /^[A-Za-z_][A-Za-z0-9_]*=\s*"?\$\((.+)\)"?$/.exec(cmd);
  if (subMatch) {
    cmd = subMatch[1].trim();
  }

  // Only `|| true` at the very end of the command is ever eligible (never `; true`, `|| :`, `|| exit 0`, etc.)
  const orTrueMatch = /^([\s\S]+?)\s*\|\|\s*true$/.exec(cmd);
  if (!orTrueMatch) return false;
  const beforeOrTrue = orTrueMatch[1].trim();

  // Reject any `&&`, `;`, or earlier `||` — in POSIX shell `A && B || true` swallows failure of A.
  if (hasUnquotedLogicalOrSeq(beforeOrTrue)) return false;

  const pipeSegments = splitUnquotedPipes(beforeOrTrue);
  const finalSeg = pipeSegments[pipeSegments.length - 1];

  // If piped, ensure all preceding segments are safe read-only filter utilities (never `npm test | grep ... || true`)
  for (let i = 0; i < pipeSegments.length - 1; i += 1) {
    if (!isReadOnlyPipeSource(pipeSegments[i])) return false;
  }

  // Command-position anchored checks on the final segment ONLY:
  if (/^grep(?:\s|$)/.test(finalSeg)) return true;
  if (/^git\s+(?:config\s+--get|rev-parse)(?:\s|$)/.test(finalSeg)) return true;
  if (/^gh\s+(?:pr\s+edit|label\s+create)(?:\s|$)/.test(finalSeg)) return true;
  if (pipeSegments.length === 1 && /^--description\s+"[^"]*"(?:\s+2>\/dev\/null)?$/.test(finalSeg)) {
    return true;
  }

  return false;
}

/**
 * Split a call-argument string on top-level commas (outside strings and brackets).
 * @param {string} args
 */
function splitTopLevelArgs(args) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < args.length) {
        cur += args[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function stripOuterParens(expr) {
  let e = expr.trim();
  while (e.startsWith("(") && e.endsWith(")")) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < e.length; i += 1) {
      if (e[i] === "(") depth += 1;
      else if (e[i] === ")") depth -= 1;
      if (depth === 0 && i < e.length - 1) {
        wrapsAll = false;
        break;
      }
    }
    if (!wrapsAll) break;
    e = e.slice(1, -1).trim();
  }
  return e;
}

const ALWAYS_TRUE_OPERAND_RE = /^(?:true|!0|!false|!!1|!!true|[1-9]\d*|"[^"]+"|'[^']+'|`[^`]+`|\[\]|\{\})$/;

/**
 * True if a skip condition is constant-true: a truthy literal, or a top-level `||`
 * chain with any truthy-literal operand (e.g. `Boolean(process.env.X) || true`).
 * @param {string} cond
 */
function isAlwaysTrueCondition(cond) {
  const e = stripOuterParens(cond);
  if (ALWAYS_TRUE_OPERAND_RE.test(e)) return true;
  const operands = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (let i = 0; i < e.length; i += 1) {
    const ch = e[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < e.length) {
        cur += e[i + 1];
        i += 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "|" && e[i + 1] === "|" && depth === 0) {
      operands.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
  }
  operands.push(cur);
  return operands.length > 1 && operands.some((op) => isAlwaysTrueCondition(op));
}

const blankStringLiterals = (expr) =>
  expr.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""');

/**
 * Map a character offset in `lines.join("\n")` to `{ line, col }` (0-based).
 * @param {number[]} lineStarts
 * @param {number} offset
 */
function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo, col: offset - lineStarts[lo] };
}

/**
 * Scan a JS/TS test file content for test-integrity bypasses. Patterns run over the whole
 * comment-stripped file so modifiers split across lines are caught.
 * @param {string} relPath
 * @param {string} content
 * @returns {Array<{file: string, line: number, rule: string, message: string}>}
 */
export function scanJsTestFile(relPath, content) {
  const findings = [];
  const seen = new Set();
  const push = (lineIdx, rule, message) => {
    const key = `${lineIdx}:${rule}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ file: relPath, line: lineIdx + 1, rule, message });
  };

  const isPlaywrightSpec = /\.spec\.[cm]?[jt]sx?$/.test(relPath);
  const rawLines = content.split(/\r?\n/);
  const codeLines = stripSlashCommentsLines(content);
  const codeText = codeLines.join("\n");
  const lineStarts = [];
  let acc = 0;
  for (const l of codeLines) {
    lineStarts.push(acc);
    acc += l.length + 1;
  }

  for (const pat of JS_ALWAYS_FORBIDDEN_PATTERNS) {
    const re = new RegExp(pat.re.source, `${pat.re.flags.replace("g", "")}g`);
    for (const m of codeText.matchAll(re)) {
      push(offsetToLineCol(lineStarts, m.index).line, pat.name, pat.message);
    }
  }

  NODE_TEST_CALL_OPEN_RE.lastIndex = 0;
  for (const m of codeText.matchAll(NODE_TEST_CALL_OPEN_RE)) {
    const openParen = offsetToLineCol(lineStarts, m.index + m[0].length - 1);
    const args = splitTopLevelArgs(extractCallArgs(codeLines, openParen.line, openParen.col));
    if (args.some((a) => enabledNodeTestOption(a) !== null)) {
      push(
        offsetToLineCol(lineStarts, m.index).line,
        "js-node-test-option-skip",
        "node:test option skip/todo/only ({ skip: ... }) is forbidden",
      );
    }
  }

  PLAYWRIGHT_TEST_SKIP_OPEN_RE.lastIndex = 0;
  for (const m of codeText.matchAll(PLAYWRIGHT_TEST_SKIP_OPEN_RE)) {
    const openParen = offsetToLineCol(lineStarts, m.index + m[0].length - 1);
    const startLine = offsetToLineCol(lineStarts, m.index).line;
    const args = extractCallArgs(codeLines, openParen.line, openParen.col);
    const condition = splitTopLevelArgs(args)[0] ?? "";
    const hasSkipOk = [startLine, startLine - 1, openParen.line].some(
      (idx) => idx >= 0 && SKIP_OK_COMMENT_RE.test(rawLines[idx] ?? ""),
    );
    const isUnconditional =
      args.length === 0 ||
      /^["'`]/.test(args) ||
      (isAlwaysTrueCondition(condition) && !hasSkipOk);

    const isAllowedConditional =
      isPlaywrightSpec &&
      !isUnconditional &&
      (hasSkipOk || PLAYWRIGHT_CONDITIONAL_ENV_RE.test(blankStringLiterals(condition)));

    if (!isAllowedConditional) {
      push(startLine, "js-test-skip-or-only", "Skipped JS/TS test (test.skip) is forbidden");
    }
  }

  return findings.sort((x, y) => x.line - y.line);
}

/**
 * Scan a Go test file for bare or unjustified t.Skip / t.Skipf / t.SkipNow calls.
 * Ignores corpus pruning inside Go `func Fuzz*` functions.
 * @param {string} relPath
 * @param {string} content
 * @returns {Array<{file: string, line: number, rule: string, message: string}>}
 */
export function scanGoTestFile(relPath, content) {
  const findings = [];
  const rawLines = content.split(/\r?\n/);
  const codeLines = stripSlashCommentsLines(content, { rawBackticks: true });
  let currentFuncKind = "";

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const codePart = codeLines[i];

    const funcMatch = GO_FUNC_RE.exec(codePart);
    if (funcMatch) {
      currentFuncKind = funcMatch[1];
    } else if (/^func\s+/.test(codePart)) {
      currentFuncKind = "other";
    }

    if (codePart.trim().length === 0) continue;
    if (currentFuncKind === "Fuzz") continue;

    GO_SKIP_OPEN_RE.lastIndex = 0;
    let match;
    while ((match = GO_SKIP_OPEN_RE.exec(codePart)) !== null) {
      const method = match[1];
      const openParenIdx = match.index + match[0].length - 1;
      const args = extractCallArgs(codeLines, i, openParenIdx);
      const prevLine = i > 0 ? rawLines[i - 1] : "";
      const hasSkipOk = SKIP_OK_COMMENT_RE.test(line) || SKIP_OK_COMMENT_RE.test(prevLine);

      if (method === "SkipNow" || args.length === 0) {
        if (!hasSkipOk) {
          findings.push({
            file: relPath,
            line: i + 1,
            rule: "go-bare-skip",
            message: `Bare ${method}() without reason or '// skip-ok: <reason>' comment`,
          });
        }
        continue;
      }

      if (!hasSkipOk && !GO_JUSTIFIED_MSG_RE.test(args)) {
        findings.push({
          file: relPath,
          line: i + 1,
          rule: "go-unjustified-skip",
          message: `Unjustified Go ${method}(${args}) — add an explicit '// skip-ok: <reason>' comment or remove skip`,
        });
      }
    }
  }
  return findings;
}

/**
 * Strip Python `#` comments and triple-quoted docstrings/strings across lines.
 * @param {string} content
 * @returns {string[]}
 */
function stripPythonCommentsAndTripleStrings(content) {
  const rawLines = content.split(/\r?\n/);
  const outLines = [];
  let tripleQuote = null;

  for (const line of rawLines) {
    let out = "";
    let quote = null;

    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (tripleQuote) {
        if (line.slice(i, i + 3) === tripleQuote) {
          tripleQuote = null;
          i += 2;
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

      if (line.slice(i, i + 3) === '"""' || line.slice(i, i + 3) === "'''") {
        tripleQuote = line.slice(i, i + 3);
        i += 2;
        continue;
      }

      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        continue;
      }

      if (ch === "#") {
        break;
      }

      out += ch;
    }

    outLines.push(out);
  }
  return outLines;
}

/**
 * Scan a Python test file (`test_*.py` / `*_test.py`) for unannotated test skips.
 * @param {string} relPath
 * @param {string} content
 * @returns {Array<{file: string, line: number, rule: string, message: string}>}
 */
export function scanPythonTestFile(relPath, content) {
  const findings = [];
  const rawLines = content.split(/\r?\n/);
  const codeLines = stripPythonCommentsAndTripleStrings(content);
  // Join backslash continuations without changing offsets (the backslash becomes a space).
  const codeText = codeLines.map((l) => l.replace(/\\$/, " ")).join("\n");
  const lineStarts = [];
  let acc = 0;
  for (const l of codeLines) {
    lineStarts.push(acc);
    acc += l.length + 1;
  }
  const seen = new Set();
  PY_SKIP_RE.lastIndex = 0;
  for (const m of codeText.matchAll(PY_SKIP_RE)) {
    const start = offsetToLineCol(lineStarts, m.index).line;
    const end = offsetToLineCol(lineStarts, m.index + m[0].length - 1).line;
    if (seen.has(start)) continue;
    seen.add(start);
    // `# skip-ok:` on the line before the match, or on any line the match spans.
    let hasSkipOk = start > 0 && PY_SKIP_OK_COMMENT_RE.test(rawLines[start - 1]);
    for (let k = start; k <= end && !hasSkipOk; k += 1) hasSkipOk = PY_SKIP_OK_COMMENT_RE.test(rawLines[k]);
    if (!hasSkipOk) {
      findings.push({
        file: relPath,
        line: start + 1,
        rule: "python-test-skip",
        message:
          "Skipped Python test (pytest.skip / @pytest.mark.skip* / @unittest.skip* / skipTest / SkipTest) requires '# skip-ok: <reason>'",
      });
    }
  }
  return findings;
}

/**
 * Scan a GitHub Actions YAML workflow or Taskfile.yml for swallowed exit codes.
 * @param {string} relPath
 * @param {string} content
 * @returns {Array<{file: string, line: number, rule: string, message: string}>}
 */
export function scanCiConfigFile(relPath, content) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("#") || trimmed.length === 0) continue;
    const prevLine = i > 0 ? lines[i - 1] : "";

    if (CI_CONTINUE_ON_ERROR_RE.test(line)) {
      if (!CI_ALLOW_CONTINUE_RE.test(line) && !CI_ALLOW_CONTINUE_RE.test(prevLine)) {
        findings.push({
          file: relPath,
          line: i + 1,
          rule: "ci-continue-on-error",
          message:
            "continue-on-error: true swallows failures — add '# allow-continue-on-error: <reason>' or remove",
        });
      }
    }

    const codeOnly = stripShellComment(line);
    if (!/^\s*(?:-\s*)?name\s*:/i.test(codeOnly) && CI_SWALLOW_EXIT_RE.test(codeOnly)) {
      if (
        isSafeCiUtilityOrTrue(codeOnly) ||
        CI_ALLOW_IGNORE_EXIT_RE.test(line) ||
        CI_ALLOW_IGNORE_EXIT_RE.test(prevLine)
      ) {
        continue;
      }
      findings.push({
        file: relPath,
        line: i + 1,
        rule: "ci-swallowed-exit",
        message:
          "Swallowed exit code ('|| true', '; true', '|| :', '; :', '|| exit 0', or '; exit 0') — add '# allow-ignore-exit: <reason>' or remove",
      });
    }
  }
  return findings;
}

/**
 * Run the test integrity gate across a repository root or explicit file list.
 * @param {string} rootDir
 * @param {{ files?: string[], config?: unknown }} [options]
 */
export function runTestIntegrityGate(rootDir, options = {}) {
  const loaded = loadGatesConfig(rootDir, options);
  if (loaded.error) {
    return { ok: false, scannedCount: 0, findings: [configErrorFinding(loaded.error)] };
  }

  const findings = [];
  const explicit = Array.isArray(options.files) && options.files.length > 0;
  let targets;
  if (explicit) {
    // Explicit targets are confined to the root, also after symlink resolution
    // (SLizard round 3): anything outside is a finding and is never read.
    targets = [];
    for (const f of options.files) {
      const resolved = resolveExplicitTarget(rootDir, f);
      if (resolved.finding) findings.push(resolved.finding);
      else targets.push(resolved);
    }
  } else {
    const walked = walkRepoFiles(rootDir, { skipRelDirs: loaded.config.testIntegrity.extraSkipDirs });
    findings.push(...walked.findings);
    targets = walked.files;
  }

  let scannedCount = 0;
  for (const { fullPath, relPath } of targets) {
    const normRel = path.posix.normalize(relPath.replace(/\\/g, "/"));
    const isJsTest = JS_TEST_FILE_RE.test(normRel);
    const isGoTest = normRel.endsWith("_test.go");
    const isPyTest = PY_TEST_FILE_RE.test(normRel);
    const isCiConfig =
      normRel === "Taskfile.yml" ||
      (normRel.startsWith(".github/workflows/") &&
        (normRel.endsWith(".yml") || normRel.endsWith(".yaml")));

    if (!isJsTest && !isGoTest && !isPyTest && !isCiConfig) continue;

    let content;
    try {
      content = fs.readFileSync(fullPath, "utf8");
    } catch (err) {
      findings.push({
        file: normRel,
        line: 1,
        rule: "unreadable-file",
        message: `Failed to read target file: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    scannedCount += 1;
    if (isJsTest) findings.push(...scanJsTestFile(normRel, content));
    if (isGoTest) findings.push(...scanGoTestFile(normRel, content));
    if (isPyTest) findings.push(...scanPythonTestFile(normRel, content));
    if (isCiConfig) findings.push(...scanCiConfigFile(normRel, content));
  }

  if (scannedCount === 0 && !explicit) {
    findings.push({
      file: ".",
      line: 1,
      rule: "empty-scan",
      message: "Fail-closed: no test or CI config files found to scan",
    });
  }

  return { ok: findings.length === 0, scannedCount, findings };
}

function main(argv) {
  let rootDir = process.cwd();
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--files") {
      files.push(...argv.slice(i + 1));
      break;
    }
  }

  const result = runTestIntegrityGate(rootDir, files.length > 0 ? { files } : {});
  if (!result.ok) {
    console.error(`test-integrity-gate: FAILED (${result.findings.length} finding(s))`);
    for (const f of result.findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    process.exit(1);
  }
  console.log(`test-integrity-gate: ok (${result.scannedCount} file(s) scanned)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
