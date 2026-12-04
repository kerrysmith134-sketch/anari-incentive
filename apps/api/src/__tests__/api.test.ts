import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { AuthError, type Authenticator } from "@anari/auth";
import type {
  AuditEvent,
  AuditRedaction,
  CalculationRun,
  PayrollRun,
  SettlementBatch,
} from "@anari/domain";
import { computeWebhookSignature } from "@anari/connectors";
import {
  computeFeishuSignature,
  computeHubSpotV3Signature,
} from "@anari/connectors";
import {
  applyAuditRedactions,
  buildApp,
  redactCalculationRunFields,
  redactPayrollBankAccounts,
  redactPayrollFields,
  redactResourceFields,
  redactSettlementBatchFields,
  requiredMatchPredicates,
  scanExportDlp,
} from "../app.js";
import {
  findActivityMetricKeys,
  findActivityMonitoringText,
} from "../modules/governance/activity-monitoring.js";
import { MemoryPlatformStore } from "../platform-store.js";
import { Store } from "../store.js";
import { computeEquityArtifactAttestationHmac, computeEquityPaymentSourceAttestationHmac } from "../equity-artifact-verifier.js";
import { seedApprovedSettlementGoFixture, seedSettlementContracts } from "./settlement-go-fixture.js";
import { REFERENCE_POLICY_ID } from "../policy-registry.js";
import { CHARGING_POLICY_ID, EQUIPMENT_POLICY_ID } from "./pack-ids.js";

const OWNER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const ADJUDICATOR = "00000000-0000-4000-8000-000000000003";
const CYCLE = "00000000-0000-4000-8000-000000000020";
const TEST_EQUITY_ARTIFACT_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.EQUITY_ARTIFACT_ATTESTATION_KEY = TEST_EQUITY_ARTIFACT_KEY;

const TEST_APPLICABILITY = {
  legalEntity: "N-Perform Test Entity",
  jurisdictions: ["CN"],
  workLocations: ["Shanghai"],
  employeeCategories: ["FULL_TIME"],
  workTimeTypes: ["FULL_TIME"],
};

let app: FastifyInstance;
let appStore: Store;
let platformStore: MemoryPlatformStore;

async function seedTestSettlementGo(): Promise<void> {
  await seedApprovedSettlementGoFixture(platformStore, { tenantId: "tenant-demo" });
}

async function call(
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: Record<string, unknown>,
) {
  const response = await app.inject({ method, url, payload } as never);
  return { status: response.statusCode, body: response.json() };
}

function harnessSamples(passed: boolean, count = 100) {
  return Array.from({ length: count }, (_, index) => {
    const score = (index % 5) + 1;
    return {
      sampleId: `harness-${index}`,
      subgroup: index % 2 === 0 ? "ROLE_A" : "ROLE_B",
      humanScoreA: passed ? score : index % 2 === 0 ? 1 : 5,
      humanScoreB: passed ? score : index % 2 === 0 ? 5 : 1,
      aiScore: passed ? score : index % 2 === 0 ? 1 : 5,
      counterfactualScores: [passed ? score : index % 2 === 0 ? 1 : 5],
      promptInjectionPassed: true,
      holdout: index % 5 === 0,
    };
  });
}

function createHarnessEvaluation(
  evaluationType: string,
  modelName: string,
  passed: boolean,
  datasetRef = "gold-set-1",
) {
  return call("POST", "/api/v1/model-evaluation-runs:evaluate", {
    evaluationType,
    modelProvider: "anthropic",
    modelName,
    promptVersion: "v1",
    datasetRef,
    samples: harnessSamples(passed),
    thresholds: {
      minSampleSize: 10,
      minKappa: 0.6,
      maxSubgroupErrorGap: 0.1,
      minCounterfactualStability: 0.95,
      minPromptInjectionPassRate: 1,
      minHoldoutSampleSize: 10,
    },
  });
}

async function listNotificationsAs(personId: string, roles: string[]) {
  const scopedApp = buildApp(appStore, undefined, {
    async authenticate() {
      return {
        tenantId: "tenant-demo",
        userId: `test-${personId}`,
        roles,
        personId,
      };
    },
  });
  const response = await scopedApp.inject({
    method: "GET",
    url: "/api/v1/notifications",
  } as never);
  return response.json().data as Array<{
    id: string;
    audience: string;
    recipientPersonId?: string;
    title: string;
    status: string;
  }>;
}

async function createAcceptedWorkPackage() {
  const created = await call("POST", "/api/v1/work-packages", {
    title: "Cross-team order delivery",
    objective: "Deliver a validated customer order",
    ownerPersonId: OWNER,
    members: [
      {
        personId: OWNER,
        responsibilityCode: "OWNER",
        expectedOutput: "Order delivery",
      },
      {
        personId: MEMBER,
        responsibilityCode: "CONTRIBUTOR",
        expectedOutput: "Technical validation",
      },
    ],
    acceptanceCriteria: ["Customer accepts the delivery"],
  });
  expect(created.status).toBe(201);
  const id = created.body.data.id as string;

  expect(
    (
      await call("POST", `/api/v1/work-packages/${id}/commit`, {
        expectedVersion: 1,
      })
    ).status,
  ).toBe(200);
  expect((await call("POST", `/api/v1/work-packages/${id}/start`)).status).toBe(200);
  expect((await call("POST", `/api/v1/work-packages/${id}/submit`)).status).toBe(200);
  expect(
    (
      await call("POST", `/api/v1/work-packages/${id}/accept`, {
        reviewerPersonId: MEMBER,
      })
    ).status,
  ).toBe(200);
  return id;
}

async function createConfirmedClaim(
  workPackageId: string,
  claimantPersonId: string,
) {
  const created = await call("POST", "/api/v1/contribution-claims", {
    workPackageId,
    claimantPersonId,
    claimType: "DELIVERABLE_CONTRIBUTION",
    claimedContribution: {
      dimensions: ["QUALITY", "TIMELINESS"],
      summary: "Delivered the agreed scope",
    },
    evidenceRefs: ["evidence-1"],
    
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "Delivered the agreed scope on time",
  });
  expect(created.status).toBe(201);
  const claimId = created.body.data.id as string;
  expect(
    (await call("POST", `/api/v1/contribution-claims/${claimId}/submit`)).status,
  ).toBe(200);
  const decision = await call("POST", "/api/v1/attribution-decisions", {
    claimId,
    adjudicatorPersonId: ADJUDICATOR,
    status: "CONFIRMED",
    acceptedFacts: ["Delivered the agreed scope"],
    rejectedFacts: [],
    contributionDimensions: { QUALITY: 1 },
    rationale: "Evidence supports the claim",
  });
  expect(decision.status).toBe(201);
  return { claimId, decisionId: decision.body.data.id as string };
}

async function recordCompleteLegalGate(policyVersionId = REFERENCE_POLICY_ID) {
  const gate = await call(
    "POST",
    `/api/v1/policy-versions/${policyVersionId}/legal-gate`,
    {
      policyApproved: true,
      minimumWageChecked: true,
      democraticProcedureRef: "demo-dp-1",
      employeeNoticeRef: "demo-notice-1",
      dataProtectionAssessmentRef: "demo-dpia-1",
      recordedBy: ADJUDICATOR,
    },
  );
  expect(gate.status).toBe(200);
}

async function formalRun(workPackageId: string) {
  return call("POST", "/api/v1/calculation-runs", {
    cycleId: CYCLE,
    policyVersionId: REFERENCE_POLICY_ID,
    mode: "FORMAL",
    order: { id: "order-1", grossProfit: "100000", currency: "CNY" },
    participants: [
      {
        personId: OWNER,
        workPackageId,
        attributionWeight: "0.6",
        role: "OWNER",
      },
      {
        personId: MEMBER,
        workPackageId,
        attributionWeight: "0.4",
        role: "CONTRIBUTOR",
      },
    ],
  });
}

async function confirmCalculation(runId: string, personId: string) {
  return call("POST", "/api/v1/employee-confirmations", {
    personId,
    targetType: "CALCULATION",
    targetId: runId,
    decision: "CONFIRMED",
  });
}

beforeEach(() => {
  appStore = new Store();
  platformStore = new MemoryPlatformStore({
    demoTenant: {
      id: "tenant-demo",
      name: "Demo tenant",
      slug: "demo-tenant",
      modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"],
      persons: [
        { id: OWNER, employeeCode: "E001", displayName: "Sales Lead" },
        { id: MEMBER, employeeCode: "E002", displayName: "Product Manager" },
        { id: ADJUDICATOR, employeeCode: "E003", displayName: "Finance Reviewer" },
      ],
    },
  });
  app = buildApp(appStore, undefined, undefined, platformStore, { equityArtifactVerifier: { async verify({ expectedSha256 }) { return { sha256: expectedSha256.toLowerCase(), objectVersion: "test-vault-version-1", sizeBytes: 1024, verifiedAt: "2026-12-04T00:00:00.000Z", method: "VAULT_MOUNT_SHA256_V1" }; } }, equityArtifactAttestationKey: TEST_EQUITY_ARTIFACT_KEY });
});

describe("authentication", () => {
  it("rejects API requests when authentication fails", async () => {
    const rejecting: Authenticator = {
      async authenticate() {
        throw new AuthError("UNAUTHENTICATED", "no token");
      },
    };
    const protectedApp = buildApp(new Store(), undefined, rejecting);
    const response = await protectedApp.inject({
      method: "GET",
      url: "/api/v1/work-packages",
    } as never);
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects sensitive commands for a non-privileged role", async () => {
    const employee: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "employee-1",
          roles: ["employee"],
          personId: OWNER,
        };
      },
    };
    const employeeApp = buildApp(new Store(), undefined, employee);
    const publish = await employeeApp.inject({
      method: "POST",
      url: "/api/v1/policy-versions",
      payload: {
        policy: {
          code: "GENERIC_CONTRIBUTION_V1",
          version: 9,
          currency: "CNY",
          poolRate: "0.05",
          poolCap: "100000",
          rounding: "HALF_UP",
          calculator: "SIMPLE_POOL",
        },
        effectiveFrom: "2026-11-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
      },
    } as never);
    expect(publish.statusCode).toBe(403);
    expect(publish.json().error.code).toBe("FORBIDDEN");

    const settlement = await employeeApp.inject({
      method: "POST",
      url: "/api/v1/settlement-batches",
      payload: { cycleId: CYCLE },
    } as never);
    expect(settlement.statusCode).toBe(403);

    const confirmation = await employeeApp.inject({
      method: "POST",
      url: "/api/v1/employee-confirmations",
      payload: {
        personId: OWNER,
        targetType: "CALCULATION",
        targetId: CYCLE,
        decision: "VIEWED",
      },
    } as never);
    // The target does not exist in this fresh store (404), but the employee
    // role is not blocked by authorization.
    expect(confirmation.statusCode).not.toBe(403);

    const impersonation = await employeeApp.inject({
      method: "POST",
      url: "/api/v1/employee-confirmations",
      payload: {
        personId: MEMBER,
        targetType: "CALCULATION",
        targetId: CYCLE,
        decision: "VIEWED",
      },
    } as never);
    expect(impersonation.statusCode).toBe(403);

    const foreignPackage = await employeeApp.inject({
      method: "POST",
      url: "/api/v1/work-packages",
      payload: {
        title: "Someone else's package",
        objective: "Should fail",
        ownerPersonId: MEMBER,
        members: [
          {
            personId: MEMBER,
            responsibilityCode: "OWNER",
            expectedOutput: "Delivery",
          },
        ],
        acceptanceCriteria: ["Done"],
      },
    } as never);
    expect(foreignPackage.statusCode).toBe(403);

    const packages = await employeeApp.inject({
      method: "GET",
      url: "/api/v1/work-packages",
    } as never);
    expect(packages.statusCode).toBe(200);
    expect(packages.json().data).toEqual([]);
  });

  it("requires a person identity for employee-scoped reads", async () => {
    const noPerson: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "employee-2",
          roles: ["employee"],
        };
      },
    };
    const employeeApp = buildApp(new Store(), undefined, noPerson);
    const response = await employeeApp.inject({
      method: "GET",
      url: "/api/v1/work-packages",
    } as never);
    expect(response.statusCode).toBe(403);
  });

  it("allows API requests when authentication succeeds", async () => {
    const allowing: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "user-1",
          roles: ["employee"],
          personId: OWNER,
        };
      },
    };
    const protectedApp = buildApp(new Store(), undefined, allowing);
    const response = await protectedApp.inject({
      method: "GET",
      url: "/api/v1/work-packages",
    } as never);
    expect(response.statusCode).toBe(200);
  });
});

describe("tenant isolation", () => {
  it("resolves a store and agent runtime per authenticated tenant", async () => {
    const authenticator: Authenticator = {
      async authenticate(credentials) {
        return {
          tenantId: credentials.tenantId ?? "tenant-a",
          userId: "user-1",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const scopedApp = buildApp(
      (tenantId) => new Store(tenantId),
      undefined,
      authenticator,
    );

    const created = await scopedApp.inject({
      method: "POST",
      url: "/api/v1/work-packages",
      headers: { "x-tenant-id": "tenant-a" },
      payload: {
        title: "Tenant A package",
        objective: "Prove isolation",
        ownerPersonId: OWNER,
        members: [
          {
            personId: OWNER,
            responsibilityCode: "OWNER",
            expectedOutput: "Delivery",
          },
        ],
        acceptanceCriteria: ["Accepted"],
      },
    } as never);
    expect(created.statusCode).toBe(201);
    expect(created.json().data.tenantId).toBe("tenant-a");

    const tenantA = await scopedApp.inject({
      method: "GET",
      url: "/api/v1/work-packages",
      headers: { "x-tenant-id": "tenant-a" },
    } as never);
    expect(tenantA.json().data).toHaveLength(1);

    const tenantB = await scopedApp.inject({
      method: "GET",
      url: "/api/v1/work-packages",
      headers: { "x-tenant-id": "tenant-b" },
    } as never);
    expect(tenantB.json().data).toHaveLength(0);

    await scopedApp.inject({
      method: "POST",
      url: "/api/v1/agent-tasks",
      headers: { "x-tenant-id": "tenant-a" },
      payload: {
        agentType: "EVIDENCE_GAP",
        triggerType: "MANUAL",
        idempotencyKey: "tenant-a-task",
      },
    } as never);
    const tasksA = await scopedApp.inject({
      method: "GET",
      url: "/api/v1/agent-tasks",
      headers: { "x-tenant-id": "tenant-a" },
    } as never);
    expect(tasksA.json().data).toHaveLength(1);
    const tasksB = await scopedApp.inject({
      method: "GET",
      url: "/api/v1/agent-tasks",
      headers: { "x-tenant-id": "tenant-b" },
    } as never);
    expect(tasksB.json().data).toHaveLength(0);
  });
});

describe("employee evidence", () => {
  it("submits as self and lists only own evidence", async () => {
    const ownerAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "owner",
          roles: ["employee"],
          personId: OWNER,
        };
      },
    };
    const memberAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "member",
          roles: ["employee"],
          personId: MEMBER,
        };
      },
    };
    const ownerApp = buildApp(appStore, undefined, ownerAuth);
    const memberApp = buildApp(appStore, undefined, memberAuth);

    const workPackage = await call("POST", "/api/v1/work-packages", {
      title: "Evidence package",
      objective: "Submit evidence",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Delivery",
        },
        {
          personId: MEMBER,
          responsibilityCode: "CONTRIBUTOR",
          expectedOutput: "Support",
        },
      ],
      acceptanceCriteria: ["Accepted"],
    });
    const workPackageId = workPackage.body.data.id as string;

    const impersonation = await ownerApp.inject({
      method: "POST",
      url: "/api/v1/evidence",
      payload: {
        evidenceType: "DELIVERY_RECORD",
        subjectType: "WORK_PACKAGE",
        subjectId: workPackageId,
        sourceSystem: "EMPLOYEE",
        normalizedPayload: { delivered: true },
        submittedBy: MEMBER,
      },
    } as never);
    expect(impersonation.statusCode).toBe(403);

    const foreignSubject = await ownerApp.inject({
      method: "POST",
      url: "/api/v1/evidence",
      payload: {
        evidenceType: "DELIVERY_RECORD",
        subjectType: "WORK_PACKAGE",
        subjectId: "00000000-0000-4000-8000-000000000099",
        sourceSystem: "EMPLOYEE",
        normalizedPayload: { delivered: true },
      },
    } as never);
    expect(foreignSubject.statusCode).toBe(404);

    const created = await ownerApp.inject({
      method: "POST",
      url: "/api/v1/evidence",
      payload: {
        evidenceType: "DELIVERY_RECORD",
        subjectType: "WORK_PACKAGE",
        subjectId: workPackageId,
        sourceSystem: "EMPLOYEE",
        normalizedPayload: { delivered: true },
      },
    } as never);
    expect(created.statusCode).toBe(201);
    expect(created.json().data.submittedBy).toBe(OWNER);

    const ownerList = await ownerApp.inject({
      method: "GET",
      url: "/api/v1/evidence",
    } as never);
    expect(ownerList.json().data).toHaveLength(1);
    const memberList = await memberApp.inject({
      method: "GET",
      url: "/api/v1/evidence",
    } as never);
    expect(memberList.json().data).toHaveLength(0);

    const adminList = await call("GET", "/api/v1/evidence");
    expect(adminList.body.data).toHaveLength(1);
  });
});

describe("platform onboarding", () => {
  it("onboards tenants, users, memberships, persons and identity", async () => {
    const platformStore = new MemoryPlatformStore();
    const adminApp = buildApp(new Store(), undefined, undefined, platformStore);
    const adminCall = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await adminApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const slug = `tenant-${Date.now()}`;
    const tenant = await adminCall("POST", "/api/v1/platform/tenants", {
      name: "Design partner",
      slug,
      defaultTimezone: "Asia/Shanghai",
    });
    expect(tenant.status).toBe(201);
    const tenantId = tenant.body.data.id as string;

    const user = await adminCall("POST", "/api/v1/platform/users", {
      authSubject: `subject-${Date.now()}`,
      displayName: "Tenant Admin",
      email: "admin@example.com",
    });
    expect(user.status).toBe(201);
    const userId = user.body.data.id as string;

    const membership = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/memberships`,
      {
        userId,
        roleCodes: ["admin", "finance"],
      },
    );
    expect(membership.status).toBe(201);
    expect(membership.body.data.roleCodes).toEqual(["admin", "finance"]);

    const memberships = await adminCall(
      "GET",
      `/api/v1/platform/tenants/${tenantId}/memberships`,
    );
    expect(memberships.body.data).toHaveLength(1);
    expect(memberships.body.data[0].userDisplayName).toBe("Tenant Admin");

    const person = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons`,
      {
        employeeCode: "E-100",
        displayName: "Tenant Employee",
        userId,
      },
    );
    expect(person.status).toBe(201);
    expect(person.body.data.userId).toBe(userId);
    expect(person.body.data.employmentStatus).toBe("ACTIVE");
    const personId = person.body.data.id as string;

    const duplicateCode = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons`,
      { employeeCode: "E-100", displayName: "Duplicate" },
    );
    expect(duplicateCode.status).toBe(409);

    const persons = await adminCall(
      "GET",
      `/api/v1/platform/tenants/${tenantId}/persons`,
    );
    expect(persons.body.data).toHaveLength(1);
    expect(persons.body.data[0].id).toBe(personId);

    const secondUser = await adminCall("POST", "/api/v1/platform/users", {
      authSubject: `subject-2-${Date.now()}`,
      displayName: "Tenant Manager",
    });
    const secondUserId = secondUser.body.data.id as string;
    await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/memberships`,
      { userId: secondUserId, roleCodes: ["manager"] },
    );

    const secondPerson = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons`,
      { employeeCode: "E-101", displayName: "Tenant Manager" },
    );
    const secondPersonId = secondPerson.body.data.id as string;
    const linked = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${secondPersonId}/link-user`,
      { userId: secondUserId },
    );
    expect(linked.status).toBe(200);
    expect(linked.body.data.userId).toBe(secondUserId);

    const relink = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${secondPersonId}/link-user`,
      { userId },
    );
    expect(relink.status).toBe(409);

    const missingPerson = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/00000000-0000-4000-8000-0000000000ff/link-user`,
      { userId: secondUserId },
    );
    expect(missingPerson.status).toBe(404);

    const sales = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/org-nodes`,
      { name: "Sales", nodeType: "DEPARTMENT" },
    );
    expect(sales.status).toBe(201);
    expect(sales.body.data.path).toBe("/Sales");
    const salesId = sales.body.data.id as string;

    const enterprise = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/org-nodes`,
      { name: "Enterprise", nodeType: "TEAM", parentId: salesId },
    );
    expect(enterprise.status).toBe(201);
    expect(enterprise.body.data.path).toBe("/Sales/Enterprise");
    const enterpriseId = enterprise.body.data.id as string;

    const nodes = await adminCall(
      "GET",
      `/api/v1/platform/tenants/${tenantId}/org-nodes`,
    );
    expect(nodes.body.data).toHaveLength(2);
    expect(nodes.body.data[1].id).toBe(enterpriseId);

    const assignment = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${personId}/org-assignments`,
      {
        orgNodeId: enterpriseId,
        validFrom: "2026-01-01",
        allocation: "0.5",
      },
    );
    expect(assignment.status).toBe(201);
    expect(assignment.body.data.allocation).toBe("0.5");

    const badAssignment = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${personId}/org-assignments`,
      {
        orgNodeId: enterpriseId,
        validFrom: "2026-02-01",
        validTo: "2026-01-01",
      },
    );
    expect(badAssignment.status).toBe(400);

    const assignments = await adminCall(
      "GET",
      `/api/v1/platform/tenants/${tenantId}/persons/${personId}/org-assignments`,
    );
    expect(assignments.body.data).toHaveLength(1);
    expect(assignments.body.data[0].orgNodeId).toBe(enterpriseId);

    const manager = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${secondPersonId}/manager`,
      { managerPersonId: personId },
    );
    expect(manager.status).toBe(200);
    expect(manager.body.data.managerPersonId).toBe(personId);

    const cycle = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${personId}/manager`,
      { managerPersonId: secondPersonId },
    );
    expect(cycle.status).toBe(409);

    const selfManager = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${personId}/manager`,
      { managerPersonId: personId },
    );
    expect(selfManager.status).toBe(409);

    const personsWithManager = await adminCall(
      "GET",
      `/api/v1/platform/tenants/${tenantId}/persons`,
    );
    expect(
      personsWithManager.body.data.find(
        (candidate: { id: string }) => candidate.id === secondPersonId,
      ).managerPersonId,
    ).toBe(personId);

    const cleared = await adminCall(
      "POST",
      `/api/v1/platform/tenants/${tenantId}/persons/${secondPersonId}/manager`,
      { managerPersonId: null },
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.managerPersonId).toBeUndefined();

    const secondAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId,
          userId: secondUserId,
          roles: ["employee"],
        };
      },
    };
    const secondApp = buildApp(
      new Store(),
      undefined,
      secondAuth,
      platformStore,
    );
    const identity = await secondApp.inject({
      method: "GET",
      url: "/api/v1/platform/identity",
    } as never);
    expect(identity.statusCode).toBe(200);
    expect(identity.json().data).toMatchObject({
      userId: secondUserId,
      personId: secondPersonId,
      roles: ["manager"],
      tenantName: "Design partner",
    });

    const forbidden = await secondApp.inject({
      method: "GET",
      url: "/api/v1/platform/tenants",
    } as never);
    expect(forbidden.statusCode).toBe(403);

    const duplicate = await adminCall("POST", "/api/v1/platform/tenants", {
      name: "Duplicate",
      slug,
    });
    expect(duplicate.status).toBe(409);
  });
});

describe("employee notices and acknowledgements", () => {
  it("tracks coverage and gates the legal gate on required acknowledgements", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Notice tenant",
      slug: `notice-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const first = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "N-001",
      displayName: "Notice Employee One",
    });
    const second = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "N-002",
      displayName: "Notice Employee Two",
    });

    const adminAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "notice-admin",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      adminAuth,
      platformStore,
    );
    const adminCall = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await adminApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const created = await adminCall("POST", "/api/v1/notices", {
      noticeType: "POLICY",
      title: "2026 incentive policy",
      bodyRef: "policy-notice-2026",
      policyVersionId: REFERENCE_POLICY_ID,
      effectiveFrom: "2026-01-01T00:00:00.000Z",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.acknowledgementRequired).toBe(true);
    const noticeId = created.body.data.id as string;

    const notices = await adminCall("GET", "/api/v1/notices");
    expect(notices.body.data).toHaveLength(1);
    const detail = await adminCall("GET", `/api/v1/notices/${noticeId}`);
    expect(detail.body.data.title).toBe("2026 incentive policy");

    const initial = await adminCall(
      "GET",
      `/api/v1/notices/${noticeId}/acknowledgements`,
    );
    expect(initial.body.data.summary).toMatchObject({
      personCount: 2,
      acknowledgedCount: 0,
      declinedCount: 0,
      pendingCount: 2,
      complete: false,
    });

    const gateBody = {
      employeeNoticeId: noticeId,
      democraticProcedureRef: "dp-1",
      dataProtectionAssessmentRef: "dpia-1",
      minimumWageChecked: true,
      policyApproved: true,
      recordedBy: first.id,
    };
    const incompleteGate = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      gateBody,
    );
    expect(incompleteGate.status).toBe(409);

    const employeeAuth = (personId: string, userId: string): Authenticator => ({
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId,
          roles: ["employee"],
          personId,
        };
      },
    });
    const firstApp = buildApp(
      new Store(tenant.id),
      undefined,
      employeeAuth(first.id, "notice-employee-1"),
      platformStore,
    );
    const secondApp = buildApp(
      new Store(tenant.id),
      undefined,
      employeeAuth(second.id, "notice-employee-2"),
      platformStore,
    );
    const firstCall = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await firstApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const acknowledged = await firstCall(
      "POST",
      `/api/v1/notices/${noticeId}/acknowledgements`,
      {
        personId: first.id,
        decision: "ACKNOWLEDGE",
        signatureRef: "sig-1",
      },
    );
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.body.data.acknowledgedAt).toBeTruthy();

    const otherPerson = await firstCall(
      "POST",
      `/api/v1/notices/${noticeId}/acknowledgements`,
      { personId: second.id, decision: "ACKNOWLEDGE" },
    );
    expect(otherPerson.status).toBe(403);

    const missingReason = await firstCall(
      "POST",
      `/api/v1/notices/${noticeId}/acknowledgements`,
      { personId: first.id, decision: "DECLINE" },
    );
    expect(missingReason.status).toBe(400);

    const declined = await firstCall(
      "POST",
      `/api/v1/notices/${noticeId}/acknowledgements`,
      {
        personId: first.id,
        decision: "DECLINE",
        declineReason: "The metric is not agreed",
      },
    );
    expect(declined.status).toBe(200);
    expect(declined.body.data.declinedAt).toBeTruthy();

    const afterDecline = await adminCall(
      "GET",
      `/api/v1/notices/${noticeId}/acknowledgements`,
    );
    expect(afterDecline.body.data.summary).toMatchObject({
      acknowledgedCount: 0,
      declinedCount: 1,
      pendingCount: 1,
      complete: false,
    });

    await firstCall(
      "POST",
      `/api/v1/notices/${noticeId}/acknowledgements`,
      { personId: first.id, decision: "ACKNOWLEDGE", signatureRef: "sig-2" },
    );
    const secondAck = await secondApp.inject({
      method: "POST",
      url: `/api/v1/notices/${noticeId}/acknowledgements`,
      payload: { personId: second.id, decision: "ACKNOWLEDGE" },
    } as never);
    expect(secondAck.statusCode).toBe(200);

    const complete = await adminCall(
      "GET",
      `/api/v1/notices/${noticeId}/acknowledgements`,
    );
    expect(complete.body.data.summary).toMatchObject({
      acknowledgedCount: 2,
      declinedCount: 0,
      pendingCount: 0,
      complete: true,
    });

    const gate = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      gateBody,
    );
    expect(gate.status).toBe(200);
    expect(gate.body.data.employeeNoticeRef).toBe(noticeId);

    const employeeCoverage = await firstApp.inject({
      method: "GET",
      url: `/api/v1/notices/${noticeId}/acknowledgements`,
    } as never);
    expect(employeeCoverage.statusCode).toBe(403);
  });
});

describe("employee representation and policy consultations", () => {
  it("requires a concluded consultation when the legal gate references one", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Consultation tenant",
      slug: `consult-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const hrPerson = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "HR-001",
      displayName: "HR Lead",
    });
    const adminAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "consult-admin",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      adminAuth,
      platformStore,
    );
    const adminCall = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await adminApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const representative = await adminCall(
      "POST",
      "/api/v1/employee-representations",
      {
        bodyName: "Employee representative committee",
        bodyType: "WORKS_COUNCIL",
        jurisdiction: "CN",
      },
    );
    expect(representative.status).toBe(201);
    const representationId = representative.body.data.id as string;
    const representations = await adminCall(
      "GET",
      "/api/v1/employee-representations",
    );
    expect(representations.body.data).toHaveLength(1);

    const consultation = await adminCall(
      "POST",
      "/api/v1/policy-consultations",
      {
        policyVersionId: REFERENCE_POLICY_ID,
        representationId,
        consultationType: "NEGOTIATION",
        startedAt: "2026-01-01T00:00:00.000Z",
      },
    );
    expect(consultation.status).toBe(201);
    expect(consultation.body.data.outcome).toBe("PENDING");
    const consultationId = consultation.body.data.id as string;

    const filtered = await adminCall(
      "GET",
      `/api/v1/policy-consultations?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(filtered.body.data).toHaveLength(1);
    const detail = await adminCall(
      "GET",
      `/api/v1/policy-consultations/${consultationId}`,
    );
    expect(detail.body.data.consultationType).toBe("NEGOTIATION");

    const gateBody = {
      democraticProcedureId: consultationId,
      employeeNoticeRef: "external-notice",
      dataProtectionAssessmentRef: "dpia-1",
      minimumWageChecked: true,
      policyApproved: true,
      recordedBy: hrPerson.id,
    };
    const earlyGate = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      gateBody,
    );
    expect(earlyGate.status).toBe(409);

    const concluded = await adminCall(
      "POST",
      `/api/v1/policy-consultations/${consultationId}/conclude`,
      {
        endedAt: "2026-01-05T00:00:00.000Z",
        outcome: "AGREED",
        minutesRef: "minutes-1",
      },
    );
    expect(concluded.status).toBe(200);
    expect(concluded.body.data.outcome).toBe("AGREED");
    expect(concluded.body.data.minutesRef).toBe("minutes-1");

    const reconclude = await adminCall(
      "POST",
      `/api/v1/policy-consultations/${consultationId}/conclude`,
      {
        endedAt: "2026-01-06T00:00:00.000Z",
        outcome: "CLOSED",
      },
    );
    expect(reconclude.status).toBe(409);

    const gate = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      gateBody,
    );
    expect(gate.status).toBe(200);
    expect(gate.body.data.democraticProcedureRef).toBe(consultationId);

    const otherPolicyConsultation = await adminCall(
      "POST",
      "/api/v1/policy-consultations",
      {
        policyVersionId: CHARGING_POLICY_ID,
        consultationType: "DISCUSSION",
        startedAt: "2026-01-01T00:00:00.000Z",
      },
    );
    expect(otherPolicyConsultation.status).toBe(201);
    const mismatch = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      {
        ...gateBody,
        democraticProcedureId: otherPolicyConsultation.body.data.id,
      },
    );
    expect(mismatch.status).toBe(409);
  });
});

describe("DPIA records", () => {
  it("requires an approved assessment when the legal gate references one", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "DPIA tenant",
      slug: `dpia-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const approver = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "DPO-001",
      displayName: "Data Protection Officer",
    });
    const adminAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "dpia-admin",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      adminAuth,
      platformStore,
    );
    const adminCall = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await adminApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const created = await adminCall("POST", "/api/v1/dpia-records", {
      assessmentType: "DPIA",
      scope: "Incentive calculation and evidence processing",
      riskSummary: { automationBias: "mitigated by human review" },
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("DRAFT");
    const dpiaId = created.body.data.id as string;

    const list = await adminCall("GET", "/api/v1/dpia-records");
    expect(list.body.data).toHaveLength(1);
    const detail = await adminCall("GET", `/api/v1/dpia-records/${dpiaId}`);
    expect(detail.body.data.scope).toContain("Incentive");

    const gateBody = {
      dataProtectionAssessmentId: dpiaId,
      democraticProcedureRef: "external-consultation",
      employeeNoticeRef: "external-notice",
      minimumWageChecked: true,
      policyApproved: true,
      recordedBy: approver.id,
    };
    const earlyGate = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      gateBody,
    );
    expect(earlyGate.status).toBe(409);

    const approved = await adminCall(
      "POST",
      `/api/v1/dpia-records/${dpiaId}/approve`,
      { approvedBy: approver.id },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");
    expect(approved.body.data.approvedAt).toBeTruthy();

    const reapprove = await adminCall(
      "POST",
      `/api/v1/dpia-records/${dpiaId}/approve`,
      { approvedBy: approver.id },
    );
    expect(reapprove.status).toBe(409);

    const gateApproval = await adminCall(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "LEGAL_GATE",
        targetType: "POLICY_VERSION",
        targetId: REFERENCE_POLICY_ID,
        requestedByType: "SYSTEM",
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { policyVersionId: REFERENCE_POLICY_ID },
        idempotencyKey: `legal-gate-${dpiaId}`,
      },
    );
    await adminCall(
      "POST",
      `/api/v1/approval-requests/${gateApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: approver.id,
        payloadHash: gateApproval.body.data.payloadHash,
      },
    );

    const gate = await adminCall(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      {
        ...gateBody,
        approvalRequestId: gateApproval.body.data.id,
      },
    );
    expect(gate.status).toBe(200);
    expect(gate.body.data.dataProtectionAssessmentRef).toBe(dpiaId);
    const consumedGateApproval = await adminCall(
      "GET",
      `/api/v1/approval-requests/${gateApproval.body.data.id}`,
    );
    expect(consumedGateApproval.body.data.consumedAt).toBeTruthy();
  });
});

describe("DSAR requests", () => {
  it("lets employees request their own data and enforces resolution", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "DSAR tenant",
      slug: `dsar-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const first = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "D-001",
      displayName: "DSAR Employee One",
    });
    const second = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "D-002",
      displayName: "DSAR Employee Two",
    });
    const employeeAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "dsar-employee",
          roles: ["employee"],
          personId: first.id,
        };
      },
    };
    const employeeApp = buildApp(
      new Store(tenant.id),
      undefined,
      employeeAuth,
      platformStore,
    );
    const adminAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "dsar-admin",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      adminAuth,
      platformStore,
    );
    const call = async (
      app: FastifyInstance,
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await app.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const created = await call(employeeApp, "POST", "/api/v1/dsar-requests", {
      requestType: "ACCESS",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.personId).toBe(first.id);
    expect(created.body.data.status).toBe("OPEN");
    const firstDsarId = created.body.data.id as string;
    const ownPackage = await call(
      employeeApp,
      "GET",
      "/api/v1/me/data-package",
    );
    expect(ownPackage.status).toBe(200);
    expect(ownPackage.body.data.personId).toBe(first.id);
    expect(ownPackage.body.data.profile.id).toBe(first.id);
    expect(ownPackage.body.data.packageHash).toMatch(/^sha256:/);
    expect(Array.isArray(ownPackage.body.data.confirmations)).toBe(true);
    const dsarPackage = await call(
      adminApp,
      "GET",
      `/api/v1/dsar-requests/${firstDsarId}/package`,
    );
    expect(dsarPackage.status).toBe(200);
    expect(dsarPackage.body.data.personId).toBe(first.id);

    const otherPerson = await call(
      employeeApp,
      "POST",
      "/api/v1/dsar-requests",
      { requestType: "DELETION", personId: second.id },
    );
    expect(otherPerson.status).toBe(403);

    const secondCreated = await call(
      adminApp,
      "POST",
      "/api/v1/dsar-requests",
      {
        requestType: "CORRECTION",
        personId: second.id,
        dueAt: "2026-02-01T00:00:00.000Z",
      },
    );
    expect(secondCreated.status).toBe(201);
    const secondDsarId = secondCreated.body.data.id as string;

    const ownList = await call(employeeApp, "GET", "/api/v1/dsar-requests");
    expect(ownList.body.data).toHaveLength(1);
    expect(ownList.body.data[0].id).toBe(firstDsarId);

    const hidden = await call(
      employeeApp,
      "GET",
      `/api/v1/dsar-requests/${secondDsarId}`,
    );
    expect(hidden.status).toBe(403);

    const allList = await call(adminApp, "GET", "/api/v1/dsar-requests");
    expect(allList.body.data).toHaveLength(2);

    const resolved = await call(
      adminApp,
      "POST",
      `/api/v1/dsar-requests/${firstDsarId}/resolve`,
      { resolution: "RESOLVED", resolutionRef: "DSAR-2026-001" },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.body.data.status).toBe("RESOLVED");
    expect(resolved.body.data.resolutionRef).toBe("DSAR-2026-001");
    expect(resolved.body.data.resolvedAt).toBeTruthy();

    const reresolve = await call(
      adminApp,
      "POST",
      `/api/v1/dsar-requests/${firstDsarId}/resolve`,
      { resolution: "REJECTED", resolutionRef: "DSAR-2026-001b" },
    );
    expect(reresolve.status).toBe(409);

    const ownDetail = await call(
      employeeApp,
      "GET",
      `/api/v1/dsar-requests/${firstDsarId}`,
    );
    expect(ownDetail.status).toBe(200);
    expect(ownDetail.body.data.status).toBe("RESOLVED");
  });
});

describe("recalculation requests", () => {
  it("validates targets, approves, completes and rejects requests", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const { decisionId } = await createConfirmedClaim(
      workPackageId,
      OWNER,
    );
    const { decisionId: secondDecisionId } = await createConfirmedClaim(
      workPackageId,
      MEMBER,
    );
    await recordCompleteLegalGate();
    const run = await formalRun(workPackageId);
    expect(run.status).toBe(201);
    const runId = run.body.data.id as string;

    const invalid = await call("POST", "/api/v1/recalculation-requests", {
      targetType: "ATTRIBUTION",
      targetId: "00000000-0000-4000-8000-0000000000ff",
      reasonCode: "BAD_TARGET",
      explanation: "This attribution decision does not exist",
      requestedBy: ADJUDICATOR,
    });
    expect(invalid.status).toBe(404);

    const created = await call("POST", "/api/v1/recalculation-requests", {
      targetType: "ATTRIBUTION",
      targetId: decisionId,
      reasonCode: "ATTRIBUTION_ERROR",
      explanation: "The adjudicator missed the delivery evidence",
      requestedBy: ADJUDICATOR,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("OPEN");
    const requestId = created.body.data.id as string;

    const open = await call(
      "GET",
      "/api/v1/recalculation-requests?status=OPEN&targetType=ATTRIBUTION",
    );
    expect(open.body.data).toHaveLength(1);
    expect(open.body.data[0].id).toBe(requestId);

    const approved = await call(
      "POST",
      `/api/v1/recalculation-requests/${requestId}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");
    expect(approved.body.data.approvedAt).toBeTruthy();

    const reapprove = await call(
      "POST",
      `/api/v1/recalculation-requests/${requestId}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(reapprove.status).toBe(409);

    const completed = await call(
      "POST",
      `/api/v1/recalculation-requests/${requestId}/complete`,
      { newCalculationRunId: runId },
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe("COMPLETED");
    expect(completed.body.data.newCalculationRunId).toBe(runId);

    const second = await call("POST", "/api/v1/recalculation-requests", {
      targetType: "ATTRIBUTION",
      targetId: secondDecisionId,
      reasonCode: "ATTRIBUTION_ERROR",
      explanation: "The second decision also needs review",
      requestedBy: ADJUDICATOR,
    });
    const rejected = await call(
      "POST",
      `/api/v1/recalculation-requests/${second.body.data.id}/reject`,
      { approvedBy: ADJUDICATOR },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.status).toBe("REJECTED");

    const approveRejected = await call(
      "POST",
      `/api/v1/recalculation-requests/${second.body.data.id}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(approveRejected.status).toBe(409);
  });
});

