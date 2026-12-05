import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export interface VerifiedEquityArtifact {
  sha256: string; objectVersion: string; sizeBytes: number; verifiedAt: string;
  method: "VAULT_MOUNT_SHA256_V1";
}
export interface EquityArtifactVerifier {
  verify(input: { artifactRef: string; expectedSha256: string }): Promise<VerifiedEquityArtifact>;
}
export class EquityArtifactVerificationError extends Error {
  readonly statusCode: number;
  constructor(readonly code: string, message: string, statusCode = 409) {
    super(message); this.name = "EquityArtifactVerificationError"; this.statusCode = statusCode;
  }
}
/** Reads vault://equity/... from a Vault sidecar's read-only mount: <root>/equity/<object-path>. */
export function createMountedVaultArtifactVerifier(rootDirectory: string, maxBytes = 20 * 1024 * 1024): EquityArtifactVerifier {
  return {
    async verify(input): Promise<VerifiedEquityArtifact> {
      if (!rootDirectory.trim() || !isAbsolute(rootDirectory))
        throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_VERIFIER_NOT_CONFIGURED", "controlled equity artifact storage is not configured", 503);
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 100 * 1024 * 1024)
        throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_LIMIT_INVALID", "configured equity artifact size limit is invalid", 503);
      if (!/^[a-f0-9]{64}$/i.test(input.expectedSha256))
        throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_EXPECTED_DIGEST_INVALID", "expected artifact SHA-256 must be a 64-character hexadecimal digest", 400);
      const match = /^vault:\/\/equity\/([A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*)$/.exec(input.artifactRef);
      if (!match?.[1])
        throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_REFERENCE_INVALID", "artifactRef must be a vault://equity/<object-path> reference", 400);
      const segments = match[1].split("/");
      let root: string;
      try {
        const rootStat = await lstat(rootDirectory);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error("invalid mount root");
        root = await realpath(rootDirectory);
      } catch {
        throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_STORE_UNAVAILABLE", "controlled equity artifact storage is unavailable", 503);
      }
      let candidate = root;
      try {
        for (let i = 0; i < segments.length + 1; i += 1) {
          candidate = join(candidate, i === 0 ? "equity" : segments[i - 1]!);
          const stat = await lstat(candidate);
          if (stat.isSymbolicLink()) throw new Error("symlink not allowed");
          if (i < segments.length && !stat.isDirectory()) throw new Error("parent not a directory");
          if (i === segments.length && !stat.isFile()) throw new Error("not a regular file");
        }
        const resolved = await realpath(candidate);
        const rel = relative(root, resolved);
        if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("outside root");
        candidate = resolved;
      } catch {
        throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_NOT_FOUND_OR_UNSAFE", "the referenced controlled artifact is missing or unsafe", 409);
      }
      let handle;
      try {
        handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const before = await handle.stat({ bigint: true });
        if (!before.isFile() || before.size < 1n || before.size > BigInt(maxBytes))
          throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_SIZE_INVALID", "artifact is empty or exceeds the configured size limit", 413);
        const hash = createHash("sha256"); let bytesRead = 0;
        const stream = handle.createReadStream({ autoClose: false });
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); bytesRead += bytes.byteLength;
          if (bytesRead > maxBytes) { stream.destroy(); throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_SIZE_INVALID", "artifact exceeds the configured size limit", 413); }
          hash.update(bytes);
        }
        const after = await handle.stat({ bigint: true });
        if (bytesRead !== Number(before.size) || before.dev !== after.dev || before.ino !== after.ino ||
            before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
          throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_CHANGED_DURING_READ", "artifact changed while being verified", 409);
        const sha256 = hash.digest("hex");
        if (!timingSafeEqual(Buffer.from(sha256, "hex"), Buffer.from(input.expectedSha256.toLowerCase(), "hex")))
          throw new EquityArtifactVerificationError("EQUITY_ARTIFACT_DIGEST_MISMATCH", "retrieved artifact does not match the supplied SHA-256 digest", 409);
        const objectVersion = ["fs", before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].map(String).join(":");
        return { sha256, objectVersion, sizeBytes: bytesRead, verifiedAt: new Date().toISOString(), method: "VAULT_MOUNT_SHA256_V1" };
      } catch (error) {
        if (error instanceof EquityArtifactVerificationError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        throw new EquityArtifactVerificationError(code === "ENOENT" ? "EQUITY_ARTIFACT_NOT_FOUND_OR_UNSAFE" : "EQUITY_ARTIFACT_READ_FAILED",
          "referenced controlled artifact could not be read safely", code === "ENOENT" ? 409 : 503);
      } finally { await handle?.close().catch(() => undefined); }
    },
  };
}

/** A verified object reference must belong to the exact tenant/exercise evidence row. */
export function isEquityArtifactRefScopedToExercise(
  artifactRef: string,
  tenantId: string,
  exerciseId: string,
): boolean {
  const prefix = `vault://equity/${tenantId.toLowerCase()}/${exerciseId.toLowerCase()}/`;
  return artifactRef.startsWith(prefix) && artifactRef.length > prefix.length;
}

export interface EquityArtifactAttestationFields {
  tenantId: string;
  exerciseId: string;
  personId: string;
  units: string;
  legalEntityRef: string;
  registrySystem: string;
  registryReference: string;
  artifactRef: string;
  artifactSha256: string;
  artifactVersion: string;
  artifactSizeBytes: number;
  artifactVerifiedAt: string;
  artifactVerificationMethod: "VAULT_MOUNT_SHA256_V1";
  issuedAt: string;
  verifiedBy: string;
}

/** Canonical, length-prefixed payload shared by Node and PostgreSQL. */
export function equityArtifactAttestationPayload(fields: EquityArtifactAttestationFields): string {
  const decimal = (value: string): string => {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error("invalid attestation decimal");
    const [whole, fraction] = value.split(".");
    const trimmed = fraction?.replace(/0+$/, "");
    return trimmed ? `${whole}.${trimmed}` : whole!;
  };
  const epochMillis = (value: string): string => {
    const timestamp = Date.parse(value);
    if (!Number.isSafeInteger(timestamp)) throw new Error("invalid attestation timestamp");
    return String(timestamp);
  };
  const values = [
    fields.tenantId.toLowerCase(),
    fields.exerciseId.toLowerCase(),
    fields.personId.toLowerCase(),
    decimal(fields.units),
    fields.legalEntityRef.trim(),
    fields.registrySystem.trim(),
    fields.registryReference.trim(),
    fields.artifactRef.trim(),
    fields.artifactSha256.toLowerCase(),
    fields.artifactVersion.trim(),
    String(fields.artifactSizeBytes),
    epochMillis(fields.artifactVerifiedAt),
    fields.artifactVerificationMethod,
    epochMillis(fields.issuedAt),
    fields.verifiedBy.toLowerCase(),
  ];
  return values.map((value) => `${Buffer.byteLength(value, "utf8")}:${value}|`).join("");
}

export function computeEquityArtifactAttestationHmac(
  keyHex: string,
  fields: EquityArtifactAttestationFields,
): string {
  if (!/^[a-f0-9]{64}$/i.test(keyHex)) {
    throw new EquityArtifactVerificationError(
      "EQUITY_ARTIFACT_ATTESTATION_KEY_INVALID",
      "equity artifact attestation key must be 32 bytes encoded as 64 hexadecimal characters",
      503,
    );
  }
  const payload = equityArtifactAttestationPayload(fields);
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload, "utf8").digest("hex");
}


