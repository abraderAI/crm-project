#!/usr/bin/env node
/**
 * Zero-dependency fail-closed Shared Golden Wire Contracts Gate.
 *
 * Validates canonical JSON wire fixtures in `contracts/golden/*.json` so the
 * Go API producer (`api/`) and its TS consumers (`web/`, `widget/`) never
 * drift. The same fixtures are also decoded strictly into the real Go structs
 * by `api/internal/contracts/golden_test.go` and passed through the real TS
 * consumers by `web/src/lib/wire-contracts.test.ts` and
 * `widget/src/wire-contracts.test.ts`.
 *
 * Every contract file must declare ONLY:
 * - `contract`: non-empty contract identifier matching a registered validator
 * - `version`: positive integer schema version
 * - `cases`: non-empty array of `{ name, payload }` canonical wire fixtures
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** `ChatMessageResponse.type` values emitted by api/internal/channel/chat/service.go. */
export const CHAT_MESSAGE_RESPONSE_TYPES = new Set(["ai_response", "escalation"]);

/** Chat WebSocket frame types emitted by api/internal/channel/chat and read by widget/src/widget.ts. */
export const WS_CHAT_FRAME_PAYLOAD_KEYS = new Map([
  ["chat.message", new Set(["message_id", "body", "author", "type"])],
  ["chat.escalated", new Set(["session_id", "org_id", "thread_id", "visitor_id"])],
]);

const ALLOWED_ENVELOPE_KEYS = new Set(["contract", "version", "cases"]);
const ALLOWED_CASE_KEYS = new Set(["name", "payload"]);
const ALLOWED_FIELD_ERROR_KEYS = new Set(["field", "message"]);

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function rejectUnknownKeys(obj, allowedKeys, ctx) {
  const errors = [];
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      errors.push(`${ctx}: unexpected field '${key}'`);
    }
  }
  return errors;
}

/** api/pkg/errors.ProblemDetail <-> web/src/lib/api-types.ts ProblemDetail. */
function validateProblemDetailsPayload(payload, ctx) {
  if (!isPlainObject(payload)) {
    return [`${ctx}: payload must be a JSON object`];
  }
  const errors = rejectUnknownKeys(
    payload,
    new Set(["type", "title", "status", "detail", "instance", "errors"]),
    ctx,
  );
  if (!isNonEmptyString(payload.type)) {
    errors.push(`${ctx}: 'type' must be a non-empty string`);
  }
  if (!isNonEmptyString(payload.title)) {
    errors.push(`${ctx}: 'title' must be a non-empty string`);
  }
  if (!Number.isInteger(payload.status) || payload.status < 400 || payload.status > 599) {
    errors.push(`${ctx}: 'status' must be an HTTP error integer in [400, 599]`);
  }
  // Go uses `omitempty`: an empty string is never emitted, so it must be absent instead.
  for (const key of ["detail", "instance"]) {
    if (payload[key] !== undefined && !isNonEmptyString(payload[key])) {
      errors.push(`${ctx}: '${key}' must be a non-empty string when present (omitempty)`);
    }
  }
  if (payload.errors !== undefined) {
    if (!Array.isArray(payload.errors) || payload.errors.length === 0) {
      errors.push(`${ctx}: 'errors' must be a non-empty array when present (omitempty)`);
    } else {
      payload.errors.forEach((item, idx) => {
        if (!isPlainObject(item)) {
          errors.push(`${ctx}: errors[${idx}] must be a JSON object`);
          return;
        }
        for (const key of Object.keys(item)) {
          if (!ALLOWED_FIELD_ERROR_KEYS.has(key)) {
            errors.push(`${ctx}: errors[${idx}] has unexpected field '${key}'`);
          }
        }
        if (!isNonEmptyString(item.field) || !isNonEmptyString(item.message)) {
          errors.push(`${ctx}: errors[${idx}] must have non-empty string 'field' and 'message'`);
        }
      });
    }
  }
  return errors;
}

