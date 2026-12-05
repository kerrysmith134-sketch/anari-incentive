import { describe, expect, it } from "vitest";
import { computeSettlementGoEventAttestationHmac } from "../settlement-go-attestation.js";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const EVENT = {
  tenantId: "00000000-0000-4000-8000-000000000001",
  decisionId: "00000000-0000-4000-8000-000000000002",
  sequence: 2,
  eventType: "FINANCE_APPROVED",
  actorPersonId: "00000000-0000-4000-8000-000000000003",
  actorRole: "FINANCE",
  previousHash: "a".repeat(64),
  eventHash: "b".repeat(64),
  createdAt: "2026-12-05T06:30:00.123Z",
};

describe("Settlement GO event attestation", () => {
  it("is deterministic and binds the immutable event envelope", () => {
    const baseline = computeSettlementGoEventAttestationHmac(KEY, EVENT);
    expect(baseline).toMatch(/^[a-f0-9]{64}$/);
    expect(computeSettlementGoEventAttestationHmac(KEY, EVENT)).toBe(baseline);
    const migrationBackfill = computeSettlementGoEventAttestationHmac(
      KEY, EVENT, "MIGRATION_BACKFILL_V1",
    );
    expect(migrationBackfill).toMatch(/^[a-f0-9]{64}$/);
    expect(migrationBackfill).not.toBe(baseline);
    const variants = [
      { tenantId: "00000000-0000-4000-8000-000000000009" },
      { decisionId: "00000000-0000-4000-8000-000000000009" },
      { sequence: 3 },
      { actorPersonId: "00000000-0000-4000-8000-000000000009" },
      { actorRole: "LEGAL" },
      { previousHash: "c".repeat(64) },
      { eventHash: "d".repeat(64) },
      { createdAt: "2026-12-05T06:30:00.124Z" },
    ];
    for (const change of variants) {
      expect(computeSettlementGoEventAttestationHmac(KEY, { ...EVENT, ...change })).not.toBe(baseline);
    }
  });
  it("rejects malformed key, sequence, timestamp and event hash", () => {
    expect(() => computeSettlementGoEventAttestationHmac("short", EVENT)).toThrow("SETTLEMENT_GO_EVENT_ATTESTATION_KEY_INVALID");
    expect(() => computeSettlementGoEventAttestationHmac(KEY, { ...EVENT, sequence: 0 })).toThrow("SETTLEMENT_GO_EVENT_SEQUENCE_INVALID");
    expect(() => computeSettlementGoEventAttestationHmac(KEY, { ...EVENT, createdAt: "bad" })).toThrow("SETTLEMENT_GO_EVENT_TIMESTAMP_INVALID");
    expect(() => computeSettlementGoEventAttestationHmac(KEY, { ...EVENT, eventHash: "bad" })).toThrow("SETTLEMENT_GO_EVENT_HASH_INVALID");
  });
});
