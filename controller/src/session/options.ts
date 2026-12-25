// Explicit SDK options for one stage session (ROADMAP P0-07, §3.2). Nothing is left to a
// default that could widen access: dontAsk with an explicit tool list, no filesystem settings,
// an allowlisted env, a per-task config dir, the plugin and its agent definition from the
// release, the in-process guard, a sandbox that must be available, and structured output for
// every judgment stage. With a runner setup (P2-01) the CLI runs in a runner container instead
// of on the host; everything else here stays on the host.
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, Options, SandboxSettings, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { GuardConfig } from "../../../plugin/hooks/lib/guard-policy.ts";
import { describeHalt, readHalt } from "../halt.ts";
import { sessionDir, type Home } from "../home.ts";
import { sessionSpawner } from "../proc.ts";
import { readDefinition, toAgent } from "../plugin/agents.ts";
import type { Release } from "../release.ts";
import { makeSpool, type BrokerSpool } from "../runner/broker.ts";
import { alternates, containerSpawner, pnpmLocks, type Mount, type RunnerSetup } from "../runner/container.ts";
import type { Validator } from "../schemas/validate.ts";
import { telemetryEnv, type Telemetry } from "../telemetry.ts";
import { sessionEnv, type SessionEnv } from "./env.ts";
import { guardHook, type Denial } from "./guard.ts";

/** Stages that run a model session (gates and publish are factoryctl's own). */
export type SessionStage = "triage" | "spec" | "build" | "review" | "refute" | "approve" | "summarize";

export const REGISTRIES = ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"];

/**
 * Claude Code's built-in AGENTS.md loader (a mod, 2.1.277 and later) reads instruction files from
 * the managed CLAUDE.md only. A target's CLAUDE.md reaches the agents as data in the prompt, and
 * nothing else of the target's instructions loads; `settingSources: []` already keeps project
 * memory off, and this keeps the loader off it should that ever change. Shared with the runner's
 * managed settings.
 */
export const INSTRUCTION_FILES = { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "managed-only" } } } as const;

/** prepareSession's refusal of a config directory holding mods; the pipeline files it under permission_denied. */
export class ForeignModsError extends Error {}

/**
 * Mods (Claude Code 2.1.286 and later) in a session's config directory: Claude Code loads
 * `dev-mods/<session id>/` as plugins and runs them outside the sandbox, even under dontAsk
 * (probed on 2.1.286), and a resumed session or a takeover keeps its id. The factory never writes
 * one, so anything there is foreign: the session refuses to start, and so does a takeover.
 */
export function foreignMods(configDir: string): string[] {
  const dir = join(configDir, "dev-mods");
  try {
    return readdirSync(dir, { recursive: true, encoding: "utf8" }).map((f) => join(dir, f)).sort();
  } catch {
    return [];
  }
}

/** The models a routed stage may run on, by exact ID. */
function availableModels(release: Release): string[] {
  const ids = new Set<string>();
  for (const r of Object.values(release.config.routing)) {
    for (const alias of [r.model, ...(r.escalate_to === undefined ? [] : [r.escalate_to])]) {
      const pin = release.config.model_pins[alias];
      if (pin === undefined) throw new Error(`config/factory.yaml pins no model for ${alias}`);
      ids.add(pin);
    }
  }
  return [...ids].sort();
}

/**
 * A session runs on the models config/factory.yaml pins and on no other. When a safety classifier
 * flags a request, Claude Code re-runs it on a fallback model by default (Sonnet 5.5's
 * cybersecurity flags on Sonnet 5), one the factory neither pins nor prices. Either key stops the
 * switch, and a flagged request ends the session as a refusal on its pinned model (probed on
 * 2.1.306). Shared with the runner's managed settings.
 */
export function modelSettings(release: Release): Pick<Settings, "availableModels" | "availableModelsMatch" | "switchModelsOnFlag"> {
  return { availableModels: availableModels(release), availableModelsMatch: "exact", switchModelsOnFlag: false };
}

/** The SDK's channel for structured output: under outputFormat json_schema the session ends its turn by calling this tool, so a judgment stage must have it listed, pre-approved and allowed by the guard. It only carries the answer. */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

