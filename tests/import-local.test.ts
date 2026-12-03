import { describe, expect, it, vi } from "vitest";
import type { CanonicalWrite, PullTarget } from "../packages/connectors/src/providers/types.js";
import { LOCAL_PROVIDERS } from "../packages/connectors/src/providers/index.js";
import {
  applyPreparedTargets,
  applyWrites,
  buildSourceAuthHeaders,
  parseArgs,
  requireEnv,
  pullTarget,
} from "../scripts/import-local.js";

function write(id: string): CanonicalWrite {
  return {
    path: "/api/v1/work-items/import",
    externalId: id,
    body: { sourceSystem: "TEST", externalId: id },
  };
}

function target(overrides: Partial<PullTarget> = {}): PullTarget {
  return {
    method: "GET",
    path: "/records",
    extract: (json) => {
      if (typeof json !== "object" || json === null || !Array.isArray((json as { records?: unknown }).records)) {
        throw new Error("malformed records envelope");
      }
      return (json as { records: unknown[] }).records;
    },
    normalize: (record) => write(String(record)),
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("local provider import safety", () => {
  it("defaults to read-only and requires an explicit apply flag", () => {
    expect(parseArgs(["--provider", "anari-erp"])).toMatchObject({
      provider: "anari-erp",
      apply: false,
      help: false,
      maxPages: 100,
    });
    expect(parseArgs(["--provider", "anari-erp", "--dry-run"]).apply).toBe(false);
    expect(parseArgs(["--provider", "anari-erp", "--apply"]).apply).toBe(true);
  });

  it("uses the provider-specific ERP session cookie and default bearer auth elsewhere", () => {
    const erp = LOCAL_PROVIDERS["anari-erp"]!;
    const erpHeaders = buildSourceAuthHeaders(erp, "signed-session-value");
    expect(erpHeaders.Cookie).toBe("session=signed-session-value");
    expect(erpHeaders.Authorization).toBeUndefined();

    const pingcode = LOCAL_PROVIDERS.pingcode!;
    expect(buildSourceAuthHeaders(pingcode, "pingcode-token")).toMatchObject({
      Authorization: "Bearer pingcode-token",
      Accept: "application/json",
    });

    const finance = LOCAL_PROVIDERS["anari-finance"]!;
    expect(buildSourceAuthHeaders(finance, "anari_test_api_key")).toMatchObject({
      Authorization: "Bearer anari_test_api_key",
      Accept: "application/json",
    });
    expect(() => buildSourceAuthHeaders(finance, "ordinary-bearer")).toThrow(
      "must be an anari_ API key",
    );

    const crm = LOCAL_PROVIDERS["anari-crm"]!;
    const jwt = (claims: Record<string, unknown>) =>
      `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    const expiry = Math.floor(Date.now() / 1000) + 600;
    expect(buildSourceAuthHeaders(crm, jwt({ role: "owner", exp: expiry }))).toMatchObject({
      Authorization: expect.stringMatching(/^Bearer header\./),
      Accept: "application/json",
    });
    expect(() =>
      buildSourceAuthHeaders(crm, jwt({ role: "sales", exp: expiry })),
    ).toThrow("owner or admin role");

    expect(() => buildSourceAuthHeaders(erp, "session=already-prefixed")).toThrow(
      "raw signed session cookie value",
    );
    expect(() => buildSourceAuthHeaders(erp, "bad;cookie")).toThrow(
      "raw signed session cookie value",
    );
    expect(() => buildSourceAuthHeaders(erp, "line\nbreak")).toThrow(
      "raw signed session cookie value",
    );
    expect(() => buildSourceAuthHeaders(erp, "line\rbreak")).toThrow(
      "raw signed session cookie value",
    );
  });

  it("preserves opaque credential values including trailing slashes", () => {
    expect(requireEnv("SESSION", { SESSION: " signed-cookie/ " })).toBe(
      "signed-cookie/",
    );
    expect(() => requireEnv("SESSION", {})).toThrow("missing env SESSION");
  });

  it("rejects ambiguous or unsafe command-line combinations", () => {
    expect(() => parseArgs(["--provider", "x", "--apply", "--dry-run"])).toThrow(
      "--apply and --dry-run cannot be used together",
    );
    expect(() => parseArgs(["--provider", "x", "--max-pages", "0"])).toThrow(
      "--max-pages must be a positive integer",
    );
    expect(() => parseArgs(["--provider", "x", "--unknown"])).toThrow(
      "unknown argument",
    );
  });

  it("advances offset pagination by page size, never by one", async () => {
    const requested: number[] = [];
    const payloads = [
      { records: ["a", "b"], more: true },
      { records: ["c", "d"], more: true },
      { records: ["e"], more: false },
    ];
    const fetchImpl = vi.fn(async (input: URL) => {
      const url = new URL(String(input));
      requested.push(Number(url.searchParams.get("offset")));
      return jsonResponse(payloads[requested.length - 1]);
    }) as unknown as typeof fetch;

    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        pageParam: "offset",
        limitParam: "limit",
        paginationMode: "offset",
        pageSize: 2,
        hasMore: (body) => (body as { more: boolean }).more,
      }),
      headers: {},
      maxPages: 10,
      fetchImpl,
    });

    expect(requested).toEqual([0, 2, 4]);
    expect(result.complete).toBe(true);
    expect(result.pagesFetched).toBe(3);
    expect(result.recordsFetched).toBe(5);
    expect(result.writesPlanned).toBe(5);
  });

  it("blocks short offset pages that claim another page exists", async () => {
    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        pageParam: "offset",
        paginationMode: "offset",
        pageSize: 50,
        hasMore: () => true,
      }),
      headers: {},
      maxPages: 10,
      fetchImpl: vi.fn(async () => jsonResponse({ records: ["only-one"] })) as unknown as typeof fetch,
    });
    expect(result.pagesFetched).toBe(1);
    expect(result.recordsFetched).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(true);
  });

  it("supports zero-based page-index and one-based page pagination", async () => {
    const pageIndexes: number[] = [];
    const pageFetch = vi.fn(async (input: URL) => {
      const url = new URL(String(input));
      pageIndexes.push(Number(url.searchParams.get("page_index")));
      return jsonResponse({
        records: pageIndexes.length === 1 ? ["a", "b"] : ["c"],
      });
    }) as unknown as typeof fetch;

    await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        pageParam: "page_index",
        paginationMode: "page",
        pageStart: 0,
        pageSize: 2,
      }),
      headers: {},
      maxPages: 10,
      fetchImpl: pageFetch,
    });
    expect(pageIndexes).toEqual([0, 1]);

    const pages: number[] = [];
    const numberedFetch = vi.fn(async (input: URL) => {
      const url = new URL(String(input));
      pages.push(Number(url.searchParams.get("page")));
      return jsonResponse({ records: pages.length === 1 ? ["a", "b"] : ["c"] });
    }) as unknown as typeof fetch;
    await pullTarget({
      baseUrl: "https://source.example",
      target: target({ pageParam: "page", paginationMode: "page", pageSize: 2 }),
      headers: {},
      maxPages: 10,
      fetchImpl: numberedFetch,
    });
    expect(pages).toEqual([1, 2]);
  });

  it("requests an endpoint with no pagination exactly once", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ records: ["a"] })) as unknown as typeof fetch;
    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({ paginationMode: "none", pageSize: 500 }),
      headers: {},
      maxPages: 10,
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.complete).toBe(true);
  });

  it("marks a capped single-page response incomplete and blocks apply", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ records: ["a", "b"] })) as unknown as typeof fetch;
    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({ paginationMode: "none", limitParam: "limit", pageSize: 2 }),
      headers: {},
      maxPages: 10,
      fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(true);

    const destinationFetch = vi.fn() as unknown as typeof fetch;
    const applied = await applyWrites({
      writes: result.writes,
      apply: false,
      baseUrl: "https://nperform.example",
      token: "not-used",
      fetchImpl: destinationFetch,
    });
    expect(applied.written).toBe(0);
    expect(destinationFetch).not.toHaveBeenCalled();
  });

  it("follows opaque cursors and stops when the source omits the next cursor", async () => {
    const cursors: Array<string | null> = [];
    const payloads = [
      { records: ["a"], meta: { pagination: { next_cursor: "cursor-2" } } },
      { records: ["b"], meta: { pagination: { next_cursor: null } } },
    ];
    const fetchImpl = vi.fn(async (input: URL) => {
      const url = new URL(String(input));
      cursors.push(url.searchParams.get("cursor"));
      return jsonResponse(payloads[cursors.length - 1]);
    }) as unknown as typeof fetch;

    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        cursorParam: "cursor",
        paginationMode: "cursor",
        limitParam: "limit",
        pageSize: 1,
      }),
      headers: {},
      maxPages: 10,
      fetchImpl,
    });
    expect(cursors).toEqual([null, "cursor-2"]);
    expect(result.complete).toBe(true);
    expect(result.recordsFetched).toBe(2);
  });

  it("marks a cursor feed incomplete when the source promises more but omits its cursor", async () => {
    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        cursorParam: "cursor",
        paginationMode: "cursor",
        pageSize: 1,
        hasMore: (body) => (body as { more: boolean }).more,
      }),
      headers: {},
      maxPages: 10,
      fetchImpl: vi.fn(async () =>
        jsonResponse({ records: ["a"], more: true, next_cursor: null }),
      ) as unknown as typeof fetch,
    });
    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(true);
  });

  it("marks a cursor pagination max-pages cutoff incomplete", async () => {
    let calls = 0;
    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        cursorParam: "cursor",
        paginationMode: "cursor",
        pageSize: 1,
      }),
      headers: {},
      maxPages: 1,
      fetchImpl: vi.fn(async () => {
        calls += 1;
        return jsonResponse({
          records: ["a"],
          next_cursor: "next-page",
        });
      }) as unknown as typeof fetch,
    });
    expect(calls).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(true);
  });

  it("rejects contradictory cursor metadata when has_more=false but next_cursor is present", async () => {
    await expect(
      pullTarget({
        baseUrl: "https://source.example",
        target: target({
          cursorParam: "cursor",
          paginationMode: "cursor",
          pageSize: 1,
          hasMore: () => false,
        }),
        headers: {},
        maxPages: 10,
        fetchImpl: vi.fn(async () =>
          jsonResponse({ records: ["a"], next_cursor: "unexpected-next" }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("next_cursor while has_more=false");
  });

  it("fails closed when the source repeats an opaque cursor", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ records: ["a"], next_cursor: "same-cursor" }),
    ) as unknown as typeof fetch;
    await expect(
      pullTarget({
        baseUrl: "https://source.example",
        target: target({
          cursorParam: "cursor",
          paginationMode: "cursor",
          pageSize: 1,
        }),
        headers: {},
        maxPages: 10,
        fetchImpl,
      }),
    ).rejects.toThrow("source repeated a pagination cursor");
  });

  it("marks a max-page cutoff incomplete instead of silently accepting a partial plan", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ records: ["a", "b"], more: true }),
    ) as unknown as typeof fetch;
    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        pageParam: "page",
        paginationMode: "page",
        pageSize: 2,
        hasMore: (body) => (body as { more: boolean }).more,
      }),
      headers: {},
      maxPages: 1,
      fetchImpl,
    });
    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(true);
  });

  it("deduplicates identical target identities across pages", async () => {
    const requested: number[] = [];
    const fetchImpl = vi.fn(async (input: URL) => {
      const url = new URL(String(input));
      requested.push(Number(url.searchParams.get("offset")));
      return requested.length === 1
        ? jsonResponse({ records: ["same", "same"], more: true })
        : jsonResponse({ records: ["next"], more: false });
    }) as unknown as typeof fetch;

    const result = await pullTarget({
      baseUrl: "https://source.example",
      target: target({
        pageParam: "offset",
        paginationMode: "offset",
        pageSize: 2,
        hasMore: (body) => (body as { more: boolean }).more,
      }),
      headers: {},
      maxPages: 10,
      fetchImpl,
    });
    expect(result.writesPlanned).toBe(2);
    expect(result.duplicateWrites).toBe(1);
  });

  it("applies writes only with explicit apply mode and stops after the first failure", async () => {
    let destinationCalls = 0;
    const fetchImpl = vi.fn(async (_input: URL, init?: { method?: string }) => {
      destinationCalls += 1;
      expect(init?.method).toBe("POST");
      return jsonResponse({}, destinationCalls === 1 ? 201 : 503);
    }) as unknown as typeof fetch;

    const result = await applyWrites({
      writes: [write("one"), write("two"), write("three")],
      apply: true,
      baseUrl: "https://nperform.example",
      token: "test-token",
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ written: 1, failed: 1 });
    expect(result.errors[0]).toContain("two");
  });

  it("stops later target plans when an earlier parent target fails", async () => {
    let destinationCalls = 0;
    const result = await applyPreparedTargets({
      targets: [
        { writes: [write("parent-one"), write("parent-two")] },
        { writes: [write("child-one")] },
      ],
      apply: true,
      baseUrl: "https://nperform.example",
      token: "destination-secret",
      fetchImpl: vi.fn(async () => {
        destinationCalls += 1;
        return new Response(JSON.stringify({ error: "rejected" }), {
          status: destinationCalls === 1 ? 503 : 201,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });

    expect(destinationCalls).toBe(1);
    expect(result).toMatchObject({ written: 0, failed: 1 });
    expect(result.errors[0]).toContain("parent-one");
    expect(result.errors[0]).not.toContain("child-one");
  });

  it("does not follow HTTP redirects while using source or destination credentials", async () => {
    await expect(
      pullTarget({
        baseUrl: "https://source.example",
        target: target(),
        headers: { Authorization: "Bearer source-secret" },
        maxPages: 1,
        fetchImpl: vi.fn(async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://redirect.example/records" },
          }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("redirects are not followed for source credentials");

    let destinationCalls = 0;
    const result = await applyWrites({
      writes: [write("one"), write("two")],
      apply: true,
      baseUrl: "https://nperform.example",
      token: "destination-secret",
      fetchImpl: vi.fn(async () => {
        destinationCalls += 1;
        return new Response(null, {
          status: 307,
          headers: { location: "https://redirect.example/write" },
        });
      }) as unknown as typeof fetch,
    });
    expect(destinationCalls).toBe(1);
    expect(result).toMatchObject({ written: 0, failed: 1 });
    expect(result.errors[0]).toContain("redirects are not followed for destination credentials");
  });

  it("rejects apply mode without destination credentials", async () => {
    await expect(
      applyWrites({
        writes: [write("one")],
        apply: true,
        baseUrl: "https://nperform.example",
        token: undefined,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow("N_PERFORM_TOKEN is required with --apply");
  });

  it("rejects malformed source envelopes instead of treating them as empty pages", async () => {
    await expect(
      pullTarget({
        baseUrl: "https://source.example",
        target: target(),
        headers: {},
        maxPages: 1,
        fetchImpl: vi.fn(async () => jsonResponse({ error: "unauthorized" })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("malformed records envelope");
  });
});
