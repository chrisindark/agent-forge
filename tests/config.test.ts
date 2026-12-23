import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ConfigError, loadConfig } from "../src/core/config.js";

const baseEnv = {};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const cfg = loadConfig(baseEnv);
    expect(cfg.LLM_BASE_URL).toBe("http://127.0.0.1:11434");
    expect(cfg.LLM_AUTH_TYPE).toBe("none");
    expect(cfg.LLM_CHAT_COMPLETIONS_PATH).toBe("/v1/chat/completions");
    expect(cfg.AGENT_PROVIDER).toBe("ollama");
    expect(cfg.AGENT_MODEL).toBe("qwen2.5:3b");
    expect(cfg.MAX_STEPS).toBe(8);
    expect(cfg.TEMPERATURE).toBe(0.2);
    expect(cfg.MAX_TOKENS).toBe(1024);
    expect(cfg.TOOL_TIMEOUT_MS).toBe(10_000);
    expect(cfg.RUN_BUDGET_TOKENS).toBe(50_000);
    expect(cfg.AGENT_USER_ID).toBe("ops-agent");
  });

  it("coerces numeric strings from the environment", () => {
    const cfg = loadConfig({ ...baseEnv, MAX_STEPS: "3", TEMPERATURE: "0" });
    expect(cfg.MAX_STEPS).toBe(3);
    expect(cfg.TEMPERATURE).toBe(0);
  });

  it("strips trailing slashes from LLM_BASE_URL", () => {
    const cfg = loadConfig({ ...baseEnv, LLM_BASE_URL: "http://localhost:11434///" });
    expect(cfg.LLM_BASE_URL).toBe("http://localhost:11434");
  });

  it("maps legacy GATEWAY_* aliases when LLM_* unset", () => {
    const cfg = loadConfig({ GATEWAY_URL: "http://localhost:8000/", GATEWAY_API_KEY: "eg_test" });
    expect(cfg.LLM_BASE_URL).toBe("http://localhost:8000");
    expect(cfg.LLM_API_KEY).toBe("eg_test");
  });

  it("fails fast without API key for authenticated LLM modes", () => {
    expect(() =>
      loadConfig({ LLM_AUTH_TYPE: "bearer", LLM_BASE_URL: "https://api.example.com" }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ LLM_AUTH_TYPE: "x-api-key", LLM_BASE_URL: "https://api.example.com" }),
    ).toThrow(/LLM_API_KEY/);
  });

  it("allows keyless local LLM mode when LLM_AUTH_TYPE=none", () => {
    const cfg = loadConfig({
      LLM_AUTH_TYPE: "none",
      LLM_BASE_URL: "http://127.0.0.1:11434",
      LLM_CHAT_COMPLETIONS_PATH: "/v1/chat/completions",
      AGENT_PROVIDER: "ollama",
      AGENT_MODEL: "qwen2.5:3b",
    });
    expect(cfg.LLM_BASE_URL).toBe("http://127.0.0.1:11434");
    expect(cfg.LLM_CHAT_COMPLETIONS_PATH).toBe("/v1/chat/completions");
    expect(cfg.LLM_AUTH_TYPE).toBe("none");
    expect(cfg.LLM_API_KEY).toBe("");
  });

  it("keeps .env.example in sync with the config defaults", () => {
    const raw = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
    const template: Record<string, string> = {};
    for (const line of raw.split("\n")) {
      const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (match) {
        const value = match[2]!.split("#")[0]!.trim();
        template[match[1]!] = value;
      }
    }

    const cfg = loadConfig(baseEnv) as unknown as Record<string, unknown>;
    // Placeholders and intentionally blank entries are the user's to fill in;
    // every other value in the template must be the real code default.
    const intentionallyBlank = new Set([
      "GATEWAY_API_KEY",
      "GMAIL_REDIRECT_URI",
      "GMAIL_TOKEN_ENCRYPTION_KEY",
    ]);
    for (const [key, value] of Object.entries(template)) {
      if (intentionallyBlank.has(key) || value === "" || !(key in cfg)) continue;
      expect(String(cfg[key]), `${key} in .env.example must match the config default`).toBe(value);
    }
    expect(Object.keys(template)).toContain("AGENT_PROVIDER");
  });

  it("reports every invalid field at once", () => {
    try {
      loadConfig({ MAX_STEPS: "-1", TEMPERATURE: "9" });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const msg = (err as ConfigError).message;
      expect(msg).toMatch(/MAX_STEPS/);
      expect(msg).toMatch(/TEMPERATURE/);
    }
  });
});