/** api/pkg/response.ListResponse + pagination.PageInfo <-> web PaginatedResponse<T>. */
function validateListResponsePayload(payload, ctx) {
  if (!isPlainObject(payload)) {
    return [`${ctx}: payload must be a JSON object`];
  }
  const errors = rejectUnknownKeys(payload, new Set(["data", "page_info"]), ctx);
  if (!Array.isArray(payload.data)) {
    errors.push(`${ctx}: 'data' must be an array (never null)`);
  } else {
    payload.data.forEach((item, idx) => {
      if (!isPlainObject(item)) {
        errors.push(`${ctx}: data[${idx}] must be a JSON object`);
      }
    });
  }
  if (!isPlainObject(payload.page_info)) {
    errors.push(`${ctx}: 'page_info' must be a JSON object (never null)`);
    return errors;
  }
  const pi = payload.page_info;
  errors.push(...rejectUnknownKeys(pi, new Set(["next_cursor", "has_more"]), `${ctx}.page_info`));
  if (typeof pi.has_more !== "boolean") {
    errors.push(`${ctx}: 'page_info.has_more' must be a boolean`);
  }
  if (pi.next_cursor !== undefined && !isNonEmptyString(pi.next_cursor)) {
    errors.push(`${ctx}: 'page_info.next_cursor' must be a non-empty string when present`);
  }
  if (pi.has_more === true && pi.next_cursor === undefined) {
    errors.push(`${ctx}: 'page_info.next_cursor' is required when has_more is true`);
  }
  if (pi.has_more === false && pi.next_cursor !== undefined) {
    errors.push(`${ctx}: 'page_info.next_cursor' must be omitted when has_more is false`);
  }
  return errors;
}

/** api/internal/channel/chat.CreateSessionOutput <-> widget/src/chat.ts ChatSessionData. */
function validateChatSessionPayload(payload, ctx) {
  if (!isPlainObject(payload)) {
    return [`${ctx}: payload must be a JSON object`];
  }
  const errors = rejectUnknownKeys(
    payload,
    new Set(["token", "session_id", "visitor_id", "expires_at", "returning", "greeting"]),
    ctx,
  );
  for (const key of ["token", "session_id", "visitor_id"]) {
    if (!isNonEmptyString(payload[key])) {
      errors.push(`${ctx}: '${key}' must be a non-empty string`);
    }
  }
  if (!Number.isInteger(payload.expires_at) || payload.expires_at <= 0) {
    errors.push(`${ctx}: 'expires_at' must be a positive integer (unix seconds)`);
  } else if (payload.expires_at > 1e11) {
    errors.push(`${ctx}: 'expires_at' must be unix seconds, not milliseconds`);
  }
  if (typeof payload.returning !== "boolean") {
    errors.push(`${ctx}: 'returning' must be a boolean`);
  }
  if (payload.greeting !== undefined && !isNonEmptyString(payload.greeting)) {
    errors.push(`${ctx}: 'greeting' must be a non-empty string when present (omitempty)`);
  }
  return errors;
}

/** api/internal/channel/chat.ChatMessageResponse <-> widget/src/chat.ts ChatMessageResponse. */
function validateChatMessageResponsePayload(payload, ctx) {
  if (!isPlainObject(payload)) {
    return [`${ctx}: payload must be a JSON object`];
  }
  const errors = rejectUnknownKeys(payload, new Set(["type", "message", "message_id"]), ctx);
  if (typeof payload.type !== "string" || !CHAT_MESSAGE_RESPONSE_TYPES.has(payload.type)) {
    errors.push(
      `${ctx}: 'type' must be one of ${[...CHAT_MESSAGE_RESPONSE_TYPES].join(", ")}`,
    );
  }
  if (!isNonEmptyString(payload.message)) {
    errors.push(`${ctx}: 'message' must be a non-empty string`);
  }
  if (payload.message_id !== undefined && !isNonEmptyString(payload.message_id)) {
    errors.push(`${ctx}: 'message_id' must be a non-empty string when present (omitempty)`);
  }
  if (payload.type === "ai_response" && payload.message_id === undefined) {
    errors.push(`${ctx}: 'ai_response' must carry 'message_id'`);
  }
  return errors;
}

/** api/internal/websocket.BroadcastMessage (chat frames) <-> widget/src/chat.ts WSMessage. */
function validateWsChatFramePayload(payload, ctx) {
  if (!isPlainObject(payload)) {
    return [`${ctx}: payload must be a JSON object`];
  }
  const errors = rejectUnknownKeys(payload, new Set(["type", "channel", "payload"]), ctx);
  const allowedPayloadKeys = WS_CHAT_FRAME_PAYLOAD_KEYS.get(payload.type);
  if (allowedPayloadKeys === undefined) {
    errors.push(
      `${ctx}: 'type' must be one of ${[...WS_CHAT_FRAME_PAYLOAD_KEYS.keys()].join(", ")}`,
    );
  }
  if (!isNonEmptyString(payload.channel)) {
    errors.push(`${ctx}: 'channel' must be a non-empty string`);
  } else if (payload.type === "chat.message" && !payload.channel.startsWith("chat:")) {
    errors.push(`${ctx}: 'chat.message' frames must use a 'chat:<session_id>' channel`);
  } else if (payload.type === "chat.escalated" && !payload.channel.startsWith("escalation:")) {
    errors.push(`${ctx}: 'chat.escalated' frames must use an 'escalation:<org_id>' channel`);
  }
  if (!isPlainObject(payload.payload)) {
    errors.push(`${ctx}: 'payload' must be a JSON object`);
    return errors;
  }
  if (allowedPayloadKeys !== undefined) {
    errors.push(...rejectUnknownKeys(payload.payload, allowedPayloadKeys, `${ctx}.payload`));
    for (const key of allowedPayloadKeys) {
      if (!isNonEmptyString(payload.payload[key])) {
        errors.push(`${ctx}: 'payload.${key}' must be a non-empty string`);
      }
    }
  }
  return errors;
}

