import { sha256 } from "@noble/hashes/sha2";
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  DEFAULT_DEVIN_USD_PER_ACU,
  resolveDevinUsdPerAcu,
  resolveEffectiveHomeDirectory,
} from "./devinUsage.ts";

const DevinUserStatusResponse = Schema.Struct({
  userStatus: Schema.optional(
    Schema.Struct({
      email: Schema.optional(Schema.String),
      teamId: Schema.optional(Schema.String),
      userId: Schema.optional(Schema.String),
      planStatus: Schema.optional(
        Schema.Struct({
          planStart: Schema.optional(Schema.String),
          planEnd: Schema.optional(Schema.String),
          acuConsumed: Schema.optional(Schema.Number),
          acuLimit: Schema.optional(Schema.Number),
          primaryAcuLimit: Schema.optional(Schema.Number),
          planInfo: Schema.optional(
            Schema.Struct({
              planName: Schema.optional(Schema.String),
              billingStrategy: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
  planInfo: Schema.optional(
    Schema.Struct({
      planName: Schema.optional(Schema.String),
      billingStrategy: Schema.optional(Schema.String),
    }),
  ),
});

export interface DevinCredentials {
  readonly apiKey: string;
  readonly apiServerUrl: string;
  readonly devinWebappHost?: string | undefined;
}

export interface DevinUsageLimitsResult {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly email?: string | undefined;
  readonly plan?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly tokenFingerprint?: string | undefined;
  readonly authCleared?: true;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized.endsWith(".localhost")
  );
}

function parseSafeApiServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") {
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  }
  if (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname)) {
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  }
  return null;
}

export function parseDevinCredentialsToml(contents: string): DevinCredentials | null {
  const values = new Map<string, string>();
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Devin CLI stores auth fields in the top-level TOML table; stop before nested tables
    // so a later section cannot overwrite top-level credentials or endpoints.
    if (line.startsWith("[")) break;
    const match = /^([A-Za-z0-9_]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(line);
    if (!match) continue;
    values.set(match[1]!, match[2]!.replace(/\\(["\\])/g, "$1"));
  }
  const apiKey = values.get("windsurf_api_key")?.trim() ?? "";
  const apiServerUrl = parseSafeApiServerUrl(values.get("api_server_url") ?? "");
  if (!apiKey || apiServerUrl === null) return null;
  const devinWebappHost = values.get("devin_webapp_host")?.trim();
  return {
    apiKey,
    apiServerUrl,
    ...(devinWebappHost ? { devinWebappHost } : {}),
  };
}

function formatCompactUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0";
  if (amount >= 100) {
    return `$${Math.round(amount).toLocaleString("en-US")}`;
  }
  return `$${amount.toFixed(2)}`;
}

export function formatDevinAcuWindowLabel(
  acuConsumed: number,
  acuLimit: number,
  usdPerAcu = DEFAULT_DEVIN_USD_PER_ACU,
): string {
  const spentUsd = formatCompactUsd(Math.max(0, acuConsumed) * usdPerAcu);
  const limitUsd = formatCompactUsd(Math.max(0, acuLimit) * usdPerAcu);
  return `Monthly (${spentUsd} / ${limitUsd})`;
}

function fingerprintText(value: string): string {
  return Array.from(sha256(new TextEncoder().encode(value)).slice(0, 8), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function devinUserStatusToLimits(
  response: typeof DevinUserStatusResponse.Type,
  checkedAt: string,
  options?: {
    readonly usdPerAcu?: number;
    readonly credentialFingerprint?: string;
    readonly tokenFingerprint?: string;
  },
): DevinUsageLimitsResult {
  const usdPerAcu = options?.usdPerAcu ?? DEFAULT_DEVIN_USD_PER_ACU;
  const userStatus = response.userStatus;
  const planStatus = userStatus?.planStatus;
  const email = userStatus?.email?.trim() || undefined;
  const userId = userStatus?.userId?.trim() || undefined;
  const workspaceId = userStatus?.teamId?.trim() || undefined;
  const plan =
    planStatus?.planInfo?.planName?.trim() || response.planInfo?.planName?.trim() || undefined;
  const accountFingerprint = userId
    ? fingerprintText(`devin-user:${userId}`)
    : options?.credentialFingerprint;

  const acuLimit =
    typeof planStatus?.acuLimit === "number" &&
    Number.isFinite(planStatus.acuLimit) &&
    planStatus.acuLimit > 0
      ? planStatus.acuLimit
      : typeof planStatus?.primaryAcuLimit === "number" &&
          Number.isFinite(planStatus.primaryAcuLimit) &&
          planStatus.primaryAcuLimit > 0
        ? planStatus.primaryAcuLimit
        : null;
  const acuConsumed =
    typeof planStatus?.acuConsumed === "number" &&
    Number.isFinite(planStatus.acuConsumed) &&
    planStatus.acuConsumed >= 0
      ? planStatus.acuConsumed
      : 0;

  if (acuLimit === null) {
    return {
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(options?.tokenFingerprint ? { tokenFingerprint: options.tokenFingerprint } : {}),
    };
  }

  const endDate = planStatus?.planEnd ? DateTime.make(planStatus.planEnd) : Option.none();
  const startDate = planStatus?.planStart ? DateTime.make(planStatus.planStart) : Option.none();
  const resetsAt = Option.isSome(endDate) ? DateTime.formatIso(endDate.value) : undefined;
  const windowDurationMins =
    Option.isSome(endDate) && Option.isSome(startDate)
      ? Math.max(
          0,
          Math.round(
            (DateTime.toEpochMillis(endDate.value) - DateTime.toEpochMillis(startDate.value)) /
              60_000,
          ),
        )
      : 0;

  const spentUsd = Math.max(0, acuConsumed) * usdPerAcu;
  const limitUsd = Math.max(0, acuLimit) * usdPerAcu;
  const window: ServerProviderUsageWindow = {
    id: "monthly_acu",
    kind: "monthly",
    label: formatDevinAcuWindowLabel(acuConsumed, acuLimit, usdPerAcu),
    usedPercent: clampPercent((acuConsumed / acuLimit) * 100),
    spentUsd,
    limitUsd,
    ...(resetsAt ? { resetsAt } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };

  return {
    usageLimits: {
      ...makeUsageLimits({ checkedAt, windows: [window] }),
      ...(accountFingerprint ? { credentialFingerprint: accountFingerprint } : {}),
    },
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(options?.tokenFingerprint ? { tokenFingerprint: options.tokenFingerprint } : {}),
  };
}

const resolveDevinCredentialsPath = Effect.fn("resolveDevinCredentialsPath")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const homeDirectory = resolveEffectiveHomeDirectory(
    environment,
    yield* HostProcess.HomeDirectory,
    path,
  );
  const dataDir = environment["DEVIN_DATA_DIR"]?.trim();
  if (dataDir) {
    return path.resolve(expandHomePath(dataDir, homeDirectory), "credentials.toml");
  }
  const xdgDataHome = environment["XDG_DATA_HOME"]?.trim();
  const base =
    xdgDataHome && path.isAbsolute(xdgDataHome)
      ? xdgDataHome
      : path.join(homeDirectory, ".local", "share");
  return path.resolve(path.join(base, "devin", "credentials.toml"));
});

export const readDevinUsageLimits = Effect.fn("readDevinUsageLimits")(function* (
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<
  DevinUsageLimitsResult,
  never,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fileSystem = yield* FileSystem.FileSystem;
  const credentialsPath = yield* resolveDevinCredentialsPath(environment);
  const raw = yield* fileSystem.readFileString(credentialsPath).pipe(Effect.option);
  if (Option.isNone(raw)) {
    return {
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
      authCleared: true,
    };
  }
  const credentials = parseDevinCredentialsToml(raw.value);
  if (credentials === null) {
    return {
      usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
      authCleared: true,
    };
  }

  const usdPerAcu = resolveDevinUsdPerAcu(environment);
  const tokenFingerprint = fingerprintText(credentials.apiKey);

  return yield* Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(
      HttpClientRequest.post(
        `${credentials.apiServerUrl}/exa.seat_management_pb.SeatManagementService/GetUserStatus`,
      ).pipe(
        HttpClientRequest.setHeaders({
          "connect-protocol-version": "1",
        }),
        HttpClientRequest.bodyJsonUnsafe({
          metadata: {
            apiKey: credentials.apiKey,
            ideName: "devin-cli",
            ideVersion: "1.0.0",
            extensionVersion: "1.0.0",
          },
        }),
      ),
    );
    if (response.status === 401 || response.status === 403) {
      return {
        usageLimits: makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
        authCleared: true,
      } satisfies DevinUsageLimitsResult;
    }
    const body = yield* HttpClientResponse.schemaBodyJson(DevinUserStatusResponse)(
      yield* HttpClientResponse.filterStatusOk(response),
    );
    return devinUserStatusToLimits(body, checkedAt, {
      usdPerAcu,
      credentialFingerprint: tokenFingerprint,
      tokenFingerprint,
    });
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => ({
      usageLimits: {
        ...makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: "Devin could not read usage limits.",
        }),
        credentialFingerprint: tokenFingerprint,
      },
      tokenFingerprint,
    })),
  );
});
