/**
 * NPV2-009 / AUD-022：试点影子周期验收指标（纯函数，可测试）。
 *
 * 五项验收（审计口径）：
 *  1. 财务差异 = 0        —— POSTED GROSS_PROFIT 按 orderId 与该订单最新 FORMAL APPROVED/LOCKED 运行逐单对账；REVENUE 仅作桥接披露
 *  2. 证据覆盖 ≥ 70%      —— 按岗位/角色分层统计（样本 <3 的角色标 N/A）
 *  3. 员工补证 ≤ 30 min   —— 申报提交 → 该工作包首份证据登记 的中位分钟数
 *  4. 经理复核 ≤ 2 h      —— 完整评价结果集：批准/替代决定、拒绝、待处理；未完成或不可测记录 FAIL
 *  5. 争议率 < 10%        —— DISPUTED 申报 / 周期窗口内申报总数
 *
 * 指标计算与 CLI/存储解耦：CLI（pilot-shadow-cycle.ts）负责取数，本文件只算。
 */

export interface PilotFactInput {
  id?: string;
  amount: string;
  /** 财务事实必须显式提供币种；不允许以默认币种参与对账。 */
  currency: string;
  qualityStatus: string;
  payload: Record<string, unknown>;
  periodStart?: string;
  periodEnd?: string;
  /** NP-ALGO-001：财务事实类型必须显式提供，不允许默认成毛利。 */
  factType: string;
  /** NP-ALGO-001：过账状态必须显式提供，不允许默认成 POSTED。 */
  postingStatus: string;
  /** 订单级来源追溯键；试点毛利事实必须绑定到具体订单。 */
  orderId: string;
  /** 财务子账冲销必须能回溯其原始事实，不能从毛利验收中静默消失。 */
  relatedFactId?: string;
  reversalOf?: string;
  documentType?: string;
  /** Accounting instrument classification; CREDIT_NOTE is a partial adjustment, not a full reversal. */
  instrumentType?: string;
}

export interface PilotRunInput {
  id: string;
  mode: string;
  status: string;
  orderGrossProfit?: string;
  /** 正式计算运行必须绑定订单，否则不可用于试点财务对账。 */
  orderId: string;
  /** 运行币种必须显式提供，缺失时财务对账失败。 */
  currency: string;
  createdAt: string;
  calculatedAt?: string;
  lockedAt?: string;
}

export interface PilotClaimInput {
  id: string;
  workPackageId: string;
  claimantPersonId: string;
  status: string;
  createdAt: string;
  submittedAt?: string;
  evidenceRefs: string[];
}

export interface PilotWorkPackageInput {
  id: string;
  members: Array<{ personId: string; responsibilityCode: string }>;
}

export interface PilotEvidenceInput {
  id: string;
  subjectType: string;
  subjectId: string;
  createdAt: string;
  /** Only VALID evidence can satisfy coverage or supplement-time measurements. */
  qualityStatus: string;
  /** NP-016：证据载荷中的 claimId（claim 级归属）；无则只按 claim.evidenceRefs 判定。 */
  payload?: Record<string, unknown>;
}

export interface PilotDraftInput {
  id: string;
  personId: string;
  cycleId: string;
  createdAt: string;
  /** Current workflow state; DRAFT/SUBMITTED means the review cycle is not complete. */
  status?: string;
  /** Decision timestamp for REJECTED drafts (which intentionally have no EvaluationDecision row). */
  updatedAt?: string;
}

export interface PilotDecisionInput {
  id: string;
  personId: string;
  cycleId: string;
  createdAt: string;
  status?: string;
  /** NP-018：持久化的人工复核开始时间；历史记录缺失时回退到草稿创建时间。 */
  reviewStartedAt?: string;
}

export interface PilotAttributionDecisionInput {
  id: string;
  claimId: string;
}

export interface PilotAppealInput {
  id: string;
  targetType: string;
  targetId: string;
  createdAt: string;
}

export interface PilotMetricInputs {
  cycle: { id: string; startsAt: string; endsAt: string };
  facts: PilotFactInput[];
  /** 周期内全部非冲销运行；纯函数按订单选择最新正式运行，并拒绝未定稿正式运行。 */
  benchmarkRuns: PilotRunInput[];
  claims: PilotClaimInput[];
  workPackages: PilotWorkPackageInput[];
  evidence: PilotEvidenceInput[];
  drafts: PilotDraftInput[];
  decisions: PilotDecisionInput[];
  /** AppealCase ATTRIBUTION targets point to attribution-decision IDs, not claim IDs. */
  attributionDecisions: PilotAttributionDecisionInput[];
  appeals: PilotAppealInput[];
}

export type PilotVerdict = "PASS" | "FAIL" | "N/A";

