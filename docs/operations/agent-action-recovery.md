# Agent Action Outcome Recovery

Date: 2026-12-02

## Purpose

A tool call crosses the process/database boundary. A tool may commit a business
write and the worker may crash before persisting the success receipt. An exception
or timeout therefore does **not** prove that the business write did not happen.

The runtime does not claim distributed exactly-once execution. It records intent
before a tool call and fails closed when the outcome is ambiguous.

## Runtime rules

1. Persist task state as `RUNNING` before observing or executing.
2. Persist tool invocation as `PENDING` (input hash and stable action key) before
   calling the tool.
3. Persist tool result as `EXECUTED`, `FAILED` or `REJECTED`.
4. Only expired leases and stale orphaned `RUNNING` tasks are recovered.\n   `WAITING_APPROVAL` is a normal human-wait state and must never be recovered\n   merely because the task is old. An expired task with no non-rejected invocation\n   may return to `QUEUED`.
   An interrupted approval with no invocation returns to `WAITING_APPROVAL` and
   needs a fresh approval.
5. A task with any non-`REJECTED` invocation whose outcome is uncertain becomes
   `BLOCKED`. This is deliberately conservative because the durable invocation
   schema does not prove that a tool was read-only.
6. WRITE tools are retried inside a call only when the contract explicitly declares\n   `idempotent: true` and the provider honors the same stable idempotency key. A failed\n   non-idempotent WRITE invocation is not automatically retried. A successful tool call
   is not repeated merely because the task summary failed to persist.
7. Interrupted step rows are repaired in the same PostgreSQL transaction: safe tasks'\n   RUNNING steps become PENDING; blocked tasks' RUNNING steps become FAILED with an\n   explicit reconciliation error.\n8. Single-tenant and multi-tenant workers recover leases at startup and periodically,
   renew active leases, and persist step/tool records through PostgreSQL. API-side
   runs use the same durable adapter.

## Operator procedure for BLOCKED tasks

1. Open **Agent 运维 → 任务 → 溯源**. Record task ID, action ID, tool name, input
   hash, idempotency key, invocation timestamp and error.
2. Inspect the authoritative business object by target ID and the receiving
   system's event/audit log. Do not infer non-execution from an HTTP timeout,
   missing Agent result, or a `FAILED` invocation alone.
3. Record whether the action was applied, rejected, or remains unknown in the
   relevant business/finance incident record. Payment, ledger, payroll and
   settlement effects require Finance review and reconciliation before correction.
4. If applied, finish/correct the business object through its normal domain
   workflow. If not applied, create a separately reviewed business action only
   after verifying the target state and idempotency scope. Never rerun the
   original blocked task.
5. If the outcome cannot be proven, keep the task BLOCKED and escalate. Do not
   delete invocation evidence, reset task status directly in SQL, or replay the
   original action.

There is no automatic unblocking endpoint: the original blocked task remains
forensic evidence and remediation occurs through the domain-specific workflow.
This preserves the no-auto-adjudication/no-auto-payment boundary.

## Required regression evidence

- Runtime unit test: failed WRITE invocation becomes BLOCKED and is not retried.
- PostgreSQL integration test: an expired task without invocation is re-queued,
  while a task with a durable PENDING invocation becomes BLOCKED.
- Dispatcher test: one tenant's task failure does not prevent another tenant's
  task from running, and every acquired lease is released.
- CI verifies API/Worker adapter wiring, TypeScript, unit and PostgreSQL tests.
