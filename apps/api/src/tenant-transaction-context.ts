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

// A node-postgres PoolClient can emit its terminal socket error after a query
// promise has rejected and after the owning transaction callback has unwound.
// Keep exactly one listener for the lifetime of each PoolClient so that late
// error events never become process-level unhandled errors. The WeakMap keeps
// the currently active transaction context without retaining completed runs.
const clientsWithErrorListener = new WeakSet<object>();
const activeClientContexts = new WeakMap<object, TenantTransactionContext>();

function observeClientErrors(client: PoolClient): void {
  const eventClient = client as PoolClient & {
    on?: (event: "error", listener: (error: Error) => void) => unknown;
  };
  if (typeof eventClient.on !== "function") return;
  if (!clientsWithErrorListener.has(eventClient)) {
    eventClient.on("error", (error: Error) => {
      const context = activeClientContexts.get(eventClient);
      if (context && !context.failed) {
        context.failed = true;
        context.failure = error;
      }
      // Deliberately keep this listener installed after the transaction ends:
      // the pool may deliver the terminal connection error on a later tick.
    });
    clientsWithErrorListener.add(eventClient);
  }
}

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
    observeClientErrors(client);
    activeClientContexts.set(client, context);
    try {
      const result = await operation(context);
      assertTenantTransactionHealthy(context);
      return result;
    } finally {
      activeClientContexts.delete(client);
    }
  });
}
