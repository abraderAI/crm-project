#!/usr/bin/env node
/**
 * Zero-dependency fail-closed Documentation & Diagram Hygiene Gate.
 *
 * Validates Markdown documents for:
 * 1. Zero merge conflict markers (<<<<<<<, =======, >>>>>>>)
 * 2. Balanced fenced code blocks (``` and ~~~)
 * 3. Consistent GFM table column counts (respecting inline backtick code spans)
 * 4. Mermaid diagram hygiene (valid diagram type header + zero raw HTML tags
 *    such as <br/>, <br>, <b>, <i>, <span>, <div>, <p>, <a>)
 * 5. Valid relative and root-relative file links, #anchor heading references,
 *    well-formed URIs, and zero path traversal outside the repo root
 * 6. Valid YAML frontmatter (`name` and `description`) on `.agents/skills/<name>/SKILL.md`
 *    and `.claude/skills/<name>/SKILL.md`, and (`description`) on `.cursor/rules/` `.mdc` files (including nested subdirectories)
 * 7. Fail-closed validation of symlinked docs (rejecting dangling symlinks and root escapes)
 *
 * The always-scanned doc files (including the repo's PR template name) and doc
 * directories come from `docHygiene` in scripts/gates/gates.config.json (strict
 * schema, fail closed when missing or malformed). Every configured entry must exist
 * with exact case, so a renamed or mis-cased file (which a case-insensitive local
 * filesystem would hide) fails instead of silently dropping out of the scan.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { configErrorFinding, loadGatesConfig } from "./gates-common.mjs";

const MERMAID_VALID_HEADERS = [
  /^flowchart\s+(?:TB|TD|BT|RL|LR)\b/,
  /^graph\s+(?:TB|TD|BT|RL|LR)\b/,
  /^sequenceDiagram\b/,
  /^stateDiagram(?:-v2)?\b/,
  /^classDiagram\b/,
  /^erDiagram\b/,
  /^xychart-beta\b/,
  /^gitGraph\b/,
  /^pie\b/,
  /^journey\b/,
  /^gantt\b/,
  /^mindmap\b/,
  /^timeline\b/,
];

const RAW_HTML_TAG_RE =
  /<\/?(?:br|b|i|em|strong|span|div|p|a|u|small|sub|sup|font|hr|img|table|tr|td|th)\b[^>]*>/i;
const CONFLICT_MARKER_RE = /^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/;
const MD_LINK_RE = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g;

/**
 * GitHub-style heading slugifier for verifying #anchor links.
 * @param {string} headingText
 */
export function slugifyHeading(headingText) {
  return headingText
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Collect GitHub-style anchor slugs for all headings outside fenced code blocks.
 * @param {string} content
 * @returns {Set<string>}
 */
export function extractHeadingSlugs(content) {
  const slugs = new Set();
  const counts = new Map();
  const lines = content.split(/\r?\n/);
  let fence = null;

  for (const line of lines) {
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

    const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const base = slugifyHeading(headingMatch[1]);
      if (!base) continue;
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      slugs.add(seen === 0 ? base : `${base}-${seen}`);
    }
  }
  return slugs;
}

/**
 * Strip CommonMark inline code spans of arbitrary backtick delimiter lengths
 * (e.g. `` ``code `with` ticks`` `` and `` `single` ``).
 * @param {string} line
 */
function stripInlineCodeSpans(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < line.length && line[i + tickLen] === "`") {
        tickLen += 1;
      }
      let j = i + tickLen;
      let closedAt = -1;
      while (j < line.length) {
        if (line[j] === "`") {
          let closeLen = 0;
          while (j + closeLen < line.length && line[j + closeLen] === "`") {
            closeLen += 1;
          }
          if (closeLen === tickLen) {
            closedAt = j + closeLen;
            break;
          }
          j += closeLen;
        } else {
          j += 1;
        }
      }
      if (closedAt !== -1) {
        i = closedAt;
        continue;
      }
      out += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function findMatchingBackticks(str, startIdx, tickLen) {
  let j = startIdx + tickLen;
  while (j < str.length) {
    if (str[j] === "`") {
      let closeLen = 0;
      while (j + closeLen < str.length && str[j + closeLen] === "`") {
        closeLen += 1;
      }
      if (closeLen === tickLen) {
        return j + closeLen;
      }
      j += closeLen;
    } else {
      j += 1;
    }
  }
  return -1;
}

