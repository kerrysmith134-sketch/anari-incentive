import type { SettlementBatch } from "@anari/domain";

/** D-07 scope comes from every persisted line; any incomplete line is NO-GO. */
export function settlementBatchLegalEntityScope(
  batch: Pick<SettlementBatch, "currency" | "lines">,
): { currency: string; legalEntityRefs: string[] } {
  const lines = batch.lines ?? [];
  if (lines.length === 0) return { currency: batch.currency, legalEntityRefs: [] };
  const refs = lines.map((line) =>
    typeof line.legalEntityRef === "string" ? line.legalEntityRef.trim() : "",
  );
  if (refs.some((ref) => !ref)) return { currency: batch.currency, legalEntityRefs: [] };
  return { currency: batch.currency, legalEntityRefs: [...new Set(refs)] };
}
