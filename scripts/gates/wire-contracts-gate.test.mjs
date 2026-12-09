import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CHAT_MESSAGE_RESPONSE_TYPES,
  REGISTERED_CONTRACTS,
  WS_CHAT_FRAME_PAYLOAD_KEYS,
  runWireContractsGate,
  validateGoldenContractDocument,
} from "./wire-contracts-gate.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Build a single-case contract document. */
function doc(contract, payload, extra = {}) {
  return JSON.stringify({ contract, version: 1, cases: [{ name: "case", payload }], ...extra });
}

/** Assert the document is valid. */
function assertValid(contract, payload) {
  assert.deepEqual(validateGoldenContractDocument("contracts/golden/x.json", doc(contract, payload)), []);
}

/** Assert the document fails with a schema violation whose message matches `re`. */
function assertViolation(contract, payload, re) {
  const findings = validateGoldenContractDocument("contracts/golden/x.json", doc(contract, payload));
  assert.ok(findings.length > 0, `expected findings for ${JSON.stringify(payload)}`);
  assert.ok(
    findings.some((f) => f.rule === "schema-violation" && re.test(f.message)),
    `expected a schema-violation matching ${re}, got ${JSON.stringify(findings)}`,
  );
}

const PROBLEM = { type: "https://httpstatuses.com/404", title: "Not Found", status: 404 };
const LIST = { data: [{ id: "a" }], page_info: { next_cursor: "abc", has_more: true } };
const SESSION = {
  token: "t",
  session_id: "s",
  visitor_id: "v",
  expires_at: 4102444800,
  returning: false,
  greeting: "hi",
};
const MESSAGE = { type: "ai_response", message: "hello", message_id: "m1" };
const FRAME = {
  type: "chat.message",
  channel: "chat:s1",
  payload: { message_id: "m1", body: "hi", author: "ai", type: "ai_response" },
};
const ESCALATED = {
  type: "chat.escalated",
  channel: "escalation:o1",
  payload: { session_id: "s1", org_id: "o1", thread_id: "t1", visitor_id: "v1" },
};