export interface PilotMetricsReport {
  cycleId: string;
  financial: {
    declaredMicros: string;
    runMicros: string;
    deltaMicros: string;
    verdict: PilotVerdict;
    detail: string;
    /** 非 GROSS_PROFIT 事实（REVENUE/COST/REFUND/ADJUSTMENT…）只作桥接披露，不与毛利相加。 */
    bridgeByType: Record<
      string,
      {
        count: number;
        postedCount: number;
        draftCount: number;
        qualityRejectedCount: number;
        totalMicros: string;
      }
    >;
    /** 逐订单财务事实与正式计算运行对账明细。 */
    byOrder: Array<{ orderId: string; declaredMicros: string; runMicros: string; deltaMicros: string; verdict: PilotVerdict }>;
    draftExcluded: number;
  };
  evidenceCoverage: {
    overall: { covered: number; total: number; rate: number | null; verdict: PilotVerdict };
    byRole: Record<
      string,
      { covered: number; total: number; rate: number | null; verdict: PilotVerdict }
    >;
    verdict: PilotVerdict;
  };
  supplement: {
    samples: number;
    medianMinutes: number | null;
    verdict: PilotVerdict;
    note: string;
  };
  review: {
    samples: number;
    pendingDrafts: number;
    rejectedDrafts: number;
    unmeasurableReviews: number;
    medianMinutes: number | null;
    verdict: PilotVerdict;
    note: string;
  };
  dispute: {
    disputed: number;
    appealCases: number;
    total: number;
    rate: number | null;
    verdict: PilotVerdict;
  };
  /** 五项总体试点门禁必须全部 PASS；N/A 表示证据不足，不得用于 GO。角色分层小样本 N/A 仅作披露。 */
  pass: boolean;
}

