import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
  type UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import type { AcpRegistrySettings } from "../settings.ts";

/** Devin CLI's committed ACU meter converts API list-price USD at $2.00 per ACU. */
export const DEFAULT_DEVIN_USD_PER_ACU = 2;

const DEVIN_EFFORT_SUFFIX = /-(?:none|low|medium|high|xhigh|max)$/i;
const DEVIN_VERSION_DASH = /^((?:gpt|gemini)-\d+)-(\d+)(-.+)?$/i;
const MESSAGE_PAGE_SIZE = 64;

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeEpochMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1_000_000_000_000 ? Math.trunc(value) : Math.trunc(value * 1000);
}

export function resolveDevinUsdPerAcu(environment: NodeJS.ProcessEnv): number {
  const raw = environment["T3_DEVIN_USD_PER_ACU"]?.trim();
  if (!raw) return DEFAULT_DEVIN_USD_PER_ACU;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DEVIN_USD_PER_ACU;
}

export function isDevinAcpSettings(settings: AcpRegistrySettings | undefined): boolean {
  if (settings === undefined) return false;
  if (settings.source !== "local") {
    return settings.agentId.trim().toLowerCase() === "devin";
  }
  const base = settings.commandPath.split(/[\\/]/).pop() ?? "";
  return /^devin(\.exe|\.cmd)?$/i.test(base);
}

export function normalizeDevinRateModel(model: string): {
  readonly rateModel: string | undefined;
  readonly speed: UsageSpeed;
} {
  const trimmed = model.trim();
  if (trimmed.length === 0) return { rateModel: undefined, speed: "standard" };
  let candidate = trimmed;
  let speed: UsageSpeed = "standard";
  if (/-lightning$/i.test(candidate)) {
    speed = "ultrafast";
    candidate = candidate.slice(0, -"-lightning".length);
  } else if (/-fast$/i.test(candidate)) {
    speed = "fast";
    candidate = candidate.slice(0, -"-fast".length);
  }
  candidate = candidate.replace(DEVIN_EFFORT_SUFFIX, "");
  candidate = candidate.replace(DEVIN_VERSION_DASH, "$1.$2$3");
  return {
    rateModel: candidate.length > 0 && candidate !== trimmed ? candidate : undefined,
    speed,
  };
}

export function parseDevinMessageNode(
  source: string,
  fallback: {
    readonly sessionId?: string;
    readonly nodeId?: number;
    readonly sessionModel?: string;
    readonly timestampMs?: number;
  } = {},
  usdPerAcu = DEFAULT_DEVIN_USD_PER_ACU,
): UsageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  const row = object(parsed);
  if (row.role !== "assistant") return null;
  const metrics = object(row.metrics);
  const totals = {
    uncachedInputTokens: tokenCount(metrics.input_tokens),
    cachedInputTokens: tokenCount(metrics.cache_read_tokens),
    cacheCreationTokens: tokenCount(metrics.cache_creation_tokens),
    outputTokens: tokenCount(metrics.output_tokens),
    reasoningTokens: 0,
  };
  const acu = finiteNonNegative(row.committed_acu_cost);
  if (totalTokens(totals) === 0 && (acu === null || acu <= 0)) return null;
  const model = text(row.generation_model) || text(fallback.sessionModel);
  const timestampMs = parseTimestampMs(row.created_at) ?? fallback.timestampMs ?? null;
  if (!model || timestampMs === null || !Number.isFinite(timestampMs)) return null;
  const requestId = text(row.request_id);
  const sessionId = fallback.sessionId ?? "";
  const { rateModel, speed } = normalizeDevinRateModel(model);
  return {
    provider: "devin",
    timestampMs,
    model,
    ...(rateModel === undefined ? {} : { rateModel }),
    sessionId,
    totals,
    reportedCostUsd: acu !== null ? acu * usdPerAcu : null,
    speed,
    dedupeKey: requestId
      ? `devin:${requestId}`
      : sessionId && fallback.nodeId !== undefined
        ? `devin:${sessionId}:${fallback.nodeId}`
        : null,
  };
}

export interface DevinUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

interface CachedRow {
  readonly size: unknown;
  readonly createdMs: number;
  readonly record: UsageRecord | null;
}

// Parsed rows by database path, then row_id, so unchanged rows are not re-read on refresh.
const rowCache = new Map<string, { version: string; rows: Map<number, CachedRow> }>();
const scanLock = Semaphore.makeUnsafe(1);

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";

const isSymbolicLink = Effect.fnUntraced(function* (targetPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.isSuccess(fileSystem.readLink(targetPath));
});

const fileStatIfRegular = Effect.fn("devinFileStatIfRegular")(function* (targetPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (yield* isSymbolicLink(targetPath)) return Option.none<FileSystem.File.Info>();
  return yield* fileSystem.stat(targetPath).pipe(
    Effect.map((info) => (info.type === "File" ? Option.some(info) : Option.none())),
    Effect.catchTags({
      PlatformError: (cause) => (isNotFound(cause) ? Effect.succeedNone : Effect.fail(cause)),
    }),
  );
});

