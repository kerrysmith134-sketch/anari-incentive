import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMountedVaultArtifactVerifier } from "../equity-artifact-verifier.js";
const roots: string[] = [];
async function makeRoot(): Promise<string> { const root = await mkdtemp(join(tmpdir(), "anari-equity-vault-")); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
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
