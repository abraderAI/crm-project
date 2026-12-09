#!/usr/bin/env node
/**
 * Zero-dependency fail-closed Secret & Sandbox Security Gate.
 *
 * Statically enforces:
 * 1. Zero committed private keys or live API tokens (PEM keys including
 *    ENCRYPTED / OPENSSH / PGP blocks, live deft_live_, Stripe/Clerk sk_live_,
 *    GitHub ghp_/github_pat_, AWS AKIA, Slack xox*) in EVERY text file of the
 *    repo, whatever its extension or name (e.g. credentials.ini, config.txt,
 *    main.rs, App.vue). Binary files (NUL byte in the first 8 KiB) and lockfiles
 *    are the only exclusions. Deterministic dummy placeholders are distinguished
 *    from real secrets, and multiple tokens on the same line are all checked.
 * 2. Strict iframe sandbox & CSP security rules in non-test, non-doc source:
 *    - Blocks the iframe sandbox escape pair (scripts + same-origin tokens) when
 *      both appear within a 12-line window, which covers attributes, constants,
 *      `setAttribute`, `.sandbox = ...`, `sandbox.add(...)` token lists, and
 *      values split across lines, unless annotated with `sandbox-ok: <reason>`
 *      (`//`, `/*`, `#`, or `<!--`) on the same/preceding line of either token.
 *    - Blocks every quoted unsafe-eval CSP keyword, wherever its directive or
 *      builder context is (before, after, or in another file), unless annotated
 *      with `csp-ok: <reason>` on the same or preceding line.
 * Unit-test paths may mention a PEM header, but a header followed by a real key body
 * is flagged there too unless annotated `pem-ok: <reason>` (synthetic test key).
 * Explicit `--files` targets must stay inside the repository root (also after
 * symlink resolution); anything outside is a finding and is never read.
 * Repo-specific skip/generated directories come from scripts/gates/gates.config.json
 * (strict schema, fail closed when missing or malformed). Symlinks inside the repo
 * are scanned; dangling or root-escaping symlinks are findings.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { configErrorFinding, loadGatesConfig, resolveExplicitTarget, walkRepoFiles } from "./gates-common.mjs";

// Lockfiles hold integrity hashes, not secrets; they are the only text files never scanned.
const LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "go.sum",
  "Cargo.lock",
  "poetry.lock",
  "uv.lock",
]);

// Known binary formats, skipped by extension before reading. Anything else is read and
// skipped only if it contains a NUL byte in its first 8 KiB.
const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|psd|mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|ogg|oga|flac|aac|opus|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|war|woff2?|ttf|otf|eot|wasm|so|dylib|dll|exe|bin|o|a|class|pyc|sqlite3?|db|db-shm|db-wal|glb|onnx|pt|safetensors)$/i;
const BINARY_SNIFF_BYTES = 8192;

const UNCONDITIONAL_PEM_EXT_RE = /\.(?:pem|key|p12|pfx|crt|cer|der|env|ini|cfg|conf|txt|properties)$/i;
const SECRET_BASENAME_RE =
  /^(?:\.env(?:\..+)?|Dockerfile(?:\..+)?|id_rsa|id_dsa|id_ed25519|id_ecdsa|credentials(?:\..+)?|\.npmrc|\.netrc|\.pypirc)$/i;

const UNIT_TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|e2e|fixtures|testdata)\/|(?:\.test\.|\.spec\.|_test\.go$|_test\.py$|(?:^|\/)test_[^/]+\.py$)/i;
const DOC_PATH_RE = /(?:^|\/)(?:docs|xbrief)\/|\.(?:md|mdx|rst|adoc)$/i;

// Languages with C-style `//` and `/* */` comments: comments are stripped before the
// sandbox/CSP rules run. Every other text file is checked raw (stricter).
const C_STYLE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|go|rs|java|kt|kts|scala|swift|c|h|cc|cpp|hpp|cs|php|css|scss|less|vue|svelte|astro|html?|dart|groovy)$/i;
const MARKUP_EXT_RE = /\.(?:[jt]sx|html?|vue|svelte|astro)$/i;
const JS_TEMPLATE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;

// Built from fragments so this engine's own source never contains a literal PEM header.
const PEM_HEADER_RE = new RegExp(
  ["-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED) )?PRIVATE KEY-----", "-----BEGIN (?:PGP) PRIVATE KEY BLOCK-----"].join("|"),
);
const PEM_END_RE = /-----END [A-Z0-9 ]+-----/;
const PEM_BASE64_BODY_RE = /^[A-Za-z0-9+/]{16,}={0,2}$/;
const PEM_HEADER_FIELD_RE = /^[A-Za-z][A-Za-z0-9-]*:\s*\S/;
const PEM_BODY_SCAN_LINES = 64;

const LIVE_TOKEN_RULES = [
  {
    name: "deft-live-token",
    re: /\bdeft_live_[0-9a-f]{32,}\b/gi,
    message: "Committed live deft_live_ API key detected",
  },
  {
    name: "github-pat",
    re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})\b/g,
    message: "Committed GitHub personal access token detected",
  },
  {
    name: "aws-access-key",
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    message: "Committed AWS access key ID detected",
  },
  {
    name: "slack-token",
    re: /\bxox[baprs]-[0-9]{10,}-[0-9A-Za-z-]{16,}\b/g,
    message: "Committed Slack API token detected",
  },
  {
    name: "live-secret-key",
    re: /\bsk_live_[A-Za-z0-9]{24,}\b/g,
    message: "Committed live secret key (sk_live_*) detected",
  },
];

// Deterministic dummy placeholders only — deliberately excludes short words like "test" or "fake"
// that can appear inside real high-entropy secrets.
const PLACEHOLDER_TOKEN_RE =
  /(?:EXAMPLE|PLACEHOLDER|DUMMY|0{16,}|a{16,}|f{16,}|x{8,}|abcdefghij|1234567890abcdef|0123456789abcdef)/i;

// Token literals are assembled so this engine never contains the forbidden pair itself.
const SANDBOX_SCRIPTS_TOKEN = ["allow", "scripts"].join("-");
const SANDBOX_SAME_ORIGIN_TOKEN = ["allow", "same", "origin"].join("-");
const tokenRe = (t) => new RegExp(`(?<![A-Za-z0-9_-])${t}(?![A-Za-z0-9_-])`, "i");
const SANDBOX_SCRIPTS_RE = tokenRe(SANDBOX_SCRIPTS_TOKEN);
const SANDBOX_SAME_ORIGIN_RE = tokenRe(SANDBOX_SAME_ORIGIN_TOKEN);
const SANDBOX_WINDOW_LINES = 12;
const SANDBOX_OK_RE = /(?<![\w-])sandbox-ok:\s*\S+/i;

const CSP_UNSAFE_EVAL_RE = new RegExp(`['"\`]${["unsafe", "eval"].join("-")}['"\`]`, "i");
// Annotation markers, matched only against a line's comment text (see commentText).
const PEM_OK_RE = /(?<![\w-])pem-ok:\s*\S+/i;
const CSP_OK_RE = /(?<![\w-])csp-ok:\s*\S+/i;

function isLockfile(normRel) {
  return LOCKFILE_BASENAMES.has(path.posix.basename(normRel));
}

/**
 * Return true if `relPath` is a candidate for scanning (every non-lockfile, non-binary-extension
 * path). Content-based binary detection happens when the file is read.
 * @param {string} relPath
 */
export function isScannableSecurityPath(relPath) {
  const norm = path.posix.normalize(relPath.replace(/\\/g, "/"));
  return !isLockfile(norm) && !BINARY_EXT_RE.test(norm);
}

/**
 * Strip JS/TS/CSS/HTML-style inline `/* ... *\/` and `// ...` comments from a single line
 * while tracking multi-line block comments (`state.inBlockComment`), JS/TS multi-line
 * template literals (`state.inTemplate`), and Go raw backtick strings (`state.inRawBacktick`).
 * Unlike naive line-skipping, inline `/* comment *\/ code()` preserves `code()`, and
 * template/string characters are emitted verbatim so `<iframe sandbox="...">` inside
 * template strings is still scanned while `/api/*` never opens a fake block comment.
 * @param {string} line
 * Comment text seen on the line is appended to `state.comment` (the caller resets it per
 * line), so annotations are honored only inside real comments.
 * @param {{ inBlockComment: boolean, inTemplate: boolean, inRawBacktick: boolean, comment: string }} state
 * @param {{ allowMarkupApostrophe: boolean, allowJsTemplate: boolean, allowGoRawBacktick: boolean }} opts
 */
function stripCodeCommentsLine(line, state, opts) {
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
      if (ch === "`") {
        state.inRawBacktick = false;
      }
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
      if (opts.allowGoRawBacktick) {
        state.inRawBacktick = true;
      } else if (opts.allowJsTemplate) {
        state.inTemplate = true;
      } else {
        quote = "`";
      }
      out += ch;
      continue;
    }
    if (ch === "'") {
      // Avoid treating English contractions in JSX/HTML text (e.g. "Don't") as string starts.
      const prev = i > 0 ? line[i - 1] : "";
      if (!opts.allowMarkupApostrophe || !/[A-Za-z0-9]/.test(prev)) {
        quote = ch;
      }
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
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

    out += ch;
  }
  return out;
}

