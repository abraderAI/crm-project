/**
 * Shared Golden Wire Contracts — web consumer side.
 *
 * Loads the canonical fixtures in contracts/golden/ (also enforced by
 * scripts/gates/wire-contracts-gate.mjs and api/internal/contracts/golden_test.go)
 * and passes them through the real web API client so Go <-> web drift fails CI.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ApiError, parseResponse } from "./api-client";
import type { PageInfo, PaginatedResponse, ProblemDetail, ProblemFieldError } from "./api-types";

interface GoldenCase {
  name: string;
  payload: Record<string, unknown>;
}

const GOLDEN_DIR = path.resolve(__dirname, "../../../contracts/golden");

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
const PROBLEM_DETAIL_KEYS = {
  type: true,
  title: true,
  status: true,
  detail: true,
  instance: true,
  errors: true,
} satisfies Record<keyof ProblemDetail, true>;
const PROBLEM_FIELD_ERROR_KEYS = { field: true, message: true } satisfies Record<
  keyof ProblemFieldError,
  true
>;
const PAGINATED_RESPONSE_KEYS = { data: true, page_info: true } satisfies Record<
  keyof PaginatedResponse<unknown>,
  true
>;
const PAGE_INFO_KEYS = { next_cursor: true, has_more: true } satisfies Record<keyof PageInfo, true>;

function expectKnownKeys(obj: object, allowed: Record<string, true>, ctx: string): void {
  const unknown = Object.keys(obj).filter((k) => !(k in allowed));
  expect(unknown, `${ctx}: fields unknown to the TS consumer type`).toEqual([]);
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("golden wire contract: rfc7807.problem-details", () => {
  const cases = loadCases("problem-details.json", "rfc7807.problem-details");

  for (const c of cases) {
    it(`${c.name}: parseResponse throws ApiError carrying the exact problem`, async () => {
      const problem = c.payload as unknown as ProblemDetail;
      expectKnownKeys(problem, PROBLEM_DETAIL_KEYS, c.name);
      for (const fe of problem.errors ?? []) {
        expectKnownKeys(fe, PROBLEM_FIELD_ERROR_KEYS, `${c.name}.errors[]`);
      }

      const err = await parseResponse(jsonResponse(problem, problem.status)).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(problem.status);
      expect(apiErr.problem).toEqual(problem);
      expect(apiErr.message).toBe(problem.detail ?? problem.title);
    });
  }

  it("fails closed: key check rejects a field the TS type does not know", () => {
    expect(() =>
      expectKnownKeys({ ...cases[0]!.payload, code: "x" }, PROBLEM_DETAIL_KEYS, "neg"),
    ).toThrow();
  });
});

describe("golden wire contract: api.list-response", () => {
  const cases = loadCases("list-response.json", "api.list-response");

  for (const c of cases) {
    it(`${c.name}: parseResponse yields a PaginatedResponse the UI can iterate`, async () => {
      expectKnownKeys(c.payload, PAGINATED_RESPONSE_KEYS, c.name);
      const pageInfo = c.payload["page_info"] as Record<string, unknown>;
      expectKnownKeys(pageInfo, PAGE_INFO_KEYS, `${c.name}.page_info`);

      const res = await parseResponse<PaginatedResponse<{ id: string }>>(
        jsonResponse(c.payload, 200),
      );
      expect(res).toEqual(c.payload);
      expect(Array.isArray(res.data)).toBe(true);
      expect(typeof res.page_info.has_more).toBe("boolean");
      expect(res.page_info.has_more).toBe(res.page_info.next_cursor !== undefined);
    });
  }

  it("fails closed: key check rejects an unknown page_info field", () => {
    expect(() => expectKnownKeys({ has_more: false, total: 3 }, PAGE_INFO_KEYS, "neg")).toThrow();
  });
});