export interface EquityPaymentSourceAttestationFields {
  tenantId: string;
  exerciseId: string;
  sourceSystem: string;
  sourceRecordId: string;
  sourceClientId: string;
  factType: string;
  amount: string;
  currency: string;
  qualityStatus: string;
  recognitionStatus: string;
  legalEntityId: string;
  contractRef: string;
  instrumentType: string;
  documentType: string;
  documentId: string;
  accountingPeriod: string;
  sourceVersion: string;
}

/** Purpose-separated assertion that the authenticated API accepted this sourceSystem/azp pair. */
export function equityPaymentSourceAttestationPayload(fields: EquityPaymentSourceAttestationFields): string {
  const decimal = (value: string): string => {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) throw new Error("invalid payment attestation decimal");
    const [whole, fraction] = value.split(".");
    const trimmed = fraction?.replace(/0+$/, "");
    return trimmed ? `${whole}.${trimmed}` : whole!;
  };
  const values = [
    "ANARI_EQUITY_PAYMENT_SOURCE_V1",
    fields.tenantId.toLowerCase(),
    fields.exerciseId.toLowerCase(),
    fields.sourceSystem.trim(),
    fields.sourceRecordId.trim(),
    fields.sourceClientId.trim(),
    fields.factType.trim(),
    decimal(fields.amount),
    fields.currency.trim().toUpperCase(),
    fields.qualityStatus.trim(),
    fields.recognitionStatus.trim(),
    fields.legalEntityId.trim(),
    fields.contractRef.trim(),
    fields.instrumentType.trim(),
    fields.documentType.trim(),
    fields.documentId.trim(),
    fields.accountingPeriod.trim(),
    fields.sourceVersion.trim(),
  ];
  return values.map((value) => `${Buffer.byteLength(value, "utf8")}:${value}|`).join("");
}

export function computeEquityPaymentSourceAttestationHmac(keyHex: string, fields: EquityPaymentSourceAttestationFields): string {
  if (!/^[a-f0-9]{64}$/i.test(keyHex)) {
    throw new EquityArtifactVerificationError("EQUITY_PAYMENT_SOURCE_ATTESTATION_KEY_INVALID", "equity payment source attestation key must be 32 bytes encoded as 64 hexadecimal characters", 503);
  }
  return createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(equityPaymentSourceAttestationPayload(fields), "utf8")
    .digest("hex");
}

export function verifyEquityPaymentSourceAttestationHmac(keyHex: string, fields: EquityPaymentSourceAttestationFields, signature: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(computeEquityPaymentSourceAttestationHmac(keyHex, fields), "hex");
  const actual = Buffer.from(signature.toLowerCase(), "hex");
  return timingSafeEqual(expected, actual);
}

export function verifyEquityArtifactAttestationHmac(
  keyHex: string,
  fields: EquityArtifactAttestationFields,
  signature: string,
): boolean {
  if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(computeEquityArtifactAttestationHmac(keyHex, fields), "hex");
  const actual = Buffer.from(signature.toLowerCase(), "hex");
  return timingSafeEqual(expected, actual);
}
