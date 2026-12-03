import { randomUUID } from "node:crypto";
import { sha256 } from "@anari/policy-dsl";
import type { PlatformStore } from "../platform-store.js";
import type { SettlementPayoutScope } from "@anari/domain";

/**
 * Legacy route tests exercise downstream business state machines, not D-07.
 * Give those tests a real, fully approved in-memory D-07 decision rather than
 * reviving the old tenant.settings.settlementGo bypass.
 *
 * D-07's own tests intentionally do not use this fixture.
 */
function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

export async function seedSettlementContracts(
  platformStore: PlatformStore,
  input: {
    tenantId: string;
    personIds: string[];
    currency?: string;
    legalEntity?: string;
  },
): Promise<void> {
  const currency = (input.currency ?? "CNY").toUpperCase();
  const cycleStartDay = "2026-10-01";
  const cycleEndDay = "2026-10-31";
  const utcDay = (value: string) => {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime())
      ? parsed.toISOString().slice(0, 10)
      : undefined;
  };
  const existing = await platformStore.listEmploymentContracts(input.tenantId);
  for (const personId of [...new Set(input.personIds)]) {
    const eligible = existing.filter((contract) => {
      const startDay = utcDay(contract.startDate);
      const endDay = contract.endDate ? utcDay(contract.endDate) : undefined;
      return contract.tenantId === input.tenantId &&
        contract.personId === personId &&
        contract.status === "ACTIVE" &&
        contract.currency.trim().toUpperCase() === currency &&
        !!startDay &&
        startDay <= cycleStartDay &&
        (contract.endDate == null || (!!endDay && endDay >= cycleEndDay));
    });
    // Keep existing ambiguous/incomplete source data visible to the resolver.
    // Seed only when there is no candidate covering the whole test cycle.
    if (eligible.length > 0) continue;
    await platformStore.createEmploymentContract({
      tenantId: input.tenantId,
      personId,
      contractCode: `TEST-SETTLEMENT-${personId.slice(-8)}-${randomUUID().slice(0, 8)}`,
      employmentType: "FULL_TIME",
      startDate: "2000-01-01",
      workLocation: "Shanghai",
      legalEntity: input.legalEntity ?? "ANARI_TEST",
      currency,
      fixedMonthlySalary: "10000",
      minimumMonthlyWage: "2360",
      taxRate: "0",
      socialInsuranceRate: "0",
      deductionCapRate: "0.5",
      variableShareCapRate: "0.5",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: {},
      smoothingThresholdRate: "0.5",
      consentSignatureRef: `TEST-SETTLEMENT-CONSENT-${randomUUID()}`,
    });
  }
}

