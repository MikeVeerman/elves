import { PiLog, ClaudeLog, CodexLog, OpencodeLog, PlainLog, type EventLog } from "./parsers.ts";
import { homedir } from "node:os";
import { runCommand, type RunResult } from "./runner.ts";
import { sandboxCommand, sandboxSettings, writeSandboxSettings } from "./sandbox.ts";

export const AGENTS = ["pi", "claude", "codex", "opencode"] as const;
export type AgentName = (typeof AGENTS)[number];

export type AgentRequest = {
  agent: AgentName;
  model: string;
  prompt: string;
  directory: string;
  timeoutMs: number;
  /** Extra hosts the agent may reach, on top of the ones its own API needs. */
  allowedHosts?: string[];
  /** Allow direct localhost connections and local binds, so the elf can run and reach its own local services. */
  localBinding?: boolean;
  /** Absolute paths of local unix sockets the agent may use, e.g. a Docker daemon's socket. */
  unixSockets?: string[];
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
};
export type RunAgent = (request: AgentRequest) => Promise<RunResult>;

/** Every agent runs inside the srt sandbox. */
export const runAgent: RunAgent = async ({ agent, model, prompt, allowedHosts = [], localBinding, unixSockets, ...rest }) => {
  const command = agentCommand(agent, prompt, model);
  const settings = writeSandboxSettings(sandboxSettings({ agent, home: homedir(), extraHosts: allowedHosts, localBinding, unixSockets }));
  try {
    return await runCommand({ ...sandboxCommand(command, settings.path), log: createLog(agent), ...rest });
  } finally {
    settings.cleanup();
  }
};

/**
 * The command line that runs an agent once, without a human in the loop.
 * Agents get no permission prompts: nobody is there to answer one, so a factory would stall otherwise.
 * They all run inside the srt sandbox (see sandbox.ts), which limits what they can write and reach.
 * The prompt always comes after "--", so a prompt starting with "-" isn't read as an option.
 */
export function agentCommand(agent: AgentName, prompt: string, model: string): { bin: string; args: string[] } {
  const modelArgs = model ? ["--model", model] : [];
  const promptArgs = ["--", prompt];
  switch (agent) {
    case "pi":
      return { bin: "pi", args: ["--mode", "json", ...modelArgs, "-p", ...promptArgs] };
    case "claude":
      return {
        bin: "claude",
        args: ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", ...modelArgs, ...promptArgs],
      };
    case "codex":
      return {
        bin: "codex",
        // Codex's own sandbox is off: srt is the sandbox, and macOS can't start a sandbox inside another one.
        args: ["exec", "--json", "--sandbox", "danger-full-access", "--skip-git-repo-check", ...modelArgs, ...promptArgs],
      };
    case "opencode":
      return { bin: "opencode", args: ["run", "--format", "json", ...modelArgs, ...promptArgs] };
  }
}

export function createLog(agent: AgentName): EventLog {
  switch (agent) {
    case "pi":
      return new PiLog();
    case "claude":
      return new ClaudeLog();
    case "codex":
      return new CodexLog();
    case "opencode":
      return new OpencodeLog();
  }
}

export type PrecheckRequest = {
  /** The shell command to run. Run inside the sandbox, so it's no more trusted than the agent. */
  command: string;
  directory: string;
  agent: AgentName;
  allowedHosts: string[];
  /** Allow direct localhost connections and local binds, so the precheck can reach local services too. */
  localBinding?: boolean;
  /** Absolute paths of local unix sockets the precheck may use, e.g. a Docker daemon's socket. */
  unixSockets?: string[];
  signal?: AbortSignal;
};

/** A precheck is only worthwhile if it's cheap; anything slower isn't a cheap check. */
const PRECHECK_TIMEOUT_MS = 60_000;

/**
 * A cheap "is there backlog work?" check for a loop elf, run before the expensive agent call.
 * Exit 0 means "run the agent"; any non-zero exit means "nothing to do, nap instead". Returns true
 * when the agent should be run.
 */
export const runPrecheck: (request: PrecheckRequest) => Promise<boolean> = async ({ command, directory, agent, allowedHosts, localBinding, unixSockets, signal }) => {
  const settings = writeSandboxSettings(sandboxSettings({ agent, home: homedir(), extraHosts: allowedHosts, localBinding, unixSockets }));
  try {
    const result = await runCommand({
      ...sandboxCommand({ bin: "sh", args: ["-c", command] }, settings.path),
      directory,
      log: new PlainLog(),
      timeoutMs: PRECHECK_TIMEOUT_MS,
      killGraceMs: 3000,
      signal,
    });
    return result.exitCode === 0;
  } finally {
    settings.cleanup();
  }
};
