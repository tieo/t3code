import { describe, expect, it } from "vite-plus/test";

import { collectLinkedViews, findLinkedView } from "./linkedViews.logic";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";

function configFor(
  environmentId: string,
  label: string,
  linkedViews: ServerConfig["settings"]["linkedViews"],
): readonly [EnvironmentId, ServerConfig] {
  return [
    EnvironmentId.make(environmentId),
    {
      environment: { label },
      settings: { ...DEFAULT_SERVER_SETTINGS, linkedViews },
    } as ServerConfig,
  ];
}

describe("linkedViews multi-environment resolution", () => {
  it("shows linked views from a secondary environment when the primary has none or is null", () => {
    const laptop = EnvironmentId.make("env-laptop");
    const server = EnvironmentId.make("env-server");
    const configs = new Map([
      configFor(laptop, "laptop", []),
      configFor(server, "server", [
        {
          id: "dashboard",
          label: "Dashboard",
          icon: "shield-check",
          upstream: "http://127.0.0.1:8131/",
        },
      ]),
    ]);

    const fromLaptop = collectLinkedViews(configs, laptop);
    expect(fromLaptop).toHaveLength(1);
    expect(fromLaptop[0]?.environmentId).toBe(server);
    expect(fromLaptop[0]?.label).toBe("Dashboard");
    expect(fromLaptop[0]?.needsEnvironmentParam).toBe(true);

    const fromRemoteOnly = collectLinkedViews(configs, null);
    expect(fromRemoteOnly).toHaveLength(1);
    expect(fromRemoteOnly[0]?.environmentId).toBe(server);

    expect(findLinkedView(configs, laptop, "dashboard")?.environmentId).toBe(server);
    expect(findLinkedView(configs, null, "dashboard")?.environmentId).toBe(server);
  });

  it("disambiguates duplicate view ids across environments and honors requested environmentId", () => {
    const primary = EnvironmentId.make("env-primary");
    const peer = EnvironmentId.make("env-peer");
    const view = {
      id: "dashboard",
      label: "Dashboard",
      icon: "shield-check",
      upstream: "http://127.0.0.1:8131/",
    };
    const configs = new Map([
      configFor(peer, "server", [view]),
      configFor(primary, "desktop", [view]),
    ]);

    const listed = collectLinkedViews(configs, primary);
    expect(listed.map((entry) => [entry.environmentId, entry.label])).toEqual([
      [primary, "Dashboard · desktop"],
      [peer, "Dashboard · server"],
    ]);
    expect(findLinkedView(configs, primary, "dashboard")?.environmentId).toBe(primary);
    expect(findLinkedView(configs, primary, "dashboard", peer)?.environmentId).toBe(peer);
  });
});
