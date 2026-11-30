import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient } from "pg";

/**
 * A single tenant transaction shared across PgStore and PgPlatformStore.
 * The client may originate from the settlement-execution pool; callers must
 * not open a second connection while this context is active.
 */
export interface TenantTransactionContext {
  tenantId: string;
  client: PoolClient;
  failed: boolean;
  failure?: unknown;
}

const tenantTransactionStorage =
  new AsyncLocalStorage<TenantTransactionContext>();

export function getTenantTransactionContext():
  | TenantTransactionContext
  | undefined {
  return tenantTransactionStorage.getStore();
}

export function markTenantTransactionFailed(error: unknown): void {
  const context = tenantTransactionStorage.getStore();
  if (context && !context.failed) {
    context.failed = true;
    context.failure = error;
  }
}

export function assertTenantTransactionHealthy(
  context: TenantTransactionContext,
): void {
  if (context.failed) {
    throw context.failure;
  }
}

/**
 * Establish the tenant transaction context for the entire authorization and
 * business operation. Nested adapters must reuse this exact PoolClient.
 */
export async function runWithTenantTransactionContext<T>(
  tenantId: string,
  client: PoolClient,
  operation: (context: TenantTransactionContext) => Promise<T>,
): Promise<T> {
  const current = tenantTransactionStorage.getStore();
  if (current) {
    if (current.tenantId !== tenantId || current.client !== client) {
      const error = new Error("TENANT_TRANSACTION_CONTEXT_MISMATCH");
      if (!current.failed) {
        current.failed = true;
        current.failure = error;
      }
      throw error;
    }
    assertTenantTransactionHealthy(current);
    return operation(current);
  }

  const context: TenantTransactionContext = {
    tenantId,
    client,
    failed: false,
  };
  return tenantTransactionStorage.run(context, async () => {
    // node-postgres emits asynchronous client errors when a backend is
    // terminated or a socket drops. PoolClient is an EventEmitter; without
    // this listener the error becomes process-level unhandled even though the
    // transaction callback will also observe a rejected query.
    const onClientError = (error: Error) => {
      if (!context.failed) {
        context.failed = true;
        context.failure = error;
      }
    };
    // Tests and narrow adapters may supply a structural PoolClient mock
    // without EventEmitter methods. Real node-postgres PoolClients expose
    // both methods; use them when present without making mocks invalid.
    const eventClient = client as PoolClient & {
      on?: (event: "error", listener: (error: Error) => void) => unknown;
      removeListener?: (
        event: "error",
        listener: (error: Error) => void,
      ) => unknown;
    };
    const supportsClientErrors =
      typeof eventClient.on === "function" &&
      typeof eventClient.removeListener === "function";
    if (supportsClientErrors) {
      eventClient.on!("error", onClientError);
    }
    try {
      const result = await operation(context);
      assertTenantTransactionHealthy(context);
      return result;
    } finally {
      if (supportsClientErrors) {
        eventClient.removeListener!("error", onClientError);
      }
    }
  });
}
