import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { PgPlatformStoreBase } from "../adapters/postgres/base.postgres.js";
import { PgStoreBase } from "../pg-store/base.js";

class TransactionHarness extends PgPlatformStoreBase {
  runTenant<T>(
    tenantId: string,
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.transactionFor(tenantId, operation);
  }

  runPlatform<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.transaction(operation);
  }
}

class IncentiveTransactionHarness extends PgStoreBase {
  run<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.tx(operation);
  }
}


function setup(options?: { rollbackError?: Error }) {
  const statements: string[] = [];
  const release = vi.fn();
  const query = vi.fn(async (sql: string) => {
    statements.push(sql);
    if (sql === "ROLLBACK" && options?.rollbackError) {
      throw options.rollbackError;
    }
    return { rows: [] };
  });
  const client = { query, release } as unknown as PoolClient;
  const pool = {
    connect: vi.fn(async () => client),
  } as unknown as Pool;
  return {
    store: new TransactionHarness(pool),
    statements,
    query,
    release,
  };
}

describe("PgPlatformStoreBase transaction boundaries", () => {
  it("sets tenant RLS context locally and commits on success", async () => {
    const { store, statements, release } = setup();

    await expect(
      store.runTenant("tenant-a", async (client) => {
        await client.query("SELECT current_setting('app.tenant_id', true)");
        return "committed";
      }),
    ).resolves.toBe("committed");

    expect(statements[0]).toBe("BEGIN");
    expect(statements[1]).toContain("set_config('app.tenant_id', $1, true)");
    expect(statements[2]).toContain("current_setting('app.tenant_id'");
    expect(statements[3]).toBe("COMMIT");
    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it("rolls back a failed tenant transaction and returns a healthy client", async () => {
    const { store, statements, release } = setup();
    const failure = new Error("domain write failed");

    await expect(
      store.runTenant("tenant-a", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(statements).toEqual([
      "BEGIN",
      "SELECT set_config('app.tenant_id', $1, true)",
      "ROLLBACK",
    ]);
    expect(release).toHaveBeenCalledWith(undefined);
  });

  it("discards a client when rollback itself fails without masking the original error", async () => {
    const rollbackFailure = new Error("connection is broken");
    const { store, statements, release } = setup({ rollbackError: rollbackFailure });
    const originalFailure = new Error("write failed");

    await expect(
      store.runTenant("tenant-a", async () => {
        throw originalFailure;
      }),
    ).rejects.toBe(originalFailure);

    expect(statements.at(-1)).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledWith(rollbackFailure);
  });

  it("reuses the authorization client across PgPlatformStore and PgStore pools", async () => {
    const { store } = setup();
    const forbiddenBusinessConnect = vi.fn(async () => {
      throw new Error("nested adapter must not acquire a second connection");
    });
    const businessPool = {
      connect: forbiddenBusinessConnect,
    } as unknown as Pool;
    const incentiveStore = new IncentiveTransactionHarness(
      businessPool,
      "tenant-a",
    );

    await store.runTenant("tenant-a", async (authorizationClient) => {
      const result = await incentiveStore.run(async (businessClient) => {
        expect(businessClient).toBe(authorizationClient);
        return "same-client";
      });
      expect(result).toBe("same-client");
    });

    expect(forbiddenBusinessConnect).not.toHaveBeenCalled();
  });

  it("rolls back the outer transaction when a nested adapter failure is swallowed", async () => {
    const { store, statements } = setup();
    const forbiddenBusinessConnect = vi.fn(async () => {
      throw new Error("nested adapter must reuse the transaction client");
    });
    const incentiveStore = new IncentiveTransactionHarness(
      { connect: forbiddenBusinessConnect } as unknown as Pool,
      "tenant-a",
    );
    const nestedFailure = new Error("nested write failed");

    await expect(
      store.runTenant("tenant-a", async () => {
        try {
          await incentiveStore.run(async () => {
            throw nestedFailure;
          });
        } catch {
          // A route must not be able to swallow a failed query and commit GO.
        }
        return "route-caught-error";
      }),
    ).rejects.toBe(nestedFailure);

    expect(forbiddenBusinessConnect).not.toHaveBeenCalled();
    expect(statements.at(-1)).toBe("ROLLBACK");
  });

  it("fails closed on cross-tenant nesting and platform elevation inside a tenant transaction", async () => {
    const { store, statements } = setup();
    const businessConnect = vi.fn(async () => {
      throw new Error("cross-tenant transaction must not connect");
    });
    const otherTenantStore = new IncentiveTransactionHarness(
      { connect: businessConnect } as unknown as Pool,
      "tenant-b",
    );

    await expect(
      store.runTenant("tenant-a", async () => {
        try {
          await otherTenantStore.run(async () => undefined);
        } catch {
          // A caller cannot convert a scope violation into a committed result.
        }
        return "swallowed";
      }),
    ).rejects.toThrow("TENANT_TRANSACTION_CONTEXT_MISMATCH");

    const second = setup();
    await expect(
      second.store.runTenant("tenant-a", async () => {
        try {
          await second.store.runPlatform(async () => undefined);
        } catch {
          // Privilege escalation must poison the tenant transaction.
        }
        return "swallowed";
      }),
    ).rejects.toThrow(
      "PLATFORM_ELEVATION_NOT_ALLOWED_IN_TENANT_TRANSACTION",
    );
    expect(businessConnect).not.toHaveBeenCalled();
    expect(statements.at(-1)).toBe("ROLLBACK");
  });

  it("uses transaction-local platform elevation only for platform transactions", async () => {
    const { store, statements, release } = setup();

    await store.runPlatform(async (client) => {
      await client.query("SELECT 1");
    });

    expect(statements[0]).toBe("BEGIN");
    expect(statements[1]).toContain(
      "set_config('app.platform_admin', 'on', true)",
    );
    expect(statements.at(-1)).toBe("COMMIT");
    expect(release).toHaveBeenCalledWith(undefined);
  });
});
