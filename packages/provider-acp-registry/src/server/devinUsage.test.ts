import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { AcpRegistrySettings } from "../settings.ts";
import * as Schema from "effect/Schema";
import {
  DEFAULT_DEVIN_USD_PER_ACU,
  devinUsageReader,
  isDevinAcpSettings,
  normalizeDevinRateModel,
  parseDevinMessageNode,
  readDevinUsage,
  resolveDevinUsdPerAcu,
  resolveEffectiveHomeDirectory,
} from "./devinUsage.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

const initDevinSchema = Effect.fn(function* (db: SqlClient.SqlClient) {
  yield* db.unsafe(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      working_directory TEXT NOT NULL,
      backend_type TEXT NOT NULL,
      model TEXT NOT NULL,
      agent_mode TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL
    )
  `);
  yield* db.unsafe(`
    CREATE TABLE message_nodes (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      node_id INTEGER NOT NULL,
      parent_node_id INTEGER,
      chat_message TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
});

describe("devinUsage helpers", () => {
  it("normalizes effort, speed, and dash-version suffixes for rate lookup", () => {
    assert.deepStrictEqual(normalizeDevinRateModel("gemini-4-neon-xhigh"), {
      rateModel: "gemini-4-neon",
      speed: "standard",
    });
    assert.deepStrictEqual(normalizeDevinRateModel("claude-opus-5-5-xhigh-fast"), {
      rateModel: "claude-opus-5-5",
      speed: "fast",
    });
    assert.deepStrictEqual(normalizeDevinRateModel("gpt-6-1-sol-medium"), {
      rateModel: "gpt-6.1-sol",
      speed: "standard",
    });
    assert.deepStrictEqual(normalizeDevinRateModel("swe-2-1-high-lightning"), {
      rateModel: "swe-2-1",
      speed: "ultrafast",
    });
    assert.deepStrictEqual(normalizeDevinRateModel("switchyard-stage-router"), {
      rateModel: undefined,
      speed: "standard",
    });
  });

  it("identifies Devin registry and local ACP settings", () => {
    assert.isTrue(isDevinAcpSettings(decodeSettings({ source: "registry", agentId: "devin" })));
    assert.isTrue(
      isDevinAcpSettings(
        decodeSettings({ source: "local", commandPath: "/Users/me/.local/bin/devin" }),
      ),
    );
    assert.isFalse(
      isDevinAcpSettings(decodeSettings({ source: "registry", agentId: "kimi-code" })),
    );
    assert.isFalse(
      isDevinAcpSettings(decodeSettings({ source: "local", commandPath: "/usr/bin/kimi" })),
    );
  });

  it("resolves ACU-to-USD rate from T3_DEVIN_USD_PER_ACU with safe fallback", () => {
    assert.strictEqual(resolveDevinUsdPerAcu({}), DEFAULT_DEVIN_USD_PER_ACU);
    assert.strictEqual(resolveDevinUsdPerAcu({ T3_DEVIN_USD_PER_ACU: "1.5" }), 1.5);
    assert.strictEqual(
      resolveDevinUsdPerAcu({ T3_DEVIN_USD_PER_ACU: "-2" }),
      DEFAULT_DEVIN_USD_PER_ACU,
    );
    assert.strictEqual(
      resolveDevinUsdPerAcu({ T3_DEVIN_USD_PER_ACU: "abc" }),
      DEFAULT_DEVIN_USD_PER_ACU,
    );
  });

  it.effect("falls back to absolute USERPROFILE when HOME is relative", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      assert.strictEqual(
        resolveEffectiveHomeDirectory(
          { HOME: "relative-home", USERPROFILE: "/isolated/profile" },
          "/host/home",
          path,
        ),
        "/isolated/profile",
      );
      assert.strictEqual(
        resolveEffectiveHomeDirectory({ HOME: "relative-home" }, "/host/home", path),
        "/host/home",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("converts committed_acu_cost into USD and keeps token channels", () => {
    const record = parseDevinMessageNode(
      JSON.stringify({
        role: "assistant",
        request_id: "req-1",
        created_at: "2026-12-02T16:43:16.294137Z",
        generation_model: "gemini-4-neon-xhigh",
        metrics: {
          input_tokens: 6779,
          cache_read_tokens: 129883,
          cache_creation_tokens: null,
          output_tokens: 318,
        },
        committed_acu_cost: 0.0222945,
      }),
      { sessionId: "session-a", nodeId: 10 },
      2,
    );
    assert.isNotNull(record);
    assert.strictEqual(record!.provider, "devin");
    assert.strictEqual(record!.model, "gemini-4-neon-xhigh");
    assert.strictEqual(record!.rateModel, "gemini-4-neon");
    assert.strictEqual(record!.dedupeKey, "devin:req-1");
    assert.deepStrictEqual(record!.totals, {
      uncachedInputTokens: 6779,
      cachedInputTokens: 129883,
      cacheCreationTokens: 0,
      outputTokens: 318,
      reasoningTokens: 0,
    });
    assert.closeTo(record!.reportedCostUsd!, 0.044589, 1e-6);
  });
});

describe("readDevinUsage", () => {
  it.effect("reads sessions.db, deduplicates request_id pairs, and converts ACU to USD", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-test-" });
      const db = yield* openDatabase(path.join(dir, "sessions.db"));
      yield* initDevinSchema(db);
      const tsSec = Math.floor(Date.parse("2026-12-02T16:40:00Z") / 1000);
      yield* db.unsafe(
        "INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ["sess-1", "/repo", "local", "gemini-4-neon-xhigh", "code", tsSec, tsSec],
      );
      const userMsg = JSON.stringify({ role: "user", content: "hello" });
      const firstAssistant = JSON.stringify({
        role: "assistant",
        content: "working",
        metadata: {
          request_id: "req-dup",
          created_at: "2026-12-02T16:40:10Z",
          generation_model: "gemini-4-neon-xhigh",
          metrics: { input_tokens: 1000, cache_read_tokens: 5000, output_tokens: 200 },
          committed_acu_cost: 0.01,
        },
      });
      const secondAssistant = JSON.stringify({
        role: "assistant",
        content: "working",
        metadata: {
          request_id: "req-dup",
          created_at: "2026-12-02T16:40:10Z",
          generation_model: "gemini-4-neon-xhigh",
          metrics: { input_tokens: 1200, cache_read_tokens: 5000, output_tokens: 250 },
          committed_acu_cost: 0.015,
        },
      });
      const thirdAssistant = JSON.stringify({
        role: "assistant",
        content: "done",
        metadata: {
          request_id: "req-router",
          created_at: "2026-12-02T16:41:00Z",
          generation_model: "switchyard-stage-router",
          metrics: { input_tokens: 500, cache_creation_tokens: 1000, output_tokens: 50 },
          committed_acu_cost: 0.1,
        },
      });
      yield* db.unsafe(
        "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)",
        [
          "sess-1",
          1,
          userMsg,
          tsSec,
          "sess-1",
          2,
          firstAssistant,
          tsSec + 10,
          "sess-1",
          3,
          secondAssistant,
          tsSec + 10,
          "sess-1",
          4,
          thirdAssistant,
          tsSec + 60,
        ],
      );

      const result = yield* readDevinUsage(dir, Date.parse("2026-12-02T00:00:00Z"), 0, 2);
      assert.isFalse(result.missing);
      assert.isFalse(result.error);
      assert.strictEqual(result.files.length, 1);
      const records = result.files[0]!.records;
      assert.strictEqual(records.length, 2);
      assert.strictEqual(records[0]!.dedupeKey, "devin:req-dup");
      assert.strictEqual(records[0]!.totals.uncachedInputTokens, 1200);
      assert.strictEqual(records[0]!.totals.outputTokens, 250);
      assert.closeTo(records[0]!.reportedCostUsd!, 0.03, 1e-6);
      assert.strictEqual(records[1]!.model, "switchyard-stage-router");
      assert.closeTo(records[1]!.reportedCostUsd!, 0.2, 1e-6);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns missing when sessions.db does not exist", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-usage-empty-" });
      const result = yield* readDevinUsage(dir, 0);
      assert.isTrue(result.missing);
      assert.isFalse(result.error);
      assert.deepStrictEqual(result.files, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scans configured Devin instances with custom T3_DEVIN_USD_PER_ACU and skips non-Devin ACP agents",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-reader-home-" });
        const devinCliDir = path.join(home, ".local", "share", "devin", "cli");
        const otherDir = path.join(home, "other-devin-cli");
        yield* fileSystem.makeDirectory(devinCliDir, { recursive: true });
        yield* fileSystem.makeDirectory(otherDir, { recursive: true });
        const db = yield* openDatabase(path.join(devinCliDir, "sessions.db"));
        yield* initDevinSchema(db);
        const tsSec = Math.floor(Date.parse("2026-12-02T16:40:00Z") / 1000);
        yield* db.unsafe(
          "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
          [
            "sess-1",
            1,
            JSON.stringify({
              role: "assistant",
              metadata: {
                request_id: "req-custom-rate",
                created_at: "2026-12-02T16:40:00Z",
                generation_model: "gemini-4-neon-high",
                metrics: { input_tokens: 1000, output_tokens: 100 },
                committed_acu_cost: 2,
              },
            }),
            tsSec,
          ],
        );

        if (devinUsageReader.kind !== "scan") throw new Error("Expected scan reader");
        const scanned = yield* devinUsageReader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("acpRegistry_kimi"),
                config: decodeSettings({ source: "registry", agentId: "kimi-code" }),
                environment: { DEVIN_CLI_DATA_DIR: otherDir },
                configured: true,
              },
              {
                instanceId: ProviderInstanceId.make("acpRegistry_devin"),
                config: decodeSettings({ source: "registry", agentId: "devin" }),
                environment: { T3_DEVIN_USD_PER_ACU: "1.5" },
                configured: true,
              },
              {
                instanceId: ProviderInstanceId.make("acpRegistry"),
                config: undefined,
                environment: {},
                configured: false,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: Date.parse("2026-12-02T00:00:00Z"),
            retentionCutoffMs: 0,
            awaitRefresh: false,
          })
          .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

        assert.strictEqual(scanned.length, 1);
        assert.strictEqual(scanned[0]!.files?.[0]?.records.length, 1);
        assert.closeTo(scanned[0]!.files![0]!.records[0]!.reportedCostUsd!, 3.0, 1e-6);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses instance HOME instead of host home for isolated Devin instances", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-host-home-" });
      const instanceHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "devin-instance-home-",
      });
      const hostCliDir = path.join(hostHome, ".local", "share", "devin", "cli");
      const instanceCliDir = path.join(instanceHome, ".local", "share", "devin", "cli");
      yield* fileSystem.makeDirectory(hostCliDir, { recursive: true });
      yield* fileSystem.makeDirectory(instanceCliDir, { recursive: true });

      const tsSec = Math.floor(Date.parse("2026-12-02T16:40:00Z") / 1000);
      const hostDb = yield* openDatabase(path.join(hostCliDir, "sessions.db"));
      yield* initDevinSchema(hostDb);
      yield* hostDb.unsafe(
        "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
        [
          "host-sess",
          1,
          JSON.stringify({
            role: "assistant",
            metadata: {
              request_id: "req-host",
              created_at: "2026-12-02T16:40:00Z",
              generation_model: "gemini-4-neon-high",
              metrics: { input_tokens: 100, output_tokens: 10 },
              committed_acu_cost: 1,
            },
          }),
          tsSec,
        ],
      );

      const instanceDb = yield* openDatabase(path.join(instanceCliDir, "sessions.db"));
      yield* initDevinSchema(instanceDb);
      yield* instanceDb.unsafe(
        "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
        [
          "isolated-sess",
          1,
          JSON.stringify({
            role: "assistant",
            metadata: {
              request_id: "req-isolated",
              created_at: "2026-12-02T16:41:00Z",
              generation_model: "gemini-4-neon-xhigh",
              metrics: { input_tokens: 500, output_tokens: 50 },
              committed_acu_cost: 5,
            },
          }),
          tsSec + 60,
        ],
      );

      if (devinUsageReader.kind !== "scan") throw new Error("Expected scan reader");
      const scanned = yield* devinUsageReader
        .scan({
          instances: [
            {
              instanceId: ProviderInstanceId.make("acpRegistry_devin_isolated"),
              config: decodeSettings({ source: "registry", agentId: "devin" }),
              environment: { HOME: instanceHome },
              configured: true,
            },
          ],
          settings: DEFAULT_SERVER_SETTINGS,
          windowStartMs: Date.parse("2026-12-02T00:00:00Z"),
          retentionCutoffMs: 0,
          awaitRefresh: false,
        })
        .pipe(Effect.provideService(HostProcess.HomeDirectory, hostHome));

      assert.strictEqual(scanned.length, 1);
      const records = scanned[0]!.files?.[0]?.records ?? [];
      assert.strictEqual(records.length, 1);
      assert.strictEqual(records[0]!.sessionId, "isolated-sess");
      assert.closeTo(records[0]!.reportedCostUsd!, 10.0, 1e-6);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("re-reads a same-length message_nodes update in a live WAL database", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-wal-test-" });
      const db = yield* openDatabase(path.join(dir, "sessions.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* initDevinSchema(db);
      const tsSec = Math.floor(Date.parse("2026-12-02T16:40:00Z") / 1000);
      const makeMsg = (acu: number) =>
        JSON.stringify({
          role: "assistant",
          metadata: {
            request_id: "req-wal",
            created_at: "2026-12-02T16:40:00Z",
            generation_model: "gemini-4-neon-high",
            metrics: { input_tokens: 1000, output_tokens: 100 },
            committed_acu_cost: acu,
          },
        });
      const initial = makeMsg(1.25);
      const updated = makeMsg(4.75);
      assert.strictEqual(initial.length, updated.length);
      yield* db.unsafe(
        "INSERT INTO message_nodes (session_id, node_id, chat_message, created_at) VALUES (?, ?, ?, ?)",
        ["wal-sess", 1, initial, tsSec],
      );

      const first = yield* readDevinUsage(dir, Date.parse("2026-12-02T00:00:00Z"), 0, 2);
      assert.closeTo(first.files[0]!.records[0]!.reportedCostUsd!, 2.5, 1e-6);

      yield* db.unsafe("UPDATE message_nodes SET chat_message = ? WHERE session_id = ?", [
        updated,
        "wal-sess",
      ]);
      const second = yield* readDevinUsage(dir, Date.parse("2026-12-02T00:00:00Z"), 0, 2);
      assert.closeTo(second.files[0]!.records[0]!.reportedCostUsd!, 9.5, 1e-6);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
