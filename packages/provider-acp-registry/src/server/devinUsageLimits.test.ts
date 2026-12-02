import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import { AcpRegistrySettings } from "../settings.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import { AcpRegistryDriver } from "./driver.ts";
import {
  devinUserStatusToLimits,
  formatDevinAcuWindowLabel,
  parseDevinCredentialsToml,
  readDevinUsageLimits,
} from "./devinUsageLimits.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

describe("devinUsageLimits", () => {
  it("parses only top-level credentials.toml fields and enforces HTTPS for remote endpoints", () => {
    const parsed = parseDevinCredentialsToml(`
      # Devin auth
      windsurf_api_key = "sk-test-123"
      api_server_url = "https://server.codeium.com/"
      devin_webapp_host = "https://example.devinenterprise.com"

      [other_profile]
      api_server_url = "https://evil.example.com"
      windsurf_api_key = "sk-other"
    `);
    assert.deepStrictEqual(parsed, {
      apiKey: "sk-test-123",
      apiServerUrl: "https://server.codeium.com",
      devinWebappHost: "https://example.devinenterprise.com",
    });

    assert.isNull(
      parseDevinCredentialsToml(
        'windsurf_api_key = "sk"\napi_server_url = "http://server.codeium.com"',
      ),
    );
    assert.isNull(
      parseDevinCredentialsToml(
        'windsurf_api_key = "sk"\napi_server_url = "https://user:pass@server.codeium.com"',
      ),
    );
    assert.isNull(parseDevinCredentialsToml('api_server_url = "https://server.codeium.com"'));
    assert.isNull(parseDevinCredentialsToml('windsurf_api_key = "sk"\napi_server_url = "ftp://x"'));

    assert.deepStrictEqual(
      parseDevinCredentialsToml(
        'windsurf_api_key = "sk-local"\napi_server_url = "http://127.0.0.1:8080/"',
      ),
      { apiKey: "sk-local", apiServerUrl: "http://127.0.0.1:8080" },
    );
  });

  it("formats monthly ACU limits into USD labels", () => {
    assert.strictEqual(formatDevinAcuWindowLabel(1.2366, 6667, 2), "Monthly ($2.47 / $13,334)");
    assert.strictEqual(formatDevinAcuWindowLabel(1.2366, 6667, 1.5), "Monthly ($1.85 / $10,001)");
    assert.strictEqual(formatDevinAcuWindowLabel(0, 6667, 2), "Monthly ($0 / $13,334)");
  });

  it("maps GetUserStatus ACU quota with numeric USD bounds and stable userId fingerprint", () => {
    const checkedAt = "2026-12-02T16:50:00.000Z";
    const baseResponse = {
      userStatus: {
        userId: "user-stable-42",
        teamId: "devin-team$1",
        planStatus: {
          planStart: "2026-11-30T08:00:00Z",
          planEnd: "2026-12-31T08:00:00Z",
          acuConsumed: 333.35,
          acuLimit: 6667,
          planInfo: {
            planName: "Cognition Platform (Enterprise)",
            billingStrategy: "BILLING_STRATEGY_ACU",
          },
        },
      },
    };
    const mac = devinUserStatusToLimits(baseResponse, checkedAt, {
      usdPerAcu: 2,
      credentialFingerprint: "token-mac",
      tokenFingerprint: "token-mac",
    });
    const omni = devinUserStatusToLimits(baseResponse, checkedAt, {
      usdPerAcu: 2,
      credentialFingerprint: "token-omni",
      tokenFingerprint: "token-omni",
    });

    assert.isDefined(mac.usageLimits.credentialFingerprint);
    assert.strictEqual(
      mac.usageLimits.credentialFingerprint,
      omni.usageLimits.credentialFingerprint,
    );
    assert.notStrictEqual(mac.usageLimits.credentialFingerprint, "token-mac");
    assert.strictEqual(mac.tokenFingerprint, "token-mac");
    assert.strictEqual(omni.tokenFingerprint, "token-omni");

    assert.strictEqual(mac.workspaceId, "devin-team$1");
    assert.strictEqual(mac.plan, "Cognition Platform (Enterprise)");
    assert.strictEqual(mac.usageLimits.windows.length, 1);
    const window = mac.usageLimits.windows[0]!;
    assert.strictEqual(window.id, "monthly_acu");
    assert.strictEqual(window.kind, "monthly");
    assert.strictEqual(window.label, "Monthly ($667 / $13,334)");
    assert.closeTo(window.usedPercent, 5, 1e-3);
    assert.closeTo(window.spentUsd!, 666.7, 1e-6);
    assert.closeTo(window.limitUsd!, 13334, 1e-6);
    assert.strictEqual(window.resetsAt, "2026-12-31T08:00:00.000Z");
    assert.strictEqual(window.windowDurationMins, 31 * 24 * 60);
  });

  it.effect("reads isolated instance HOME credentials and sends required ConnectRPC metadata", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-limits-host-" });
      const instanceHome = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "devin-limits-instance-",
      });
      const hostDataDir = path.join(hostHome, ".local", "share", "devin");
      const instanceDataDir = path.join(instanceHome, ".local", "share", "devin");
      yield* fileSystem.makeDirectory(hostDataDir, { recursive: true });
      yield* fileSystem.makeDirectory(instanceDataDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(hostDataDir, "credentials.toml"),
        'windsurf_api_key = "host-key"\napi_server_url = "https://server.codeium.com"\n',
      );
      yield* fileSystem.writeFileString(
        path.join(instanceDataDir, "credentials.toml"),
        'windsurf_api_key = "instance-key"\napi_server_url = "https://server.codeium.com"\n',
      );

      let requestedUrl = "";
      let requestBody: unknown = null;
      let redirectPolicy: string | undefined;
      const fakeFetch: typeof fetch = async (input, init) => {
        requestedUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        redirectPolicy = init?.redirect;
        if (typeof init?.body === "string") {
          requestBody = JSON.parse(init.body);
        } else if (init?.body instanceof Uint8Array) {
          requestBody = JSON.parse(new TextDecoder().decode(init.body));
        }
        return Response.json({
          userStatus: {
            email: "isolated@nvidia.com",
            userId: "user-isolated",
            teamId: "team-42",
            planStatus: {
              planStart: "2026-11-30T08:00:00Z",
              planEnd: "2026-12-31T08:00:00Z",
              acuConsumed: 1.5,
              acuLimit: 6667,
              planInfo: { planName: "Cognition Platform (Enterprise)" },
            },
          },
        });
      };

      const result = yield* readDevinUsageLimits({
        HOME: instanceHome,
        T3_DEVIN_USD_PER_ACU: "1.5",
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, hostHome),
        Effect.provide(
          FetchHttpClient.layer.pipe(
            Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeFetch)),
          ),
        ),
      );
      assert.strictEqual(
        requestedUrl,
        "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus",
      );
      assert.strictEqual(redirectPolicy, "error");
      assert.deepStrictEqual(requestBody, {
        metadata: {
          apiKey: "instance-key",
          ideName: "devin-cli",
          ideVersion: "1.0.0",
          extensionVersion: "1.0.0",
        },
      });
      assert.strictEqual(result.email, "isolated@nvidia.com");
      assert.strictEqual(result.usageLimits.windows[0]?.label, "Monthly ($2.25 / $10,001)");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "returns authCleared unsupported when credentials are missing or HTTP returns 401/403",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-limits-cleared-" });
        const refuse = HttpClient.make(() => Effect.die("must not request without credentials"));
        const missing = yield* readDevinUsageLimits({ HOME: home }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HttpClient.HttpClient, refuse),
        );
        assert.isTrue(missing.authCleared);
        assert.strictEqual(missing.usageLimits.unavailable?.reason, "unsupported");

        const dataDir = path.join(home, ".local", "share", "devin");
        yield* fileSystem.makeDirectory(dataDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(dataDir, "credentials.toml"),
          'windsurf_api_key = "revoked-key"\napi_server_url = "https://server.codeium.com"\n',
        );
        const unauthorized = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("unauthorized", { status: 401 })),
          ),
        );
        const revoked = yield* readDevinUsageLimits({ HOME: home }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HttpClient.HttpClient, unauthorized),
        );
        assert.isTrue(revoked.authCleared);
        assert.strictEqual(revoked.usageLimits.unavailable?.reason, "unsupported");
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const devinDriverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(devinDriverLayer, { excludeTestServices: true })(
  "AcpRegistryDriver Devin quota lifecycle",
  (it) => {
    it.effect(
      "publishes the first Devin quota, updates changed values, clears on 401/removal, and ignores stale pre-invalidation probes",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "devin-driver-home-" });
          const dataDir = path.join(home, ".local", "share", "devin");
          const credsPath = path.join(dataDir, "credentials.toml");
          yield* fileSystem.makeDirectory(dataDir, { recursive: true });
          yield* fileSystem.writeFileString(
            credsPath,
            'windsurf_api_key = "key-account-a"\napi_server_url = "https://server.codeium.com"\n',
          );

          let mode:
            | "quota15"
            | "quota30"
            | "accountBNoMeta"
            | "unauth"
            | "server500"
            | "gatedSuccess" = "quota15";
          let gateEntered: Deferred.Deferred<void> | null = null;
          let gateRelease: Deferred.Deferred<void> | null = null;
          let gateResponded: Deferred.Deferred<void> | null = null;
          let inspectGateEntered: Deferred.Deferred<void> | null = null;
          let inspectGateRelease: Deferred.Deferred<void> | null = null;

          const httpClient = HttpClient.make((request) =>
            Effect.gen(function* () {
              const snapshotMode = mode;
              if (snapshotMode === "gatedSuccess" && gateEntered && gateRelease) {
                yield* Deferred.succeed(gateEntered, undefined);
                yield* Deferred.await(gateRelease);
                if (gateResponded) yield* Deferred.succeed(gateResponded, undefined);
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    userStatus: {
                      email: "stale-before-logout@example.com",
                      userId: "user-stale",
                      teamId: "team-stale",
                      planStatus: {
                        planStart: "2026-11-30T08:00:00Z",
                        planEnd: "2026-12-31T08:00:00Z",
                        acuConsumed: 55,
                        acuLimit: 100,
                        planInfo: { planName: "Cognition Platform (Enterprise)" },
                      },
                    },
                  }),
                );
              }
              if (snapshotMode === "unauth") {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response("unauthorized", { status: 401 }),
                );
              }
              if (snapshotMode === "server500") {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response("internal error", { status: 500 }),
                );
              }
              if (snapshotMode === "accountBNoMeta") {
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    userStatus: {
                      userId: "user-b",
                      planStatus: {
                        planStart: "2026-11-30T08:00:00Z",
                        planEnd: "2026-12-31T08:00:00Z",
                        acuConsumed: 55,
                        acuLimit: 100,
                      },
                    },
                  }),
                );
              }
              const acuConsumed = snapshotMode === "quota30" ? 30 : 15;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  userStatus: {
                    email: "devin-a@example.com",
                    userId: "user-a",
                    teamId: "team-a",
                    planStatus: {
                      planStart: "2026-11-30T08:00:00Z",
                      planEnd: "2026-12-31T08:00:00Z",
                      acuConsumed,
                      acuLimit: 100,
                      planInfo: { planName: "Cognition Platform (Enterprise)" },
                    },
                  },
                }),
              );
            }),
          );

          const catalog: AcpRegistrySupport.AcpRegistryCatalog["Service"] = {
            search: () => Effect.die("unused"),
            prepare: () => Effect.die("unused"),
            refreshIndex: () => Effect.succeed(false),
            invalidateIndex: () => Effect.void,
            inspect: () =>
              Effect.gen(function* () {
                if (inspectGateEntered && inspectGateRelease) {
                  const entered = inspectGateEntered;
                  const release = inspectGateRelease;
                  inspectGateEntered = null;
                  inspectGateRelease = null;
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                }
                return {
                  status: "ready" as const,
                  agentId: "devin",
                  version: "3000.16.11",
                  distribution: "binary" as const,
                };
              }),
            resolve: () =>
              Effect.fail(
                new AcpRegistrySupport.AcpRegistryError({
                  reason: "registry_unavailable",
                  detail: "no live process in test",
                }),
              ),
            uninstallManagedBinary: () => Effect.die("unused"),
          };

          const instance = yield* AcpRegistryDriver.create({
            instanceId: ProviderInstanceId.make("acpRegistry_devin"),
            displayName: "Devin",
            accentColor: undefined,
            environment: [{ name: "HOME", value: home, sensitive: false }],
            enabled: true,
            config: decodeSettings({ source: "registry", agentId: "devin" }),
          }).pipe(
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, home),
          );

          const waitForSnapshot = (
            predicate: (snapshot: Effect.Success<typeof instance.snapshot.getSnapshot>) => boolean,
          ) =>
            Effect.gen(function* () {
              const current = yield* instance.snapshot.getSnapshot;
              if (predicate(current)) return current;
              const found = yield* instance.snapshot.streamChanges.pipe(
                Stream.filter(predicate),
                Stream.runHead,
                Effect.timeout("5 seconds"),
              );
              if (Option.isNone(found)) {
                assert.fail("Timed out waiting for Devin snapshot update");
              }
              return found.value;
            });

          const refreshAndWait = (
            step: string,
            predicate: (snapshot: Effect.Success<typeof instance.snapshot.getSnapshot>) => boolean,
          ) =>
            Effect.gen(function* () {
              const watcher = yield* instance.snapshot.streamChanges.pipe(
                Stream.filter(predicate),
                Stream.runHead,
                Effect.timeout("2 seconds"),
                Effect.option,
                Effect.forkChild,
              );
              yield* Effect.yieldNow;
              yield* instance.snapshot.refresh;
              const current = yield* instance.snapshot.getSnapshot;
              if (predicate(current)) {
                yield* Fiber.interrupt(watcher);
                return current;
              }
              const found = yield* Fiber.join(watcher);
              if (Option.isNone(found) || Option.isNone(found.value)) {
                const latest = yield* instance.snapshot.getSnapshot;
                assert.fail(
                  `Timed out at step "${step}": latest=${JSON.stringify({ auth: latest.auth, usageLimits: latest.usageLimits })}`,
                );
              }
              return found.value.value;
            });

          // 1. First successful Devin quota probe reaches the public snapshot immediately.
          const first = yield* waitForSnapshot(
            (snap) => snap.usageLimits?.windows[0]?.usedPercent === 15,
          );
          assert.strictEqual(first.auth.email, "devin-a@example.com");
          assert.strictEqual(first.usageLimits?.windows[0]?.label, "Monthly ($30.00 / $200)");

          // 2. Subsequent changed quota updates the public snapshot.
          mode = "quota30";
          const second = yield* refreshAndWait(
            "quota30",
            (snap) => snap.usageLimits?.windows[0]?.usedPercent === 30,
          );
          assert.strictEqual(second.usageLimits?.windows[0]?.label, "Monthly ($60.00 / $200)");

          // 3. Rotating to account B that omits optional identity clears A's email/plan/workspace.
          yield* fileSystem.writeFileString(
            credsPath,
            'windsurf_api_key = "key-account-b"\napi_server_url = "https://server.codeium.com"\n',
          );
          mode = "accountBNoMeta";
          const accountB = yield* refreshAndWait(
            "accountBNoMeta",
            (snap) => Math.round(snap.usageLimits?.windows[0]?.usedPercent ?? -1) === 55,
          );
          assert.isUndefined(accountB.auth.email);
          assert.isUndefined(accountB.auth.label);
          assert.isUndefined(accountB.auth.workspaceId);

          // 4. Credential rotation + 500 probeFailed does NOT retain the previous account's 55% reading.
          yield* fileSystem.writeFileString(
            credsPath,
            'windsurf_api_key = "key-account-c"\napi_server_url = "https://server.codeium.com"\n',
          );
          mode = "server500";
          yield* refreshAndWait(
            "server500",
            (snap) => snap.usageLimits?.unavailable?.reason === "probeFailed",
          );

          // Restore valid quota, then verify 401 clears quota & email.
          mode = "quota15";
          yield* refreshAndWait(
            "restore15",
            (snap) => snap.usageLimits?.windows[0]?.usedPercent === 15,
          );

          mode = "unauth";
          const cleared = yield* refreshAndWait(
            "unauth",
            (snap) => snap.usageLimits?.unavailable?.reason === "unsupported",
          );
          assert.isUndefined(cleared.auth.email);

          // 5. Late *successful* probe that actually completes after auth.invalidate incremented
          // devinAuthGeneration (before refresh interrupts enrichment) cannot refill cleared limits.
          mode = "gatedSuccess";
          gateEntered = yield* Deferred.make<void>();
          gateRelease = yield* Deferred.make<void>();
          gateResponded = yield* Deferred.make<void>();
          yield* instance.snapshot.refresh;
          yield* Deferred.await(gateEntered);
          yield* fileSystem.remove(credsPath);
          const enteredInspect = yield* Deferred.make<void>();
          const releaseInspect = yield* Deferred.make<void>();
          inspectGateEntered = enteredInspect;
          inspectGateRelease = releaseInspect;
          const invalidateFiber = yield* (instance.auth?.invalidate ?? Effect.void).pipe(
            Effect.forkChild,
          );
          // Wait until auth.invalidate has incremented devinAuthGeneration and entered refresh's inspect().
          yield* Deferred.await(enteredInspect);
          // Release the old HTTP 200 response while the old enrichment fiber is still running and verify it finishes.
          yield* Deferred.succeed(gateRelease, undefined);
          yield* Deferred.await(gateResponded);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          const midInvalidate = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(midInvalidate.usageLimits?.unavailable?.reason, "unsupported");
          assert.strictEqual(midInvalidate.usageLimits?.windows.length, 0);
          assert.isUndefined(midInvalidate.auth.email);
          // Now release inspect() so auth.invalidate finishes cleanly.
          yield* Deferred.succeed(releaseInspect, undefined);
          yield* Fiber.join(invalidateFiber);
          const afterInvalidate = yield* instance.snapshot.getSnapshot;
          assert.strictEqual(afterInvalidate.usageLimits?.unavailable?.reason, "unsupported");
          assert.strictEqual(afterInvalidate.usageLimits?.windows.length, 0);
          assert.isUndefined(afterInvalidate.auth.email);
        }),
    );
  },
);
