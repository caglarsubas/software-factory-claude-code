// A guard that fails, on the pinned CLI: by default Claude Code lets a tool call run when its
// PreToolUse hook times out or throws, so the plugin's guard entry (hooks.json, which the runner's
// managed settings copy) and the in-process guard set `onFailure: "block"`. The real CLI runs
// through the SDK against the stub model on loopback, with the sandbox off: whether a failed hook
// stops a call does not depend on it. Each case has its control, the same hook without the
// setting. Zero tokens.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type HookCallbackMatcher, type Options } from "@anthropic-ai/claude-agent-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../policy/load.ts";
import { stubHandler, type Script } from "./stub-model.ts";

const root = mkdtempSync(join(tmpdir(), "guard-int-"));
const keyFile = join(root, "key");
const script: Script = {};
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

interface HooksFile {
  hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number; onFailure?: string }[] }[]>;
}

/** The release's plugin with only its guard entry, whose script never answers, timing out after 2 s. */
function hangingGuard(name: string, change: (hook: HooksFile["hooks"][string][number]["hooks"][number]) => void = () => undefined): string {
  const dir = join(root, `plugin-${name}`);
  cpSync(join(REPO_ROOT, "plugin"), dir, { recursive: true });
  const file = join(dir, "hooks/hooks.json");
  const groups = (JSON.parse(readFileSync(file, "utf8")) as HooksFile).hooks["PreToolUse"] ?? [];
  for (const g of groups) for (const h of g.hooks) {
    h.timeout = 2;
    change(h);
  }
  writeFileSync(file, `${JSON.stringify({ hooks: { PreToolUse: groups } })}\n`);
  writeFileSync(join(dir, "hooks/guard.ts"), "setInterval(() => undefined, 1000);\n");
  return dir;
}

/** One session that writes a file: whether the file was written, and what the model was told. */
async function write(name: string, options: Partial<Options>): Promise<{ written: boolean; told: string }> {
  const cwd = join(root, name);
  const config = join(root, `${name}-config`);
  for (const d of [cwd, config]) mkdirSync(d);
  const target = join(cwd, "out.txt");
  script[name] = [{ tool: "Write", input: { file_path: target, content: "x" } }, { text: "done" }];
  for await (const m of query({
    prompt: `[case:${name}] Write the file.`,
    options: {
      cwd,
      settingSources: [],
      tools: ["Write"],
      allowedTools: ["Write"],
      permissionMode: "dontAsk",
      maxTurns: 3,
      sandbox: { enabled: false },
      settings: { apiKeyHelper: `cat '${keyFile}'` },
      env: { PATH: process.env["PATH"] ?? "", HOME: root, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: baseUrl, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      ...options,
    },
  })) if (m.type === "result") expect(m.subtype).toBe("success");
  const last = log.filter((e) => e["case"] === name).at(-1);
  return { written: existsSync(target), told: JSON.stringify(last?.["tool_results"] ?? []) };
}

const throwing = (onFailure?: "block"): Pick<Options, "hooks"> => {
  const guard: HookCallbackMatcher = { matcher: "*", hooks: [() => Promise.reject(new Error("the guard broke"))], ...(onFailure === undefined ? {} : { onFailure }) };
  return { hooks: { PreToolUse: [guard] } };
};

describe("a guard that fails, on the pinned CLI", () => {
  it("refuses the call when the plugin's guard hook times out", async () => {
    const r = await write("hook-hangs", { plugins: [{ type: "local", path: hangingGuard("hook-hangs") }] });
    expect(r.written, r.told).toBe(false);
    expect(r.told).toContain("timed out");
  }, 120_000);

  it("would let it run without onFailure", async () => {
    const plugin = hangingGuard("hook-hangs-open", (h) => delete h.onFailure);
    expect((await write("hook-hangs-open", { plugins: [{ type: "local", path: plugin }] })).written).toBe(true);
  }, 120_000);

  it("refuses the call when the in-process guard throws", async () => {
    const r = await write("callback-throws", throwing("block"));
    expect(r.written, r.told).toBe(false);
  }, 120_000);

  it("would let it run without onFailure there too", async () => {
    expect((await write("callback-throws-open", throwing())).written).toBe(true);
  }, 120_000);
});
