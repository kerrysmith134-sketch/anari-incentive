import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeEquityArtifactAttestationHmac, verifyEquityArtifactAttestationHmac, createMountedVaultArtifactVerifier, isEquityArtifactRefScopedToExercise } from "../equity-artifact-verifier.js";
const roots: string[] = [];
async function makeRoot(): Promise<string> { const root = await mkdtemp(join(tmpdir(), "anari-equity-vault-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
describe("equity artifact attestation HMAC", () => {
  it("binds all evidence fields and rejects any modified field", () => {
    const fields = {
      tenantId: "00000000-0000-4000-8000-000000000001",
      exerciseId: "00000000-0000-4000-8000-000000000002",
      personId: "00000000-0000-4000-8000-000000000003",
      units: "1000.000000",
      legalEntityRef: "ANARI_CN",
      registrySystem: "ANARI_CAP_TABLE",
      registryReference: "CERT-001",
      artifactRef: "vault://equity/grant-001/certificate.pdf",
      artifactSha256: "a".repeat(64),
      artifactVersion: "fs:1:2:3:4:5",
      artifactSizeBytes: 1024,
      artifactVerifiedAt: "2026-12-04T00:00:00.000Z",
      artifactVerificationMethod: "VAULT_MOUNT_SHA256_V1" as const,
      issuedAt: "2026-12-04T00:00:00.000Z",
      verifiedBy: "00000000-0000-4000-8000-000000000004",
    };
    const key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const signature = computeEquityArtifactAttestationHmac(key, fields);
    expect(verifyEquityArtifactAttestationHmac(key, fields, signature)).toBe(true);
    expect(verifyEquityArtifactAttestationHmac(key, { ...fields, artifactSha256: "b".repeat(64) }, signature)).toBe(false);
    expect(verifyEquityArtifactAttestationHmac("f".repeat(64), fields, signature)).toBe(false);
  });
});

describe("tenant/exercise artifact reference scope", () => {
  it("requires the canonical tenant and exercise prefix", () => {
    expect(isEquityArtifactRefScopedToExercise(
      "vault://equity/tenant-1/exercise-1/certificate.pdf", "tenant-1", "exercise-1",
    )).toBe(true);
    expect(isEquityArtifactRefScopedToExercise(
      "vault://equity/tenant-2/exercise-1/certificate.pdf", "tenant-1", "exercise-1",
    )).toBe(false);
    expect(isEquityArtifactRefScopedToExercise(
      "vault://equity/tenant-1/exercise-2/certificate.pdf", "tenant-1", "exercise-1",
    )).toBe(false);
    expect(isEquityArtifactRefScopedToExercise(
      "vault://equity/tenant-1/exercise-1/", "tenant-1", "exercise-1",
    )).toBe(false);
  });
});

describe("mounted Vault equity artifact verifier", () => {
  it("hashes opened file bytes and returns a version fingerprint", async () => {
    const root = await makeRoot(), dir = join(root, "equity", "grant-001"); await mkdir(dir, { recursive: true });
    const bytes = Buffer.from("%PDF-1.7\nshare register\n"); await writeFile(join(dir, "certificate.pdf"), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const result = await createMountedVaultArtifactVerifier(root).verify({ artifactRef: "vault://equity/grant-001/certificate.pdf", expectedSha256: digest });
    expect(result.sha256).toBe(digest); expect(result.objectVersion).toMatch(/^fs:/); expect(result.sizeBytes).toBe(bytes.byteLength);
    expect(result.method).toBe("VAULT_MOUNT_SHA256_V1");
  });
  it("rejects a digest mismatch", async () => {
    const root = await makeRoot(), dir = join(root, "equity", "grant-002"); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "certificate.pdf"), "real content");
    await expect(createMountedVaultArtifactVerifier(root).verify({ artifactRef: "vault://equity/grant-002/certificate.pdf", expectedSha256: "a".repeat(64) })).rejects.toMatchObject({ code: "EQUITY_ARTIFACT_DIGEST_MISMATCH", statusCode: 409 });
  });
  it("rejects network references, path traversal and symlinks", async () => {
    const root = await makeRoot(), outside = join(root, "outside.pdf"), dir = join(root, "equity", "grant-003"); await mkdir(dir, { recursive: true });
    await writeFile(outside, "outside"); await symlink(outside, join(dir, "linked.pdf")); const verifier = createMountedVaultArtifactVerifier(root);
    for (const artifactRef of ["https://example.com/x", "vault://equity/../outside.pdf", "vault://equity/grant-003/linked.pdf"])
      await expect(verifier.verify({ artifactRef, expectedSha256: "b".repeat(64) })).rejects.toBeInstanceOf(Error);
  });
  it("rejects oversized artifacts", async () => {
    const root = await makeRoot(), dir = join(root, "equity", "grant-004"); await mkdir(dir, { recursive: true }); await writeFile(join(dir, "certificate.pdf"), "more than four bytes");
    await expect(createMountedVaultArtifactVerifier(root, 4).verify({ artifactRef: "vault://equity/grant-004/certificate.pdf", expectedSha256: "c".repeat(64) })).rejects.toMatchObject({ code: "EQUITY_ARTIFACT_SIZE_INVALID", statusCode: 413 });
  });
});