/**
 * Return the comment text of a line outside string literals: `<!-- ... -->` segments and,
 * when `allowHash` is set, a `#` comment that starts the line or follows whitespace.
 * Quotes are tracked naively (single, double, backtick); an unterminated quote hides the
 * rest of the line, which only ever drops an annotation (fail closed).
 * @param {string} text
 * @param {{ allowHash: boolean }} opts
 */
function unquotedCommentText(text, opts) {
  let out = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      out += ` ${text.slice(i, end === -1 ? text.length : end + 3)}`;
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (opts.allowHash && ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      out += ` ${text.slice(i)}`;
      break;
    }
  }
  return out;
}

/**
 * Reduce a candidate PEM body line to its bare base64 payload by removing common
 * wrappers: quotes, commas/semicolons, string concatenation, literal `\n`, and
 * blockquote / comment / list prefixes used in docs and code samples.
 * @param {string} raw
 */
function stripPemLineDecorations(raw) {
  let t = raw.trim();
  t = t.replace(/^(?:>\s*|#+\s*|\/\/\s*|\*\s*|-\s+|\+\s*)+/, "");
  t = t.replace(/\\n/g, "");
  t = t.replace(/^[\s"'`]+/, "").replace(/[\s"'`,;+)\]]+$/, "");
  return t.trim();
}

/**
 * True if a PEM header at `headerIdx` is followed by a real (non-placeholder) base64 body
 * before its END marker. Handles RFC 1421 encrypted PEM headers (`Proc-Type`, `DEK-Info`)
 * followed by a blank line, quoted/indented/prefixed body lines, END markers with any
 * prefix, and inline `\n`-escaped bodies on the header line.
 * @param {string[]} lines
 * @param {number} headerIdx
 */
function hasPemBodyFollowing(lines, headerIdx) {
  const headerLine = lines[headerIdx];
  const afterHeader = headerLine.slice(headerLine.search(PEM_HEADER_RE));
  const inlineParts = afterHeader.split(/\\n/);
  for (let k = 1; k < inlineParts.length; k += 1) {
    if (PEM_END_RE.test(inlineParts[k])) break;
    const candidate = stripPemLineDecorations(inlineParts[k]);
    if (PEM_BASE64_BODY_RE.test(candidate) && !PLACEHOLDER_TOKEN_RE.test(candidate)) {
      return true;
    }
  }

  const last = Math.min(lines.length - 1, headerIdx + PEM_BODY_SCAN_LINES);
  for (let j = headerIdx + 1; j <= last; j += 1) {
    if (PEM_END_RE.test(lines[j])) return false;
    const t = stripPemLineDecorations(lines[j]);
    if (!t) continue; // blank line (e.g. after DEK-Info in encrypted PEM)
    if (PEM_HEADER_FIELD_RE.test(t)) continue; // Proc-Type:, DEK-Info:, Comment:, ...
    if (PEM_BASE64_BODY_RE.test(t)) {
      if (!PLACEHOLDER_TOKEN_RE.test(t)) return true;
      continue;
    }
    // Any other text means this header is prose, not the start of a key block.
    return false;
  }
  return false;
}

/**
 * Scan a file for committed secrets and unsafe iframe sandbox / CSP rules.
 * @param {string} relPath
 * @param {string} content
 * @param {{ generated?: boolean }} [opts] generated output: secret rules only
 */
export function scanFileSecurity(relPath, content, opts = {}) {
  const normRel = path.posix.normalize(relPath.replace(/\\/g, "/"));
  const baseName = path.posix.basename(normRel);
  const findings = [];

  const isUnconditionalPemFile =
    UNCONDITIONAL_PEM_EXT_RE.test(normRel) || SECRET_BASENAME_RE.test(baseName);
  const isUnitTest = UNIT_TEST_PATH_RE.test(normRel);
  const isDoc = DOC_PATH_RE.test(normRel);
  const checkSourceRules = !isUnitTest && !isDoc && !opts.generated;
  const isCStyle = C_STYLE_EXT_RE.test(normRel);
  const stripOpts = {
    allowMarkupApostrophe: MARKUP_EXT_RE.test(normRel),
    allowJsTemplate: JS_TEMPLATE_EXT_RE.test(normRel),
    allowGoRawBacktick: /\.go$/i.test(normRel),
  };

  const lines = content.split(/\r?\n/);
  const commentState = { inBlockComment: false, inTemplate: false, inRawBacktick: false, comment: "" };
  // Comment-only text per line: `sandbox-ok` / `csp-ok` / `pem-ok` count only there, never
  // inside a string literal (SLizard round 3). C-style files use the stripper's comments plus
  // HTML comments in the code; other files use `#` and HTML comments outside quotes.
  const commentText = [];
  const flaggedSandboxLines = new Set();
  let lastScriptsIdx = -Infinity;
  let lastSameOriginIdx = -Infinity;

  // Pre-pass so an annotation on the line before is known when a line is checked.
  const codeLines = lines.map((line) => {
    if (!isCStyle) {
      commentText.push(unquotedCommentText(line, { allowHash: true }));
      return line;
    }
    commentState.comment = "";
    const code = stripCodeCommentsLine(line, commentState, stripOpts);
    commentText.push(`${commentState.comment} ${unquotedCommentText(code, { allowHash: false })}`);
    return code;
  });

  const annotatedAt = (re, idx) =>
    idx >= 0 && (re.test(commentText[idx]) || (idx > 0 && re.test(commentText[idx - 1])));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const codeOnly = codeLines[i];

    // 1a. Live token rules run on ALL text files (production, tests, E2E, fixtures, docs, config).
    //     matchAll (/g) so a placeholder cannot shadow a real token on the same line.
    for (const rule of LIVE_TOKEN_RULES) {
      rule.re.lastIndex = 0;
      for (const m of line.matchAll(rule.re)) {
        if (!PLACEHOLDER_TOKEN_RE.test(m[0])) {
          findings.push({ file: normRel, line: i + 1, rule: rule.name, message: rule.message });
          break;
        }
      }
    }

    // 1b. Private key PEM detection. Explicit branches (no silent fallthrough):
    if (PEM_HEADER_RE.test(line)) {
      let pemMessage = null;
      if (isUnconditionalPemFile) {
        // Key/cert/env/credential/config files: any PEM private key header is a leak.
        pemMessage = "Committed private key PEM block detected";
      } else if (isUnitTest) {
        // Unit tests: a bare header (e.g. an assertion on the marker text) is allowed, but a
        // header followed by a real base64 body is a key whatever the path, unless the test
        // explicitly declares it synthetic with `pem-ok: <reason>` on the same/preceding line.
        // Prefer generating test keys at runtime (crypto.generateKeyPairSync).
        pemMessage =
          hasPemBodyFollowing(lines, i) && !annotatedAt(PEM_OK_RE, i)
            ? "Committed private key PEM block detected in a test file (generate it at runtime or add 'pem-ok: <reason>' for a synthetic key)"
            : null;
      } else if (isDoc) {
        // Docs: inline prose mentions are allowed; a header followed by a real body is a leak.
        pemMessage = hasPemBodyFollowing(lines, i)
          ? "Committed private key PEM block detected in documentation"
          : null;
      } else {
        // Production source and every other text file: unconditional.
        pemMessage = "Committed private key PEM block detected";
      }
      if (pemMessage) {
        findings.push({ file: normRel, line: i + 1, rule: "private-key-pem", message: pemMessage });
      }
    }

    if (!checkSourceRules || codeOnly.trim().length === 0) continue;

    // 2. Iframe sandbox escape: both tokens within a sliding window, wherever they are written.
    const hasScripts = SANDBOX_SCRIPTS_RE.test(codeOnly);
    const hasSameOrigin = SANDBOX_SAME_ORIGIN_RE.test(codeOnly);
    if (hasScripts) lastScriptsIdx = i;
    if (hasSameOrigin) lastSameOriginIdx = i;
    if (
      (hasScripts || hasSameOrigin) &&
      i - Math.min(lastScriptsIdx, lastSameOriginIdx) < SANDBOX_WINDOW_LINES &&
      !flaggedSandboxLines.has(i)
    ) {
      const partnerIdx = hasScripts && hasSameOrigin ? i : hasScripts ? lastSameOriginIdx : lastScriptsIdx;
      const annotated = annotatedAt(SANDBOX_OK_RE, i) || annotatedAt(SANDBOX_OK_RE, partnerIdx);
      if (!annotated) {
        flaggedSandboxLines.add(i);
        findings.push({
          file: normRel,
          line: i + 1,
          rule: "iframe-sandbox-escape",
          message: `iframe sandbox combines ${SANDBOX_SCRIPTS_TOKEN} and ${SANDBOX_SAME_ORIGIN_TOKEN} (within ${SANDBOX_WINDOW_LINES} lines) — remove ${SANDBOX_SAME_ORIGIN_TOKEN} or add 'sandbox-ok: <reason>'`,
        });
      }
    }

    // 3. CSP: every quoted unsafe-eval keyword in source, regardless of where its context is.
    if (CSP_UNSAFE_EVAL_RE.test(codeOnly) && !annotatedAt(CSP_OK_RE, i)) {
      findings.push({
        file: normRel,
        line: i + 1,
        rule: "csp-unsafe-eval",
        message: "CSP unsafe-eval keyword in source — remove it or add 'csp-ok: <reason>'",
      });
    }
  }

  return findings;
}

/**
 * Read a file as UTF-8 text, or return null if it is binary (NUL byte in the first 8 KiB).
 * @param {string} fullPath
 */
function readTextOrNull(fullPath) {
  const buf = fs.readFileSync(fullPath);
  if (buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return null;
  return buf.toString("utf8");
}

/**
 * Run the secret & sandbox security gate across a repo root or explicit file list.
 * @param {string} rootDir
 * @param {{ files?: string[], config?: unknown }} [options]
 */
export function runSecuritySandboxGate(rootDir, options = {}) {
  const loaded = loadGatesConfig(rootDir, options);
  if (loaded.error) {
    return { ok: false, scannedCount: 0, findings: [configErrorFinding(loaded.error)] };
  }
  const { extraSkipDirs, generatedDirs } = loaded.config.securitySandbox;

  const findings = [];
  const explicit = Array.isArray(options.files) && options.files.length > 0;
  let targets;
  if (explicit) {
    targets = [];
    for (const f of options.files) {
      const resolved = resolveExplicitTarget(rootDir, f);
      if (resolved.finding) findings.push(resolved.finding);
      else targets.push(resolved);
    }
  } else {
    const walked = walkRepoFiles(rootDir, { skipRelDirs: extraSkipDirs });
    findings.push(...walked.findings);
    targets = walked.files;
  }

  let scannedCount = 0;
  for (const { fullPath, relPath } of targets) {
    const normRel = path.posix.normalize(relPath.replace(/\\/g, "/"));
    if (!isScannableSecurityPath(normRel)) continue;

    let content;
    try {
      content = readTextOrNull(fullPath);
    } catch (err) {
      findings.push({
        file: normRel,
        line: 1,
        rule: "unreadable-file",
        message: `Failed to read target file: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (content === null) continue;

    scannedCount += 1;
    const generated = generatedDirs.some((d) => normRel === d || normRel.startsWith(`${d}/`));
    findings.push(...scanFileSecurity(normRel, content, { generated }));
  }

  if (scannedCount === 0 && !explicit) {
    findings.push({
      file: ".",
      line: 1,
      rule: "empty-scan",
      message: "Fail-closed: no source files found to scan",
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

  const result = runSecuritySandboxGate(rootDir, files.length > 0 ? { files } : {});
  if (!result.ok) {
    console.error(`security-sandbox-gate: FAILED (${result.findings.length} finding(s))`);
    for (const f of result.findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    process.exit(1);
  }
  console.log(`security-sandbox-gate: ok (${result.scannedCount} file(s) scanned)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