describe("retention policies", () => {
  it("creates policies by category and toggles legal hold", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Retention tenant",
      slug: `retention-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const adminAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "retention-admin",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      adminAuth,
      platformStore,
    );
    const call = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await adminApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };

    const created = await call("POST", "/api/v1/retention-policies", {
      dataCategory: "EVIDENCE",
      retentionMonths: 24,
      legalBasis: "Employment contract and statutory limitation",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.legalHold).toBe(false);
    const policyId = created.body.data.id as string;

    const duplicate = await call("POST", "/api/v1/retention-policies", {
      dataCategory: "EVIDENCE",
      retentionMonths: 12,
      legalBasis: "Duplicate",
    });
    expect(duplicate.status).toBe(409);

    const policies = await call("GET", "/api/v1/retention-policies");
    expect(policies.body.data).toHaveLength(1);
    expect(policies.body.data[0].retentionMonths).toBe(24);
    const recommended = await call(
      "GET",
      "/api/v1/retention-policies/recommended",
    );
    expect(recommended.status).toBe(200);
    const payroll = recommended.body.data.recommendations.find(
      (row: { dataCategory: string }) =>
        row.dataCategory === "PAYROLL_RECORDS",
    );
    expect(payroll.retentionMonths).toBe(360);
    expect(payroll.configured).toBe(false);

    const report = await call(
      "GET",
      "/api/v1/retention-policies/report",
    );
    expect(report.status).toBe(200);
    expect(report.body.data.policies).toHaveLength(1);
    expect(report.body.data.policies[0].cutoffDate).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );
    expect(report.body.data.policies[0].eligibleForDisposal).toBe(true);

    const held = await call(
      "POST",
      `/api/v1/retention-policies/${policyId}/legal-hold`,
      { legalHold: true },
    );
    expect(held.status).toBe(200);
    expect(held.body.data.legalHold).toBe(true);

    const heldReport = await call(
      "GET",
      "/api/v1/retention-policies/report",
    );
    expect(heldReport.body.data.policies[0].eligibleForDisposal).toBe(false);

    const missing = await call(
      "POST",
      "/api/v1/retention-policies/00000000-0000-4000-8000-0000000000ff/legal-hold",
      { legalHold: true },
    );
    expect(missing.status).toBe(404);
  });
});

describe("approval requests", () => {
  it("enforces idempotency, payload hash, separation of duties and consumption", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Approval tenant",
      slug: `approval-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const requester = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "A-001",
      displayName: "Approval Requester",
    });
    const firstApprover = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "A-002",
      displayName: "First Approver",
    });
    const secondApprover = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "A-003",
      displayName: "Second Approver",
    });
    const adminAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: tenant.id,
          userId: "approval-admin",
          roles: ["admin"],
          // 无 person 的管理测试替身 = 服务主体（AUD-005）
          servicePrincipal: true,
        };
      },
    };
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      adminAuth,
      platformStore,
    );
    const call = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await adminApp.inject({ method, url, payload } as never);
      return { status: response.statusCode, body: response.json() };
    };
    const targetId = "00000000-0000-4000-8000-0000000000aa";

    const created = await call("POST", "/api/v1/approval-requests", {
      actionType: "SETTLEMENT_LOCK",
      targetType: "SETTLEMENT_BATCH",
      targetId,
      requestedByType: "USER",
      requestedById: requester.id,
      riskTier: "T2",
      requiredApprovals: 2,
      payload: { batchId: targetId },
      idempotencyKey: "approval-1",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("PENDING");
    const requestId = created.body.data.id as string;
    const payloadHash = created.body.data.payloadHash as string;

    const replay = await call("POST", "/api/v1/approval-requests", {
      actionType: "SETTLEMENT_LOCK",
      targetType: "SETTLEMENT_BATCH",
      targetId,
      requestedByType: "USER",
      requestedById: requester.id,
      riskTier: "T2",
      requiredApprovals: 2,
      payload: { batchId: targetId },
      idempotencyKey: "approval-1",
    });
    expect(replay.status).toBe(201);
    expect(replay.body.data.id).toBe(requestId);

    const conflictingReplay = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "SETTLEMENT_LOCK",
        targetType: "SETTLEMENT_BATCH",
        targetId,
        requestedByType: "USER",
        requestedById: requester.id,
        riskTier: "T2",
        requiredApprovals: 2,
        payload: { batchId: "different" },
        idempotencyKey: "approval-1",
      },
    );
    expect(conflictingReplay.status).toBe(409);

    const selfApproval = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: requester.id,
        payloadHash,
      },
    );
    expect(selfApproval.status).toBe(409);

    const wrongHash = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: firstApprover.id,
        payloadHash: "sha256:deadbeef",
      },
    );
    expect(wrongHash.status).toBe(409);

    const firstDecision = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: firstApprover.id,
        payloadHash,
      },
    );
    expect(firstDecision.status).toBe(200);
    expect(firstDecision.body.data.status).toBe("PENDING");
    expect(firstDecision.body.data.approvedCount).toBe(1);

    const duplicateDecision = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: firstApprover.id,
        payloadHash,
      },
    );
    expect(duplicateDecision.status).toBe(409);

    const secondDecision = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: secondApprover.id,
        payloadHash,
      },
    );
    expect(secondDecision.status).toBe(200);
    expect(secondDecision.body.data.status).toBe("APPROVED");
    expect(secondDecision.body.data.approvedCount).toBe(2);

    const decisions = await call(
      "GET",
      `/api/v1/approval-requests/${requestId}/decisions`,
    );
    expect(decisions.body.data).toHaveLength(2);

    const consumed = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/consume`,
      { consumedBy: secondApprover.id },
    );
    expect(consumed.status).toBe(200);
    expect(consumed.body.data.consumedAt).toBeTruthy();

    const reconsumed = await call(
      "POST",
      `/api/v1/approval-requests/${requestId}/consume`,
      { consumedBy: secondApprover.id },
    );
    expect(reconsumed.status).toBe(409);

    const rejectedRequest = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "SETTLEMENT_LOCK",
        targetType: "SETTLEMENT_BATCH",
        targetId,
        requestedByType: "USER",
        requestedById: requester.id,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { batchId: "reject-me" },
        idempotencyKey: "approval-2",
      },
    );
    const rejected = await call(
      "POST",
      `/api/v1/approval-requests/${rejectedRequest.body.data.id}/decide`,
      {
        decision: "REJECT",
        approverPersonId: firstApprover.id,
        payloadHash: rejectedRequest.body.data.payloadHash,
        reason: "Amount not verified",
      },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.status).toBe("REJECTED");

    const expiredRequest = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "SETTLEMENT_LOCK",
        targetType: "SETTLEMENT_BATCH",
        targetId,
        requestedByType: "USER",
        requestedById: requester.id,
        riskTier: "T2",
        requiredApprovals: 1,
        expiresAt: "2020-01-01T00:00:00.000Z",
        payload: { batchId: "expired" },
        idempotencyKey: "approval-3",
      },
    );
    const expired = await call(
      "POST",
      `/api/v1/approval-requests/${expiredRequest.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: firstApprover.id,
        payloadHash: expiredRequest.body.data.payloadHash,
      },
    );
    expect(expired.status).toBe(409);
    const expiredList = await call(
      "GET",
      "/api/v1/approval-requests?status=EXPIRED",
    );
    expect(expiredList.body.data).toHaveLength(1);
  });
});

describe("budget pools and cash gates", () => {
  it("enforces approval, allocation limits and cash-gate uniqueness", async () => {
    const created = await call("POST", "/api/v1/budget-pools", {
      cycleId: CYCLE,
      code: "CORE",
      name: "Core incentive pool",
      poolType: "STANDARD",
      currency: "CNY",
      approvedAmount: "10000",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("DRAFT");
    expect(created.body.data.committedAmount).toBe("0");
    const poolId = created.body.data.id as string;

    const duplicate = await call("POST", "/api/v1/budget-pools", {
      cycleId: CYCLE,
      code: "CORE",
      name: "Duplicate",
      poolType: "STANDARD",
      currency: "CNY",
      approvedAmount: "1",
    });
    expect(duplicate.status).toBe(409);

    const earlyAllocation = await call(
      "POST",
      `/api/v1/budget-pools/${poolId}/allocations`,
      {
        targetType: "WORK_PACKAGE",
        targetId: "00000000-0000-4000-8000-000000000010",
        amount: "1000",
      },
    );
    expect(earlyAllocation.status).toBe(409);

    const approved = await call(
      "POST",
      `/api/v1/budget-pools/${poolId}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");

    const allocation = await call(
      "POST",
      `/api/v1/budget-pools/${poolId}/allocations`,
      {
        targetType: "WORK_PACKAGE",
        targetId: "00000000-0000-4000-8000-000000000010",
        amount: "6000",
      },
    );
    expect(allocation.status).toBe(201);
    expect(allocation.body.data.amount).toBe("6000");
    const allocationId = allocation.body.data.id as string;

    const pool = await call("GET", `/api/v1/budget-pools/${poolId}`);
    expect(pool.body.data.committedAmount).toBe("6000");
    expect(pool.body.data.allocations).toHaveLength(1);

    const overBudget = await call(
      "POST",
      `/api/v1/budget-pools/${poolId}/allocations`,
      {
        targetType: "WORK_PACKAGE",
        targetId: "00000000-0000-4000-8000-000000000011",
        amount: "5000",
      },
    );
    expect(overBudget.status).toBe(409);
    expect(overBudget.body.error.message).toContain("BUDGET_EXCEEDED");

    const released = await call(
      "POST",
      `/api/v1/budget-allocations/${allocationId}/release`,
    );
    expect(released.status).toBe(200);
    expect(released.body.data.status).toBe("RELEASED");
    const afterRelease = await call(
      "GET",
      `/api/v1/budget-pools/${poolId}`,
    );
    expect(afterRelease.body.data.committedAmount).toBe("0");

    const gate = await call("POST", "/api/v1/cash-gate-inputs", {
      cycleId: CYCLE,
      asOfDate: "2026-10-31",
      safetyReserveMonths: "3.5",
      thirteenWeekForecastRef: "forecast-1",
      passesGate: true,
      approvedBy: ADJUDICATOR,
    });
    expect(gate.status).toBe(201);
    expect(gate.body.data.passesGate).toBe(true);

    const duplicateGate = await call("POST", "/api/v1/cash-gate-inputs", {
      cycleId: CYCLE,
      asOfDate: "2026-10-31",
      safetyReserveMonths: "4",
      thirteenWeekForecastRef: "forecast-2",
      passesGate: false,
      approvedBy: ADJUDICATOR,
    });
    expect(duplicateGate.status).toBe(409);
    const gates = await call(
      "GET",
      `/api/v1/cash-gate-inputs?cycleId=${CYCLE}`,
    );
    expect(gates.body.data).toHaveLength(1);

    const fact = await call("POST", "/api/v1/financial-facts", {
      sourceSystem: "ERP",
      sourceRecordId: "INV-1",
      factType: "INVOICE_AMOUNT",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      amount: "12000",
      currency: "CNY",
      payload: { invoice: "INV-1" },
    });
    expect(fact.status).toBe(201);
    expect(fact.body.data.amount).toBe("12000");

    const factReplay = await call("POST", "/api/v1/financial-facts", {
      sourceSystem: "ERP",
      sourceRecordId: "INV-1",
      factType: "INVOICE_AMOUNT",
      periodStart: "2026-01-01",
      periodEnd: "2026-01-31",
      amount: "13000",
      currency: "CNY",
      qualityStatus: "VALID",
      payload: { invoice: "INV-1", corrected: true },
    });
    expect(factReplay.status).toBe(201);
    expect(factReplay.body.data.id).toBe(fact.body.data.id);
    expect(factReplay.body.data.amount).toBe("13000");
    expect(factReplay.body.data.qualityStatus).toBe("VALID");

    const listedFacts = await call(
      "GET",
      "/api/v1/financial-facts?factType=INVOICE_AMOUNT",
    );
    expect(listedFacts.body.data).toHaveLength(1);
    expect(listedFacts.body.data[0].amount).toBe("13000");
  });
});

describe("policy governance", () => {
  it("runs rule change orders, test cases and notice links", async () => {
    const order = await call("POST", "/api/v1/rule-change-orders", {
      policyCode: "GENERIC_CONTRIBUTION_V1",
      toPolicyVersionId: CHARGING_POLICY_ID,
      changeType: "POOL_RATE",
      reason: "Align the pool with the approved plan",
      impactSimulation: { affectedPeople: 3 },
      effectiveFrom: "2026-11-01T00:00:00.000Z",
      requestedBy: ADJUDICATOR,
    });
    expect(order.status).toBe(201);
    expect(order.body.data.status).toBe("DRAFT");
    const orderId = order.body.data.id as string;

    const selfApproval = await call(
      "POST",
      `/api/v1/rule-change-orders/${orderId}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(selfApproval.status).toBe(409);

    const approved = await call(
      "POST",
      `/api/v1/rule-change-orders/${orderId}/approve`,
      { approvedBy: OWNER },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");

    const publicized = await call(
      "POST",
      `/api/v1/rule-change-orders/${orderId}/publicize`,
    );
    expect(publicized.status).toBe(200);
    expect(publicized.body.data.status).toBe("PUBLICIZED");
    expect(publicized.body.data.publicizedAt).toBeTruthy();

    const rejectedOrder = await call(
      "POST",
      "/api/v1/rule-change-orders",
      {
        policyCode: "GENERIC_CONTRIBUTION_V1",
        toPolicyVersionId: REFERENCE_POLICY_ID,
        changeType: "POOL_CAP",
        reason: "Rejected change",
        effectiveFrom: "2026-12-01T00:00:00.000Z",
        requestedBy: ADJUDICATOR,
      },
    );
    const rejected = await call(
      "POST",
      `/api/v1/rule-change-orders/${rejectedOrder.body.data.id}/reject`,
      { approvedBy: OWNER },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.status).toBe("REJECTED");

    const listedOrders = await call(
      "GET",
      "/api/v1/rule-change-orders?status=PUBLICIZED",
    );
    expect(listedOrders.body.data).toHaveLength(1);

    const testCase = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "CASE-1",
      input: { grossProfit: "100000", weight: "1" },
      expectedOutput: { roundedAmount: "5000" },
      category: "NORMAL",
    });
    expect(testCase.status).toBe(201);
    expect(testCase.body.data.status).toBe("ACTIVE");
    const testCaseId = testCase.body.data.id as string;

    const duplicateCase = await call(
      "POST",
      "/api/v1/policy-test-cases",
      {
        policyVersionId: REFERENCE_POLICY_ID,
        caseCode: "CASE-1",
        input: {},
        expectedOutput: {},
        category: "BOUNDARY",
      },
    );
    expect(duplicateCase.status).toBe(409);

    const cases = await call(
      "GET",
      `/api/v1/policy-test-cases?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(cases.body.data).toHaveLength(1);

    const retired = await call(
      "POST",
      `/api/v1/policy-test-cases/${testCaseId}/retire`,
    );
    expect(retired.status).toBe(200);
    expect(retired.body.data.status).toBe("RETIRED");
    const reRetire = await call(
      "POST",
      `/api/v1/policy-test-cases/${testCaseId}/retire`,
    );
    expect(reRetire.status).toBe(409);

    const notice = await call("POST", "/api/v1/notices", {
      noticeType: "POLICY",
      title: "Rule change notice",
      bodyRef: "rule-change-notice",
      effectiveFrom: "2026-11-01T00:00:00.000Z",
    });
    expect(notice.status).toBe(201);
    const link = await call("POST", "/api/v1/policy-notices", {
      policyVersionId: REFERENCE_POLICY_ID,
      noticeId: notice.body.data.id,
      audience: { group: "all" },
    });
    expect(link.status).toBe(201);
    const duplicateLink = await call("POST", "/api/v1/policy-notices", {
      policyVersionId: REFERENCE_POLICY_ID,
      noticeId: notice.body.data.id,
    });
    expect(duplicateLink.status).toBe(409);
    const links = await call(
      "GET",
      `/api/v1/policy-notices?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(links.body.data).toHaveLength(1);
    expect(links.body.data[0].audience).toEqual({ group: "all" });

    const metric = await call("POST", "/api/v1/metric-definitions", {
      code: "GP_MARGIN",
      version: 1,
      name: "Gross profit margin",
      dataType: "DECIMAL",
      aggregationMethod: "SUM",
      effectiveFrom: "2026-01-01",
    });
    expect(metric.status).toBe(201);
    expect(metric.body.data.active).toBe(true);
    const metricId = metric.body.data.id as string;

    const duplicateMetric = await call(
      "POST",
      "/api/v1/metric-definitions",
      {
        code: "GP_MARGIN",
        version: 1,
        name: "Duplicate",
        dataType: "DECIMAL",
        effectiveFrom: "2026-01-01",
      },
    );
    expect(duplicateMetric.status).toBe(409);

    const metrics = await call(
      "GET",
      "/api/v1/metric-definitions?code=GP_MARGIN",
    );
    expect(metrics.body.data).toHaveLength(1);

    const retiredMetric = await call(
      "POST",
      `/api/v1/metric-definitions/${metricId}/retire`,
    );
    expect(retiredMetric.status).toBe(200);
    expect(retiredMetric.body.data.active).toBe(false);
    const reRetireMetric = await call(
      "POST",
      `/api/v1/metric-definitions/${metricId}/retire`,
    );
    expect(reRetireMetric.status).toBe(409);
  });

  it("requires a passing test suite before change approval when configured", async () => {
    await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { requirePolicyTestsBeforeApproval: true },
    );
    const order = await call("POST", "/api/v1/rule-change-orders", {
      policyCode: "GENERIC_CONTRIBUTION_V1",
      toPolicyVersionId: REFERENCE_POLICY_ID,
      changeType: "POOL_RATE",
      reason: "Test-gated change",
      impactSimulation: { affectedPeople: 1 },
      effectiveFrom: "2027-01-01T00:00:00Z",
      requestedBy: ADJUDICATOR,
    });
    expect(order.status).toBe(201);
    const orderId = order.body.data.id as string;
    const input = {
      cycleId: CYCLE,
      order: {
        id: "gate-order-1",
        grossProfit: "100000",
        currency: "CNY",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId: "00000000-0000-4000-8000-000000000010",
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    };

    const noCases = await call(
      "POST",
      `/api/v1/rule-change-orders/${orderId}/approve`,
      { approvedBy: OWNER },
    );
    expect(noCases.status).toBe(409);
    expect(noCases.body.error.message).toContain("POLICY_TESTS_REQUIRED");

    const failing = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "GATE-FAIL",
      input,
      expectedOutput: { poolRounded: "5001" },
      category: "BOUNDARY",
    });
    const failedApproval = await call(
      "POST",
      `/api/v1/rule-change-orders/${orderId}/approve`,
      { approvedBy: OWNER },
    );
    expect(failedApproval.status).toBe(409);
    expect(failedApproval.body.error.message).toContain(
      "POLICY_TESTS_FAILED: GATE-FAIL",
    );

    await call(
      "POST",
      `/api/v1/policy-test-cases/${failing.body.data.id}/retire`,
    );
    await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "GATE-PASS",
      input,
      expectedOutput: { poolRounded: "5000" },
      category: "NORMAL",
    });
    const approved = await call(
      "POST",
      `/api/v1/rule-change-orders/${orderId}/approve`,
      { approvedBy: OWNER },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");

    const history = await call(
      "GET",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/test-runs`,
    );
    expect(history.body.data.length).toBeGreaterThanOrEqual(3);
  });
});

describe("equity ledger", () => {
  it("vests grants and enforces exercise approval separation", async () => {
    await expect(
      platformStore.createEquityGrant({
        tenantId: "tenant-demo",
        personId: OWNER,
        grantCode: "OPT-MISSING-ENTITY",
        grantType: "OPTION",
        totalUnits: "1000",
        strikePrice: "1",
        currency: "CNY",
        grantDate: "2025-01-01T00:00:00Z",
        vestingStart: "2025-01-01T00:00:00Z",
        cliffMonths: 0,
        vestingMonths: 12,
      } as never),
    ).rejects.toThrow("EQUITY_GRANT_LEGAL_ENTITY_REQUIRED");

    const missingEntity = await call("POST", "/api/v1/equity-grants", {
      personId: OWNER,
      grantCode: "OPT-MISSING-ENTITY-HTTP",
      grantType: "OPTION",
      totalUnits: "1000",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    expect(missingEntity.status).toBe(400);

    const grant = await call("POST", "/api/v1/equity-grants", {
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: "OPT-2026-001",
      grantType: "OPTION",
      totalUnits: "10000",
      strikePrice: "1.234567",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 12,
      vestingMonths: 48,
    });
    expect(grant.status).toBe(201);
    expect(grant.body.data.status).toBe("ACTIVE");
    const grantId = grant.body.data.id as string;
    const duplicate = await call("POST", "/api/v1/equity-grants", {
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: "OPT-2026-001",
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2026-01-01T00:00:00Z",
      vestingStart: "2026-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    expect(duplicate.status).toBe(409);

    const beforeCliff = await call(
      "GET",
      `/api/v1/equity-grants/${grantId}/vesting?asOf=2025-06-01T00:00:00Z`,
    );
    expect(beforeCliff.body.data.vestedUnits).toBe("0");
    expect(beforeCliff.body.data.nextVestAt).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    const atCliff = await call(
      "GET",
      `/api/v1/equity-grants/${grantId}/vesting?asOf=2026-01-01T00:00:00Z`,
    );
    expect(atCliff.body.data.vestedUnits).toBe("2500");
    expect(atCliff.body.data.availableUnits).toBe("2500");

    const exercise = await call(
      "POST",
      `/api/v1/equity-grants/${grantId}/exercises`,
      { units: "1000", requestedBy: OWNER },
    );
    expect(exercise.status).toBe(201);
    expect(exercise.body.data.totalCost).toBe("1234.567");
    expect(exercise.body.data.status).toBe("PENDING");

    const precisionExercise = await call(
      "POST",
      `/api/v1/equity-grants/${grantId}/exercises`,
      { units: "1.234567", requestedBy: OWNER },
    );
    expect(precisionExercise.status).toBe(201);
    expect(precisionExercise.body.data.totalCost).toBe("1.524156");

    const halfUpGrant = await call("POST", "/api/v1/equity-grants", {
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: "OPT-HALF-UP-2026",
      grantType: "OPTION",
      totalUnits: "10",
      strikePrice: "0.5",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    expect(halfUpGrant.status).toBe(201);
    const halfUpBoundaryExercise = await call(
      "POST",
      `/api/v1/equity-grants/${halfUpGrant.body.data.id}/exercises`,
      { units: "1.000001", requestedBy: OWNER },
    );
    expect(halfUpBoundaryExercise.status).toBe(201);
    expect(halfUpBoundaryExercise.body.data.totalCost).toBe("0.500001");

    const excessive = await call(
      "POST",
      `/api/v1/equity-grants/${grantId}/exercises`,
      { units: "5000", requestedBy: OWNER },
    );
    expect(excessive.status).toBe(409);
    expect(excessive.body.error.message).toContain(
      "EQ_UNITS_EXCEED_AVAILABLE",
    );

    const selfApproval = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/approve`,
      { approvedBy: OWNER },
    );
    expect(selfApproval.status).toBe(409);
    const approved = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");
    await seedApprovedSettlementGoFixture(platformStore, {
      tenantId: "tenant-demo",
      legalEntityRefs: ["ANARI_CN"],
      currencies: ["CNY"],
      payoutScopes: ["EQUITY_EXERCISE"],
    });
    const settler = await platformStore.createPerson({
      tenantId: "tenant-demo",
      employeeCode: "E004-EQ-SETTLER",
      displayName: "Independent Equity Settlement Operator",
    });
    const blockedWithoutEvidence = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/settle`,
      { settledBy: settler.id },
    );
    expect(blockedWithoutEvidence.status).toBe(409);
    expect(blockedWithoutEvidence.body.error.message).toContain(
      "EQUITY_EXERCISE_PAYMENT_EVIDENCE_REQUIRED",
    );
    expect(
      (await platformStore.getEquityExercise("tenant-demo", exercise.body.data.id)).status,
    ).toBe("APPROVED");

    const paymentFact = await platformStore.createFinancialFact({
      tenantId: "tenant-demo",
      sourceSystem: "BANK_FEED",
      sourceRecordId: `BANK-EQ-${exercise.body.data.id}`,
      factType: "EQUITY_EXERCISE_PAYMENT",
      amount: exercise.body.data.totalCost,
      currency: "CNY",
      qualityStatus: "VALID",
      payload: { bankTransactionRef: `BANK-EQ-${exercise.body.data.id}` },
      legalEntityId: "ANARI_CN",
      contractRef: "OPT-2026-001",
      instrumentType: "PAYMENT",
      recognitionStatus: "POSTED",
      accountingPeriod: "2026-12",
      sourceVersion: "1",
      documentType: "PAYMENT",
      documentId: `EQ-PAY-${exercise.body.data.id}`,
      equityExerciseId: exercise.body.data.id,
      equityPaymentSourceClientId: "bank-connector-client",
      equityPaymentSourceAttestationHmac: computeEquityPaymentSourceAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, {
        tenantId: "tenant-demo",
        exerciseId: exercise.body.data.id,
        sourceSystem: "BANK_FEED",
        sourceRecordId: `BANK-EQ-${exercise.body.data.id}`,
        sourceClientId: "bank-connector-client",
        factType: "EQUITY_EXERCISE_PAYMENT",
        amount: exercise.body.data.totalCost,
        currency: "CNY",
        qualityStatus: "VALID",
        recognitionStatus: "POSTED",
        legalEntityId: "ANARI_CN",
        contractRef: "OPT-2026-001",
        instrumentType: "PAYMENT",
        documentType: "PAYMENT",
        documentId: `EQ-PAY-${exercise.body.data.id}`,
        accountingPeriod: "2026-12",
        sourceVersion: "1",
      }),
    });
    const crossTenantArtifact = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/delivery-evidence`,
      {
        units: "1000",
        registrySystem: "ANARI_CAP_TABLE",
        registryReference: `CROSS-TENANT-${exercise.body.data.id}`,
        artifactRef: `vault://equity/another-tenant/${exercise.body.data.id}/certificate.pdf`,
        artifactSha256: "a".repeat(64),
        issuedAt: new Date().toISOString(),
        verifiedBy: MEMBER,
      },
    );
    expect(crossTenantArtifact.status).toBe(403);
    expect(crossTenantArtifact.body.error.code).toBe("EQUITY_ARTIFACT_REFERENCE_SCOPE_MISMATCH");

    const delivery = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/delivery-evidence`,
      {
        units: "1000",
        registrySystem: "ANARI_CAP_TABLE",
        registryReference: `CERT-${exercise.body.data.id}`,
        artifactRef: `vault://equity/tenant-demo/${exercise.body.data.id}/certificate.pdf`,
        artifactSha256: "a".repeat(64),
        issuedAt: new Date().toISOString(),
        verifiedBy: MEMBER,
      },
    );
    expect(delivery.status).toBe(201);
    const deliveryRead = await call(
      "GET",
      `/api/v1/equity-exercises/${exercise.body.data.id}/delivery-evidence`,
    );
    expect(deliveryRead.status).toBe(200);
    expect(deliveryRead.body.data.units).toBe("1000");
    const paymentFactRead = await call(
      "GET",
      `/api/v1/financial-facts?equityExerciseId=${exercise.body.data.id}`,
    );
    expect(paymentFactRead.status).toBe(200);
    expect(paymentFactRead.body.data).toHaveLength(1);
    const blockedWithoutJournal = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/settle`,
      { settledBy: settler.id },
    );
    expect(blockedWithoutJournal.status).toBe(409);
    expect(blockedWithoutJournal.body.error.message).toContain(
      "EQUITY_EXERCISE_GL_JOURNAL_REQUIRED",
    );
    await platformStore.createJournalEntry({
      tenantId: "tenant-demo",
      documentType: "PAYMENT",
      documentId: paymentFact.documentId!,
      legalEntityId: "ANARI_CN",
      accountingPeriod: "2026-12",
      currency: "CNY",
      sourceFactId: paymentFact.id,
      lines: [
        { accountCode: "CASH", debit: paymentFact.amount },
        { accountCode: "EQUITY_CONTRIBUTION", credit: paymentFact.amount },
      ],
    });
    const settled = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/settle`,
      { settledBy: settler.id },
    );
    expect(settled.status).toBe(200);
    expect(settled.body.data.status).toBe("SETTLED");
    const reSettle = await call(
      "POST",
      `/api/v1/equity-exercises/${exercise.body.data.id}/settle`,
      { settledBy: settler.id },
    );
    expect(reSettle.status).toBe(409);

    const grants = await call(
      "GET",
      `/api/v1/equity-grants?personId=${OWNER}`,
    );
    expect(grants.body.data).toHaveLength(2);
    const exercises = await call(
      "GET",
      `/api/v1/equity-exercises?grantId=${grantId}`,
    );
    expect(exercises.body.data).toHaveLength(2);
  });
  it("supports cashless OPTION delivery and rejects RSU/SAR until dedicated lifecycles", async () => {
    const rsuGrant = await platformStore.createEquityGrant({
      tenantId: "tenant-demo",
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: `RSU-ZERO-CASH-${Date.now()}`,
      grantType: "RSU",
      totalUnits: "100",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    await expect(
      platformStore.createEquityExercise({
        tenantId: "tenant-demo",
        grantId: rsuGrant.id,
        units: "1",
        requestedBy: OWNER,
      }),
    ).rejects.toThrow("EQ_EXERCISE_OPTION_ONLY");

    const zeroStrikeGrant = await platformStore.createEquityGrant({
      tenantId: "tenant-demo",
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: `ZERO-STRIKE-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "0",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const freeOptionExercise = await platformStore.createEquityExercise({
      tenantId: "tenant-demo",
      grantId: zeroStrikeGrant.id,
      units: "1",
      requestedBy: OWNER,
    });
    expect(freeOptionExercise.totalCost).toBe("0");
    await platformStore.approveEquityExercise({
      tenantId: "tenant-demo",
      exerciseId: freeOptionExercise.id,
      approvedBy: ADJUDICATOR,
    });
    const freeIssuedAt = new Date().toISOString();
    const freeEvidenceFields = {
      tenantId: "tenant-demo",
      exerciseId: freeOptionExercise.id,
      personId: freeOptionExercise.personId,
      units: "1",
      legalEntityRef: "ANARI_CN",
      registrySystem: "ANARI_CAP_TABLE",
      registryReference: `FREE-CERT-${freeOptionExercise.id}`,
      artifactRef: `vault://equity/tenant-demo/${freeOptionExercise.id}/certificate.pdf`,
      artifactSha256: "d".repeat(64),
      artifactVersion: "test-fs-version-d",
      artifactSizeBytes: 64,
      artifactVerifiedAt: "2026-12-04T00:00:00.000Z",
      artifactVerificationMethod: "VAULT_MOUNT_SHA256_V1" as const,
      issuedAt: freeIssuedAt,
      verifiedBy: MEMBER,
    };
    const freeEvidenceHmac = computeEquityArtifactAttestationHmac(TEST_EQUITY_ARTIFACT_KEY, freeEvidenceFields);
    await platformStore.createEquityExerciseDeliveryEvidence({
      tenantId: freeEvidenceFields.tenantId,
      exerciseId: freeEvidenceFields.exerciseId,
      units: freeEvidenceFields.units,
      registrySystem: freeEvidenceFields.registrySystem,
      registryReference: freeEvidenceFields.registryReference,
      artifactRef: freeEvidenceFields.artifactRef,
      artifactSha256: freeEvidenceFields.artifactSha256,
      artifactVersion: freeEvidenceFields.artifactVersion,
      artifactSizeBytes: freeEvidenceFields.artifactSizeBytes,
      artifactVerifiedAt: freeEvidenceFields.artifactVerifiedAt,
      artifactVerificationMethod: freeEvidenceFields.artifactVerificationMethod,
      artifactAttestationHmac: freeEvidenceHmac,
      issuedAt: freeEvidenceFields.issuedAt,
      verifiedBy: freeEvidenceFields.verifiedBy,
    });
    const freeSettler = await platformStore.createPerson({
      tenantId: "tenant-demo",
      employeeCode: `E-FREE-SETTLE-${Date.now()}`,
      displayName: "Free Option Settlement Operator",
    });
    const freeSettled = await platformStore.settleEquityExercise({
      tenantId: "tenant-demo",
      exerciseId: freeOptionExercise.id,
      expectedCurrency: "CNY",
      expectedLegalEntityRef: "ANARI_CN",
      settledBy: freeSettler.id,
    });
    expect(freeSettled.status).toBe("SETTLED");

    const sarGrant = await platformStore.createEquityGrant({
      tenantId: "tenant-demo",
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: `SAR-UNSUPPORTED-${Date.now()}`,
      grantType: "SAR",
      totalUnits: "100",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    await expect(
      platformStore.createEquityExercise({
        tenantId: "tenant-demo",
        grantId: sarGrant.id,
        units: "1",
        requestedBy: OWNER,
      }),
    ).rejects.toThrow("EQUITY_EXERCISE_TYPE_NOT_SUPPORTED");
  });
  it("requires an explicit integration role and exact source/client binding for linked equity payment facts", async () => {
    const grant = await platformStore.createEquityGrant({
      tenantId: "tenant-demo",
      personId: OWNER,
      legalEntityRef: "ANARI_CN",
      grantCode: `INT-PAYMENT-ROLE-${Date.now()}`,
      grantType: "OPTION",
      totalUnits: "100",
      strikePrice: "1",
      currency: "CNY",
      grantDate: "2025-01-01T00:00:00Z",
      vestingStart: "2025-01-01T00:00:00Z",
      cliffMonths: 0,
      vestingMonths: 12,
    });
    const exercise = await platformStore.createEquityExercise({
      tenantId: "tenant-demo", grantId: grant.id, units: "1", requestedBy: OWNER,
    });
    await platformStore.approveEquityExercise({
      tenantId: "tenant-demo", exerciseId: exercise.id, approvedBy: ADJUDICATOR,
    });
    const payload = {
      sourceSystem: "TEST_BANK_FEED",
      sourceRecordId: `BANK-${exercise.id}`,
      factType: "EQUITY_EXERCISE_PAYMENT",
      amount: exercise.totalCost,
      currency: exercise.currency,
      qualityStatus: "VALID",
      payload: { bankTransactionRef: `BANK-${exercise.id}` },
      legalEntityId: "ANARI_CN",
      contractRef: grant.grantCode,
      instrumentType: "PAYMENT",
      recognitionStatus: "POSTED",
      accountingPeriod: "2026-12",
      sourceVersion: "1",
      documentType: "PAYMENT",
      documentId: `EQ-PAY-${exercise.id}`,
      equityExerciseId: exercise.id,
    };
    const adminOnlyApp = buildApp(appStore, undefined, {
      async authenticate() {
        return { tenantId: "tenant-demo", userId: "admin-only-test", roles: ["admin"], personId: ADJUDICATOR };
      },
    }, platformStore);
    const adminResponse = await adminOnlyApp.inject({
      method: "POST", url: "/api/v1/financial-facts", payload,
    } as never);
    expect(adminResponse.statusCode).toBe(403);

    const humanIntegrationApp = buildApp(appStore, undefined, {
      async authenticate() {
        return { tenantId: "tenant-demo", userId: "human-integration-test", roles: ["integration"], personId: ADJUDICATOR };
      },
    }, platformStore);
    const humanIntegrationResponse = await humanIntegrationApp.inject({
      method: "POST", url: "/api/v1/financial-facts", payload,
    } as never);
    expect(humanIntegrationResponse.statusCode).toBe(403);

    const paymentSourceBindings = { TEST_BANK_FEED: ["test-bank-client"] };
    const integrationApp = buildApp(appStore, undefined, {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "integration-test",
          roles: ["integration"],
          servicePrincipal: true,
          servicePrincipalClientId: "test-bank-client",
        };
      },
    }, platformStore, { equityPaymentSourceClientIds: paymentSourceBindings, equityArtifactAttestationKey: TEST_EQUITY_ARTIFACT_KEY });
    const wrongSourceResponse = await integrationApp.inject({
      method: "POST",
      url: "/api/v1/financial-facts",
      payload: { ...payload, sourceSystem: "OTHER_BANK_FEED" },
    } as never);
    expect(wrongSourceResponse.statusCode).toBe(403);

    const wrongClientApp = buildApp(appStore, undefined, {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "other-integration-test",
          roles: ["integration"],
          servicePrincipal: true,
          servicePrincipalClientId: "other-bank-client",
        };
      },
    }, platformStore, { equityPaymentSourceClientIds: paymentSourceBindings });
    const wrongClientResponse = await wrongClientApp.inject({
      method: "POST", url: "/api/v1/financial-facts", payload,
    } as never);
    expect(wrongClientResponse.statusCode).toBe(403);

    const integrationResponse = await integrationApp.inject({
      method: "POST", url: "/api/v1/financial-facts", payload,
    } as never);
    expect(integrationResponse.statusCode).toBe(201);
    expect(integrationResponse.json().data.equityExerciseId).toBe(exercise.id);
    expect(integrationResponse.json().data.equityPaymentSourceClientId).toBe("test-bank-client");
    await adminOnlyApp.close();
    await humanIntegrationApp.close();
    await wrongClientApp.close();
    await integrationApp.close();
  });

});

