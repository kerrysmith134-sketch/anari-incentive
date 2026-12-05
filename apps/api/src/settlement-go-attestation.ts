import { createHmac } from "node:crypto";

export interface SettlementGoEventAttestationFields {
  tenantId: string;
  decisionId: string;
  sequence: number;
  eventType: string;
  actorPersonId: string;
  actorRole: string;
  previousHash?: string;
  eventHash: string;
  createdAt: string;
}

function payload(fields: SettlementGoEventAttestationFields): string {
  if (!Number.isSafeInteger(fields.sequence) || fields.sequence < 1) throw new Error("SETTLEMENT_GO_EVENT_SEQUENCE_INVALID");
  const timestamp = Date.parse(fields.createdAt);
  if (!Number.isSafeInteger(timestamp)) throw new Error("SETTLEMENT_GO_EVENT_TIMESTAMP_INVALID");
  if (!/^[a-f0-9]{64}$/i.test(fields.eventHash)) throw new Error("SETTLEMENT_GO_EVENT_HASH_INVALID");
  const values = [
    "ANARI_SETTLEMENT_GO_EVENT_V1",
    fields.tenantId.toLowerCase(),
    fields.decisionId.toLowerCase(),
    String(fields.sequence),
    fields.eventType,
    fields.actorPersonId.toLowerCase(),
    fields.actorRole,
    fields.previousHash?.toLowerCase() ?? "",
    fields.eventHash.toLowerCase(),
    String(timestamp),
  ];
  return values.map((value) => `${Buffer.byteLength(value, "utf8")}:${value}|`).join("");
}

/** Purpose-separated HMAC over the immutable D-07 event envelope. */
export function computeSettlementGoEventAttestationHmac(keyHex: string, fields: SettlementGoEventAttestationFields): string {
  if (!/^[a-f0-9]{64}$/i.test(keyHex)) throw new Error("SETTLEMENT_GO_EVENT_ATTESTATION_KEY_INVALID");
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload(fields), "utf8").digest("hex");
}
