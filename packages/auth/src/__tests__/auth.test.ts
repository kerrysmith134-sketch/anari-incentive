import { describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, createLocalJWKSet } from "jose";
import {
  AuthError,
  ClientCredentialsTokenProvider,
  DevHeaderAuthenticator,
  OidcJwtAuthenticator,
  StaticTokenProvider,
  signTestToken,
} from "../index.js";

describe("dev authenticator", () => {
  it("uses headers with a default fallback", async () => {
    const auth = new DevHeaderAuthenticator({
      tenantId: "tenant-demo",
      userId: "user-demo",
    });
    await expect(auth.authenticate({})).resolves.toMatchObject({
      tenantId: "tenant-demo",
      userId: "user-demo",
    });
    await expect(
      auth.authenticate({ tenantId: "tenant-2", userId: "user-2" }),
    ).resolves.toMatchObject({ tenantId: "tenant-2", userId: "user-2" });
  });
});

describe("OIDC authenticator", () => {
  it("verifies a signed token and extracts tenant/role claims", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const keyResolver = createLocalJWKSet({ keys: [{ ...jwk, alg: "RS256" }] });
    const auth = new OidcJwtAuthenticator({
      issuer: "https://issuer.example",
      audience: "anari-incentive",
      keyResolver,
    });
    const token = await signTestToken(
      privateKey,
      {
        sub: "user-1",
        tenant_id: "tenant-1",
        person_id: "person-1",
        roles: ["manager"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${token}` }),
    ).resolves.toEqual({
      tenantId: "tenant-1",
      userId: "user-1",
      roles: ["manager"],
      personId: "person-1",
    });
  });


  it("grants signed tenant scope only to allowlisted service principals", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const keyResolver = createLocalJWKSet({ keys: [{ ...jwk, alg: "RS256" }] });
    const auth = new OidcJwtAuthenticator({
      issuer: "https://issuer.example",
      audience: "anari-incentive",
      keyResolver,
      servicePrincipalClientIds: ["worker-client"],
    });

    const workerToken = await signTestToken(
      privateKey,
      {
        sub: "worker-1",
        tenant_id: "tenant-a",
        tenant_ids: ["tenant-a", "tenant-b", "tenant-c", "tenant-b"],
        azp: "worker-client",
        roles: ["integration"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${workerToken}` }),
    ).resolves.toMatchObject({
      tenantId: "tenant-a",
      servicePrincipal: true,
      servicePrincipalClientId: "worker-client",
      allowedTenantIds: ["tenant-b", "tenant-c"],
    });

    const humanToken = await signTestToken(
      privateKey,
      {
        sub: "human-1",
        tenant_id: "tenant-a",
        tenant_ids: ["tenant-b"],
        person_id: "person-1",
        azp: "worker-client",
        roles: ["manager"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    const human = await auth.authenticate({
      authorization: `Bearer ${humanToken}`,
    });
    expect(human.servicePrincipal).toBeUndefined();
    expect(human.allowedTenantIds).toBeUndefined();

    const unapprovedToken = await signTestToken(
      privateKey,
      {
        sub: "unapproved-worker",
        tenant_id: "tenant-a",
        tenant_ids: ["tenant-b"],
        azp: "other-client",
        roles: ["integration"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    const unapproved = await auth.authenticate({
      authorization: `Bearer ${unapprovedToken}`,
    });
    expect(unapproved.servicePrincipal).toBeUndefined();
    expect(unapproved.allowedTenantIds).toBeUndefined();
  });

  it("rejects malformed person identities instead of treating them as a service principal", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const auth = new OidcJwtAuthenticator({
      issuer: "https://issuer.example",
      audience: "anari-incentive",
      keyResolver: createLocalJWKSet({ keys: [{ ...jwk, alg: "RS256" }] }),
      servicePrincipalClientIds: ["worker-client"],
    });
    const malformedPersonToken = await signTestToken(
      privateKey,
      {
        sub: "worker-1",
        tenant_id: "tenant-a",
        person_id: 42,
        azp: "worker-client",
        tenant_ids: ["tenant-b"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${malformedPersonToken}` }),
    ).rejects.toMatchObject({ code: "PERSON_CLAIM_INVALID" });

    const emptyPersonToken = await signTestToken(
      privateKey,
      {
        sub: "worker-1",
        tenant_id: "tenant-a",
        person_id: "",
        azp: "worker-client",
        roles: ["integration"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${emptyPersonToken}` }),
    ).rejects.toMatchObject({ code: "PERSON_CLAIM_INVALID" });

    const nullPersonToken = await signTestToken(
      privateKey,
      {
        sub: "worker-1",
        tenant_id: "tenant-a",
        person_id: null,
        azp: "worker-client",
        roles: ["integration"],
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${nullPersonToken}` }),
    ).rejects.toMatchObject({ code: "PERSON_CLAIM_INVALID" });

    const blankTenantToken = await signTestToken(
      privateKey,
      {
        sub: "worker-1",
        tenant_id: "   ",
        azp: "worker-client",
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${blankTenantToken}` }),
    ).rejects.toMatchObject({ code: "TENANT_CLAIM_MISSING" });

    const blankSubjectToken = await signTestToken(
      privateKey,
      {
        sub: "",
        tenant_id: "tenant-a",
        azp: "worker-client",
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${blankSubjectToken}` }),
    ).rejects.toMatchObject({ code: "SUBJECT_CLAIM_MISSING" });
  });

  it("rejects malformed tenant scope on an allowlisted service token", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const auth = new OidcJwtAuthenticator({
      issuer: "https://issuer.example",
      audience: "anari-incentive",
      keyResolver: createLocalJWKSet({ keys: [{ ...jwk, alg: "RS256" }] }),
      servicePrincipalClientIds: ["worker-client"],
    });
    const token = await signTestToken(
      privateKey,
      {
        sub: "worker-1",
        tenant_id: "tenant-a",
        tenant_ids: ["tenant-b", ""],
        azp: "worker-client",
      },
      { issuer: "https://issuer.example", audience: "anari-incentive" },
    );
    await expect(
      auth.authenticate({ authorization: `Bearer ${token}` }),
    ).rejects.toMatchObject({ code: "TENANT_SCOPE_INVALID" });
  });

  it("fetches and caches a client-credentials token", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      calls += 1;
      expect(init?.method).toBe("POST");
      expect(String(init?.body)).toContain("grant_type=client_credentials");
      return new Response(
        JSON.stringify({ access_token: "service-token", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: "https://issuer.example/token",
      clientId: "worker",
      clientSecret: "secret",
      fetchImpl,
    });
    expect(await provider.getToken()).toBe("service-token");
    expect(await provider.getToken()).toBe("service-token");
    expect(calls).toBe(1);
    expect(await new StaticTokenProvider("static").getToken()).toBe("static");
  });

  it("rejects missing tokens", async () => {
    const { publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const auth = new OidcJwtAuthenticator({
      issuer: "https://issuer.example",
      audience: "anari-incentive",
      keyResolver: createLocalJWKSet({ keys: [{ ...jwk, alg: "RS256" }] }),
    });
    await expect(auth.authenticate({})).rejects.toBeInstanceOf(AuthError);
  });
});
