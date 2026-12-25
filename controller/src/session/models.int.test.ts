// A request a safety classifier flags, on the pinned CLI: by default Claude Code re-runs it on a
// fallback model the factory neither pins nor prices, and with the factory's session settings
// the session ends as a refusal on its pinned model instead. A pinned model the endpoint does not
// serve ends the session too: from 2.1.352 Claude Code can move such turns to an older model. The real CLI runs through the SDK
// against the stub model on loopback, with the sandbox off: which model a request goes to does
// not depend on it. Zero tokens.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type SDKMessage, type Settings } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureHome, factoryHome } from "../home.ts";
import { loadRelease } from "../release.ts";
import { createValidator } from "../schemas/validate.ts";
import { sessionSettings } from "./options.ts";
import { stubHandler, type Script } from "./stub-model.ts";

const root = mkdtempSync(join(tmpdir(), "models-int-"));
const validator = createValidator();
const release = loadRelease(validator);
const pins = release.config.model_pins;
const sonnet = pins["sonnet"] ?? "";
const keyFile = join(root, "key");
const script: Script = { flagged: [{ refusal: "cyber" }], unserved: [{ unserved: true }] };
const log: Record<string, unknown>[] = [];
const server = createServer(stubHandler(() => script, (e) => log.push(e)));
let baseUrl = "";

beforeAll(async () => {
  writeFileSync(keyFile, "stub-key\n", { mode: 0o600 });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(() => {
  server.close();
  rmSync(root, { recursive: true, force: true });
});

/** One Sonnet session on a scripted case: which models it asked, and what it reported. */
async function session(name: keyof typeof script, label: string, settings: Settings): Promise<{ models: string[]; messages: SDKMessage[] }> {
  const config = join(root, label);
  mkdirSync(config);
  const from = log.length;
  const messages: SDKMessage[] = [];
  try {
    for await (const m of query({
      prompt: `[case:${name}] Review the change.`,
      options: {
        cwd: root,
        settingSources: [],
        model: sonnet,
        tools: ["Read"],
        permissionMode: "dontAsk",
        maxTurns: 1,
        sandbox: { enabled: false },
        settings: { apiKeyHelper: `cat '${keyFile}'`, ...settings },
        env: {
          PATH: process.env["PATH"] ?? "", HOME: root, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: baseUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          ANTHROPIC_DEFAULT_OPUS_MODEL: pins["opus"] ?? "", ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet, ANTHROPIC_DEFAULT_HAIKU_MODEL: pins["haiku"] ?? "",
        },
      },
    })) messages.push(m);
  } catch {
    // The SDK throws on the error result such a session ends with; the messages before it are the evidence.
  }
  const models = log.slice(from).filter((e) => e["case"] === name).map((e) => String(e["model"]));
  return { models: [...new Set(models)], messages };
}

/** The settings a factory session on the host carries. */
function factorySettings(): Settings {
  const home = factoryHome({ FACTORY_HOME: join(root, "home") });
  ensureHome(home);
  return sessionSettings({ home, taskId: "T-0001", release, validator, keyFile }, release);
}

const notice = (messages: SDKMessage[], subtype: string): SDKMessage | undefined => messages.find((m) => m.type === "system" && m.subtype === subtype);

describe("a request the classifier flags, on the pinned CLI", () => {
  it("is re-run on a model the factory does not pin, by default", async () => {
    const { models, messages } = await session("flagged", "default", {});
    expect(models[0]).toBe(sonnet);
    expect(models.some((m) => !Object.values(pins).includes(m))).toBe(true);
    expect(notice(messages, "model_refusal_fallback")).toMatchObject({ original_model: sonnet, api_refusal_category: "cyber" });
  }, 120_000);

  it("ends a factory session as a refusal on its pinned model", async () => {
    const { models, messages } = await session("flagged", "factory", factorySettings());
    expect(models).toEqual([sonnet]);
    expect(notice(messages, "model_refusal_fallback")).toBeUndefined();
    expect(notice(messages, "model_refusal_no_fallback")).toMatchObject({ original_model: sonnet, api_refusal_category: "cyber" });
    expect(messages.find((m) => m.type === "result")).toMatchObject({ is_error: true, stop_reason: "refusal" });
  }, 120_000);
});

describe("a pinned model the endpoint does not serve, on the pinned CLI", () => {
  it("ends a factory session with an error, and no other model is asked", async () => {
    const { models, messages } = await session("unserved", "unserved", factorySettings());
    expect(models).toEqual([sonnet]);
    expect(messages.find((m) => m.type === "result")).toMatchObject({ is_error: true });
  }, 300_000);
});