const CONTRACT_VALIDATORS = new Map([
  ["rfc7807.problem-details", validateProblemDetailsPayload],
  ["api.list-response", validateListResponsePayload],
  ["chat.session", validateChatSessionPayload],
  ["chat.message-response", validateChatMessageResponsePayload],
  ["ws.chat-frame", validateWsChatFramePayload],
]);

/** Registered contract identifiers (exported for self-tests). */
export const REGISTERED_CONTRACTS = Object.freeze([...CONTRACT_VALIDATORS.keys()]);

/**
 * Validate a single golden contract JSON document.
 * @param {string} relPath
 * @param {string} rawJson
 */
export function validateGoldenContractDocument(relPath, rawJson) {
  const findings = [];
  let doc;
  try {
    doc = JSON.parse(rawJson);
  } catch (err) {
    return [
      {
        file: relPath,
        rule: "invalid-json",
        message: `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }

  if (!isPlainObject(doc)) {
    return [
      { file: relPath, rule: "invalid-envelope", message: "Top-level value must be an object" },
    ];
  }
  for (const key of Object.keys(doc)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      findings.push({
        file: relPath,
        rule: "invalid-envelope",
        message: `Unexpected top-level envelope field '${key}'`,
      });
    }
  }
  if (typeof doc.contract !== "string" || !CONTRACT_VALIDATORS.has(doc.contract)) {
    return [
      ...findings,
      {
        file: relPath,
        rule: "unknown-contract",
        message: `Unknown or missing contract identifier '${String(doc.contract)}'`,
      },
    ];
  }
  if (!Number.isInteger(doc.version) || doc.version < 1) {
    findings.push({
      file: relPath,
      rule: "invalid-version",
      message: "'version' must be a positive integer",
    });
  }
  if (!Array.isArray(doc.cases) || doc.cases.length === 0) {
    findings.push({
      file: relPath,
      rule: "empty-cases",
      message: "'cases' must be a non-empty array",
    });
    return findings;
  }

  const validator = CONTRACT_VALIDATORS.get(doc.contract);
  const seenNames = new Set();
  doc.cases.forEach((entry, idx) => {
    const label = `${relPath}#cases[${idx}]`;
    if (!isPlainObject(entry)) {
      findings.push({
        file: relPath,
        rule: "invalid-case",
        message: `${label}: case must be a JSON object`,
      });
      return;
    }
    for (const key of Object.keys(entry)) {
      if (!ALLOWED_CASE_KEYS.has(key)) {
        findings.push({
          file: relPath,
          rule: "invalid-case",
          message: `${label}: unexpected case field '${key}'`,
        });
      }
    }
    if (typeof entry.name !== "string" || entry.name.trim() === "") {
      findings.push({
        file: relPath,
        rule: "invalid-case",
        message: `${label}: case must have a non-empty string 'name'`,
      });
      return;
    }
    if (seenNames.has(entry.name)) {
      findings.push({
        file: relPath,
        rule: "duplicate-case-name",
        message: `${label}: duplicate case name '${entry.name}'`,
      });
    }
    seenNames.add(entry.name);
    const caseErrors = validator(entry.payload, `${relPath}#${entry.name}`);
    for (const msg of caseErrors) {
      findings.push({ file: relPath, rule: "schema-violation", message: msg });
    }
  });

  return findings;
}

/**
 * List the golden contract files under `relDir`, fail-closed. Shared engine part,
 * identical in every repo's wire-contracts gate (SLizard round 2):
 * - the contracts directory must stay inside the repository root, lexically and after
 *   symlink resolution (`unsafe-contracts-dir`);
 * - a `*.json` entry is never silently skipped: a regular file is listed, a symlink is
 *   followed only when it resolves to a regular file inside the root, and anything else
 *   (dangling or escaping link, directory, socket) is a finding;
 * - no listable contract file at all is `empty-contracts-dir`.
 * `fatal` results carry only findings; non-fatal results list files plus any entry findings.
 * @param {string} rootDir
 * @param {string} relDir
 * @returns {{ fatal: boolean, files: Array<{ name: string, fullPath: string }>, findings: Array<{ file: string, rule: string, message: string }> }}
 */
export function listGoldenContractFiles(rootDir, relDir) {
  const fatal = (findings) => ({ fatal: true, files: [], findings });
  const finding = (file, rule, message) => ({ file, rule, message });
  const within = (root, p) => {
    const rel = path.relative(root, p);
    return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
  };
  const rootAbs = path.resolve(rootDir);
  const fullDir = path.resolve(rootAbs, relDir);
  if (!within(rootAbs, fullDir)) {
    return fatal([
      finding(relDir, "unsafe-contracts-dir", `Fail-closed: contracts directory '${relDir}' escapes the repository root`),
    ]);
  }
  if (!fs.existsSync(fullDir)) {
    return fatal([
      finding(relDir, "missing-contracts-dir", `Fail-closed: golden contracts directory '${relDir}' does not exist`),
    ]);
  }
  const rootReal = fs.realpathSync(rootAbs);
  const dirReal = fs.realpathSync(fullDir);
  if (!within(rootReal, dirReal)) {
    return fatal([
      finding(
        relDir,
        "unsafe-contracts-dir",
        `Fail-closed: contracts directory '${relDir}' resolves outside the repository root`,
      ),
    ]);
  }
  if (!fs.statSync(dirReal).isDirectory()) {
    return fatal([
      finding(relDir, "missing-contracts-dir", `Fail-closed: golden contracts path '${relDir}' is not a directory`),
    ]);
  }

  const files = [];
  const findings = [];
  const entries = fs
    .readdirSync(fullDir, { withFileTypes: true })
    .filter((e) => e.name.endsWith(".json"))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const entryPath = path.join(fullDir, entry.name);
    const entryRel = `${relDir}/${entry.name}`;
    if (entry.isFile()) {
      files.push({ name: entry.name, fullPath: entryPath });
      continue;
    }
    if (!entry.isSymbolicLink()) {
      findings.push(finding(entryRel, "not-a-file", "Fail-closed: contract entry is not a regular file"));
      continue;
    }
    let targetReal;
    try {
      targetReal = fs.realpathSync(entryPath);
    } catch {
      findings.push(finding(entryRel, "broken-symlink", "Fail-closed: contract symlink does not resolve"));
      continue;
    }
    if (!within(rootReal, targetReal)) {
      findings.push(
        finding(entryRel, "symlink-escape", "Fail-closed: contract symlink resolves outside the repository root"),
      );
      continue;
    }
    if (!fs.statSync(targetReal).isFile()) {
      findings.push(finding(entryRel, "not-a-file", "Fail-closed: contract symlink does not point to a regular file"));
      continue;
    }
    files.push({ name: entry.name, fullPath: entryPath });
  }

  if (files.length === 0) {
    return fatal([
      ...findings,
      finding(relDir, "empty-contracts-dir", `Fail-closed: no .json golden contract files found in '${relDir}'`),
    ]);
  }
  return { fatal: false, files, findings };
}

