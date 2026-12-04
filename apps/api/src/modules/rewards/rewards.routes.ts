/**
 * 激励发放域路由（NPV2-011 第九片）：
 * 股权授予台账/修正/归属/行权 + 悬赏全生命周期。
 * 行为与拆分前等价。
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import type {
  IncentivePort,
  TenantPort,
} from "../../store-ports.js";
import type { IncentiveStore } from "../../store-interface.js";
import {
  acceptBountySchema,
  adjustEquityGrantSchema,
  approveEquityExerciseSchema,
  claimBountySchema,
  createBountySchema,
  createEquityExerciseSchema,
  createEquityExerciseDeliveryEvidenceSchema,
  settleEquityExerciseSchema,
  createEquityGrantSchema,
  submitBountySchema,
} from "@anari/contracts";
import { ForbiddenError } from "@anari/auth";
import { NotFoundError } from "../../store.js";
import type { EquityArtifactVerifier } from "../../equity-artifact-verifier.js";
import { EquityArtifactVerificationError, computeEquityArtifactAttestationHmac, isEquityArtifactRefScopedToExercise } from "../../equity-artifact-verifier.js";

/** 与 app.ts 中的 BadRequestError 同语义（协议层 400）。 */
class BadRequestError extends Error {
  readonly statusCode = 400;
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
import {
  data,
  idOf,
  isPlatformAdmin,
  isPrivileged,
  ownPersonId,
  parse,
  requireRoles,
  tenantOf,
  requireActor,
  requireActorRequired,
  requireTenantModule,
  withSettlementGoExecution,
  SettlementGoRequiredError,
} from "../../http-helpers.js";

export function registerRewardsRoutes(deps: {
  platformStore: IncentivePort & TenantPort;
  storeFor: (request: FastifyRequest) => IncentiveStore;
  countEvent: (event: string) => void;
  equityArtifactVerifier?: EquityArtifactVerifier;
  equityArtifactAttestationKey?: string;
}): FastifyPluginAsync {
  const { platformStore, storeFor, countEvent, equityArtifactVerifier, equityArtifactAttestationKey } = deps;
  return async (app: FastifyInstance) => {
    // AUD-017/D-04：股权为扩展域——子插件级 FeatureGuard 只罩股权路由，
    // 悬赏任务（P0 制度域）不受影响。
    await app.register(async (equity) => {
      equity.addHook("preHandler", async (request) => {
        await requireTenantModule(request, platformStore, "EQUITY");
      });
  equity.post("/api/v1/equity-grants", async (request, reply) => {
    requireRoles(request, "admin");
    const body = parse(createEquityGrantSchema, request.body);
    return reply.status(201).send(
      data(
        await platformStore.createEquityGrant({
          tenantId: tenantOf(request),
          personId: body.personId,
          legalEntityRef: body.legalEntityRef,
          grantCode: body.grantCode,
          grantType: body.grantType,
          totalUnits: body.totalUnits,
          strikePrice: body.strikePrice,
          currency: body.currency,
          grantDate: body.grantDate,
          vestingStart: body.vestingStart,
          cliffMonths: body.cliffMonths ?? 0,
          vestingMonths: body.vestingMonths,
        }),
        request,
      ),
    );
  });

  equity.get("/api/v1/equity-grants", async (request) => {
    const query = request.query as { personId?: string };
    const own = ownPersonId(request);
    if (!isPrivileged(request)) {
      if (!own) throw new ForbiddenError("员工身份缺失，无法查看本人授予");
      return data(
        (await platformStore.listEquityGrants(tenantOf(request), own)).filter(
          (grant) => grant.personId === own,
        ),
        request,
      );
    }
    return data(
      await platformStore.listEquityGrants(
        tenantOf(request),
        query.personId,
      ),
      request,
    );
  });

  equity.get("/api/v1/equity-grants/:id", async (request) => {
    const grant = await platformStore.getEquityGrant(
      tenantOf(request),
      idOf(request),
    );
    if (!isPrivileged(request) && grant.personId !== ownPersonId(request)) {
      throw new ForbiddenError("只能查看本人的授予");
    }
    return data(grant, request);
  });

  // 人工修正入口：自动配股计算完成后，允许管理员在台账锁定前修正数量/价格/归属参数。
  equity.post("/api/v1/equity-grants/:id/adjust", async (request) => {
    requireRoles(request, "admin");
    const body = parse(adjustEquityGrantSchema, request.body);
    const grant = await platformStore.updateEquityGrant({
      tenantId: tenantOf(request),
      grantId: idOf(request),
      patch: {
        totalUnits: body.totalUnits,
        strikePrice: body.strikePrice,
        grantDate: body.grantDate,
        vestingStart: body.vestingStart,
        cliffMonths: body.cliffMonths,
        vestingMonths: body.vestingMonths,
      },
      reason: body.reason,
      actorPersonId: ownPersonId(request),
    });
    try {
      await storeFor(request).recordAuditEvent({
        actorType: "USER",
        actorId: ownPersonId(request) ?? request.authContext?.userId,
        action: "EQUITY_GRANT_ADJUSTED",
        objectType: "EQUITY_GRANT",
        objectId: grant.id,
        reason: body.reason,
      });
    } catch {
      /* audit is best-effort for legacy stores */
    }
    countEvent("equity_grant_adjusted");
    return data(grant, request);
  });

  equity.get("/api/v1/equity-grants/:id/vesting", async (request) => {
    if (!isPrivileged(request)) {
      const grant = await platformStore.getEquityGrant(
        tenantOf(request),
        idOf(request),
      );
      if (grant.personId !== ownPersonId(request)) {
        throw new ForbiddenError("只能查看本人的归属进度");
      }
    }
    const query = request.query as { asOf?: string };
    let asOf: string | undefined;
    if (query.asOf !== undefined) {
      const parsed = Date.parse(query.asOf);
      if (!Number.isFinite(parsed)) {
        throw new BadRequestError(
          "INVALID_AS_OF",
          "asOf 必须是有效日期（ISO 8601）",
        );
      }
      asOf = new Date(parsed).toISOString();
    }
    return data(
      await platformStore.getEquityVesting(
        tenantOf(request),
        idOf(request),
        asOf,
      ),
      request,
    );
  });

  equity.post("/api/v1/equity-grants/:id/exercises", async (request, reply) => {
    const body = parse(createEquityExerciseSchema, request.body);
    if (!isPrivileged(request)) {
      const own = ownPersonId(request);
      if (!own || requireActor(request, body.requestedBy, "request") !== own) {
        throw new ForbiddenError("员工只能为本人发起行权");
      }
    }
    return reply.status(201).send(
      data(
        await platformStore.createEquityExercise({
          tenantId: tenantOf(request),
          grantId: idOf(request),
          units: body.units,
          requestedBy: requireActorRequired(request, body.requestedBy, "request"),
        }),
        request,
      ),
    );
  });

  equity.get("/api/v1/equity-exercises", async (request) => {
    requireRoles(request, "manager", "finance");
    const query = request.query as { grantId?: string };
    return data(
      await platformStore.listEquityExercises(
        tenantOf(request),
        query.grantId,
      ),
      request,
    );
  });

  equity.post("/api/v1/equity-exercises/:id/approve", async (request) => {
    requireRoles(request, "admin");
    const body = parse(approveEquityExerciseSchema, request.body);
    return data(
      await platformStore.approveEquityExercise({
        tenantId: tenantOf(request),
        exerciseId: idOf(request),
        approvedBy: requireActorRequired(request, body.approvedBy, "approve"),
      }),
      request,
    );
  });

  equity.get("/api/v1/equity-exercises/:id/delivery-evidence", async (request) => {
    requireRoles(request, "finance", "legal", "admin");
    const evidence = await platformStore.getEquityExerciseDeliveryEvidence(
      tenantOf(request),
      idOf(request),
    );
    if (!evidence) throw new NotFoundError("EquityExerciseDeliveryEvidence");
    return data(evidence, request);
  });

  equity.post("/api/v1/equity-exercises/:id/delivery-evidence", async (request, reply) => {
    requireRoles(request, "legal", "admin");
    const body = parse(createEquityExerciseDeliveryEvidenceSchema, request.body);
    if (!equityArtifactVerifier) throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_VERIFIER_NOT_CONFIGURED", "controlled equity artifact verification is not configured", 503);
    if (!equityArtifactAttestationKey) throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_ATTESTATION_KEY_MISSING", "equity artifact attestation signing key is not configured", 503);
    const tenantId = tenantOf(request);
    const exerciseId = idOf(request);
    const verifiedBy = requireActorRequired(request, body.verifiedBy, "verify delivery");
    const exercise = await platformStore.getEquityExercise(tenantId, exerciseId);
    const grant = await platformStore.getEquityGrant(tenantId, exercise.grantId);
    const legalEntityRef = grant.legalEntityRef?.trim();
    if (!legalEntityRef) throw new EquityArtifactVerificationError("EQUITY_EXERCISE_LEGAL_ENTITY_REQUIRED", "equity grant has no bound legal entity", 409);
    if (!isEquityArtifactRefScopedToExercise(body.artifactRef, tenantId, exerciseId)) {
      throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_REFERENCE_SCOPE_MISMATCH", "artifactRef must be under this tenant and exercise", 403);
    }
    const verifiedArtifact = await equityArtifactVerifier.verify({ artifactRef: body.artifactRef, expectedSha256: body.artifactSha256 });
    const attestationFields = {
      tenantId, exerciseId, personId: exercise.personId, units: exercise.units, legalEntityRef,
      registrySystem: body.registrySystem, registryReference: body.registryReference, artifactRef: body.artifactRef,
      artifactSha256: verifiedArtifact.sha256, artifactVersion: verifiedArtifact.objectVersion,
      artifactSizeBytes: verifiedArtifact.sizeBytes, artifactVerifiedAt: verifiedArtifact.verifiedAt,
      artifactVerificationMethod: verifiedArtifact.method, issuedAt: body.issuedAt, verifiedBy,
    } as const;
    const artifactAttestationHmac = computeEquityArtifactAttestationHmac(equityArtifactAttestationKey, attestationFields);
    const evidence = await platformStore.createEquityExerciseDeliveryEvidence({
      tenantId,
      exerciseId,
      units: body.units,
      registrySystem: body.registrySystem,
      registryReference: body.registryReference,
      artifactRef: body.artifactRef,
      artifactSha256: verifiedArtifact.sha256,
      artifactVersion: verifiedArtifact.objectVersion,
      artifactSizeBytes: verifiedArtifact.sizeBytes,
      artifactVerifiedAt: verifiedArtifact.verifiedAt,
      artifactVerificationMethod: verifiedArtifact.method,
      artifactAttestationHmac,
      issuedAt: body.issuedAt,
      verifiedBy,
    });
    return reply.status(201).send(data(evidence, request));
  });

  equity.post("/api/v1/equity-exercises/:id/settle", async (request) => {
    requireRoles(request, "finance");
    const body = parse(settleEquityExerciseSchema, request.body);
    const settledBy = requireActorRequired(request, body.settledBy, "settle");
    const tenantId = tenantOf(request);
    let approvedCurrency: string | undefined;
    let approvedLegalEntityRef: string | undefined;
    return data(
      await withSettlementGoExecution(
        request,
        platformStore,
        "EQUITY_EXERCISE",
        () =>
          platformStore.settleEquityExercise({
            tenantId,
            exerciseId: idOf(request),
            expectedCurrency: approvedCurrency!,
            expectedLegalEntityRef: approvedLegalEntityRef!,
            settledBy,
          }),
        async () => {
          const exercise = await platformStore.getEquityExercise(
            tenantId,
            idOf(request),
          );
          const grant = await platformStore.getEquityGrant(
            tenantId,
            exercise.grantId,
          );
          const legalEntityRef = grant.legalEntityRef?.trim();
          // Historical grants without a persisted legal entity remain NO-GO.
          if (!legalEntityRef) throw new SettlementGoRequiredError();
          approvedCurrency = exercise.currency;
          approvedLegalEntityRef = legalEntityRef;
          return {
            currency: exercise.currency,
            legalEntityRefs: [legalEntityRef],
          };
        },
      ),
      request,
    );
  });
    });

    app.post("/api/v1/bounties", async (request, reply) => {
      requireRoles(request, "manager", "finance");
      const body = parse(createBountySchema, request.body);
      return reply.status(201).send(
        data(
          await platformStore.createBounty({
            tenantId: tenantOf(request),
            title: body.title,
            description: body.description,
            rewardAmount: body.rewardAmount,
            currency: body.currency,
            legalEntityRef: body.legalEntityRef,
            createdBy: requireActorRequired(request, body.createdBy, "create"),
            dueAt: body.dueAt,
          }),
          request,
        ),
      );
    });

    app.get("/api/v1/bounties", async (request) => {
      // 员工可浏览悬赏列表（只读）；写操作在各自路由校验。
      const query = request.query as {
        status?: "OPEN" | "CLAIMED" | "SUBMITTED" | "ACCEPTED" | "CANCELLED";
      };
      return data(
        await platformStore.listBounties(tenantOf(request), query.status),
        request,
      );
    });

    app.get("/api/v1/bounties/:id", async (request) => {
      requireRoles(request, "manager", "finance");
      return data(
        await platformStore.getBounty(tenantOf(request), idOf(request)),
        request,
      );
    });

    app.post("/api/v1/bounties/:id/claim", async (request) => {
      const body = parse(claimBountySchema, request.body);
      // 管理员/经理可代登记；员工只能认领给本人（悬赏自助）。
      if (!isPrivileged(request)) {
        const own = ownPersonId(request);
        if (!own || body.personId !== own) {
          throw new ForbiddenError("员工只能为本人认领悬赏");
        }
      }
      return data(
        await platformStore.claimBounty({
          tenantId: tenantOf(request),
          bountyId: idOf(request),
          personId: body.personId,
        }),
        request,
      );
    });

    app.post("/api/v1/bounties/:id/submit", async (request) => {
      const body = parse(submitBountySchema, request.body);
      if (!isPrivileged(request)) {
        const own = ownPersonId(request);
        if (!own || body.personId !== own) {
          throw new ForbiddenError("员工只能提交本人的成果");
        }
      }
      return data(
        await platformStore.submitBounty({
          tenantId: tenantOf(request),
          bountyId: idOf(request),
          personId: body.personId,
          submissionRef: body.submissionRef,
        }),
        request,
      );
    });

    app.post("/api/v1/bounties/:id/accept", async (request) => {
      requireRoles(request, "manager", "finance");
      const body = parse(acceptBountySchema, request.body);
      // A payment reference records a real disbursement. Resolve the
      // persisted source legal entity under the GO execution lock.
      // NPV2-003：验收人必须是会话主体（平台管理员除外）。
      const bountyOwn = ownPersonId(request);
      if (bountyOwn && !isPlatformAdmin(request) && body.reviewerPersonId !== bountyOwn) {
        throw new ForbiddenError(
          "bounty acceptance must use the authenticated identity",
        );
      }
      const accept = () => platformStore.acceptBounty({
        tenantId: tenantOf(request),
        bountyId: idOf(request),
        reviewerPersonId: body.reviewerPersonId,
        paymentRef: body.paymentRef,
      });
      if (body.paymentRef) {
        return withSettlementGoExecution(
          request,
          platformStore,
          "BOUNTY",
          async () => data(await accept(), request),
          async () => {
            const bounty = await platformStore.getBounty(tenantOf(request), idOf(request));
            const legalEntityRef = bounty.legalEntityRef?.trim();
            // Legacy unbound bounties remain NO-GO until explicitly remediated.
            if (!legalEntityRef) throw new SettlementGoRequiredError();
            return { currency: bounty.currency, legalEntityRefs: [legalEntityRef] };
          },
        );
      }
      return data(await accept(), request);
    });

    app.post("/api/v1/bounties/:id/cancel", async (request) => {
      requireRoles(request, "admin");
      return data(
        await platformStore.cancelBounty({
          tenantId: tenantOf(request),
          bountyId: idOf(request),
        }),
        request,
      );
    });

  };
}
