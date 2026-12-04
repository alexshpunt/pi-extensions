import { get as httpsGet } from "node:https";
import { abortError } from "../core.js";
import type { PiModel, ResolvedUsageAuth, UsageReport, UsageRequestGuard } from "../types.js";

export interface GitHubCopilotEnterpriseAuth {
  tenant: string;
  expires: number;
}

type RuntimeAuth = NonNullable<ResolvedUsageAuth["auth"]>;
type CopilotRuntime = {
  source?: string;
  providerAuth?: RuntimeAuth;
  modelAuth?: RuntimeAuth;
  catalogBaseUrl?: string;
  customProvider: boolean;
};

const tenantLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const tenantPattern = new RegExp(`^(?:https://)?(${tenantLabel}\\.ghe\\.com)/?$`, "iu");
const inferencePattern = new RegExp(`^https://copilot-(?:api|proxy)\\.(${tenantLabel}\\.ghe\\.com)/?$`, "iu");
const githubUserToken = /^(?:gho|ghu)_[A-Za-z0-9]{36,255}$/u;
const catalogOrigin = /^https:\/\/api\.individual\.githubcopilot\.com\/?$/u;
const accountPath = "/copilot_internal/user";
const maxPayloadBytes = 512 * 1024;

function matchHost(pattern: RegExp, value: unknown): string | undefined {
  // Keep the ASCII comparison exact: Unicode case folding can normalize a different slug.
  if (typeof value !== "string" || value !== value.trim() || /[^\x20-\x7e]/u.test(value)) return undefined;
  const host = pattern.exec(value)?.[1]?.toLowerCase();
  // IDNA names are not GitHub-assigned enterprise slugs.
  return host && !host.startsWith("xn--") ? host : undefined;
}

