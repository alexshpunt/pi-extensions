import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { get as httpsGet } from "node:https";
import { afterEach, test, vi } from "vitest";
import { createMockContext } from "../../../test/support.js";
import { normalizeCopilotEnterpriseUsage } from "../src/providers/github-copilot-enterprise.js";
import { queryProviderUsage, resolveUsageAuth, SUPPORTED_ADAPTERS } from "../src/query.js";

vi.mock("node:https", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:https")>()),
  get: vi.fn(),
}));

const adapter = (() => {
  const match = SUPPORTED_ADAPTERS.find(({ id }) => id === "github-copilot");
  assert.ok(match);
  return match;
})();
const catalog = "https://api.individual.githubcopilot.com";
const tenant = "sample-fixture.ghe.com";
const inference = `https://copilot-api.${tenant}`;
const nativeHeaders = {
  "User-Agent": "GitHubCopilotChat/0.35.0",
  "Editor-Version": "vscode/1.107.0",
  "Editor-Plugin-Version": "copilot-chat/0.35.0",
  "Copilot-Integration-Id": "vscode-chat",
};
const model = {
  headers: nativeHeaders,
  id: "gpt-5.4",
  name: "GPT-5.4",
  provider: "github-copilot",
  api: "openai-responses",
  baseUrl: catalog,
};
const credential = {
  type: "oauth" as const,
  enterpriseUrl: tenant,
  expires: Date.now() + 120_000,
  access: "synthetic-pi-inference-token",
  refresh: `ghu_${"F".repeat(36)}`,
};
const now = Date.parse("2030-01-02T03:04:05Z");
const fixture = {
  login: "not-for-display",
  quota_reset_date_utc: "2030-02-01T00:00:00Z",
  quota_snapshots: {
    premium_interactions: { token_based_billing: true, credits_used: 0.125 },
  },
};

function resolveFixture({
  candidates = [credential],
  baseUrl = inference,
  modelBase = catalog,
  modelRuntimeUrl = baseUrl,
  source = "OAuth",
  headers = nativeHeaders,
  access = credential.access,
  current = true,
}: {
  candidates?: (typeof credential)[];
  baseUrl?: string;
  modelBase?: string;
  modelRuntimeUrl?: string;
  source?: string;
  headers?: Record<string, string | null>;
  access?: string;
  current?: boolean;
} = {}) {
  const entry = { ...model, baseUrl: modelBase };
  const { ctx } = createMockContext({
    model: current ? entry : undefined,
    modelRegistry: {
      getAvailable: () => [entry],
      getAll: () => [entry],
      getProvider: () => ({ baseUrl: catalog }),
      getProviderAuth: async () => ({ auth: { apiKey: access, baseUrl }, source }),
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey: access, baseUrl: modelRuntimeUrl, headers }),
    },
  });
  return resolveUsageAuth(
    ctx,
    adapter,
    new Uint8Array(32),
    () => undefined,
    () => ({ ok: true, candidates }),
  );
}

function reply(statusCode: number, body: Buffer | string) {
  vi.mocked(httpsGet).mockImplementation((...args: unknown[]) => {
    const receive = args[2] as (response: EventEmitter) => void;
    const response = Object.assign(new EventEmitter(), { statusCode, destroy: vi.fn() });
    queueMicrotask(() => {
      receive(response);
      response.emit("data", Buffer.from(body));
      response.emit("end");
    });
    return new EventEmitter() as ReturnType<typeof httpsGet>;
  });
}

afterEach(() => vi.mocked(httpsGet).mockReset());

test("makes one matching tenant account GET with only the GitHub OAuth access token", async () => {
  for (const prefix of ["ghu", "gho"]) {
    vi.mocked(httpsGet).mockClear();
    const account = { ...credential, refresh: `${prefix}_${"T".repeat(36)}` };
    const auth = await resolveFixture({ candidates: [account, structuredClone(account)], current: prefix === "ghu" });
    assert.ok(auth?.copilotEnterprise);
    reply(200, JSON.stringify(fixture));
    const guard = vi.fn(async () => {});
    const report = await queryProviderUsage(adapter, auth, new AbortController().signal, 1_000, guard);
    assert.equal(guard.mock.calls.length, 2);
    assert.equal(vi.mocked(httpsGet).mock.calls.length, 1);
    const call = vi.mocked(httpsGet).mock.calls[0];
    assert.ok(call);
    const [url, options] = call;
    assert.equal(String(url), `https://api.${tenant}/copilot_internal/user`);
    assert.deepEqual(options, {
      agent: false,
      rejectUnauthorized: true,
      signal: (options as { signal: AbortSignal }).signal,
      headers: {
        Accept: "application/json",
        Authorization: `token ${account.refresh}`,
        "X-GitHub-Api-Version": "2025-04-01",
        "User-Agent": "pi-usage",
      },
    });
    assert.equal(report.metrics[0]?.value, 0.125);
    assert.equal(report.buckets[0]?.resetsAt, Date.parse(fixture.quota_reset_date_utc) / 1_000);
    assert.equal(report.accountLabel, undefined);
  }
});

