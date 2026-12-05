/**
 * D-07: formal settlement GO requires a persisted PASS snapshot and
 * independent finance -> management -> legal approvals with explicit scope.
 */
import { describe, expect, it } from "vitest";
import { sha256 } from "@anari/policy-dsl";
import type { SettlementGoEvent } from "@anari/domain";
import { buildApp } from "../app.js";
import { MemoryPlatformStore } from "../platform-store.js";
import { Store } from "../store.js";
import { requireSettlementGo } from "../http-helpers.js";
import { computeEquityArtifactAttestationHmac, computeEquityPaymentSourceAttestationHmac } from "../equity-artifact-verifier.js";

const CYCLE_ID = "00000000-0000-4000-8000-000000000020";
const TEST_EQUITY_ARTIFACT_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.EQUITY_ARTIFACT_ATTESTATION_KEY = TEST_EQUITY_ARTIFACT_KEY;

function sha256Hex(value: unknown): string {
  return sha256(value).replace(/^sha256:/, "");
}

function rehashEvents(events: SettlementGoEvent[]): void {
  let previousHash: string | undefined;
  for (const event of events) {
    event.previousHash = previousHash;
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
    event.eventHash = sha256Hex(core);
    previousHash = event.eventHash;
  }
}

const acceptedReport = {
  acceptanceContractVersion: "NPV2-009-D07-v1",
  pass: true,
  financial: {
    verdict: "PASS",
    deltaMicros: "0",
    byOrder: [{ orderId: "SO-001", verdict: "PASS", deltaMicros: "0" }],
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

async function setup() {
  const platformStore = new MemoryPlatformStore();
  const tenant = await platformStore.createTenant({
    name: "Shadow tenant",
    slug: `shadow-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  });
  await platformStore.updateTenantSettings({
    tenantId: tenant.id,
    settings: { modules: ["PAYROLL", "STRATEGIC_POOL"] },
  });
  const people = {
    requester: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E001",
      displayName: "Tenant requester",
    }),
    finance: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E002",
      displayName: "Finance reviewer",
    }),
    management: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E003",
      displayName: "Management reviewer",
    }),
    legal: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E004",
      displayName: "Legal reviewer",
    }),
    revoker: await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E005",
      displayName: "Independent revoker",
    }),
  };

  let currentActor = {
    personId: people.requester.id,
    roles: ["admin"],
  };
  const setActor = (personId: string, roles: string[]) => {
    currentActor = { personId, roles };
  };
  const appStore = new Store(tenant.id);
  const app = buildApp(
    () => appStore,
    undefined,
    {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: currentActor.personId,
          roles: currentActor.roles,
          personId: currentActor.personId,
        };
      },
    },
    platformStore,
  );
  return { app, platformStore, tenant, people, setActor };
}

async function persistPassingPilotRun(
  platformStore: MemoryPlatformStore,
  tenantId: string,
  recordedBy: string,
) {
  return platformStore.recordPilotAcceptanceRun({
    tenantId,
    cycleId: CYCLE_ID,
    verdict: "PASS",
    reportHash: "a".repeat(64),
    sourceSnapshotHash: "b".repeat(64),
    evidenceManifestHash: "c".repeat(64),
    report: acceptedReport,
    inputSnapshot: {
      cycleId: CYCLE_ID,
      facts: [{ id: "fact-1", orderId: "SO-001", amount: "100.00" }],
    },
    recordedBy,
  });
}

async function requestGo(
  app: Awaited<ReturnType<typeof setup>>["app"],
  tenantId: string,
  pilotAcceptanceRunId: string,
  payoutScopes = ["PAYROLL", "INCENTIVE_AWARD", "SETTLEMENT_BATCH", "STRATEGIC_POOL", "BOUNTY"],
) {
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/platform/tenants/${tenantId}/settlement-go`,
    payload: {
      pilotAcceptanceRunId,
      legalEntityRefs: ["ANARI_CN"],
      currencies: ["CNY"],
      payoutScopes,
      effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    },
  });
  return response;
}

describe("D-07 auditable settlement GO", () => {
  it("equity exercise settlement requires its own GO scope and a grant-bound legal entity", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"] },
    });

    const grantBase = {
      tenantId: tenant.id,
      personId: people.requester.id,
      grantType: "OPTION" as const,
      totalUnits: "100",
      strikePrice: "1.00",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00.000Z",
      vestingStart: "2025-01-01T00:00:00.000Z",
      cliffMonths: 0,
      vestingMonths: 12,
    };
    const cnGrant = await platformStore.createEquityGrant({
      ...grantBase,
      grantCode: `EQ-CN-${Date.now()}`,
      legalEntityRef: "ANARI_CN",
    });
    const hkGrant = await platformStore.createEquityGrant({
      ...grantBase,
      grantCode: `EQ-HK-${Date.now()}`,
      legalEntityRef: "ANARI_HK",
    });
    const cnExercise = await platformStore.createEquityExercise({
      tenantId: tenant.id,
      grantId: cnGrant.id,
      units: "10",
      requestedBy: people.requester.id,
    });
    const hkExercise = await platformStore.createEquityExercise({
      tenantId: tenant.id,
      grantId: hkGrant.id,
      units: "10",
      requestedBy: people.requester.id,
    });
    for (const exercise of [cnExercise, hkExercise]) {
      await platformStore.approveEquityExercise({
        tenantId: tenant.id,
        exerciseId: exercise.id,
        approvedBy: people.management.id,
      });
    }
    const paymentFact = await platformStore.createFinancialFact({
      tenantId: tenant.id,
      sourceSystem: "TEST_BANK_FEED",
      sourceRecordId: `BANK-EQ-${cnExercise.id}`,
      factType: "EQUITY_EXERCISE_PAYMENT",
      amount: cnExercise.totalCost,
      currency: cnExercise.currency,
      qualityStatus: "VALID",
      payload: { bankTransactionRef: `BANK-EQ-${cnExercise.id}` },
      legalEntityId: "ANARI_CN",
      contractRef: cnGrant.grantCode,
      instrumentType: "PAYMENT",
      recognitionStatus: "POSTED",
      accountingPeriod: "2026-12",
      sourceVersion: "1",
      documentType: "PAYMENT",
      documentId: `EQ-PAY-${cnExercise.id}`,
      equityExerciseId: cnExercise.id,
      equityPaymentSourceClientId: "d07-bank-client",
      equityPaymentSourceAttestationHmac: computeEquityPaymentSourceAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, {
        tenantId: tenant.id,
        exerciseId: cnExercise.id,
        sourceSystem: "TEST_BANK_FEED",
        sourceRecordId: `BANK-EQ-${cnExercise.id}`,
        sourceClientId: "d07-bank-client",
        factType: "EQUITY_EXERCISE_PAYMENT",
        amount: cnExercise.totalCost,
        currency: cnExercise.currency,
        qualityStatus: "VALID",
        recognitionStatus: "POSTED",
        legalEntityId: "ANARI_CN",
        contractRef: cnGrant.grantCode,
        instrumentType: "PAYMENT",
        documentType: "PAYMENT",
        documentId: `EQ-PAY-${cnExercise.id}`,
        accountingPeriod: "2026-12",
        sourceVersion: "1",
      }),
    });
    // A linked exercise-payment fact is immutable across source snapshots.
    // Re-sign changed snapshots so this tests adapter immutability, not HMAC failure.
    for (const changedSnapshot of [
      { accountingPeriod: "2026-11", sourceVersion: "1" },
      { accountingPeriod: "2026-12", sourceVersion: "2" },
    ]) {
      await expect(platformStore.createFinancialFact({
        tenantId: tenant.id,
        sourceSystem: "TEST_BANK_FEED",
        sourceRecordId: `BANK-EQ-${cnExercise.id}`,
        factType: "EQUITY_EXERCISE_PAYMENT",
        amount: cnExercise.totalCost,
        currency: cnExercise.currency,
        qualityStatus: "VALID",
        payload: { bankTransactionRef: `BANK-EQ-${cnExercise.id}` },
        legalEntityId: "ANARI_CN",
        contractRef: cnGrant.grantCode,
        instrumentType: "PAYMENT",
        recognitionStatus: "POSTED",
        accountingPeriod: changedSnapshot.accountingPeriod,
        sourceVersion: changedSnapshot.sourceVersion,
        documentType: "PAYMENT",
        documentId: `EQ-PAY-${cnExercise.id}`,
        equityExerciseId: cnExercise.id,
        equityPaymentSourceClientId: "d07-bank-client",
        equityPaymentSourceAttestationHmac: computeEquityPaymentSourceAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, {
          tenantId: tenant.id,
          exerciseId: cnExercise.id,
          sourceSystem: "TEST_BANK_FEED",
          sourceRecordId: `BANK-EQ-${cnExercise.id}`,
          sourceClientId: "d07-bank-client",
          factType: "EQUITY_EXERCISE_PAYMENT",
          amount: cnExercise.totalCost,
          currency: cnExercise.currency,
          qualityStatus: "VALID",
          recognitionStatus: "POSTED",
          legalEntityId: "ANARI_CN",
          contractRef: cnGrant.grantCode,
          instrumentType: "PAYMENT",
          documentType: "PAYMENT",
          documentId: `EQ-PAY-${cnExercise.id}`,
          accountingPeriod: changedSnapshot.accountingPeriod,
          sourceVersion: changedSnapshot.sourceVersion,
        }),
      })).rejects.toThrow("EQUITY_EXERCISE_PAYMENT_FACT_IMMUTABLE");
    }
    await platformStore.createJournalEntry({
      tenantId: tenant.id,
      documentType: "PAYMENT",
      documentId: paymentFact.documentId!,
      legalEntityId: "ANARI_CN",
      accountingPeriod: "2026-12",
      currency: "CNY",
      sourceFactId: paymentFact.id,
      lines: [
        { accountCode: "CASH", debit: cnExercise.totalCost },
        { accountCode: "EQUITY_CONTRIBUTION", credit: cnExercise.totalCost },
      ],
    });

    const cnIssuedAt = new Date().toISOString();
    const cnEvidenceFields = {
      tenantId: tenant.id,
      exerciseId: cnExercise.id,
      personId: cnExercise.personId,
      units: cnExercise.units,
      legalEntityRef: "ANARI_CN",
      registrySystem: "TEST_CAP_TABLE",
      registryReference: `CERT-${cnExercise.id}`,
      artifactRef: `vault://equity/${tenant.id}/${cnExercise.id}/certificate.pdf`,
      artifactSha256: "c".repeat(64),
      artifactVersion: "test-fs-version-c",
      artifactSizeBytes: 64,
      artifactVerifiedAt: "2026-12-04T00:00:00.000Z",
      artifactVerificationMethod: "VAULT_MOUNT_SHA256_V1" as const,
      issuedAt: cnIssuedAt,
      verifiedBy: people.legal.id,
    };
    const cnEvidenceHmac = computeEquityArtifactAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, cnEvidenceFields);
    await platformStore.createEquityExerciseDeliveryEvidence({
      tenantId: tenant.id,
      exerciseId: cnExercise.id,
      units: cnEvidenceFields.units,
      registrySystem: cnEvidenceFields.registrySystem,
      registryReference: cnEvidenceFields.registryReference,
      artifactRef: cnEvidenceFields.artifactRef,
      artifactSha256: cnEvidenceFields.artifactSha256,
      artifactVersion: cnEvidenceFields.artifactVersion,
      artifactSizeBytes: cnEvidenceFields.artifactSizeBytes,
      artifactVerifiedAt: cnEvidenceFields.artifactVerifiedAt,
      artifactVerificationMethod: cnEvidenceFields.artifactVerificationMethod,
      artifactAttestationHmac: cnEvidenceHmac,
      issuedAt: cnEvidenceFields.issuedAt,
      verifiedBy: cnEvidenceFields.verifiedBy,
    });

    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["EQUITY_EXERCISE"]);
    expect(request.statusCode).toBe(201);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }

    setActor(people.finance.id, ["finance"]);
    const matching = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${cnExercise.id}/settle`,
      payload: { settledBy: people.finance.id },
    });
    expect(matching.statusCode).toBe(200);
    expect(matching.json().data.status).toBe("SETTLED");

    const wrongEntity = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${hkExercise.id}/settle`,
      payload: { settledBy: people.finance.id },
    });
    expect(wrongEntity.statusCode).toBe(403);
    expect(wrongEntity.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
    expect((await platformStore.getEquityExercise(tenant.id, hkExercise.id)).status)
      .toBe("APPROVED");
  });

  it("a PAYROLL-only GO cannot authorize equity exercise settlement", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "STRATEGIC_POOL", "EQUITY"] },
    });
    const grant = await platformStore.createEquityGrant({
      tenantId: tenant.id,
      personId: people.requester.id,
      legalEntityRef: "ANARI_CN",
      grantCode: `EQ-WRONG-SCOPE-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "1.00",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00.000Z",
      vestingStart: "2025-01-01T00:00:00.000Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const exercise = await platformStore.createEquityExercise({
      tenantId: tenant.id,
      grantId: grant.id,
      units: "10",
      requestedBy: people.requester.id,
    });
    await platformStore.approveEquityExercise({
      tenantId: tenant.id,
      exerciseId: exercise.id,
      approvedBy: people.finance.id,
    });

    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    expect(request.statusCode).toBe(201);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }

    setActor(people.finance.id, ["finance"]);
    const blocked = await app.inject({
      method: "POST",
      url: `/api/v1/equity-exercises/${exercise.id}/settle`,
      payload: { settledBy: people.finance.id },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");
    expect((await platformStore.getEquityExercise(tenant.id, exercise.id)).status)
      .toBe("APPROVED");
  });

  it("tenant settings cannot self-grant GO; internal settlement draft creation remains available", async () => {
    const { app, platformStore, tenant } = await setup();
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { settlementGo: true },
    });

    await expect(
      requireSettlementGo(
        { authContext: { tenantId: tenant.id } } as never,
        platformStore,
        "PAYROLL",
        { currency: "CNY", legalEntityRefs: ["ANARI_CN"] },
      ),
    ).rejects.toThrow("SETTLEMENT_GO_REQUIRED");

    // Draft preparation is not a disbursement and does not require a GO.
    const batch = await app.inject({
      method: "POST",
      url: "/api/v1/settlement-batches",
      payload: {
        cycleId: CYCLE_ID,
        batchNo: `SHADOW-${Date.now()}`,
        kind: "STANDARD",
        currency: "CNY",
      },
    });
    expect(batch.json().error?.code).not.toBe("SETTLEMENT_GO_REQUIRED");
  });

  it("requires a complete persisted PASS pilot report before a GO request can be created", async () => {
    const { platformStore, tenant, people } = await setup();
    await expect(
      platformStore.recordPilotAcceptanceRun({
        tenantId: tenant.id,
        cycleId: CYCLE_ID,
        verdict: "PASS",
        reportHash: "d".repeat(64),
        sourceSnapshotHash: "e".repeat(64),
        evidenceManifestHash: "f".repeat(64),
        report: { pass: true, financial: { verdict: "PASS" } },
        inputSnapshot: {},
        recordedBy: people.requester.id,
      }),
    ).rejects.toThrow("SETTLEMENT_GO_PILOT_ACCEPTANCE_CONTRACT_REQUIRED");

    const failed = await platformStore.recordPilotAcceptanceRun({
      tenantId: tenant.id,
      cycleId: CYCLE_ID,
      verdict: "FAIL",
      reportHash: "1".repeat(64),
      sourceSnapshotHash: "2".repeat(64),
      evidenceManifestHash: "3".repeat(64),
      report: { pass: false },
      inputSnapshot: {},
      recordedBy: people.requester.id,
    });
    await expect(
      platformStore.createSettlementGoRequest({
        tenantId: tenant.id,
        pilotAcceptanceRunId: failed.id,
        legalEntityRefs: ["ANARI_CN"],
        currencies: ["CNY"],
        payoutScopes: ["PAYROLL"],
        effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        requestedBy: people.requester.id,
      }),
    ).rejects.toThrow("SETTLEMENT_GO_REQUIRES_PERSISTED_PILOT_PASS");
  });

  it("serializes concurrent in-memory GO requests for the same tenant", async () => {
    const { app, platformStore, tenant, people } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const responses = await Promise.all([
      requestGo(app, tenant.id, pilot.id, ["PAYROLL"]),
      requestGo(app, tenant.id, pilot.id, ["PAYROLL"]),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    const decisions = await platformStore.listSettlementGoDecisions(tenant.id);
    expect(decisions).toHaveLength(1);
    const events = await platformStore.listSettlementGoEvents(tenant.id, decisions[0]!.id);
    expect(events.map((event) => event.eventType)).toEqual(["REQUESTED"]);
  });

  it("serializes concurrent memory approvals into one state transition and one event", async () => {
    const { platformStore, tenant, people } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await platformStore.createSettlementGoRequest({
      tenantId: tenant.id,
      pilotAcceptanceRunId: pilot.id,
      legalEntityRefs: ["ANARI_CN"],
      currencies: ["CNY"],
      payoutScopes: ["PAYROLL"],
      effectiveFrom: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      requestedBy: people.requester.id,
    });

    const attempts = await Promise.allSettled([
      platformStore.approveSettlementGo({
        tenantId: tenant.id,
        decisionId: request.id,
        stage: "FINANCE",
        approvedBy: people.finance.id,
      }),
      platformStore.approveSettlementGo({
        tenantId: tenant.id,
        decisionId: request.id,
        stage: "FINANCE",
        approvedBy: people.finance.id,
      }),
    ]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((result) => result.status === "rejected")).toHaveLength(1);
    const decision = (await platformStore.listSettlementGoDecisions(tenant.id))[0]!;
    expect(decision.status).toBe("FINANCE_APPROVED");
    expect(decision.version).toBe(2);
    const events = await platformStore.listSettlementGoEvents(tenant.id, request.id);
    expect(events.map((event) => event.eventType)).toEqual([
      "REQUESTED",
      "FINANCE_APPROVED",
    ]);
  });

  it("only independent finance, management and legal approvals activate scoped GO", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    expect(request.statusCode).toBe(201);
    const decisionId = request.json().data.id as string;

    setActor(people.management.id, ["manager"]);
    const outOfOrder = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/management`,
      payload: {},
    });
    expect(outOfOrder.statusCode).toBe(409);
    expect(outOfOrder.json().error.code).toBe("CONFLICT");

    setActor(people.finance.id, ["finance"]);
    const finance = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/finance`,
      payload: {},
    });
    expect(finance.statusCode).toBe(200);
    expect(finance.json().data.status).toBe("FINANCE_APPROVED");

    // One person cannot approve two stages, even when they hold both roles.
    setActor(people.finance.id, ["finance", "manager"]);
    const sameActor = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/management`,
      payload: {},
    });
    expect(sameActor.statusCode).toBe(409);
    expect(sameActor.json().error.code).toBe("CONFLICT");

    setActor(people.management.id, ["manager"]);
    const management = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/management`,
      payload: {},
    });
    expect(management.statusCode).toBe(200);
    expect(management.json().data.status).toBe("MANAGEMENT_APPROVED");

    setActor(people.legal.id, ["legal"]);
    const legal = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/legal`,
      payload: {},
    });
    expect(legal.statusCode).toBe(200);
    expect(legal.json().data.status).toBe("APPROVED");

    // The approved GO is scope-limited: payroll passes; award payout stays NO-GO.
    setActor(people.finance.id, ["finance"]);
    const pay = await app.inject({
      method: "POST",
      url: "/api/v1/payroll-runs/00000000-0000-4000-8000-0000000000bb/pay",
      payload: {},
    });
    expect(pay.json().error?.code).not.toBe("SETTLEMENT_GO_REQUIRED");
    expect(pay.statusCode).toBe(404);

    const awardBatch = await platformStore.createIncentiveAwardBatch({
      tenantId: tenant.id,
      batchNo: `D07-WRONG-SCOPE-${Date.now()}`,
      awardType: "MANUAL",
      period: "2026-11",
      currency: "CNY",
      createdBy: people.requester.id,
      lines: [{
        personId: people.requester.id,
        amount: "100.00",
        legalEntityRef: "ANARI_CN",
      }],
    });
    const award = await app.inject({
      method: "POST",
      url: `/api/v1/incentive-award-batches/${awardBatch.id}/payments`,
      payload: {
        payments: [{
          lineId: awardBatch.lines[0]!.id,
          paymentRef: "D07-WRONG-SCOPE",
          status: "PAID",
          amount: "100.00",
          currency: "CNY",
          legalEntityId: "ANARI_CN",
          accountingPeriod: "2026-11",
          creditAccount: "CASH",
        }],
      },
    });
    expect(award.statusCode).toBe(403);
    expect(award.json().error.code).toBe("SETTLEMENT_GO_REQUIRED");

    // A valid scope is still exact: the same active GO cannot authorize USD
    // or a different legal entity even when the payout category matches.
    await expect(
      requireSettlementGo(
        { authContext: { tenantId: tenant.id } } as never,
        platformStore,
        "PAYROLL",
        { currency: "USD", legalEntityRefs: ["OTHER_ENTITY"] },
      ),
    ).rejects.toThrow("SETTLEMENT_GO_REQUIRED");

    const events = await platformStore.listSettlementGoEvents(tenant.id, decisionId);
    expect(events.map((event) => event.eventType)).toEqual([
      "REQUESTED",
      "FINANCE_APPROVED",
      "MANAGEMENT_APPROVED",
      "LEGAL_APPROVED",
    ]);
    expect(new Set(events.map((event) => event.actorPersonId)).size).toBe(4);
    expect(events.every((event) => event.eventHash.length === 64)).toBe(true);
    expect(events[1]?.previousHash).toBe(events[0]?.eventHash);
    expect(events[2]?.previousHash).toBe(events[1]?.eventHash);
    expect(events[3]?.previousHash).toBe(events[2]?.eventHash);
    expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();

    let protectedOperationRan = false;
    const wrongCurrency = await platformStore.withSettlementGoAuthorization(
      {
        tenantId: tenant.id,
        payoutScope: "PAYROLL",
        resolveScope: async () => ({ currency: "USD", legalEntityRefs: ["ANARI_CN"] }),
      },
      async () => {
        protectedOperationRan = true;
        return "must-not-run";
      },
    );
    expect(wrongCurrency).toEqual({ authorized: false });
    expect(protectedOperationRan).toBe(false);

    const blankCurrency = await platformStore.withSettlementGoAuthorization(
      {
        tenantId: tenant.id,
        payoutScope: "PAYROLL",
        resolveScope: async () => ({ currency: "   ", legalEntityRefs: ["ANARI_CN"] }),
      },
      async () => {
        protectedOperationRan = true;
        return "must-not-run";
      },
    );
    expect(blankCurrency).toEqual({ authorized: false });
    expect(protectedOperationRan).toBe(false);

    for (const legalEntityRefs of [[], ["   "], ["ANARI_OTHER"]]) {
      const missingOrUnapprovedEntity = await platformStore.withSettlementGoAuthorization(
        {
          tenantId: tenant.id,
          payoutScope: "PAYROLL",
          resolveScope: async () => ({ currency: "CNY", legalEntityRefs }),
        },
        async () => {
          protectedOperationRan = true;
          return "must-not-run";
        },
      );
      expect(missingOrUnapprovedEntity).toEqual({ authorized: false });
      expect(protectedOperationRan).toBe(false);
    }

    // Scope fields are part of the REQUESTED event commitment. Even if a
    // storage object is modified in-memory, an old approval cannot authorize it.
    const activeDecision = (await platformStore.listSettlementGoDecisions(tenant.id))
      .find((candidate) => candidate.id === decisionId)!;
    const immutableDecisionMutations: Array<{
      read: () => unknown;
      write: (value: unknown) => void;
      tampered: unknown;
    }> = [
      {
        read: () => activeDecision.pilotAcceptanceRunId,
        write: (value) => { activeDecision.pilotAcceptanceRunId = value as string; },
        tampered: "tampered-pilot-run",
      },
      {
        read: () => activeDecision.cycleId,
        write: (value) => { activeDecision.cycleId = value as string; },
        tampered: "tampered-cycle",
      },
      {
        read: () => activeDecision.reportHash,
        write: (value) => { activeDecision.reportHash = value as string; },
        tampered: "0".repeat(64),
      },
      {
        read: () => activeDecision.sourceSnapshotHash,
        write: (value) => { activeDecision.sourceSnapshotHash = value as string; },
        tampered: "0".repeat(64),
      },
      {
        read: () => activeDecision.evidenceManifestHash,
        write: (value) => { activeDecision.evidenceManifestHash = value as string; },
        tampered: "0".repeat(64),
      },
      {
        read: () => activeDecision.legalEntityRefs,
        write: (value) => { activeDecision.legalEntityRefs = value as string[]; },
        tampered: ["TAMPERED_ENTITY"],
      },
      {
        read: () => activeDecision.currencies,
        write: (value) => { activeDecision.currencies = value as string[]; },
        tampered: ["USD"],
      },
      {
        read: () => activeDecision.payoutScopes,
        write: (value) => { activeDecision.payoutScopes = value as typeof activeDecision.payoutScopes; },
        tampered: ["BOUNTY"],
      },
      {
        read: () => activeDecision.effectiveFrom,
        write: (value) => { activeDecision.effectiveFrom = value as string; },
        tampered: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
      },
      {
        read: () => activeDecision.expiresAt,
        write: (value) => { activeDecision.expiresAt = value as string; },
        tampered: new Date(Date.now() + 48 * 60 * 60_000).toISOString(),
      },
      {
        read: () => activeDecision.requestedBy,
        write: (value) => { activeDecision.requestedBy = value as string; },
        tampered: "tampered-requester",
      },
      {
        read: () => activeDecision.requestedAt,
        write: (value) => { activeDecision.requestedAt = value as string; },
        tampered: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
      },
      {
        read: () => activeDecision.createdAt,
        write: (value) => { activeDecision.createdAt = value as string; },
        tampered: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
      },
    ];
    for (const mutation of immutableDecisionMutations) {
      const original = mutation.read();
      mutation.write(mutation.tampered);
      expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
      mutation.write(original);
      expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();
    }

    const requestedEvent = (await platformStore.listSettlementGoEvents(tenant.id, decisionId))[0]!;
    const originalEntityRefs = [...(requestedEvent.payload.legalEntityRefs as string[])];
    requestedEvent.payload.legalEntityRefs = ["TAMPERED_ENTITY"];
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
    requestedEvent.payload.legalEntityRefs = originalEntityRefs;
    expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();
  });

  it("rejects a rehashed but semantically invalid approval-event chain", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;

    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }
    expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();

    const events = await platformStore.listSettlementGoEvents(tenant.id, decisionId);
    const cases: Array<{
      index: number;
      mutate: (event: SettlementGoEvent) => void;
    }> = [
      { index: 0, mutate: (event) => { event.actorRole = "FINANCE"; } },
      { index: 1, mutate: (event) => { event.actorRole = "MANAGEMENT"; } },
      { index: 1, mutate: (event) => { event.payload.stage = "MANAGEMENT"; } },
      { index: 1, mutate: (event) => { event.payload.status = "APPROVED"; } },
      { index: 1, mutate: (event) => { event.payload.version = 4; } },
      { index: 2, mutate: (event) => { event.actorRole = "FINANCE"; } },
      { index: 2, mutate: (event) => { event.payload.stage = "LEGAL"; } },
      { index: 2, mutate: (event) => { event.payload.status = "APPROVED"; } },
      { index: 2, mutate: (event) => { event.payload.version = 4; } },
      { index: 3, mutate: (event) => { event.actorRole = "MANAGEMENT"; } },
      { index: 3, mutate: (event) => { event.payload.stage = "MANAGEMENT"; } },
      { index: 3, mutate: (event) => { event.payload.status = "MANAGEMENT_APPROVED"; } },
      { index: 3, mutate: (event) => { event.payload.version = 3; } },
    ];

    for (const testCase of cases) {
      const snapshots = events.map((event) => structuredClone(event));
      testCase.mutate(events[testCase.index]!);
      // Recompute the entire chain to prove the runtime checks the event
      // contract itself, not only whether the stored hash became stale.
      rehashEvents(events);
      expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
      for (let index = 0; index < events.length; index += 1) {
        Object.assign(events[index]!, snapshots[index]);
      }
      expect(await platformStore.getActiveSettlementGo(tenant.id)).not.toBeNull();
    }
  });

  it("holds the GO execution lock until the operation finishes before revocation", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }

    let entered!: () => void;
    let release!: () => void;
    const enteredExecution = new Promise<void>((resolve) => { entered = resolve; });
    const executionGate = new Promise<void>((resolve) => { release = resolve; });
    let scopeResolved = false;
    const execution = platformStore.withSettlementGoAuthorization(
      {
        tenantId: tenant.id,
        payoutScope: "PAYROLL",
        resolveScope: async () => {
          scopeResolved = true;
          return { currency: "CNY", legalEntityRefs: ["ANARI_CN"] };
        },
      },
      async () => {
        expect(scopeResolved).toBe(true);
        entered();
        await executionGate;
        return "payout-completed";
      },
    );
    await enteredExecution;

    let snapshotFinished = false;
    const newerSnapshot = platformStore.recordPilotAcceptanceRun({
      tenantId: tenant.id,
      cycleId: CYCLE_ID,
      verdict: "PASS",
      reportHash: "6".repeat(64),
      sourceSnapshotHash: "7".repeat(64),
      evidenceManifestHash: "8".repeat(64),
      report: structuredClone(acceptedReport),
      inputSnapshot: { source: "execution-lock-race" },
      recordedBy: people.requester.id,
    }).then((run) => {
      snapshotFinished = true;
      return run;
    });

    setActor(people.revoker.id, ["manager"]);
    let revokeFinished = false;
    const revocation = platformStore.revokeSettlementGo({
      tenantId: tenant.id,
      decisionId,
      revokedBy: people.revoker.id,
      reason: "revocation must wait for payout lock",
    }).then((decision) => {
      revokeFinished = true;
      return decision;
    });
    await Promise.resolve();
    expect(snapshotFinished).toBe(false);
    expect(revokeFinished).toBe(false);
    release();
    await expect(execution).resolves.toEqual({ authorized: true, value: "payout-completed" });
    await expect(newerSnapshot).resolves.toMatchObject({ cycleId: CYCLE_ID });
    const revoked = await revocation;
    expect(revoked.status).toBe("REVOKED");
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
  });

  it("a stage rejection is terminal and produces an auditable event", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    setActor(people.finance.id, ["finance"]);
    const rejected = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/reject/finance`,
      payload: { reason: "Finance reconciliation incomplete" },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().data.status).toBe("REJECTED");
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
    const events = await platformStore.listSettlementGoEvents(tenant.id, decisionId);
    expect(events.map((event) => event.eventType)).toEqual(["REQUESTED", "REJECTED"]);
  });

  it("revocation immediately returns the tenant to NO-GO", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
      expect(response.statusCode).toBe(200);
    }
    setActor(people.revoker.id, ["manager"]);
    const revoked = await app.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/revoke`,
      payload: { reason: "Bank mandate was suspended" },
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.status).toBe("REVOKED");
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
    expect((await platformStore.listSettlementGoEvents(tenant.id, decisionId)).at(-1)?.eventType).toBe("REVOKED");
  });

  it("a newer pilot snapshot invalidates the previous GO until it is re-approved", async () => {
    const { app, platformStore, tenant, people, setActor } = await setup();
    const pilot = await persistPassingPilotRun(platformStore, tenant.id, people.requester.id);
    const request = await requestGo(app, tenant.id, pilot.id, ["PAYROLL"]);
    const decisionId = request.json().data.id as string;
    for (const [stage, person, role] of [
      ["finance", people.finance, "finance"],
      ["management", people.management, "manager"],
      ["legal", people.legal, "legal"],
    ] as const) {
      setActor(person.id, [role]);
      await app.inject({
        method: "POST",
        url: `/api/v1/platform/tenants/${tenant.id}/settlement-go/${decisionId}/approve/${stage}`,
        payload: {},
      });
    }
    await platformStore.recordPilotAcceptanceRun({
      tenantId: tenant.id,
      cycleId: CYCLE_ID,
      verdict: "PASS",
      reportHash: "4".repeat(64),
      sourceSnapshotHash: "5".repeat(64),
      evidenceManifestHash: "6".repeat(64),
      report: acceptedReport,
      inputSnapshot: { sourceChanged: true },
      recordedBy: people.requester.id,
    });
    expect(await platformStore.getActiveSettlementGo(tenant.id)).toBeNull();
  });
});