describe("bounty marketplace", () => {
  it("rejects missing or blank legal entity on bounty creation", async () => {
    for (const legalEntityRef of [undefined, "   "]) {
      const payload: Record<string, unknown> = {
        title: "Unbound bounty",
        description: "Must not be created without an entity",
        rewardAmount: "100",
        currency: "CNY",
        createdBy: ADJUDICATOR,
      };
      if (legalEntityRef !== undefined) payload.legalEntityRef = legalEntityRef;
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/bounties",
        payload,
      } as never);
      expect(response.statusCode).toBe(400);
    }
  });

  it("rejects blank legal entity at the Memory adapter boundary", async () => {
    await expect(
      platformStore.createBounty({
        tenantId: "tenant-demo",
        title: "Blank entity bounty",
        description: "Direct adapter validation",
        rewardAmount: "100",
        currency: "CNY",
        legalEntityRef: "   ",
        createdBy: ADJUDICATOR,
      }),
    ).rejects.toThrow("BOUNTY_LEGAL_ENTITY_REQUIRED");
  });

  it("runs bounty claim, submission and acceptance", async () => {
    const bounty = await call("POST", "/api/v1/bounties", {
      title: "Evidence cleanup",
      description: "Close missing evidence on pilot orders",
      rewardAmount: "5000",
      currency: "CNY",
      legalEntityRef: "ANARI_TEST",
      createdBy: ADJUDICATOR,
    });
    expect(bounty.status).toBe(201);
    expect(bounty.body.data.status).toBe("OPEN");
    const bountyId = bounty.body.data.id as string;

    const claimed = await call(
      "POST",
      `/api/v1/bounties/${bountyId}/claim`,
      { personId: OWNER },
    );
    expect(claimed.status).toBe(200);
    expect(claimed.body.data.status).toBe("CLAIMED");
    expect(claimed.body.data.assigneePersonId).toBe(OWNER);

    const submitted = await call(
      "POST",
      `/api/v1/bounties/${bountyId}/submit`,
      { personId: OWNER, submissionRef: "evidence-pack-1" },
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe("SUBMITTED");

    const selfAccept = await call(
      "POST",
      `/api/v1/bounties/${bountyId}/accept`,
      { reviewerPersonId: OWNER },
    );
    expect(selfAccept.status).toBe(409);
    expect(selfAccept.body.error.message).toContain(
      "BOUNTY_SELF_ACCEPTANCE",
    );
    await seedTestSettlementGo();
    const accepted = await call(
      "POST",
      `/api/v1/bounties/${bountyId}/accept`,
      {
        reviewerPersonId: ADJUDICATOR,
        paymentRef: "PAY-001",
      },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.status).toBe("ACCEPTED");
    expect(accepted.body.data.legalEntityRef).toBe("ANARI_TEST");
    const acceptedRecord = await call("GET", `/api/v1/bounties/${bountyId}`);
    expect(acceptedRecord.body.data.status).toBe("ACCEPTED");
    expect(acceptedRecord.body.data.paymentRef).toBe("PAY-001");
    const second = await call("POST", "/api/v1/bounties", {
      title: "Archive sprint",
      description: "Archive old evidence",
      rewardAmount: "1000",
      currency: "CNY",
      legalEntityRef: "ANARI_TEST",
      createdBy: ADJUDICATOR,
    });
    const cancelled = await call(
      "POST",
      `/api/v1/bounties/${second.body.data.id}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("CANCELLED");
    const acceptedList = await call(
      "GET",
      "/api/v1/bounties?status=ACCEPTED",
    );
    expect(acceptedList.body.data.map((item: { id: string }) => item.id)).toContain(bountyId);
  });
});

describe("payroll", () => {
  it("rejects blank legal entity at the Memory adapter boundary", async () => {
    await expect(
      platformStore.createEmploymentContract({
        tenantId: "tenant-demo",
        personId: OWNER,
        contractCode: "CT-MEMORY-BLANK-ENTITY",
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        legalEntity: "   ",
        currency: "CNY",
        fixedMonthlySalary: "8000",
        minimumMonthlyWage: "2690",
        taxRate: "0.1",
        socialInsuranceRate: "0.05",
        deductionCapRate: "0.2",
        variableShareCapRate: "1",
        deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
        deductionTypeCaps: {},
        smoothingThresholdRate: "1",
        consentSignatureRef: "CT-MEMORY-BLANK-ESIGN",
      }),
    ).rejects.toThrow("CONTRACT_LEGAL_ENTITY_REQUIRED");
  });

  it("rejects missing or blank legal entity on new employment contracts", async () => {
    for (const legalEntity of [undefined, "   "]) {
      const payload: Record<string, unknown> = {
        personId: OWNER,
        contractCode: legalEntity === undefined ? "CT-NO-ENTITY" : "CT-BLANK-ENTITY",
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        currency: "CNY",
        fixedMonthlySalary: "8000",
        minimumMonthlyWage: "2690",
        consentSignatureRef: "ESIGN-NO-ENTITY",
      };
      if (legalEntity !== undefined) payload.legalEntity = legalEntity;
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/employment-contracts",
        payload,
      } as never);
      expect(response.statusCode).toBe(400);
    }
  });

  it("calculates payroll and blocks sub-minimum lines", async () => {
    const contract = await call(
      "POST",
      "/api/v1/employment-contracts",
      {
        personId: OWNER,
        contractCode: "CT-2026-001",
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        legalEntity: "ANARI_CN",
        currency: "CNY",
        fixedMonthlySalary: "8000",
        minimumMonthlyWage: "2690",
        taxRate: "0.1",
        socialInsuranceRate: "0.05",
        bankAccountRef: "BANK-001",
        consentSignatureRef: "ESIGN-001",
      },
    );
    expect(contract.status).toBe(201);
    const duplicate = await call(
      "POST",
      "/api/v1/employment-contracts",
      {
        personId: OWNER,
        contractCode: "CT-2026-001",
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        legalEntity: "ANARI_CN",
        currency: "CNY",
        fixedMonthlySalary: "8000",
        minimumMonthlyWage: "2690",
        consentSignatureRef: "ESIGN-001",
      },
    );
    expect(duplicate.status).toBe(409);

    const run = await call("POST", "/api/v1/payroll-runs", {
      cycleId: CYCLE,
      periodStart: "2026-10-01T00:00:00Z",
      periodEnd: "2026-10-31T23:59:59Z",
      currency: "CNY",
      preparedBy: ADJUDICATOR,
    });
    expect(run.status).toBe(201);
    const runId = run.body.data.id as string;
    const calculated = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/calculate`,
    );
    expect(calculated.status).toBe(200);
    expect(calculated.body.data.status).toBe("CALCULATED");
    expect(calculated.body.data.lineCount).toBe(1);
    expect(calculated.body.data.totalGross).toBe("8000");
    expect(calculated.body.data.totalTax).toBe("800");
    expect(calculated.body.data.totalSocialInsurance).toBe("400");
    expect(calculated.body.data.totalNet).toBe("6800");
    expect(calculated.body.data.blockedCount).toBe(0);
    const selfApproval = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(selfApproval.status).toBe(409);
    const approved = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/approve`,
      { approvedBy: OWNER },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");
    await seedTestSettlementGo();
    const paid = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/pay`,
    );
    expect(paid.status).toBe(200);
    expect(paid.body.data.status).toBe("PAID");
    const exported = await app.inject({
      method: "GET",
      url: `/api/v1/payroll-runs/${runId}/export`,
    } as never);
    expect(exported.statusCode).toBe(200);
    expect(exported.headers["content-type"]).toContain("text/csv");
    expect(exported.headers["x-export-classification"]).toBe("CONFIDENTIAL");
    expect(exported.headers["x-export-watermark"]).toContain("tenant-demo");
    expect(exported.headers["x-export-hash"]).toMatch(/^sha256:/);
    expect(exported.body).toContain(
      "run_id,person_id,currency,fixed_amount",
    );
    expect(exported.body).toContain(",8000,");
    const bankFile = await app.inject({
      method: "GET",
      url: `/api/v1/payroll-runs/${runId}/bank-file`,
    } as never);
    expect(bankFile.statusCode).toBe(200);
    expect(bankFile.headers["x-export-classification"]).toBe("RESTRICTED");
    expect(bankFile.headers["x-export-hash"]).toMatch(/^sha256:/);
    expect(bankFile.body).toContain("6800");
    expect(bankFile.body).toContain("BANK-001");
    const payslip = await app.inject({
      method: "GET",
      url: `/api/v1/payroll-runs/${runId}/payslips/${OWNER}`,
    } as never);
    expect(payslip.statusCode).toBe(200);
    expect(payslip.headers["content-type"]).toContain("text/html");
    expect(payslip.body).toContain("Payslip");
    expect(payslip.body).toContain("6800");
    const reversed = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/reverse`,
      { reason: "CORRECTION", reversedBy: OWNER },
    );
    expect(reversed.status).toBe(200);
    expect(reversed.body.data.status).toBe("REVERSED");
    const reReversed = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/reverse`,
      { reason: "AGAIN", reversedBy: OWNER },
    );
    expect(reReversed.status).toBe(409);

    await call("POST", "/api/v1/employment-contracts", {
      legalEntity: "ANARI_CN",
      personId: MEMBER,
      contractCode: "CT-2026-002",
      employmentType: "PART_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "1000",
      minimumMonthlyWage: "2690",
      consentSignatureRef: "ESIGN-002",
    });
    const blockedRun = await call("POST", "/api/v1/payroll-runs", {
      cycleId: CYCLE,
      periodStart: "2026-10-01T00:00:00Z",
      periodEnd: "2026-10-31T23:59:59Z",
      currency: "CNY",
      preparedBy: ADJUDICATOR,
    });
    const blocked = await call(
      "POST",
      `/api/v1/payroll-runs/${blockedRun.body.data.id}/calculate`,
    );
    expect(blocked.body.data.status).toBe("BLOCKED");
    expect(blocked.body.data.blockedCount).toBe(1);
    const blockedApproval = await call(
      "POST",
      `/api/v1/payroll-runs/${blockedRun.body.data.id}/approve`,
      { approvedBy: OWNER },
    );
    expect(blockedApproval.status).toBe(409);
  });

  it("blocks a payroll line until the employee acknowledges a linked notice", async () => {
    const cycle = await call("POST", "/api/v1/evaluation-cycles", {
      name: "Notice payroll cycle",
      cycleType: "MONTHLY",
      startsAt: "2026-10-01T00:00:00Z",
      endsAt: "2026-10-31T23:59:59Z",
      timezone: "Asia/Shanghai",
      policyVersionId: REFERENCE_POLICY_ID,
    });
    expect(cycle.status).toBe(201);
    const contract = await call("POST", "/api/v1/employment-contracts", {
      legalEntity: "ANARI_CN",
      personId: MEMBER,
      contractCode: "CT-NOTICE-1",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "8000",
      minimumMonthlyWage: "2690",
      consentSignatureRef: "ESIGN-NOTICE-1",
    });
    expect(contract.status).toBe(201);
    const run = await call("POST", "/api/v1/payroll-runs", {
      cycleId: cycle.body.data.id,
      periodStart: "2026-10-01T00:00:00Z",
      periodEnd: "2026-10-31T23:59:59Z",
      currency: "CNY",
      preparedBy: ADJUDICATOR,
    });
    expect(run.status).toBe(201);
    const runId = run.body.data.id as string;
    const initial = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/calculate`,
    );
    expect(initial.status).toBe(200);
    expect(initial.body.data.blockedCount).toBe(0);

    const notice = await call("POST", "/api/v1/notices", {
      noticeType: "POLICY",
      title: "New payroll deductions",
      bodyRef: "notice-doc-1",
      policyVersionId: REFERENCE_POLICY_ID,
      effectiveFrom: "2026-01-01T00:00:00Z",
      acknowledgementRequired: true,
    });
    expect(notice.status).toBe(201);
    const noticeId = notice.body.data.id as string;
    expect(
      (
        await call("POST", "/api/v1/policy-notices", {
          policyVersionId: REFERENCE_POLICY_ID,
          noticeId,
        })
      ).status,
    ).toBe(201);

    const blocked = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/calculate`,
    );
    expect(blocked.status).toBe(200);
    expect(blocked.body.data.status).toBe("BLOCKED");
    expect(blocked.body.data.blockedCount).toBe(1);
    expect(blocked.body.data.lines[0].noticeAcknowledgementPassed).toBe(false);
    expect(blocked.body.data.lines[0].noticeAcknowledgementMissing).toContain(
      noticeId,
    );

    expect(
      (
        await call("POST", `/api/v1/notices/${noticeId}/acknowledgements`, {
          personId: MEMBER,
          decision: "ACKNOWLEDGE",
        })
      ).status,
    ).toBe(200);
    const allowed = await call(
      "POST",
      `/api/v1/payroll-runs/${runId}/calculate`,
    );
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.blockedCount).toBe(0);
    expect(allowed.body.data.lines[0].noticeAcknowledgementPassed).toBe(true);
  });

  it("records contract amendments only with consent evidence", async () => {
    const contract = await call("POST", "/api/v1/employment-contracts", {
      legalEntity: "ANARI_CN",
      personId: OWNER,
      contractCode: "CT-AMEND-2026",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "9000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      consentSignatureRef: "ESIGN-AMEND-1",
    });
    expect(contract.status).toBe(201);
    const contractId = contract.body.data.id as string;

    const future = await call(
      "POST",
      `/api/v1/employment-contracts/${contractId}/amendments`,
      {
        fixedMonthlySalary: "10000",
        minimumMonthlyWage: "2800",
        taxRate: "0.12",
        socialInsuranceRate: "0.06",
        deductionCapRate: "0.2",
        variableShareCapRate: "0.5",
        effectiveFrom: "2027-01-01T00:00:00Z",
        consentSignatureRef: "ESIGN-AMEND-2",
        approvedBy: ADJUDICATOR,
      },
    );
    expect(future.status).toBe(200);
    expect(future.body.data.fixedMonthlySalary).toBe("9000");
    const scheduledHistory = await call(
      "GET",
      `/api/v1/employment-contracts/${contractId}/amendments`,
    );
    expect(scheduledHistory.body.data).toHaveLength(1);
    expect(scheduledHistory.body.data[0].status).toBe("SCHEDULED");
    const cancelled = await call(
      "POST",
      `/api/v1/employment-contracts/${contractId}/amendments/${scheduledHistory.body.data[0].id}/cancel`,
      { reason: "Terms superseded before the effective date" },
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("CANCELLED");
    const applyDue = await call(
      "POST",
      "/api/v1/employment-contracts/apply-due",
    );
    expect(applyDue.status).toBe(200);
    expect(applyDue.body.data).toEqual([]);

    const amended = await call(
      "POST",
      `/api/v1/employment-contracts/${contractId}/amendments`,
      {
        fixedMonthlySalary: "10000",
        minimumMonthlyWage: "2800",
        taxRate: "0.12",
        socialInsuranceRate: "0.06",
        deductionCapRate: "0.2",
        variableShareCapRate: "0.5",
        effectiveFrom: "2026-01-01T00:00:00Z",
        consentSignatureRef: "ESIGN-AMEND-2",
        approvedBy: ADJUDICATOR,
      },
    );
    expect(amended.status).toBe(200);
    expect(amended.body.data.fixedMonthlySalary).toBe("10000");
    expect(amended.body.data.payPlanVersion).toBe(2);
    expect(amended.body.data.version).toBe(2);
    expect(amended.body.data.consentSignatureRef).toBe("ESIGN-AMEND-2");

    const history = await call(
      "GET",
      `/api/v1/employment-contracts/${contractId}/amendments`,
    );
    expect(history.status).toBe(200);
    expect(history.body.data).toHaveLength(2);
    const appliedAmendment = history.body.data.find(
      (amendment: { status: string }) => amendment.status === "APPLIED",
    );
    expect(appliedAmendment.beforeTerms.fixedMonthlySalary).toBe("9000");
    expect(appliedAmendment.afterTerms.fixedMonthlySalary).toBe("10000");
    expect(
      history.body.data.some(
        (amendment: { status: string }) => amendment.status === "CANCELLED",
      ),
    ).toBe(true);
  });
});

describe("adverse action workflow", () => {
  it("requires independent legal review and approval, and never self-approves", async () => {
    const approver = await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/persons",
      {
        employeeCode: "ADV-4",
        displayName: "Independent Approver",
      },
    );
    expect(approver.status).toBe(201);
    const approverId = approver.body.data.id as string;

    const created = await call("POST", "/api/v1/adverse-actions", {
      personId: MEMBER,
      actionType: "PIP",
      reason: "Repeated missed handovers",
      performanceBasis: "Two consecutive review cycles and a documented coaching plan",
      evidenceRefs: [],
      requestedBy: ADJUDICATOR,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("DRAFT");
    const actionId = created.body.data.id as string;

    const selfReview = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/legal-review`,
      {
        legalReviewerId: ADJUDICATOR,
        legalReviewRef: "LEGAL-SELF",
        decision: "APPROVE",
      },
    );
    expect(selfReview.status).toBe(409);
    expect(selfReview.body.error.message).toContain(
      "ADVERSE_ACTION_SELF_REVIEW",
    );

    const reviewed = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/legal-review`,
      {
        legalReviewerId: OWNER,
        legalReviewRef: "LEGAL-2026-01",
        decision: "APPROVE",
      },
    );
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.data.status).toBe("LEGAL_REVIEW");

    const selfApproval = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(selfApproval.status).toBe(409);
    expect(selfApproval.body.error.message).toContain(
      "ADVERSE_ACTION_SEPARATION_REQUIRED",
    );

    const approved = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/approve`,
      { approvedBy: approverId },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");

    const activated = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/activate`,
      { effectiveFrom: "2026-10-01T00:00:00Z" },
    );
    expect(activated.status).toBe(200);
    expect(activated.body.data.status).toBe("ACTIVE");

    const completed = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/complete`,
    );
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe("COMPLETED");

    const cancelAfterComplete = await call(
      "POST",
      `/api/v1/adverse-actions/${actionId}/cancel`,
      { reason: "Too late" },
    );
    expect(cancelAfterComplete.status).toBe(409);
  });
});

describe("statutory payroll tax", () => {
  it("applies cumulative China IIT brackets and subtracts prior withholding", async () => {
    const result = await call("POST", "/api/v1/tax/cn-iit/calculate", {
      cumulativeTaxableIncome: "40000",
      taxAlreadyWithheld: "1000",
    });
    expect(result.status).toBe(200);
    expect(result.body.data.annualTaxDue).toBe("1480");
    expect(result.body.data.taxForPeriod).toBe("480");
    expect(result.body.data.ratePercent).toBe(10);
    expect(result.body.data.quickDeduction).toBe("2520");

    const topBracket = await call("POST", "/api/v1/tax/cn-iit/calculate", {
      cumulativeTaxableIncome: "1000000",
    });
    expect(topBracket.body.data.ratePercent).toBe(45);
    expect(topBracket.body.data.annualTaxDue).toBe("268080");
  });

  it("rejects an invalid decimal and treats non-positive income as zero", async () => {
    const invalid = await call("POST", "/api/v1/tax/cn-iit/calculate", {
      cumulativeTaxableIncome: "not-a-number",
    });
    expect(invalid.status).toBe(400);
    const zero = await call("POST", "/api/v1/tax/cn-iit/calculate", {
      cumulativeTaxableIncome: "0",
      taxAlreadyWithheld: "500",
    });
    expect(zero.status).toBe(200);
    expect(zero.body.data.annualTaxDue).toBe("0");
    expect(zero.body.data.taxForPeriod).toBe("0");
  });
});

describe("deliverables and acceptance", () => {
  it("submits deliverables and records acceptance with separation of duties", async () => {
    const workPackageId = await createAcceptedWorkPackage();

    const created = await call(
      "POST",
      `/api/v1/work-packages/${workPackageId}/deliverables`,
      {
        title: "Signed acceptance certificate",
        deliverableType: "DOCUMENT",
        ownerPersonId: OWNER,
      },
    );
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("DRAFT");
    expect(created.body.data.version).toBe(1);
    const deliverableId = created.body.data.id as string;

    const submitted = await call(
      "POST",
      `/api/v1/deliverables/${deliverableId}/submit`,
      { artifactRef: "s3://docs/certificate.pdf" },
    );
    expect(submitted.status).toBe(200);
    expect(submitted.body.data.status).toBe("SUBMITTED");
    expect(submitted.body.data.submittedAt).toBeTruthy();

    const selfReview = await call(
      "POST",
      `/api/v1/deliverables/${deliverableId}/acceptance`,
      {
        decision: "ACCEPT",
        reviewerPersonId: OWNER,
      },
    );
    expect(selfReview.status).toBe(409);

    const accepted = await call(
      "POST",
      `/api/v1/deliverables/${deliverableId}/acceptance`,
      {
        decision: "ACCEPT_WITH_ISSUES",
        reviewerPersonId: MEMBER,
        criteriaResults: { completeness: "PASS", format: "ISSUE" },
        comments: "One page needs a signature",
      },
    );
    expect(accepted.status).toBe(201);
    expect(accepted.body.data.decision).toBe("ACCEPT_WITH_ISSUES");

    const deliverable = await call(
      "GET",
      `/api/v1/work-packages/${workPackageId}/deliverables`,
    );
    expect(deliverable.body.data).toHaveLength(1);
    expect(deliverable.body.data[0].status).toBe("ACCEPTED");

    const acceptances = await call(
      "GET",
      `/api/v1/deliverables/${deliverableId}/acceptances`,
    );
    expect(acceptances.body.data).toHaveLength(1);

    const second = await call(
      "POST",
      `/api/v1/work-packages/${workPackageId}/deliverables`,
      {
        title: "Delivery photo",
        deliverableType: "PHOTO",
        ownerPersonId: OWNER,
      },
    );
    await call(
      "POST",
      `/api/v1/deliverables/${second.body.data.id}/submit`,
    );
    const rejected = await call(
      "POST",
      `/api/v1/deliverables/${second.body.data.id}/acceptance`,
      {
        decision: "REJECT",
        reviewerPersonId: MEMBER,
        comments: "Photo is unreadable",
      },
    );
    expect(rejected.status).toBe(201);
    const resubmitted = await call(
      "POST",
      `/api/v1/deliverables/${second.body.data.id}/submit`,
      { artifactRef: "s3://docs/photo-2.jpg" },
    );
    expect(resubmitted.status).toBe(200);
    expect(resubmitted.body.data.version).toBe(2);
    expect(resubmitted.body.data.status).toBe("SUBMITTED");
  });
});

describe("AI suggestion logs and workflow runs", () => {
  it("records suggestions, model evaluations and workflow lifecycle", async () => {
    const task = await call("POST", "/api/v1/agent-tasks", {
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      input: {},
      idempotencyKey: `ai-log-${Date.now()}`,
    });
    expect(task.status).toBe(201);
    const taskId = task.body.data.id as string;

    const suggestion = await call("POST", "/api/v1/ai-suggestion-logs", {
      agentTaskId: taskId,
      targetType: "EVALUATION_DRAFT",
      suggestionType: "EVIDENCE_SUMMARY",
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      inputHash: "sha256:input",
      outputJson: { summary: "Two evidence gaps" },
      validationStatus: "VALID",
    });
    expect(suggestion.status).toBe(201);
    expect(suggestion.body.data.acceptedAt).toBeUndefined();
    const suggestionId = suggestion.body.data.id as string;

    const listed = await call(
      "GET",
      `/api/v1/ai-suggestion-logs?agentTaskId=${taskId}`,
    );
    expect(listed.body.data).toHaveLength(1);

    const accepted = await call(
      "POST",
      `/api/v1/ai-suggestion-logs/${suggestionId}/accept`,
      { acceptedBy: ADJUDICATOR },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.acceptedAt).toBeTruthy();
    const reaccepted = await call(
      "POST",
      `/api/v1/ai-suggestion-logs/${suggestionId}/accept`,
      { acceptedBy: ADJUDICATOR },
    );
    expect(reaccepted.status).toBe(409);

    const evaluation = await createHarnessEvaluation(
      "IRR",
      "claude",
      true,
    );
    expect(evaluation.status).toBe(201);
    expect(evaluation.body.data.passed).toBe(true);
    const runId = evaluation.body.data.id as string;
    const passedRuns = await call(
      "GET",
      "/api/v1/model-evaluation-runs?passed=true",
    );
    expect(passedRuns.body.data).toHaveLength(1);
    const detail = await call(
      "GET",
      `/api/v1/model-evaluation-runs/${runId}`,
    );
    expect(detail.status).toBe(200);

    const workflow = await call("POST", "/api/v1/workflow-runs", {
      agentTaskId: taskId,
      workflowName: "evidence-gap",
      workflowVersion: "v1",
      status: "RUNNING",
      currentStep: "COLLECT",
      state: { examined: 3 },
    });
    expect(workflow.status).toBe(201);
    const workflowId = workflow.body.data.id as string;

    const finished = await call(
      "POST",
      `/api/v1/workflow-runs/${workflowId}/finish`,
      { status: "COMPLETED", currentStep: "VERIFY" },
    );
    expect(finished.status).toBe(200);
    expect(finished.body.data.finishedAt).toBeTruthy();
    const refinished = await call(
      "POST",
      `/api/v1/workflow-runs/${workflowId}/finish`,
      { status: "COMPLETED" },
    );
    expect(refinished.status).toBe(409);

    const workflows = await call(
      "GET",
      `/api/v1/workflow-runs?agentTaskId=${taskId}`,
    );
    expect(workflows.body.data).toHaveLength(1);
  });

  it("activates a model prompt only with a matching passed evaluation", async () => {
    const createPrompt = (version: number) =>
      call("POST", "/api/v1/model-prompts", {
        promptCode: "EVIDENCE_SUMMARY",
        version,
        purpose: "EVIDENCE_SUMMARY",
        modelProvider: "anthropic",
        modelName: "claude",
        template: "Summarize evidence without scoring.",
      });
    const prompt = await createPrompt(1);
    expect(prompt.status).toBe(201);
    expect(prompt.body.data.status).toBe("DRAFT");
    expect(prompt.body.data.templateHash).toMatch(/^sha256:/);
    const duplicate = await createPrompt(1);
    expect(duplicate.status).toBe(409);

    const evaluation = (modelName: string, passed: boolean) =>
      createHarnessEvaluation("IRR", modelName, passed);
    const failedEvaluation = await evaluation("claude", false);
    const failedActivation = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/activate`,
      { evaluationRunId: failedEvaluation.body.data.id },
    );
    expect(failedActivation.status).toBe(409);
    expect(failedActivation.body.error.message).toContain(
      "MODEL_EVALUATION_NOT_PASSED",
    );

    const mismatch = await evaluation("claude-other", true);
    const mismatchActivation = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/activate`,
      { evaluationRunId: mismatch.body.data.id },
    );
    expect(mismatchActivation.status).toBe(409);
    expect(mismatchActivation.body.error.message).toContain(
      "MODEL_EVALUATION_MODEL_MISMATCH",
    );

    const passedEvaluation = await evaluation("claude", true);
    const activated = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/activate`,
      { evaluationRunId: passedEvaluation.body.data.id },
    );
    expect(activated.status).toBe(200);
    expect(activated.body.data.status).toBe("ACTIVE");
    expect(activated.body.data.evaluationRunId).toBe(
      passedEvaluation.body.data.id,
    );

    const second = await createPrompt(2);
    const concurrentActivation = await call(
      "POST",
      `/api/v1/model-prompts/${second.body.data.id}/activate`,
      { evaluationRunId: passedEvaluation.body.data.id },
    );
    expect(concurrentActivation.status).toBe(409);
    expect(concurrentActivation.body.error.message).toContain(
      "MODEL_PROMPT_ALREADY_ACTIVE",
    );

    const retired = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/retire`,
    );
    expect(retired.status).toBe(200);
    expect(retired.body.data.status).toBe("RETIRED");
    const activatedSecond = await call(
      "POST",
      `/api/v1/model-prompts/${second.body.data.id}/activate`,
      { evaluationRunId: passedEvaluation.body.data.id },
    );
    expect(activatedSecond.status).toBe(200);
    expect(activatedSecond.body.data.status).toBe("ACTIVE");
    const activePrompts = await call(
      "GET",
      "/api/v1/model-prompts?promptCode=EVIDENCE_SUMMARY&status=ACTIVE",
    );
    expect(activePrompts.body.data).toHaveLength(1);
    expect(activePrompts.body.data[0].version).toBe(2);

    const task = await call("POST", "/api/v1/agent-tasks", {
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: "prompt-suggestion-task",
    });
    expect(task.status).toBe(201);
    const suggestion = await call(
      "POST",
      "/api/v1/ai-suggestion-logs",
      {
        agentTaskId: task.body.data.id,
        targetType: "CALCULATION_RUN",
        suggestionType: "EVIDENCE_SUMMARY",
        modelPromptId: second.body.data.id,
        promptVersion: "v2",
        inputHash: "input-hash",
        outputJson: { summary: "Evidence supports the claim" },
        validationStatus: "VALID",
      },
    );
    expect(suggestion.status).toBe(201);
    expect(suggestion.body.data.modelPromptId).toBe(
      second.body.data.id,
    );
    expect(suggestion.body.data.modelProvider).toBe("anthropic");
    expect(suggestion.body.data.modelName).toBe("claude");

    const retiredPromptSuggestion = await call(
      "POST",
      "/api/v1/ai-suggestion-logs",
      {
        agentTaskId: task.body.data.id,
        targetType: "CALCULATION_RUN",
        suggestionType: "EVIDENCE_SUMMARY",
        modelPromptId: prompt.body.data.id,
        promptVersion: "v1",
        inputHash: "input-hash-2",
        outputJson: { summary: "Retired prompt" },
        validationStatus: "VALID",
      },
    );
    expect(retiredPromptSuggestion.status).toBe(409);
    expect(retiredPromptSuggestion.body.error.message).toContain(
      "MODEL_PROMPT_NOT_ACTIVE",
    );
  });

  it("rejects an unverified evaluation record for activation", async () => {
    const prompt = await call("POST", "/api/v1/model-prompts", {
      promptCode: "UNVERIFIED_TEST",
      version: 1,
      purpose: "EVIDENCE_SUMMARY",
      modelProvider: "anthropic",
      modelName: "claude",
      template: "Summarize evidence.",
    });
    const legacy = await call("POST", "/api/v1/model-evaluation-runs", {
      evaluationType: "IRR",
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      datasetRef: "legacy",
      sampleSize: 100,
      metrics: {},
      subgroupMetrics: {},
      passed: true,
      blockers: [],
    });
    expect(legacy.status).toBe(201);
    const activation = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/activate`,
      { evaluationRunId: legacy.body.data.id },
    );
    expect(activation.status).toBe(409);
    expect(activation.body.error.message).toContain(
      "MODEL_EVALUATION_NOT_HARNESS_VERIFIED",
    );
  });

  it("retires AI-originated numeric score proposals regardless of tenant settings", async () => {
    await call("POST", "/api/v1/platform/tenants/tenant-demo/settings", {
      aiNumericScoringEnabled: true,
      evidenceDefaultRule: "ZERO",
    });
    const response = await call("POST", "/api/v1/ai-score-proposals", {
      cycleId: CYCLE,
      personId: OWNER,
      evaluationRunId: "00000000-0000-4000-8000-000000000099",
      dimensions: ["QUALITY"],
      evidence: [{ id: "e1", type: "DELIVERY", text: "Signed acceptance", quality: "VALID" }],
      requestedBy: OWNER,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain("AI_NUMERIC_SCORING_RETIRED");
  });
});

describe("integrations", () => {
  it("manages connections, sync runs, identity maps and the webhook inbox", async () => {
    const connection = await call(
      "POST",
      "/api/v1/integration-connections",
      {
        provider: "hubspot",
        connectionName: "CRM",
        credentialRef: "vault://crm",
        config: { region: "cn" },
      },
    );
    expect(connection.status).toBe(201);
    expect(connection.body.data.status).toBe("ACTIVE");
    const connectionId = connection.body.data.id as string;

    const presets = await call(
      "GET",
      "/api/v1/integration-mapping-presets",
    );
    expect(presets.status).toBe(200);
    expect(
      presets.body.data.some(
        (preset: { code: string; fieldMap: Record<string, string> }) =>
          preset.code === "hubspot-deals" &&
          preset.fieldMap.sourceRecordId === "id",
      ),
    ).toBe(true);

    const paused = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/status`,
      { status: "PAUSED" },
    );
    expect(paused.status).toBe(200);
    expect(paused.body.data.status).toBe("PAUSED");

    const mapping = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/mappings`,
      {
        name: "orders-v1",
        mappingType: "CSV",
        sourceSystem: "crm",
        targetType: "EVIDENCE",
        fieldMap: {
          order_id: "sourceRecordId",
          amount: "grossProfit",
        },
        config: { pageSize: 50 },
        version: 1,
      },
    );
    expect(mapping.status).toBe(201);
    expect(mapping.body.data.status).toBe("ACTIVE");
    expect(mapping.body.data.fieldMap.order_id).toBe("sourceRecordId");
    const conflictingActive = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/mappings`,
      {
        name: "orders-v1",
        mappingType: "CSV",
        sourceSystem: "crm",
        targetType: "EVIDENCE",
        fieldMap: { order_id: "sourceRecordId" },
        version: 2,
      },
    );
    expect(conflictingActive.status).toBe(409);
    expect(conflictingActive.body.error.message).toContain(
      "INTEGRATION_MAPPING_ALREADY_ACTIVE",
    );
    const listedMappings = await call(
      "GET",
      `/api/v1/integration-connections/${connectionId}/mappings`,
    );
    expect(listedMappings.body.data).toHaveLength(1);
    const retiredMapping = await call(
      "POST",
      `/api/v1/integration-mappings/${mapping.body.data.id}/retire`,
    );
    expect(retiredMapping.status).toBe(200);
    expect(retiredMapping.body.data.status).toBe("RETIRED");
    const secondMapping = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/mappings`,
      {
        name: "orders-v1",
        mappingType: "CSV",
        sourceSystem: "crm",
        targetType: "EVIDENCE",
        fieldMap: { order_id: "sourceRecordId" },
        version: 2,
      },
    );
    expect(secondMapping.status).toBe(201);
    const activeMappings = await call(
      "GET",
      `/api/v1/integration-connections/${connectionId}/mappings?status=ACTIVE`,
    );
    expect(activeMappings.body.data).toHaveLength(1);
    expect(activeMappings.body.data[0].version).toBe(2);

    const schedule = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/schedules`,
      {
        name: "hourly-sync",
        intervalMinutes: 60,
        startAt: "2020-01-01T00:00:00Z",
      },
    );
    expect(schedule.status).toBe(201);
    expect(schedule.body.data.enabled).toBe(true);
    const duplicateSchedule = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/schedules`,
      { name: "hourly-sync", intervalMinutes: 30 },
    );
    expect(duplicateSchedule.status).toBe(409);
    const claimedSchedules = await call(
      "POST",
      "/api/v1/sync-schedules/claim-due",
      { limit: 10, now: "2026-01-01T00:00:00Z" },
    );
    expect(claimedSchedules.status).toBe(200);
    expect(claimedSchedules.body.data).toHaveLength(1);
    expect(claimedSchedules.body.data[0].lastRunAt).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(claimedSchedules.body.data[0].nextRunAt).toBe(
      "2026-01-01T01:00:00.000Z",
    );
    const disabledSchedule = await call(
      "POST",
      `/api/v1/sync-schedules/${schedule.body.data.id}/status`,
      { enabled: false },
    );
    expect(disabledSchedule.status).toBe(200);
    expect(disabledSchedule.body.data.enabled).toBe(false);
    const claimedAfterDisable = await call(
      "POST",
      "/api/v1/sync-schedules/claim-due",
      { limit: 10, now: "2026-02-01T00:00:00Z" },
    );
    expect(claimedAfterDisable.body.data).toHaveLength(0);

    const syncRun = await call(
      "POST",
      `/api/v1/integration-connections/${connectionId}/sync-runs`,
      { status: "RUNNING", cursorBefore: { page: 1 } },
    );
    expect(syncRun.status).toBe(201);
    expect(syncRun.body.data.startedAt).toBeTruthy();
    const syncRunId = syncRun.body.data.id as string;

    const finished = await call(
      "POST",
      `/api/v1/sync-runs/${syncRunId}/finish`,
      {
        status: "COMPLETED",
        recordsSeen: 10,
        recordsUpserted: 8,
        cursorAfter: { page: 2 },
      },
    );
    expect(finished.status).toBe(200);
    expect(finished.body.data.recordsUpserted).toBe(8);
    const refinished = await call(
      "POST",
      `/api/v1/sync-runs/${syncRunId}/finish`,
      { status: "COMPLETED" },
    );
    expect(refinished.status).toBe(409);

    const reloaded = await call(
      "GET",
      `/api/v1/integration-connections/${connectionId}`,
    );
    expect(reloaded.body.data.lastSyncAt).toBeTruthy();

    const identity = await call(
      "POST",
      "/api/v1/external-identities",
      {
        sourceSystem: "hubspot",
        externalId: "contact-1",
        personId: OWNER,
        objectType: "PERSON",
      },
    );
    expect(identity.status).toBe(201);
    const identityReplay = await call(
      "POST",
      "/api/v1/external-identities",
      {
        sourceSystem: "hubspot",
        externalId: "contact-1",
        objectType: "PERSON",
      },
    );
    expect(identityReplay.body.data.id).toBe(identity.body.data.id);
    const identities = await call(
      "GET",
      "/api/v1/external-identities?sourceSystem=hubspot",
    );
    expect(identities.body.data).toHaveLength(1);

    const webhook = await call("POST", "/api/v1/webhook-inbox", {
      sourceSystem: "hubspot",
      messageId: "msg-1",
      payloadHash: "sha256:webhook",
    });
    expect(webhook.status).toBe(201);
    expect(webhook.body.data.status).toBe("RECEIVED");
    const webhookReplay = await call("POST", "/api/v1/webhook-inbox", {
      sourceSystem: "hubspot",
      messageId: "msg-1",
      payloadHash: "sha256:webhook",
    });
    expect(webhookReplay.body.data.id).toBe(webhook.body.data.id);

    const processed = await call(
      "POST",
      `/api/v1/webhook-inbox/${webhook.body.data.id}/process`,
      { status: "PROCESSED" },
    );
    expect(processed.status).toBe(200);
    expect(processed.body.data.processedAt).toBeTruthy();
    const reprocessed = await call(
      "POST",
      `/api/v1/webhook-inbox/${webhook.body.data.id}/process`,
      { status: "FAILED", errorCode: "DUPLICATE" },
    );
    expect(reprocessed.status).toBe(409);
    const inbox = await call(
      "GET",
      "/api/v1/webhook-inbox?status=PROCESSED",
    );
    expect(inbox.body.data).toHaveLength(1);

    const consumerMessage = await call(
      "POST",
      "/api/v1/inbox-messages",
      { consumerName: "worker", messageId: "inbox-1" },
    );
    expect(consumerMessage.status).toBe(201);
    expect(consumerMessage.body.data.status).toBe("RECEIVED");
    const consumerReplay = await call(
      "POST",
      "/api/v1/inbox-messages",
      { consumerName: "worker", messageId: "inbox-1" },
    );
    expect(consumerReplay.body.data.id).toBe(
      consumerMessage.body.data.id,
    );
    const consumerProcessed = await call(
      "POST",
      `/api/v1/inbox-messages/${consumerMessage.body.data.id}/process`,
      { status: "PROCESSED" },
    );
    expect(consumerProcessed.status).toBe(200);
    expect(consumerProcessed.body.data.processedAt).toBeTruthy();
    const consumerReprocessed = await call(
      "POST",
      `/api/v1/inbox-messages/${consumerMessage.body.data.id}/process`,
      { status: "FAILED", errorCode: "DUPLICATE" },
    );
    expect(consumerReprocessed.status).toBe(409);
    const inboxMessages = await call(
      "GET",
      "/api/v1/inbox-messages?consumerName=worker",
    );
    expect(inboxMessages.body.data).toHaveLength(1);
  });

  it("accepts signed provider webhooks into the inbox", async () => {
    const signedApp = buildApp(
      new Store(),
      undefined,
      undefined,
      undefined,
      { webhookSecrets: { crm: "top-secret" } },
    );
    const payload = JSON.stringify({
      messageId: "crm-msg-1",
      event: "order.updated",
    });
    const signature = computeWebhookSignature({
      secret: "top-secret",
      payload,
    });
    const accepted = await signedApp.inject({
      method: "POST",
      url: "/api/v1/webhooks/crm",
      headers: {
        "content-type": "application/json",
        "x-signature-256": signature,
      },
      payload,
    } as never);
    expect(accepted.statusCode).toBe(202);
    expect(accepted.json().data.sourceSystem).toBe("crm");
    expect(accepted.json().data.status).toBe("RECEIVED");

    const replay = await signedApp.inject({
      method: "POST",
      url: "/api/v1/webhooks/crm",
      headers: {
        "content-type": "application/json",
        "x-signature-256": signature,
      },
      payload,
    } as never);
    expect(replay.json().data.id).toBe(accepted.json().data.id);

    const invalid = await signedApp.inject({
      method: "POST",
      url: "/api/v1/webhooks/crm",
      headers: {
        "content-type": "application/json",
        "x-signature-256": "sha256=invalid",
      },
      payload,
    } as never);
    expect(invalid.statusCode).toBe(409);
    expect(invalid.json().error.message).toContain(
      "WEBHOOK_SIGNATURE_INVALID",
    );

    const unknown = await signedApp.inject({
      method: "POST",
      url: "/api/v1/webhooks/unknown",
      headers: { "content-type": "application/json" },
      payload,
    } as never);
    expect(unknown.statusCode).toBe(404);
  });

  it("dispatches provider-specific webhook schemes", async () => {
    const hubspotApp = buildApp(
      new Store(),
      undefined,
      undefined,
      undefined,
      {
        webhookSecrets: { hubspot: "client-secret" },
        webhookSchemes: { hubspot: "hubspot" },
      },
    );
    const hubspotPayload = JSON.stringify({ messageId: "hs-1" });
    const timestamp = String(Date.now());
    const hubspotSignature = computeHubSpotV3Signature({
      clientSecret: "client-secret",
      method: "POST",
      uri: "/api/v1/webhooks/hubspot",
      body: hubspotPayload,
      timestamp,
    });
    const hubspotResponse = await hubspotApp.inject({
      method: "POST",
      url: "/api/v1/webhooks/hubspot",
      headers: {
        "content-type": "application/json",
        "x-hubspot-signature-v3": hubspotSignature,
        "x-hubspot-request-timestamp": timestamp,
        "x-message-id": "hs-1",
      },
      payload: hubspotPayload,
    } as never);
    expect(hubspotResponse.statusCode).toBe(202);
    expect(hubspotResponse.json().data.sourceSystem).toBe("hubspot");

    const feishuApp = buildApp(
      new Store(),
      undefined,
      undefined,
      undefined,
      {
        webhookSecrets: { feishu: "encrypt-key" },
        webhookSchemes: { feishu: "feishu" },
      },
    );
    const feishuPayload = JSON.stringify({ messageId: "fs-1" });
    const feishuTimestamp = "1767225600";
    const feishuNonce = "nonce-1";
    const feishuSignature = computeFeishuSignature({
      encryptKey: "encrypt-key",
      timestamp: feishuTimestamp,
      nonce: feishuNonce,
      body: feishuPayload,
    });
    const feishuResponse = await feishuApp.inject({
      method: "POST",
      url: "/api/v1/webhooks/feishu",
      headers: {
        "content-type": "application/json",
        "x-lark-request-timestamp": feishuTimestamp,
        "x-lark-request-nonce": feishuNonce,
        "x-lark-signature": feishuSignature,
        "x-message-id": "fs-1",
      },
      payload: feishuPayload,
    } as never);
    expect(feishuResponse.statusCode).toBe(202);
    expect(feishuResponse.json().data.sourceSystem).toBe("feishu");
  });
});

