import { describe, expect, it } from "vitest";
import { resolveSeedMode } from "../../../../scripts/seed-mode.js";

describe("resolveSeedMode", () => {
  it("defaults to demo only in local development", () => {
    expect(resolveSeedMode({ NODE_ENV: "development" })).toBe("demo");
  });

  it("requires an explicit mode outside development", () => {
    expect(() => resolveSeedMode({ NODE_ENV: "production" })).toThrow(
      /SEED_MODE must be explicit outside development/,
    );
    expect(() => resolveSeedMode({ NODE_ENV: "test" })).toThrow(
      /SEED_MODE must be explicit outside development/,
    );
  });

  it("allows demo SQL only in development", () => {
    expect(
      resolveSeedMode({ NODE_ENV: "development", SEED_MODE: "demo" }),
    ).toBe("demo");
    expect(() =>
      resolveSeedMode({ NODE_ENV: "production", SEED_MODE: "demo" }),
    ).toThrow(/allowed only when NODE_ENV=development/);
    expect(() =>
      resolveSeedMode({ NODE_ENV: "test", SEED_MODE: "demo" }),
    ).toThrow(/allowed only when NODE_ENV=development/);
  });

  it("allows production verify-only mode and never selects demo SQL", () => {
    expect(
      resolveSeedMode({ NODE_ENV: "production", SEED_MODE: "verify-only" }),
    ).toBe("verify-only");
    expect(() =>
      resolveSeedMode({ NODE_ENV: "development", SEED_MODE: "verify-only" }),
    ).toThrow(/requires NODE_ENV=production/);
  });

  it("rejects unknown and whitespace-padded modes after normalization", () => {
    expect(() =>
      resolveSeedMode({ NODE_ENV: "development", SEED_MODE: "sample" }),
    ).toThrow(/unsupported SEED_MODE/);
    expect(
      resolveSeedMode({ NODE_ENV: "development", SEED_MODE: " demo " }),
    ).toBe("demo");
  });
});
