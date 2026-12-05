import { canonicalJson, sha256 } from "@anari/policy-dsl";

type DateValue = Date | string;

export interface SettlementGoHistoryDecisionRow {
  id: string; tenant_id: string; version: number | string; status: string;
  pilot_acceptance_run_id: string; cycle_id: string; report_hash: string;
  source_snapshot_hash: string; evidence_manifest_hash: string;
  legal_entity_refs: string[]; currencies: string[]; payout_scopes: string[];
  effective_from: DateValue; expires_at: DateValue; requested_by: string;
  requested_at: DateValue; finance_approved_by: string | null;
  management_approved_by: string | null; legal_approved_by: string | null;
  rejected_by: string | null; rejected_stage: string | null;
  rejection_reason: string | null; revoked_by: string | null;
  revoke_reason: string | null; created_at: DateValue;
}

export interface SettlementGoHistoryEventRow {
  tenant_id: string; decision_id: string; sequence: number | string;
  event_type: string; actor_person_id: string; actor_role: string;
  payload: Record<string, unknown>; previous_hash: string | null;
  event_hash: string; created_at: DateValue;
}

function iso(value: DateValue): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error("SETTLEMENT_GO_HISTORY_INVALID_TIMESTAMP");
  return date.toISOString();
}
function fail(decisionId: string, reason: string): never {
  throw new Error(`SETTLEMENT_GO_HISTORY_PREFLIGHT_FAILED decision=${decisionId} reason=${reason}`);
}
function expectedEventTypes(decision: SettlementGoHistoryDecisionRow): string[] {
  switch (decision.status) {
    case "REQUESTED": return ["REQUESTED"];
    case "FINANCE_APPROVED": return ["REQUESTED", "FINANCE_APPROVED"];
    case "MANAGEMENT_APPROVED": return ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED"];
    case "APPROVED": return ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED", "LEGAL_APPROVED"];
    case "REJECTED":
      if (decision.rejected_stage === "FINANCE") return ["REQUESTED", "REJECTED"];
      if (decision.rejected_stage === "MANAGEMENT") return ["REQUESTED", "FINANCE_APPROVED", "REJECTED"];
      if (decision.rejected_stage === "LEGAL") return ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED", "REJECTED"];
      return fail(decision.id, "REJECTED_STAGE_INVALID");
    case "REVOKED": return ["REQUESTED", "FINANCE_APPROVED", "MANAGEMENT_APPROVED", "LEGAL_APPROVED", "REVOKED"];
    default: return fail(decision.id, "DECISION_STATUS_UNSUPPORTED");
  }
}
function equal(decisionId: string, actual: unknown, expected: unknown, reason: string): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) fail(decisionId, reason);
}
function verifyDecisionHistory(decision: SettlementGoHistoryDecisionRow, events: SettlementGoHistoryEventRow[]): void {
  const version = Number(decision.version);
  const types = expectedEventTypes(decision);
  if (!Number.isSafeInteger(version) || version !== types.length || events.length !== version) {
    fail(decision.id, "DECISION_VERSION_EVENT_COUNT_MISMATCH");
  }

  let previousHash: string | undefined;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const sequence = Number(event.sequence);
    const prior = event.previous_hash ? String(event.previous_hash).trim() : undefined;
    const eventHash = String(event.event_hash).trim().toLowerCase();
    if (sequence !== index + 1) fail(decision.id, "EVENT_SEQUENCE_GAP");
    if (event.tenant_id !== decision.tenant_id || event.decision_id !== decision.id) fail(decision.id, "EVENT_SCOPE_MISMATCH");
    if (prior !== previousHash) fail(decision.id, "EVENT_PREVIOUS_HASH_MISMATCH");
    if (event.event_type !== types[index]) fail(decision.id, "EVENT_TYPE_STATE_MISMATCH");

    const core = {
      tenantId: event.tenant_id,
      decisionId: event.decision_id,
      sequence,
      eventType: event.event_type,
      actorPersonId: event.actor_person_id,
      actorRole: event.actor_role,
      payload: event.payload ?? {},
      previousHash: prior,
      createdAt: iso(event.created_at),
    };
    const calculated = sha256(core).replace(/^sha256:/, "");
    if (!/^[a-f0-9]{64}$/.test(eventHash) || calculated !== eventHash) fail(decision.id, "EVENT_HASH_INVALID");
    previousHash = eventHash;
  }

  const requested = events[0]!;
  equal(decision.id, requested.actor_person_id, decision.requested_by, "REQUEST_ACTOR_MISMATCH");
  equal(decision.id, requested.actor_role, "TENANT_ADMIN", "REQUEST_ROLE_MISMATCH");
  equal(decision.id, requested.payload, {
    pilotAcceptanceRunId: decision.pilot_acceptance_run_id,
    cycleId: decision.cycle_id,
    reportHash: String(decision.report_hash).trim(),
    sourceSnapshotHash: String(decision.source_snapshot_hash).trim(),
    evidenceManifestHash: String(decision.evidence_manifest_hash).trim(),
    legalEntityRefs: decision.legal_entity_refs,
    currencies: decision.currencies,
    payoutScopes: decision.payout_scopes,
    effectiveFrom: iso(decision.effective_from),
    expiresAt: iso(decision.expires_at),
    requestedAt: iso(decision.requested_at),
    createdAt: iso(decision.created_at),
  }, "REQUEST_SNAPSHOT_MISMATCH");

  const approvals = [
    { stage: "FINANCE", eventType: "FINANCE_APPROVED", actor: decision.finance_approved_by, status: "FINANCE_APPROVED" },
    { stage: "MANAGEMENT", eventType: "MANAGEMENT_APPROVED", actor: decision.management_approved_by, status: "MANAGEMENT_APPROVED" },
    { stage: "LEGAL", eventType: "LEGAL_APPROVED", actor: decision.legal_approved_by, status: "APPROVED" },
  ];
  let approvalIndex = 1;
  for (const approval of approvals) {
    if (types[approvalIndex] !== approval.eventType) break;
    const event = events[approvalIndex]!;
    equal(decision.id, event.actor_person_id, approval.actor, `${approval.stage}_ACTOR_MISMATCH`);
    equal(decision.id, event.actor_role, approval.stage, `${approval.stage}_ROLE_MISMATCH`);
    equal(decision.id, event.payload, {
      stage: approval.stage, status: approval.status, version: approvalIndex + 1,
    }, `${approval.stage}_PAYLOAD_MISMATCH`);
    approvalIndex += 1;
  }

  if (decision.status === "REJECTED") {
    const event = events.at(-1)!;
    equal(decision.id, event.actor_person_id, decision.rejected_by, "REJECTION_ACTOR_MISMATCH");
    equal(decision.id, event.actor_role, decision.rejected_stage, "REJECTION_ROLE_MISMATCH");
    equal(decision.id, event.payload, {
      stage: decision.rejected_stage, reason: decision.rejection_reason, version,
    }, "REJECTION_PAYLOAD_MISMATCH");
  } else if (decision.status === "REVOKED") {
    const event = events.at(-1)!;
    equal(decision.id, event.actor_person_id, decision.revoked_by, "REVOCATION_ACTOR_MISMATCH");
    equal(decision.id, event.actor_role, "ADMIN", "REVOCATION_ROLE_MISMATCH");
    equal(decision.id, event.payload, {
      reason: decision.revoke_reason, version,
    }, "REVOCATION_PAYLOAD_MISMATCH");
  }
}

/** Validate legacy D-07 history before migration 142 gives it a DBA HMAC. */
export function assertSettlementGoHistoryIntegrity(
  decisions: SettlementGoHistoryDecisionRow[],
  events: SettlementGoHistoryEventRow[],
): void {
  const groups = new Map<string, SettlementGoHistoryEventRow[]>();
  for (const decision of decisions) groups.set(`${decision.tenant_id}:${decision.id}`, []);
  for (const event of events) {
    const key = `${event.tenant_id}:${event.decision_id}`;
    const group = groups.get(key);
    if (!group) fail(event.decision_id, "ORPHAN_EVENT");
    group.push(event);
  }
  for (const decision of decisions) {
    const key = `${decision.tenant_id}:${decision.id}`;
    const history = groups.get(key)!;
    history.sort((a, b) => Number(a.sequence) - Number(b.sequence));
    verifyDecisionHistory(decision, history);
  }
}
