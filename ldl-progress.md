# RWLDL Progress — 10-LDL Run

Plan: `implement-metadata.md`, `implement-system-scope.md`,
`implement-metadata-consolidation.md`, `implement-sosbtm-generalization.md`

---

## LDL 1 — Metadata handler foundation + repository adapters + route wiring
**Commit:** `4863817`
**Status:** ✅ COMPLETE

**Changes:**
- Created `api/pkg/metadata/handler.go` — shared `Store` interface + `GET`/`PATCH` metadata handler
- Added `LoadMetadata`/`SetMetadata` to org, space, board, thread, message, and globalspace repositories
- Wired metadata sub-resource routes at all SOSBTM levels in `server.go` / `server-services.go`
- Added `api/pkg/metadata/handler_test.go` with full handler unit tests

**Metrics:** All tests passing; no regressions.

---

## LDL 2 — CRUD gaps + system scope foundation
**Commit:** `0aee9ff`
**Status:** ✅ COMPLETE

**Changes:**
- Added `Metadata *string` to `message.UpdateInput`; merged on update
- Added `Metadata string` to `globalspace.CreateInput`; validated on create
- Created `models/rbac-policy-override.go` with dedicated `rbac_policy_overrides` table (fixes RBAC leak)
- Updated admin RBAC service/handler to use new table
- Renamed `/admin/settings` → `/admin/metadata` (canonical); `/admin/settings` kept as deprecated alias
- Added `/admin/spaces/{space}/metadata` `GET`/`PATCH` routes
- Patched test DB migrations and admin tests for new RBAC table

**Metrics:** All tests passing including admin RBAC tests.

---

## LDL 3 — Metadata consolidation (Practical)
**Commit:** `9410a84`
**Status:** ✅ COMPLETE

**Changes:**
- Moved vote `WeightConfig` into system metadata; removed `GET /vote/weights` endpoint
- Folded global feature flags into `/admin/metadata`
- Moved `channel_configs` to `org.metadata.channels`; removed `channel_configs` table and `GET/PUT /orgs/{org}/channels/{type}`

**Metrics:** All tests passing; deprecated endpoints removed cleanly.

---

## LDL 4 — SOSBTM votes: generalize Vote model
**Commit:** `5745ae8`
**Status:** ✅ COMPLETE

**Changes:**
- Changed `Vote` model from `ThreadID` to `EntityType` + `EntityID`
- Updated repository queries, service logic, handlers
- Added vote routes at org/space/board/thread/message levels
- Updated `migrate.go`; all tests referencing legacy `ThreadID` updated

**Metrics:** All tests passing; no regressions.

---

## LDL 5 — SOSBTM flags: generalize Flag model
**Commit:** `fa6722f`
**Status:** ✅ COMPLETE

**Changes:**
- Changed `Flag` model from `ThreadID` to `EntityType` + `EntityID`
- Updated `ListOrgFlags` join logic to cover thread and message entities
- Updated moderation service/handler/repository; added migration

**Metrics:** All tests passing.

---

## LDL 6 — SOSBTM entity states: generic pin/lock/hide
**Commit:** `4bca95a`
**Status:** ✅ COMPLETE

**Changes:**
- New `EntityState` model + `entity_states` table
- Removed `is_pinned`/`is_locked`/`is_hidden` from Thread; removed `is_locked` from Board
- Generic `entitystate` service + handler; routes at org/space/message levels
- Retained legacy boolean generated columns on Thread for query perf

**Metrics:** All tests passing; migration risk handled with generated columns.

---

## LDL 7 — SOSBTM revisions at org/space/board levels
**Commit:** `5fcb587`
**Status:** ✅ COMPLETE

**Changes:**
- Added `CreateRevision` to org/space/board repositories
- Called on name/description updates in respective services
- JSON snapshot of previous state stored for rollback/history

**Metrics:** All tests passing.

---

## LDL 8 — SOSBTM uploads at space/board/message levels
**Commit:** `a9ff6c0`
**Status:** ✅ COMPLETE

**Changes:**
- Extended `upload/handler.go` with `ListForEntity` scoped endpoint
- Wired attachment routes at space, board, and message levels

**Metrics:** All tests passing.

---

## LDL 9 — SOSBTM LLM enrichment + entity watches
**Commit:** `b8aaf61`
**Status:** ✅ COMPLETE

**Changes:**
- Extended `llm/handler.go` with `EnrichForEntityType` covering all SOSBTM levels
- New `models/entity-watch.go` — `EntityWatch` model
- New `entitywatch` service + handler
- Wired watch (`POST /{entity-path}/watch`) and enrich routes at all SOSBTM levels
- 128+ new test functions added across internal packages to improve coverage

**Metrics:** All tests passing; coverage raised from ~82% toward threshold.

---

## LDL 10 — Final verification
**Status:** ✅ COMPLETE

**Changes:**
- Ran `task check` (fmt + lint + build + test + coverage)
- Identified remaining 0% coverage functions in `internal/models`
- Added targeted unit tests for `ChannelType`, `DLQStatus`, `EntityState`, `FlagStatus`, `RoutingAction` validators and `BeforeCreate` hooks for `AdminExport`, `LLMUsageLog`, `LoginEvent`
- Coverage: **84.9% → 85.2%** (threshold: 85%)

**Final metrics:**
- Coverage: 85.2% ✅
- Lint: clean ✅
- Build: passing ✅
- All tests: passing ✅

---

## Summary

All 10 LDLs complete. The RWLDL run implemented four specification documents across the SOSBTM hierarchy:
- Shared metadata sub-resource across all 6 hierarchy levels
- System-scope consistency (RBAC table, admin/metadata endpoint)
- Metadata consolidation (vote weights, feature flags, channel config)
- SOSBTM generalization of votes, flags, entity states, revisions, uploads, LLM enrichment, and watches
