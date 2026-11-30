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
  const contractIds = lines.map((line) =>
    typeof line.contractId === "string" ? line.contractId.trim() : "",
  );
  const currency = batch.currency.trim().toUpperCase();
  const inconsistentCurrency = lines.some(
    (line) => line.currency.trim().toUpperCase() !== currency,
  );
  const bindingByPerson = new Map<string, string>();
  let inconsistentPersonBinding = false;
  for (const line of lines) {
    const binding = `${line.contractId ?? ""}:${line.legalEntityRef ?? ""}`;
    const previous = bindingByPerson.get(line.personId);
    if (previous !== undefined && previous !== binding) {
      inconsistentPersonBinding = true;
      break;
    }
    bindingByPerson.set(line.personId, binding);
  }
  if (
    refs.some((ref) => !ref || ref.length > 128) ||
    contractIds.some((contractId) => !contractId) ||
    inconsistentCurrency ||
    inconsistentPersonBinding
  ) return { currency: batch.currency, legalEntityRefs: [] };
  return { currency: batch.currency, legalEntityRefs: [...new Set(refs)] };
}
