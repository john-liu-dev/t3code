import { describe, expect, it } from "vite-plus/test";

import { PROVIDER_ORDER, PROVIDER_PRESENTATION, rankProvidersByMetric } from "./usageProviders";

describe("rankProvidersByMetric", () => {
  it("ranks by the selected metric, highest first", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 100, costUsd: 20 },
      { provider: "claude" as const, totalTokens: 200, costUsd: 10 },
      { provider: "devin" as const, totalTokens: 50, costUsd: 30 },
    ];
    const providers = ["codex", "claude", "devin"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual([
      "claude",
      "codex",
      "devin",
    ]);
    expect(rankProvidersByMetric(providers, totals, "cost")).toEqual(["devin", "codex", "claude"]);
  });

  it("includes Devin presentation with ACP Registry driver and icon agent id", () => {
    expect(PROVIDER_ORDER).toContain("devin");
    expect(PROVIDER_PRESENTATION.devin).toEqual({
      label: "Devin",
      color: "#10b981",
      driverKind: "acpRegistry",
      acpRegistryAgentId: "devin",
    });
  });

  it("keeps ties in input order without reordering the shared provider list", () => {
    const totals = [
      { provider: "codex" as const, totalTokens: 10, costUsd: 1 },
      { provider: "claude" as const, totalTokens: 10, costUsd: 1 },
      { provider: "grok" as const, totalTokens: 20, costUsd: 2 },
    ];
    const providers = ["claude", "codex", "grok"] as const;

    expect(rankProvidersByMetric(providers, totals, "tokens")).toEqual(["grok", "claude", "codex"]);
    expect(providers).toEqual(["claude", "codex", "grok"]);
  });
});
