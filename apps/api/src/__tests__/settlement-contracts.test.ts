import { describe, expect, it } from "vitest";
import { resolveSettlementContractBindings, type SettlementContractCandidate } from "../settlement-contracts.js";

const cycle = {
  startsAt: "2026-10-01T00:00:00.000Z",
  endsAt: "2026-10-31T23:59:59.000Z",
};
const tenantId = "tenant-a";
const personId = "person-a";
function candidate(overrides: Partial<SettlementContractCandidate> = {}): SettlementContractCandidate {
  return {
    id: "contract-a",
    tenantId,
    personId,
    currency: "CNY",
    status: "ACTIVE",
    startDate: "2025-01-01T00:00:00.000Z",
    endDate: undefined,
    legalEntity: "ANARI_CN",
    ...overrides,
  };
}
function resolve(candidates: SettlementContractCandidate[]) {
  return resolveSettlementContractBindings({
    tenantId,
    cycle,
    entries: [{ personId, currency: "CNY" }],
    candidates,
  });
}

describe("settlement contract provenance", () => {
  it("binds exactly one active contract covering the whole cycle", () => {
    expect(resolve([candidate()]).get(personId)).toEqual({
      contractId: "contract-a",
      legalEntityRef: "ANARI_CN",
    });
  });

  it("rejects no match, including currency mismatch or partial-period coverage", () => {
    expect(() => resolve([])).toThrow("SETTLEMENT_CONTRACT_NOT_FOUND");
    expect(() => resolve([candidate({ currency: "USD" })])).toThrow("SETTLEMENT_CONTRACT_NOT_FOUND");
    expect(() => resolve([candidate({ startDate: "2026-10-02T00:00:00.000Z" })])).toThrow("SETTLEMENT_CONTRACT_NOT_FOUND");
    expect(() => resolve([candidate({ endDate: "2026-10-30T23:59:59.000Z" })])).toThrow("SETTLEMENT_CONTRACT_NOT_FOUND");
  });

  it("treats the contract end date as an inclusive calendar day", () => {
    expect(resolve([candidate({ endDate: "2026-10-31" })]).get(personId)).toEqual({
      contractId: "contract-a",
      legalEntityRef: "ANARI_CN",
    });
  });

  it("uses UTC calendar days for source coverage at date boundaries", () => {
    const boundary = resolveSettlementContractBindings({
      tenantId,
      cycle: {
        startsAt: "2026-10-01T00:30:00.000Z",
        endsAt: "2026-10-31T23:59:59.000Z",
      },
      entries: [{ personId, currency: "CNY" }],
      candidates: [
        candidate({
          startDate: "2026-09-30T20:00:00.000Z",
          endDate: "2026-10-31T20:00:00.000Z",
        }),
      ],
    });
    expect(boundary.get(personId)).toEqual({
      contractId: "contract-a",
      legalEntityRef: "ANARI_CN",
    });
  });

  it("counts incomplete-entity candidates before deciding uniqueness", () => {
    expect(() => resolve([
      candidate(),
      candidate({ id: "contract-b", legalEntity: "" }),
    ])).toThrow("SETTLEMENT_CONTRACT_AMBIGUOUS");
  });

  it("rejects overlapping active contracts instead of choosing one", () => {
    expect(() => resolve([
      candidate(),
      candidate({ id: "contract-b" }),
    ])).toThrow("SETTLEMENT_CONTRACT_AMBIGUOUS");
  });

  it("rejects an otherwise matching contract without a legal entity snapshot", () => {
    expect(() => resolve([candidate({ legalEntity: "  " })])).toThrow("SETTLEMENT_CONTRACT_LEGAL_ENTITY_MISSING");
  });

  it("rejects a legal entity reference that exceeds the database contract length", () => {
    expect(() => resolve([candidate({ legalEntity: "X".repeat(129) })])).toThrow("SETTLEMENT_CONTRACT_LEGAL_ENTITY_TOO_LONG");
  });

  it("isolates tenant, person, status and currency while resolving", () => {
    expect(() => resolve([
      candidate({ tenantId: "tenant-b" }),
      candidate({ personId: "person-b" }),
      candidate({ status: "ENDED" }),
    ])).toThrow("SETTLEMENT_CONTRACT_NOT_FOUND");
  });
});
