import { ConflictError } from "./store-support.js";

export interface SettlementContractCandidate {
  id: string;
  tenantId: string;
  personId: string;
  currency: string;
  status: string;
  startDate: string;
  endDate?: string;
  legalEntity?: string;
}
export interface SettlementCycleWindow { startsAt: string; endsAt: string; }
export interface SettlementContractBinding { contractId: string; legalEntityRef: string; }

/** Resolve exactly one ACTIVE contract covering the entire cycle from a locked candidate snapshot. */
export function resolveSettlementContractBindings(input: {
  tenantId: string;
  cycle: SettlementCycleWindow;
  entries: Array<{ personId: string; currency: string }>;
  candidates: SettlementContractCandidate[];
}): Map<string, SettlementContractBinding> {
  const cycleStart = Date.parse(input.cycle.startsAt);
  const cycleEnd = Date.parse(input.cycle.endsAt);
  if (!Number.isFinite(cycleStart) || !Number.isFinite(cycleEnd) || cycleEnd <= cycleStart) {
    throw new ConflictError("SETTLEMENT_CYCLE_PERIOD_INVALID");
  }
  const currenciesByPerson = new Map<string, string>();
  for (const entry of input.entries) {
    const personId = String(entry.personId ?? "").trim();
    const currency = String(entry.currency ?? "").trim().toUpperCase();
    if (!personId || !currency) throw new ConflictError("SETTLEMENT_LEDGER_SOURCE_INCOMPLETE");
    const previous = currenciesByPerson.get(personId);
    if (previous && previous !== currency) {
      throw new ConflictError(`SETTLEMENT_PERSON_MULTI_CURRENCY: person=${personId}`);
    }
    currenciesByPerson.set(personId, currency);
  }
  const bindings = new Map<string, SettlementContractBinding>();
  for (const [personId, currency] of currenciesByPerson) {
    const matches = input.candidates.filter((contract) => {
      if (contract.tenantId !== input.tenantId || contract.personId !== personId ||
          contract.status !== "ACTIVE" ||
          String(contract.currency ?? "").trim().toUpperCase() !== currency) return false;
      const startsAt = Date.parse(contract.startDate);
      const endsAt = contract.endDate ? Date.parse(contract.endDate) : Number.POSITIVE_INFINITY;
      return Number.isFinite(startsAt) && startsAt <= cycleStart &&
        (contract.endDate == null || Number.isFinite(endsAt)) && endsAt >= cycleEnd;
    });
    if (matches.length === 0) {
      throw new ConflictError(`SETTLEMENT_CONTRACT_NOT_FOUND: person=${personId} currency=${currency}`);
    }
    if (matches.length !== 1) {
      throw new ConflictError(`SETTLEMENT_CONTRACT_AMBIGUOUS: person=${personId} currency=${currency} matches=${matches.length}`);
    }
    const contract = matches[0]!;
    const legalEntityRef = String(contract.legalEntity ?? "").trim();
    if (!legalEntityRef) {
      throw new ConflictError(`SETTLEMENT_CONTRACT_LEGAL_ENTITY_MISSING: contract=${contract.id}`);
    }
    bindings.set(personId, { contractId: contract.id, legalEntityRef });
  }
  return bindings;
}