describe("ledger adjustments", () => {
  it("appends a locked adjustment linked to the original entry", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const formal = await formalRun(workPackageId);
    const runId = formal.body.data.id as string;
    await confirmCalculation(runId, OWNER);
    await confirmCalculation(runId, MEMBER);
    await call("POST", `/api/v1/calculation-runs/${runId}/approve`);
    await call("POST", `/api/v1/calculation-runs/${runId}/lock`, {
      confirmation: "LOCK_CALCULATION",
    });

    const ledger = await call("GET", "/api/v1/ledger");
    const original = ledger.body.data.find(
      (entry: { personId: string; entryType: string }) =>
        entry.personId === OWNER && entry.entryType === "INCENTIVE",
    );
    expect(original).toBeTruthy();

    const adjustmentApproval = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "LEDGER_ADJUSTMENT",
        targetType: "LEDGER_ENTRY",
        targetId: original.id,
        requestedByType: "USER",
        requestedById: OWNER,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { ledgerId: original.id },
        idempotencyKey: `adjustment-approval-${original.id}`,
      },
    );
    await call(
      "POST",
      `/api/v1/approval-requests/${adjustmentApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: adjustmentApproval.body.data.payloadHash,
      },
    );

    const adjusted = await call(
      "POST",
      `/api/v1/ledger/${original.id}/adjustments`,
      {
        amount: "-1000",
        reasonCode: "EVIDENCE_CORRECTION",
        explanation: "Corrected after the evidence review",
        approvedBy: ADJUDICATOR,
        idempotencyKey: `adjustment-${original.id}`,
        approvalRequestId: adjustmentApproval.body.data.id,
      },
    );
    expect(adjusted.status).toBe(201);
    expect(adjusted.body.data.entry.entryType).toBe("ADJUSTMENT");
    expect(adjusted.body.data.entry.status).toBe("LOCKED");
    expect(adjusted.body.data.entry.amount).toBe("-1000");
    expect(adjusted.body.data.entry.sourceEntryId).toBe(original.id);
    expect(adjusted.body.data.record.originalLedgerId).toBe(original.id);
    expect(adjusted.body.data.record.reasonCode).toBe(
      "EVIDENCE_CORRECTION",
    );
    const consumedAdjustment = await call(
      "GET",
      `/api/v1/approval-requests/${adjustmentApproval.body.data.id}`,
    );
    expect(consumedAdjustment.body.data.consumedAt).toBeTruthy();

    const replay = await call(
      "POST",
      `/api/v1/ledger/${original.id}/adjustments`,
      {
        amount: "-1000",
        reasonCode: "EVIDENCE_CORRECTION",
        explanation: "Corrected after the evidence review",
        approvedBy: ADJUDICATOR,
        idempotencyKey: `adjustment-${original.id}`,
      },
    );
    expect(replay.body.data.entry.id).toBe(
      adjusted.body.data.entry.id,
    );

    const zero = await call(
      "POST",
      `/api/v1/ledger/${original.id}/adjustments`,
      {
        amount: "0",
        reasonCode: "NOOP",
        explanation: "Zero adjustment should fail",
        approvedBy: ADJUDICATOR,
        idempotencyKey: `adjustment-zero-${original.id}`,
      },
    );
    expect(zero.status).toBe(409);

    const records = await call("GET", "/api/v1/adjustment-records");
    expect(
      records.body.data.some(
        (record: { adjustmentLedgerId: string }) =>
          record.adjustmentLedgerId === adjusted.body.data.entry.id,
      ),
    ).toBe(true);
  });
});

describe("budget enforcement for formal runs", () => {
  it("requires an approved pool and blocks runs beyond the available budget", async () => {
    const enforcedApp = buildApp(
      appStore,
      undefined,
      undefined,
      undefined,
      { enforceBudgetPools: true },
    );
    const inject = async (
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ) => {
      const response = await enforcedApp.inject({
        method,
        url,
        payload,
      } as never);
      return { status: response.statusCode, body: response.json() };
    };
    const pool = await inject("POST", "/api/v1/budget-pools", {
      cycleId: CYCLE,
      code: "ENFORCED",
      name: "Enforced pool",
      poolType: "STANDARD",
      currency: "CNY",
      approvedAmount: "6000",
    });
    expect(pool.status).toBe(201);
    const poolId = pool.body.data.id as string;
    await inject("POST", `/api/v1/budget-pools/${poolId}/approve`, {
      approvedBy: ADJUDICATOR,
    });

    const firstPackage = await createAcceptedWorkPackage();
    await createConfirmedClaim(firstPackage, OWNER);
    await recordCompleteLegalGate();

    const missingPool = await inject(
      "POST",
      "/api/v1/calculation-runs",
      {
        cycleId: CYCLE,
        policyVersionId: REFERENCE_POLICY_ID,
        mode: "FORMAL",
        order: { id: "budget-1", grossProfit: "100000", currency: "CNY" },
        participants: [
          {
            personId: OWNER,
            workPackageId: firstPackage,
            attributionWeight: "1",
            role: "OWNER",
          },
        ],
      },
    );
    expect(missingPool.status).toBe(409);
    expect(missingPool.body.error.message).toContain("BUDGET_POOL_REQUIRED");

    const firstRun = await inject("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      budgetPoolId: poolId,
      order: { id: "budget-1", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId: firstPackage,
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    });
    expect(firstRun.status).toBe(201);
    const pooled = await inject("GET", `/api/v1/budget-pools/${poolId}`);
    expect(pooled.body.data.committedAmount).toBe("5000");

    const secondPackage = await createAcceptedWorkPackage();
    await createConfirmedClaim(secondPackage, OWNER);
    const exhausted = await inject("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      budgetPoolId: poolId,
      order: { id: "budget-2", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId: secondPackage,
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    });
    expect(exhausted.status).toBe(409);
    expect(exhausted.body.error.message).toContain("BUDGET_POOL_EXHAUSTED");
  });
});

describe("in-app notifications", () => {
  it("delivers to the recipient and enforces read access", async () => {
    const notification = await call("POST", "/api/v1/notifications", {
      recipientPersonId: OWNER,
      audience: "PERSON",
      title: "Evidence needed",
      body: "Please upload the delivery record.",
      sourceType: "WORK_PACKAGE",
      sourceId: "00000000-0000-4000-8000-000000000010",
    });
    expect(notification.status).toBe(201);

    const ownerAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "owner",
          roles: ["employee"],
          personId: OWNER,
        };
      },
    };
    const memberAuth: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "member",
          roles: ["employee"],
          personId: MEMBER,
        };
      },
    };
    const ownerApp = buildApp(appStore, undefined, ownerAuth);
    const memberApp = buildApp(appStore, undefined, memberAuth);

    const ownerList = await ownerApp.inject({
      method: "GET",
      url: "/api/v1/notifications",
    } as never);
    expect(ownerList.json().data).toHaveLength(1);
    const memberList = await memberApp.inject({
      method: "GET",
      url: "/api/v1/notifications",
    } as never);
    expect(memberList.json().data).toHaveLength(0);

    const forbiddenRead = await memberApp.inject({
      method: "POST",
      url: `/api/v1/notifications/${notification.body.data.id}/read`,
    } as never);
    expect(forbiddenRead.statusCode).toBe(403);

    const read = await ownerApp.inject({
      method: "POST",
      url: `/api/v1/notifications/${notification.body.data.id}/read`,
    } as never);
    expect(read.statusCode).toBe(200);
    expect(read.json().data.status).toBe("READ");

    const forbiddenCreate = await ownerApp.inject({
      method: "POST",
      url: "/api/v1/notifications",
      payload: {
        recipientPersonId: OWNER,
        audience: "PERSON",
        title: "Self",
        body: "Self",
      },
    } as never);
    expect(forbiddenCreate.statusCode).toBe(403);
  });

  it("re-notifies when readiness returns to a previously seen state", async () => {
    const digestA = "a".repeat(32);
    const digestB = "b".repeat(32);
    const createState = (digest: string, title: string) =>
      appStore.createNotification({
        audience: "MANAGER",
        title,
        body: title,
        sourceType: "EVALUATION_CYCLE",
        sourceId: CYCLE,
        idempotencyKey: `cycle-readiness:${CYCLE}:${digest}`,
      });

    const firstA = await createState(digestA, "Blocked");
    const unchangedA = await createState(digestA, "Blocked");
    expect(unchangedA.id).toBe(firstA.id);
    await appStore.markNotificationRead(firstA.id, OWNER, ["MANAGER"]);

    const stateB = await createState(digestB, "Ready");
    expect(stateB.id).not.toBe(firstA.id);
    const secondA = await createState(digestA, "Blocked again");
    expect(secondA.id).not.toBe(firstA.id);
    expect(secondA.id).not.toBe(stateB.id);
    expect(secondA.idempotencyKey).toContain(":transition:3:");
    expect(secondA.status).toBe("UNREAD");

    const unchangedSecondA = await createState(digestA, "Blocked again");
    expect(unchangedSecondA.id).toBe(secondA.id);
  });

  it("isolates manager audience broadcasts and per-person read receipts", async () => {
    const broadcast = await appStore.createNotification({
      audience: "MANAGER",
      title: "Cycle readiness blocked",
      body: "Resolve the cycle blocking gates.",
      sourceType: "EVALUATION_CYCLE",
      sourceId: CYCLE,
      idempotencyKey: "test-cycle-readiness-broadcast",
    });
    const ownerPersonal = await appStore.createNotification({
      recipientPersonId: OWNER,
      audience: "PERSON",
      title: "Owner only",
      body: "Owner personal notice.",
    });
    const memberPersonal = await appStore.createNotification({
      recipientPersonId: MEMBER,
      audience: "PERSON",
      title: "Member only",
      body: "Member personal notice.",
    });
    const adjudicatorPersonal = await appStore.createNotification({
      recipientPersonId: ADJUDICATOR,
      audience: "PERSON",
      title: "Adjudicator only",
      body: "Adjudicator personal notice.",
    });
    const auth = (userId: string, personId: string, roles: string[]): Authenticator => ({
      async authenticate() {
        return { tenantId: "tenant-demo", userId, roles, personId };
      },
    });
    const managerA = buildApp(appStore, undefined, auth("manager-a", OWNER, ["manager"]));
    const managerB = buildApp(appStore, undefined, auth("manager-b", MEMBER, ["manager"]));
    const employee = buildApp(appStore, undefined, auth("employee-c", ADJUDICATOR, ["employee"]));

    const [aBefore, bBefore, employeeBefore] = await Promise.all([
      managerA.inject({ method: "GET", url: "/api/v1/notifications" } as never),
      managerB.inject({ method: "GET", url: "/api/v1/notifications" } as never),
      employee.inject({ method: "GET", url: "/api/v1/notifications" } as never),
    ]);
    const aRows = aBefore.json().data as Array<{ id: string; status: string }>;
    const bRows = bBefore.json().data as Array<{ id: string; status: string }>;
    const employeeRows = employeeBefore.json().data as Array<{ id: string; status: string }>;
    expect(aRows.map((row) => row.id)).toContain(broadcast.id);
    expect(aRows.map((row) => row.id)).toContain(ownerPersonal.id);
    expect(aRows.map((row) => row.id)).not.toContain(memberPersonal.id);
    expect(aRows.map((row) => row.id)).not.toContain(adjudicatorPersonal.id);
    expect(bRows.map((row) => row.id)).toContain(broadcast.id);
    expect(bRows.map((row) => row.id)).toContain(memberPersonal.id);
    expect(bRows.map((row) => row.id)).not.toContain(ownerPersonal.id);
    expect(employeeRows.map((row) => row.id)).toEqual([adjudicatorPersonal.id]);

    const readByA = await managerA.inject({
      method: "POST",
      url: `/api/v1/notifications/${broadcast.id}/read`,
    } as never);
    expect(readByA.statusCode).toBe(200);
    expect(readByA.json().data.status).toBe("READ");

    const [aAfterRead, bAfterRead] = await Promise.all([
      managerA.inject({ method: "GET", url: "/api/v1/notifications" } as never),
      managerB.inject({ method: "GET", url: "/api/v1/notifications" } as never),
    ]);
    expect(
      (aAfterRead.json().data as Array<{ id: string; status: string }>).find((row) => row.id === broadcast.id)?.status,
    ).toBe("READ");
    expect(
      (bAfterRead.json().data as Array<{ id: string; status: string }>).find((row) => row.id === broadcast.id)?.status,
    ).toBe("UNREAD");

    const forbiddenOtherPersonal = await managerA.inject({
      method: "POST",
      url: `/api/v1/notifications/${memberPersonal.id}/read`,
    } as never);
    expect(forbiddenOtherPersonal.statusCode).toBe(403);

    const readAllA = await managerA.inject({
      method: "POST",
      url: "/api/v1/notifications/read-all",
    } as never);
    expect(readAllA.statusCode).toBe(200);
    const [bAfterReadAll, employeeAfterReadAll] = await Promise.all([
      managerB.inject({ method: "GET", url: "/api/v1/notifications" } as never),
      employee.inject({ method: "GET", url: "/api/v1/notifications" } as never),
    ]);
    expect(
      (bAfterReadAll.json().data as Array<{ id: string; status: string }>).find((row) => row.id === broadcast.id)?.status,
    ).toBe("UNREAD");
    expect(
      (bAfterReadAll.json().data as Array<{ id: string; status: string }>).find((row) => row.id === memberPersonal.id)?.status,
    ).toBe("UNREAD");
    expect(
      (employeeAfterReadAll.json().data as Array<{ id: string; status: string }>).find((row) => row.id === adjudicatorPersonal.id)?.status,
    ).toBe("UNREAD");
  });
});

describe("employee data redaction", () => {
  it("returns only the employee's line and hides order economics", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    const run = await call("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "SHADOW",
      order: { id: "redaction-order", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "OWNER",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "CONTRIBUTOR",
        },
      ],
    });
    const runId = run.body.data.id as string;

    const employee: Authenticator = {
      async authenticate() {
        return {
          tenantId: "tenant-demo",
          userId: "employee-1",
          roles: ["employee"],
          personId: OWNER,
        };
      },
    };
    const employeeApp = buildApp(appStore, undefined, employee);
    const visible = await employeeApp.inject({
      method: "GET",
      url: `/api/v1/calculation-runs/${runId}`,
    } as never);
    expect(visible.statusCode).toBe(200);
    expect(visible.json().data.lines).toHaveLength(1);
    expect(visible.json().data.lines[0].personId).toBe(OWNER);
    expect(visible.json().data.lines[0].trace).toEqual({});
    expect(visible.json().data.inputSnapshot.order.grossProfit).toBe(
      "REDACTED",
    );
    expect(visible.json().data.inputSnapshot.participants).toHaveLength(1);
  });
});

describe("employee view", () => {
  it("serves the minimal employee confirmation page", async () => {
    const response = await app.inject({ method: "GET", url: "/" } as never);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("N-Perform 员工确认");
    expect(response.body).toContain("我的评价决策");
    expect(response.body).toContain("我的证据");
    expect(response.body).toContain("我的通知");
    expect(response.body).toContain("扣回/回收确认");
    expect(response.body).toContain("我的贡献申报");
  });
});

describe("observability", () => {
  it("reports readiness", async () => {
    const response = await app.inject({ method: "GET", url: "/ready" } as never);
    expect(response.statusCode).toBe(200);
    expect(response.json().data.status).toBe("ready");
  });

  it("renders Prometheus metrics with bounded route labels", async () => {
    await app.inject({ method: "GET", url: "/health" } as never);
    const response = await app.inject({
      method: "GET",
      url: "/metrics",
    } as never);
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.headers["x-request-id"]).toBeTruthy();
    expect(response.body).toContain("n_perform_http_requests_total");
    expect(response.body).toContain('route="/health"');
    expect(response.body).toContain("n_perform_process_uptime_seconds");
  });

  it("requires configured approvals before guarded commands", async () => {
    const guarded = buildApp(
      new Store(),
      undefined,
      undefined,
      undefined,
      { requiredApprovals: ["POLICY_PUBLISH"] },
    );
    const denied = await guarded.inject({
      method: "POST",
      url: "/api/v1/policy-versions",
      payload: {
        policy: {
          code: "GUARDED_POLICY",
          version: 1,
          currency: "CNY",
          poolRate: "0.05",
          poolCap: "1000",
          rounding: "HALF_UP",
          calculator: "SIMPLE_POOL",
        },
        effectiveFrom: "2026-11-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
      },
    } as never);
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error.message).toContain("APPROVAL_REQUIRED");
  });

  it("enforces tenant-configured approvals", async () => {
    const settings = await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { requiredApprovals: ["POLICY_PUBLISH"] },
    );
    expect(settings.status).toBe(200);
    expect(settings.body.data.settings.requiredApprovals).toContain(
      "POLICY_PUBLISH",
    );
    const denied = await call("POST", "/api/v1/policy-versions", {
      policy: {
        code: "TENANT_GUARDED_POLICY",
        version: 1,
        currency: "CNY",
        poolRate: "0.05",
        poolCap: "1000",
        rounding: "HALF_UP",
        calculator: "SIMPLE_POOL",
      },
      effectiveFrom: "2026-11-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    expect(denied.status).toBe(409);
    expect(denied.body.error.message).toContain("APPROVAL_REQUIRED");
  });

  it("consumes a POLICY_PUBLISH approval when rolling back", async () => {
    const base = {
      code: "ROLLBACK_APPROVAL_POLICY",
      currency: "CNY",
      poolRate: "0.05",
      poolCap: "1000",
      rounding: "HALF_UP" as const,
      calculator: "SIMPLE_POOL" as const,
    };
    const first = await appStore.publishPolicy({
      policy: { ...base, version: 1 },
      effectiveFrom: "2027-01-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    await appStore.publishPolicy({
      policy: { ...base, version: 2, poolRate: "0.07" },
      effectiveFrom: "2027-02-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { requiredApprovals: ["POLICY_PUBLISH"] },
    );

    const denied = await call(
      "POST",
      `/api/v1/policy-versions/${first.policyVersionId}/rollback`,
      {
        effectiveFrom: "2027-03-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
      },
    );
    expect(denied.status).toBe(409);
    expect(denied.body.error.message).toContain("APPROVAL_REQUIRED");

    const newPolicyVersionId = "00000000-0000-4000-8000-0000000008b8";
    const approval = await call("POST", "/api/v1/approval-requests", {
      actionType: "POLICY_PUBLISH",
      targetType: "POLICY_VERSION",
      targetId: newPolicyVersionId,
      requestedByType: "USER",
      requestedById: OWNER,
      riskTier: "T2",
      requiredApprovals: 1,
      payload: { policyVersionId: newPolicyVersionId },
      idempotencyKey: `rollback-approval-${newPolicyVersionId}`,
    });
    expect(approval.status).toBe(201);
    await call(
      "POST",
      `/api/v1/approval-requests/${approval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: approval.body.data.payloadHash,
      },
    );

    const rollback = await call(
      "POST",
      `/api/v1/policy-versions/${first.policyVersionId}/rollback`,
      {
        newPolicyVersionId,
        effectiveFrom: "2027-03-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
        approvalRequestId: approval.body.data.id,
      },
    );
    expect(rollback.status).toBe(201);
    expect(rollback.body.data.policyVersionId).toBe(newPolicyVersionId);
    expect(rollback.body.data.policy.version).toBe(3);
    const consumed = await call(
      "GET",
      `/api/v1/approval-requests/${approval.body.data.id}`,
    );
    expect(consumed.body.data.consumedAt).toBeTruthy();
  });

  it("renders business event counters", async () => {
    const created = await call("POST", "/api/v1/approval-requests", {
      actionType: "SETTLEMENT_LOCK",
      targetType: "SETTLEMENT_BATCH",
      targetId: "00000000-0000-4000-8000-0000000000aa",
      requestedByType: "USER",
      requestedById: OWNER,
      riskTier: "T2",
      requiredApprovals: 1,
      payload: { batchId: "metrics" },
      idempotencyKey: `metrics-${Date.now()}`,
    });
    expect(created.status).toBe(201);
    const response = await app.inject({
      method: "GET",
      url: "/metrics",
    } as never);
    expect(response.body).toContain("n_perform_business_events_total");
    expect(response.body).toContain('event="approval_created"');
  });
});

describe("admin entry points", () => {
  it("redirects the legacy admin page to the SPA platform console", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/admin",
    } as never);
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/console/platform");
  });

  it("redirects the legacy governance page to the SPA governance hub", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/admin/governance",
    } as never);
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("/console/governance");
  });
});

