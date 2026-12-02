import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled ACP Registry Devin pool", () => {
  it("renders Devin name and USD-converted monthly ACU window", async () => {
    const devin: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      enabled: true,
      installed: true,
      version: "3000.16.11",
      status: "ready",
      auth: {
        status: "authenticated",
        email: "dev@example.com",
        label: "Cognition Platform (Enterprise)",
      },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "monthly_acu",
            kind: "monthly",
            label: "Monthly ($2.47 / $13,334)",
            usedPercent: 1,
            resetsAt: "2026-11-25T16:00:00.000Z",
            windowDurationMins: 31 * 24 * 60,
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [devin] },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Devin" })).toBeVisible();
    await expect.element(screen.getByText("Monthly ($2.47 / $13,334)")).toBeVisible();
    await expect.element(screen.getByText("99%").first()).toBeVisible();
  });

  it("does not leak Devin's label onto a mixed ACP Registry pool", async () => {
    const devin: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_devin"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Devin",
      iconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg",
      enabled: true,
      installed: true,
      version: "3000.16.11",
      status: "ready",
      auth: { status: "authenticated", email: "dev@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "monthly_acu",
            kind: "monthly",
            label: "Monthly ($20.00 / $100)",
            usedPercent: 20,
            spentUsd: 20,
            limitUsd: 100,
          },
        ],
      },
    };
    const otherAcp: ServerProvider = {
      instanceId: ProviderInstanceId.make("acpRegistry_other"),
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Other Agent",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", email: "other@example.com" },
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "monthly_other",
            kind: "monthly",
            label: "Monthly",
            usedPercent: 40,
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [devin, otherAcp] },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "ACP Registry" })).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Devin" })).not.toBeInTheDocument();
  });
});