export async function seedApprovedSettlementGoFixture(
  platformStore: PlatformStore,
  input: {
    tenantId: string;
    cycleId?: string;
    currencies?: string[];
    legalEntityRefs?: string[];
    payoutScopes?: SettlementPayoutScope[];
  },
): Promise<{ decisionId: string; pilotAcceptanceRunId: string }> {
  const suffix = randomUUID();
  const createPerson = (role: string) =>
    platformStore.createPerson({
      tenantId: input.tenantId,
      employeeCode: `TEST-D07-${role}-${suffix.slice(0, 8)}`,
      displayName: `Test D-07 ${role}`,
    });

  const [requester, finance, management, legal] = await Promise.all([
    createPerson("REQUESTER"),
    createPerson("FINANCE"),
    createPerson("MANAGEMENT"),
    createPerson("LEGAL"),
  ]);
  const cycleId = input.cycleId ?? "00000000-0000-4000-8000-000000000020";
  const report = {
    acceptanceContractVersion: "NPV2-009-D07-v1",
    pass: true,
    financial: {
      verdict: "PASS",
      deltaMicros: "0",
      byOrder: [
        { orderId: `TEST-D07-${suffix}`, verdict: "PASS", deltaMicros: "0" },
      ],
    },
    evidenceCoverage: { verdict: "PASS" },
    supplement: { verdict: "PASS" },
    review: {
      verdict: "PASS",
      pendingDrafts: 0,
      unmeasurableReviews: 0,
    },
    dispute: { verdict: "PASS" },
  };
  const pilot = await platformStore.recordPilotAcceptanceRun({
    tenantId: input.tenantId,
    cycleId,
    verdict: "PASS",
    reportHash: sha256Hex({ report, suffix }),
    sourceSnapshotHash: sha256Hex({ snapshot: suffix }),
    evidenceManifestHash: sha256Hex({ evidence: suffix }),
    report,
    inputSnapshot: {
      cycleId,
      facts: [{ id: `fact-${suffix}`, orderId: `TEST-D07-${suffix}` }],
      claims: [],
      workPackages: [],
      evidence: [],
      drafts: [],
      decisions: [],
    },
    recordedBy: requester.id,
  });
  const requested = await platformStore.createSettlementGoRequest({
    tenantId: input.tenantId,
    pilotAcceptanceRunId: pilot.id,
    legalEntityRefs: input.legalEntityRefs ?? [
      "ANARI_CN",
      "ANARI_HK",
      "ANARI_TZ",
      "ANARI_SG",
      "ANARI_EU",
      "ANARI_TEST",
      "LE-CN-01",
      "LE-CN-02",
      "DEFAULT",
      "ANARI",
      "ENTITY-CN-01",
      "ENTITY-US-01",
      "CN",
      "US",
      "EU",
      "LE-001",
      "LE-TEST",
    ],
    currencies: input.currencies ?? [
      "CNY",
      "USD",
      "EUR",
      "GBP",
      "JPY",
      "KWD",
      "SGD",
      "AUD",
      "TWD",
      "HKD",
      "TZS",
      "THB",
      "INR",
      "SAR",
      "AED",
    ],
    payoutScopes: input.payoutScopes ?? [
      "INCENTIVE_AWARD",
      "SETTLEMENT_BATCH",
      "PAYROLL",
      "STRATEGIC_POOL",
      "BOUNTY",
    ],
    effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    requestedBy: requester.id,
  });
  await platformStore.approveSettlementGo({
    tenantId: input.tenantId,
    decisionId: requested.id,
    stage: "FINANCE",
    approvedBy: finance.id,
  });
  await platformStore.approveSettlementGo({
    tenantId: input.tenantId,
    decisionId: requested.id,
    stage: "MANAGEMENT",
    approvedBy: management.id,
  });
  await platformStore.approveSettlementGo({
    tenantId: input.tenantId,
    decisionId: requested.id,
    stage: "LEGAL",
    approvedBy: legal.id,
  });

  const active = await platformStore.getActiveSettlementGo(input.tenantId);
  if (active?.id !== requested.id) {
    const decisions = await platformStore.listSettlementGoDecisions(input.tenantId);
    const events = await platformStore.listSettlementGoEvents(input.tenantId, requested.id);
    const stored = decisions.find((item) => item.id === requested.id);
    const chain = events.map((event, index) => {
      const core = {
        tenantId: event.tenantId,
        decisionId: event.decisionId,
        sequence: event.sequence,
        eventType: event.eventType,
        actorPersonId: event.actorPersonId,
        actorRole: event.actorRole,
        payload: event.payload,
        previousHash: event.previousHash,
        createdAt: event.createdAt,
      };
      return {
        type: event.eventType,
        actorMatches: event.actorPersonId === [
          stored?.requestedBy,
          stored?.financeApprovedBy,
          stored?.managementApprovedBy,
          stored?.legalApprovedBy,
        ][index],
        hashValid: sha256Hex(core) === event.eventHash,
        previousHashValid: event.previousHash === (index === 0 ? undefined : events[index - 1]?.eventHash),
      };
    });
    throw new Error(
      "SETTLEMENT_GO_FIXTURE_NOT_ACTIVE " +
      JSON.stringify({
        expectedDecisionId: requested.id,
        activeDecisionId: active?.id ?? null,
        decision: stored && {
          status: stored.status,
          version: stored.version,
          pilotAcceptanceRunId: stored.pilotAcceptanceRunId,
          cycleId: stored.cycleId,
          reportHashMatches: stored.reportHash === pilot.reportHash,
          sourceSnapshotHashMatches: stored.sourceSnapshotHash === pilot.sourceSnapshotHash,
          evidenceManifestHashMatches: stored.evidenceManifestHash === pilot.evidenceManifestHash,
          effectiveFrom: stored.effectiveFrom,
          expiresAt: stored.expiresAt,
          legalEntityRefs: stored.legalEntityRefs,
          currencies: stored.currencies,
          payoutScopes: stored.payoutScopes,
        },
        eventTypes: events.map((event) => event.eventType),
        chain,
        requestPayload: events[0]?.payload,
      }),
    );
  }
  return { decisionId: requested.id, pilotAcceptanceRunId: pilot.id };
}