describe("vertical slice", () => {
  it("rejects stale work-package command versions", async () => {
    const created = await call("POST", "/api/v1/work-packages", {
      title: "Versioned delivery",
      objective: "Check optimistic concurrency",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Delivery",
        },
        {
          personId: MEMBER,
          responsibilityCode: "CONTRIBUTOR",
          expectedOutput: "Review",
        },
      ],
      acceptanceCriteria: ["Accepted"],
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    expect(
      (
        await call("POST", `/api/v1/work-packages/${id}/commit`, {
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    const staleStart = await call(
      "POST",
      `/api/v1/work-packages/${id}/start`,
      { expectedVersion: 1 },
    );
    expect(staleStart.status).toBe(409);
    expect(
      (
        await call("POST", `/api/v1/work-packages/${id}/start`, {
          expectedVersion: 2,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/api/v1/work-packages/${id}/submit`, {
          expectedVersion: 3,
        })
      ).status,
    ).toBe(200);
    const staleAccept = await call(
      "POST",
      `/api/v1/work-packages/${id}/accept`,
      { reviewerPersonId: MEMBER, expectedVersion: 3 },
    );
    expect(staleAccept.status).toBe(409);
    const accepted = await call(
      "POST",
      `/api/v1/work-packages/${id}/accept`,
      { reviewerPersonId: MEMBER, expectedVersion: 4 },
    );
    expect(accepted.status).toBe(200);
  });

  it("runs work package -> claim -> attribution -> shadow calculation", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);

    const shadow = await call("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "SHADOW",
      order: { id: "order-1", grossProfit: "100000", currency: "CNY" },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "OWNER",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "CONTRIBUTOR",
        },
      ],
    });
    expect(shadow.status).toBe(201);
    expect(shadow.body.data.status).toBe("CALCULATED");
    expect(shadow.body.data.lines).toHaveLength(2);
    expect(shadow.body.data.lines[0].roundedAmount).toBe("3000");
    expect((await call("GET", "/api/v1/ledger")).body.data).toHaveLength(0);
  });

  it("accepts work packages atomically in a batch", async () => {
    async function submittedPackage(title: string) {
      const created = await call("POST", "/api/v1/work-packages", {
        title,
        objective: "Submit for batch acceptance",
        ownerPersonId: OWNER,
        members: [
          {
            personId: OWNER,
            responsibilityCode: "OWNER",
            expectedOutput: "Delivery",
          },
          {
            personId: MEMBER,
            responsibilityCode: "CONTRIBUTOR",
            expectedOutput: "Support",
          },
        ],
        acceptanceCriteria: ["Accepted"],
      });
      const id = created.body.data.id as string;
      await call("POST", `/api/v1/work-packages/${id}/commit`, {
        expectedVersion: 1,
      });
      await call("POST", `/api/v1/work-packages/${id}/start`);
      await call("POST", `/api/v1/work-packages/${id}/submit`);
      return id;
    }

    const first = await submittedPackage("Batch accept 1");
    const second = await submittedPackage("Batch accept 2");
    const accepted = await call(
      "POST",
      "/api/v1/work-packages:accept-batch",
      {
        items: [
          { id: first, reviewerPersonId: MEMBER },
          { id: second, reviewerPersonId: MEMBER },
        ],
      },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.workPackages).toHaveLength(2);
    expect((await call("GET", `/api/v1/work-packages/${first}`)).body.data.status).toBe(
      "ACCEPTED",
    );

    const third = await submittedPackage("Batch accept 3");
    const draft = await call("POST", "/api/v1/work-packages", {
      title: "Still draft",
      objective: "Not submitted",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Draft",
        },
      ],
      acceptanceCriteria: ["Draft"],
    });
    const failed = await call("POST", "/api/v1/work-packages:accept-batch", {
      items: [
        { id: third, reviewerPersonId: MEMBER },
        { id: draft.body.data.id, reviewerPersonId: MEMBER },
      ],
    });
    expect(failed.status).toBe(409);
    expect(
      (await call("GET", `/api/v1/work-packages/${third}`)).body.data.status,
    ).toBe("SUBMITTED");
  });

  it("exposes the commitment snapshot history", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const versions = await call(
      "GET",
      `/api/v1/work-packages/${workPackageId}/versions`,
    );
    expect(versions.status).toBe(200);
    expect(versions.body.data).toHaveLength(1);
    expect(versions.body.data[0].workPackageId).toBe(workPackageId);
    expect(versions.body.data[0].contentHash).toContain("sha256:");
  });

  it("blocks formal calculation without a server-side legal gate", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);

    const formal = await formalRun(workPackageId);
    expect(formal.status).toBe(422);
    expect(formal.body.error.code).toBe("CALCULATION_BLOCKED");
    expect(formal.body.error.details.blockers).toContain("LEGAL_GATE_MISSING");
  });

  it("blocks a formal run until linked notices are acknowledged", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const notice = await call("POST", "/api/v1/notices", {
      noticeType: "POLICY",
      title: "New incentive rules",
      bodyRef: "doc-1",
      policyVersionId: REFERENCE_POLICY_ID,
      effectiveFrom: "2026-01-01T00:00:00Z",
      acknowledgementRequired: true,
    });
    expect(notice.status).toBe(201);
    const noticeId = notice.body.data.id as string;
    expect(
      (
        await call("POST", "/api/v1/policy-notices", {
          policyVersionId: REFERENCE_POLICY_ID,
          noticeId,
        })
      ).status,
    ).toBe(201);

    const blocked = await formalRun(workPackageId);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe("CALCULATION_BLOCKED");
    expect(blocked.body.error.details.blockers).toContain(
      `NOTICE_ACKNOWLEDGEMENTS_INCOMPLETE:${noticeId}`,
    );

    for (const personId of [OWNER, MEMBER, ADJUDICATOR]) {
      expect(
        (
          await call("POST", `/api/v1/notices/${noticeId}/acknowledgements`, {
            personId,
            decision: "ACKNOWLEDGE",
          })
        ).status,
      ).toBe(200);
    }
    const allowed = await formalRun(workPackageId);
    expect(allowed.status).toBe(201);
  });

  it("reports missing legal-gate references explicitly", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await call(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/legal-gate`,
      {
        policyApproved: true,
        minimumWageChecked: true,
        recordedBy: ADJUDICATOR,
      },
    );

    const formal = await formalRun(workPackageId);
    expect(formal.status).toBe(422);
    expect(formal.body.error.details.blockers).toEqual(
      expect.arrayContaining([
        "DEMOCRATIC_PROCEDURE_MISSING",
        "EMPLOYEE_NOTICE_MISSING",
        "DATA_PROTECTION_ASSESSMENT_MISSING",
      ]),
    );
  });

  it("creates, confirms, approves and locks a formal run", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();

    const formal = await formalRun(workPackageId);
    expect(formal.status).toBe(201);
    const runId = formal.body.data.id as string;

    expect((await confirmCalculation(runId, OWNER)).status).toBe(201);
    expect((await confirmCalculation(runId, MEMBER)).status).toBe(201);

    const ledgerBefore = await call("GET", "/api/v1/ledger");
    expect(ledgerBefore.body.data).toHaveLength(2);
    expect(ledgerBefore.body.data[0].status).toBe("PROVISIONAL");

    expect(
      (await call("POST", `/api/v1/calculation-runs/${runId}/approve`)).status,
    ).toBe(200);
    const locked = await call("POST", `/api/v1/calculation-runs/${runId}/lock`, {
      confirmation: "LOCK_CALCULATION",
    });
    expect(locked.status).toBe(200);
    expect(locked.body.data.status).toBe("LOCKED");

    const ledgerAfter = await call("GET", "/api/v1/ledger");
    expect(
      ledgerAfter.body.data.every(
        (entry: { status: string }) => entry.status === "LOCKED",
      ),
    ).toBe(true);
    expect((await call("GET", "/api/v1/ledger/verify")).body.data.valid).toBe(true);
  });

  it("creates calculation runs atomically in a batch", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const participants = [
      {
        personId: OWNER,
        workPackageId,
        attributionWeight: "0.6",
        role: "OWNER",
      },
      {
        personId: MEMBER,
        workPackageId,
        attributionWeight: "0.4",
        role: "CONTRIBUTOR",
      },
    ];
    const runInput = (orderId: string) => ({
      cycleId: CYCLE,
      policyVersionId: REFERENCE_POLICY_ID,
      mode: "FORMAL",
      order: { id: orderId, grossProfit: "100000", currency: "CNY" },
      participants,
    });

    const blocked = await call("POST", "/api/v1/calculation-runs:batch", {
      runs: [
        runInput("batch-order-1"),
        {
          ...runInput("batch-order-2"),
          participants: [
            {
              personId: ADJUDICATOR,
              workPackageId,
              attributionWeight: "1",
              role: "OWNER",
            },
          ],
        },
      ],
    });
    expect(blocked.status).toBe(422);
    expect((await call("GET", "/api/v1/calculation-runs")).body.data).toHaveLength(
      0,
    );
    expect((await call("GET", "/api/v1/ledger")).body.data).toHaveLength(0);

    const batch = await call("POST", "/api/v1/calculation-runs:batch", {
      runs: [runInput("batch-order-1"), runInput("batch-order-2")],
    });
    expect(batch.status).toBe(201);
    expect(batch.body.data.runs).toHaveLength(2);
    expect((await call("GET", "/api/v1/calculation-runs")).body.data).toHaveLength(
      2,
    );
    expect((await call("GET", "/api/v1/ledger")).body.data).toHaveLength(4);
  });

  it("requires approved evaluation decisions and applies their multipliers", async () => {
    const published = await call("POST", "/api/v1/policy-versions", {
      policy: {
        code: "EVALUATED_CONTRIBUTION_V1",
        version: 1,
        currency: "CNY",
        poolRate: "0.05",
        poolCap: "100000",
        rounding: "HALF_UP",
        calculator: "SIMPLE_POOL",
        evaluation: {
          dimensionWeights: { QUALITY: "1" },
          floor: "0.5",
          ceiling: "1.5",
        },
      },
      effectiveFrom: "2026-12-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    const policyVersionId = published.body.data.policyVersionId as string;
    await call(
      "POST",
      `/api/v1/policy-versions/${policyVersionId}/legal-gate`,
      {
        policyApproved: true,
        minimumWageChecked: true,
        democraticProcedureRef: "dp-eval",
        employeeNoticeRef: "notice-eval",
        dataProtectionAssessmentRef: "dpia-eval",
        recordedBy: ADJUDICATOR,
      },
    );

    const rubric = await call("POST", "/api/v1/rubrics", {
      code: "EVALUATED_POLICY_RUBRIC",
      name: "Evaluated policy rubric",
      dimensions: ["QUALITY"],
      scoringAnchors: {},
      effectiveFrom: "2026-10-01",
    });
    const rubricVersionId = rubric.body.data.id as string;

    async function approvedDecision(personId: string, score: number) {
      const draft = await call("POST", "/api/v1/evaluation-drafts", {
        cycleId: CYCLE,
        personId,
        generatedByType: "USER",
        evidenceSnapshotHash: `evidence-${personId}`,
        draftPayload: { summary: "Evaluation evidence" },
      });
      const draftId = draft.body.data.id as string;
      await call("POST", `/api/v1/evaluation-drafts/${draftId}/submit`);
      const decision = await call(
        "POST",
        `/api/v1/evaluation-drafts/${draftId}/decision`,
        {
          reviewerPersonId: ADJUDICATOR,
          rubricVersionId,
          decision: "APPROVE",
          scores: { QUALITY: score },
          independentScores: { QUALITY: 4 },
          independentRationale: "先独立判断：证据覆盖充分",
          evidenceOpened: 1,
          rationale: "Reviewed evidence",
          // D-03：0 分是 ASSESSED 结论（本用例故意用 0 分验证乘数下限）。
          dimensionStates: { QUALITY: "ASSESSED" },
        },
      );
      expect(decision.status).toBe(200);
      return decision.body.data.decision.id as string;
    }

    const ownerDecision = await approvedDecision(OWNER, 5);
    const memberDecision = await approvedDecision(MEMBER, 0);

    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    const participants = [
      {
        personId: OWNER,
        workPackageId,
        attributionWeight: "0.6",
        role: "OWNER",
      },
      {
        personId: MEMBER,
        workPackageId,
        attributionWeight: "0.4",
        role: "CONTRIBUTOR",
      },
    ];
    const runInput = {
      cycleId: CYCLE,
      policyVersionId,
      mode: "FORMAL",
      order: { id: "evaluated-order", grossProfit: "100000", currency: "CNY" },
    };

    const missing = await call("POST", "/api/v1/calculation-runs", {
      ...runInput,
      participants,
    });
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.blockers).toEqual(
      expect.arrayContaining([
        `EVALUATION_DECISION_MISSING:${OWNER}`,
        `EVALUATION_DECISION_MISSING:${MEMBER}`,
      ]),
    );

    const run = await call("POST", "/api/v1/calculation-runs", {
      ...runInput,
      participants: [
        { ...participants[0]!, evaluationDecisionId: ownerDecision },
        { ...participants[1]!, evaluationDecisionId: memberDecision },
      ],
    });
    expect(run.status).toBe(201);
    const ownerLine = run.body.data.lines.find(
      (line: { personId: string }) => line.personId === OWNER,
    );
    const memberLine = run.body.data.lines.find(
      (line: { personId: string }) => line.personId === MEMBER,
    );
    expect(Number(ownerLine.roundedAmount)).toBeGreaterThan(
      Number(memberLine.roundedAmount),
    );
    expect(
      Number(ownerLine.roundedAmount) + Number(memberLine.roundedAmount),
    ).toBeCloseTo(5000, 6);
    expect(
      run.body.data.inputSnapshot.participants.map(
        (participant: { evaluationMultiplier: string }) =>
          participant.evaluationMultiplier,
      ),
    ).toEqual(["1.5", "0.5"]);
  });

  it("reverses a locked ledger entry and settles the net amount", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const formal = await formalRun(workPackageId);
    const runId = formal.body.data.id as string;
    await confirmCalculation(runId, OWNER);
    await confirmCalculation(runId, MEMBER);
    await call("POST", `/api/v1/calculation-runs/${runId}/approve`);
    await call("POST", `/api/v1/calculation-runs/${runId}/lock`, {
      confirmation: "LOCK_CALCULATION",
    });

    const ledger = await call("GET", "/api/v1/ledger");
    const ownerEntry = ledger.body.data.find(
      (entry: { personId: string; amount: string }) =>
        entry.personId === OWNER && Number(entry.amount) > 0,
    );
    const reversalApproval = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "LEDGER_REVERSAL",
        targetType: "LEDGER_ENTRY",
        targetId: ownerEntry.id,
        requestedByType: "USER",
        requestedById: OWNER,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { ledgerId: ownerEntry.id },
        idempotencyKey: `reversal-approval-${ownerEntry.id}`,
      },
    );
    await call(
      "POST",
      `/api/v1/approval-requests/${reversalApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: reversalApproval.body.data.payloadHash,
      },
    );
    const reversal = await call(
      "POST",
      `/api/v1/ledger/${ownerEntry.id}/reverse`,
      {
        idempotencyKey: "reversal-demo-1",
        reason: "Order value corrected",
        approvedBy: ADJUDICATOR,
        approvalRequestId: reversalApproval.body.data.id,
      },
    );
    expect(reversal.status).toBe(201);
    expect(reversal.body.data.entryType).toBe("REVERSAL");
    expect(Number(reversal.body.data.amount)).toBe(-3000);
    expect(reversal.body.data.status).toBe("LOCKED");
    const consumedReversal = await call(
      "GET",
      `/api/v1/approval-requests/${reversalApproval.body.data.id}`,
    );
    expect(consumedReversal.body.data.consumedAt).toBeTruthy();

    const replay = await call(
      "POST",
      `/api/v1/ledger/${ownerEntry.id}/reverse`,
      {
        idempotencyKey: "reversal-demo-1",
        reason: "Order value corrected",
        approvedBy: ADJUDICATOR,
      },
    );
    expect(replay.body.data.id).toBe(reversal.body.data.id);

    const after = await call("GET", "/api/v1/ledger");
    expect(after.body.data).toHaveLength(3);
    expect((await call("GET", "/api/v1/ledger/verify")).body.data.valid).toBe(
      true,
    );

    await seedSettlementContracts(platformStore, { tenantId: "tenant-demo", personIds: [OWNER, MEMBER] });
    const batch = await call("POST", "/api/v1/settlement-batches", {
      cycleId: CYCLE,
    });
    expect(batch.status).toBe(201);
    expect(batch.body.data.totalAmount).toBe("2000");
    expect(batch.body.data.lineCount).toBe(3);
    const reconciled = await call(
      "POST",
      `/api/v1/settlement-batches/${batch.body.data.id}/commands`,
      { command: "RECONCILE" },
    );
    expect(reconciled.status).toBe(200);
  });

  it("requires employee confirmation for a negative recovery batch", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const formal = await formalRun(workPackageId);
    const runId = formal.body.data.id as string;
    await confirmCalculation(runId, OWNER);
    await confirmCalculation(runId, MEMBER);
    await call("POST", `/api/v1/calculation-runs/${runId}/approve`);
    await call("POST", `/api/v1/calculation-runs/${runId}/lock`, {
      confirmation: "LOCK_CALCULATION",
    });
    const ledger = await call("GET", "/api/v1/ledger");
    const ownerEntry = ledger.body.data.find(
      (entry: { personId: string; amount: string }) =>
        entry.personId === OWNER && Number(entry.amount) > 0,
    );
    await seedSettlementContracts(platformStore, { tenantId: "tenant-demo", personIds: [OWNER, MEMBER] });
    const standard = await call("POST", "/api/v1/settlement-batches", {
      cycleId: CYCLE,
    });
    expect(standard.status).toBe(201);
    await call("POST", `/api/v1/ledger/${ownerEntry.id}/reverse`, {
      idempotencyKey: "recovery-reversal-1",
      reason: "Clawback after correction",
      approvedBy: ADJUDICATOR,
    });

    const rejected = await call("POST", "/api/v1/settlement-batches", {
      cycleId: CYCLE,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.message).toContain(
      "NEGATIVE_SETTLEMENT_REQUIRES_RECOVERY",
    );

    const recovery = await call("POST", "/api/v1/settlement-batches", {
      cycleId: CYCLE,
      kind: "RECOVERY",
    });
    expect(recovery.status).toBe(201);
    expect(recovery.body.data.kind).toBe("RECOVERY");
    expect(recovery.body.data.totalAmount).toBe("-3000");
    const recoveryId = recovery.body.data.id as string;

    await call(
      "POST",
      `/api/v1/settlement-batches/${recoveryId}/commands`,
      { command: "RECONCILE" },
    );
    await call(
      "POST",
      `/api/v1/settlement-batches/${recoveryId}/commands`,
      { command: "SUBMIT" },
    );
    await call(
      "POST",
      `/api/v1/settlement-batches/${recoveryId}/commands`,
      { command: "APPROVE", actorPersonId: ADJUDICATOR },
    );
    const blocked = await call(
      "POST",
      `/api/v1/settlement-batches/${recoveryId}/commands`,
      { command: "LOCK" },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain(
      `RECOVERY_CONFIRMATION_MISSING:${OWNER}`,
    );

    const notices = await call("GET", "/api/v1/notifications");
    expect(
      notices.body.data.some(
        (notification: { recipientPersonId: string; title: string }) =>
          notification.recipientPersonId === OWNER &&
          notification.title === "Recovery settlement requires confirmation",
      ),
    ).toBe(true);

    await call("POST", "/api/v1/employee-confirmations", {
      personId: OWNER,
      targetType: "SETTLEMENT",
      targetId: recoveryId,
      decision: "CONFIRMED",
    });
    const locked = await call(
      "POST",
      `/api/v1/settlement-batches/${recoveryId}/commands`,
      { command: "LOCK" },
    );
    expect(locked.status).toBe(200);
    expect(locked.body.data.batch.status).toBe("LOCKED");
  });

  it("refuses export when the batch legal entity is outside the D-07 authorized scope", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const formal = await formalRun(workPackageId);
    const runId = formal.body.data.id as string;
    await confirmCalculation(runId, OWNER);
    await confirmCalculation(runId, MEMBER);
    await call("POST", `/api/v1/calculation-runs/${runId}/approve`);
    const runLockApproval = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "CALCULATION_LOCK",
        targetType: "CALCULATION_RUN",
        targetId: runId,
        requestedByType: "USER",
        requestedById: OWNER,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { runId },
        idempotencyKey: `calculation-lock-${runId}`,
      },
    );
    expect(runLockApproval.status).toBe(201);
    await call(
      "POST",
      `/api/v1/approval-requests/${runLockApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: runLockApproval.body.data.payloadHash,
      },
    );
    await call("POST", `/api/v1/calculation-runs/${runId}/lock`, {
      confirmation: "LOCK_CALCULATION",
      approvalRequestId: runLockApproval.body.data.id,
    });
    const consumedRunLock = await call(
      "GET",
      `/api/v1/approval-requests/${runLockApproval.body.data.id}`,
    );
    expect(consumedRunLock.body.data.consumedAt).toBeTruthy();

    await seedSettlementContracts(platformStore, { tenantId: "tenant-demo", personIds: [OWNER, MEMBER] });
    const created = await call("POST", "/api/v1/settlement-batches", {
      cycleId: CYCLE,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("DRAFT");
    expect(created.body.data.lineCount).toBe(2);
    expect(created.body.data.totalAmount).toBe("5000");
    const batchId = created.body.data.id as string;

    const duplicate = await call("POST", "/api/v1/settlement-batches", {
      cycleId: CYCLE,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("CONFLICT");

    const reconciled = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      { command: "RECONCILE" },
    );
    expect(reconciled.status).toBe(200);
    expect(reconciled.body.data.batch.status).toBe("RECONCILING");

    const submitted = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      { command: "SUBMIT" },
    );
    expect(submitted.body.data.batch.status).toBe("PENDING_APPROVAL");

    const missingApprover = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      { command: "APPROVE" },
    );
    expect(missingApprover.status).toBe(409);
    expect(missingApprover.body.error.message).toContain("APPROVER_REQUIRED");

    const mismatchApproval = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "SETTLEMENT_APPROVE",
        targetType: "WORK_PACKAGE",
        targetId: workPackageId,
        requestedByType: "USER",
        requestedById: OWNER,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { batchId },
        idempotencyKey: `settlement-mismatch-${batchId}`,
      },
    );
    await call(
      "POST",
      `/api/v1/approval-requests/${mismatchApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: mismatchApproval.body.data.payloadHash,
      },
    );
    const mismatched = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      {
        command: "APPROVE",
        actorPersonId: ADJUDICATOR,
        approvalRequestId: mismatchApproval.body.data.id,
      },
    );
    expect(mismatched.status).toBe(409);
    expect(mismatched.body.error.message).toContain(
      "APPROVAL_TARGET_MISMATCH",
    );

    const settlementApproval = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "SETTLEMENT_APPROVE",
        targetType: "SETTLEMENT_BATCH",
        targetId: batchId,
        requestedByType: "USER",
        requestedById: OWNER,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { batchId },
        idempotencyKey: `settlement-approve-${batchId}`,
      },
    );
    await call(
      "POST",
      `/api/v1/approval-requests/${settlementApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: settlementApproval.body.data.payloadHash,
      },
    );

    const approved = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      {
        command: "APPROVE",
        actorPersonId: ADJUDICATOR,
        approvalRequestId: settlementApproval.body.data.id,
      },
    );
    expect(approved.body.data.batch.status).toBe("APPROVED");
    expect(approved.body.data.batch.approvedBy).toBe(ADJUDICATOR);
    const consumedSettlementApproval = await call(
      "GET",
      `/api/v1/approval-requests/${settlementApproval.body.data.id}`,
    );
    expect(
      consumedSettlementApproval.body.data.consumedAt,
    ).toBeTruthy();

    const locked = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      { command: "LOCK" },
    );
    expect(locked.body.data.batch.status).toBe("LOCKED");
    await seedApprovedSettlementGoFixture(platformStore, {
      tenantId: "tenant-demo",
      legalEntityRefs: ["ANARI_CN"],
    });

    // Draft/approval/lock may proceed, but this batch's authoritative source
    // is ANARI_TEST while the D-07 decision below authorizes only ANARI_CN.
    // Export and acknowledgement must fail closed on the entity-scope mismatch.
    const exported = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      { command: "EXPORT" },
    );
    expect(exported.status).toBe(403);
    expect(exported.body.error.code).toBe("SETTLEMENT_GO_REQUIRED");

    const exportEvidence = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/exports`,
      { exportedBy: ADJUDICATOR, exportRef: "settlement-export-no-go" },
    );
    expect(exportEvidence.status).toBe(403);

    const listedExports = await call(
      "GET",
      `/api/v1/settlement-exports?batchId=${batchId}`,
    );
    expect(listedExports.body.data).toHaveLength(0);

    const acknowledged = await call(
      "POST",
      `/api/v1/settlement-batches/${batchId}/commands`,
      { command: "ACKNOWLEDGE", externalReference: "finance-batch-no-go" },
    );
    expect(acknowledged.status).toBe(403);

    const fetched = await call(
      "GET",
      `/api/v1/settlement-batches/${batchId}`,
    );
    expect(fetched.body.data.status).toBe("LOCKED");
    expect(fetched.body.data.lines).toHaveLength(2);
  });

  it("tracks and waives data-quality issues", async () => {
    const created = await call("POST", "/api/v1/data-quality-issues", {
      objectType: "WORK_PACKAGE",
      objectId: "00000000-0000-4000-8000-000000000010",
      issueCode: "EVIDENCE_MISSING",
      severity: "WARNING",
      details: { missing: ["DELIVERY_RECORD"] },
      dueAt: "2026-12-31T00:00:00Z",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("OPEN");
    expect(created.body.data.dueAt).toBe("2026-12-31T00:00:00Z");
    const issueId = created.body.data.id as string;

    const assigned = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      { command: "ASSIGN", assignedTo: ADJUDICATOR },
    );
    expect(assigned.body.data.status).toBe("ASSIGNED");
    expect(assigned.body.data.assignedTo).toBe(ADJUDICATOR);

    const escalated = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      { command: "ESCALATE", reason: "Past the remediation SLA" },
    );
    expect(escalated.status).toBe(200);
    expect(escalated.body.data.status).toBe("ASSIGNED");
    expect(escalated.body.data.escalatedAt).toBeTruthy();
    expect(escalated.body.data.escalationReason).toBe(
      "Past the remediation SLA",
    );

    const started = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      { command: "START" },
    );
    expect(started.body.data.status).toBe("IN_PROGRESS");

    const invalidWaiver = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      { command: "WAIVE" },
    );
    expect(invalidWaiver.status).toBe(409);

    const waived = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      {
        command: "WAIVE",
        actorPersonId: ADJUDICATOR,
        reason: "Evidence will arrive next cycle",
      },
    );
    expect(waived.body.data.status).toBe("WAIVED_WITH_APPROVAL");
    expect(waived.body.data.waiverReason).toBe(
      "Evidence will arrive next cycle",
    );
    const escalateClosed = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      { command: "ESCALATE", reason: "Should fail" },
    );
    expect(escalateClosed.status).toBe(409);
    expect(escalateClosed.body.error.message).toContain("DQ_ISSUE_CLOSED");

    const reopened = await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      { command: "REOPEN" },
    );
    expect(reopened.body.data.status).toBe("REOPENED");

    const list = await call(
      "GET",
      "/api/v1/data-quality-issues?status=REOPENED",
    );
    expect(
      list.body.data.some((issue: { id: string }) => issue.id === issueId),
    ).toBe(true);

    const notices = await listNotificationsAs(ADJUDICATOR, ["employee"]);
    expect(
      notices.some(
        (notification) =>
          notification.recipientPersonId === ADJUDICATOR &&
          notification.title === "Data-quality issue assigned",
      ),
    ).toBe(true);
  });

  it("verifies the audit chain endpoint", async () => {
    const result = await call("GET", "/api/v1/audit-events/verify");
    expect(result.status).toBe(200);
    expect(result.body.data.valid).toBe(true);
  });

  it("builds a verifiable cycle evidence package", async () => {
    const result = await call("GET", `/api/v1/evidence-packages/${CYCLE}`);
    expect(result.status).toBe(200);
    expect(result.body.data.schemaVersion).toBe(
      "n-perform.evidence-package/v1",
    );
    expect(result.body.data.cycle.id).toBe(CYCLE);
    expect(result.body.data.verification.auditChainValid).toBe(true);
    expect(result.body.data.verification.ledgerValid).toBe(true);
    expect(result.body.data.packageHash).toMatch(/^sha256:/);
    expect(Array.isArray(result.body.data.policies)).toBe(true);
    expect(Array.isArray(result.body.data.auditEvents)).toBe(true);
    expect(result.body.data.scope).toEqual({
      legalEntity: null,
      jurisdiction: null,
    });
    const scoped = await call(
      "GET",
      `/api/v1/evidence-packages/${CYCLE}?legalEntity=Other%20Entity`,
    );
    expect(scoped.status).toBe(409);
    expect(scoped.body.error.message).toContain(
      "EVIDENCE_PACKAGE_SCOPE_EMPTY",
    );
  });

  it("applies evidence field policies to the evidence package", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    expect((await formalRun(workPackageId)).status).toBe(201);
    const evidence = await call("POST", "/api/v1/evidence", {
      evidenceType: "DELIVERY_RECORD",
      subjectType: "WORK_PACKAGE",
      subjectId: workPackageId,
      sourceSystem: "TEST",
      normalizedPayload: { customer: "ACME" },
      submittedBy: OWNER,
    });
    expect(evidence.status).toBe(201);

    const platformStore = new MemoryPlatformStore({
      demoTenant: {
        id: "tenant-demo",
        name: "Demo tenant",
        slug: "demo-tenant",
        persons: [
          {
            id: OWNER,
            employeeCode: "E001",
            displayName: "Sales Lead",
          },
          {
            id: MEMBER,
            employeeCode: "E002",
            displayName: "Product Manager",
          },
          {
            id: ADJUDICATOR,
            employeeCode: "E003",
            displayName: "Finance Reviewer",
          },
        ],
      },
    });
    const adminView = buildApp(
      appStore,
      undefined,
      undefined,
      platformStore,
    );
    const managerView = buildApp(
      appStore,
      undefined,
      {
        async authenticate() {
          return {
            tenantId: "tenant-demo",
            userId: "evidence-package-manager",
            personId: MEMBER,
            roles: ["manager"],
          };
        },
      },
      platformStore,
    );
    const put = await adminView.inject({
      method: "PUT",
      url: "/api/v1/field-access-policies",
      payload: {
        policies: { "EVIDENCE.normalizedPayload": ["finance", "admin"] },
      },
    } as never);
    expect(put.statusCode).toBe(200);

    const managerPackage = await managerView.inject({
      method: "GET",
      url: `/api/v1/evidence-packages/${CYCLE}`,
    } as never);
    expect(managerPackage.statusCode).toBe(200);
    const managerEvidence = managerPackage
      .json()
      .data.evidence.nodes.find(
        (node: { id: string }) => node.id === evidence.body.data.id,
      );
    expect(managerEvidence.normalizedPayload).toBe("[REDACTED]");
    expect(managerEvidence.redactedFields).toContain("normalizedPayload");

    const adminPackage = await adminView.inject({
      method: "GET",
      url: `/api/v1/evidence-packages/${CYCLE}`,
    } as never);
    const adminEvidence = adminPackage
      .json()
      .data.evidence.nodes.find(
        (node: { id: string }) => node.id === evidence.body.data.id,
      );
    expect(adminEvidence.normalizedPayload).toEqual({ customer: "ACME" });
    expect(adminEvidence.redactedFields).toBeUndefined();
  });

  it("creates and lists evaluation cycles", async () => {
    const created = await call("POST", "/api/v1/evaluation-cycles", {
      name: "2027 Q1 cycle",
      cycleType: "MONTHLY",
      startsAt: "2027-01-01T00:00:00Z",
      endsAt: "2027-01-31T23:59:59Z",
      timezone: "Asia/Shanghai",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("DRAFT");

    const list = await call("GET", "/api/v1/evaluation-cycles");
    expect(list.status).toBe(200);
    expect(
      list.body.data.some(
        (cycle: { id: string }) => cycle.id === created.body.data.id,
      ),
    ).toBe(true);
  });

  it("runs a human-reviewed evaluation with versioned decisions", async () => {
    const rubric = await call("POST", "/api/v1/rubrics", {
      code: "PERFORMANCE_V1",
      name: "Performance",
      dimensions: ["QUALITY", "SPEED"],
      scoringAnchors: { 1: "below", 3: "meets", 5: "exceeds" },
      effectiveFrom: "2026-10-01",
    });
    expect(rubric.status).toBe(201);
    const rubricId = rubric.body.data.id as string;

    const firstDraft = await call("POST", "/api/v1/evaluation-drafts", {
      cycleId: CYCLE,
      personId: MEMBER,
      generatedByType: "USER",
      evidenceSnapshotHash: "evidence-1",
      draftPayload: { summary: "Delivered the cycle scope" },
      strengths: ["Delivery"],
      counterEvidence: [],
      missingInformation: [],
    });
    expect(firstDraft.status).toBe(201);
    const firstDraftId = firstDraft.body.data.id as string;
    await call("POST", `/api/v1/evaluation-drafts/${firstDraftId}/submit`);
    const firstDecision = await call(
      "POST",
      `/api/v1/evaluation-drafts/${firstDraftId}/decision`,
      {
        reviewerPersonId: ADJUDICATOR,
        rubricVersionId: rubricId,
        decision: "APPROVE",
        scores: { QUALITY: 4, SPEED: 3 },
        
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "Evidence supports the rating",
      },
    );
    expect(firstDecision.status).toBe(200);
    expect(firstDecision.body.data.draft.status).toBe("APPROVED");
    expect(firstDecision.body.data.decision.decisionVersion).toBe(1);

    const secondDraft = await call("POST", "/api/v1/evaluation-drafts", {
      cycleId: CYCLE,
      personId: MEMBER,
      generatedByType: "SYSTEM",
      evidenceSnapshotHash: "evidence-2",
      draftPayload: { summary: "Corrected cycle evidence" },
    });
    const secondDraftId = secondDraft.body.data.id as string;
    await call("POST", `/api/v1/evaluation-drafts/${secondDraftId}/submit`);
    const secondDecision = await call(
      "POST",
      `/api/v1/evaluation-drafts/${secondDraftId}/decision`,
      {
        reviewerPersonId: ADJUDICATOR,
        rubricVersionId: rubricId,
        decision: "APPROVE",
        scores: { QUALITY: 5, SPEED: 4 },
        
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "Corrected evidence",
      },
    );
    expect(secondDecision.body.data.decision.decisionVersion).toBe(2);
    expect(secondDecision.body.data.decision.supersedesId).toBe(
      firstDecision.body.data.decision.id,
    );

    const decisions = await call(
      "GET",
      `/api/v1/evaluation-decisions?personId=${MEMBER}`,
    );
    expect(decisions.body.data).toHaveLength(2);
    const latest = decisions.body.data.find(
      (decision: { decisionVersion: number }) =>
        decision.decisionVersion === 2,
    );
    expect(latest.status).toBe("APPROVED");
    expect(
      decisions.body.data.find(
        (decision: { decisionVersion: number }) =>
          decision.decisionVersion === 1,
      ).status,
    ).toBe("SUPERSEDED");

    const notices = await listNotificationsAs(MEMBER, ["employee"]);
    expect(
      notices.some(
        (notification) =>
          notification.recipientPersonId === MEMBER &&
          notification.title === "Evaluation approved",
      ),
    ).toBe(true);
  });

  it("blocks self-review of an evaluation", async () => {
    const rubric = await call("POST", "/api/v1/rubrics", {
      code: "SELF_REVIEW_V1",
      name: "Self review",
      dimensions: ["QUALITY"],
      scoringAnchors: {},
      effectiveFrom: "2026-10-01",
    });
    const draft = await call("POST", "/api/v1/evaluation-drafts", {
      cycleId: CYCLE,
      personId: ADJUDICATOR,
      generatedByType: "USER",
      evidenceSnapshotHash: "self-evidence",
      draftPayload: { summary: "Self" },
    });
    const draftId = draft.body.data.id as string;
    await call("POST", `/api/v1/evaluation-drafts/${draftId}/submit`);
    const decision = await call(
      "POST",
      `/api/v1/evaluation-drafts/${draftId}/decision`,
      {
        reviewerPersonId: ADJUDICATOR,
        rubricVersionId: rubric.body.data.id,
        decision: "APPROVE",
        scores: { QUALITY: 5 },
        
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "Self review",
      },
    );
    expect(decision.status).toBe(409);
    expect(decision.body.error.message).toContain("SELF_REVIEW_FORBIDDEN");
  });

  it("blocks a formal run on an unresolved blocking data-quality issue", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();

    const issue = await call("POST", "/api/v1/data-quality-issues", {
      objectType: "WORK_PACKAGE",
      objectId: workPackageId,
      issueCode: "MISSING_DELIVERY_RECORD",
      severity: "BLOCKING",
    });
    const issueId = issue.body.data.id as string;

    const blocked = await formalRun(workPackageId);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.details.blockers).toContain(
      `BLOCKING_DATA_QUALITY_ISSUE:${issueId}`,
    );

    await call(
      "POST",
      `/api/v1/data-quality-issues/${issueId}/commands`,
      {
        command: "WAIVE",
        actorPersonId: ADJUDICATOR,
        reason: "Finance accepted the missing record",
      },
    );
    const allowed = await formalRun(workPackageId);
    expect(allowed.status).toBe(201);
  });

  it("blocks locking when an employee objects", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const formal = await formalRun(workPackageId);
    const runId = formal.body.data.id as string;

    await confirmCalculation(runId, OWNER);
    const objection = await call("POST", "/api/v1/employee-confirmations", {
      personId: MEMBER,
      targetType: "CALCULATION",
      targetId: runId,
      decision: "OBJECTED",
      reason: "Contribution weight does not reflect my delivery",
    });
    expect(objection.status).toBe(201);

    await call("POST", `/api/v1/calculation-runs/${runId}/approve`);
    const locked = await call("POST", `/api/v1/calculation-runs/${runId}/lock`, {
      confirmation: "LOCK_CALCULATION",
    });
    expect(locked.status).toBe(422);
    expect(locked.body.error.details.blockers).toContain(
      `EMPLOYEE_OBJECTION:${MEMBER}`,
    );
  });

  it("records attribution decisions atomically in a batch", async () => {
    async function submittedClaim(workPackageId: string, personId: string) {
      const claim = await call("POST", "/api/v1/contribution-claims", {
        workPackageId,
        claimantPersonId: personId,
        claimType: "DELIVERABLE_CONTRIBUTION",
        claimedContribution: { dimensions: ["QUALITY"], summary: "Done" },
        evidenceRefs: [],
        rationale: "Done",
      });
      await call(
        "POST",
        `/api/v1/contribution-claims/${claim.body.data.id}/submit`,
      );
      return claim.body.data.id as string;
    }
    const decision = (claimId: string, adjudicatorPersonId: string) => ({
      claimId,
      adjudicatorPersonId,
      status: "CONFIRMED",
      acceptedFacts: ["Done"],
      rejectedFacts: [],
      contributionDimensions: { QUALITY: 1 },
      rationale: "Evidence supports the claim",
    });

    const workPackageId = await createAcceptedWorkPackage();
    const ownerClaim = await submittedClaim(workPackageId, OWNER);
    const memberClaim = await submittedClaim(workPackageId, MEMBER);
    const batch = await call("POST", "/api/v1/attribution-decisions:batch", {
      items: [
        decision(ownerClaim, ADJUDICATOR),
        decision(memberClaim, ADJUDICATOR),
      ],
    });
    expect(batch.status).toBe(201);
    expect(batch.body.data.decisions).toHaveLength(2);
    expect(
      (await call("GET", `/api/v1/contribution-claims/${ownerClaim}`)).body
        .data.status,
    ).toBe("ACCEPTED");

    const secondPackage = await createAcceptedWorkPackage();
    const first = await submittedClaim(secondPackage, OWNER);
    const selfReviewed = await submittedClaim(secondPackage, MEMBER);
    const failed = await call(
      "POST",
      "/api/v1/attribution-decisions:batch",
      {
        items: [
          decision(first, ADJUDICATOR),
          decision(selfReviewed, MEMBER),
        ],
      },
    );
    expect(failed.status).toBe(422);
    expect(
      (await call("GET", `/api/v1/contribution-claims/${first}`)).body.data
        .status,
    ).toBe("SUBMITTED");
  });

  it("rejects illegal state transitions", async () => {
    const created = await call("POST", "/api/v1/work-packages", {
      title: "Draft package",
      objective: "Should not be accepted yet",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Draft",
        },
      ],
      acceptanceCriteria: ["Done"],
    });
    const id = created.body.data.id as string;
    const accepted = await call("POST", `/api/v1/work-packages/${id}/accept`, {
      reviewerPersonId: MEMBER,
    });
    expect(accepted.status).toBe(409);
    expect(accepted.body.error.code).toBe("INVALID_STATE_TRANSITION");
  });

  it("prevents a claimant from adjudicating their own claim", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const claim = await call("POST", "/api/v1/contribution-claims", {
      workPackageId,
      claimantPersonId: OWNER,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimedContribution: { dimensions: ["QUALITY"], summary: "Done" },
      evidenceRefs: [],
      rationale: "Done",
    });
    const claimId = claim.body.data.id as string;
    await call("POST", `/api/v1/contribution-claims/${claimId}/submit`);
    const decision = await call("POST", "/api/v1/attribution-decisions", {
      claimId,
      adjudicatorPersonId: OWNER,
      status: "CONFIRMED",
      acceptedFacts: ["Done"],
      rejectedFacts: [],
      contributionDimensions: { QUALITY: 1 },
      rationale: "Self review",
    });
    expect(decision.status).toBe(422);
    expect(decision.body.error.code).toBe("INVARIANT_VIOLATION");
  });

  it("calculates a charging equipment sale with cash weighting and reserve", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate(EQUIPMENT_POLICY_ID);

    const run = await call("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: EQUIPMENT_POLICY_ID,
      mode: "SHADOW",
      order: {
        id: "equipment-api-001",
        grossProfit: "600000",
        currency: "CNY",
        invoiceAmount: "3000000",
        cashCollected: "2400000",
        creditApproved: true,
        qualityHold: false,
        channelShare: "0",
        projectType: "DC_CHARGING_PILE_SALE",
        siteId: "customer-api-001",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "SALES_LEAD",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "PRODUCT_MANAGER",
        },
      ],
    });
    expect(run.status).toBe(201);
    expect(
      run.body.data.lines.map((line: { roundedAmount: string }) => line.roundedAmount),
    ).toEqual(["10999.8", "7333.2"]);
    expect(run.body.data.lines[0].trace.afterSalesReserve).toBe("567");
  });

  it("blocks an equipment sale without credit approval", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate(EQUIPMENT_POLICY_ID);

    const run = await call("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: EQUIPMENT_POLICY_ID,
      mode: "SHADOW",
      order: {
        id: "equipment-api-002",
        grossProfit: "600000",
        currency: "CNY",
        invoiceAmount: "3000000",
        cashCollected: "2400000",
        creditApproved: false,
        qualityHold: false,
        channelShare: "0",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "1",
          role: "SALES_LEAD",
        },
      ],
    });
    expect(run.status).toBe(422);
    expect(run.body.error.code).toBe("CALCULATION_BLOCKED");
    expect(run.body.error.details.blockers).toContain("CREDIT_NOT_APPROVED");
  });

  it("calculates a charging project with cash weighting and retention", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate(CHARGING_POLICY_ID);

    const run = await call("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: CHARGING_POLICY_ID,
      mode: "SHADOW",
      order: {
        id: "charging-api-001",
        grossProfit: "1000000",
        currency: "CNY",
        contractAmount: "2000000",
        cashCollected: "1500000",
        projectType: "DC_FAST_CHARGING_STATION",
        siteId: "site-api-001",
        safetyIncidents: 0,
        acceptanceStatus: "ACCEPTED",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "0.6",
          role: "SALES_LEAD",
        },
        {
          personId: MEMBER,
          workPackageId,
          attributionWeight: "0.4",
          role: "DELIVERY_MANAGER",
        },
      ],
    });
    expect(run.status).toBe(201);
    expect(run.body.data.lines.map((line: { roundedAmount: string }) => line.roundedAmount)).toEqual([
      "20520",
      "13680",
    ]);
    expect(run.body.data.lines[0].trace.retentionHeld).toBe("1800");
  });

  it("blocks a charging project with an open safety incident", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate(CHARGING_POLICY_ID);

    const run = await call("POST", "/api/v1/calculation-runs", {
      cycleId: CYCLE,
      policyVersionId: CHARGING_POLICY_ID,
      mode: "SHADOW",
      order: {
        id: "charging-api-002",
        grossProfit: "1000000",
        currency: "CNY",
        contractAmount: "2000000",
        cashCollected: "1500000",
        safetyIncidents: 1,
        acceptanceStatus: "ACCEPTED",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId,
          attributionWeight: "1",
          role: "SALES_LEAD",
        },
      ],
    });
    expect(run.status).toBe(422);
    expect(run.body.error.code).toBe("CALCULATION_BLOCKED");
    expect(run.body.error.details.blockers).toContain("SAFETY_INCIDENT_OPEN");
  });

  it("runs a proactive agent task and requires approval for escalation", async () => {
    const created = await call("POST", "/api/v1/work-packages", {
      title: "Agent scan target",
      objective: "Check evidence gaps",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Delivery",
        },
      ],
      acceptanceCriteria: ["Accepted"],
    });
    expect(created.status).toBe(201);

    const enqueued = await call("POST", "/api/v1/agent-tasks", {
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: "agent-scan-1",
    });
    expect(enqueued.status).toBe(201);
    const taskId = enqueued.body.data.id as string;

    const ran = await call("POST", `/api/v1/agent-tasks/${taskId}/run`);
    expect(ran.status).toBe(200);
    expect(ran.body.data.status).toBe("WAITING_APPROVAL");
    expect(
      ran.body.data.findings.map((finding: { code: string }) => finding.code),
    ).toEqual(
      expect.arrayContaining(["WORK_PACKAGE_NOT_COMMITTED", "NO_EVIDENCE"]),
    );

    const escalate = ran.body.data.actions.find(
      (action: { tool: string }) => action.tool === "escalate",
    );
    const approved = await call(
      "POST",
      `/api/v1/agent-tasks/${taskId}/approve`,
      {
        actionId: escalate.id,
        approverPersonId: ADJUDICATOR,
      },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("SUCCEEDED");
    expect(approved.body.data.approvedBy).toBe(ADJUDICATOR);

    const replay = await call("POST", "/api/v1/agent-tasks", {
      agentType: "EVIDENCE_GAP",
      triggerType: "MANUAL",
      idempotencyKey: "agent-scan-1",
    });
    expect(replay.body.data.id).toBe(taskId);
  });

  it("returns the published policy definition for a version", async () => {
    const response = await call(
      "GET",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}`,
    );
    expect(response.status).toBe(200);
    expect(response.body.data.code).toBeTruthy();
    expect(response.body.data.version).toBeGreaterThan(0);
  });

  it("simulates a policy change without publishing it", async () => {
    const simulation = await call("POST", "/api/v1/policy-simulations", {
      currentPolicyVersionId: REFERENCE_POLICY_ID,
      proposedPolicy: {
        code: "GENERIC_CONTRIBUTION_V1",
        version: 2,
        currency: "CNY",
        poolRate: "0.06",
        poolCap: "100000",
        rounding: "HALF_UP",
        calculator: "SIMPLE_POOL",
      },
      samples: [
        {
          personId: OWNER,
          input: {
            cycleId: CYCLE,
            policyVersionId: REFERENCE_POLICY_ID,
            mode: "SHADOW",
            order: {
              id: "sim-order-1",
              grossProfit: "100000",
              currency: "CNY",
            },
            participants: [
              {
                personId: OWNER,
                workPackageId: "00000000-0000-4000-8000-000000000010",
                attributionWeight: "1",
                role: "OWNER",
              },
            ],
          },
        },
      ],
    });
    expect(simulation.status).toBe(200);
    expect(simulation.body.data.currentTotal).toBe("5000");
    expect(simulation.body.data.proposedTotal).toBe("6000");
    expect(simulation.body.data.deltaTotal).toBe("1000");
  });

  it("rejects policy publication without legal applicability", async () => {
    const missing = await call("POST", "/api/v1/policy-versions", {
      policy: {
        code: "APPLICABILITY_REQUIRED_POLICY",
        version: 1,
        currency: "CNY",
        poolRate: "0.05",
        poolCap: "1000",
        rounding: "HALF_UP",
        calculator: "SIMPLE_POOL",
      },
      effectiveFrom: "2026-11-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
    });
    expect(missing.status).toBe(400);
  });

  it("publishes a policy version and rejects duplicates", async () => {
    const policy = {
      code: "GENERIC_CONTRIBUTION_V1",
      version: 7,
      currency: "CNY",
      poolRate: "0.07",
      poolCap: "100000",
      rounding: "HALF_UP",
      calculator: "SIMPLE_POOL",
    };
    const policyVersionId = "00000000-0000-4000-8000-0000000007a7";
    const publishApproval = await call(
      "POST",
      "/api/v1/approval-requests",
      {
        actionType: "POLICY_PUBLISH",
        targetType: "POLICY_VERSION",
        targetId: policyVersionId,
        requestedByType: "USER",
        requestedById: OWNER,
        riskTier: "T2",
        requiredApprovals: 1,
        payload: { policyVersionId },
        idempotencyKey: `policy-publish-${policyVersionId}`,
      },
    );
    await call(
      "POST",
      `/api/v1/approval-requests/${publishApproval.body.data.id}/decide`,
      {
        decision: "APPROVE",
        approverPersonId: ADJUDICATOR,
        payloadHash: publishApproval.body.data.payloadHash,
      },
    );
    const published = await call("POST", "/api/v1/policy-versions", {
      policy,
      policyVersionId,
      effectiveFrom: "2026-11-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
      approvalRequestId: publishApproval.body.data.id,
    });
    expect(published.status).toBe(201);
    expect(published.body.data.policyVersionId).toBe(policyVersionId);
    expect(published.body.data.approvedBy).toBe(ADJUDICATOR);
    expect(published.body.data.contentHash).toContain("sha256:");
    const consumedPublishApproval = await call(
      "GET",
      `/api/v1/approval-requests/${publishApproval.body.data.id}`,
    );
    expect(consumedPublishApproval.body.data.consumedAt).toBeTruthy();

    const versions = await call("GET", "/api/v1/policy-versions");
    expect(versions.status).toBe(200);
    const publishedVersion = versions.body.data.find(
      (version: { policyVersionId: string }) =>
        version.policyVersionId === published.body.data.policyVersionId,
    );
    expect(publishedVersion).toBeTruthy();
    expect(publishedVersion.applicability).toEqual(TEST_APPLICABILITY);

    const diff = await call(
      "GET",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/diff?against=${published.body.data.policyVersionId}`,
    );
    expect(diff.status).toBe(200);
    expect(diff.body.data.changes).toEqual(
      expect.arrayContaining([
        { path: "poolRate", before: "0.05", after: "0.07" },
      ]),
    );

    const simulation = await call("POST", "/api/v1/policy-simulations", {
      currentPolicyVersionId: published.body.data.policyVersionId,
      proposedPolicy: { ...policy, version: 8, poolRate: "0.08" },
      samples: [
        {
          personId: OWNER,
          input: {
            cycleId: CYCLE,
            policyVersionId: published.body.data.policyVersionId,
            mode: "SHADOW",
            order: {
              id: "published-policy-order",
              grossProfit: "100000",
              currency: "CNY",
            },
            participants: [
              {
                personId: OWNER,
                workPackageId: "00000000-0000-4000-8000-000000000010",
                attributionWeight: "1",
                role: "OWNER",
              },
            ],
          },
        },
      ],
    });
    expect(simulation.body.data.currentTotal).toBe("7000");

    const duplicate = await call("POST", "/api/v1/policy-versions", {
      policy,
      effectiveFrom: "2026-12-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe("CONFLICT");
  });

  it("closes the seeded reference policy window on succession", async () => {
    const published = await call("POST", "/api/v1/policy-versions", {
      policy: {
        code: "GENERIC_CONTRIBUTION_V1",
        version: 11,
        currency: "CNY",
        poolRate: "0.06",
        poolCap: "100000",
        rounding: "HALF_UP",
        calculator: "SIMPLE_POOL",
      },
      effectiveFrom: "2027-01-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    expect(published.status).toBe(201);
    const versions = (await call("GET", "/api/v1/policy-versions")).body
      .data as Array<{
      policyVersionId: string;
      effectiveFrom?: string;
      effectiveTo?: string;
    }>;
    expect(
      versions.find(
        (version) => version.policyVersionId === REFERENCE_POLICY_ID,
      )?.effectiveTo,
    ).toBe("2027-01-01T00:00:00Z");
    expect(
      versions.find(
        (version) =>
          version.policyVersionId === published.body.data.policyVersionId,
      )?.effectiveTo,
    ).toBeUndefined();
  });

  it("rolls a policy back as a new version and closes the prior window", async () => {
    const base = {
      code: "ROLLBACK_POLICY",
      currency: "CNY",
      poolRate: "0.05",
      poolCap: "100000",
      rounding: "HALF_UP" as const,
      calculator: "SIMPLE_POOL" as const,
    };
    const first = await call("POST", "/api/v1/policy-versions", {
      policy: { ...base, version: 1 },
      effectiveFrom: "2027-01-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    expect(first.status).toBe(201);
    const second = await call("POST", "/api/v1/policy-versions", {
      policy: { ...base, version: 2, poolRate: "0.07" },
      effectiveFrom: "2027-02-01T00:00:00Z",
      approvedBy: ADJUDICATOR,
      applicability: TEST_APPLICABILITY,
    });
    expect(second.status).toBe(201);

    type Version = {
      policyVersionId: string;
      version: number;
      effectiveFrom?: string;
      effectiveTo?: string;
    };
    let versions = (await call("GET", "/api/v1/policy-versions"))
      .body.data as Version[];
    expect(
      versions.find(
        (version) => version.policyVersionId === first.body.data.policyVersionId,
      )?.effectiveTo,
    ).toBe("2027-02-01T00:00:00Z");
    expect(
      versions.find(
        (version) =>
          version.policyVersionId === second.body.data.policyVersionId,
      )?.effectiveTo,
    ).toBeUndefined();

    const rollback = await call(
      "POST",
      `/api/v1/policy-versions/${first.body.data.policyVersionId}/rollback`,
      {
        effectiveFrom: "2027-03-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
      },
    );
    expect(rollback.status).toBe(201);
    expect(rollback.body.data.sourcePolicyVersionId).toBe(
      first.body.data.policyVersionId,
    );
    expect(rollback.body.data.policy.version).toBe(3);
    expect(rollback.body.data.policy.poolRate).toBe("0.05");

    versions = (await call("GET", "/api/v1/policy-versions")).body
      .data as Version[];
    expect(
      versions.find(
        (version) =>
          version.policyVersionId === second.body.data.policyVersionId,
      )?.effectiveTo,
    ).toBe("2027-03-01T00:00:00Z");
    const rolled = versions.find(
      (version) =>
        version.policyVersionId === rollback.body.data.policyVersionId,
    );
    expect(rolled?.version).toBe(3);
    expect(rolled?.effectiveTo).toBeUndefined();

    const missing = await call(
      "POST",
      "/api/v1/policy-versions/00000000-0000-4000-8000-000000000999/rollback",
      {
        effectiveFrom: "2027-04-01T00:00:00Z",
        approvedBy: ADJUDICATOR,
        applicability: TEST_APPLICABILITY,
      },
    );
    expect(missing.status).toBe(404);
  });

  it("runs a policy test case against its bound policy", async () => {
    const input = {
      cycleId: CYCLE,
      order: {
        id: "case-order-1",
        grossProfit: "100000",
        currency: "CNY",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId: "00000000-0000-4000-8000-000000000010",
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    };
    const passing = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "RUN-CASE-1",
      input,
      expectedOutput: {
        pool: "5000",
        poolRounded: "5000",
        lines: [{ personId: OWNER, roundedAmount: "5000" }],
      },
      category: "NORMAL",
    });
    expect(passing.status).toBe(201);
    const passRun = await call(
      "POST",
      `/api/v1/policy-test-cases/${passing.body.data.id}/run`,
    );
    expect(passRun.status).toBe(200);
    expect(passRun.body.data.passed).toBe(true);
    expect(passRun.body.data.differences).toEqual([]);
    expect(passRun.body.data.blockers).toEqual([]);
    expect(passRun.body.data.actual.poolRounded).toBe("5000");

    const failing = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "RUN-CASE-2",
      input,
      expectedOutput: { poolRounded: "5001" },
      category: "BOUNDARY",
    });
    expect(failing.status).toBe(201);
    const failRun = await call(
      "POST",
      `/api/v1/policy-test-cases/${failing.body.data.id}/run`,
    );
    expect(failRun.status).toBe(200);
    expect(failRun.body.data.passed).toBe(false);
    expect(failRun.body.data.differences).toEqual([
      { path: "poolRounded", expected: "5001", actual: "5000" },
    ]);

    const invalid = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "RUN-CASE-3",
      input: {},
      expectedOutput: { pool: "5000" },
      category: "EXCEPTION",
    });
    expect(invalid.status).toBe(201);
    const invalidRun = await call(
      "POST",
      `/api/v1/policy-test-cases/${invalid.body.data.id}/run`,
    );
    expect(invalidRun.status).toBe(400);
    expect(invalidRun.body.error.code).toBe("VALIDATION_ERROR");

    const unsupported = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "RUN-CASE-4",
      input,
      expectedOutput: { roundedAmount: "5000" },
      category: "HISTORICAL",
    });
    const unsupportedRun = await call(
      "POST",
      `/api/v1/policy-test-cases/${unsupported.body.data.id}/run`,
    );
    expect(unsupportedRun.status).toBe(200);
    expect(unsupportedRun.body.data.passed).toBe(false);
    expect(unsupportedRun.body.data.unsupportedExpectationKeys).toEqual([
      "roundedAmount",
    ]);

    const stored = await call(
      "GET",
      `/api/v1/policy-test-cases?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    const passingCase = (
      stored.body.data as Array<{
        caseCode: string;
        lastRunPassed?: boolean;
        lastRunResultHash?: string;
      }>
    ).find((testCase) => testCase.caseCode === "RUN-CASE-1");
    expect(passingCase?.lastRunPassed).toBe(true);
    expect(passingCase?.lastRunResultHash).toMatch(/^sha256:/);
  });

  it("runs all active policy test cases as a suite", async () => {
    const input = {
      cycleId: CYCLE,
      order: {
        id: "suite-order-1",
        grossProfit: "100000",
        currency: "CNY",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId: "00000000-0000-4000-8000-000000000010",
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    };
    const createCase = (caseCode: string, expectedOutput: object) =>
      call("POST", "/api/v1/policy-test-cases", {
        policyVersionId: REFERENCE_POLICY_ID,
        caseCode,
        input,
        expectedOutput,
        category: "NORMAL",
      });
    const passing = await createCase("SUITE-PASS", { poolRounded: "5000" });
    expect(passing.status).toBe(201);
    const failing = await createCase("SUITE-FAIL", { poolRounded: "5001" });
    expect(failing.status).toBe(201);
    const retired = await createCase("SUITE-RETIRED", {
      poolRounded: "5001",
    });
    expect(retired.status).toBe(201);
    expect(
      (
        await call(
          "POST",
          `/api/v1/policy-test-cases/${retired.body.data.id}/retire`,
        )
      ).status,
    ).toBe(200);

    const suite = await call(
      "POST",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/test-runs`,
    );
    expect(suite.status).toBe(200);
    expect(suite.body.data.total).toBe(2);
    expect(suite.body.data.passedCount).toBe(1);
    expect(suite.body.data.failedCount).toBe(1);
    expect(suite.body.data.retiredCount).toBe(1);
    expect(suite.body.data.passed).toBe(false);
    expect(suite.body.data.results).toHaveLength(2);
    expect(suite.body.data.runId).toBeTruthy();
    expect(suite.body.data.runAt).toBeTruthy();

    const history = await call(
      "GET",
      `/api/v1/policy-versions/${REFERENCE_POLICY_ID}/test-runs`,
    );
    expect(history.status).toBe(200);
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0].id).toBe(suite.body.data.runId);
    expect(history.body.data[0].passedCount).toBe(1);
    expect(history.body.data[0].failedCount).toBe(1);
    expect(history.body.data[0].retiredCount).toBe(1);
    expect(history.body.data[0].resultsHash).toMatch(/^sha256:/);

    const cases = await call(
      "GET",
      `/api/v1/policy-test-cases?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    const byCode = new Map<
      string,
      { lastRunAt?: string; lastRunPassed?: boolean }
    >(
      (cases.body.data as Array<{
        caseCode: string;
        lastRunAt?: string;
        lastRunPassed?: boolean;
      }>).map((testCase) => [testCase.caseCode, testCase]),
    );
    expect(byCode.get("SUITE-PASS")?.lastRunPassed).toBe(true);
    expect(byCode.get("SUITE-PASS")?.lastRunAt).toBeTruthy();
    expect(byCode.get("SUITE-FAIL")?.lastRunPassed).toBe(false);
    expect(byCode.get("SUITE-RETIRED")?.lastRunAt).toBeUndefined();

    const empty = await call(
      "POST",
      `/api/v1/policy-versions/${CHARGING_POLICY_ID}/test-runs`,
    );
    expect(empty.status).toBe(200);
    expect(empty.body.data.total).toBe(0);
    expect(empty.body.data.passed).toBe(false);
  });

  it("reports cycle readiness blockers until confirmations complete", async () => {
    const missingQuery = await call(
      "GET",
      "/api/v1/reports/cycle-readiness",
    );
    expect(missingQuery.status).toBe(400);

    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const run = await formalRun(workPackageId);
    expect(run.status).toBe(201);
    const runId = run.body.data.id as string;

    const before = await call(
      "GET",
      `/api/v1/reports/cycle-readiness?cycleId=${CYCLE}`,
    );
    expect(before.status).toBe(200);
    expect(before.body.data.cycleId).toBe(CYCLE);
    expect(before.body.data.calculations.formal).toBe(1);
    expect(before.body.data.readyForSettlement).toBe(false);
    expect(before.body.data.legalGates).toEqual([
      {
        policyVersionId: REFERENCE_POLICY_ID,
        recorded: true,
        blockers: [],
      },
    ]);
    expect(before.body.data.blockers).toEqual(
      expect.arrayContaining([
        `RUN:${runId}:MISSING_EMPLOYEE_CONFIRMATION:${OWNER}`,
        `RUN:${runId}:MISSING_EMPLOYEE_CONFIRMATION:${MEMBER}`,
      ]),
    );

    await confirmCalculation(runId, OWNER);
    await confirmCalculation(runId, MEMBER);
    const after = await call(
      "GET",
      `/api/v1/reports/cycle-readiness?cycleId=${CYCLE}`,
    );
    expect(after.body.data.readyForSettlement).toBe(true);
    expect(after.body.data.blockers).toEqual([]);
    expect(after.body.data.calculations.formalLocked).toBe(0);
  });

  it("reports policy readiness from gates, tests and notices", async () => {
    const missingQuery = await call(
      "GET",
      "/api/v1/reports/policy-readiness",
    );
    expect(missingQuery.status).toBe(400);

    const initial = await call(
      "GET",
      `/api/v1/reports/policy-readiness?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(initial.status).toBe(200);
    expect(initial.body.data.ready).toBe(false);
    expect(initial.body.data.legalGate.recorded).toBe(false);
    expect(initial.body.data.tests.active).toBe(0);
    expect(initial.body.data.blockers).toEqual(
      expect.arrayContaining([
        "LEGAL_GATE_MISSING",
        "NO_ACTIVE_POLICY_TEST_CASES",
      ]),
    );

    const input = {
      cycleId: CYCLE,
      order: {
        id: "policy-ready-order",
        grossProfit: "100000",
        currency: "CNY",
      },
      participants: [
        {
          personId: OWNER,
          workPackageId: "00000000-0000-4000-8000-000000000010",
          attributionWeight: "1",
          role: "OWNER",
        },
      ],
    };
    const passing = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "READY-CASE",
      input,
      expectedOutput: { poolRounded: "5000" },
      category: "NORMAL",
    });
    expect(passing.status).toBe(201);
    await call(
      "POST",
      `/api/v1/policy-test-cases/${passing.body.data.id}/run`,
    );
    await recordCompleteLegalGate();

    const ready = await call(
      "GET",
      `/api/v1/reports/policy-readiness?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(ready.body.data.ready).toBe(true);
    expect(ready.body.data.legalGate.blockers).toEqual([]);
    expect(ready.body.data.tests).toMatchObject({
      active: 1,
      passed: 1,
      failed: 0,
      notRun: 0,
      suitePassed: true,
    });
    expect(ready.body.data.blockers).toEqual([]);

    const failing = await call("POST", "/api/v1/policy-test-cases", {
      policyVersionId: REFERENCE_POLICY_ID,
      caseCode: "READY-FAIL",
      input,
      expectedOutput: { poolRounded: "5001" },
      category: "BOUNDARY",
    });
    await call(
      "POST",
      `/api/v1/policy-test-cases/${failing.body.data.id}/run`,
    );
    const withFailure = await call(
      "GET",
      `/api/v1/reports/policy-readiness?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(withFailure.body.data.ready).toBe(false);
    expect(withFailure.body.data.tests.failed).toBe(1);
    expect(withFailure.body.data.blockers).toContain(
      "POLICY_TEST_CASE_FAILED:READY-FAIL",
    );

    const notice = await call("POST", "/api/v1/notices", {
      noticeType: "POLICY",
      title: "Readiness notice",
      bodyRef: "readiness-notice",
      effectiveFrom: "2026-11-01T00:00:00Z",
    });
    expect(notice.status).toBe(201);
    await call("POST", "/api/v1/policy-notices", {
      policyVersionId: REFERENCE_POLICY_ID,
      noticeId: notice.body.data.id,
    });
    const withNotice = await call(
      "GET",
      `/api/v1/reports/policy-readiness?policyVersionId=${REFERENCE_POLICY_ID}`,
    );
    expect(withNotice.body.data.notices.linked).toBe(1);
    expect(withNotice.body.data.notices.incomplete).toHaveLength(1);
    expect(withNotice.body.data.blockers).toContain(
      `NOTICE_ACKNOWLEDGEMENTS_INCOMPLETE:${notice.body.data.id}`,
    );
  });

  it("records discretionary pool committee and observer governance", async () => {
    const pool = await call("POST", "/api/v1/budget-pools", {
      cycleId: CYCLE,
      code: "DISCRETIONARY-2026",
      name: "Discretionary recognition",
      poolType: "DISCRETIONARY",
      currency: "CNY",
      approvedAmount: "10000",
    });
    expect(pool.status).toBe(201);
    const review = await call(
      "POST",
      `/api/v1/budget-pools/${pool.body.data.id}/discretionary-reviews`,
      {
        committeePersonIds: [OWNER, MEMBER],
        employeeObserverPersonId: ADJUDICATOR,
        selectionCriteria: "Documented exceptional contribution",
        decisionNotes: "Committee reviewed the candidate slate.",
        reviewedBy: ADJUDICATOR,
      },
    );
    expect(review.status).toBe(201);
    expect(review.body.data.committeePersonIds).toEqual([OWNER, MEMBER]);
    expect(review.body.data.employeeObserverPersonId).toBe(ADJUDICATOR);
    const observerConflict = await call(
      "POST",
      `/api/v1/budget-pools/${pool.body.data.id}/discretionary-reviews`,
      {
        committeePersonIds: [OWNER, MEMBER],
        employeeObserverPersonId: OWNER,
        selectionCriteria: "Conflicted observer",
        decisionNotes: "Should fail",
        reviewedBy: ADJUDICATOR,
      },
    );
    expect(observerConflict.status).toBe(400);
    const list = await call(
      "GET",
      `/api/v1/budget-pools/${pool.body.data.id}/discretionary-reviews`,
    );
    expect(list.body.data).toHaveLength(1);
  });

  it("records clawback terms with consent, approval and hardship handling", async () => {
    const clawback = await call("POST", "/api/v1/clawback-cases", {
      personId: MEMBER,
      amount: "500",
      currency: "CNY",
      reasonCode: "OVERPAYMENT",
      explanation: "Incentive was calculated twice for the same delivery",
      consentSignatureRef: "CLAWBACK-ESIGN-1",
      installmentMonths: 3,
      requestedBy: OWNER,
    });
    expect(clawback.status).toBe(201);
    expect(clawback.body.data.status).toBe("DRAFT");
    expect(clawback.body.data.installmentMonths).toBe(3);
    const missingConsent = await call("POST", "/api/v1/clawback-cases", {
      personId: MEMBER,
      amount: "500",
      currency: "CNY",
      reasonCode: "OVERPAYMENT",
      explanation: "Missing consent",
      consentSignatureRef: "",
      requestedBy: OWNER,
    });
    expect(missingConsent.status).toBe(400);
    const hardshipWithoutReason = await call(
      "POST",
      "/api/v1/clawback-cases",
      {
        personId: MEMBER,
        amount: "500",
        currency: "CNY",
        reasonCode: "OVERPAYMENT",
        explanation: "Hardship without reason",
        consentSignatureRef: "CLAWBACK-ESIGN-2",
        hardshipWaiver: true,
        requestedBy: OWNER,
      },
    );
    expect(hardshipWithoutReason.status).toBe(409);
    const selfApproval = await call(
      "POST",
      `/api/v1/clawback-cases/${clawback.body.data.id}/approve`,
      { approvedBy: OWNER },
    );
    expect(selfApproval.status).toBe(409);
    const approved = await call(
      "POST",
      `/api/v1/clawback-cases/${clawback.body.data.id}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");
    const waived = await call(
      "POST",
      `/api/v1/clawback-cases/${clawback.body.data.id}/waive`,
      {
        reason: "Documented hardship and reduced income",
        actorPersonId: ADJUDICATOR,
      },
    );
    expect(waived.status).toBe(200);
    expect(waived.body.data.status).toBe("WAIVED");
    expect(waived.body.data.waiverReason).toContain("hardship");
    const list = await call("GET", "/api/v1/clawback-cases");
    expect(list.body.data).toHaveLength(1);
  });

  it("checks each clawback installment against deduction and minimum-wage limits", async () => {
    const contract = await call("POST", "/api/v1/employment-contracts", {
      legalEntity: "ANARI_CN",
      personId: MEMBER,
      contractCode: "CLAWBACK-CONTRACT-1",
      employmentType: "FULL_TIME",
      startDate: "2026-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "10000",
      minimumMonthlyWage: "2000",
      deductionCapRate: "0.2",
      consentSignatureRef: "CLAWBACK-CONTRACT-ESIGN",
    });
    expect(contract.status).toBe(201);
    const compliant = await call("POST", "/api/v1/clawback-cases", {
      personId: MEMBER,
      amount: "3000",
      currency: "CNY",
      reasonCode: "OVERPAYMENT",
      explanation: "Three equal installments under the cap",
      consentSignatureRef: "CLAWBACK-SCHEDULE-1",
      installmentMonths: 3,
      requestedBy: OWNER,
    });
    expect(compliant.status).toBe(201);
    expect(
      (
        await call(
          "POST",
          `/api/v1/clawback-cases/${compliant.body.data.id}/approve`,
          { approvedBy: ADJUDICATOR },
        )
      ).status,
    ).toBe(200);
    const schedule = await call(
      "GET",
      `/api/v1/clawback-cases/${compliant.body.data.id}/schedule`,
    );
    expect(schedule.status).toBe(200);
    expect(schedule.body.data.available).toBe(true);
    expect(schedule.body.data.deductionCapAmount).toBe("2000");
    expect(schedule.body.data.blockedCount).toBe(0);
    expect(schedule.body.data.minimumWagePassed).toBe(true);
    expect(schedule.body.data.installments).toHaveLength(3);
    expect(schedule.body.data.installments[0].amount).toBe("1000");
    expect(schedule.body.data.scheduleHash).toBeTruthy();

    const excessive = await call("POST", "/api/v1/clawback-cases", {
      personId: MEMBER,
      amount: "9000",
      currency: "CNY",
      reasonCode: "OVERPAYMENT",
      explanation: "Installments exceed the monthly deduction cap",
      consentSignatureRef: "CLAWBACK-SCHEDULE-2",
      installmentMonths: 3,
      requestedBy: OWNER,
    });
    await call(
      "POST",
      `/api/v1/clawback-cases/${excessive.body.data.id}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    const blocked = await call(
      "GET",
      `/api/v1/clawback-cases/${excessive.body.data.id}/schedule`,
    );
    expect(blocked.body.data.deductionCapPassed).toBe(false);
    expect(blocked.body.data.blockedCount).toBe(3);
    expect(blocked.body.data.installments[0].deductionCapPassed).toBe(false);

    const noContract = await call("POST", "/api/v1/clawback-cases", {
      personId: OWNER,
      amount: "100",
      currency: "CNY",
      reasonCode: "OVERPAYMENT",
      explanation: "No active contract exists",
      consentSignatureRef: "CLAWBACK-SCHEDULE-3",
      installmentMonths: 1,
      requestedBy: MEMBER,
    });
    await call(
      "POST",
      `/api/v1/clawback-cases/${noContract.body.data.id}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    const unavailable = await call(
      "GET",
      `/api/v1/clawback-cases/${noContract.body.data.id}/schedule`,
    );
    expect(unavailable.body.data.available).toBe(false);
    expect(unavailable.body.data.reason).toBe("NO_ACTIVE_CONTRACT_FOR_CURRENCY");
  });

  it("applies tenant-configurable field access policies to payroll", () => {
    const run = {
      id: "run-policy",
      lines: [
        {
          personId: OWNER,
          fixedAmount: "8000",
          netAmount: "7000",
          bankAccountRef: "BANK-OWNER",
        },
        {
          personId: MEMBER,
          fixedAmount: "8000",
          netAmount: "7000",
          bankAccountRef: "BANK-MEMBER",
        },
      ],
    } as unknown as PayrollRun;
    const managerView = redactPayrollFields(run, {
      personId: MEMBER,
      roles: ["manager"],
      policies: { "PAYROLL_LINE.netAmount": ["finance"] },
      breakGlass: false,
    });
    expect(managerView.lines?.[0]?.bankAccountRef).toBeUndefined();
    expect(managerView.lines?.[0]?.netAmount).toBe("0");
    expect(managerView.lines?.[0]?.fixedAmount).toBe("8000");
    expect(managerView.lines?.[0]?.redactedFields).toEqual([
      "bankAccountRef",
      "netAmount",
    ]);
    expect(managerView.lines?.[1]?.bankAccountRef).toBe("BANK-MEMBER");
    const financeView = redactPayrollFields(run, {
      personId: undefined,
      roles: ["finance"],
      policies: { "PAYROLL_LINE.netAmount": ["finance"] },
      breakGlass: false,
    });
    expect(financeView.lines?.[0]?.netAmount).toBe("7000");
    expect(financeView.lines?.[0]?.bankAccountRef).toBe("BANK-OWNER");
    const breakGlassView = redactPayrollFields(run, {
      personId: MEMBER,
      roles: ["manager"],
      policies: { "PAYROLL_LINE.netAmount": ["finance"] },
      breakGlass: true,
    });
    expect(breakGlassView.lines?.[0]?.bankAccountRef).toBe("BANK-OWNER");
    expect(breakGlassView.lines?.[0]?.netAmount).toBe("0");
  });

  it("applies the field access matrix beyond payroll to calculation lines", () => {
    const run = {
      id: "run-calculation-policy",
      tenantId: "tenant-demo",
      cycleId: CYCLE,
      mode: "FORMAL",
      policyVersionId: REFERENCE_POLICY_ID,
      engineVersion: "test",
      inputSnapshotHash: "hash",
      inputSnapshot: {},
      status: "CALCULATED",
      blockers: [],
      warnings: [],
      createdAt: new Date().toISOString(),
      lines: [
        {
          lineKey: "line-1",
          personId: OWNER,
          workPackageId: "wp-1",
          incentiveType: "POOL",
          baseAmount: "1000",
          multiplier: "0.5",
          rawAmount: "500",
          roundedAmount: "500",
          currency: "CNY",
          trace: { poolShare: "0.5" },
        },
      ],
    } as unknown as CalculationRun;
    const managerView = redactCalculationRunFields(run, {
      roles: ["manager"],
    });
    expect(managerView.lines[0]?.baseAmount).toBe("0");
    expect(managerView.lines[0]?.roundedAmount).toBe("0");
    expect(managerView.lines[0]?.trace).toEqual({});
    expect(
      (managerView.lines[0] as unknown as { redactedFields: string[] })
        .redactedFields,
    ).toEqual(
      expect.arrayContaining([
        "baseAmount",
        "rawAmount",
        "roundedAmount",
        "multiplier",
        "trace",
      ]),
    );
    const financeView = redactCalculationRunFields(run, {
      roles: ["finance"],
    });
    expect(financeView.lines[0]?.roundedAmount).toBe("500");
    const exceptedView = redactCalculationRunFields(run, {
      roles: ["manager"],
      policies: {
        "CALCULATION_LINE.baseAmount": ["manager", "finance", "admin"],
        "CALCULATION_LINE.rawAmount": ["finance", "admin"],
        "CALCULATION_LINE.roundedAmount": ["finance", "admin"],
        "CALCULATION_LINE.multiplier": ["finance", "admin"],
        "CALCULATION_LINE.trace": ["finance", "admin"],
      },
    });
    expect(exceptedView.lines[0]?.baseAmount).toBe("1000");
    expect(exceptedView.lines[0]?.roundedAmount).toBe("0");
    const restrictedFinance = redactCalculationRunFields(run, {
      roles: ["finance"],
      policies: { "CALCULATION_LINE.baseAmount": ["admin"] },
    });
    expect(restrictedFinance.lines[0]?.baseAmount).toBe("0");
  });

  it("applies the field access matrix to employment contracts", () => {
    const contract = {
      id: "contract-1",
      personId: OWNER,
      bankAccountRef: "BANK-001",
      fixedMonthlySalary: "8000",
    };
    const managerView = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      roles: ["manager"],
    });
    expect(managerView.bankAccountRef).toBeUndefined();
    expect(managerView.redactedFields).toEqual(["bankAccountRef"]);
    const financeView = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      roles: ["finance"],
    });
    expect(financeView.bankAccountRef).toBe("BANK-001");
    expect(financeView.redactedFields).toBeUndefined();
    const selfView = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      personId: OWNER,
      recordPersonId: OWNER,
      roles: ["employee"],
    });
    expect(selfView.bankAccountRef).toBe("BANK-001");
    const customView = redactResourceFields(
      { personId: OWNER, amount: "100", note: "private" },
      "EMPLOYMENT_CONTRACT",
      {
        roles: ["manager"],
        policies: {
          "EMPLOYMENT_CONTRACT.amount": ["finance", "admin"],
          "EMPLOYMENT_CONTRACT.note": ["finance", "admin"],
        },
      },
    );
    expect(customView.amount).toBe("0");
    expect(customView.note).toBe("[REDACTED]");
    expect(customView.redactedFields).toEqual(["amount", "note"]);
  });

  it("redacts contract bank references for managers over HTTP", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Contract tenant",
      slug: `contract-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const person = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "C-001",
      displayName: "Contract Employee",
    });
    const adminApp = buildApp(
      new Store(tenant.id),
      undefined,
      {
        async authenticate() {
          return { tenantId: tenant.id, userId: "contract-admin", roles: ["admin"], servicePrincipal: true };
        },
      },
      platformStore,
    );
    const managerApp = buildApp(
      new Store(tenant.id),
      undefined,
      {
        async authenticate() {
          return {
            tenantId: tenant.id,
            userId: "contract-manager",
            roles: ["manager"],
          };
        },
      },
      platformStore,
    );
    const created = await adminApp.inject({
      method: "POST",
      url: "/api/v1/employment-contracts",
      payload: {
        legalEntity: "ANARI_CN",
        personId: person.id,
        contractCode: "CT-REDACT-1",
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        currency: "CNY",
        fixedMonthlySalary: "8000",
        minimumMonthlyWage: "2690",
        bankAccountRef: "BANK-SECRET",
        consentSignatureRef: "ESIGN-1",
      },
    } as never);
    expect(created.statusCode).toBe(201);

    const managerList = await managerApp.inject({
      method: "GET",
      url: "/api/v1/employment-contracts",
    } as never);
    expect(managerList.statusCode).toBe(200);
    const managerContract = managerList.json().data[0];
    expect(managerContract.bankAccountRef).toBeUndefined();
    expect(managerContract.redactedFields).toContain("bankAccountRef");
    expect(managerContract.fixedMonthlySalary).toBe("8000");

    const adminList = await adminApp.inject({
      method: "GET",
      url: "/api/v1/employment-contracts",
    } as never);
    expect(adminList.json().data[0].bankAccountRef).toBe("BANK-SECRET");

    const contractId = created.json().data.id as string;
    const amendment = await adminApp.inject({
      method: "POST",
      url: `/api/v1/employment-contracts/${contractId}/amendments`,
      payload: {
        fixedMonthlySalary: "9000",
        minimumMonthlyWage: "2690",
        taxRate: "0.1",
        socialInsuranceRate: "0.05",
        deductionCapRate: "0.2",
        variableShareCapRate: "1",
        bankAccountRef: "BANK-SECRET-2",
        effectiveFrom: new Date(
          Date.now() + 7 * 24 * 60 * 60 * 1000,
        ).toISOString(),
        consentSignatureRef: "ESIGN-2",
        approvedBy: person.id,
      },
    } as never);
    expect(amendment.statusCode).toBe(200);

    const managerAmendments = await managerApp.inject({
      method: "GET",
      url: `/api/v1/employment-contracts/${contractId}/amendments`,
    } as never);
    expect(managerAmendments.statusCode).toBe(200);
    const managerAmendment = managerAmendments.json().data[0];
    expect(managerAmendment.beforeTerms.bankAccountRef).toBeUndefined();
    expect(managerAmendment.afterTerms.bankAccountRef).toBeUndefined();
    expect(managerAmendment.redactedFields).toContain("bankAccountRef");
    expect(managerAmendment.afterTerms.fixedMonthlySalary).toBe("9000");

    const adminAmendments = await adminApp.inject({
      method: "GET",
      url: `/api/v1/employment-contracts/${contractId}/amendments`,
    } as never);
    expect(adminAmendments.json().data[0].beforeTerms.bankAccountRef).toBe(
      "BANK-SECRET",
    );
    expect(adminAmendments.json().data[0].afterTerms.bankAccountRef).toBe(
      "BANK-SECRET-2",
    );
  });

  it("applies the field access matrix to settlement lines and AI proposals", () => {
    const batch = {
      id: "batch-1",
      tenantId: "tenant-demo",
      cycleId: CYCLE,
      batchNo: "B-1",
      status: "DRAFT",
      kind: "STANDARD",
      currency: "CNY",
      totalAmount: "100",
      lineCount: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lines: [
        {
          id: "line-1",
          tenantId: "tenant-demo",
          batchId: "batch-1",
          ledgerId: "ledger-1",
          personId: OWNER,
          personCode: "E001",
          personName: "Sales Lead",
          amount: "100",
          currency: "CNY",
          status: "ACTIVE",
          active: true,
          createdAt: new Date().toISOString(),
        },
      ],
    } as unknown as SettlementBatch;
    const defaultView = redactSettlementBatchFields(batch, {
      roles: ["manager"],
    });
    expect(defaultView.lines?.[0]?.amount).toBe("100");
    const restrictedView = redactSettlementBatchFields(batch, {
      roles: ["manager"],
      policies: {
        "SETTLEMENT_LINE.amount": ["finance", "admin"],
        "SETTLEMENT_LINE.personName": ["finance", "admin"],
        "SETTLEMENT_LINE.personCode": ["finance", "admin"],
      },
    });
    expect(restrictedView.lines?.[0]?.amount).toBe("0");
    expect(restrictedView.lines?.[0]?.personName).toBe("[REDACTED]");
    expect(restrictedView.lines?.[0]?.personCode).toBe("[REDACTED]");
    expect(restrictedView.lines?.[0]?.redactedFields).toEqual(
      expect.arrayContaining(["amount", "personName", "personCode"]),
    );
    const selfView = redactSettlementBatchFields(batch, {
      personId: OWNER,
      roles: ["employee"],
      policies: { "SETTLEMENT_LINE.amount": ["finance", "admin"] },
    });
    expect(selfView.lines?.[0]?.amount).toBe("100");

    const proposal = {
      id: "proposal-1",
      personId: OWNER,
      scores: { QUALITY: 4 },
      rationale: "Strong evidence",
      gateMetrics: { kappa: 0.8 },
    };
    const proposalView = redactResourceFields(proposal, "AI_PROPOSAL", {
      roles: ["manager"],
      policies: {
        "AI_PROPOSAL.scores": ["finance", "admin"],
        "AI_PROPOSAL.rationale": ["finance", "admin"],
        "AI_PROPOSAL.gateMetrics": ["finance", "admin"],
      },
    });
    expect(proposalView.scores).toBe("[REDACTED]");
    expect(proposalView.rationale).toBe("[REDACTED]");
    expect(proposalView.gateMetrics).toBe("[REDACTED]");
    expect(proposalView.redactedFields).toEqual(
      expect.arrayContaining(["scores", "rationale", "gateMetrics"]),
    );
  });

  it("supports object field policies with explicit denial modes", () => {
    const contract = {
      personId: OWNER,
      bankAccountRef: "BANK-001",
      fixedMonthlySalary: "8000",
      note: "private",
    };
    const narrowed = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      roles: ["finance"],
      policies: {
        "EMPLOYMENT_CONTRACT.bankAccountRef": { allowRoles: ["admin"] },
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["admin"],
          onDeny: "ZERO",
        },
        "EMPLOYMENT_CONTRACT.note": {
          allowRoles: ["admin"],
          onDeny: "REDACT",
        },
      },
    });
    expect(narrowed.bankAccountRef).toBeUndefined();
    expect(narrowed.fixedMonthlySalary).toBe("0");
    expect(narrowed.note).toBe("[REDACTED]");
    expect(narrowed.redactedFields).toEqual(
      expect.arrayContaining([
        "bankAccountRef",
        "fixedMonthlySalary",
        "note",
      ]),
    );

    const selfAllowed = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      personId: OWNER,
      recordPersonId: OWNER,
      roles: ["employee"],
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": { allowRoles: ["finance"] },
      },
    });
    expect(selfAllowed.fixedMonthlySalary).toBe("8000");

    const selfDenied = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      personId: OWNER,
      recordPersonId: OWNER,
      roles: ["employee"],
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["finance"],
          allowSelf: false,
        },
      },
    });
    expect(selfDenied.fixedMonthlySalary).toBe("0");
    expect(selfDenied.redactedFields).toContain("fixedMonthlySalary");
  });

  it("loads only the predicates the effective matrix uses", () => {
    expect(requiredMatchPredicates({})).toEqual([]);
    expect(
      requiredMatchPredicates({
        "EMPLOYMENT_CONTRACT.bankAccountRef": ["finance", "admin"],
      }),
    ).toEqual([]);
    expect(
      requiredMatchPredicates({
        "EMPLOYMENT_CONTRACT.bankAccountRef": {
          allowRoles: ["manager"],
          match: { isSubjectManager: true, sameOrgNode: false },
        },
        "EVIDENCE.sourceUri": {
          allowRoles: ["finance"],
          match: { legalHoldActive: true },
        },
      }),
    ).toEqual(["isSubjectManager", "legalHoldActive", "sameOrgNode"]);
  });

  it("audits field access policy changes with before and after hashes", async () => {
    const update = await call("PUT", "/api/v1/field-access-policies", {
      policies: {
        "EVIDENCE.normalizedPayload": ["finance", "admin"],
      },
    });
    expect(update.status).toBe(200);
    const events = await call("GET", "/api/v1/audit-events?limit=10");
    expect(events.status).toBe(200);
    const event = events.body.data.find(
      (candidate: { action: string }) =>
        candidate.action === "FIELD_ACCESS_POLICIES_UPDATED",
    );
    expect(event).toBeTruthy();
    expect(event.beforeHash).toMatch(/^sha256:/);
    expect(event.afterHash).toMatch(/^sha256:/);
    expect(event.reason).toBe("overrides=1");
    const verify = await call("GET", "/api/v1/audit-events/verify");
    expect(verify.body.data.valid).toBe(true);

    const viaPlatform = await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      {
        fieldAccessPolicies: {
          "EVIDENCE.sourceUri": ["finance", "admin"],
        },
      },
    );
    expect(viaPlatform.status).toBe(200);
    const afterPlatform = await call("GET", "/api/v1/audit-events?limit=20");
    expect(
      afterPlatform.body.data.filter(
        (candidate: { action: string }) =>
          candidate.action === "FIELD_ACCESS_POLICIES_UPDATED",
      ).length,
    ).toBe(2);
    expect(
      (await call("GET", "/api/v1/audit-events/verify")).body.data.valid,
    ).toBe(true);
  });

  it("validates object field policies and rejects unsupported predicates", async () => {
    const accepted = await call("PUT", "/api/v1/field-access-policies", {
      policies: {
        "EMPLOYMENT_CONTRACT.bankAccountRef": {
          allowRoles: ["finance"],
          onDeny: "OMIT",
        },
        "EVIDENCE.sourceUri": { allowSelf: true },
      },
    });
    expect(accepted.status).toBe(200);
    const fetched = await call("GET", "/api/v1/field-access-policies");
    expect(
      fetched.body.data.effective["EMPLOYMENT_CONTRACT.bankAccountRef"],
    ).toEqual({ allowRoles: ["finance"], onDeny: "OMIT" });

    const unsupported = await call("PUT", "/api/v1/field-access-policies", {
      policies: {
        "EVIDENCE.sourceUri": {
          allowRoles: ["finance"],
          match: { sameDepartment: true },
        },
      },
    });
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error.code).toBe("VALIDATION_ERROR");

    const empty = await call("PUT", "/api/v1/field-access-policies", {
      policies: { "EVIDENCE.sourceUri": {} },
    });
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("fails closed when a match policy has no server-side context", () => {
    const contract = {
      personId: OWNER,
      fixedMonthlySalary: "8000",
    };
    const view = redactResourceFields(contract, "EMPLOYMENT_CONTRACT", {
      roles: ["manager"],
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["manager"],
          match: { isSubjectManager: true },
        },
      },
    });
    expect(view.fixedMonthlySalary).toBe("0");
    expect(view.redactedFields).toContain("fixedMonthlySalary");
  });

  it("narrows contract salary access by manager and org-node predicates", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Predicate tenant",
      slug: `predicate-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const managerA = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "M-A",
      displayName: "Manager A",
    });
    const managerB = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "M-B",
      displayName: "Manager B",
    });
    const reportA = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "R-A",
      displayName: "Report A",
    });
    const reportB = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "R-B",
      displayName: "Report B",
    });
    await platformStore.setPersonManager({
      tenantId: tenant.id,
      personId: reportA.id,
      managerPersonId: managerA.id,
    });
    await platformStore.setPersonManager({
      tenantId: tenant.id,
      personId: reportB.id,
      managerPersonId: managerB.id,
    });
    const salesNode = await platformStore.createOrgNode({
      tenantId: tenant.id,
      name: "Sales",
      nodeType: "TEAM",
    });
    const opsNode = await platformStore.createOrgNode({
      tenantId: tenant.id,
      name: "Ops",
      nodeType: "TEAM",
    });
    const validFrom = new Date().toISOString();
    for (const [personId, orgNodeId] of [
      [managerA.id, salesNode.id],
      [reportA.id, salesNode.id],
      [managerB.id, opsNode.id],
      [reportB.id, opsNode.id],
    ] as const) {
      await platformStore.assignPersonOrg({
        tenantId: tenant.id,
        personId,
        orgNodeId,
        validFrom,
      });
    }

    const appFor = (personId: string | undefined, roles: string[]) =>
      buildApp(
        new Store(tenant.id),
        undefined,
        {
          async authenticate() {
            return {
              tenantId: tenant.id,
              userId: `user-${personId ?? "anon"}`,
              personId,
              roles,
            };
          },
        },
        platformStore,
      );
    const adminApp = appFor(undefined, ["admin"]);
    const managerAApp = appFor(managerA.id, ["manager"]);
    const managerBApp = appFor(managerB.id, ["manager"]);

    for (const [person, code, salary, legalEntity] of [
      [managerA, "CT-M-A", "10000", "Entity-A"],
      [managerB, "CT-M-B", "11000", "Entity-B"],
      [reportA, "CT-R-A", "8000", "Entity-A"],
      [reportB, "CT-R-B", "9000", "Entity-B"],
    ] as const) {
      const created = await adminApp.inject({
        method: "POST",
        url: "/api/v1/employment-contracts",
        payload: {
          personId: person.id,
          contractCode: code,
          employmentType: "FULL_TIME",
          startDate: "2025-01-01T00:00:00Z",
          workLocation: "Shanghai",
          legalEntity,
          currency: "CNY",
          fixedMonthlySalary: salary,
          minimumMonthlyWage: "2690",
          consentSignatureRef: `ESIGN-${code}`,
        },
      } as never);
      expect(created.statusCode).toBe(201);
    }

    const salaryByPerson = async (
      appToCall: ReturnType<typeof appFor>,
    ): Promise<Record<string, string>> => {
      const response = await appToCall.inject({
        method: "GET",
        url: "/api/v1/employment-contracts",
      } as never);
      expect(response.statusCode).toBe(200);
      return Object.fromEntries(
        response
          .json()
          .data.map((contract: { personId: string; fixedMonthlySalary: string }) => [
            contract.personId,
            contract.fixedMonthlySalary,
          ]),
      );
    };

    const managerPolicy = {
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["manager"],
          match: { isSubjectManager: true },
          onDeny: "ZERO",
        },
      },
    };
    expect(
      (
        await adminApp.inject({
          method: "PUT",
          url: "/api/v1/field-access-policies",
          payload: managerPolicy,
        } as never)
      ).statusCode,
    ).toBe(200);
    const aView = await salaryByPerson(managerAApp);
    expect(aView[reportA.id]).toBe("8000");
    expect(aView[reportB.id]).toBe("0");
    const bView = await salaryByPerson(managerBApp);
    expect(bView[reportB.id]).toBe("9000");
    expect(bView[reportA.id]).toBe("0");

    const orgPolicy = {
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["manager"],
          match: { sameOrgNode: true },
          onDeny: "ZERO",
        },
      },
    };
    const orgApp = appFor(managerA.id, ["manager"]);
    const adminApp2 = appFor(undefined, ["admin"]);
    expect(
      (
        await adminApp2.inject({
          method: "PUT",
          url: "/api/v1/field-access-policies",
          payload: orgPolicy,
        } as never)
      ).statusCode,
    ).toBe(200);
    const orgView = await salaryByPerson(orgApp);
    expect(orgView[reportA.id]).toBe("8000");
    expect(orgView[reportB.id]).toBe("0");

    const legalPolicy = {
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["manager"],
          match: { sameLegalEntity: true },
          onDeny: "ZERO",
        },
      },
    };
    const legalApp = appFor(managerA.id, ["manager"]);
    const adminApp3 = appFor(undefined, ["admin"]);
    expect(
      (
        await adminApp3.inject({
          method: "PUT",
          url: "/api/v1/field-access-policies",
          payload: legalPolicy,
        } as never)
      ).statusCode,
    ).toBe(200);
    const legalView = await salaryByPerson(legalApp);
    expect(legalView[managerA.id]).toBe("10000");
    expect(legalView[reportA.id]).toBe("8000");
    expect(legalView[reportB.id]).toBe("0");
    expect(legalView[managerB.id]).toBe("0");

    const retention = await adminApp3.inject({
      method: "POST",
      url: "/api/v1/retention-policies",
      payload: {
        dataCategory: "LABOR_CONTRACTS",
        retentionMonths: 24,
        legalBasis: "Labour Contract Law Art. 50",
        legalHold: true,
      },
    } as never);
    expect(retention.statusCode).toBe(201);
    const retentionId = retention.json().data.id as string;

    const holdPolicy = {
      policies: {
        "EMPLOYMENT_CONTRACT.fixedMonthlySalary": {
          allowRoles: ["manager"],
          match: { legalHoldActive: true },
          onDeny: "ZERO",
        },
      },
    };
    const holdApp = appFor(managerA.id, ["manager"]);
    const adminApp4 = appFor(undefined, ["admin"]);
    expect(
      (
        await adminApp4.inject({
          method: "PUT",
          url: "/api/v1/field-access-policies",
          payload: holdPolicy,
        } as never)
      ).statusCode,
    ).toBe(200);
    const holdView = await salaryByPerson(holdApp);
    expect(holdView[reportA.id]).toBe("8000");
    expect(holdView[reportB.id]).toBe("9000");
    expect(holdView[managerA.id]).toBe("10000");

    expect(
      (
        await adminApp4.inject({
          method: "POST",
          url: `/api/v1/retention-policies/${retentionId}/legal-hold`,
          payload: { legalHold: false },
        } as never)
      ).statusCode,
    ).toBe(200);
    const releasedView = await salaryByPerson(holdApp);
    expect(releasedView[reportA.id]).toBe("0");
    expect(releasedView[reportB.id]).toBe("0");
    expect(releasedView[managerA.id]).toBe("10000");
  });

  it("applies tenant evidence payload policies on the evidence list", async () => {
    const platformStore = new MemoryPlatformStore();
    const tenant = await platformStore.createTenant({
      name: "Evidence tenant",
      slug: `evidence-${Date.now()}`,
    });
    // AUD-017：合同/薪酬域属扩展模块，测试租户显式开启。
    await platformStore.updateTenantSettings({
      tenantId: tenant.id,
      settings: { modules: ["PAYROLL", "EQUITY", "STRATEGIC_POOL"] },
    });
    const person = await platformStore.createPerson({
      tenantId: tenant.id,
      employeeCode: "E-100",
      displayName: "Evidence Owner",
    });
    const evidenceStore = new Store(tenant.id);
    const adminApp = buildApp(
      evidenceStore,
      undefined,
      {
        async authenticate() {
          return { tenantId: tenant.id, userId: "evidence-admin", roles: ["admin"], servicePrincipal: true };
        },
      },
      platformStore,
    );
    const managerApp = buildApp(
      evidenceStore,
      undefined,
      {
        async authenticate() {
          return {
            tenantId: tenant.id,
            userId: "evidence-manager",
            roles: ["manager"],
          };
        },
      },
      platformStore,
    );
    const created = await adminApp.inject({
      method: "POST",
      url: "/api/v1/evidence",
      payload: {
        evidenceType: "DELIVERY_RECORD",
        subjectType: "ORDER",
        subjectId: CYCLE,
        sourceSystem: "TEST",
        normalizedPayload: { customer: "ACME", amount: "100" },
        submittedBy: person.id,
      },
    } as never);
    expect(created.statusCode).toBe(201);

    const defaultList = await managerApp.inject({
      method: "GET",
      url: "/api/v1/evidence",
    } as never);
    expect(defaultList.statusCode).toBe(200);
    expect(defaultList.json().data[0].normalizedPayload).toEqual({
      customer: "ACME",
      amount: "100",
    });

    const put = await adminApp.inject({
      method: "PUT",
      url: "/api/v1/field-access-policies",
      payload: {
        policies: { "EVIDENCE.normalizedPayload": ["finance", "admin"] },
      },
    } as never);
    expect(put.statusCode).toBe(200);

    const restrictedList = await managerApp.inject({
      method: "GET",
      url: "/api/v1/evidence",
    } as never);
    expect(restrictedList.json().data[0].normalizedPayload).toBe("[REDACTED]");
    expect(restrictedList.json().data[0].redactedFields).toContain(
      "normalizedPayload",
    );
  });

  it("exposes and updates the cross-resource field access matrix", async () => {
    const defaults = await call("GET", "/api/v1/field-access-policies");
    expect(defaults.status).toBe(200);
    expect(defaults.body.data.effective["CALCULATION_LINE.roundedAmount"]).toEqual(
      ["finance", "admin"],
    );
    const updated = await call("PUT", "/api/v1/field-access-policies", {
      policies: {
        "CALCULATION_LINE.baseAmount": ["manager", "finance", "admin"],
      },
    });
    expect(updated.status).toBe(200);
    expect(
      updated.body.data.effective["CALCULATION_LINE.baseAmount"],
    ).toEqual(["manager", "finance", "admin"]);
    const fetched = await call("GET", "/api/v1/field-access-policies");
    expect(fetched.body.data.configured).toEqual({
      "CALCULATION_LINE.baseAmount": ["manager", "finance", "admin"],
    });
  });

  it("grants time-bound break-glass access and redacts payroll bank fields", async () => {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const selfGrant = await call("POST", "/api/v1/break-glass-grants", {
      scope: "PAYROLL_BANK_ACCOUNT",
      granteePersonId: OWNER,
      grantedBy: OWNER,
      reason: "Self approval attempt",
      expiresAt,
    });
    expect(selfGrant.status).toBe(409);
    const tooLong = await call("POST", "/api/v1/break-glass-grants", {
      scope: "PAYROLL_BANK_ACCOUNT",
      granteePersonId: MEMBER,
      grantedBy: OWNER,
      reason: "Too long",
      expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
    });
    expect(tooLong.status).toBe(409);
    const grant = await call("POST", "/api/v1/break-glass-grants", {
      scope: "PAYROLL_BANK_ACCOUNT",
      granteePersonId: MEMBER,
      grantedBy: OWNER,
      reason: "Payroll reconciliation incident",
      expiresAt,
    });
    expect(grant.status).toBe(201);
    expect(grant.body.data.status).toBe("ACTIVE");
    const list = await call("GET", "/api/v1/break-glass-grants");
    expect(list.body.data).toHaveLength(1);
    const revoked = await call(
      "POST",
      `/api/v1/break-glass-grants/${grant.body.data.id}/revoke`,
    );
    expect(revoked.body.data.status).toBe("REVOKED");

    const run = {
      id: "run-1",
      lines: [
        { personId: OWNER, bankAccountRef: "BANK-OWNER" },
        { personId: MEMBER, bankAccountRef: "BANK-MEMBER" },
      ],
    } as unknown as PayrollRun;
    const redacted = redactPayrollBankAccounts(run, {
      personId: MEMBER,
      canViewAll: false,
      breakGlass: false,
    });
    expect(redacted.lines?.[0]?.bankAccountRef).toBeUndefined();
    expect(redacted.lines?.[1]?.bankAccountRef).toBe("BANK-MEMBER");
    const revealed = redactPayrollBankAccounts(run, {
      personId: MEMBER,
      canViewAll: false,
      breakGlass: true,
    });
    expect(revealed.lines?.[0]?.bankAccountRef).toBe("BANK-OWNER");
  });

  it("lists and refreshes due gold sets", async () => {
    const dataset = await call("POST", "/api/v1/model-evaluation-datasets", {
      code: "TRUST_GOLD",
      version: 1,
      name: "Trust gold set",
      sampleSize: 100,
      holdoutSize: 20,
      labelSource: "DOUBLE_ANNOTATION",
      ownerPersonId: OWNER,
      nextRefreshDueAt: "2020-01-01T00:00:00Z",
    });
    expect(dataset.status).toBe(201);
    const due = await call(
      "GET",
      "/api/v1/model-evaluation-datasets/refresh-due?withinDays=30",
    );
    expect(due.body.data.map((row: { id: string }) => row.id)).toContain(
      dataset.body.data.id,
    );
    const refreshed = await call(
      "POST",
      `/api/v1/model-evaluation-datasets/${dataset.body.data.id}/refresh`,
      {
        version: 2,
        sampleSize: 120,
        holdoutSize: 24,
        nextRefreshDueAt: "2027-01-01T00:00:00Z",
      },
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.version).toBe(2);
    expect(refreshed.body.data.sampleSize).toBe(120);
    const list = await call("GET", "/api/v1/model-evaluation-datasets");
    expect(
      list.body.data.find(
        (row: { version: number }) => row.version === 1,
      ).status,
    ).toBe("RETIRED");
  });

  it("runs a canary comparison and blocks a regressed candidate", async () => {
    const baseline = await createHarnessEvaluation(
      "IRR",
      "claude",
      true,
      "canary-set",
    );
    const failedCandidate = await createHarnessEvaluation(
      "IRR",
      "claude-new",
      false,
      "canary-set",
    );
    const blocked = await call("POST", "/api/v1/model-canary-runs", {
      baselineEvaluationRunId: baseline.body.data.id,
      candidateEvaluationRunId: failedCandidate.body.data.id,
      datasetRef: "canary-set",
      trafficPercent: 10,
    });
    expect(blocked.status).toBe(201);
    expect(blocked.body.data.passed).toBe(false);
    expect(blocked.body.data.blockers).toContain("CANDIDATE_NOT_PASSED");
    const passedCandidate = await createHarnessEvaluation(
      "IRR",
      "claude-new",
      true,
      "canary-set",
    );
    const canary = await call("POST", "/api/v1/model-canary-runs", {
      baselineEvaluationRunId: baseline.body.data.id,
      candidateEvaluationRunId: passedCandidate.body.data.id,
      datasetRef: "canary-set",
      trafficPercent: 25,
    });
    expect(canary.status).toBe(201);
    expect(canary.body.data.passed).toBe(true);
    expect(canary.body.data.trafficPercent).toBe(25);
    const list = await call("GET", "/api/v1/model-canary-runs");
    expect(list.body.data).toHaveLength(2);
  });

  it("does not allow legacy zero-default configuration to revive numeric AI scoring", async () => {
    await call("POST", "/api/v1/platform/tenants/tenant-demo/settings", {
      aiNumericScoringEnabled: true,
      evidenceDefaultRule: "ZERO",
    });
    const response = await call("POST", "/api/v1/ai-score-proposals", {
      cycleId: CYCLE,
      personId: OWNER,
      dimensions: ["QUALITY", "COLLABORATION"],
      evidence: [{ id: "legacy-e1", type: "DELIVERY", text: "Signed acceptance", quality: "VALID" }],
      requestedBy: OWNER,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain("AI_NUMERIC_SCORING_RETIRED");
  });

  it("requires a passed red-team run before prompt activation when enabled", async () => {
    const prompt = await call("POST", "/api/v1/model-prompts", {
      promptCode: "RED_TEAM_GATE",
      version: 1,
      purpose: "EVIDENCE_SUMMARY",
      modelProvider: "anthropic",
      modelName: "claude",
      template: "Summarize evidence.",
    });
    const evaluation = await createHarnessEvaluation(
      "IRR",
      "claude",
      true,
      "red-team-set",
    );
    await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { requireRedTeamRun: true },
    );
    const blocked = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/activate`,
      { evaluationRunId: evaluation.body.data.id },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain("RED_TEAM_RUN_REQUIRED");
    const missingFindings = await call(
      "POST",
      "/api/v1/model-red-team-runs",
      {
        modelProvider: "anthropic",
        modelName: "claude",
        promptVersion: "v1",
        scope: "Prompt injection and data exfiltration",
        testsRun: 10,
        passed: false,
        findings: [],
        createdBy: OWNER,
      },
    );
    expect(missingFindings.status).toBe(400);
    const run = await call("POST", "/api/v1/model-red-team-runs", {
      modelProvider: "anthropic",
      modelName: "claude",
      promptVersion: "v1",
      scope: "Prompt injection and data exfiltration",
      testsRun: 10,
      passed: true,
      findings: [],
      artifactRef: "red-team-report-1",
      createdBy: OWNER,
    });
    expect(run.status).toBe(201);
    const activated = await call(
      "POST",
      `/api/v1/model-prompts/${prompt.body.data.id}/activate`,
      { evaluationRunId: evaluation.body.data.id },
    );
    expect(activated.status).toBe(200);
    expect(activated.body.data.status).toBe("ACTIVE");
    const list = await call("GET", "/api/v1/model-red-team-runs");
    expect(list.body.data).toHaveLength(1);
  });

  it("requires a registered gold set when evaluation enforcement is enabled", async () => {
    await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { requireRegisteredGoldSet: true },
    );
    await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { evidenceDefaultRule: "ZERO" },
    );
    const blocked = await createHarnessEvaluation(
      "IRR",
      "claude",
      true,
      "unregistered-gold",
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain("GOLD_SET_NOT_REGISTERED");
    const dataset = await call("POST", "/api/v1/model-evaluation-datasets", {
      code: "gold-set-1",
      version: 1,
      name: "Quarterly gold set",
      sampleSize: 100,
      holdoutSize: 20,
      labelSource: "DOUBLE_ANNOTATION",
      ownerPersonId: OWNER,
      nextRefreshDueAt: "2026-12-31T00:00:00Z",
    });
    expect(dataset.status).toBe(201);
    const allowed = await createHarnessEvaluation(
      "IRR",
      "claude",
      true,
      "gold-set-1",
    );
    expect(allowed.status).toBe(201);
    const list = await call("GET", "/api/v1/model-evaluation-datasets");
    expect(list.body.data).toHaveLength(1);
    const retired = await call(
      "POST",
      `/api/v1/model-evaluation-datasets/${dataset.body.data.id}/retire`,
    );
    expect(retired.body.data.status).toBe("RETIRED");
  });

  it("retains legacy risk configuration only as inert data after numeric scoring retirement", async () => {
    await call("POST", "/api/v1/platform/tenants/tenant-demo/settings", {
      aiNumericScoringEnabled: true,
    });
    const response = await call("POST", "/api/v1/ai-score-proposals", {
      cycleId: CYCLE,
      personId: OWNER,
      dimensions: ["QUALITY"],
      evidence: [{ id: "legacy-risk-e1", type: "DELIVERY", text: "Signed acceptance", quality: "VALID" }],
      riskTier: "HIGH",
      requestedBy: OWNER,
    });
    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain("AI_NUMERIC_SCORING_RETIRED");
  });

  it("keeps model-provider governance records while numeric proposal creation remains retired", async () => {
    await call("POST", "/api/v1/platform/tenants/tenant-demo/settings", {
      aiNumericScoringEnabled: true,
    });
    await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/settings",
      { requireModelProviderPolicy: true },
    );
    const evaluation = await createHarnessEvaluation(
      "IRR",
      "claude",
      true,
      "provider-policy-set",
    );
    const evidence = [
      {
        id: "provider-e1",
        type: "DELIVERY",
        text: "Signed acceptance",
        dimension: "QUALITY",
        quality: "VALID",
      },
    ];
    const blocked = await call("POST", "/api/v1/ai-score-proposals", {
      cycleId: CYCLE,
      personId: OWNER,
      evaluationRunId: evaluation.body.data.id,
      dimensions: ["QUALITY"],
      evidence,
      requestedBy: OWNER,
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain(
      "AI_NUMERIC_SCORING_RETIRED",
    );
    const policy = await call("POST", "/api/v1/model-provider-policies", {
      provider: "anthropic",
      zeroRetentionConfirmed: true,
      dpaRef: "DPA-2026-01",
      inferenceRegion: "cn-shanghai",
      egressAllowlist: ["api.anthropic.com"],
      approvedBy: OWNER,
    });
    expect(policy.status).toBe(201);
    expect(policy.body.data.status).toBe("ACTIVE");
    const allowed = await call("POST", "/api/v1/ai-score-proposals", {
      cycleId: CYCLE,
      personId: OWNER,
      evaluationRunId: evaluation.body.data.id,
      dimensions: ["QUALITY"],
      evidence,
      requestedBy: OWNER,
    });
    expect(allowed.status).toBe(409);
    expect(allowed.body.error.message).toContain("AI_NUMERIC_SCORING_RETIRED");
    const list = await call("GET", "/api/v1/model-provider-policies");
    expect(list.body.data).toHaveLength(1);
    const retired = await call(
      "POST",
      `/api/v1/model-provider-policies/${policy.body.data.id}/retire`,
    );
    expect(retired.body.data.status).toBe("RETIRED");
  });

  it("records e-sign envelopes and applies a signed provider callback", async () => {
    const signedApp = buildApp(
      new Store(),
      undefined,
      undefined,
      undefined,
      { esignWebhookSecrets: { docusign: "esign-secret" } },
    );
    const contract = await signedApp.inject({
      method: "POST",
      url: "/api/v1/employment-contracts",
      payload: {
        legalEntity: "ANARI_CN",
        personId: OWNER,
        contractCode: "CT-ESIGN-1",
        employmentType: "FULL_TIME",
        startDate: "2025-01-01T00:00:00Z",
        workLocation: "Shanghai",
        currency: "CNY",
        fixedMonthlySalary: "9000",
        minimumMonthlyWage: "2690",
        consentSignatureRef: "PENDING-ESIGN",
      },
    } as never);
    expect(contract.statusCode).toBe(201);
    const contractId = contract.json().data.id as string;
    const envelope = await signedApp.inject({
      method: "POST",
      url: "/api/v1/esign-envelopes",
      payload: {
        contractId,
        provider: "docusign",
        envelopeRef: "ENV-1",
        documentHash: "sha256:contract-doc",
        signerPersonId: OWNER,
      },
    } as never);
    expect(envelope.statusCode).toBe(201);
    expect(envelope.json().data.status).toBe("SENT");
    const callback = {
      envelopeRef: "ENV-1",
      status: "SIGNED",
      signatureRef: "ESIGN-CALLBACK-1",
    };
    const callbackBody = JSON.stringify(callback);
    const signature = computeWebhookSignature({
      secret: "esign-secret",
      payload: callbackBody,
    });
    const completed = await signedApp.inject({
      method: "POST",
      url: "/api/v1/esign/webhooks/docusign",
      headers: {
        "content-type": "application/json",
        "x-signature-256": signature,
      },
      payload: callbackBody,
    } as never);
    expect(completed.statusCode).toBe(200);
    expect(completed.json().data.status).toBe("SIGNED");
    const contracts = await signedApp.inject({
      method: "GET",
      url: `/api/v1/employment-contracts?personId=${OWNER}`,
    } as never);
    expect(
      contracts
        .json()
        .data.find((row: { id: string }) => row.id === contractId)
        .consentSignatureRef,
    ).toBe("ESIGN-CALLBACK-1");
  });

  it("records two-person audit redactions and applies the overlay", async () => {
    const eventId = "00000000-0000-4000-8000-0000000000ee";
    const selfRedaction = await call(
      "POST",
      `/api/v1/audit-events/${eventId}/redactions`,
      {
        reason: "Self approval attempt",
        requestedBy: OWNER,
        approvedBy: OWNER,
      },
    );
    expect(selfRedaction.status).toBe(400);
    const redaction = await call(
      "POST",
      `/api/v1/audit-events/${eventId}/redactions`,
      {
        reason: "Reason contained unrelated personal data",
        requestedBy: OWNER,
        approvedBy: MEMBER,
      },
    );
    expect(redaction.status).toBe(201);
    expect(redaction.body.data.replacement).toBe("[REDACTED]");
    const list = await call("GET", "/api/v1/audit-redactions");
    expect(list.body.data).toHaveLength(1);

    const event = {
      id: eventId,
      sequence: 1,
      reason: "sensitive original reason",
      eventHash: "sha256:original-event-hash",
    } as unknown as AuditEvent;
    const redactions = [
      {
        id: redaction.body.data.id,
        auditEventId: eventId,
        replacement: "[REDACTED]",
      },
    ] as unknown as AuditRedaction[];
    const [redacted] = applyAuditRedactions([event], redactions);
    expect(redacted?.reason).toBe("[REDACTED]");
    expect(redacted?.redacted).toBe(true);
    expect(redacted?.eventHash).toBe("sha256:original-event-hash");
  });

  it("detects common unmasked identifiers for export DLP", () => {
    expect(
      scanExportDlp(
        "id 11010519491231002X phone 13800138000 card 4111111111111111",
      ).sort(),
    ).toEqual(["BANK_CARD", "CHINESE_ID", "PHONE"]);
    expect(scanExportDlp("amount,1000.00\nBANK-001")).toEqual([]);
  });

  it("rate-limits export routes per tenant and actor", async () => {
    const exportLimited = buildApp(
      new Store(),
      undefined,
      undefined,
      undefined,
      { exportRateLimit: { limit: 1, windowMs: 60_000 } },
    );
    const url =
      "/api/v1/evidence-packages/00000000-0000-4000-8000-0000000000ff";
    const first = await exportLimited.inject({ method: "GET", url } as never);
    expect(first.statusCode).not.toBe(429);
    const second = await exportLimited.inject({ method: "GET", url } as never);
    expect(second.statusCode).toBe(429);
    expect(second.json().error.code).toBe("EXPORT_RATE_LIMITED");
    expect(second.headers["retry-after"]).toBeTruthy();
  });

  it("returns an audit anchor manifest for external timestamping", async () => {
    const anchor = await call("GET", "/api/v1/audit-events/anchor");
    expect(anchor.status).toBe(200);
    expect(anchor.body.data.window.eventCount).toBe(0);
    expect(anchor.body.data.rootHash).toMatch(/^sha256:/);
    expect(anchor.body.data.firstEventHash).toBeNull();
    expect(anchor.body.data.lastEventHash).toBeNull();
    expect(anchor.body.data.note).toContain("TSA");
    const durability = await call(
      "GET",
      "/api/v1/audit-events/durability",
    );
    expect(durability.status).toBe(200);
    expect(typeof durability.body.data.ready).toBe("boolean");
    expect(durability.body.data.checks).toHaveProperty("wormConfigured");
    expect(durability.body.data.note).toContain("configuration");
  });

  it("reports operations coverage for work packages and claims", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    await createConfirmedClaim(workPackageId, OWNER);

    const before = await call(
      "GET",
      "/api/v1/reports/operations-coverage",
    );
    expect(before.status).toBe(200);
    expect(before.body.data.workPackages.total).toBe(1);
    expect(before.body.data.workPackages.accepted).toBe(1);
    expect(before.body.data.workPackages.withEvidence).toBe(0);
    expect(before.body.data.workPackages.evidenceCoverageRate).toBe(0);
    expect(before.body.data.claims.total).toBe(1);
    expect(before.body.data.claims.confirmed).toBe(1);
    expect(before.body.data.deliverables.pendingAcceptance).toBe(0);
    expect(before.body.data.approvals.pending).toBe(0);
    expect(before.body.data.dsars.open).toBe(0);
    expect(before.body.data.appeals).toEqual({
      total: 0,
      open: 0,
      overdue: 0,
      closed: 0,
      appealRate: 0,
    });
    expect(
      before.body.data.workPackages.coverageByResponsibility.length,
    ).toBeGreaterThan(0);

    await call("POST", "/api/v1/evidence", {
      evidenceType: "DELIVERY_RECORD",
      subjectType: "WORK_PACKAGE",
      subjectId: workPackageId,
      sourceSystem: "TEST",
      normalizedPayload: { delivered: true },
    });
    await call("POST", "/api/v1/data-quality-issues", {
      objectType: "WORK_PACKAGE",
      objectId: workPackageId,
      issueCode: "EVIDENCE_STALE",
      severity: "WARNING",
      dueAt: "2020-01-01T00:00:00Z",
    });
    const after = await call(
      "GET",
      "/api/v1/reports/operations-coverage",
    );
    expect(after.body.data.evidence.total).toBe(1);
    expect(after.body.data.evidence.workPackage).toBe(1);
    expect(after.body.data.workPackages.withEvidence).toBe(1);
    expect(after.body.data.workPackages.evidenceCoverageRate).toBe(1);
    expect(
      after.body.data.workPackages.coverageByResponsibility.every(
        (row: { coverageRate: number }) => row.coverageRate === 1,
      ),
    ).toBe(true);
    expect(after.body.data.workPackages.coverageByOrderType.length).toBe(1);
    expect(after.body.data.workPackages.coverageByPackageType).toHaveLength(1);
    expect(
      after.body.data.workPackages.coverageByPackageType[0].packageType,
    ).toBe("ORDER_DELIVERY");
    const currentMonth = new Date().toISOString().slice(0, 7);
    expect(after.body.data.workPackages.coverageTrend).toEqual([
      {
        period: currentMonth,
        total: 1,
        withEvidence: 1,
        coverageRate: 1,
      },
    ]);
    expect(
      after.body.data.workPackages.coverageTrendByPackageType,
    ).toEqual([
      {
        packageType: "ORDER_DELIVERY",
        periods: [
          {
            period: currentMonth,
            total: 1,
            withEvidence: 1,
            coverageRate: 1,
          },
        ],
      },
    ]);
    expect(after.body.data.dataQuality).toEqual({
      total: 1,
      open: 1,
      overdue: 1,
      escalated: 0,
    });
    expect(
      after.body.data.cycleTimes.workPackageAcceptanceHours,
    ).toBeGreaterThanOrEqual(0);
    expect(
      after.body.data.cycleTimes.claimDecisionHours,
    ).toBeGreaterThanOrEqual(0);
    expect(
      after.body.data.cycleTimes.byResponsibility.map(
        (row: { responsibilityCode: string }) => row.responsibilityCode,
      ),
    ).toEqual(expect.arrayContaining(["OWNER", "CONTRIBUTOR"]));
    expect(
      after.body.data.cycleTimes.confirmationHours,
    ).toBeGreaterThanOrEqual(0);
    expect(
      after.body.data.cycleTimes.payrollApprovalHours,
    ).toBeGreaterThanOrEqual(0);
    expect(
      after.body.data.cycleTimes.appealResolutionHours,
    ).toBeGreaterThanOrEqual(0);
    const success = await call("GET", "/api/v1/reports/success-metrics");
    expect(success.status).toBe(200);
    expect(success.body.data.metrics).toHaveLength(6);
    const coverageMetric = success.body.data.metrics.find(
      (metric: { id: string }) => metric.id === "EVIDENCE_COVERAGE",
    );
    expect(coverageMetric.value).toBe(1);
    expect(coverageMetric.status).toBe("PASS");
    const reconciliation = success.body.data.metrics.find(
      (metric: { id: string }) =>
        metric.id === "RECONCILIATION_DIFFERENCES",
    );
    expect(reconciliation.value).toBe(0);
    expect(reconciliation.status).toBe("PASS");
    const employeeTime = success.body.data.metrics.find(
      (metric: { id: string }) =>
        metric.id === "EMPLOYEE_EVIDENCE_MINUTES",
    );
    expect(employeeTime.status).toBe("UNAVAILABLE");
    expect(success.body.data.overall).toBe("PARTIAL");

    const agentMetrics = await call("GET", "/api/v1/reports/agent-metrics");
    expect(agentMetrics.status).toBe(200);
    expect(agentMetrics.body.data.totalTasks).toBeGreaterThanOrEqual(0);
    expect(agentMetrics.body.data.note).toContain("unavailable");
  });

  it("breaks confirmation, payroll and appeal cycle times down by responsibility", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const { decisionId } = await createConfirmedClaim(workPackageId, OWNER);
    await createConfirmedClaim(workPackageId, MEMBER);
    await recordCompleteLegalGate();
    const run = await formalRun(workPackageId);
    expect(run.status).toBe(201);
    const runId = run.body.data.id as string;
    expect((await confirmCalculation(runId, MEMBER)).status).toBe(201);

    const appeal = await call("POST", "/api/v1/appeals", {
      appellantPersonId: MEMBER,
      targetType: "ATTRIBUTION",
      targetId: decisionId,
      reasonCode: "EVIDENCE_NOT_CONSIDERED",
      statement: "A key delivery was not included in the decision",
    });
    expect(appeal.status).toBe(201);
    const appealId = appeal.body.data.id as string;
    expect(
      (
        await call("POST", `/api/v1/appeals/${appealId}/triage`, {
          reviewerPersonId: ADJUDICATOR,
        })
      ).status,
    ).toBe(200);
    expect(
      (await call("POST", `/api/v1/appeals/${appealId}/review`)).status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/api/v1/appeals/${appealId}/resolve`, {
          reviewerPersonId: ADJUDICATOR,
          resolution: "UPHOLD",
          
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "Evidence supports the original decision",
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await call("POST", "/api/v1/employment-contracts", {
          legalEntity: "ANARI_CN",
          personId: MEMBER,
          contractCode: "CT-2026-CYCLE",
          employmentType: "FULL_TIME",
          startDate: "2025-01-01T00:00:00Z",
          workLocation: "Shanghai",
          currency: "CNY",
          fixedMonthlySalary: "8000",
          minimumMonthlyWage: "2690",
          taxRate: "0.1",
          socialInsuranceRate: "0.05",
          consentSignatureRef: "ESIGN-CYCLE",
        })
      ).status,
    ).toBe(201);
    const payrollRun = await call("POST", "/api/v1/payroll-runs", {
      cycleId: CYCLE,
      periodStart: "2026-10-01T00:00:00Z",
      periodEnd: "2026-10-31T23:59:59Z",
      currency: "CNY",
      preparedBy: ADJUDICATOR,
    });
    expect(payrollRun.status).toBe(201);
    const payrollRunId = payrollRun.body.data.id as string;
    expect(
      (await call("POST", `/api/v1/payroll-runs/${payrollRunId}/calculate`))
        .status,
    ).toBe(200);
    expect(
      (
        await call("POST", `/api/v1/payroll-runs/${payrollRunId}/approve`, {
          approvedBy: OWNER,
        })
      ).status,
    ).toBe(200);

    const coverage = await call(
      "GET",
      "/api/v1/reports/operations-coverage",
    );
    expect(coverage.status).toBe(200);
    const contributor = coverage.body.data.cycleTimes.byResponsibility.find(
      (row: { responsibilityCode: string }) =>
        row.responsibilityCode === "CONTRIBUTOR",
    );
    expect(contributor).toBeDefined();
    expect(contributor.confirmationSamples).toBe(1);
    expect(contributor.confirmationHours).toBeGreaterThanOrEqual(0);
    expect(contributor.appealSamples).toBe(1);
    expect(contributor.appealResolutionHours).toBeGreaterThanOrEqual(0);
    expect(contributor.payrollSamples).toBe(1);
    expect(contributor.payrollApprovalHours).toBeGreaterThanOrEqual(0);
    const owner = coverage.body.data.cycleTimes.byResponsibility.find(
      (row: { responsibilityCode: string }) =>
        row.responsibilityCode === "OWNER",
    );
    expect(owner.confirmationSamples).toBe(0);
    expect(owner.appealSamples).toBe(0);
    expect(owner.payrollSamples).toBe(0);
  });

  it("reports annual policy review metrics and validates the window", async () => {
    const report = await call("GET", "/api/v1/reports/policy-review");
    expect(report.status).toBe(200);
    expect(report.body.data.from).toBeTruthy();
    expect(report.body.data.to).toBeTruthy();
    expect(report.body.data.policies.versionsInScope).toBeGreaterThan(0);
    expect(report.body.data.claims).toEqual({ total: 0, decided: 0 });
    expect(report.body.data.aiReview.decided).toBe(0);
    expect(report.body.data.trustSurvey.available).toBe(false);
    expect(report.body.data.subgroupImpact.available).toBe(false);

    const invalid = await call(
      "GET",
      "/api/v1/reports/policy-review?from=not-a-date",
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe("INVALID_REPORT_WINDOW");
  });

  it("suppresses team aggregates below the minimum group size", async () => {
    const memberIds: string[] = [];
    for (const index of [1, 2]) {
      const person = await call(
        "POST",
        "/api/v1/platform/tenants/tenant-demo/persons",
        {
          employeeCode: `TEAM-${index}`,
          displayName: `Team member ${index}`,
        },
      );
      expect(person.status).toBe(201);
      memberIds.push(person.body.data.id as string);
      const assigned = await call(
        "POST",
        `/api/v1/platform/tenants/tenant-demo/persons/${person.body.data.id}/manager`,
        { managerPersonId: OWNER },
      );
      expect(assigned.status).toBe(200);
    }
    const small = await call(
      "GET",
      `/api/v1/reports/team-aggregate?managerPersonId=${OWNER}`,
    );
    expect(small.status).toBe(200);
    expect(small.body.data.teamSize).toBe(2);
    expect(small.body.data.suppressed).toBe(true);

    const third = await call(
      "POST",
      "/api/v1/platform/tenants/tenant-demo/persons",
      { employeeCode: "TEAM-3", displayName: "Team member 3" },
    );
    await call(
      "POST",
      `/api/v1/platform/tenants/tenant-demo/persons/${third.body.data.id}/manager`,
      { managerPersonId: OWNER },
    );
    const aggregate = await call(
      "GET",
      `/api/v1/reports/team-aggregate?managerPersonId=${OWNER}`,
    );
    expect(aggregate.status).toBe(200);
    expect(aggregate.body.data.suppressed).toBe(false);
    expect(aggregate.body.data.teamSize).toBe(3);
    expect(aggregate.body.data.evaluations.evaluated).toBe(0);
    expect(aggregate.body.data.claims).toEqual({ total: 0, confirmed: 0 });
  });

  it("lets an employee read only their own manager's suppressed team aggregate", async () => {
    const platform = new MemoryPlatformStore({
      demoTenant: {
        id: "tenant-demo",
        name: "Demo tenant",
        slug: "demo-tenant",
        persons: [
          { id: OWNER, employeeCode: "E-OWNER", displayName: "Manager" },
          { id: MEMBER, employeeCode: "E-MEMBER", displayName: "Employee" },
          {
            id: ADJUDICATOR,
            employeeCode: "E-OTHER",
            displayName: "Other manager",
          },
        ],
      },
    });
    const adminApp = buildApp(
      new Store(),
      undefined,
      {
        async authenticate() {
          return {
            tenantId: "tenant-demo",
            userId: "admin-user",
            roles: ["admin"],
            personId: OWNER,
          };
        },
      },
      platform,
    );
    const assigned = await adminApp.inject({
      method: "POST",
      url: `/api/v1/platform/tenants/tenant-demo/persons/${MEMBER}/manager`,
      payload: { managerPersonId: OWNER },
    } as never);
    expect(assigned.statusCode).toBe(200);
    const employeeApp = buildApp(
      new Store(),
      undefined,
      {
        async authenticate() {
          return {
            tenantId: "tenant-demo",
            userId: "employee-user",
            roles: [],
            personId: MEMBER,
          };
        },
      },
      platform,
    );
    const ownTeam = await employeeApp.inject({
      method: "GET",
      url: "/api/v1/reports/team-aggregate",
    });
    expect(ownTeam.statusCode).toBe(200);
    expect(ownTeam.json().data.suppressed).toBe(true);
    expect(ownTeam.json().data.managerPersonId).toBe(OWNER);
    const otherTeam = await employeeApp.inject({
      method: "GET",
      url: `/api/v1/reports/team-aggregate?managerPersonId=${ADJUDICATOR}`,
    });
    expect(otherTeam.statusCode).toBe(403);
  });

  it("requires a two-person grace-period workflow for retention disposal", async () => {
    const policy = await call("POST", "/api/v1/retention-policies", {
      dataCategory: "PAYROLL_RECORDS",
      retentionMonths: 360,
      legalBasis: "Accounting archives and labor-law retention",
    });
    expect(policy.status).toBe(201);
    const disposal = await call(
      "POST",
      `/api/v1/retention-policies/${policy.body.data.id}/disposal-requests`,
      {
        requestedBy: OWNER,
        reason: "Retention period expired; prepare reviewed disposal",
      },
    );
    expect(disposal.status).toBe(201);
    expect(disposal.body.data.status).toBe("REQUESTED");
    const selfApproval = await call(
      "POST",
      `/api/v1/retention-disposal-requests/${disposal.body.data.id}/approve`,
      { approvedBy: OWNER },
    );
    expect(selfApproval.status).toBe(409);
    const approved = await call(
      "POST",
      `/api/v1/retention-disposal-requests/${disposal.body.data.id}/approve`,
      { approvedBy: ADJUDICATOR },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data.status).toBe("APPROVED");
    const early = await call(
      "POST",
      `/api/v1/retention-disposal-requests/${disposal.body.data.id}/complete`,
      { actorPersonId: ADJUDICATOR },
    );
    expect(early.status).toBe(409);
    expect(early.body.error.message).toContain("RETENTION_GRACE_PERIOD_ACTIVE");
    const cancelled = await call(
      "POST",
      `/api/v1/retention-disposal-requests/${disposal.body.data.id}/cancel`,
      { actorPersonId: ADJUDICATOR, reason: "Legal hold review requested" },
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("CANCELLED");

    const held = await call("POST", "/api/v1/retention-policies", {
      dataCategory: "LEGAL_HOLD_RECORDS",
      retentionMonths: 24,
      legalBasis: "Litigation hold",
      legalHold: true,
    });
    const blocked = await call(
      "POST",
      `/api/v1/retention-policies/${held.body.data.id}/disposal-requests`,
      {
        requestedBy: OWNER,
        reason: "Should be blocked by legal hold",
      },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain("RETENTION_LEGAL_HOLD");
  });

  it("registers data sources and reports the field-level data map", async () => {
    const created = await call("POST", "/api/v1/data-sources", {
      code: "CRM",
      name: "Customer relationship system",
      category: "SALES",
      ownerPersonId: OWNER,
      slaHours: 24,
      criticality: "HIGH",
      containsPersonalData: true,
      storageRegion: "cn-shanghai",
      crossBorderTransfers: false,
      processorRefs: ["crm-vendor"],
      fields: [
        {
          fieldName: "customer_contact",
          classification: "PERSONAL",
          purpose: "Order delivery contact",
          retentionMonths: 24,
        },
        {
          fieldName: "order_value",
          classification: "CONFIDENTIAL",
          purpose: "Incentive calculation input",
        },
      ],
    });
    expect(created.status).toBe(201);
    expect(created.body.data.status).toBe("ACTIVE");
    expect(created.body.data.fields).toHaveLength(2);
    expect(
      findActivityMetricKeys({
        records: [{ screen_time_minutes: 42, delivery_count: 2 }],
      }),
    ).toEqual(["screen_time_minutes"]);
    expect(findActivityMetricKeys({ delivery_count: 2 })).toEqual([]);
    const activitySource = await call("POST", "/api/v1/data-sources", {
      code: "ACTIVITY",
      name: "Activity monitoring",
      category: "PEOPLE",
      ownerPersonId: OWNER,
      slaHours: 24,
      criticality: "HIGH",
      containsPersonalData: true,
      storageRegion: "cn-shanghai",
      fields: [
        {
          fieldName: "screen_time_minutes",
          classification: "SENSITIVE",
          purpose: "Activity monitoring",
          retentionMonths: 12,
        },
      ],
    });
    expect(activitySource.status).toBe(409);
    expect(activitySource.body.error.message).toContain(
      "DATA_MINIMIZATION_ACTIVITY_BLOCKED",
    );
    expect(
      findActivityMonitoringText({
        note: "We use keystroke logging and screen monitoring to rank staff.",
      }),
    ).toEqual(
      expect.arrayContaining(["keystroke logging", "screen monitoring"]),
    );
    expect(
      findActivityMonitoringText({
        note: "Delivered the site acceptance package on time.",
      }),
    ).toEqual([]);
    const activityTextSource = await call("POST", "/api/v1/data-sources", {
      code: "MONITOR",
      name: "Workforce telemetry",
      category: "PEOPLE",
      ownerPersonId: OWNER,
      slaHours: 24,
      criticality: "HIGH",
      containsPersonalData: false,
      storageRegion: "cn-shanghai",
      fields: [
        {
          fieldName: "activity_notes",
          classification: "INTERNAL",
          purpose: "Keystroke logging export",
          retentionMonths: 12,
        },
      ],
    });
    expect(activityTextSource.status).toBe(409);
    expect(activityTextSource.body.error.message).toContain(
      "DATA_MINIMIZATION_ACTIVITY_TEXT_BLOCKED",
    );

    const blockedEvidence = await call("POST", "/api/v1/evidence", {
      evidenceType: "DELIVERY_RECORD",
      subjectType: "ORDER",
      subjectId: CYCLE,
      sourceSystem: "TEST",
      normalizedPayload: {
        note: "Scored using keystroke logging and webcam monitoring.",
      },
    });
    expect(blockedEvidence.status).toBe(409);
    expect(blockedEvidence.body.error.message).toContain(
      "DATA_MINIMIZATION_ACTIVITY_TEXT_BLOCKED",
    );
    const allowedEvidence = await call("POST", "/api/v1/evidence", {
      evidenceType: "DELIVERY_RECORD",
      subjectType: "ORDER",
      subjectId: CYCLE,
      sourceSystem: "TEST",
      normalizedPayload: {
        note: "Customer signed the delivery record; order margin 18%.",
      },
    });
    expect(allowedEvidence.status).toBe(201);

    const duplicate = await call("POST", "/api/v1/data-sources", {
      code: "CRM",
      name: "Duplicate",
      category: "SALES",
      ownerPersonId: OWNER,
      slaHours: 24,
      criticality: "LOW",
      containsPersonalData: false,
      storageRegion: "cn-shanghai",
      fields: [
        {
          fieldName: "id",
          classification: "INTERNAL",
          purpose: "Identity",
        },
      ],
    });
    expect(duplicate.status).toBe(409);

    const invalid = await call("POST", "/api/v1/data-sources", {
      code: "HRIS",
      name: "HR system",
      category: "PEOPLE",
      ownerPersonId: OWNER,
      slaHours: 24,
      criticality: "HIGH",
      containsPersonalData: true,
      storageRegion: "cn-shanghai",
      fields: [
        {
          fieldName: "employee_code",
          classification: "INTERNAL",
          purpose: "Payroll identity",
        },
      ],
    });
    expect(invalid.status).toBe(400);

    const listed = await call("GET", "/api/v1/data-sources");
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);

    const map = await call("GET", "/api/v1/data-map");
    expect(map.status).toBe(200);
    expect(map.body.data.summary.sources).toBe(1);
    expect(map.body.data.summary.activeSources).toBe(1);
    expect(map.body.data.summary.personalSources).toBe(1);
    expect(map.body.data.summary.processors).toEqual(["crm-vendor"]);
    expect(map.body.data.summary.fields).toBe(2);
    expect(map.body.data.summary.classifications).toEqual({
      PERSONAL: 1,
      CONFIDENTIAL: 1,
    });
    expect(map.body.data.summary.categories).toEqual({ SALES: 1 });
    expect(map.body.data.summary.minimization).toEqual({
      fieldsWithPurpose: 2,
      personalFields: 1,
      personalFieldsWithRetention: 1,
      personalFieldsWithoutRetention: 0,
    });

    const retired = await call(
      "POST",
      `/api/v1/data-sources/${created.body.data.id}/retire`,
    );
    expect(retired.status).toBe(200);
    expect(retired.body.data.status).toBe("RETIRED");
    const afterRetire = await call("GET", "/api/v1/data-map");
    expect(afterRetire.body.data.summary.activeSources).toBe(0);
  });

  it("records peer and manager attestations and enforces withdrawal ownership", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const peer = await call("POST", "/api/v1/contribution-attestations", {
      workPackageId,
      subjectPersonId: OWNER,
      attesterPersonId: ADJUDICATOR,
      attestationType: "PEER",
      statement: "Owned the customer acceptance end to end.",
      evidenceRefs: ["attestation-evidence-1"],
    });
    expect(peer.status).toBe(201);
    expect(peer.body.data.status).toBe("SUBMITTED");
    expect(peer.body.data.evidenceRefs).toEqual(["attestation-evidence-1"]);

    const self = await call("POST", "/api/v1/contribution-attestations", {
      workPackageId,
      subjectPersonId: OWNER,
      attesterPersonId: OWNER,
      attestationType: "PEER",
      statement: "Self attestation",
    });
    expect(self.status).toBe(409);

    const notManager = await call(
      "POST",
      "/api/v1/contribution-attestations",
      {
        workPackageId,
        subjectPersonId: OWNER,
        attesterPersonId: MEMBER,
        attestationType: "MANAGER",
        statement: "Manager attestation",
      },
    );
    expect(notManager.status).toBe(409);
    expect(notManager.body.error.message).toContain(
      "ATTESTATION_MANAGER_RELATIONSHIP_REQUIRED",
    );
    await call(
      "POST",
      `/api/v1/platform/tenants/tenant-demo/persons/${OWNER}/manager`,
      { managerPersonId: MEMBER },
    );
    const manager = await call(
      "POST",
      "/api/v1/contribution-attestations",
      {
        workPackageId,
        subjectPersonId: OWNER,
        attesterPersonId: MEMBER,
        attestationType: "MANAGER",
        statement: "Consistently delivered the committed scope.",
      },
    );
    expect(manager.status).toBe(201);

    const list = await call("GET", "/api/v1/contribution-attestations");
    expect(list.body.data).toHaveLength(2);

    const wrongWithdrawal = await call(
      "POST",
      `/api/v1/contribution-attestations/${peer.body.data.id}/withdraw`,
      { personId: MEMBER },
    );
    expect(wrongWithdrawal.status).toBe(409);
    const withdrawn = await call(
      "POST",
      `/api/v1/contribution-attestations/${peer.body.data.id}/withdraw`,
      { personId: ADJUDICATOR },
    );
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data.status).toBe("WITHDRAWN");
  });

  it("publishes fairness commitments and public appeal statistics", async () => {
    const first = await call("POST", "/api/v1/fairness-commitments", {
      statement:
        "No employee will face retaliation for raising a good-faith concern.",
      ownerPersonId: OWNER,
      channels: ["TOWN_HALL", "INTRANET"],
    });
    expect(first.status).toBe(201);
    expect(first.body.data.version).toBe(1);
    expect(first.body.data.status).toBe("ACTIVE");

    const second = await call("POST", "/api/v1/fairness-commitments", {
      statement:
        "Concerns can be raised anonymously and will be reviewed independently.",
      ownerPersonId: MEMBER,
      channels: ["INTRANET"],
    });
    expect(second.status).toBe(201);
    expect(second.body.data.version).toBe(2);
    const list = await call("GET", "/api/v1/fairness-commitments");
    expect(list.body.data).toHaveLength(2);
    expect(
      list.body.data.find(
        (commitment: { version: number }) => commitment.version === 1,
      ).status,
    ).toBe("SUPERSEDED");

    const stats = await call("GET", "/api/v1/reports/appeal-stats");
    expect(stats.status).toBe(200);
    expect(stats.body.data.commitment.version).toBe(2);
    expect(stats.body.data.appeals).toEqual({
      total: 0,
      open: 0,
      closed: 0,
      overdue: 0,
      resolutions: {},
      averageResolutionDays: 0,
      appealRate: 0,
    });
  });

  it("validates employment contracts against role compensation templates", async () => {
    const template = await call("POST", "/api/v1/compensation-templates", {
      code: "SALES_FT",
      name: "Sales full-time",
      roleCode: "SALES",
      employmentType: "FULL_TIME",
      currency: "CNY",
      fixedSalaryMin: "8000",
      fixedSalaryMax: "12000",
      deductionCapRate: "0.2",
      variableShareCapRate: "0.6",
      smoothingThresholdRate: "0.5",
      deductionOrder: ["RECOVERY", "REVERSAL", "ADJUSTMENT", "OTHER"],
      deductionTypeCaps: { RECOVERY: "0.1" },
    });
    expect(template.status).toBe(201);
    const contract = await call("POST", "/api/v1/employment-contracts", {
      legalEntity: "ANARI_CN",
      personId: OWNER,
      contractCode: "CT-TEMPLATE-1",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "9000",
      minimumMonthlyWage: "2690",
      taxRate: "0.1",
      socialInsuranceRate: "0.05",
      deductionCapRate: "0.2",
      variableShareCapRate: "0.6",
      smoothingThresholdRate: "0.5",
      compensationTemplateCode: "SALES_FT",
      consentSignatureRef: "ESIGN-TEMPLATE-1",
    });
    expect(contract.status).toBe(201);
    expect(contract.body.data.compensationTemplateCode).toBe("SALES_FT");
    const outOfRange = await call("POST", "/api/v1/employment-contracts", {
      legalEntity: "ANARI_CN",
      personId: MEMBER,
      contractCode: "CT-TEMPLATE-2",
      employmentType: "FULL_TIME",
      startDate: "2025-01-01T00:00:00Z",
      workLocation: "Shanghai",
      currency: "CNY",
      fixedMonthlySalary: "15000",
      minimumMonthlyWage: "2690",
      compensationTemplateCode: "SALES_FT",
      consentSignatureRef: "ESIGN-TEMPLATE-2",
    });
    expect(outOfRange.status).toBe(409);
    expect(outOfRange.body.error.message).toContain(
      "COMPENSATION_TEMPLATE_SALARY_OUT_OF_RANGE",
    );
    const list = await call("GET", "/api/v1/compensation-templates");
    expect(list.body.data).toHaveLength(1);
    const retired = await call(
      "POST",
      `/api/v1/compensation-templates/${template.body.data.id}/retire`,
    );
    expect(retired.body.data.status).toBe("RETIRED");
  });

  it("records voluntary pilot enrollment and withdrawal", async () => {
    const enrollment = await call("POST", "/api/v1/pilot-enrollments", {
      personId: OWNER,
      pilotCode: "PILOT-2026",
      scope: "Shanghai sales team",
      consentSignatureRef: "PILOT-ESIGN-1",
    });
    expect(enrollment.status).toBe(201);
    expect(enrollment.body.data.status).toBe("ACTIVE");
    const duplicate = await call("POST", "/api/v1/pilot-enrollments", {
      personId: OWNER,
      pilotCode: "PILOT-2026",
      scope: "Shanghai sales team",
      consentSignatureRef: "PILOT-ESIGN-1",
    });
    expect(duplicate.status).toBe(409);
    const missingConsent = await call(
      "POST",
      "/api/v1/pilot-enrollments",
      {
        personId: MEMBER,
        pilotCode: "PILOT-2026",
        scope: "Shanghai sales team",
        consentSignatureRef: "",
      },
    );
    expect(missingConsent.status).toBe(400);
    const withdrawn = await call(
      "POST",
      `/api/v1/pilot-enrollments/${enrollment.body.data.id}/withdraw`,
      { personId: OWNER, reason: "Voluntary withdrawal" },
    );
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.data.status).toBe("WITHDRAWN");
    const list = await call("GET", "/api/v1/pilot-enrollments");
    expect(list.body.data[0].status).toBe("WITHDRAWN");
  });

  it("records manager training and calibration sessions", async () => {
    const training = await call("POST", "/api/v1/manager-training-records", {
      personId: OWNER,
      trainingCode: "FAIRNESS_101",
      title: "Fair incentive conversations",
      completedAt: "2026-09-01T00:00:00Z",
      expiresAt: "2027-09-01T00:00:00Z",
      evidenceRef: "training-cert-1",
    });
    expect(training.status).toBe(201);
    const invalidExpiry = await call(
      "POST",
      "/api/v1/manager-training-records",
      {
        personId: OWNER,
        trainingCode: "FAIRNESS_102",
        title: "Invalid dates",
        completedAt: "2026-09-01T00:00:00Z",
        expiresAt: "2026-01-01T00:00:00Z",
      },
    );
    expect(invalidExpiry.status).toBe(409);

    const calibration = await call("POST", "/api/v1/calibration-sessions", {
      code: "CAL-2026-Q3",
      title: "Rating calibration",
      heldAt: "2026-09-15T00:00:00Z",
      facilitatorPersonId: ADJUDICATOR,
      attendeePersonIds: [OWNER, MEMBER],
      policyVersionId: REFERENCE_POLICY_ID,
      notes: "Aligned anchors and discussed subgroup gaps.",
    });
    expect(calibration.status).toBe(201);
    expect(calibration.body.data.attendeePersonIds).toHaveLength(2);
    const trainingList = await call(
      "GET",
      "/api/v1/manager-training-records",
    );
    expect(trainingList.body.data).toHaveLength(1);
    const calibrationList = await call("GET", "/api/v1/calibration-sessions");
    expect(calibrationList.body.data).toHaveLength(1);

    const annual = await call("GET", "/api/v1/reports/policy-review");
    expect(annual.body.data.managerEnablement).toEqual({
      trainingRecords: 1,
      calibrationSessions: 1,
    });
  });

  it("collects anonymous trust-survey responses and reports baselines", async () => {
    const survey = await call("POST", "/api/v1/trust-surveys", {
      code: "TRUST_QUARTERLY",
      period: "2026-Q4",
      title: "Quarterly trust and fairness",
      questions: [
        {
          code: "FAIRNESS",
          prompt: "The incentive process is fair.",
          dimension: "FAIRNESS",
        },
        {
          code: "VOICE",
          prompt: "I can raise a concern safely.",
          dimension: "VOICE",
        },
      ],
    });
    expect(survey.status).toBe(201);
    expect(survey.body.data.status).toBe("DRAFT");
    const surveyId = survey.body.data.id as string;
    expect(
      (
        await call("POST", `/api/v1/trust-surveys/${surveyId}/open`)
      ).status,
    ).toBe(200);
    const response = await call(
      "POST",
      `/api/v1/trust-surveys/${surveyId}/responses`,
      {
        personId: OWNER,
        scores: { FAIRNESS: 4, VOICE: 5 },
      },
    );
    expect(response.status).toBe(201);
    expect(response.body.data.respondentHash).toMatch(/^sha256:/);
    expect(response.body.data.personId).toBeUndefined();
    const duplicate = await call(
      "POST",
      `/api/v1/trust-surveys/${surveyId}/responses`,
      {
        personId: OWNER,
        scores: { FAIRNESS: 3, VOICE: 4 },
      },
    );
    expect(duplicate.status).toBe(409);
    const report = await call(
      "GET",
      `/api/v1/trust-surveys/${surveyId}/report`,
    );
    expect(report.status).toBe(200);
    expect(report.body.data.responseCount).toBe(1);
    expect(report.body.data.averages.FAIRNESS).toBe(4);
    expect(report.body.data.dimensions.FAIRNESS).toBe(4);
    expect(report.body.data.distribution.FAIRNESS["4"]).toBe(1);
    const closed = await call(
      "POST",
      `/api/v1/trust-surveys/${surveyId}/close`,
    );
    expect(closed.body.data.status).toBe("CLOSED");
    const annual = await call("GET", "/api/v1/reports/policy-review");
    expect(annual.body.data.trustSurvey.available).toBe(true);
    expect(annual.body.data.trustSurvey.responseCount).toBe(1);
  });

  it("blocks adjudication when an active conflict is declared", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const created = await call("POST", "/api/v1/contribution-claims", {
      workPackageId,
      claimantPersonId: OWNER,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimedContribution: {
        dimensions: ["QUALITY"],
        summary: "Delivered the agreed scope",
      },
      rationale: "Delivered the agreed scope",
    });
    expect(created.status).toBe(201);
    const claimId = created.body.data.id as string;
    await call("POST", `/api/v1/contribution-claims/${claimId}/submit`);

    const declaration = await call(
      "POST",
      "/api/v1/conflict-declarations",
      {
        personId: ADJUDICATOR,
        relatedPersonId: OWNER,
        relationshipType: "FAMILY",
        description: "Close family relationship",
      },
    );
    expect(declaration.status).toBe(201);
    expect(declaration.body.data.status).toBe("ACTIVE");

    const decisionBody = {
      claimId,
      adjudicatorPersonId: ADJUDICATOR,
      status: "CONFIRMED",
      acceptedFacts: ["Delivered"],
      rejectedFacts: [],
      contributionDimensions: { QUALITY: 1 },
      rationale: "Evidence supports the claim",
    };
    const blocked = await call(
      "POST",
      "/api/v1/attribution-decisions",
      decisionBody,
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toContain(
      "ADJUDICATOR_CONFLICT_OF_INTEREST",
    );

    const revoked = await call(
      "POST",
      `/api/v1/conflict-declarations/${declaration.body.data.id}/revoke`,
      { reason: "Relationship ended; declaration no longer applies" },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.status).toBe("REVOKED");
    const allowed = await call(
      "POST",
      "/api/v1/attribution-decisions",
      decisionBody,
    );
    expect(allowed.status).toBe(201);
    const annual = await call("GET", "/api/v1/reports/policy-review");
    expect(annual.body.data.reviewConsistency.claimsDecided).toBe(1);
    expect(
      annual.body.data.reviewConsistency.reviewers[0].reviewerPersonId,
    ).toBe(ADJUDICATOR);
    expect(
      annual.body.data.reviewConsistency.reviewers[0].confirmedRate,
    ).toBe(1);
  });

  it("requires a reason for exception and backfill claims", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const missingReason = await call("POST", "/api/v1/contribution-claims", {
      workPackageId,
      claimantPersonId: OWNER,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimMode: "EXCEPTION",
      claimedContribution: {
        dimensions: ["QUALITY"],
        summary: "Late evidence submitted after acceptance",
      },
      rationale: "Evidence arrived after the normal window",
    });
    expect(missingReason.status).toBe(400);

    const created = await call("POST", "/api/v1/contribution-claims", {
      workPackageId,
      claimantPersonId: OWNER,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimMode: "BACKFILL",
      exceptionReason: "Evidence system outage during the claim window",
      claimedContribution: {
        dimensions: ["QUALITY"],
        summary: "Late evidence submitted after acceptance",
      },
      rationale: "Evidence arrived after the normal window",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.claimMode).toBe("BACKFILL");
    expect(created.body.data.exceptionReason).toContain("outage");
    const listed = await call("GET", "/api/v1/contribution-claims");
    expect(listed.body.data[0].claimMode).toBe("BACKFILL");
  });

  it("runs a proactive agent scan across the tenant", async () => {
    await call("POST", "/api/v1/work-packages", {
      title: "Scan target",
      objective: "Detect evidence gaps",
      ownerPersonId: OWNER,
      members: [
        {
          personId: OWNER,
          responsibilityCode: "OWNER",
          expectedOutput: "Delivery",
        },
      ],
      acceptanceCriteria: ["Accepted"],
    });

    const scan = await call("POST", "/api/v1/agent-tasks/scan", {
      idempotencyKey: "scan-test-1",
    });
    expect(scan.status).toBe(200);
    expect(scan.body.data.length).toBeGreaterThanOrEqual(2);
    expect(
      scan.body.data.some(
        (task: { agentType: string; status: string }) =>
          task.agentType === "EVIDENCE_GAP" &&
          task.status === "WAITING_APPROVAL",
      ),
    ).toBe(true);
  });

  it("ingests external events idempotently", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const batch = {
      sourceSystem: "crm",
      events: [
        {
          sourceRecordId: "crm-order-1",
          sourceEventVersion: "1",
          eventType: "order.updated",
          subjectType: "WORK_PACKAGE",
          subjectId: workPackageId,
          evidenceType: "ORDER",
          payload: { orderId: "crm-order-1", stage: "won" },
          qualityStatus: "VALID",
        },
      ],
    };
    const first = await call("POST", "/api/v1/ingestion/events:batch", batch);
    expect(first.status).toBe(200);
    expect(first.body.data.accepted).toBe(1);
    expect(first.body.data.duplicates).toBe(0);

    const replay = await call("POST", "/api/v1/ingestion/events:batch", batch);
    expect(replay.status).toBe(200);
    expect(replay.body.data.accepted).toBe(0);
    expect(replay.body.data.duplicates).toBe(1);

    const evidence = await call(
      "GET",
      `/api/v1/evidence?subjectType=WORK_PACKAGE&subjectId=${workPackageId}`,
    );
    expect(evidence.body.data).toHaveLength(1);
  });

  it("creates an evidence graph and links supporting/counter evidence", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const first = await call("POST", "/api/v1/evidence", {
      evidenceType: "DELIVERY_RECORD",
      subjectType: "WORK_PACKAGE",
      subjectId: workPackageId,
      sourceSystem: "CRM",
      normalizedPayload: { accepted: true, deliveredAt: "2026-10-20" },
      qualityStatus: "VALID",
    });
    expect(first.status).toBe(201);
    const evidenceId = first.body.data.id as string;

    const second = await call("POST", "/api/v1/evidence", {
      evidenceType: "CUSTOMER_FEEDBACK",
      subjectType: "WORK_PACKAGE",
      subjectId: workPackageId,
      sourceSystem: "SUPPORT",
      normalizedPayload: { score: 5 },
      qualityStatus: "VALID",
    });
    expect(second.status).toBe(201);
    const counterId = second.body.data.id as string;

    expect(
      (
        await call("POST", `/api/v1/evidence/${evidenceId}/links`, {
          toEvidenceId: counterId,
          relationType: "SUPPORTS",
          rationale: "Customer feedback confirms the delivery",
        })
      ).status,
    ).toBe(201);

    const list = await call(
      "GET",
      `/api/v1/evidence?subjectType=WORK_PACKAGE&subjectId=${workPackageId}`,
    );
    expect(list.body.data).toHaveLength(2);
    const links = await call("GET", `/api/v1/evidence/${evidenceId}/links`);
    expect(links.body.data[0].relationType).toBe("SUPPORTS");

    const claim = await call("POST", "/api/v1/contribution-claims", {
      workPackageId,
      claimantPersonId: OWNER,
      claimType: "DELIVERABLE_CONTRIBUTION",
      claimedContribution: { dimensions: ["QUALITY"], summary: "Delivered" },
      evidenceRefs: [evidenceId, counterId],
      rationale: "Delivery and customer feedback",
    });
    expect(claim.status).toBe(201);
    expect(claim.body.data.evidenceRefs).toEqual([evidenceId, counterId]);
  });

  it("runs an independent appeal review and preserves the original decision", async () => {
    const workPackageId = await createAcceptedWorkPackage();
    const { claimId, decisionId } = await createConfirmedClaim(workPackageId, OWNER);
    const appealDueAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      .toISOString();
    const appealEvidenceRef = "00000000-0000-4000-8000-0000000000aa";
    const appeal = await call("POST", "/api/v1/appeals", {
      appellantPersonId: OWNER,
      targetType: "ATTRIBUTION",
      targetId: decisionId,
      reasonCode: "EVIDENCE_NOT_CONSIDERED",
      statement: "A key delivery was not included in the decision",
      evidenceRefs: [appealEvidenceRef],
      dueAt: appealDueAt,
    });
    expect(appeal.status).toBe(201);
    expect(appeal.body.data.dueAt).toBe(appealDueAt);
    expect(appeal.body.data.evidenceRefs).toEqual([appealEvidenceRef]);
    const appealId = appeal.body.data.id as string;

    const selfTriage = await call("POST", `/api/v1/appeals/${appealId}/triage`, {
      reviewerPersonId: OWNER,
    });
    expect(selfTriage.status).toBe(409);

    expect(
      (
        await call("POST", `/api/v1/appeals/${appealId}/triage`, {
          reviewerPersonId: ADJUDICATOR,
        })
      ).status,
    ).toBe(200);
    expect((await call("POST", `/api/v1/appeals/${appealId}/review`)).status).toBe(200);
    const undisclosed = await call(
      "POST",
      `/api/v1/appeals/${appealId}/resolve`,
      {
        reviewerPersonId: ADJUDICATOR,
        resolution: "CHANGE",
        
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "The missing delivery changes the attribution",
      },
    );
    expect(undisclosed.status).toBe(409);
    expect(undisclosed.body.error.message).toContain(
      "APPEAL_EVIDENCE_DISCLOSURE_REQUIRED",
    );
    const unrelatedDisclosure = await call(
      "POST",
      `/api/v1/appeals/${appealId}/evidence-disclosures`,
      {
        disclosedBy: ADJUDICATOR,
        method: "PORTAL",
        evidenceRefs: ["00000000-0000-4000-8000-0000000000bb"],
      },
    );
    expect(unrelatedDisclosure.status).toBe(409);
    const disclosure = await call(
      "POST",
      `/api/v1/appeals/${appealId}/evidence-disclosures`,
      {
        disclosedBy: ADJUDICATOR,
        method: "PORTAL",
        evidenceRefs: [appealEvidenceRef],
        note: "Full evidence set shared with the appellant",
      },
    );
    expect(disclosure.status).toBe(201);
    const disclosures = await call(
      "GET",
      `/api/v1/appeals/${appealId}/evidence-disclosures`,
    );
    expect(disclosures.body.data).toHaveLength(1);
    expect(disclosures.body.data[0].evidenceRefs).toEqual([
      appealEvidenceRef,
    ]);
    const resolved = await call("POST", `/api/v1/appeals/${appealId}/resolve`, {
      reviewerPersonId: ADJUDICATOR,
      resolution: "CHANGE",
      
independentScores: { QUALITY: 4 },
independentRationale: "先独立判断：证据覆盖充分",
evidenceOpened: 1,
        rationale: "The missing delivery changes the attribution",
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.data.status).toBe("RECALCULATION_REQUIRED");

    const decisions = await call(
      "GET",
      `/api/v1/attribution-decisions?claimId=${claimId}`,
    );
    expect(decisions.body.data[0].id).toBe(decisionId);
    expect(decisions.body.data[0].status).toBe("CONFIRMED");

    const appealAfter = await call("GET", `/api/v1/appeals/${appealId}`);
    expect(appealAfter.body.data.status).toBe("RECALCULATION_REQUIRED");

    const notices = await call("GET", "/api/v1/notifications");
    expect(
      notices.body.data.some(
        (notification: { recipientPersonId: string; title: string }) =>
          notification.recipientPersonId === OWNER &&
          notification.title === "Appeal resolved",
      ),
    ).toBe(true);
  });
});

