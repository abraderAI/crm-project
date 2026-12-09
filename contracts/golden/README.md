# Shared Golden Wire Contracts (`contracts/golden/`)

Canonical JSON wire fixtures for the payloads that cross the Go API (`api/`) ↔ TS consumer (`web/`, `widget/`) boundary. The same fixtures are validated on every side so wire schemas never drift — with zero codegen or third-party dependencies:

- **Gate (Node):** `scripts/gates/wire-contracts-gate.mjs` (self-tests in `scripts/gates/wire-contracts-gate.test.mjs`)
- **Producer (Go):** `api/internal/contracts/golden_test.go` decodes every case with `DisallowUnknownFields` into the real Go structs and requires a lossless re-encode; problem-details cases are also compared to the real `apierrors` helper output.
- **Consumers (TS):** `web/src/lib/wire-contracts.test.ts` and `widget/src/wire-contracts.test.ts` pass every case through the real client functions with exhaustive key checks.

## Contracts

| File | Contract ID | Go producer | TS consumer |
|---|---|---|---|
| [`problem-details.json`](problem-details.json) | `rfc7807.problem-details` | `api/pkg/errors/errors.go` (`ProblemDetail`, `FieldError`, `NotFound`/`Unauthorized`/`ValidationError`/…) | `web/src/lib/api-types.ts` (`ProblemDetail`), `web/src/lib/api-client.ts` (`parseResponse`, `ApiError`) |
| [`list-response.json`](list-response.json) | `api.list-response` | `api/pkg/response/response.go` (`ListResponse`), `api/pkg/pagination/pagination.go` (`PageInfo`) | `web/src/lib/api-types.ts` (`PaginatedResponse`, `PageInfo`), `web/src/lib/api-client.ts` (`serverFetchPaginated`) |
| [`chat-session.json`](chat-session.json) | `chat.session` | `api/internal/channel/chat/service.go` (`CreateSessionOutput`), `handler.go` (`POST /v1/chat/session`) | `widget/src/chat.ts` (`ChatSessionData`, `createSession`, `loadSession`) |
| [`chat-message-response.json`](chat-message-response.json) | `chat.message-response` | `api/internal/channel/chat/service.go` (`ChatMessageResponse`), `handler.go` (`POST /v1/chat/message`) | `widget/src/chat.ts` (`ChatMessageResponse`, `sendMessage`) |
| [`ws-chat-frame.json`](ws-chat-frame.json) | `ws.chat-frame` | `api/internal/websocket/hub.go` (`BroadcastMessage`), frames built in `api/internal/channel/chat/service.go` (`chat.message`) and `service-lead.go` (`chat.escalated`) | `widget/src/chat.ts` (`WSMessage`, `connectWebSocket`), `widget/src/widget.ts` (`onMessage`) |

`list-response.json` pins the envelope only; `data[]` element shapes are per-endpoint and not covered.

## Adding or Changing a Contract

1. Add or update `contracts/golden/<name>.json` with exactly `contract`, `version`, and non-empty `cases` of `{ name, payload }`. Include the canonical case plus edge cases (optional `omitempty` fields absent, error variants).
2. Register its validator in `scripts/gates/wire-contracts-gate.mjs` with positive and negative tests in `scripts/gates/wire-contracts-gate.test.mjs`.
3. Add the matching Go validator to `api/internal/contracts/golden_test.go` (strict decode + round-trip into the real struct).
4. Add a consumer test in `web/src/lib/wire-contracts.test.ts` or `widget/src/wire-contracts.test.ts` that runs the cases through the real client code.
5. Run `task gates:wire-contracts`, `task web:test`, and `task widget:test`.