test("rejects ambiguous, mismatched and untrusted Enterprise auth without falling back to github.com", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch");
  try {
    for (const bad of [
      { source: "environment" },
      { access: "not-credential-access" },
      { baseUrl: catalog },
      { baseUrl: "https://copilot-api.other-fixture.ghe.com" },
      { baseUrl: `${inference}:443` },
      { baseUrl: "https://copilot-api.ſample-fixture.ghe.com" },
      { baseUrl: `${inference}/v1` },
      { baseUrl: `${inference}?foo=bar` },
      { baseUrl: `${inference}.example.org` },
      { baseUrl: `https://guest@copilot-api.${tenant}` },
      { modelBase: "https://proxy.example.org" },
      { modelRuntimeUrl: "https://copilot-api.other-fixture.ghe.com" },
      { headers: { ...nativeHeaders, authorization: null } },
      { headers: { ...nativeHeaders, "User-Agent": "custom-value" } },
      { candidates: [] },
      { candidates: [credential, { ...credential, enterpriseUrl: "github.com" }] },
      { candidates: [credential, { ...credential, refresh: `gho_${"X".repeat(36)}` }] },
      { candidates: [{ ...credential, expires: Date.now() - 1 }] },
      ...[
        `https://${tenant}/path`,
        `${tenant}#hash`,
        `${tenant}.example.org`,
        `${tenant}:443`,
        "https://xn--sample.ghe.com",
        "https://ſample-fixture.ghe.com",
        "https://Korp-fixture.ghe.com",
        `https://${tenant}/..\\`,
        `${tenant}\n`,
      ].map((enterpriseUrl) => ({ candidates: [{ ...credential, enterpriseUrl }] })),
      ...["ghp", "ghs", "ghr", "github_pat"].map((prefix) => ({
        candidates: [{ ...credential, refresh: `${prefix}_${"Y".repeat(36)}` }],
      })),
    ])
      await assert.rejects(() => resolveFixture(bad), /GitHub Copilot/u);
    assert.equal(vi.mocked(httpsGet).mock.calls.length, 0);
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    fetchMock.mockRestore();
  }
});

test("checks ownership before and after the request, and keeps token expiry in the identity", async () => {
  const auth = await resolveFixture();
  assert.ok(auth);
  const updated = await resolveFixture({ candidates: [{ ...credential, expires: credential.expires + 1 }] });
  assert.notEqual(auth.fingerprint, updated?.fingerprint);
  const signal = new AbortController().signal;
  await assert.rejects(() => queryProviderUsage(adapter, auth, signal, 1_000), /revalidation|request-boundary/u);
  await assert.rejects(
    () =>
      queryProviderUsage(adapter, auth, signal, 1_000, async () => {
        throw new Error("account changed");
      }),
    /account changed/u,
  );
  assert.equal(vi.mocked(httpsGet).mock.calls.length, 0);
  reply(200, JSON.stringify(fixture));
  let checks = 0;
  await assert.rejects(
    () =>
      queryProviderUsage(adapter, auth, signal, 1_000, async () => {
        if (++checks === 2) throw new Error("account changed");
      }),
    /account changed/u,
  );
  assert.equal(vi.mocked(httpsGet).mock.calls.length, 1);
});

test("rejects redirects, denial, oversized and non-JSON replies without exposing body or host", async () => {
  const auth = await resolveFixture();
  assert.ok(auth);
  const secretBody = `body-marker https://${tenant} ${credential.refresh}`;
  for (const [status, body] of [
    [302, secretBody],
    [403, secretBody],
    [429, secretBody],
    [200, secretBody],
    [200, Buffer.alloc(512 * 1024 + 1)],
  ] as const) {
    vi.mocked(httpsGet).mockClear();
    reply(status, body);
    await assert.rejects(
      () => queryProviderUsage(adapter, auth, new AbortController().signal, 1_000, async () => {}),
      (error: Error) =>
        error.message.includes("GitHub Copilot Enterprise") &&
        !error.message.includes("body-marker") &&
        !error.message.includes(tenant) &&
        !error.message.includes(credential.refresh),
    );
    assert.equal(vi.mocked(httpsGet).mock.calls.length, 1);
  }
});

test("never turns an unproven allowance into a personal denominator", () => {
  for (const budget of [
    { unlimited: true, entitlement: 100, remaining: 90, percent_remaining: 90 },
    { unlimited: false, entitlement: -1, remaining: 90, percent_remaining: 90 },
    { unlimited: "unknown", entitlement: 100, remaining: 90, percent_remaining: 90 },
    { unlimited: false, entitlement: 100, remaining: 190, percent_remaining: 2 },
    { unlimited: false, entitlement: 100, remaining: 99.875, percent_remaining: 99.875 },
  ]) {
    const report = normalizeCopilotEnterpriseUsage(
      {
        ...fixture,
        quota_snapshots: { premium_interactions: { ...fixture.quota_snapshots.premium_interactions, ...budget } },
      },
      now,
    );
    assert.deepEqual(report.buckets, [
      {
        id: "ai-credits",
        label: "AI credits",
        unit: "count",
        period: "monthly",
        resetsAt: Date.parse(fixture.quota_reset_date_utc) / 1_000,
      },
    ]);
    assert.deepEqual(report.metrics, [{ id: "credits-used", label: "Credits used", value: 0.125, unit: "count" }]);
  }
});

test("requires explicit numeric token-billed credits; accepts real zero but no invented amount or reset", () => {
  for (const snapshot of [
    { token_based_billing: true, entitlement: 100, remaining: 100 },
    { token_based_billing: false, credits_used: 15 },
    { token_based_billing: true, credits_used: "15" },
    { token_based_billing: true, credits_used: -1 },
  ]) {
    assert.throws(
      () => normalizeCopilotEnterpriseUsage({ quota_snapshots: { premium_interactions: snapshot } }, now),
      /did not report personal AI credit usage/u,
    );
  }
  const report = normalizeCopilotEnterpriseUsage(
    {
      quota_reset_date_utc: "2030-02-30T00:00:00Z",
      quota_reset_date: "untrusted",
      quota_snapshots: { premium_interactions: { token_based_billing: true, credits_used: 0 } },
    },
    now,
  );
  assert.equal(report.metrics[0]?.value, 0);
  assert.deepEqual(report.buckets, []);
});