export const readDevinUsage = Effect.fn("readDevinUsage")(function* (
  root: string,
  sinceMs: number,
  retentionCutoffMs = sinceMs,
  usdPerAcu = DEFAULT_DEVIN_USD_PER_ACU,
): Effect.fn.Return<DevinUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dbPath = path.join(root, "sessions.db");
  let error = false;

  const mainOpt = yield* fileStatIfRegular(dbPath).pipe(
    Effect.catchTags({
      PlatformError: () => {
        error = true;
        return Effect.succeedNone;
      },
    }),
  );
  if (Option.isNone(mainOpt)) {
    return { files: [], missing: !error, error };
  }

  const walOpt = yield* Effect.option(fileSystem.stat(`${dbPath}-wal`));
  const stamp = (info: Option.Option<FileSystem.File.Info>) =>
    Option.match(info, {
      onNone: () => "none",
      onSome: (stat) => `${stat.size}:${Option.getOrNull(stat.mtime)?.getTime()}`,
    });
  const mainStat = mainOpt.value;
  const version = `${mainStat.dev}:${Option.getOrNull(mainStat.ino)}:${Option.getOrNull(mainStat.birthtime)?.getTime()}/${stamp(mainOpt)}/${stamp(walOpt)}/${usdPerAcu}`;

  const file = { path: dbPath, records: [] as UsageRecord[] };
  const seen = new Map<string, number>();
  const append = (record: UsageRecord | null) => {
    if (record === null || record.timestampMs < sinceMs) return;
    if (record.dedupeKey !== null) {
      const existingIndex = seen.get(record.dedupeKey);
      if (existingIndex !== undefined) {
        const held = file.records[existingIndex]!;
        const reportedCostUsd =
          held.reportedCostUsd === null || record.reportedCostUsd === null
            ? (held.reportedCostUsd ?? record.reportedCostUsd)
            : Math.max(held.reportedCostUsd, record.reportedCostUsd);
        file.records[existingIndex] = {
          ...held,
          totals: {
            uncachedInputTokens: Math.max(
              held.totals.uncachedInputTokens,
              record.totals.uncachedInputTokens,
            ),
            cachedInputTokens: Math.max(
              held.totals.cachedInputTokens,
              record.totals.cachedInputTokens,
            ),
            cacheCreationTokens: Math.max(
              held.totals.cacheCreationTokens,
              record.totals.cacheCreationTokens,
            ),
            outputTokens: Math.max(held.totals.outputTokens, record.totals.outputTokens),
            reasoningTokens: Math.max(held.totals.reasoningTokens, record.totals.reasoningTokens),
          },
          reportedCostUsd,
        };
        return;
      }
      seen.set(record.dedupeKey, file.records.length);
    }
    file.records.push(record);
  };

  let databaseRows = 0;
  let databasePages = 0;
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tables = new Set(
      (yield* sql.unsafe<{ readonly name: unknown }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )).map((row) => row.name),
    );
    if (!tables.has("message_nodes")) {
      error = true;
      return;
    }
    const hasSessions = tables.has("sessions");
    const listed = (yield* sql.unsafe<{
      readonly row_id: number;
      readonly size: unknown;
      readonly created_at: unknown;
    }>(
      `SELECT row_id, octet_length(chat_message) AS size, created_at
       FROM message_nodes
       WHERE (CASE WHEN created_at > 1000000000000 THEN created_at ELSE created_at * 1000 END) >= ?
       ORDER BY row_id`,
      [sinceMs],
    )).map((row) => ({
      row_id: row.row_id,
      size: row.size,
      createdMs: normalizeEpochMs(row.created_at) ?? 0,
    }));
    databaseRows += listed.length;

    const previous = rowCache.get(dbPath);
    const reusable = previous?.version === version ? previous.rows : undefined;
    const cached = new Map<number, CachedRow>();
    const misses: typeof listed = [];
    for (const row of listed) {
      const hit = reusable?.get(row.row_id);
      if (hit && hit.size === row.size) cached.set(row.row_id, hit);
      else misses.push(row);
    }

    const validAssistant = `CASE WHEN typeof(m.chat_message) = 'text' AND json_valid(m.chat_message)
      THEN m.chat_message ->> '$.role' = 'assistant' END`;
    for (let start = 0; start < misses.length; start += MESSAGE_PAGE_SIZE) {
      const page = misses.slice(start, start + MESSAGE_PAGE_SIZE);
      databasePages++;
      const rows = yield* sql
        .unsafe<{
          readonly row_id: number;
          readonly session_id: unknown;
          readonly node_id: unknown;
          readonly created_at: unknown;
          readonly session_model: unknown;
          readonly data: unknown;
        }>(
          `SELECT m.row_id, m.session_id, m.node_id, m.created_at,
             ${hasSessions ? "s.model" : "NULL"} AS session_model,
             json_object(
               'role', m.chat_message ->> '$.role',
               'request_id', m.chat_message ->> '$.metadata.request_id',
               'created_at', m.chat_message ->> '$.metadata.created_at',
               'generation_model', m.chat_message ->> '$.metadata.generation_model',
               'metrics', m.chat_message -> '$.metadata.metrics',
               'committed_acu_cost', m.chat_message -> '$.metadata.committed_acu_cost'
             ) AS data
           FROM message_nodes m
           ${hasSessions ? "LEFT JOIN sessions s ON s.id = m.session_id" : ""}
           WHERE m.row_id IN (${page.map(() => "?").join(", ")}) AND ${validAssistant}
           ORDER BY m.row_id`,
          page.map((row) => row.row_id),
        )
        .pipe(Effect.withTracerEnabled(false));
      const parsed = new Map<number, UsageRecord | null>();
      for (const row of rows) {
        const fallbackTimestamp = normalizeEpochMs(row.created_at);
        parsed.set(
          row.row_id,
          parseDevinMessageNode(
            text(row.data),
            {
              sessionId: text(row.session_id),
              ...(typeof row.node_id === "number" ? { nodeId: row.node_id } : {}),
              sessionModel: text(row.session_model),
              ...(fallbackTimestamp !== null ? { timestampMs: fallbackTimestamp } : {}),
            },
            usdPerAcu,
          ),
        );
      }
      for (const row of page) {
        cached.set(row.row_id, {
          size: row.size,
          createdMs: row.createdMs,
          record: parsed.get(row.row_id) ?? null,
        });
      }
      yield* Effect.yieldNow;
    }

    for (const row of listed) {
      append(cached.get(row.row_id)?.record ?? null);
    }
    for (const [rowId, entry] of reusable ?? []) {
      if (entry.createdMs < sinceMs && entry.createdMs >= retentionCutoffMs) {
        cached.set(rowId, entry);
      }
    }
    rowCache.set(dbPath, { version, rows: cached });
  }).pipe(
    (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: dbPath, readonly: true, readerWorker: true }),
    ),
    Effect.catchTags({
      SqlError: () => {
        error = true;
        return Effect.void;
      },
    }),
  );

  yield* Effect.annotateCurrentSpan({
    "usage.database_rows": databaseRows,
    "usage.database_pages": databasePages,
  });
  return { files: [file], missing: false, error };
}, scanLock.withPermit);

