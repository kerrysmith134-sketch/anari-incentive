/**
 * NPV2-009 / AUD-022：试点影子周期验收指标（纯函数）。
 *
 * 覆盖：五项指标 PASS/FAIL/N/A 三态、口径边界（角色小样本 N/A、无运行
 * FAIL、精度微单位、窗口外申报不计）。
 */
import { describe, expect, it } from "vitest";
import {
  amountToMicros,
  computePilotMetrics,
  type PilotMetricInputs,
} from "../scripts/pilot-metrics.js";

const CYCLE = {
  id: "cycle-1",
  startsAt: "2026-10-01T00:00:00.000Z",
  endsAt: "2026-10-31T23:59:59.999Z",
};

const OWNER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const WP = "00000000-0000-4000-8000-000000000010";

function baseInputs(overrides: Partial<PilotMetricInputs> = {}): PilotMetricInputs {
  return {
    cycle: CYCLE,
    facts: [
      {
        amount: "100000.00",
        currency: "CNY",
        qualityStatus: "VALID",
        factType: "GROSS_PROFIT",
        postingStatus: "POSTED",
        orderId: "SO-001",
        payload: { cycleId: CYCLE.id },
      },
    ],
    benchmarkRuns: [{
      id: "run-1", mode: "FORMAL", status: "LOCKED", orderId: "SO-001",
      orderGrossProfit: "100000", currency: "CNY", createdAt: "2026-10-31T23:59:00.000Z",
    }],
    claims: [
      {
        id: "c1",
        workPackageId: WP,
        claimantPersonId: OWNER,
        status: "CONFIRMED",
        createdAt: "2026-10-05T00:00:00.000Z",
        submittedAt: "2026-10-05T00:00:00.000Z",
        evidenceRefs: ["ev-1"],
      },
      {
        id: "c2",
        workPackageId: WP,
        claimantPersonId: MEMBER,
        status: "CONFIRMED",
        createdAt: "2026-10-06T00:00:00.000Z",
        submittedAt: "2026-10-06T00:00:00.000Z",
        evidenceRefs: ["ev-2"],
      },
    ],
    workPackages: [
      {
        id: WP,
        members: [
          { personId: OWNER, responsibilityCode: "OWNER" },
          { personId: MEMBER, responsibilityCode: "CONTRIBUTOR" },
        ],
      },
    ],
    evidence: [
      {
        id: "ev-1",
        subjectType: "WORK_PACKAGE",
        subjectId: WP,
        createdAt: "2026-10-05T00:10:00.000Z",
        qualityStatus: "VALID",
      },
      {
        id: "ev-2",
        subjectType: "WORK_PACKAGE",
        subjectId: WP,
        createdAt: "2026-10-06T00:20:00.000Z",
        qualityStatus: "VALID",
      },
    ],
    drafts: [
      { id: "d1", personId: OWNER, cycleId: CYCLE.id, createdAt: "2026-10-10T09:00:00.000Z" },
      { id: "d2", personId: MEMBER, cycleId: CYCLE.id, createdAt: "2026-10-10T09:00:00.000Z" },
    ],
    decisions: [
      { id: "dec1", personId: OWNER, cycleId: CYCLE.id, createdAt: "2026-10-10T09:30:00.000Z" },
      { id: "dec2", personId: MEMBER, cycleId: CYCLE.id, createdAt: "2026-10-10T10:00:00.000Z" },
    ],
    attributionDecisions: [],
    appeals: [],
    ...overrides,
  };
}