/**
 * Run the Shared Golden Wire Contracts gate over `contracts/golden/`.
 * @param {string} rootDir
 * @param {{ dir?: string }} [options]
 */
export function runWireContractsGate(rootDir, options = {}) {
  const relDir = options.dir || "contracts/golden";
  const findings = [];

  const listing = listGoldenContractFiles(rootDir, relDir);
  if (listing.fatal) {
    return { ok: false, validatedCount: 0, checkedCount: 0, findings: listing.findings };
  }
  findings.push(...listing.findings);

  let validatedCount = 0;
  let checkedCount = 0;
  for (const { name, fullPath } of listing.files) {
    const relPath = `${relDir}/${name}`;
    let raw;
    try {
      raw = fs.readFileSync(fullPath, "utf8");
    } catch (err) {
      findings.push({
        file: relPath,
        rule: "unreadable-file",
        message: `Failed to read contract: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    checkedCount += 1;
    const documentFindings = validateGoldenContractDocument(relPath, raw);
    findings.push(...documentFindings);
    // Only a document with zero findings counts as validated.
    if (documentFindings.length === 0) validatedCount += 1;
  }

  return { ok: findings.length === 0, validatedCount, checkedCount, findings };
}

function main(argv) {
  let rootDir = process.cwd();
  let dir = "contracts/golden";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === "--dir" && argv[i + 1]) {
      dir = argv[i + 1];
      i += 1;
    }
  }

  const result = runWireContractsGate(rootDir, { dir });
  if (!result.ok) {
    console.error(`wire-contracts-gate: FAILED (${result.findings.length} finding(s))`);
    for (const f of result.findings) {
      console.error(`  ${f.file} [${f.rule}] ${f.message}`);
    }
    process.exit(1);
  }
  console.log(`wire-contracts-gate: ok (${result.validatedCount} golden contract(s) validated)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