/** 严格解析 DecimalString → 1e6 微单位（>6 位小数报错，不静默丢精度）。 */
export function amountToMicros(value: string): bigint {
  const trimmed = value.trim();
  const match = /^-?\d+(\.\d+)?$/.exec(trimmed);
  if (!match) throw new Error(`invalid amount: ${value}`);
  const negative = trimmed.startsWith("-");
  const digits = negative ? trimmed.slice(1) : trimmed;
  const [intPart = "0", fracPart = ""] = digits.split(".");
  if (fracPart.length > 6) {
    throw new Error(`amount has more than 6 decimal places: ${value}`);
  }
  const micros =
    BigInt(intPart) * 1_000_000n + BigInt((fracPart + "000000").slice(0, 6));
  return negative ? -micros : micros;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

const EVIDENCE_TARGET = 0.7;
const SUPPLEMENT_MAX_MINUTES = 30;
const REVIEW_MAX_MINUTES = 120;
const DISPUTE_MAX_RATE = 0.1;

function inWindow(iso: string | undefined, startsAt: string, endsAt: string): boolean {
  if (!iso) return false;
  return iso >= startsAt && iso <= endsAt;
}

export function computePilotMetrics(input: PilotMetricInputs): PilotMetricsReport {
  const inCycle = input.claims.filter((claim) =>
    inWindow(claim.createdAt, input.cycle.startsAt, input.cycle.endsAt),
  );

  // 1) 财务差异：逐订单匹配。仅 POSTED GROSS_PROFIT 与同一订单最新正式运行比较；
  // REVENUE/COST/REFUND 等单独桥接披露，禁止把收入与毛利相加造成双重计算。
  const factTypeOf = (fact: PilotFactInput) =>
    String(fact.factType ?? "UNKNOWN").trim().toUpperCase() || "UNKNOWN";
  const postingStatusOf = (fact: PilotFactInput) =>
    String(fact.postingStatus ?? "UNKNOWN").trim().toUpperCase() || "UNKNOWN";
  const relatedFactIdOf = (fact: PilotFactInput) =>
    fact.relatedFactId ??
    fact.reversalOf ??
    (typeof fact.payload?.relatedFactId === "string"
      ? fact.payload.relatedFactId
      : typeof fact.payload?.reversalOf === "string"
        ? fact.payload.reversalOf
        : undefined);

  // The cycle is anchored by directly attributed facts. A financial-subledger
  // REVERSAL often has no cycleId of its own; include it when its immutable
  // relatedFactId/reversalOf points to a fact in this cycle.
  const directlyAttributedFacts = input.facts.filter(
    (fact) => fact.payload?.cycleId === input.cycle.id,
  );
  const directlyAttributedById = new Map(
    directlyAttributedFacts.flatMap((fact) =>
      fact.id ? [[fact.id, fact] as const] : [],
    ),
  );
  const directlyAttributedIds = new Set(directlyAttributedById.keys());
  const isReversalFact = (fact: PilotFactInput) =>
    factTypeOf(fact) === "REVERSAL" ||
    String(fact.documentType ?? "").toUpperCase() === "REVERSAL";
  // A full reversal keeps documentType=REVERSAL even when it inherits the
  // source invoice's instrumentType (which may itself be CREDIT_NOTE).
  const isCreditNoteFact = (fact: PilotFactInput) =>
    !isReversalFact(fact) &&
    (
      String(fact.instrumentType ?? "").toUpperCase() === "CREDIT_NOTE" ||
      String(fact.documentType ?? "").toUpperCase() === "CREDIT_NOTE"
    );
  const isAdjustmentFact = (fact: PilotFactInput) =>
    isReversalFact(fact) || isCreditNoteFact(fact);
  const linkedReversals = input.facts.filter((fact) => {
    const originalId = relatedFactIdOf(fact);
    return isReversalFact(fact) && !isCreditNoteFact(fact) &&
      Boolean(originalId && directlyAttributedIds.has(originalId));
  });
  const linkedCreditNotes = input.facts.filter((fact) => {
    const originalId = relatedFactIdOf(fact);
    return isCreditNoteFact(fact) &&
      Boolean(originalId && directlyAttributedIds.has(originalId));
  });
  const linkedAdjustmentIds = new Set(
    [...linkedReversals, ...linkedCreditNotes].flatMap((fact) =>
      fact.id ? [fact.id] : [],
    ),
  );
  const reversalSourceCounts = new Map<string, number>();
  for (const reversal of linkedReversals) {
    if (postingStatusOf(reversal) !== "POSTED") continue;
    const sourceId = relatedFactIdOf(reversal);
    if (sourceId) {
      reversalSourceCounts.set(sourceId, (reversalSourceCounts.get(sourceId) ?? 0) + 1);
    }
  }
  const duplicateReversalSource = [...reversalSourceCounts.entries()].find(
    ([, count]) => count > 1,
  );
  const creditNoteSources = new Set(
    linkedCreditNotes
      .filter((fact) => postingStatusOf(fact) === "POSTED")
      .flatMap((fact) => {
        const sourceId = relatedFactIdOf(fact);
        return sourceId ? [sourceId] : [];
      }),
  );
  const reversalCreditNoteCollision = linkedReversals.find((fact) =>
    postingStatusOf(fact) === "POSTED" &&
    creditNoteSources.has(relatedFactIdOf(fact) ?? ""),
  );
  // Full reversals and credit notes are both adjustments, but a chain of
  // adjustments is not flattened heuristically in the pilot verifier.
  const nestedAdjustment = input.facts.find((fact) =>
    isAdjustmentFact(fact) &&
    postingStatusOf(fact) === "POSTED" &&
    Boolean(relatedFactIdOf(fact) && linkedAdjustmentIds.has(relatedFactIdOf(fact)!)),
  );
  const inconsistentAdjustmentLink = input.facts.find((fact) => {
    if (!isAdjustmentFact(fact) || postingStatusOf(fact) === "DRAFT") return false;
    const linkIds = [
      fact.relatedFactId,
      fact.reversalOf,
      typeof fact.payload?.relatedFactId === "string"
        ? fact.payload.relatedFactId
        : typeof fact.payload?.reversalOf === "string"
          ? fact.payload.reversalOf
          : undefined,
    ].filter((value): value is string => Boolean(value));
    const uniqueLinks = new Set(linkIds);
    return uniqueLinks.size > 1 &&
      linkIds.some((id) => directlyAttributedIds.has(id) || linkedAdjustmentIds.has(id));
  });
  const directOrderIds = new Set(
    directlyAttributedFacts.map((fact) => fact.orderId?.trim()).filter(Boolean),
  );
  const unresolvedCreditNote = input.facts.find((fact) =>
    isCreditNoteFact(fact) &&
    postingStatusOf(fact) !== "DRAFT" &&
    fact.orderId?.trim() &&
    directOrderIds.has(fact.orderId.trim()) &&
    !linkedCreditNotes.some((linked) => linked.id && linked.id === fact.id),
  );
  const cycleFacts = [
    ...new Map(
      [...directlyAttributedFacts, ...linkedReversals, ...linkedCreditNotes].map((fact, index) => [
        fact.id ?? ("anonymous-" + index),
        fact,
      ]),
    ).values(),
  ];
  // A posted reversal for an in-cycle order must resolve to an in-cycle
  // source fact. Unlike CREDIT_NOTE, an unlinked REVERSAL was previously
  // omitted from cycleFacts and could silently leave the original GP intact.
  const unresolvedReversal = input.facts.find((fact) =>
    isReversalFact(fact) &&
    postingStatusOf(fact) !== "DRAFT" &&
    fact.orderId?.trim() &&
    directOrderIds.has(fact.orderId.trim()) &&
    !cycleFacts.includes(fact),
  );
  let declaredMicros = 0n;
  let runMicros = 0n;
  let factError: string | undefined;
  let runError: string | undefined;
  if (directlyAttributedFacts.length === 0) {
    factError = "no financial facts explicitly attributed to this cycle";
  }
  if (nestedAdjustment) {
    factError = [factError, "nested financial adjustment chain detected; controlled finance review is required"]
      .filter(Boolean)
      .join("; ");
  }
  if (inconsistentAdjustmentLink) {
    factError = [factError, "financial adjustment relatedFactId and reversalOf disagree"]
      .filter(Boolean)
      .join("; ");
  }
  if (unresolvedCreditNote) {
    factError = [
      factError,
      "CREDIT_NOTE for an in-cycle order has no resolvable source-fact link",
    ].filter(Boolean).join("; ");
  }
  if (unresolvedReversal) {
    factError = [
      factError,
      "REVERSAL for an in-cycle order has no resolvable source-fact link" +
        (unresolvedReversal.id ? ` (${unresolvedReversal.id})` : ""),
    ].filter(Boolean).join("; ");
  }
  if (reversalCreditNoteCollision) {
    factError = [
      factError,
      "a source fact has both a full REVERSAL and a CREDIT_NOTE adjustment",
    ].filter(Boolean).join("; ");
  }
  if (duplicateReversalSource) {
    factError = [
      factError,
      "multiple reversal facts reference the same source fact " + duplicateReversalSource[0],
    ].filter(Boolean).join("; ");
  }

  // A reversal explicitly attributed to this cycle must point to an existing
  // source fact. Otherwise the net amount cannot be proven and the gate fails.
  for (const fact of directlyAttributedFacts) {
    if (
      isAdjustmentFact(fact) &&
      postingStatusOf(fact) !== "DRAFT" &&
      !directlyAttributedById.has(relatedFactIdOf(fact) ?? "")
    ) {
      factError = [
        factError,
        "cycle-attributed adjustment " + (fact.id ?? "unknown") + " has no in-cycle related fact",
      ].filter(Boolean).join("; ");
    }
  }
  const invalidStatuses = cycleFacts.filter(
    (fact) => !["DRAFT", "POSTED"].includes(postingStatusOf(fact)),
  );
  if (invalidStatuses.length > 0) {
    factError = "financial facts contain an unrecognised posting status";
  }

  const postedFacts = cycleFacts.filter((fact) => postingStatusOf(fact) === "POSTED");
  const qualityRejectedPostedFacts = postedFacts.filter(
    (fact) => fact.qualityStatus !== "VALID",
  );
  if (qualityRejectedPostedFacts.length > 0) {
    const rejected = qualityRejectedPostedFacts
      .map((fact) => `${fact.orderId?.trim() || fact.id || "unknown-order"}:${fact.qualityStatus}`)
      .sort();
    factError =
      `POSTED financial facts must have qualityStatus=VALID; rejected ${rejected.join(", ")}`;
  }
  if (postedFacts.some((fact) => !fact.currency?.trim())) {
    factError = [factError, "POSTED financial facts are missing currency"].filter(Boolean).join("; ");
  }
  if (postedFacts.some((fact) => !fact.orderId?.trim())) {
    factError = [factError, "POSTED financial facts are missing orderId"].filter(Boolean).join("; ");
  }
  const factCurrencies = new Set(
    postedFacts.map((fact) => fact.currency.trim().toUpperCase()).filter(Boolean),
  );
  if (factCurrencies.size > 1) {
    factError = `mixed financial-fact currencies: ${[...factCurrencies].join("/")}`;
  }

  // Validate every linked POSTED adjustment. REVERSAL is a one-time full
  // inverse; CREDIT_NOTE is a negative partial adjustment and can be repeated
  // against the same source provided cumulative credits do not exceed it.
  const creditNotesBySource = new Map<string, bigint>();
  for (const creditNote of linkedCreditNotes) {
    if (postingStatusOf(creditNote) !== "POSTED") continue;
    const originalId = relatedFactIdOf(creditNote);
    const original = originalId ? directlyAttributedById.get(originalId) : undefined;
    if (!original) continue;
    if (
      postingStatusOf(original) !== "POSTED" ||
      original.qualityStatus !== "VALID" ||
      creditNote.qualityStatus !== "VALID" ||
      factTypeOf(creditNote) !== factTypeOf(original) ||
      !original.orderId?.trim() ||
      !creditNote.orderId?.trim() ||
      original.orderId.trim() !== creditNote.orderId.trim() ||
      !original.currency?.trim() ||
      !creditNote.currency?.trim() ||
      original.currency.trim().toUpperCase() !== creditNote.currency.trim().toUpperCase()
    ) {
      factError = [
        factError,
        "posted CREDIT_NOTE " + (creditNote.id ?? "unknown") + " does not reference a POSTED VALID source of the same type, order and currency",
      ].filter(Boolean).join("; ");
      continue;
    }
    try {
      const sourceAmount = amountToMicros(original.amount);
      const creditAmount = amountToMicros(creditNote.amount);
      if (
        sourceAmount === 0n ||
        creditAmount >= 0n ||
        -creditAmount >
          (sourceAmount < 0n ? -sourceAmount : sourceAmount)
      ) {
        factError = [
          factError,
          "CREDIT_NOTE " + (creditNote.id ?? "unknown") + " must be a negative adjustment within the source fact amount",
        ].filter(Boolean).join("; ");
        continue;
      }
      creditNotesBySource.set(
        originalId!,
        (creditNotesBySource.get(originalId!) ?? 0n) + creditAmount,
      );
    } catch (error) {
      factError = [factError, (error as Error).message].filter(Boolean).join("; ");
    }
  }
  for (const [sourceId, netCredit] of creditNotesBySource) {
    const source = directlyAttributedById.get(sourceId);
    if (!source) continue;
    try {
      const sourceAmount = amountToMicros(source.amount);
      const totalCredit = netCredit < 0n ? -netCredit : netCredit;
      const sourceMagnitude = sourceAmount < 0n ? -sourceAmount : sourceAmount;
      if (totalCredit > sourceMagnitude) {
        factError = [
          factError,
          "cumulative CREDIT_NOTE adjustments exceed source fact " + sourceId,
        ].filter(Boolean).join("; ");
      }
    } catch (error) {
      factError = [factError, (error as Error).message].filter(Boolean).join("; ");
    }
  }

  // Non-REVERSAL adjustments may not be silently ignored if a source fact was
  // already fully reversed. A credit note and full reversal for one source
  // are both prohibited by the collision guard above.
  for (const reversal of linkedReversals) {
    if (postingStatusOf(reversal) !== "POSTED") continue;
    const originalId = relatedFactIdOf(reversal);
    const original = originalId ? directlyAttributedById.get(originalId) : undefined;
    if (!original) continue;
    if (
      postingStatusOf(original) !== "POSTED" ||
      original.qualityStatus !== "VALID" ||
      !reversal.qualityStatus ||
      reversal.qualityStatus !== "VALID" ||
      !original.orderId?.trim() ||
      !reversal.orderId?.trim() ||
      original.orderId.trim() !== reversal.orderId.trim() ||
      !original.currency?.trim() ||
      !reversal.currency?.trim() ||
      original.currency.trim().toUpperCase() !== reversal.currency.trim().toUpperCase()
    ) {
      factError = [
        factError,
        "posted reversal " + (reversal.id ?? "unknown") + " does not reference a POSTED VALID source with matching order and currency",
      ].filter(Boolean).join("; ");
      continue;
    }
    try {
      if (amountToMicros(reversal.amount) !== -amountToMicros(original.amount)) {
        factError = [
          factError,
          "posted reversal " + (reversal.id ?? "unknown") + " does not exactly negate source fact " + originalId,
        ].filter(Boolean).join("; ");
      }
    } catch (error) {
      factError = [factError, (error as Error).message].filter(Boolean).join("; ");
    }
  }

  const bridgeByType: Record<
    string,
    {
      count: number;
      postedCount: number;
      draftCount: number;
      qualityRejectedCount: number;
      totalMicros: string;
    }
  > = {};
  let draftExcluded = 0;
  const postedGrossProfitByOrder = new Map<string, bigint>();
  for (const fact of cycleFacts) {
    const type = factTypeOf(fact);
    const postingStatus = postingStatusOf(fact);
    if (isCreditNoteFact(fact)) {
      if (postingStatus === "DRAFT") {
        draftExcluded += 1;
        continue;
      }
      // All POSTED credit notes are validated above. Gross-profit credits use
      // their original type and a negative amount, so include them in the
      // per-order net GP. Other credit notes remain bridge disclosures.
      if (type === "GROSS_PROFIT") {
        if (postingStatus === "POSTED" && fact.qualityStatus === "VALID" && fact.orderId?.trim()) {
          try {
            const orderId = fact.orderId.trim();
            postedGrossProfitByOrder.set(
              orderId,
              (postedGrossProfitByOrder.get(orderId) ?? 0n) + amountToMicros(fact.amount),
            );
          } catch (error) {
            factError = (error as Error).message;
          }
        }
        continue;
      }
    }

    if (type === "GROSS_PROFIT") {
      if (postingStatus === "DRAFT") {
        draftExcluded += 1;
        continue;
      }
      if (
        postingStatus !== "POSTED" ||
        fact.qualityStatus !== "VALID" ||
        !fact.orderId?.trim()
      ) continue;
      try {
        const orderId = fact.orderId.trim();
        postedGrossProfitByOrder.set(
          orderId,
          (postedGrossProfitByOrder.get(orderId) ?? 0n) + amountToMicros(fact.amount),
        );
      } catch (error) {
        factError = (error as Error).message;
      }
      continue;
    }

    // A REVERSAL of GROSS_PROFIT is a negative gross-profit movement, not a
    // generic bridge fact. The source fact must be in this cycle, and the
    // reversal must exactly negate it for the current full-reversal API.
    const isReversal = isReversalFact(fact);
    if (isReversal) {
      const originalId = relatedFactIdOf(fact);
      const original = originalId ? directlyAttributedById.get(originalId) : undefined;
      if (original && isReversalFact(original)) {
        factError = [
          factError,
          "GROSS_PROFIT reversal chain has a reversal as its source; controlled finance review is required",
        ].filter(Boolean).join("; ");
        continue;
      }
      if (original && factTypeOf(original) === "GROSS_PROFIT") {
        if (postingStatus === "DRAFT") {
          draftExcluded += 1;
          continue;
        }
        if (
          postingStatus !== "POSTED" ||
          fact.qualityStatus !== "VALID" ||
          postingStatusOf(original) !== "POSTED" ||
          original.qualityStatus !== "VALID" ||
          !fact.orderId?.trim() ||
          !original.orderId?.trim() ||
          fact.orderId.trim() !== original.orderId.trim() ||
          fact.currency.trim().toUpperCase() !== original.currency.trim().toUpperCase()
        ) {
          factError = [
            factError,
            "GROSS_PROFIT reversal " + (fact.id ?? "unknown") + " has invalid status, quality, order or currency linkage",
          ].filter(Boolean).join("; ");
          continue;
        }
        try {
          const originalAmount = amountToMicros(original.amount);
          const reversalAmount = amountToMicros(fact.amount);
          if (reversalAmount !== -originalAmount) {
            factError = [
              factError,
              "GROSS_PROFIT reversal " + (fact.id ?? "unknown") + " does not exactly negate source fact " + originalId,
            ].filter(Boolean).join("; ");
            continue;
          }
          const orderId = fact.orderId.trim();
          postedGrossProfitByOrder.set(
            orderId,
            (postedGrossProfitByOrder.get(orderId) ?? 0n) + reversalAmount,
          );
        } catch (error) {
          factError = (error as Error).message;
        }
        continue;
      }
    }

    // REVENUE/COST/REFUND and reversals of those fact types are bridge items;
    // they are disclosed separately and never summed into gross profit.
    const summary = bridgeByType[type] ?? {
      count: 0,
      postedCount: 0,
      draftCount: 0,
      qualityRejectedCount: 0,
      totalMicros: "0",
    };
    summary.count += 1;
    if (postingStatus === "DRAFT") {
      summary.draftCount += 1;
    } else if (postingStatus === "POSTED") {
      if (fact.qualityStatus !== "VALID") {
        summary.qualityRejectedCount += 1;
      } else {
        summary.postedCount += 1;
        try {
          summary.totalMicros = String(
            BigInt(summary.totalMicros) + amountToMicros(fact.amount),
          );
        } catch (error) {
          factError = (error as Error).message;
        }
      }
    }
    bridgeByType[type] = summary;
  }
  if (postedGrossProfitByOrder.size === 0 && !factError) {
    factError = "no POSTED GROSS_PROFIT financial facts matched this cycle; REVENUE is a bridge item, not a gross-profit substitute";
  }

  // Use all non-reversed FORMAL runs. Any non-finalised FORMAL run blocks the
  // pilot; selecting an older approved run must not hide a newer pending run.
  const formalRuns = input.benchmarkRuns.filter(
    (run) => run.mode === "FORMAL" && run.status !== "REVERSED",
  );
  if (formalRuns.length === 0) {
    runError = "no FORMAL calculation runs for this cycle";
  }
  const unfinalisedRuns = formalRuns.filter(
    (run) => run.status !== "APPROVED" && run.status !== "LOCKED",
  );
  if (unfinalisedRuns.length > 0) {
    runError = `${unfinalisedRuns.length} FORMAL run(s) are not APPROVED/LOCKED: ${[
      ...new Set(unfinalisedRuns.map((run) => run.status || "UNKNOWN")),
    ].join(", ")}`;
  }
  if (formalRuns.some((run) => !run.orderId?.trim())) {
    runError = "FORMAL calculation runs are missing orderId in their input snapshots";
  }
  const sortAt = (run: PilotRunInput) =>
    run.lockedAt ?? run.calculatedAt ?? run.createdAt;
  if (
    formalRuns.some((run) => {
      const value = sortAt(run);
      return !value || Number.isNaN(Date.parse(value));
    })
  ) {
    runError = "FORMAL calculation runs contain a missing or invalid timestamp";
  }

  // Sort oldest-to-newest; map overwrite leaves the latest run for each order.
  const sortedRuns = [...formalRuns].sort(
    (left, right) =>
      sortAt(left).localeCompare(sortAt(right)) || left.id.localeCompare(right.id),
  );
  const latestRunByOrder = new Map<string, PilotRunInput>();
  for (const run of sortedRuns) {
    if (run.orderId?.trim()) latestRunByOrder.set(run.orderId.trim(), run);
  }

  const runCurrencies = new Set<string>();
  const runMicrosByOrder = new Map<string, bigint>();
  for (const [orderId, run] of latestRunByOrder) {
    const currency = run.currency?.trim().toUpperCase() ?? "";
    if (!currency) runError = `FORMAL run for order ${orderId} has no currency`;
    else runCurrencies.add(currency);
    if (typeof run.orderGrossProfit !== "string") {
      runError = `FORMAL run for order ${orderId} has no grossProfit in its input snapshot`;
      continue;
    }
    try {
      runMicrosByOrder.set(orderId, amountToMicros(run.orderGrossProfit));
    } catch (error) {
      runError = (error as Error).message;
    }
  }
  if (runCurrencies.size > 1) {
    runError = `mixed FORMAL run currencies: ${[...runCurrencies].join("/")}`;
  }
  if (
    factCurrencies.size === 1 &&
    runCurrencies.size === 1 &&
    !factCurrencies.has([...runCurrencies][0]!)
  ) {
    runError = `financial facts currency ${[...factCurrencies].join("/")} does not match run currency ${[...runCurrencies].join("/")}`;
  }

  const factOrderIds = new Set(postedGrossProfitByOrder.keys());
  const runOrderIds = new Set(runMicrosByOrder.keys());
  const missingRunOrders = [...factOrderIds].filter((orderId) => !runOrderIds.has(orderId)).sort();
  const missingFactOrders = [...runOrderIds].filter((orderId) => !factOrderIds.has(orderId)).sort();
  if (missingRunOrders.length > 0) {
    runError = [
      runError,
      `no eligible FORMAL calculation run for financial order(s): ${missingRunOrders.join(", ")}`,
    ].filter(Boolean).join("; ");
  }
  if (missingFactOrders.length > 0) {
    factError = [
      factError,
      `no POSTED GROSS_PROFIT financial fact for calculation order(s): ${missingFactOrders.join(", ")}`,
    ].filter(Boolean).join("; ");
  }

  const byOrder: Array<{
    orderId: string;
    declaredMicros: string;
    runMicros: string;
    deltaMicros: string;
    verdict: PilotVerdict;
  }> = [];
  const allOrderIds = [...new Set([...factOrderIds, ...runOrderIds])].sort();
  for (const orderId of allOrderIds) {
    const declared = postedGrossProfitByOrder.get(orderId) ?? 0n;
    const run = runMicrosByOrder.get(orderId) ?? 0n;
    const delta = declared - run;
    declaredMicros += declared;
    runMicros += run;
    byOrder.push({
      orderId,
      declaredMicros: declared.toString(),
      runMicros: run.toString(),
      deltaMicros: delta.toString(),
      verdict:
        factOrderIds.has(orderId) && runOrderIds.has(orderId) && delta === 0n
          ? "PASS"
          : "FAIL",
    });
  }
  const deltaMicros = declaredMicros - runMicros;
  const financialDetail = [factError, runError].filter(Boolean).join("; ") ||
    (deltaMicros === 0n && byOrder.every((entry) => entry.verdict === "PASS")
      ? "POSTED GROSS_PROFIT facts match the latest FORMAL run per order; REVENUE is disclosed as a bridge item"
      : `per-order GROSS_PROFIT variance: ${byOrder.filter((entry) => entry.verdict !== "PASS").map((entry) => `${entry.orderId}=${entry.deltaMicros}`).join(", ")}`);
  const financialVerdict: PilotVerdict =
    factError || runError
      ? "FAIL"
      : deltaMicros === 0n && byOrder.every((entry) => entry.verdict === "PASS")
        ? "PASS"
        : "FAIL";

  // 2) 证据覆盖（按角色分层）。
  const wpById = new Map(input.workPackages.map((wp) => [wp.id, wp]));
  // NP-016：证据必须归属到具体 claim——claim.evidenceRefs，或证据载荷里
  // 显式 claimId。工作包里任意一条证据不再覆盖全体成员的申报。
  // Quality is also enforced: STALE/CONFLICTED/UNVERIFIED/MISSING/INVALID
  // evidence must not inflate the coverage or supplement metrics.
  const validEvidence = input.evidence.filter(
    (node) => node.qualityStatus === "VALID",
  );
  const evidenceClaimIds = new Map<string, string>();
  for (const node of validEvidence) {
    const claimId = node.payload?.claimId;
    if (typeof claimId === "string" && claimId.length > 0) {
      evidenceClaimIds.set(node.id, claimId);
    }
  }
  const evidenceById = new Map(validEvidence.map((node) => [node.id, node]));
  const roleByPerson = (personId: string, wpId: string): string => {
    const wp = wpById.get(wpId);
    const member = wp?.members.find((entry) => entry.personId === personId);
    return member?.responsibilityCode ?? "UNKNOWN";
  };
  const coveredByRole: Record<string, { covered: number; total: number }> = {};
  let coveredTotal = 0;
  for (const claim of inCycle) {
    const covered =
      claim.evidenceRefs.some((evidenceId) => evidenceById.has(evidenceId)) ||
      [...evidenceClaimIds.values()].some((claimId) => claimId === claim.id);
    const role = roleByPerson(claim.claimantPersonId, claim.workPackageId);
    coveredByRole[role] = coveredByRole[role] ?? { covered: 0, total: 0 };
    coveredByRole[role].total += 1;
    if (covered) {
      coveredByRole[role].covered += 1;
      coveredTotal += 1;
    }
  }
  const rate = (covered: number, total: number): number | null =>
    total === 0 ? null : Math.round((covered / total) * 10_000) / 10_000;
  const byRole: PilotMetricsReport["evidenceCoverage"]["byRole"] = {};
  const roleVerdicts: PilotVerdict[] = [];
  for (const [role, stats] of Object.entries(coveredByRole)) {
    const roleRate = rate(stats.covered, stats.total);
    // 角色样本 <3 时统计不显著：标 N/A 不参与门禁。
    const verdict: PilotVerdict =
      stats.total < 3 || roleRate === null
        ? "N/A"
        : roleRate >= EVIDENCE_TARGET
          ? "PASS"
          : "FAIL";
    byRole[role] = { ...stats, rate: roleRate, verdict };
    roleVerdicts.push(verdict);
  }
  const overallRate = rate(coveredTotal, inCycle.length);
  const overallVerdict: PilotVerdict =
    overallRate === null
      ? "N/A"
      : roleVerdicts.includes("FAIL") || overallRate < EVIDENCE_TARGET
        ? "FAIL"
        : "PASS";

  // 3) 补证时长：申报提交 → 该 WP 首份证据登记。
  const supplementSamples: number[] = [];
  for (const claim of inCycle) {
    if (!claim.submittedAt) continue;
    const submittedMs = Date.parse(claim.submittedAt);
    // NP-017：只统计 claim 实际引用的证据（其它工作包证据不算补证）。
    const referencedById = new Map<string, PilotEvidenceInput>();
    for (const evidenceId of claim.evidenceRefs) {
      const node = evidenceById.get(evidenceId);
      if (node) referencedById.set(node.id, node);
    }
    // A valid evidence node may also be explicitly linked by payload.claimId
    // even when the claim's evidenceRefs array has not yet been backfilled.
    for (const node of validEvidence) {
      if (node.payload?.claimId === claim.id) referencedById.set(node.id, node);
    }
    const referencedEvidence = [...referencedById.values()]
      .filter((node) => Number.isFinite(Date.parse(node.createdAt)));
    const submittedEvidenceTimes = referencedEvidence
      .map((node) => Date.parse(node.createdAt))
      .filter((createdMs) => createdMs >= submittedMs);
    if (submittedEvidenceTimes.length > 0) {
      supplementSamples.push(
        Math.round((Math.min(...submittedEvidenceTimes) - submittedMs) / 60_000),
      );
    } else if (referencedEvidence.some((node) => Date.parse(node.createdAt) < submittedMs)) {
      // Evidence already valid at claim submission means no supplement was
      // required; this is a zero-minute completion, not an unmeasurable case.
      supplementSamples.push(0);
    }
  }
  const supplementMedian = median(supplementSamples);
  const supplementVerdict: PilotVerdict =
    supplementMedian === null
      ? "N/A"
      : supplementMedian <= SUPPLEMENT_MAX_MINUTES
        ? "PASS"
        : "FAIL";

  // 4) 经理复核：必须覆盖完整的审核结果集，不能只对已批准的决定算中位数。
  const cycleDrafts = input.drafts.filter(
    (draft) => draft.cycleId === input.cycle.id,
  );
  const pendingDrafts = cycleDrafts.filter(
    (draft) => draft.status === "DRAFT" || draft.status === "SUBMITTED",
  ).length;
  const rejectedDrafts = cycleDrafts.filter(
    (draft) => draft.status === "REJECTED",
  );
  const reviewSamples: number[] = [];
  const usedDraftIds = new Set<string>();
  let unmeasurableReviews = 0;

  // Rejections are completed human reviews but intentionally have no
  // EvaluationDecision row. Use createdAt → updatedAt as a conservative
  // elapsed-time measure for those outcomes.
  for (const draft of rejectedDrafts) {
    const startedAt = Date.parse(draft.createdAt);
    const decidedAt = Date.parse(draft.updatedAt ?? "");
    if (
      !Number.isFinite(startedAt) ||
      !Number.isFinite(decidedAt) ||
      decidedAt < startedAt
    ) {
      unmeasurableReviews += 1;
      continue;
    }
    reviewSamples.push(Math.round((decidedAt - startedAt) / 60_000));
    usedDraftIds.add(draft.id);
  }

  const cycleDecisions = input.decisions.filter(
    (decision) =>
      decision.cycleId === input.cycle.id && decision.status !== "WITHDRAWN",
  );
  for (const decision of cycleDecisions) {
    const decidedAt = Date.parse(decision.createdAt);
    if (!Number.isFinite(decidedAt)) {
      unmeasurableReviews += 1;
      continue;
    }
    // Pair each approved/superseded decision with one distinct approved draft.
    // A single draft cannot satisfy multiple decision versions.
    const draftCandidates = cycleDrafts
      .filter(
        (draft) =>
          draft.personId === decision.personId &&
          !usedDraftIds.has(draft.id) &&
          (draft.status === undefined || draft.status === "APPROVED") &&
          Date.parse(draft.createdAt) <= decidedAt,
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const draft = draftCandidates[0];
    if (!draft) {
      unmeasurableReviews += 1;
      continue;
    }
    usedDraftIds.add(draft.id);

    const startedAt = decision.reviewStartedAt
      ? Date.parse(decision.reviewStartedAt)
      : Date.parse(draft.createdAt);
    if (!Number.isFinite(startedAt) || decidedAt < startedAt) {
      unmeasurableReviews += 1;
      continue;
    }
    reviewSamples.push(Math.round((decidedAt - startedAt) / 60_000));
  }

  // An APPROVED draft without a matching decision row is inconsistent data,
  // not a sample that may be silently omitted.
  for (const draft of cycleDrafts) {
    if (draft.status === "APPROVED" && !usedDraftIds.has(draft.id)) {
      unmeasurableReviews += 1;
    }
  }

  const reviewMedian = median(reviewSamples);
  const reviewVerdict: PilotVerdict =
    pendingDrafts > 0 || unmeasurableReviews > 0
      ? "FAIL"
      : reviewMedian === null
        ? "N/A"
        : reviewMedian <= REVIEW_MAX_MINUTES
          ? "PASS"
          : "FAIL";

  // 5) 争议率。
  // A real ATTRIBUTION AppealCase targets an AttributionDecision ID, which
  // must be joined back to its ContributionClaim. The claim itself is not
  // automatically moved to APPEALED by the independent appeal workflow.
  // Count each disputed claim once, even when more than one appeal record
  // exists; retain the raw appeal-case count for audit disclosure.
  const claimIdsInCycle = new Set(inCycle.map((claim) => claim.id));
  const claimIdByAttributionDecision = new Map(
    input.attributionDecisions.map((decision) => [decision.id, decision.claimId]),
  );
  const disputedClaimIds = new Set(
    inCycle.filter((claim) => claim.status === "APPEALED").map((claim) => claim.id),
  );
  let appealCases = 0;
  for (const appeal of input.appeals) {
    if (appeal.targetType !== "ATTRIBUTION") continue;
    const claimId = claimIdByAttributionDecision.get(appeal.targetId);
    if (!claimId || !claimIdsInCycle.has(claimId)) continue;
    appealCases += 1;
    disputedClaimIds.add(claimId);
  }
  const disputed = disputedClaimIds.size;
  const disputeRate = rate(disputed, inCycle.length);
  const disputeVerdict: PilotVerdict =
    disputeRate === null
      ? "N/A"
      : disputeRate < DISPUTE_MAX_RATE
        ? "PASS"
        : "FAIL";

  // N/A is not a successful acceptance result. A pilot cannot be GO when
  // financial, evidence coverage, supplement, review, or dispute evidence is
  // unmeasurable. Small-role N/A remains informational because only the
  // overall coverage verdict participates in this gate.
  const pass = [
    financialVerdict,
    overallVerdict,
    supplementVerdict,
    reviewVerdict,
    disputeVerdict,
  ].every((verdict) => verdict === "PASS");

  return {
    cycleId: input.cycle.id,
    financial: {
      declaredMicros: declaredMicros.toString(),
      runMicros: runMicros.toString(),
      deltaMicros: deltaMicros.toString(),
      verdict: financialVerdict,
      detail: financialDetail,
      bridgeByType,
      byOrder,
      draftExcluded,
    },
    evidenceCoverage: {
      overall: {
        covered: coveredTotal,
        total: inCycle.length,
        rate: overallRate,
        verdict: overallVerdict,
      },
      byRole,
      verdict: overallVerdict,
    },
    supplement: {
      samples: supplementSamples.length,
      medianMinutes: supplementMedian,
      verdict: supplementVerdict,
      note: "口径：claim.submittedAt → 首份有效引用证据；证据在提交前已存在计 0 分钟，提交后补齐则计实际等待；没有有效证据不生成样本。",
    },
    review: {
      samples: reviewSamples.length,
      pendingDrafts,
      rejectedDrafts: rejectedDrafts.length,
      unmeasurableReviews,
      medianMinutes: reviewMedian,
      verdict: reviewVerdict,
      note: "DRAFT/SUBMITTED 残留直接 FAIL；已批准/被后续版本替代的决定优先按服务端 JEV HUMAN judgment.createdAt→决定时间计时（历史缺字段时回退草稿 createdAt）；REJECTED 草稿按 createdAt→updatedAt 计时；无法配对或时间无效直接 FAIL。",
    },
    dispute: {
      disputed,
      appealCases,
      total: inCycle.length,
      rate: disputeRate,
      verdict: disputeVerdict,
    },
    pass,
  };
}