describe("AUD-022 pilot metrics", () => {
  it("干净试点：五项全 PASS（财务差异 0、覆盖 100%、补证 10/20min、复核 30/60min、0 争议）", () => {
    const report = computePilotMetrics(baseInputs());
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.deltaMicros).toBe("0");
    expect(report.evidenceCoverage.overall.rate).toBe(1);
    // 两个角色各 1 单（<3 样本）→ 角色层 N/A，总体 PASS
    expect(report.evidenceCoverage.byRole.OWNER?.verdict).toBe("N/A");
    expect(report.evidenceCoverage.overall.verdict).toBe("PASS");
    expect(report.supplement.medianMinutes).toBe(15); // (10+20)/2
    expect(report.supplement.verdict).toBe("PASS");
    expect(report.review.medianMinutes).toBe(45); // (30+60)/2
    expect(report.review.verdict).toBe("PASS");
    expect(report.dispute.verdict).toBe("PASS");
    expect(report.pass).toBe(true);
  });

  it("N/A 总体指标不得放行试点 GO；小样本角色分层 N/A 不单独阻断", () => {
    const noClaims = computePilotMetrics(
      baseInputs({
        claims: [],
        workPackages: [],
        evidence: [],
        drafts: [],
        decisions: [],
      }),
    );
    expect(noClaims.financial.verdict).toBe("PASS");
    expect(noClaims.evidenceCoverage.overall.verdict).toBe("N/A");
    expect(noClaims.supplement.verdict).toBe("N/A");
    expect(noClaims.review.verdict).toBe("N/A");
    expect(noClaims.dispute.verdict).toBe("N/A");
    expect(noClaims.pass).toBe(false);

    const noReview = computePilotMetrics(baseInputs({ decisions: [] }));
    expect(noReview.evidenceCoverage.overall.verdict).toBe("PASS");
    expect(noReview.supplement.verdict).toBe("PASS");
    expect(noReview.review.verdict).toBe("N/A");
    expect(noReview.dispute.verdict).toBe("PASS");
    expect(noReview.pass).toBe(false);

    const noSupplement = computePilotMetrics(
      baseInputs({
        claims: baseInputs().claims.map((claim) => ({
          ...claim,
          // Valid evidence already existed before submission, so no
          // supplement was necessary and the elapsed time is zero.
          submittedAt: "2026-10-20T00:00:00.000Z",
        })),
      }),
    );
    expect(noSupplement.evidenceCoverage.overall.verdict).toBe("PASS");
    expect(noSupplement.supplement.medianMinutes).toBe(0);
    expect(noSupplement.supplement.verdict).toBe("PASS");
    expect(noSupplement.review.verdict).toBe("PASS");
    expect(noSupplement.dispute.verdict).toBe("PASS");
    expect(noSupplement.pass).toBe(true);

    const cleanSmallSample = computePilotMetrics(baseInputs());
    expect(cleanSmallSample.evidenceCoverage.byRole.OWNER?.verdict).toBe("N/A");
    expect(cleanSmallSample.evidenceCoverage.overall.verdict).toBe("PASS");
    expect(cleanSmallSample.pass).toBe(true);
  });

  it("无正式运行 → 财务 FAIL；差异非零 → FAIL（微单位整数判定）", () => {
    const noRun = computePilotMetrics(baseInputs({ benchmarkRuns: [] }));
    expect(noRun.financial.verdict).toBe("FAIL");
    expect(noRun.financial.detail).toContain("no FORMAL");
    expect(noRun.pass).toBe(false);

    const variant = computePilotMetrics(
      baseInputs({
        benchmarkRuns: [{
          id: "run-1", mode: "FORMAL", status: "LOCKED", orderId: "SO-001",
          orderGrossProfit: "99999.999999", currency: "CNY", createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(variant.financial.deltaMicros).toBe("1"); // 0.000001 也被抓住
    expect(variant.financial.verdict).toBe("FAIL");
  });

  it("SHADOW/未锁定运行不能当基准 → FAIL", () => {
    const shadow = computePilotMetrics(
      baseInputs({
        benchmarkRuns: [{
          id: "run-shadow", mode: "SHADOW", status: "LOCKED", orderId: "SO-001",
          orderGrossProfit: "100000", currency: "CNY", createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(shadow.financial.verdict).toBe("FAIL");
  });

  it("证据覆盖按角色分层：角色样本 ≥3 且低于 70% → FAIL", () => {
    const claims = Array.from({ length: 4 }, (_, index) => ({
      id: `c${index}`,
      workPackageId: WP,
      claimantPersonId: MEMBER,
      status: "CONFIRMED",
      createdAt: "2026-10-05T00:00:00.000Z",
      submittedAt: "2026-10-05T00:00:00.000Z",
      evidenceRefs: index === 0 ? ["ev-2"] : [],
    }));
    const report = computePilotMetrics(
      baseInputs({
        claims,
        evidence: [
          { id: "ev-2", subjectType: "WORK_PACKAGE", subjectId: WP, createdAt: "2026-10-05T00:20:00.000Z", qualityStatus: "VALID" },
        ],
      }),
    );
    // Only the first claim references a persisted evidence node; the other three remain uncovered.
    const report2 = computePilotMetrics(
      baseInputs({
        claims: claims.map((claim) => ({ ...claim, workPackageId: "wp-empty" })),
        workPackages: [
          ...baseInputs().workPackages,
          { id: "wp-empty", members: [{ personId: MEMBER, responsibilityCode: "CONTRIBUTOR" }] },
        ],
        evidence: [],
      }),
    );
    // NP-016 + evidence resolution: a claim reference counts only if the evidence node exists.
    expect(report.evidenceCoverage.overall.rate).toBe(0.25);
    expect(report2.evidenceCoverage.byRole.CONTRIBUTOR?.verdict).toBe("FAIL");
    expect(report2.evidenceCoverage.overall.verdict).toBe("FAIL");
    // All references on report2 point to ev-2, which is absent from its evidence set → 0%.
    expect(report2.evidenceCoverage.byRole.CONTRIBUTOR?.rate).toBe(0);
  });

  it("uses valid claimId-linked evidence for supplement timing when evidenceRefs is not backfilled", () => {
    const report = computePilotMetrics(
      baseInputs({
        claims: baseInputs().claims.map((claim) => ({
          ...claim,
          evidenceRefs: [],
        })),
        evidence: [
          {
            id: "ev-claim-link-1",
            subjectType: "WORK_PACKAGE",
            subjectId: WP,
            createdAt: "2026-10-05T00:10:00.000Z",
            qualityStatus: "VALID",
            payload: { claimId: "c1" },
          },
          {
            id: "ev-claim-link-2",
            subjectType: "WORK_PACKAGE",
            subjectId: WP,
            createdAt: "2026-10-06T00:20:00.000Z",
            qualityStatus: "VALID",
            payload: { claimId: "c2" },
          },
        ],
      }),
    );
    expect(report.evidenceCoverage.overall.covered).toBe(2);
    expect(report.evidenceCoverage.overall.verdict).toBe("PASS");
    expect(report.supplement.samples).toBe(2);
    expect(report.supplement.medianMinutes).toBe(15);
    expect(report.supplement.verdict).toBe("PASS");
  });

  it("does not count non-VALID evidence for coverage or supplement timing", () => {
    const report = computePilotMetrics(
      baseInputs({
        evidence: [
          {
            id: "ev-1",
            subjectType: "WORK_PACKAGE",
            subjectId: WP,
            createdAt: "2026-10-05T00:10:00.000Z",
            qualityStatus: "STALE",
            payload: { claimId: "c1" },
          },
          {
            id: "ev-2",
            subjectType: "WORK_PACKAGE",
            subjectId: WP,
            createdAt: "2026-10-06T00:20:00.000Z",
            qualityStatus: "CONFLICTED",
            payload: { claimId: "c2" },
          },
        ],
      }),
    );
    expect(report.evidenceCoverage.overall.covered).toBe(0);
    expect(report.evidenceCoverage.overall.rate).toBe(0);
    expect(report.evidenceCoverage.overall.verdict).toBe("FAIL");
    expect(report.supplement.samples).toBe(0);
    expect(report.supplement.verdict).toBe("N/A");
    expect(report.pass).toBe(false);
  });

  it("does not count dangling evidenceRefs as evidence coverage", () => {
    const report = computePilotMetrics(
      baseInputs({
        claims: baseInputs().claims.map((claim) => ({
          ...claim,
          evidenceRefs: ["00000000-0000-4000-8000-000000000099"],
        })),
        evidence: [],
      }),
    );
    expect(report.evidenceCoverage.overall.covered).toBe(0);
    expect(report.evidenceCoverage.overall.total).toBe(2);
    expect(report.evidenceCoverage.overall.rate).toBe(0);
    expect(report.evidenceCoverage.overall.verdict).toBe("FAIL");
    expect(report.pass).toBe(false);
  });

  it("counts real ATTRIBUTION AppealCases by joining target decisions back to cycle claims", () => {
    const base = baseInputs();
    const firstClaimId = base.claims[0]!.id;
    const secondClaimId = base.claims[1]!.id;
    const report = computePilotMetrics(
      baseInputs({
        attributionDecisions: [
          { id: "attr-decision-1", claimId: firstClaimId },
          { id: "attr-decision-2", claimId: secondClaimId },
        ],
        appeals: [
          {
            id: "appeal-open",
            targetType: "ATTRIBUTION",
            targetId: "attr-decision-1",
            createdAt: "2026-11-15T00:00:00.000Z",
          },
          {
            id: "appeal-duplicate",
            targetType: "ATTRIBUTION",
            targetId: "attr-decision-1",
            createdAt: "2026-10-16T00:00:00.000Z",
          },
          {
            id: "appeal-evaluation",
            targetType: "EVALUATION",
            targetId: "attr-decision-2",
            createdAt: "2026-10-17T00:00:00.000Z",
          },
          {
            id: "appeal-outside-window",
            targetType: "ATTRIBUTION",
            targetId: "attr-decision-2",
            createdAt: "2026-11-15T00:00:00.000Z",
          },
          {
            id: "appeal-unmapped",
            targetType: "ATTRIBUTION",
            targetId: "unknown-decision",
            createdAt: "2026-10-18T00:00:00.000Z",
          },
        ],
      }),
    );
    // All three ATTRIBUTION cases count, including the appeal filed after
    // cycle end; the two targeted claims count once each despite the duplicate.
    expect(report.dispute.appealCases).toBe(3);
    expect(report.dispute.disputed).toBe(2);
    expect(report.dispute.total).toBe(2);
    expect(report.dispute.rate).toBe(1);
    expect(report.dispute.verdict).toBe("FAIL");
    expect(report.pass).toBe(false);
  });

  it("争议率 ≥10% → FAIL；窗口外申报不计入分母", () => {
    const base = baseInputs();
    const disputed = {
      ...base.claims[0]!,
      id: "c-dispute",
      status: "APPEALED",
    };
    const report = computePilotMetrics(
      baseInputs({ claims: [...base.claims, disputed] }),
    );
    // 1/3 ≈ 0.3333 ≥ 0.1 → FAIL
    expect(report.dispute.verdict).toBe("FAIL");
    expect(report.dispute.rate).toBeCloseTo(0.3333, 4);

    const outside = computePilotMetrics(
      baseInputs({
        claims: [
          ...base.claims,
          { ...disputed, id: "c-out", createdAt: "2026-11-15T00:00:00.000Z" },
        ],
      }),
    );
    expect(outside.dispute.total).toBe(2); // 窗口外不计入分母
    expect(outside.dispute.disputed).toBe(0); // 窗口外的争议也不计入
    expect(outside.dispute.verdict).toBe("PASS");
  });

  it("补证时长超 30min / 复核超 2h → FAIL；无样本 → N/A", () => {
    const slow = computePilotMetrics(
      baseInputs({
        evidence: [
          { id: "ev-1", subjectType: "WORK_PACKAGE", subjectId: WP, createdAt: "2026-10-05T01:00:00.000Z", qualityStatus: "VALID" },
          { id: "ev-2", subjectType: "WORK_PACKAGE", subjectId: WP, createdAt: "2026-10-06T01:00:00.000Z", qualityStatus: "VALID" },
        ],
        decisions: [
          { id: "dec1", personId: OWNER, cycleId: CYCLE.id, createdAt: "2026-10-10T15:00:00.000Z" }, // 6h
          { id: "dec2", personId: MEMBER, cycleId: CYCLE.id, createdAt: "2026-10-10T15:00:00.000Z" },
        ],
      }),
    );
    expect(slow.supplement.medianMinutes).toBe(60);
    expect(slow.supplement.verdict).toBe("FAIL");
    expect(slow.review.medianMinutes).toBe(360);
    expect(slow.review.verdict).toBe("FAIL");
    expect(slow.pass).toBe(false);

    const noSamples = computePilotMetrics(
      baseInputs({
        evidence: [],
        claims: baseInputs().claims.map((claim) => ({ ...claim, evidenceRefs: [] })),
        decisions: [],
      }),
    );
    expect(noSamples.supplement.verdict).toBe("N/A");
    expect(noSamples.review.verdict).toBe("N/A");
    // 证据覆盖为 0 且样本 2（总体 <70%）→ FAIL，整体不通过
    expect(noSamples.evidenceCoverage.overall.verdict).toBe("FAIL");
  });

  it("NP-008：无财务事实不得 PASS；混币种不得相加", () => {
    const noFacts = computePilotMetrics(baseInputs({ facts: [] }));
    expect(noFacts.financial.verdict).toBe("FAIL");
    expect(noFacts.financial.detail).toContain("no financial facts");
    expect(noFacts.pass).toBe(false);

    const mixed = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "100000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
          { amount: "10", currency: "USD", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-002", payload: { cycleId: CYCLE.id } },
        ],
      }),
    );
    expect(mixed.financial.verdict).toBe("FAIL");
    expect(mixed.financial.detail).toContain("mixed");
  });

  it("fails closed for every non-VALID POSTED financial fact quality state", () => {
    for (const qualityStatus of [
      "STALE",
      "CONFLICTED",
      "UNVERIFIED",
      "MISSING",
      "INVALID",
    ]) {
      const report = computePilotMetrics(
        baseInputs({
          facts: [
            {
              amount: "100000",
              currency: "CNY",
              qualityStatus,
              factType: "GROSS_PROFIT",
              postingStatus: "POSTED",
              orderId: "SO-001",
              payload: { cycleId: CYCLE.id },
            },
          ],
        }),
      );
      expect(report.financial.verdict, qualityStatus).toBe("FAIL");
      expect(report.financial.detail).toContain("qualityStatus=VALID");
      expect(report.financial.detail).toContain(`SO-001:${qualityStatus}`);
      expect(report.pass).toBe(false);
    }
  });

  it("does not let non-VALID POSTED bridge facts inflate bridge totals", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          {
            amount: "100000",
            currency: "CNY",
            qualityStatus: "VALID",
            factType: "GROSS_PROFIT",
            postingStatus: "POSTED",
            orderId: "SO-001",
            payload: { cycleId: CYCLE.id },
          },
          {
            amount: "900000",
            currency: "CNY",
            qualityStatus: "CONFLICTED",
            factType: "REVENUE",
            postingStatus: "POSTED",
            orderId: "SO-001",
            payload: { cycleId: CYCLE.id },
          },
        ],
      }),
    );

    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.bridgeByType.REVENUE?.postedCount).toBe(0);
    expect(report.financial.bridgeByType.REVENUE?.qualityRejectedCount).toBe(1);
    expect(report.financial.bridgeByType.REVENUE?.totalMicros).toBe("0");
    expect(report.financial.detail).toContain("SO-001:CONFLICTED");
  });

  it("keeps DRAFT facts out of the gate even when their quality is not VALID", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          {
            amount: "100000",
            currency: "CNY",
            qualityStatus: "VALID",
            factType: "GROSS_PROFIT",
            postingStatus: "POSTED",
            orderId: "SO-001",
            payload: { cycleId: CYCLE.id },
          },
          {
            amount: "777777",
            currency: "USD",
            qualityStatus: "UNVERIFIED",
            factType: "GROSS_PROFIT",
            postingStatus: "DRAFT",
            orderId: "SO-001",
            payload: { cycleId: CYCLE.id },
          },
        ],
      }),
    );

    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.draftExcluded).toBe(1);
    expect(report.financial.declaredMicros).toBe("100000000000");
  });

  it("reconciles every pilot order against its own latest FORMAL run", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "100000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
          { amount: "75000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-002", payload: { cycleId: CYCLE.id } },
        ],
        benchmarkRuns: [
          { id: "run-old-1", mode: "FORMAL", status: "LOCKED", orderId: "SO-001", orderGrossProfit: "90000", currency: "CNY", createdAt: "2026-10-10T00:00:00.000Z", lockedAt: "2026-10-10T01:00:00.000Z" },
          { id: "run-new-1", mode: "FORMAL", status: "LOCKED", orderId: "SO-001", orderGrossProfit: "100000", currency: "CNY", createdAt: "2026-10-20T00:00:00.000Z", lockedAt: "2026-10-20T01:00:00.000Z" },
          { id: "run-2", mode: "FORMAL", status: "APPROVED", orderId: "SO-002", orderGrossProfit: "75000", currency: "CNY", createdAt: "2026-10-21T00:00:00.000Z" },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.declaredMicros).toBe("175000000000");
    expect(report.financial.runMicros).toBe("175000000000");
    expect(report.financial.byOrder).toEqual([
      { orderId: "SO-001", declaredMicros: "100000000000", runMicros: "100000000000", deltaMicros: "0", verdict: "PASS" },
      { orderId: "SO-002", declaredMicros: "75000000000", runMicros: "75000000000", deltaMicros: "0", verdict: "PASS" },
    ]);
  });

  it("fails when a posted gross-profit order has no matching formal run or vice versa", () => {
    const missingRun = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "100000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-002", payload: { cycleId: CYCLE.id } },
        ],
      }),
    );
    expect(missingRun.financial.verdict).toBe("FAIL");
    expect(missingRun.financial.detail).toContain("SO-002");

    const missingFact = computePilotMetrics(
      baseInputs({
        benchmarkRuns: [
          { id: "run-1", mode: "FORMAL", status: "LOCKED", orderId: "SO-001", orderGrossProfit: "100000", currency: "CNY", createdAt: "2026-10-31T23:59:00.000Z" },
          { id: "run-2", mode: "FORMAL", status: "LOCKED", orderId: "SO-002", orderGrossProfit: "50000", currency: "CNY", createdAt: "2026-10-31T23:59:00.000Z" },
        ],
      }),
    );
    expect(missingFact.financial.verdict).toBe("FAIL");
    expect(missingFact.financial.detail).toContain("SO-002");
  });

  it("resolves a CREDIT_NOTE through payload.reversalOf and rejects conflicting payload links", () => {
    const original = {
      id: "fact-gp-payload-link-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const note = {
      id: "fact-gp-payload-link-note",
      amount: "-12000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      payload: { reversalOf: original.id },
    };
    const valid = computePilotMetrics(
      baseInputs({
        facts: [original, note],
        benchmarkRuns: [{
          id: "run-payload-credit",
          mode: "FORMAL",
          status: "LOCKED",
          orderId: "SO-001",
          orderGrossProfit: "88000",
          currency: "CNY",
          createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(valid.financial.verdict).toBe("PASS");
    expect(valid.financial.declaredMicros).toBe("88000000000");

    const conflict = computePilotMetrics(
      baseInputs({
        facts: [
          original,
          {
            ...note,
            relatedFactId: "wrong-source",
            payload: { reversalOf: original.id },
          },
        ],
      }),
    );
    expect(conflict.financial.verdict).toBe("FAIL");
    expect(conflict.financial.detail).toContain("relatedFactId and reversalOf disagree");
  });

  it("excludes DRAFT CREDIT_NOTE candidates without changing the posted gross-profit total", () => {
    const original = {
      id: "fact-gp-draft-credit-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const draftCredit = {
      id: "fact-gp-draft-credit",
      amount: "-12000",
      currency: "CNY",
      qualityStatus: "UNVERIFIED",
      factType: "GROSS_PROFIT",
      postingStatus: "DRAFT",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      relatedFactId: original.id,
      payload: { relatedFactId: original.id },
    };
    const report = computePilotMetrics(
      baseInputs({
        facts: [original, draftCredit],
        benchmarkRuns: [{
          id: "run-draft-credit",
          mode: "FORMAL",
          status: "LOCKED",
          orderId: "SO-001",
          orderGrossProfit: "100000",
          currency: "CNY",
          createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.declaredMicros).toBe("100000000000");
    expect(report.financial.draftExcluded).toBe(1);
  });

  it("rejects a CREDIT_NOTE whose fact type differs from its linked source", () => {
    const original = {
      id: "fact-gp-note-type-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const creditNote = {
      id: "fact-revenue-note-type-mismatch",
      amount: "-10000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVENUE",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      reversalOf: original.id,
      payload: { reversalOf: original.id },
    };
    const report = computePilotMetrics(baseInputs({ facts: [original, creditNote] }));
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("same type, order and currency");
  });

  it("nets partial CREDIT_NOTE adjustments against their linked in-cycle gross-profit source", () => {
    const original = {
      id: "fact-gp-credit-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const creditOne = {
      id: "fact-gp-credit-1",
      amount: "-10000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      reversalOf: original.id,
      payload: { reversalOf: original.id },
    };
    const creditTwo = {
      id: "fact-gp-credit-2",
      amount: "-5000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      relatedFactId: original.id,
      payload: { relatedFactId: original.id },
    };
    const report = computePilotMetrics(
      baseInputs({
        facts: [original, creditOne, creditTwo],
        benchmarkRuns: [{
          id: "run-credit-notes",
          mode: "FORMAL",
          status: "LOCKED",
          orderId: "SO-001",
          orderGrossProfit: "85000",
          currency: "CNY",
          createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(report.financial.declaredMicros).toBe("85000000000");
    expect(report.financial.byOrder[0]?.declaredMicros).toBe("85000000000");
    expect(report.financial.deltaMicros).toBe("0");
    expect(report.financial.verdict).toBe("PASS");
  });

  it("fails closed when a CREDIT_NOTE is positive, unlinked, over-applied or targets a different order", () => {
    const original = {
      id: "fact-gp-credit-guard-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const baseCredit = {
      id: "fact-gp-credit-guard",
      amount: "-10000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      relatedFactId: original.id,
      reversalOf: original.id,
      payload: { relatedFactId: original.id },
    };
    for (const invalid of [
      { ...baseCredit, amount: "10000" },
      { ...baseCredit, orderId: "SO-OTHER" },
      { ...baseCredit, amount: "-100001" },
      { ...baseCredit, relatedFactId: "missing-source", reversalOf: undefined, payload: { relatedFactId: "missing-source" } },
    ]) {
      const report = computePilotMetrics(baseInputs({ facts: [original, invalid] }));
      expect(report.financial.verdict).toBe("FAIL");
    }
  });

  it("fails closed when a POSTED REVERSAL for an in-cycle order has no resolvable source link", () => {
    const baseReversal = {
      id: "fact-gp-unlinked-reversal",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      documentType: "REVERSAL",
      payload: {},
    };
    for (const invalid of [
      baseReversal,
      {
        ...baseReversal,
        id: "fact-gp-dangling-reversal",
        relatedFactId: "missing-source",
        reversalOf: "missing-source",
        payload: { relatedFactId: "missing-source" },
      },
    ]) {
      const report = computePilotMetrics(
        baseInputs({ facts: [...baseInputs().facts, invalid] }),
      );
      expect(report.financial.verdict).toBe("FAIL");
      expect(report.financial.detail).toContain(
        "REVERSAL for an in-cycle order has no resolvable source-fact link",
      );
      expect(report.pass).toBe(false);
    }

    // Unposted drafts are intentionally excluded from the financial gate.
    const draft = computePilotMetrics(
      baseInputs({
        facts: [
          ...baseInputs().facts,
          {
            ...baseReversal,
            id: "fact-gp-unlinked-draft-reversal",
            postingStatus: "DRAFT",
            qualityStatus: "UNVERIFIED",
          },
        ],
      }),
    );
    expect(draft.financial.verdict).toBe("PASS");
  });

  it("does not let DRAFT adjustments create duplicate or mixed-adjustment conflicts", () => {
    const original = {
      id: "fact-gp-draft-adjustment-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const reversal = {
      id: "fact-gp-posted-adjustment-reversal",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      reversalOf: original.id,
      documentType: "REVERSAL",
      payload: { relatedFactId: original.id },
    };
    const draftCredit = {
      id: "fact-gp-draft-adjustment-credit",
      amount: "-1000",
      currency: "CNY",
      qualityStatus: "UNVERIFIED",
      factType: "GROSS_PROFIT",
      postingStatus: "DRAFT",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      relatedFactId: original.id,
      payload: { relatedFactId: original.id },
    };
    const report = computePilotMetrics(
      baseInputs({
        facts: [original, reversal, draftCredit],
        benchmarkRuns: [{
          id: "run-posted-reversal",
          mode: "FORMAL",
          status: "LOCKED",
          orderId: "SO-001",
          orderGrossProfit: "0",
          currency: "CNY",
          createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.declaredMicros).toBe("0");
    expect(report.financial.draftExcluded).toBe(1);
  });

  it("fails closed when a source has both a full REVERSAL and a CREDIT_NOTE", () => {
    const original = {
      id: "fact-gp-mixed-adjustment-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const reversal = {
      id: "fact-gp-mixed-reversal",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      reversalOf: original.id,
      documentType: "REVERSAL",
      payload: { relatedFactId: original.id },
    };
    const creditNote = {
      id: "fact-gp-mixed-credit",
      amount: "-1000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      relatedFactId: original.id,
      reversalOf: original.id,
      payload: { relatedFactId: original.id },
    };
    const report = computePilotMetrics(
      baseInputs({ facts: [original, reversal, creditNote] }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("both a full REVERSAL and a CREDIT_NOTE");
  });

  it("keeps non-gross-profit CREDIT_NOTE adjustments out of gross-profit totals", () => {
    const grossProfit = baseInputs().facts[0]!;
    const revenue = {
      id: "fact-revenue-credit-source",
      amount: "500000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVENUE",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const creditNote = {
      id: "fact-revenue-credit",
      amount: "-50000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVENUE",
      postingStatus: "POSTED",
      orderId: "SO-001",
      instrumentType: "CREDIT_NOTE",
      reversalOf: revenue.id,
      payload: { reversalOf: revenue.id },
    };
    const report = computePilotMetrics(
      baseInputs({ facts: [grossProfit, revenue, creditNote] }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.declaredMicros).toBe("100000000000");
    expect(report.financial.bridgeByType.REVENUE?.totalMicros).toBe("450000000000");
  });

  it("nets a posted reversal of an in-cycle GROSS_PROFIT fact before comparing the formal run", () => {
    const original = {
      id: "fact-gp-1",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const reversal = {
      id: "fact-reversal-1",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      reversalOf: original.id,
      documentType: "REVERSAL",
      payload: { relatedFactId: original.id },
    };

    const staleRun = computePilotMetrics(baseInputs({ facts: [original, reversal] }));
    expect(staleRun.financial.declaredMicros).toBe("0");
    expect(staleRun.financial.byOrder[0]?.deltaMicros).toBe("-100000000000");
    expect(staleRun.financial.verdict).toBe("FAIL");

    const recalculated = computePilotMetrics(
      baseInputs({
        facts: [original, reversal],
        benchmarkRuns: [{
          id: "run-recalculated",
          mode: "FORMAL",
          status: "LOCKED",
          orderId: "SO-001",
          orderGrossProfit: "0",
          currency: "CNY",
          createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    expect(recalculated.financial.verdict).toBe("PASS");
    expect(recalculated.financial.declaredMicros).toBe("0");
    expect(recalculated.financial.byOrder[0]?.verdict).toBe("PASS");
  });

  it("rejects a reversal whose original gross-profit fact is still DRAFT", () => {
    const original = {
      id: "fact-gp-draft-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "DRAFT",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const reversal = {
      id: "fact-gp-posted-reversal",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      reversalOf: original.id,
      payload: { relatedFactId: original.id },
    };
    const report = computePilotMetrics(baseInputs({ facts: [original, reversal] }));
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("invalid status, quality, order or currency linkage");
  });

  it("rejects two posted reversal facts against the same gross-profit source", () => {
    const original = {
      id: "fact-gp-duplicate-source",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const reversal = {
      id: "fact-gp-duplicate-reversal-1",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      reversalOf: original.id,
      payload: { relatedFactId: original.id },
    };
    const report = computePilotMetrics(
      baseInputs({
        facts: [original, reversal, { ...reversal, id: "fact-gp-duplicate-reversal-2" }],
      }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("multiple reversal facts reference the same source fact");
  });

  it("fails closed on reversal-of-reversal chains and conflicting linkage fields", () => {
    const original = {
      id: "fact-gp-chain-original",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const firstReversal = {
      id: "fact-gp-chain-reversal-1",
      amount: "-100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      reversalOf: original.id,
      payload: { relatedFactId: original.id },
    };
    const secondReversal = {
      id: "fact-gp-chain-reversal-2",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: firstReversal.id,
      reversalOf: firstReversal.id,
      payload: { relatedFactId: firstReversal.id },
    };

    const nested = computePilotMetrics(
      baseInputs({ facts: [original, firstReversal, secondReversal] }),
    );
    expect(nested.financial.verdict).toBe("FAIL");
    expect(nested.financial.detail).toContain("nested financial adjustment chain");

    const mismatch = computePilotMetrics(
      baseInputs({
        facts: [
          original,
          {
            ...firstReversal,
            relatedFactId: original.id,
            reversalOf: "another-fact",
          },
        ],
      }),
    );
    expect(mismatch.financial.verdict).toBe("FAIL");
    expect(mismatch.financial.detail).toContain("relatedFactId and reversalOf disagree");

    const wrongPrimaryLink = computePilotMetrics(
      baseInputs({
        facts: [
          original,
          {
            ...firstReversal,
            relatedFactId: "different-fact",
            reversalOf: original.id,
          },
        ],
      }),
    );
    expect(wrongPrimaryLink.financial.verdict).toBe("FAIL");
    expect(wrongPrimaryLink.financial.detail).toContain("relatedFactId and reversalOf disagree");
  });

  it("discloses reversals of non-GROSS_PROFIT facts without changing gross profit", () => {
    const revenue = {
      id: "fact-revenue-1",
      amount: "500000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVENUE",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const reversal = {
      id: "fact-revenue-reversal",
      amount: "-500000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: revenue.id,
      payload: { relatedFactId: revenue.id },
    };
    const report = computePilotMetrics(
      baseInputs({ facts: [baseInputs().facts[0]!, revenue, reversal] }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.deltaMicros).toBe("0");
    expect(report.financial.bridgeByType.REVERSAL?.totalMicros).toBe("-500000000000");
  });

  it("fails closed when a GROSS_PROFIT reversal is not a full exact reversal or breaks order linkage", () => {
    const original = {
      id: "fact-gp-original",
      amount: "100000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "GROSS_PROFIT",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const partialReversal = {
      id: "fact-gp-partial-reversal",
      amount: "-90000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: original.id,
      payload: { relatedFactId: original.id },
    };
    const partial = computePilotMetrics(baseInputs({ facts: [original, partialReversal] }));
    expect(partial.financial.verdict).toBe("FAIL");
    expect(partial.financial.detail).toContain("does not exactly negate");

    const wrongOrder = computePilotMetrics(
      baseInputs({
        facts: [original, { ...partialReversal, amount: "-100000", orderId: "SO-OTHER" }],
      }),
    );
    expect(wrongOrder.financial.verdict).toBe("FAIL");
    expect(wrongOrder.financial.detail).toContain("invalid status, quality, order or currency linkage");
  });

  it("does not add POSTED REVENUE to POSTED GROSS_PROFIT", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "100000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
          { amount: "500000", currency: "CNY", qualityStatus: "VALID", factType: "REVENUE", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.deltaMicros).toBe("0");
    expect(report.financial.bridgeByType.REVENUE?.postedCount).toBe(1);
    expect(report.financial.bridgeByType.REVENUE?.totalMicros).toBe("500000000000");
  });

  it("fails closed on malformed reversals of non-GROSS_PROFIT financial facts", () => {
    const baseGrossProfit = baseInputs().facts[0]!;
    const revenue = {
      id: "fact-revenue-invalid-reversal",
      amount: "500000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVENUE",
      postingStatus: "POSTED",
      orderId: "SO-001",
      payload: { cycleId: CYCLE.id },
    };
    const partialReversal = {
      id: "fact-revenue-partial-reversal",
      amount: "-450000",
      currency: "CNY",
      qualityStatus: "VALID",
      factType: "REVERSAL",
      postingStatus: "POSTED",
      orderId: "SO-001",
      relatedFactId: revenue.id,
      reversalOf: revenue.id,
      payload: { relatedFactId: revenue.id },
    };
    const report = computePilotMetrics(
      baseInputs({ facts: [baseGrossProfit, revenue, partialReversal] }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("does not exactly negate source fact");
  });

  it("does not let REVENUE alone satisfy the gross-profit reconciliation gate", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "500000", currency: "CNY", qualityStatus: "VALID", factType: "REVENUE", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("no POSTED GROSS_PROFIT");
  });

  it("fails closed if any non-reversed FORMAL run remains unfinalised", () => {
    const report = computePilotMetrics(
      baseInputs({
        benchmarkRuns: [
          { id: "run-locked", mode: "FORMAL", status: "LOCKED", orderId: "SO-001", orderGrossProfit: "100000", currency: "CNY", createdAt: "2026-10-20T00:00:00.000Z" },
          { id: "run-pending", mode: "FORMAL", status: "NEEDS_REVIEW", orderId: "SO-001", orderGrossProfit: "110000", currency: "CNY", createdAt: "2026-10-21T00:00:00.000Z" },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("NEEDS_REVIEW");
  });

  it("NP-018：复核时长优先使用 reviewStartedAt", () => {
    const report = computePilotMetrics(
      baseInputs({
        decisions: [
          {
            id: "dec1",
            personId: OWNER,
            cycleId: CYCLE.id,
            createdAt: "2026-10-10T09:30:00.000Z",
            reviewStartedAt: "2026-10-10T09:10:00.000Z",
          },
          {
            id: "dec2",
            personId: MEMBER,
            cycleId: CYCLE.id,
            createdAt: "2026-10-10T10:00:00.000Z",
            reviewStartedAt: "2026-10-10T09:30:00.000Z",
          },
        ],
      }),
    );
    // 20min 与 30min → 中位 25（使用 reviewStartedAt 而非草案创建时间）
    expect(report.review.medianMinutes).toBe(25);
    expect(report.review.verdict).toBe("PASS");
  });

  it("partial manager-review queues cannot pass when any draft remains DRAFT or SUBMITTED", () => {
    const base = baseInputs();
    for (const pendingStatus of ["DRAFT", "SUBMITTED"]) {
      const report = computePilotMetrics(
        baseInputs({
          drafts: [
            { ...base.drafts[0]!, status: "APPROVED" },
            { ...base.drafts[1]!, status: pendingStatus },
          ],
          decisions: [base.decisions[0]!],
        }),
      );
      expect(report.review.samples).toBe(1);
      expect(report.review.pendingDrafts).toBe(1);
      expect(report.review.verdict).toBe("FAIL");
      expect(report.pass).toBe(false);
    }
  });

  it("includes rejected drafts in manager-review timing and fails unmatched approved drafts", () => {
    const base = baseInputs();
    const rejected = computePilotMetrics(
      baseInputs({
        drafts: [
          { ...base.drafts[0]!, status: "APPROVED" },
          {
            ...base.drafts[1]!,
            status: "REJECTED",
            updatedAt: "2026-10-10T13:00:00.000Z",
          },
        ],
        decisions: [
          { ...base.decisions[0]!, status: "APPROVED" },
        ],
      }),
    );
    // Approved: 30 minutes. Rejected: 240 minutes (draft creation to rejection).
    // Median 135 minutes must fail the two-hour review gate.
    expect(rejected.review.samples).toBe(2);
    expect(rejected.review.rejectedDrafts).toBe(1);
    expect(rejected.review.medianMinutes).toBe(135);
    expect(rejected.review.verdict).toBe("FAIL");

    const unmatched = computePilotMetrics(
      baseInputs({
        drafts: base.drafts.map((draft) => ({ ...draft, status: "APPROVED" })),
        decisions: [base.decisions[0]!],
      }),
    );
    expect(unmatched.review.unmeasurableReviews).toBe(1);
    expect(unmatched.review.verdict).toBe("FAIL");
    expect(unmatched.pass).toBe(false);
  });

  it("NP-ALGO-001: COST/REFUND 桥接披露不参与毛利对比；DRAFT 排除并计入", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "100000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
          { amount: "5000", currency: "CNY", qualityStatus: "VALID", factType: "COST", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
          { amount: "2000", currency: "CNY", qualityStatus: "VALID", factType: "REFUND", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
        ],
        benchmarkRuns: [{
          id: "run-1", mode: "FORMAL", status: "LOCKED", orderId: "SO-001",
          orderGrossProfit: "100000", currency: "CNY", createdAt: "2026-10-31T23:59:00.000Z",
        }],
      }),
    );
    // COST/REFUND 不再被错误计入毛利对比（此前 107000 ≠ 100000 会 FAIL）
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.deltaMicros).toBe("0");
    expect(report.financial.bridgeByType.COST?.count).toBe(1);
    expect(report.financial.bridgeByType.REFUND?.count).toBe(1);
  });

  it("NP-ALGO-001: DRAFT 过账状态的事实不参与对账并计入排除数", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          { amount: "100000", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "POSTED", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
          { amount: "999999", currency: "CNY", qualityStatus: "VALID", factType: "GROSS_PROFIT", postingStatus: "DRAFT", orderId: "SO-001", payload: { cycleId: CYCLE.id } },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("PASS");
    expect(report.financial.draftExcluded).toBe(1);
  });

  it("does not infer cycle attribution from an overlapping accounting period", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          {
            amount: "100000",
            currency: "CNY",
            qualityStatus: "VALID",
            factType: "GROSS_PROFIT",
            postingStatus: "POSTED",
            orderId: "SO-001",
            periodStart: "2026-10-01",
            periodEnd: "2026-10-31",
            payload: {},
          },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.detail).toContain("explicitly attributed");
  });

  it("a cycle containing only DRAFT gross-profit facts cannot pass the financial gate", () => {
    const report = computePilotMetrics(
      baseInputs({
        facts: [
          {
            amount: "100000",
            currency: "CNY",
            qualityStatus: "VALID",
            factType: "GROSS_PROFIT",
            postingStatus: "DRAFT",
            orderId: "SO-001",
            payload: { cycleId: CYCLE.id },
          },
        ],
      }),
    );
    expect(report.financial.verdict).toBe("FAIL");
    expect(report.financial.declaredMicros).toBe("0");
    expect(report.financial.detail).toContain("no POSTED");
    expect(report.financial.draftExcluded).toBe(1);
  });

  it("金额严格解析：>6 位小数/非数字直接报错（不静默丢精度）", () => {
    expect(amountToMicros("100000.00")).toBe(100_000_000_000n);
    expect(amountToMicros("-0.000001")).toBe(-1n);
    expect(() => amountToMicros("0.0000001")).toThrow("more than 6");
    expect(() => amountToMicros("12,34")).toThrow("invalid amount");
  });
});
