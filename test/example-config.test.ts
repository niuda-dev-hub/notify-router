import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config";

const EXAMPLE_PATH = fileURLToPath(new URL("../routes.example.json", import.meta.url).href);

describe("routes.example.json", () => {
  it("parses with the production config parser", () => {
    const raw = readFileSync(EXAMPLE_PATH, "utf8");
    const config = parseConfig(raw);
    expect(config.routes.length).toBe(5);
    expect(config.routes.every((r) => r.channels.length > 0)).toBe(true);
    expect(config.routes.some((r) => r.match.filters?.reviewState?.includes("approved"))).toBe(true);
    expect(config.routes.some((r) => r.match.filters?.changedLabel?.includes("ready"))).toBe(true);
    expect(config.mentions?.logins).toBeDefined();
    expect(config.mentions?.default).toBeDefined();
  });

  it("contains placeholder ids only (no real chat ids / open_ids)", () => {
    const raw = readFileSync(EXAMPLE_PATH, "utf8");
    const config = parseConfig(raw);
    for (const route of config.routes) {
      for (const channel of route.channels) {
        if (channel.type === "feishu") {
          expect(channel.target).toMatch(/^oc_0+[01]$/);
        } else if (channel.type === "telegram") {
          expect(channel.target).toBe("-1000000000000");
        } else {
          expect(channel.target.startsWith("https://example.com/")).toBe(true);
        }
      }
    }
    const logins = JSON.stringify(config.mentions?.logins ?? {});
    expect(logins).not.toMatch(/ou_[1-9a-f]/);
  });
});
