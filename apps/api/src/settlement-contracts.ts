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

function utcDay(value: string): string | undefined {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime())
    ? parsed.toISOString().slice(0, 10)
    : undefined;
}

/** Resolve exactly one ACTIVE contract covering full inclusive UTC calendar dates; migration 133 mirrors this independently of PostgreSQL session TimeZone. */
export function resolveSettlementContractBindings(input: {
  tenantId: string;
  cycle: SettlementCycleWindow;
  entries: Array<{ personId: string; currency: string }>;
  candidates: SettlementContractCandidate[];
}): Map<string, SettlementContractBinding> {
  const cycleStartDay = utcDay(input.cycle.startsAt);
  const cycleEndDay = utcDay(input.cycle.endsAt);
  if (
    !cycleStartDay ||
    !cycleEndDay ||
    Date.parse(input.cycle.endsAt) <= Date.parse(input.cycle.startsAt) ||
    cycleEndDay < cycleStartDay
  ) {
    throw new ConflictError("SETTLEMENT_CYCLE_PERIOD_INVALID");
  }

  const currenciesByPerson = new Map<string, string>();
  for (const entry of input.entries) {
    const personId = String(entry.personId ?? "").trim();
    const currency = String(entry.currency ?? "").trim().toUpperCase();
    if (!personId || !currency) {
      throw new ConflictError("SETTLEMENT_LEDGER_SOURCE_INCOMPLETE");
    }
    const previous = currenciesByPerson.get(personId);
    if (previous && previous !== currency) {
      throw new ConflictError(`SETTLEMENT_PERSON_MULTI_CURRENCY: person=${personId}`);
    }
    currenciesByPerson.set(personId, currency);
  }

  const bindings = new Map<string, SettlementContractBinding>();
  for (const [personId, currency] of currenciesByPerson) {
    // Count all otherwise matching ACTIVE contracts before testing legal entity
    // presence. A blank-entity second contract is still an ambiguous contract.
    const matches = input.candidates.filter((contract) => {
      if (
        contract.tenantId !== input.tenantId ||
        contract.personId !== personId ||
        contract.status !== "ACTIVE" ||
        String(contract.currency ?? "").trim().toUpperCase() !== currency
      ) return false;
      const startDay = utcDay(contract.startDate);
      const endDay = contract.endDate ? utcDay(contract.endDate) : undefined;
      return !!startDay &&
        startDay <= cycleStartDay &&
        (contract.endDate == null || (!!endDay && endDay >= cycleEndDay));
    });

    if (matches.length === 0) {
      throw new ConflictError(
        `SETTLEMENT_CONTRACT_NOT_FOUND: person=${personId} currency=${currency}`,
      );
    }
    if (matches.length !== 1) {
      throw new ConflictError(
        `SETTLEMENT_CONTRACT_AMBIGUOUS: person=${personId} currency=${currency} matches=${matches.length}`,
      );
    }

    const contract = matches[0]!;
    const legalEntityRef = String(contract.legalEntity ?? "").trim();
    if (!legalEntityRef) {
      throw new ConflictError(
        `SETTLEMENT_CONTRACT_LEGAL_ENTITY_MISSING: contract=${contract.id}`,
      );
    }
    if (legalEntityRef.length > 128) {
      throw new ConflictError(
        `SETTLEMENT_CONTRACT_LEGAL_ENTITY_TOO_LONG: contract=${contract.id}`,
      );
    }
    bindings.set(personId, { contractId: contract.id, legalEntityRef });
  }
  return bindings;
}
