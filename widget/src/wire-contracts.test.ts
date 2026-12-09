/**
 * Shared Golden Wire Contracts — widget consumer side.
 *
 * Loads the canonical fixtures in contracts/golden/ (also enforced by
 * scripts/gates/wire-contracts-gate.mjs and api/internal/contracts/golden_test.go)
 * and passes them through the real widget chat client so Go <-> widget drift fails CI.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ChatMessageResponse,
  type ChatSessionData,
  type WSMessage,
  connectWebSocket,
  createSession,
  loadSession,
  sendMessage,
} from "./chat";

interface GoldenCase {
  name: string;
  payload: Record<string, unknown>;
}

const GOLDEN_DIR = path.resolve(__dirname, "../../contracts/golden");

function loadCases(file: string, contract: string): GoldenCase[] {
  const doc = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, file), "utf8")) as {
    contract: string;
    cases: GoldenCase[];
  };
  expect(doc.contract).toBe(contract);
  expect(doc.cases.length).toBeGreaterThan(0);
  return doc.cases;
}

// Exhaustive key sets: `satisfies Record<keyof T, true>` makes the TS type and
// this list fail to compile (in an editor / tsc) if either side gains or loses a field.
const CHAT_SESSION_KEYS = {
  token: true,
  session_id: true,
  visitor_id: true,
  expires_at: true,
  returning: true,
  greeting: true,
} satisfies Record<keyof ChatSessionData, true>;
const CHAT_MESSAGE_RESPONSE_KEYS = { type: true, message: true, message_id: true } satisfies Record<
  keyof ChatMessageResponse,
  true
>;
const WS_MESSAGE_KEYS = { type: true, channel: true, payload: true } satisfies Record<
  keyof WSMessage,
  true
>;

function expectKnownKeys(obj: object, allowed: Record<string, true>, ctx: string): void {
  const unknown = Object.keys(obj).filter((k) => !(k in allowed));
  expect(unknown, `${ctx}: fields unknown to the TS consumer type`).toEqual([]);
}

function okJson(body: unknown) {
  return { ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve("") };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("golden wire contract: chat.session", () => {
  const cases = loadCases("chat-session.json", "chat.session");

  for (const c of cases) {
    it(`${c.name}: createSession returns it and loadSession restores it`, async () => {
      expectKnownKeys(c.payload, CHAT_SESSION_KEYS, c.name);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okJson(c.payload)));

      const session = await createSession("http://api.test", "embed", "fp");
      expect(session).toEqual(c.payload);
      // expires_at must be unix seconds: loadSession compares it against Date.now()/1000.
      expect(loadSession()).toEqual(c.payload);
    });
  }

  it("fails closed: key check rejects a field the TS type does not know", () => {
    expect(() =>
      expectKnownKeys({ ...cases[0]!.payload, org_id: "o" }, CHAT_SESSION_KEYS, "neg"),
    ).toThrow();
  });
});

describe("golden wire contract: chat.message-response", () => {
  const cases = loadCases("chat-message-response.json", "chat.message-response");

  for (const c of cases) {
    it(`${c.name}: sendMessage returns the exact response`, async () => {
      expectKnownKeys(c.payload, CHAT_MESSAGE_RESPONSE_KEYS, c.name);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(okJson(c.payload)));

      const res = await sendMessage("http://api.test", "token", "hello");
      expect(res).toEqual(c.payload);
      expect(["ai_response", "escalation"]).toContain(res.type);
    });
  }
});

describe("golden wire contract: ws.chat-frame", () => {
  const cases = loadCases("ws-chat-frame.json", "ws.chat-frame");

  for (const c of cases) {
    it(`${c.name}: connectWebSocket delivers the parsed frame to onMessage`, () => {
      expectKnownKeys(c.payload, WS_MESSAGE_KEYS, c.name);
      const sockets: Array<{ onmessage: ((e: { data: string }) => void) | null }> = [];
      class MockWS {
        onopen: (() => void) | null = null;
        onmessage: ((e: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          sockets.push(this);
        }
      }
      vi.stubGlobal("WebSocket", MockWS);

      const onMessage = vi.fn();
      connectWebSocket({ baseURL: "http://api.test", embedKey: "k", onMessage }, "token");
      expect(sockets).toHaveLength(1);
      sockets[0]!.onmessage?.({ data: JSON.stringify(c.payload) });

      expect(onMessage).toHaveBeenCalledTimes(1);
      const frame = onMessage.mock.calls[0]![0] as WSMessage;
      expect(frame).toEqual(c.payload);
      if (frame.type === "chat.message") {
        // widget.ts renders payload.body as the message text.
        expect(typeof frame.payload["body"]).toBe("string");
      }
    });
  }
});