export interface StageSpec {
  stage: SessionStage;
  /** Plugin agent file name, e.g. "code-reviewer". */
  agent: string;
  /** Transcript and guard-config name; unique per session in a task, e.g. "review-security". */
  label: string;
  cwd: string;
  prompt: string;
  /** JSON Schema for structured output; required for every stage except build. */
  outputSchema?: Record<string, unknown>;
  /** Directories the session may read besides cwd (the evidence bundle, the task directory). */
  extraDirs: string[];
  guard: Pick<GuardConfig, "worktree" | "task_dir" | "protected_paths" | "scope" | "writable_task_files" | "secret_paths" | "readable_roots">;
  /** The soft cap for this session (maxBudgetUsd, P1-01); the controller enforces the task budget itself. */
  budgetUsd: number;
  /** Build stage: the command require-gates runs before the builder may stop. */
  preflight?: { argv: string[]; timeout_ms: number };
}

export interface SessionInputs {
  home: Home;
  taskId: string;
  release: Release;
  validator: Validator;
  /** File apiKeyHelper reads; denied to every tool and to the sandbox. */
  keyFile: string;
  /**
   * The credential gateway (P2-02) for a host session: the CLI calls baseUrl with the token in
   * tokenFile instead of the key. A runner session's gateway is in its RunnerSetup instead.
   */
  gateway?: { baseUrl: string; tokenFile: string };
  abort?: AbortController;
  /** OTel export for this session (P1-06), with the attributes only the pipeline knows. */
  telemetry?: { config: Telemetry; tier: string; round: number };
  /** Run the CLI in a runner container (P2-01) instead of on the host. */
  runner?: RunnerSetup;
}

export interface PreparedSession {
  options: Options;
  env: SessionEnv;
  guardConfigPath: string;
  /** Filled as the in-process guard denies tool calls. */
  denials: Denial[];
  /** Runner build sessions: the preflight factoryctl runs on the host when the session's Stop hook asks (runner/broker.ts). */
  broker?: { spool: BrokerSpool; argv: string[]; cwd: string; timeout_ms: number };
}

/** The plugin's agent file as an SDK agent definition: one definition, two runtimes. */
export function agentDefinition(release: Release, agent: string, extraTools: readonly string[] = []): AgentDefinition {
  const a = toAgent(readDefinition(join(release.pluginDir, "agents", `${agent}.md`)));
  const pin = release.config.model_pins[a.model];
  if (pin === undefined) throw new Error(`${agent}: no model pin for alias ${a.model}`);
  return {
    description: a.description,
    prompt: a.prompt.replaceAll("${CLAUDE_PLUGIN_ROOT}", release.pluginDir),
    tools: [...a.tools, ...extraTools],
    disallowedTools: a.disallowedTools,
    model: pin,
    maxTurns: a.maxTurns,
    omitClaudeMd: a.omitClaudeMd,
    effort: a.effort as NonNullable<AgentDefinition["effort"]>,
  };
}

/** Credential and secret locations no session may read, by absolute path as well as by `~`. */
export function secretPaths(home: Home): string[] {
  const operator = homedir();
  return [home.secrets, home.tokens, home.objects, ...[".ssh", ".aws", ".azure", ".config/gcloud", ".config/gh", ".docker", ".netrc", ".npmrc", ".pypirc", ".git-credentials"].map((p) => join(operator, p))];
}

export function sessionSettings(inputs: SessionInputs, release: Release): Settings {
  // In the runner the managed settings name the session's token file; the host's key file is never mentioned.
  // A host session with a gateway reads its own token, never the key.
  const file = inputs.gateway?.tokenFile ?? inputs.keyFile;
  const key = inputs.runner === undefined ? { apiKeyHelper: `cat '${file.replaceAll("'", "'\\''")}'` } : {};
  const deny = [
    "Read(./.env*)",
    "Read(~/.ssh/**)",
    "Read(~/.aws/**)",
    "Read(//proc/*/environ)",
    ...secretPaths(inputs.home).map((p) => `Read(/${p}/**)`),
    "WebFetch",
    "WebSearch",
    ...release.tools.forbidden.map((f) => f.pattern),
  ];
  return {
    ...key,
    permissions: { defaultMode: "dontAsk", disableBypassPermissionsMode: "disable", deny },
    pluginConfigs: INSTRUCTION_FILES,
    ...modelSettings(release),
    disableWorkflows: true,
    workflowKeywordTriggerEnabled: false,
    cleanupPeriodDays: release.config.retention_days.transcripts,
  };
}