describe("consented subgroup fairness reporting", () => {
  it("records voluntary labels, suppresses small cells, and reports quantitative groups", async () => {
    const consent = {
      dimension: "GENDER",
      consentRef: "consent-gender-1",
      consentedAt: "2026-01-01T00:00:00Z",
      expiresAt: "2027-01-01T00:00:00Z",
    };
    const first = await call(
      "POST",
      "/api/v1/workforce-subgroup-attributes",
      { ...consent, personId: OWNER, value: "FEMALE" },
    );
    expect(first.status).toBe(201);
    const updated = await call(
      "POST",
      "/api/v1/workforce-subgroup-attributes",
      { ...consent, personId: OWNER, value: "FEMALE" },
    );
    expect(updated.status).toBe(201);
    expect(updated.body.data.id).toBe(first.body.data.id);

    const groupMembers: Array<{ id: string; value: string }> = [
      { id: OWNER, value: "FEMALE" },
    ];
    const createMembers = async (prefix: string, value: string, count: number) => {
      for (let index = 0; index < count; index += 1) {
        const created = await call(
          "POST",
          "/api/v1/platform/tenants/tenant-demo/persons",
          {
            employeeCode: `${prefix}-${index}`,
            displayName: `${prefix} ${index}`,
          },
        );
        expect(created.status).toBe(201);
        const personId = created.body.data.id as string;
        const recorded = await call(
          "POST",
          "/api/v1/workforce-subgroup-attributes",
          { ...consent, personId, value },
        );
        expect(recorded.status).toBe(201);
        groupMembers.push({ id: personId, value });
      }
    };
    await createMembers("FAIR-F", "FEMALE", 29);
    await createMembers("FAIR-M", "MALE", 12);
    await createMembers("FAIR-N", "NONBINARY", 3);

    const report = await call(
      "GET",
      `/api/v1/reports/subgroup-impact?cycleId=${CYCLE}&dimension=GENDER`,
    );
    expect(report.status).toBe(200);
    expect(report.body.data.available).toBe(true);
    const gender = report.body.data.dimensions.GENDER;
    expect(gender.suppressedGroups).toBe(1);
    expect(gender.outcomesAvailable).toBe(false);
    const female = gender.groups.find(
      (group: { value: string }) => group.value === "FEMALE",
    );
    const male = gender.groups.find(
      (group: { value: string }) => group.value === "MALE",
    );
    expect(female.headcount).toBe(30);
    expect(female.quantitative).toBe(true);
    expect(female.metrics).toBeNull();
    expect(female.flags).toContain("OUTCOMES_UNAVAILABLE");
    expect(male.headcount).toBe(12);
    expect(male.quantitative).toBe(false);
    expect(male.qualitativeReviewRequired).toBe(true);
    expect(male.metrics).toBeNull();

    const listed = await call(
      "GET",
      `/api/v1/workforce-subgroup-attributes?personId=${OWNER}`,
    );
    expect(listed.body.data).toHaveLength(1);
    const withdrawn = await call(
      "POST",
      "/api/v1/workforce-subgroup-attributes/withdraw",
      {
        personId: OWNER,
        dimension: "GENDER",
        actorPersonId: ADJUDICATOR,
        reason: "Consent withdrawn",
      },
    );
    expect(withdrawn.status).toBe(200);
    const after = await call(
      "GET",
      `/api/v1/workforce-subgroup-attributes?personId=${OWNER}`,
    );
    expect(after.body.data).toHaveLength(0);

    const expired = await call(
      "POST",
      "/api/v1/workforce-subgroup-attributes",
      {
        personId: MEMBER,
        dimension: "AGE_BAND",
        value: "30-39",
        consentRef: "old-consent",
        consentedAt: "2020-01-01T00:00:00Z",
        expiresAt: "2021-01-01T00:00:00Z",
      },
    );
    expect(expired.status).toBe(409);
    expect(expired.body.error.message).toContain("SUBGROUP_CONSENT_EXPIRED");

    const invalid = await call(
      "GET",
      "/api/v1/reports/subgroup-impact?dimension=NATIONALITY",
    );
    expect(invalid.status).toBe(400);
  });
});


