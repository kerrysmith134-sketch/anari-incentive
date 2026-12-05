import { describe, expect, it } from "vitest";
import { sha256 } from "@anari/policy-dsl";
import {
  assertSettlementGoHistoryIntegrity,
  type SettlementGoHistoryDecisionRow,
  type SettlementGoHistoryEventRow,
} from "../settlement-go-history.js";

function fixture() {
  const decision: SettlementGoHistoryDecisionRow = {
    id: "00000000-0000-4000-8000-000000000002",
    tenant_id: "00000000-0000-4000-8000-000000000001",
    version: 1, status: "REQUESTED",
    pilot_acceptance_run_id: "00000000-0000-4000-8000-000000000003",
    cycle_id: "00000000-0000-4000-8000-000000000004",
    report_hash: "a".repeat(64), source_snapshot_hash: "b".repeat(64),
    evidence_manifest_hash: "c".repeat(64),
    legal_entity_refs: ["ANARI_CN"], currencies: ["CNY"],
    payout_scopes: ["INCENTIVE_AWARD"],
    effective_from: new Date("2026-12-01T00:00:00.000Z"),
    expires_at: new Date("2027-01-01T00:00:00.000Z"),
    requested_by: "00000000-0000-4000-8000-000000000005",
    requested_at: new Date("2026-12-01T00:00:00.000Z"),
    finance_approved_by: null, management_approved_by: null, legal_approved_by: null,
    rejected_by: null, rejected_stage: null, rejection_reason: null,
    revoked_by: null, revoke_reason: null,
    created_at: new Date("2026-12-01T00:00:00.000Z"),
  };
  const event: SettlementGoHistoryEventRow = {
    tenant_id: decision.tenant_id, decision_id: decision.id,
    sequence: 1, event_type: "REQUESTED",
    actor_person_id: decision.requested_by, actor_role: "TENANT_ADMIN",
    payload: {
      pilotAcceptanceRunId: decision.pilot_acceptance_run_id,
      cycleId: decision.cycle_id,
      reportHash: decision.report_hash,
      sourceSnapshotHash: decision.source_snapshot_hash,
      evidenceManifestHash: decision.evidence_manifest_hash,
      legalEntityRefs: decision.legal_entity_refs,
      currencies: decision.currencies,
      payoutScopes: decision.payout_scopes,
      effectiveFrom: decision.effective_from.toISOString(),
      expiresAt: decision.expires_at.toISOString(),
      requestedAt: decision.requested_at.toISOString(),
      createdAt: decision.created_at.toISOString(),
    },
    previous_hash: null, event_hash: "",
    created_at: new Date("2026-12-01T00:00:00.000Z"),
  };
  event.event_hash = sha256({
    tenantId: event.tenant_id, decisionId: event.decision_id,
    sequence: 1, eventType: event.event_type,
    actorPersonId: event.actor_person_id, actorRole: event.actor_role,
    payload: event.payload, previousHash: undefined,
    createdAt: event.created_at.toISOString(),
  }).replace(/^sha256:/, "");
  return { decision, event };
}

describe("settlement GO historical migration preflight", () => {
  it("accepts intact history", () => {
    const { decision, event } = fixture();
    expect(() => assertSettlementGoHistoryIntegrity([decision], [event])).not.toThrow();
  });
  it("rejects a stored payload whose hash no longer matches", () => {
    const { decision, event } = fixture();
    event.payload = { ...event.payload, legalEntityRefs: ["TAMPERED"] };
    expect(() => assertSettlementGoHistoryIntegrity([decision], [event])).toThrow(/EVENT_HASH_INVALID/);
  });
  it("rejects a validly rehashed event that diverges from its authorization snapshot", () => {
    const { decision, event } = fixture();
    event.payload = { ...event.payload, legalEntityRefs: ["TAMPERED"] };
    event.event_hash = sha256({
      tenantId: event.tenant_id, decisionId: event.decision_id,
      sequence: 1, eventType: event.event_type,
      actorPersonId: event.actor_person_id, actorRole: event.actor_role,
      payload: event.payload, previousHash: undefined,
      createdAt: event.created_at.toISOString(),
    }).replace(/^sha256:/, "");
    expect(() => assertSettlementGoHistoryIntegrity([decision], [event])).toThrow(/REQUEST_SNAPSHOT_MISMATCH/);
  });
  it("rejects orphan events and missing versions", () => {
    const { decision, event } = fixture();
    expect(() => assertSettlementGoHistoryIntegrity([decision], [
      { ...event, decision_id: "00000000-0000-4000-8000-000000000099" },
    ])).toThrow(/ORPHAN_EVENT/);
    expect(() => assertSettlementGoHistoryIntegrity([decision], [])).toThrow(/DECISION_VERSION_EVENT_COUNT_MISMATCH/);
  });
});