function splitTableCells(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);

  // Split on unescaped pipes outside inline backtick code spans (single or multi-backtick).
  const cells = [];
  let current = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      let tickLen = 0;
      while (i + tickLen < s.length && s[i + tickLen] === "`") {
        tickLen += 1;
      }
      const closedAt = findMatchingBackticks(s, i, tickLen);
      if (closedAt !== -1) {
        current += s.slice(i, closedAt);
        i = closedAt;
        continue;
      }
      current += s.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    if (s[i] === "\\" && s[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (s[i] === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += s[i];
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableCells(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isDocPath(filePath) {
  return filePath.endsWith(".md") || filePath.endsWith(".mdc");
}

function isSkillFile(relPath) {
  return /(?:^|\/)\.(?:agents|claude)\/skills\/[^/]+\/SKILL\.md$/.test(relPath);
}

function isCursorRuleFile(relPath) {
  return /(?:^|\/)\.cursor\/rules\/.+\.mdc$/.test(relPath);
}

function escapesRoot(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function pathExistsIncludingSymlink(fullPath) {
  try {
    fs.lstatSync(fullPath);
    return true;
  } catch {
    return false;
  }
}

function hasNonEmptyYamlField(fmLines, fieldName) {
  const re = new RegExp(`^${fieldName}\\s*:(.*)$`);
  for (let i = 0; i < fmLines.length; i += 1) {
    const m = re.exec(fmLines[i]);
    if (!m) continue;
    const raw = m[1].trim();
    if (raw === "" || raw.startsWith("#")) {
      return false;
    }
    // Multiline YAML block scalar (| or > with optional chomping indicator)
    if (/^[|>][+-]?$/.test(raw)) {
      for (let j = i + 1; j < fmLines.length; j += 1) {
        if (fmLines[j].trim() === "") continue;
        if (!/^\s+/.test(fmLines[j])) return false;
        return !fmLines[j].trim().startsWith("#");
      }
      return false;
    }
    // Quoted YAML string: reject empty quoted values like `""`, `''`, or `"   "`
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const quote = raw[0];
      let endQuote = -1;
      for (let k = 1; k < raw.length; k += 1) {
        if (quote === '"' && raw[k] === "\\" && k + 1 < raw.length) {
          k += 1;
          continue;
        }
        if (quote === "'" && raw[k] === "'" && raw[k + 1] === "'") {
          k += 1;
          continue;
        }
        if (raw[k] === quote) {
          endQuote = k;
          break;
        }
      }
      if (endQuote === -1) return false;
      const inner = raw.slice(1, endQuote).trim();
      return inner.length > 0;
    }
    // Unquoted scalar: strip trailing inline comment and reject YAML null literals
    const unquoted = raw.replace(/\s+#.*$/, "").trim();
    if (unquoted.length === 0 || unquoted === "~" || unquoted.toLowerCase() === "null") {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Extract YAML frontmatter lines from the top of a Markdown document.
 * @param {string} content
 * @returns {{ status: "missing" | "unclosed" } | { status: "ok", lines: string[], bodyStartLine: number }}
 */
function extractYamlFrontmatter(content) {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return { status: "missing" };
  }
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      return { status: "ok", lines: lines.slice(1, i), bodyStartLine: i + 1 };
    }
  }
  return { status: "unclosed" };
}

function validateFrontmatter(relPath, content, { prefix, label, requiredFields }) {
  const findings = [];
  const fm = extractYamlFrontmatter(content);
  if (fm.status === "missing") {
    findings.push({
      file: relPath,
      line: 1,
      rule: `${prefix}-frontmatter-missing`,
      message: `${label} must start with YAML frontmatter ('---')`,
    });
    return findings;
  }
  if (fm.status === "unclosed") {
    findings.push({
      file: relPath,
      line: 1,
      rule: `${prefix}-frontmatter-unclosed`,
      message: `${label} YAML frontmatter is missing closing '---'`,
    });
    return findings;
  }
  for (const field of requiredFields) {
    if (!hasNonEmptyYamlField(fm.lines, field)) {
      findings.push({
        file: relPath,
        line: 1,
        rule: `${prefix}-frontmatter-${field}`,
        message: `${label} frontmatter must include a non-empty '${field}:' field`,
      });
    }
  }
  return findings;
}

function validateSkillFrontmatter(relPath, content) {
  return validateFrontmatter(relPath, content, {
    prefix: "skill",
    label: "SKILL.md",
    requiredFields: ["name", "description"],
  });
}

function validateCursorRuleFrontmatter(relPath, content) {
  return validateFrontmatter(relPath, content, {
    prefix: "cursor-rule",
    label: "Cursor rule (.mdc)",
    requiredFields: ["description"],
  });
}

/**
 * Validate a single Markdown document.
 * @param {string} rootDir
 * @param {string} relPath
 * @param {string} content
 * @param {Map<string, Set<string>>} [slugCache]
 */
export function scanMarkdownFile(rootDir, relPath, content, slugCache = new Map()) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedRootReal = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;
  const fullPath = path.resolve(resolvedRoot, relPath);
  const dirPath = path.dirname(fullPath);

  if (isSkillFile(relPath)) {
    findings.push(...validateSkillFrontmatter(relPath, content));
  } else if (isCursorRuleFile(relPath)) {
    findings.push(...validateCursorRuleFrontmatter(relPath, content));
  }

  let fence = null; // { marker, len, lang, startLine, lines }
  let activeTableCols = null;
  let tableHeaderLine = 0;

  // Strip YAML frontmatter for body checks if present at top
  let bodyStartLine = 0;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i].trim() === "---") {
        bodyStartLine = i + 1;
        break;
      }
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    // 1. Merge conflict markers (checked everywhere, including inside code blocks)
    if (CONFLICT_MARKER_RE.test(line)) {
      findings.push({
        file: relPath,
        line: lineNo,
        rule: "merge-conflict-marker",
        message: "Unresolved merge conflict marker detected",
      });
    }

    if (i < bodyStartLine) continue;

    // 2. Fenced code block tracking
    const trimmed = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const len = fenceMatch[1].length;
      const rest = fenceMatch[2].trim();
      if (!fence) {
        fence = {
          marker,
          len,
          lang: rest.split(/\s+/)[0]?.toLowerCase() ?? "",
          startLine: lineNo,
          lines: [],
        };
        activeTableCols = null;
        continue;
      }
      if (fence.marker === marker && len >= fence.len && rest === "") {
        // Validate mermaid block upon closing
        if (fence.lang === "mermaid") {
          const nonEmpty = fence.lines.filter(
            (entry) => entry.text.trim() !== "" && !entry.text.trim().startsWith("%%"),
          );
          if (nonEmpty.length === 0) {
            findings.push({
              file: relPath,
              line: fence.startLine,
              rule: "mermaid-empty",
              message: "Empty Mermaid diagram block",
            });
          } else {
            const first = nonEmpty[0];
            const validHeader = MERMAID_VALID_HEADERS.some((re) => re.test(first.text.trim()));
            if (!validHeader) {
              findings.push({
                file: relPath,
                line: first.line,
                rule: "mermaid-invalid-header",
                message: `Invalid or unsupported Mermaid diagram header: '${first.text.trim()}'`,
              });
            }
            for (const entry of fence.lines) {
              if (RAW_HTML_TAG_RE.test(entry.text)) {
                findings.push({
                  file: relPath,
                  line: entry.line,
                  rule: "mermaid-raw-html",
                  message:
                    "Raw HTML tag inside Mermaid diagram (use plain text or newline syntax instead)",
                });
              }
            }
          }
        }
        fence = null;
        continue;
      }
    }

    if (fence) {
      fence.lines.push({ line: lineNo, text: line });
      continue;
    }

    // 3. GFM table column consistency
    if (trimmed.includes("|") && !trimmed.startsWith(">")) {
      if (activeTableCols === null) {
        const nextLine = lines[i + 1] ?? "";
        if (isTableSeparatorLine(nextLine)) {
          const headerCols = splitTableCells(trimmed).length;
          const sepCols = splitTableCells(nextLine).length;
          if (headerCols !== sepCols) {
            findings.push({
              file: relPath,
              line: lineNo + 1,
              rule: "gfm-table-columns",
              message: `GFM table separator has ${sepCols} column(s) but header has ${headerCols}`,
            });
          }
          activeTableCols = headerCols;
          tableHeaderLine = lineNo;
          i += 1; // skip separator line
          continue;
        }
      } else {
        const rowCols = splitTableCells(trimmed).length;
        if (rowCols !== activeTableCols) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "gfm-table-columns",
            message: `GFM table row has ${rowCols} column(s), expected ${activeTableCols} (header at line ${tableHeaderLine})`,
          });
        }
        continue;
      }
    } else {
      activeTableCols = null;
    }

    // 4. Relative & root-relative file links and #anchor links (skip inline code spans)
    const withoutCode = stripInlineCodeSpans(line);
    MD_LINK_RE.lastIndex = 0;
    let linkMatch;
    while ((linkMatch = MD_LINK_RE.exec(withoutCode)) !== null) {
      const rawTarget = linkMatch[1].trim().replace(/^<|>$/g, "").split(/\s+/)[0];
      if (
        !rawTarget ||
        rawTarget.startsWith("http://") ||
        rawTarget.startsWith("https://") ||
        rawTarget.startsWith("mailto:") ||
        rawTarget.startsWith("tel:") ||
        rawTarget.startsWith("data:") ||
        rawTarget.startsWith("file://")
      ) {
        continue;
      }

      const hashIdx = rawTarget.indexOf("#");
      const rawFileAndQuery = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
      const rawAnchor = hashIdx === -1 ? "" : rawTarget.slice(hashIdx + 1);
      // Strip query string (?foo=bar) before resolving the file path
      const rawFilePart = rawFileAndQuery.split("?")[0];

      let filePart = rawFilePart;
      let anchorPart = rawAnchor;
      try {
        if (filePart) filePart = decodeURIComponent(filePart);
        if (anchorPart) anchorPart = decodeURIComponent(anchorPart);
      } catch (err) {
        findings.push({
          file: relPath,
          line: lineNo,
          rule: "malformed-link-uri",
          message: `Malformed URI encoding in link '${rawTarget}': ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      let targetFullPath;
      if (!filePart) {
        targetFullPath = fullPath;
      } else if (filePart.startsWith("/")) {
        // Resolve root-relative links against repository rootDir, never the host filesystem root
        targetFullPath = path.resolve(resolvedRoot, filePart.replace(/^\/+/, ""));
      } else {
        targetFullPath = path.resolve(dirPath, filePart);
      }

      // Reject relative paths that escape rootDir before touching the filesystem
      if (escapesRoot(resolvedRoot, targetFullPath)) {
        findings.push({
          file: relPath,
          line: lineNo,
          rule: "path-traversal-link",
          message: `Link target escapes repository root: '${rawTarget}'`,
        });
        continue;
      }

      if (filePart && !fs.existsSync(targetFullPath)) {
        findings.push({
          file: relPath,
          line: lineNo,
          rule: "broken-relative-link",
          message: `Relative link target does not exist: '${rawTarget}'`,
        });
        continue;
      }

      if (filePart) {
        let realTarget;
        try {
          realTarget = fs.realpathSync(targetFullPath);
        } catch (err) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "broken-relative-link",
            message: `Relative link target cannot be resolved: '${rawTarget}' (${err instanceof Error ? err.message : String(err)})`,
          });
          continue;
        }
        if (escapesRoot(resolvedRootReal, realTarget)) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "symlink-escape",
            message: `Link target resolves outside repository root: '${rawTarget}'`,
          });
          continue;
        }
      }

      if (anchorPart) {
        if (targetFullPath !== fullPath && fs.statSync(targetFullPath).isDirectory()) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "broken-anchor-link",
            message: `Heading anchor '#${anchorPart}' cannot be resolved on directory target '${filePart}'`,
          });
          continue;
        }

        let targetSlugs = slugCache.get(targetFullPath);
        if (!targetSlugs) {
          if (targetFullPath === fullPath) {
            targetSlugs = extractHeadingSlugs(content);
            slugCache.set(targetFullPath, targetSlugs);
          } else if (fs.existsSync(targetFullPath) && fs.statSync(targetFullPath).isFile()) {
            const targetContent = fs.readFileSync(targetFullPath, "utf8");
            targetSlugs = extractHeadingSlugs(targetContent);
            slugCache.set(targetFullPath, targetSlugs);
          }
        }
        if (!targetSlugs || !targetSlugs.has(anchorPart.toLowerCase())) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "broken-anchor-link",
            message: `Heading anchor '#${anchorPart}' not found in '${filePart || relPath}'`,
          });
        }
      }
    }
  }

  if (fence) {
    findings.push({
      file: relPath,
      line: fence.startLine,
      rule: "unbalanced-code-fence",
      message: `Unclosed fenced code block starting at line ${fence.startLine}`,
    });
  }

  return findings;
}

function listMarkdownUnder(rootDir, subDir, resolvedRootReal, findings) {
  const start = path.join(rootDir, subDir);
  if (!pathExistsIncludingSymlink(start)) return [];

  const toRel = (full) => path.relative(rootDir, full).split(path.sep).join("/");
  let startLstat;
  try {
    startLstat = fs.lstatSync(start);
  } catch {
    return [];
  }

  let startReal;
  try {
    startReal = fs.realpathSync(start);
  } catch (err) {
    findings.push({
      file: toRel(start),
      line: 1,
      rule: startLstat.isSymbolicLink() ? "broken-symlink" : "unreadable-file",
      message: `Unable to resolve directory '${toRel(start)}': ${err instanceof Error ? err.message : String(err)}`,
    });
    return [];
  }

  if (escapesRoot(resolvedRootReal, startReal)) {
    findings.push({
      file: toRel(start),
      line: 1,
      rule: "symlink-escape",
      message: `Directory symlink target escapes repository root: '${toRel(start)}'`,
    });
    return [];
  }

  let startStat;
  try {
    startStat = fs.statSync(startReal);
  } catch (err) {
    findings.push({
      file: toRel(start),
      line: 1,
      rule: startLstat.isSymbolicLink() ? "broken-symlink" : "unreadable-file",
      message: `Unable to stat directory '${toRel(start)}': ${err instanceof Error ? err.message : String(err)}`,
    });
    return [];
  }
  if (!startStat.isDirectory()) {
    if (startLstat.isSymbolicLink()) {
      findings.push({
        file: toRel(start),
        line: 1,
        rule: "broken-symlink",
        message: `Symlinked doc directory is not a directory: '${toRel(start)}'`,
      });
    }
    return [];
  }

  const results = [];
  const visited = new Set([startReal]);

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = toRel(full);
      if (entry.isDirectory()) {
        let realDir;
        try {
          realDir = fs.realpathSync(full);
        } catch (err) {
          findings.push({
            file: rel,
            line: 1,
            rule: "unreadable-file",
            message: `Unable to resolve directory '${rel}': ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (escapesRoot(resolvedRootReal, realDir)) {
          findings.push({
            file: rel,
            line: 1,
            rule: "symlink-escape",
            message: `Directory target escapes repository root: '${rel}'`,
          });
          continue;
        }
        if (visited.has(realDir)) continue;
        visited.add(realDir);
        walk(full);
      } else if (entry.isSymbolicLink()) {
        if (isDocPath(entry.name)) {
          results.push(rel);
          continue;
        }
        let realTarget;
        try {
          realTarget = fs.realpathSync(full);
        } catch (err) {
          findings.push({
            file: rel,
            line: 1,
            rule: "broken-symlink",
            message: `Symlink target does not exist or cannot be resolved: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (escapesRoot(resolvedRootReal, realTarget)) {
          findings.push({
            file: rel,
            line: 1,
            rule: "symlink-escape",
            message: `Symlink target escapes repository root: '${rel}'`,
          });
          continue;
        }
        let targetStat;
        try {
          targetStat = fs.statSync(realTarget);
        } catch (err) {
          findings.push({
            file: rel,
            line: 1,
            rule: "broken-symlink",
            message: `Unable to stat symlink target '${rel}': ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        if (targetStat.isDirectory()) {
          if (visited.has(realTarget)) continue;
          visited.add(realTarget);
          walk(full);
        }
      } else if (entry.isFile() && isDocPath(entry.name)) {
        results.push(rel);
      }
    }
  };
  walk(start);
  return results;
}

/**
 * Return changed markdown/mdc files between `baseRef...HEAD`, or `null` if git diff fails.
 * @param {string} rootDir
 * @param {string} baseRef
 * @returns {string[] | null}
 */
function getChangedMarkdownFiles(rootDir, baseRef) {
  try {
    const out = execFileSync(
      "git",
      ["diff", "--name-only", "--diff-filter=ACMRT", `${baseRef}...HEAD`],
      {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => isDocPath(s));
  } catch {
    return null;
  }
}

/**
 * Collect locally modified (staged/unstaged) and untracked `.md`/`.mdc` files in the working tree.
 * Safe to call in non-git temp directories (returns `[]`).
 * @param {string} rootDir
 * @returns {string[]}
 */
function getWorkingTreeMarkdownFiles(rootDir) {
  const files = new Set();
  const addLines = (out) => {
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (isDocPath(trimmed)) files.add(trimmed);
    }
  };
  try {
    addLines(
      execFileSync("git", ["diff", "--name-only", "--diff-filter=ACMRT", "HEAD"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
    addLines(
      execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    // Ignore when rootDir is not a git worktree (e.g. isolated unit tests)
  }
  return [...files];
}

/**
 * True if `rel` exists under `rootDir` with exactly this case in every segment
 * (symlinks count as existing; their targets are validated later).
 * @param {string} rootDir
 * @param {string} rel
 */
function existsWithExactCase(rootDir, rel) {
  let dir = rootDir;
  for (const segment of rel.split("/")) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return false;
    }
    if (!names.includes(segment)) return false;
    dir = path.join(dir, segment);
  }
  return true;
}

/**
 * Run the Doc & Diagram Hygiene gate.
 * @param {string} rootDir
 * @param {{ files?: string[], baseRef?: string, config?: unknown }} [options]
 */
export function runDocHygieneGate(rootDir, options = {}) {
  const loaded = loadGatesConfig(rootDir, options);
  if (loaded.error) {
    return { ok: false, scannedCount: 0, findings: [configErrorFinding(loaded.error)] };
  }
  const { fixedDocFiles, fixedDocDirs } = loaded.config.docHygiene;
  const findings = [];
  const fileSet = new Set();
  const resolvedRoot = path.resolve(rootDir);
  const resolvedRootReal = fs.existsSync(resolvedRoot) ? fs.realpathSync(resolvedRoot) : resolvedRoot;

  if (Array.isArray(options.files) && options.files.length > 0) {
    for (const f of options.files) {
      let rel;
      if (path.isAbsolute(f)) {
        const resolvedFile = path.resolve(f);
        const base =
          escapesRoot(resolvedRoot, resolvedFile) && !escapesRoot(resolvedRootReal, resolvedFile)
            ? resolvedRootReal
            : resolvedRoot;
        rel = path.relative(base, resolvedFile).split(path.sep).join("/");
      } else {
        rel = f.split(path.sep).join("/");
      }
      if (isDocPath(rel)) fileSet.add(rel);
    }
  } else {
    for (const fixed of fixedDocFiles) {
      if (!existsWithExactCase(resolvedRoot, fixed)) {
        findings.push({
          file: fixed,
          line: 1,
          rule: "missing-fixed-doc",
          message: `Configured docHygiene.fixedDocFiles entry '${fixed}' does not exist (paths are case-sensitive) — restore it or update scripts/gates/gates.config.json`,
        });
        continue;
      }
      fileSet.add(fixed);
    }
    for (const dir of fixedDocDirs) {
      if (!existsWithExactCase(resolvedRoot, dir)) {
        findings.push({
          file: dir,
          line: 1,
          rule: "missing-fixed-doc-dir",
          message: `Configured docHygiene.fixedDocDirs entry '${dir}' does not exist (paths are case-sensitive) — restore it or update scripts/gates/gates.config.json`,
        });
        continue;
      }
      for (const rel of listMarkdownUnder(resolvedRoot, dir, resolvedRootReal, findings)) {
        fileSet.add(rel);
      }
    }
    if (options.baseRef) {
      const changed = getChangedMarkdownFiles(resolvedRoot, options.baseRef);
      if (changed === null) {
        return {
          ok: false,
          scannedCount: 0,
          findings: [
            {
              file: ".",
              line: 1,
              rule: "git-diff-failed",
              message: `Fail-closed: unable to compute changed markdown files against '${options.baseRef}'`,
            },
          ],
        };
      }
      for (const rel of changed) {
        if (pathExistsIncludingSymlink(path.join(resolvedRoot, rel))) fileSet.add(rel);
      }
    }
    for (const rel of getWorkingTreeMarkdownFiles(resolvedRoot)) {
      if (pathExistsIncludingSymlink(path.join(resolvedRoot, rel))) fileSet.add(rel);
    }
  }

  const slugCache = new Map();
  let scannedCount = 0;

  for (const relPath of [...fileSet].sort()) {
    const fullPath = path.resolve(resolvedRoot, relPath);
    if (escapesRoot(resolvedRoot, fullPath)) {
      findings.push({
        file: relPath,
        line: 1,
        rule: "target-outside-root",
        message: `Fail-closed: target path is outside the repository root and is never read: '${relPath}'`,
      });
      continue;
    }

    let lstat;
    try {
      lstat = fs.lstatSync(fullPath);
    } catch (err) {
      findings.push({
        file: relPath,
        line: 1,
        rule: "unreadable-file",
        message: `Failed to read markdown file: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    let realTarget;
    try {
      realTarget = fs.realpathSync(fullPath);
    } catch (err) {
      findings.push({
        file: relPath,
        line: 1,
        rule: lstat.isSymbolicLink() ? "broken-symlink" : "unreadable-file",
        message: lstat.isSymbolicLink()
          ? `Symlink target does not exist or cannot be resolved: ${err instanceof Error ? err.message : String(err)}`
          : `Failed to resolve markdown file: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (escapesRoot(resolvedRootReal, realTarget)) {
      findings.push({
        file: relPath,
        line: 1,
        rule: "symlink-escape",
        message: `Symlink target escapes repository root: '${relPath}'`,
      });
      continue;
    }

    let targetStat;
    try {
      targetStat = fs.statSync(realTarget);
    } catch (err) {
      findings.push({
        file: relPath,
        line: 1,
        rule: lstat.isSymbolicLink() ? "broken-symlink" : "unreadable-file",
        message: `Failed to stat markdown file: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    if (!targetStat.isFile()) {
      findings.push({
        file: relPath,
        line: 1,
        rule: lstat.isSymbolicLink() ? "broken-symlink" : "unreadable-file",
        message: lstat.isSymbolicLink()
          ? `Symlink target is not a regular file: '${relPath}'`
          : `Target path is not a regular file: '${relPath}'`,
      });
      continue;
    }

    let content;
    try {
      content = fs.readFileSync(realTarget, "utf8");
    } catch (err) {
      findings.push({
        file: relPath,
        line: 1,
        rule: "unreadable-file",
        message: `Failed to read markdown file: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    scannedCount += 1;
    findings.push(...scanMarkdownFile(resolvedRoot, relPath, content, slugCache));
  }

  if (scannedCount === 0 && findings.length === 0) {
    findings.push({
      file: ".",
      line: 1,
      rule: "empty-scan",
      message: "Fail-closed: no markdown files found to validate",
    });
  }

  return { ok: findings.length === 0, scannedCount, findings };
}

function main(argv) {
  let rootDir = process.cwd();
  let baseRef;
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--base" && argv[i + 1]) {
      baseRef = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--files") {
      files.push(...argv.slice(i + 1));
      break;
    }
  }

  const result = runDocHygieneGate(rootDir, {
    ...(files.length > 0 ? { files } : {}),
    ...(baseRef ? { baseRef } : {}),
  });

  if (!result.ok) {
    console.error(`doc-hygiene-gate: FAILED (${result.findings.length} finding(s))`);
    for (const f of result.findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    process.exit(1);
  }
  console.log(`doc-hygiene-gate: ok (${result.scannedCount} markdown file(s) validated)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