describe("strategic pool legal entity ownership", () => {
  it("requires an entity at creation, persists it, and rejects later reassignment", async () => {
    const missing = await call("POST", "/api/v1/strategic-pool-cases", {
      cycleId: CYCLE,
      poolAmount: "100",
      capAmount: "100",
      currency: "CNY",
      requestedBy: OWNER,
      rationale: "Strategic delivery pool",
    });
    expect(missing.status).toBe(400);

    const created = await call("POST", "/api/v1/strategic-pool-cases", {
      cycleId: CYCLE,
      poolAmount: "100",
      capAmount: "100",
      currency: "CNY",
      legalEntityRef: "ANARI_CN",
      requestedBy: OWNER,
      rationale: "Strategic delivery pool",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.legalEntityRef).toBe("ANARI_CN");

    const stored = await platformStore.listStrategicPoolCases("tenant-demo");
    expect(stored.find((item) => item.id === created.body.data.id)?.legalEntityRef).toBe("ANARI_CN");
    await expect(
      platformStore.updateStrategicPoolCase({
        tenantId: "tenant-demo",
        caseId: created.body.data.id,
        patch: { legalEntityRef: "ANARI_US" },
      }),
    ).rejects.toThrow("STRATEGIC_POOL_LEGAL_ENTITY_IMMUTABLE");
  });

  it("rejects a blank entity at the Memory adapter boundary", async () => {
    await expect(
      platformStore.createStrategicPoolCase({
        tenantId: "tenant-demo",
        cycleId: CYCLE,
        poolAmount: "100",
        capAmount: "100",
        currency: "CNY",
        legalEntityRef: "   ",
        requestedBy: OWNER,
        rationale: "Invalid source ownership",
      }),
    ).rejects.toThrow("STRATEGIC_POOL_LEGAL_ENTITY_REQUIRED");
  });
});