describe("wire-contracts-gate", () => {
  it("passes the repository's real contracts/golden fixtures and covers every registered contract", () => {
    const result = runWireContractsGate(REPO_ROOT);
    assert.deepEqual(result.findings, []);
    assert.equal(result.ok, true);
    const declared = fs
      .readdirSync(path.join(REPO_ROOT, "contracts/golden"))
      .filter((n) => n.endsWith(".json"))
      .map((n) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "contracts/golden", n), "utf8")).contract)
      .sort();
    assert.deepEqual(declared, [...REGISTERED_CONTRACTS].sort());
  });

  it("rfc7807.problem-details: accepts canonical, detail-omitted and field-error problems", () => {
    assertValid("rfc7807.problem-details", PROBLEM);
    assertValid("rfc7807.problem-details", { ...PROBLEM, detail: "missing", instance: "/v1/x" });
    assertValid("rfc7807.problem-details", {
      ...PROBLEM,
      status: 400,
      title: "Bad Request",
      errors: [{ field: "user_id", message: "must not be empty" }],
    });
  });

  it("rfc7807.problem-details: fails closed on drift", () => {
    const c = "rfc7807.problem-details";
    assertViolation(c, "nope", /must be a JSON object/);
    assertViolation(c, { ...PROBLEM, code: "x" }, /unexpected field 'code'/);
    assertViolation(c, { ...PROBLEM, type: "" }, /'type' must be a non-empty string/);
    assertViolation(c, { ...PROBLEM, title: 1 }, /'title' must be a non-empty string/);
    assertViolation(c, { ...PROBLEM, status: 200 }, /'status' must be an HTTP error integer/);
    assertViolation(c, { ...PROBLEM, status: "404" }, /'status' must be an HTTP error integer/);
    assertViolation(c, { ...PROBLEM, detail: "" }, /'detail' must be a non-empty string when present/);
    assertViolation(c, { ...PROBLEM, instance: 5 }, /'instance' must be a non-empty string/);
    assertViolation(c, { ...PROBLEM, errors: [] }, /'errors' must be a non-empty array/);
    assertViolation(c, { ...PROBLEM, errors: {} }, /'errors' must be a non-empty array/);
    assertViolation(c, { ...PROBLEM, errors: ["x"] }, /errors\[0\] must be a JSON object/);
    assertViolation(
      c,
      { ...PROBLEM, errors: [{ field: "a", message: "b", code: "c" }] },
      /errors\[0\] has unexpected field 'code'/,
    );
    assertViolation(
      c,
      { ...PROBLEM, errors: [{ field: " ", message: "b" }] },
      /errors\[0\] must have non-empty string 'field' and 'message'/,
    );
  });

  it("api.list-response: accepts first, last and empty pages", () => {
    assertValid("api.list-response", LIST);
    assertValid("api.list-response", { data: [{ id: "a" }], page_info: { has_more: false } });
    assertValid("api.list-response", { data: [], page_info: { has_more: false } });
  });

  it("api.list-response: fails closed on drift", () => {
    const c = "api.list-response";
    assertViolation(c, [], /must be a JSON object/);
    assertViolation(c, { ...LIST, total: 3 }, /unexpected field 'total'/);
    assertViolation(c, { ...LIST, data: null }, /'data' must be an array/);
    assertViolation(c, { ...LIST, data: [1] }, /data\[0\] must be a JSON object/);
    assertViolation(c, { ...LIST, page_info: null }, /'page_info' must be a JSON object/);
    assertViolation(
      c,
      { ...LIST, page_info: { has_more: false, cursor: "x" } },
      /page_info: unexpected field 'cursor'/,
    );
    assertViolation(c, { ...LIST, page_info: { has_more: "yes" } }, /'page_info.has_more' must be a boolean/);
    assertViolation(
      c,
      { ...LIST, page_info: { has_more: true, next_cursor: "" } },
      /'page_info.next_cursor' must be a non-empty string/,
    );
    assertViolation(
      c,
      { ...LIST, page_info: { has_more: true } },
      /'page_info.next_cursor' is required when has_more is true/,
    );
    assertViolation(
      c,
      { ...LIST, page_info: { has_more: false, next_cursor: "abc" } },
      /must be omitted when has_more is false/,
    );
  });

  it("chat.session: accepts new and returning sessions", () => {
    assertValid("chat.session", SESSION);
    const { greeting: _omit, ...returning } = SESSION;
    assertValid("chat.session", { ...returning, returning: true });
  });

  it("chat.session: fails closed on drift", () => {
    const c = "chat.session";
    assertViolation(c, null, /must be a JSON object/);
    assertViolation(c, { ...SESSION, embed_key: "k" }, /unexpected field 'embed_key'/);
    assertViolation(c, { ...SESSION, token: "" }, /'token' must be a non-empty string/);
    assertViolation(c, { ...SESSION, session_id: 1 }, /'session_id' must be a non-empty string/);
    const { visitor_id: _v, ...noVisitor } = SESSION;
    assertViolation(c, noVisitor, /'visitor_id' must be a non-empty string/);
    assertViolation(c, { ...SESSION, expires_at: "2100" }, /'expires_at' must be a positive integer/);
    assertViolation(c, { ...SESSION, expires_at: 0 }, /'expires_at' must be a positive integer/);
    assertViolation(c, { ...SESSION, expires_at: 4102444800000 }, /unix seconds, not milliseconds/);
    assertViolation(c, { ...SESSION, returning: "false" }, /'returning' must be a boolean/);
    assertViolation(c, { ...SESSION, greeting: "" }, /'greeting' must be a non-empty string when present/);
  });

  it("chat.message-response: accepts ai_response and escalation", () => {
    assertValid("chat.message-response", MESSAGE);
    assertValid("chat.message-response", { type: "escalation", message: "Connecting..." });
  });

  it("chat.message-response: fails closed on drift", () => {
    const c = "chat.message-response";
    assertViolation(c, "x", /must be a JSON object/);
    assertViolation(c, { ...MESSAGE, author: "ai" }, /unexpected field 'author'/);
    assertViolation(c, { ...MESSAGE, type: "ai" }, /'type' must be one of ai_response, escalation/);
    assertViolation(c, { ...MESSAGE, message: "" }, /'message' must be a non-empty string/);
    assertViolation(c, { ...MESSAGE, message_id: "" }, /'message_id' must be a non-empty string/);
    assertViolation(c, { type: "ai_response", message: "hi" }, /'ai_response' must carry 'message_id'/);
  });

  it("ws.chat-frame: accepts chat.message and chat.escalated frames", () => {
    assertValid("ws.chat-frame", FRAME);
    assertValid("ws.chat-frame", ESCALATED);
  });

  it("ws.chat-frame: fails closed on drift", () => {
    const c = "ws.chat-frame";
    assertViolation(c, 1, /must be a JSON object/);
    assertViolation(c, { ...FRAME, ts: 1 }, /unexpected field 'ts'/);
    assertViolation(c, { ...FRAME, type: "chat.typing" }, /'type' must be one of chat.message, chat.escalated/);
    assertViolation(c, { ...FRAME, channel: "" }, /'channel' must be a non-empty string/);
    assertViolation(c, { ...FRAME, channel: "thread:1" }, /'chat:<session_id>' channel/);
    assertViolation(c, { ...ESCALATED, channel: "chat:1" }, /'escalation:<org_id>' channel/);
    assertViolation(c, { ...FRAME, payload: null }, /'payload' must be a JSON object/);
    assertViolation(
      c,
      { ...FRAME, payload: { ...FRAME.payload, extra: "x" } },
      /payload: unexpected field 'extra'/,
    );
    assertViolation(c, { ...FRAME, payload: { ...FRAME.payload, body: "" } }, /'payload.body' must be a non-empty string/);
    const { thread_id: _t, ...noThread } = ESCALATED.payload;
    assertViolation(c, { ...ESCALATED, payload: noThread }, /'payload.thread_id' must be a non-empty string/);
  });

  it("keeps CHAT_MESSAGE_RESPONSE_TYPES synced with widget/src/chat.ts and the Go producer", () => {
    const widget = fs.readFileSync(path.join(REPO_ROOT, "widget/src/chat.ts"), "utf8");
    const union = widget.match(/export interface ChatMessageResponse \{[^}]*type:\s*([^;]+);/);
    assert.ok(union, "ChatMessageResponse.type union not found in widget/src/chat.ts");
    const tsTypes = [...union[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(tsTypes, [...CHAT_MESSAGE_RESPONSE_TYPES].sort());

    const goDir = path.join(REPO_ROOT, "api/internal/channel/chat");
    const goSrc = fs
      .readdirSync(goDir)
      .filter((n) => n.endsWith(".go") && !n.endsWith("_test.go"))
      .map((n) => fs.readFileSync(path.join(goDir, n), "utf8"))
      .join("\n");
    const goTypes = new Set(
      [...goSrc.matchAll(/&ChatMessageResponse\{\s*Type:\s*"([^"]+)"/g)].map((m) => m[1]),
    );
    assert.deepEqual([...goTypes].sort(), [...CHAT_MESSAGE_RESPONSE_TYPES].sort());
  });

  it("keeps WS_CHAT_FRAME_PAYLOAD_KEYS synced with frame types the widget consumes", () => {
    const widget = fs.readFileSync(path.join(REPO_ROOT, "widget/src/widget.ts"), "utf8");
    const consumed = new Set([...widget.matchAll(/msg\.type === "([^"]+)"/g)].map((m) => m[1]));
    assert.deepEqual([...consumed].sort(), [...WS_CHAT_FRAME_PAYLOAD_KEYS.keys()].sort());
  });

  it("fails closed on malformed JSON, unknown contracts and envelope/case shape errors", () => {
    assert.equal(validateGoldenContractDocument("a.json", "{bad")[0].rule, "invalid-json");
    assert.equal(validateGoldenContractDocument("a.json", "[]")[0].rule, "invalid-envelope");
    assert.equal(
      validateGoldenContractDocument("b.json", JSON.stringify({ contract: "nope.v9", version: 1, cases: [] }))[0]
        .rule,
      "unknown-contract",
    );
    assert.equal(
      validateGoldenContractDocument("c.json", doc("chat.session", SESSION, { extraTop: true }))[0].rule,
      "invalid-envelope",
    );
    assert.equal(
      validateGoldenContractDocument("d.json", doc("chat.session", SESSION, { version: 0 }))[0].rule,
      "invalid-version",
    );
    assert.equal(
      validateGoldenContractDocument("e.json", JSON.stringify({ contract: "chat.session", version: 1, cases: [] }))[0]
        .rule,
      "empty-cases",
    );
    const badCases = (cases) =>
      validateGoldenContractDocument("f.json", JSON.stringify({ contract: "chat.session", version: 1, cases }));
    assert.equal(badCases(["x"])[0].rule, "invalid-case");
    assert.equal(badCases([{ name: "a", payload: SESSION, extra: 1 }])[0].rule, "invalid-case");
    assert.equal(badCases([{ name: " ", payload: SESSION }])[0].rule, "invalid-case");
    assert.equal(
      badCases([
        { name: "a", payload: SESSION },
        { name: "a", payload: SESSION },
      ])[0].rule,
      "duplicate-case-name",
    );
  });

  it("fails closed when contracts/golden is missing or empty", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gate-wire-"));
    try {
      assert.equal(runWireContractsGate(tmp).findings[0].rule, "missing-contracts-dir");
      fs.mkdirSync(path.join(tmp, "contracts/golden"), { recursive: true });
      assert.equal(runWireContractsGate(tmp).findings[0].rule, "empty-contracts-dir");
      fs.writeFileSync(path.join(tmp, "contracts/golden/bad.json"), "{bad");
      const result = runWireContractsGate(tmp);
      assert.equal(result.ok, false);
      assert.equal(result.findings[0].rule, "invalid-json");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// Shared engine part (identical in every repo): listing, confinement, and counting.
describe("wire-contracts-gate shared engine (SLizard round 2)", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const realDir = path.join(repoRoot, "contracts/golden");
  const sample = fs
    .readdirSync(realDir)
    .filter((n) => n.endsWith(".json"))
    .sort()[0];
  // Repos that require every registered contract accept this opt-out; others ignore it.
  const opts = { requireAllContracts: false };
  const withTmpDir = (prefix, fn) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
      return fn(tmp);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  const withRepo = (fn) =>
    withTmpDir("wire-engine-", (tmp) => {
      fs.mkdirSync(path.join(tmp, "contracts/golden"), { recursive: true });
      return fn(tmp, path.join(tmp, "contracts/golden"));
    });
  const rules = (res) => res.findings.map((f) => f.rule).sort();

  it("counts only contracts that validate, while checking every file read", () => {
    withRepo((tmp, dir) => {
      fs.copyFileSync(path.join(realDir, sample), path.join(dir, sample));
      const good = runWireContractsGate(tmp, opts);
      assert.equal(good.ok, true, JSON.stringify(good.findings));
      assert.equal(good.validatedCount, 1);
      assert.equal(good.checkedCount, 1);

      fs.writeFileSync(path.join(dir, "zz-broken.json"), "{ not json");
      const bad = runWireContractsGate(tmp, opts);
      assert.equal(bad.ok, false);
      assert.equal(bad.validatedCount, 1);
      assert.equal(bad.checkedCount, 2);
    });
  });

  it("follows in-root contract symlinks and fails closed on dangling, escaping, or non-file .json entries", () => {
    withTmpDir("wire-engine-out-", (outside) => {
      fs.copyFileSync(path.join(realDir, sample), path.join(outside, "escaped.json"));
      withRepo((tmp, dir) => {
        fs.mkdirSync(path.join(tmp, "shared"));
        fs.copyFileSync(path.join(realDir, sample), path.join(tmp, "shared", sample));
        fs.symlinkSync(path.join(tmp, "shared", sample), path.join(dir, sample));
        const linked = runWireContractsGate(tmp, opts);
        assert.equal(linked.ok, true, JSON.stringify(linked.findings));
        assert.equal(linked.validatedCount, 1);

        fs.symlinkSync(path.join(outside, "escaped.json"), path.join(dir, "escaped.json"));
        fs.symlinkSync(path.join(tmp, "missing.json"), path.join(dir, "dangling.json"));
        fs.mkdirSync(path.join(dir, "folder.json"));
        const bad = runWireContractsGate(tmp, opts);
        assert.equal(bad.ok, false);
        assert.deepEqual(rules(bad), ["broken-symlink", "not-a-file", "symlink-escape"]);
        assert.equal(bad.validatedCount, 1);

        // Only unlistable entries: still empty, with the entry findings kept.
        fs.rmSync(path.join(dir, sample));
        assert.deepEqual(rules(runWireContractsGate(tmp, opts)), [
          "broken-symlink",
          "empty-contracts-dir",
          "not-a-file",
          "symlink-escape",
        ]);
      });
    });
  });

  it("refuses a contracts directory outside the repository root, lexically or through a symlink", () => {
    withTmpDir("wire-engine-out-", (outside) => {
      fs.copyFileSync(path.join(realDir, sample), path.join(outside, sample));
      withRepo((tmp, dir) => {
        fs.copyFileSync(path.join(realDir, sample), path.join(dir, sample));
        assert.deepEqual(rules(runWireContractsGate(tmp, { ...opts, dir: "../elsewhere" })), ["unsafe-contracts-dir"]);
        assert.deepEqual(rules(runWireContractsGate(tmp, { ...opts, dir: outside })), ["unsafe-contracts-dir"]);
        fs.symlinkSync(outside, path.join(tmp, "contracts/linked"));
        assert.deepEqual(rules(runWireContractsGate(tmp, { ...opts, dir: "contracts/linked" })), [
          "unsafe-contracts-dir",
        ]);
        // Negative: an in-root directory (also given as ./-prefixed) passes.
        assert.equal(runWireContractsGate(tmp, { ...opts, dir: "./contracts/golden" }).ok, true);
        assert.equal(runWireContractsGate(tmp, opts).ok, true);
      });
    });
  });
});