export function resolveEffectiveHomeDirectory(
  environment: NodeJS.ProcessEnv,
  hostHomeDirectory: string,
  path: Path.Path,
): string {
  for (const candidate of [environment["HOME"], environment["USERPROFILE"]]) {
    const trimmed = candidate?.trim();
    if (trimmed && path.isAbsolute(trimmed)) return trimmed;
  }
  return hostHomeDirectory;
}

const resolveDevinCliDataDirs = Effect.fn("resolveDevinCliDataDirs")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = resolveEffectiveHomeDirectory(
    environment,
    yield* HostProcess.HomeDirectory,
    path,
  );
  const explicit = environment["DEVIN_CLI_DATA_DIR"]?.trim();
  const dataDir = environment["DEVIN_DATA_DIR"]?.trim();
  const xdgDataHome = environment["XDG_DATA_HOME"]?.trim();
  const candidates = explicit
    ? [explicit]
    : dataDir
      ? [path.join(dataDir, "cli")]
      : [
          path.join(
            xdgDataHome && path.isAbsolute(xdgDataHome)
              ? xdgDataHome
              : path.join(homeDirectory, ".local", "share"),
            "devin",
            "cli",
          ),
        ];
  const canonical = new Set<string>();
  for (const root of candidates) {
    const resolved = path.resolve(expandHomePath(root, homeDirectory));
    canonical.add(yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)));
  }
  return [...canonical];
});

export type DevinUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const devinUsageReader: ProviderUsageReader<AcpRegistrySettings, DevinUsageReaderEnv> = {
  kind: "scan",
  provider: "devin",
  rateModel: (model) => normalizeDevinRateModel(model).rateModel ?? model,
  scan: Effect.fn("devinUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
  }) {
    const roots = new Map<string, number>();
    for (const instance of instances) {
      if (instance.configured && !isDevinAcpSettings(instance.config)) continue;
      const usdPerAcu = resolveDevinUsdPerAcu(instance.environment);
      for (const root of yield* resolveDevinCliDataDirs(instance.environment)) {
        if (!roots.has(root)) roots.set(root, usdPerAcu);
      }
    }
    return yield* Effect.forEach(
      roots.entries(),
      ([dir, usdPerAcu]) =>
        readDevinUsage(dir, windowStartMs, retentionCutoffMs, usdPerAcu).pipe(
          Effect.map((result) => ({
            dir,
            files: result.missing && !result.error ? null : result.files,
            status: result.error ? ("partial" as const) : ("ok" as const),
            ...(result.error ? { message: "Some Devin history could not be read." } : {}),
          })),
        ),
      { concurrency: "unbounded" },
    );
  }),
};
