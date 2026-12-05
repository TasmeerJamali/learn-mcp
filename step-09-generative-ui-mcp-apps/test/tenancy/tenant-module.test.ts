/**
 * The tenant module's helpers, which every later step reuses for KV keys,
 * Durable Object names and background messages, and the router's refusals.
 */
import { describe, expect, it } from "vitest";
import { databaseFor } from "../../src/router";
import { envelopeOf, tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant";

const ctx: TenantContext = { orgId: "acme_42", userId: "user-7", role: "member", tier: "shared", database: "HYPERDRIVE", requestId: "req-1" };

describe("tenantKey and tenantObjectName", () => {
  it("start every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:acme_42:settings");
    expect(tenantKey(ctx, "report", "2026-11")).toBe("org:acme_42:report:2026-11");
    expect(tenantObjectName(ctx, "dashboard")).toBe("org:acme_42:dashboard");
  });

  it("refuse a company id or a part that could escape the company's prefix", () => {
    expect(() => tenantKey({ orgId: "acme:other" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey(ctx, "settings:org:other")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
  });
});

describe("envelopeOf", () => {
  it("carries the company, the person and the request, and nothing else (no role: it is re-read when the work runs)", () => {
    expect(envelopeOf(ctx)).toEqual({ orgId: "acme_42", userId: "user-7", requestId: "req-1" });
  });
});

describe("databaseFor", () => {
  const bindings = { HYPERDRIVE: { connectionString: "postgres://shared" }, HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://enterprise" } };

  it("routes each tier to its own Hyperdrive config", () => {
    expect(databaseFor({ orgId: "a", database: "HYPERDRIVE" }, bindings)).toBe("postgres://shared");
    expect(databaseFor({ orgId: "b", database: "HYPERDRIVE_ENTERPRISE" }, bindings)).toBe("postgres://enterprise");
  });

  it("refuses a binding that isn't there, or isn't a Hyperdrive binding name, instead of falling back", () => {
    expect(() => databaseFor({ orgId: "c", database: "HYPERDRIVE_MISSING" }, bindings)).toThrow(/isn't configured/);
    expect(() => databaseFor({ orgId: "c", database: "AUTH_DB" }, bindings)).toThrow(/Hyperdrive binding/);
  });
});