export function copilotEnterpriseInferenceTenant(value: unknown): string | undefined {
  return matchHost(inferencePattern, value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

// Pi 1.8's native Copilot model catalog includes this client metadata on every
// model. It is an allowlist for verification only, never sent to the account API.
const nativeCopilotHeaders: Readonly<Record<string, string>> = {
  "user-agent": "GitHubCopilotChat/0.35.0",
  "editor-version": "vscode/1.107.0",
  "editor-plugin-version": "copilot-chat/0.35.0",
  "copilot-integration-id": "vscode-chat",
};

function trustedModelHeaders(headers: RuntimeAuth["headers"]): boolean {
  const values = Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const);
  return (
    values.length === 0 ||
    (values.length === Object.keys(nativeCopilotHeaders).length &&
      new Set(values.map(([name]) => name)).size === values.length &&
      values.every(
        ([name, value]) => Object.hasOwn(nativeCopilotHeaders, name) && nativeCopilotHeaders[name] === value,
      ))
  );
}

/** Never infer the account host from the inference URL, an override or a token's contents. */
export function resolveCopilotEnterpriseAuth(
  model: PiModel,
  runtime: CopilotRuntime,
  activeAccess: string,
  candidates: readonly unknown[],
  isPublicDomain: (value: string) => boolean,
): ResolvedUsageAuth | undefined {
  const matching = candidates.map(asRecord).filter((value) => value?.type === "oauth" && value.access === activeAccess);
  // A tenant-marked credential must not fall through to the public request, even if its URL is invalid.
  const declaresTenant = matching.some(
    ({ enterpriseUrl } = {}) =>
      enterpriseUrl !== undefined &&
      enterpriseUrl !== "" &&
      !(typeof enterpriseUrl === "string" && isPublicDomain(enterpriseUrl)),
  );
  if (
    !declaresTenant &&
    ![runtime.providerAuth?.baseUrl, runtime.modelAuth?.baseUrl, runtime.catalogBaseUrl, model.baseUrl].some(
      copilotEnterpriseInferenceTenant,
    )
  )
    return undefined;

  const unsafe = () => new Error("GitHub Copilot Enterprise usage requires an unambiguous, matching Pi OAuth sign-in.");
  const provider = runtime.providerAuth;
  const tenant = copilotEnterpriseInferenceTenant(provider?.baseUrl);
  const modelAuth = runtime.modelAuth;
  if (
    runtime.customProvider ||
    runtime.source !== "OAuth" ||
    !tenant ||
    !provider ||
    provider.apiKey !== activeAccess ||
    Object.keys(provider.headers ?? {}).length > 0
  )
    throw unsafe();
  if (
    !modelAuth ||
    modelAuth.apiKey !== activeAccess ||
    copilotEnterpriseInferenceTenant(modelAuth.baseUrl) !== tenant ||
    !trustedModelHeaders(modelAuth.headers)
  )
    throw unsafe();
  // The native catalog is public; the runtime auth above must be tenant-specific regardless.
  if (
    ![model.baseUrl, runtime.catalogBaseUrl].every(
      (url) => url === undefined || catalogOrigin.test(url) || copilotEnterpriseInferenceTenant(url) === tenant,
    )
  )
    throw unsafe();
  if (
    !["openai-completions", "openai-responses", "anthropic-messages"].includes(model.api) ||
    !trustedModelHeaders(model.headers)
  )
    throw unsafe();

  let account: { token: string; expires: number } | undefined;
  for (const candidate of matching) {
    if (!candidate) continue;
    const { enterpriseUrl, refresh, expires } = candidate;
    if (
      matchHost(tenantPattern, enterpriseUrl) !== tenant ||
      typeof refresh !== "string" ||
      !githubUserToken.test(refresh) ||
      refresh === activeAccess ||
      typeof expires !== "number" ||
      !Number.isSafeInteger(expires) ||
      expires <= Date.now()
    )
      throw unsafe();
    if (account && (account.token !== refresh || account.expires !== expires)) throw unsafe();
    account = { token: refresh, expires };
  }
  if (!account) throw unsafe();
  return {
    apiKey: account.token,
    headers: {},
    fingerprint: "",
    secrets: [account.token, activeAccess],
    model,
    copilotEnterprise: { tenant, expires: account.expires },
  };
}

/** A single direct TLS request. Do not follow redirects, forward runtime headers, or expose response text. */
export async function queryCopilotEnterpriseUsage(
  auth: ResolvedUsageAuth,
  signal: AbortSignal,
  timeoutMs: number,
  guard: UsageRequestGuard | undefined,
): Promise<UsageReport> {
  const account = auth.copilotEnterprise;
  if (
    !guard ||
    !account ||
    !auth.apiKey ||
    !githubUserToken.test(auth.apiKey) ||
    matchHost(tenantPattern, account.tenant) !== account.tenant
  ) {
    throw new Error("GitHub Copilot Enterprise usage requires verified request-boundary authentication.");
  }
  const deadline = AbortSignal.timeout(timeoutMs);
  const requestSignal = AbortSignal.any([signal, deadline]);
  await guard();
  if (signal.aborted) throw abortError();
  if (deadline.aborted) throw new Error("GitHub Copilot Enterprise usage request timed out.");
  if (account.expires <= Date.now()) throw new Error("GitHub Copilot Enterprise sign-in has expired.");

  const endpoint = new URL(`https://api.${account.tenant}${accountPath}`);
  let payload: unknown;
  try {
    payload = await readAccountSnapshot(endpoint, auth.apiKey, requestSignal);
  } catch (error) {
    if (signal.aborted) throw abortError();
    if (deadline.aborted) throw new Error("GitHub Copilot Enterprise usage request timed out.");
    throw error;
  }
  await guard();
  if (signal.aborted) throw abortError();
  if (deadline.aborted) throw new Error("GitHub Copilot Enterprise usage request timed out.");
  return normalizeCopilotEnterpriseUsage(payload, Date.now());
}

async function readAccountSnapshot(endpoint: URL, access: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const transportError = () => new Error("GitHub Copilot Enterprise usage could not reach the account service.");
    const request = httpsGet(
      endpoint,
      {
        agent: false,
        rejectUnauthorized: true,
        signal,
        headers: {
          Accept: "application/json",
          Authorization: `token ${access}`,
          "X-GitHub-Api-Version": "2025-04-01",
          "User-Agent": "pi-usage",
        },
      },
      (response) => {
        response.on("error", () => reject(transportError()));
        const status = response.statusCode;
        if (status !== 200) {
          reject(
            new Error(
              status === 401 || status === 403
                ? "GitHub Copilot Enterprise usage was denied. Check Pi sign-in and Copilot access."
                : "GitHub Copilot Enterprise account usage is unavailable.",
            ),
          );
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxPayloadBytes) {
            reject(new Error("GitHub Copilot Enterprise quota response was too large."));
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
          } catch {
            reject(new Error("GitHub Copilot Enterprise quota response was invalid."));
          }
        });
      },
    );
    request.on("error", () => reject(transportError()));
  });
}

/** The account endpoint supplies personal consumption, not proof of a personal credit budget. */
export function normalizeCopilotEnterpriseUsage(payload: unknown, capturedAt: number): UsageReport {
  const account = asRecord(payload);
  const snapshot = asRecord(asRecord(account?.quota_snapshots)?.premium_interactions);
  const used = snapshot?.credits_used;
  if (snapshot?.token_based_billing !== true || typeof used !== "number" || !Number.isFinite(used) || used < 0) {
    throw new Error("GitHub Copilot Enterprise did not report personal AI credit usage.");
  }
  const resetsAt = resetTime(account?.quota_reset_date_utc) ?? resetTime(account?.quota_reset_date);
  return {
    providerId: "github-copilot",
    providerName: "GitHub Copilot",
    capturedAt,
    source: "github-copilot-enterprise-user",
    semantics: { kind: "consumer-subscription", label: "GitHub Copilot personal AI credit usage" },
    buckets:
      resetsAt === undefined
        ? []
        : [
            {
              id: "ai-credits",
              label: "AI credits",
              unit: "count",
              period: "monthly",
              resetsAt,
            },
          ],
    metrics: [{ id: "credits-used", label: "Credits used", value: used, unit: "count" }],
  };
}

function resetTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match =
    /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/u.exec(
      value,
    );
  if (!match) return undefined;
  const calendarDate = Date.parse(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(calendarDate) || new Date(calendarDate).toISOString().slice(0, 10) !== match[1])
    return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.floor(milliseconds / 1_000) : undefined;
}