export function sessionSandbox(inputs: SessionInputs): SandboxSettings {
  // Nothing a session runs may write where Claude Code loads plugins and mods from: its config
  // directory (dev-mods), its home's .claude, or the release's plugin (2.1.299 fixed sandboxed
  // writes into a --plugin-dir; the release is also read-only on disk). Besides its working and
  // additional directories, it may write only the task's tool cache (corepack, pnpm's store, uv;
  // env.ts) and, in the runner, pnpm's lock directory (its own tmpfs there; on the host it is
  // the operator's), never the session's home.
  const dir = sessionDir(inputs.home, inputs.taskId);
  const locks = inputs.runner === undefined ? [] : [pnpmLocks()];
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    network: { allowedDomains: REGISTRIES },
    filesystem: { allowWrite: [join(dir, "cache"), ...locks], denyWrite: [".claude/**", join(dir, "claude"), join(dir, "home", ".claude"), inputs.release.pluginDir], denyRead: secretPaths(inputs.home) },
  };
}

export function prepareSession(inputs: SessionInputs, spec: StageSpec): PreparedSession {
  const { release } = inputs;
  const tools = release.tools.agents[spec.agent];
  if (tools === undefined) throw new Error(`policies/tools.yaml has no entry for ${spec.agent}`);
  const routing = release.config.routing[spec.agent];
  if (routing === undefined) throw new Error(`config/factory.yaml routes no ${spec.agent}`);
  const model = release.config.model_pins[routing.model];
  if (model === undefined) throw new Error(`config/factory.yaml pins no model for ${routing.model}`);
  if (spec.stage !== "build" && spec.outputSchema === undefined) throw new Error(`${spec.stage} must return structured output`);
  const extraTools = spec.outputSchema === undefined ? [] : [STRUCTURED_OUTPUT_TOOL];
  const allow = [...tools.allow, ...extraTools];

  const dir = sessionDir(inputs.home, inputs.taskId);
  const home = join(dir, "home");
  const configDir = join(dir, "claude");
  const tmpDir = join(dir, "tmp");
  const cacheDir = join(dir, "cache");
  for (const d of [home, configDir, tmpDir, cacheDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const mods = foreignMods(configDir);
  if (mods.length > 0) throw new ForeignModsError(`${spec.label}: the session's config directory holds mods the factory did not write; inspect and remove them before the task goes on: ${mods.join(", ")}`);

  // The agents' rubrics (`${CLAUDE_PLUGIN_ROOT}/rubrics/*.md`) are part of the release: every session may read them.
  const rubrics = join(release.pluginDir, "rubrics");
  // In the runner the Stop hook cannot run the gates (they need the container engine); it asks factoryctl's broker.
  const runner = inputs.runner;
  const broker = runner === undefined || spec.preflight === undefined ? undefined : { spool: makeSpool(join(dir, `${spec.label}.preflight`)), argv: spec.preflight.argv, cwd: spec.cwd, timeout_ms: spec.preflight.timeout_ms };
  const preflight = broker === undefined ? spec.preflight : { broker: broker.spool, timeout_ms: broker.timeout_ms };
  const guard: GuardConfig & { preflight?: { argv: string[]; timeout_ms: number } | { broker: BrokerSpool; timeout_ms: number }; post_edit: never[] } = {
    schema_version: 1,
    task_id: inputs.taskId,
    stage: spec.stage,
    ...spec.guard,
    readable_roots: [...spec.guard.readable_roots, rubrics],
    allowed_tools: allow,
    // No host-side post-edit commands: formatters and linters load config the builder can edit.
    post_edit: [],
    ...(preflight === undefined ? {} : { preflight }),
  };
  const check = inputs.validator.validate("guard-config.schema.json", guard);
  if (!check.valid) throw new Error(`guard config for ${spec.label}: ${check.errors.join("; ")}`);
  const guardConfigPath = join(dir, `${spec.label}.guard.json`);
  writeFileSync(guardConfigPath, `${JSON.stringify(guard, null, 2)}\n`, { mode: 0o600 });

  const t = inputs.telemetry;
  const telemetry = t === undefined ? undefined : telemetryEnv(t.config, { task: inputs.taskId, stage: spec.stage, label: spec.label, round: t.round, tier: t.tier, agent: spec.agent, release: release.info?.tag ?? "dev" });
  const env = sessionEnv({ home, configDir, tmpDir, cacheDir, guardConfig: guardConfigPath, modelPins: release.config.model_pins, ...(telemetry === undefined ? {} : { telemetry }) });
  if (runner === undefined && inputs.gateway !== undefined) env.ANTHROPIC_BASE_URL = inputs.gateway.baseUrl;
  if (runner !== undefined) {
    env.HTTPS_PROXY = runner.proxyUrl;
    env.NO_PROXY = (runner.noProxy ?? []).join(",");
    if (runner.baseUrl !== undefined) env.ANTHROPIC_BASE_URL = runner.baseUrl;
    // The collector is on the host's loopback, out of the runner's reach: the gateway relays OTLP to it (P2-08).
    if (runner.baseUrl !== undefined && env.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined) env.OTEL_EXPORTER_OTLP_ENDPOINT = runner.baseUrl;
  }
  const denials: Denial[] = [];
  const agent = agentDefinition(release, spec.agent, extraTools);
  if (!(spec.budgetUsd > 0)) throw new Error(`${spec.label}: no budget left for a session`);
  const options: Options = {
    cwd: spec.cwd,
    additionalDirectories: [...spec.extraDirs, rubrics],
    agent: spec.agent,
    agents: { [spec.agent]: agent },
    plugins: [{ type: "local", path: release.pluginDir }],
    settingSources: [],
    settings: sessionSettings(inputs, release),
    sandbox: sessionSandbox(inputs),
    // Settings and sandbox go on the CLI's command line, so they hold from its first moment.
    settingsDelivery: "argv",
    permissionMode: "dontAsk",
    tools: allow,
    allowedTools: allow,
    disallowedTools: [...tools.deny, ...release.tools.forbidden.map((f) => f.pattern)],
    model,
    effort: routing.effort as NonNullable<Options["effort"]>,
    env,
    hooks: {
      PreToolUse: [{
        matcher: "*",
        // A guard that throws refuses the call; by default the CLI would let it run.
        onFailure: "block",
        hooks: [guardHook(guard, (d) => denials.push(d), () => {
          const h = readHalt(inputs.home);
          return h === null ? null : describeHalt(h);
        })],
      }],
    },
    persistSession: true,
    // Its own process group, registered while it lives: a run that dies leaves nothing behind that the next one cannot reap (P1-02).
    // In the runner, a named container the same reaping, halt and abort remove.
    spawnClaudeCodeProcess: runner === undefined
      ? sessionSpawner(inputs.home, inputs.taskId, spec.label)
      : containerSpawner({ taskId: inputs.taskId, label: spec.label, setup: runner, mounts: runnerMounts({ spec, sessionDir: dir, guardConfig: guardConfigPath, pluginDir: release.pluginDir, ...(broker === undefined ? {} : { broker: broker.spool }) }), allowedEnv: Object.keys(env), logFile: join(dir, `${spec.label}.runner.log`) }),
    // Explicit limits, never a default: the agent's own turn limit and the session's share of the task budget.
    maxTurns: agent.maxTurns ?? 10,
    maxBudgetUsd: spec.budgetUsd,
    ...(spec.outputSchema === undefined ? {} : { outputFormat: { type: "json_schema", schema: spec.outputSchema } }),
    ...(inputs.abort === undefined ? {} : { abortController: inputs.abort }),
  };
  return { options, env, guardConfigPath, denials, ...(broker === undefined ? {} : { broker }) };
}

/**
 * What a runner session sees of the host, at the same paths: its working directory (writable
 * for the build only), its task directory, the CLI's home and config directory, the task's tool
 * cache, the bundle and readable roots, the release's plugin, and the mirror its worktree
 * borrows objects from. The guard config and the broker's answers are read-only; only the
 * broker's request spool is writable besides. The rest of the session directory, where
 * factoryctl writes the next session's files, is not mounted at all.
 */
export function runnerMounts(o: { spec: Omit<StageSpec, "budgetUsd">; sessionDir: string; guardConfig: string; pluginDir: string; broker?: BrokerSpool }): Mount[] {
  const ro = (path: string): Mount => ({ path, readOnly: true });
  return [
    { path: o.spec.cwd, readOnly: o.spec.stage !== "build" },
    { path: o.spec.guard.task_dir, readOnly: false },
    { path: join(o.sessionDir, "home"), readOnly: false },
    { path: join(o.sessionDir, "claude"), readOnly: false },
    { path: join(o.sessionDir, "cache"), readOnly: false },
    ...o.spec.extraDirs.map(ro),
    ...o.spec.guard.readable_roots.map(ro),
    ...alternates(o.spec.cwd).map(ro),
    ro(o.pluginDir),
    ro(o.guardConfig),
    ...(o.broker === undefined ? [] : [{ path: o.broker.requests, readOnly: false }, ro(o.broker.results)]),
  ];
}
