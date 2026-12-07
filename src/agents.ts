import { PiLog, ClaudeLog, CodexLog, OpencodeLog, type EventLog } from "./parsers.ts";
import { homedir } from "node:os";
import { runCommand, type RunResult } from "./runner.ts";
import { sandboxCommand, sandboxEnv, sandboxSettings, writeSandboxSettings } from "./sandbox.ts";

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
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
};
export type RunAgent = (request: AgentRequest) => Promise<RunResult>;

/** Every agent runs inside the srt sandbox. */
export const runAgent: RunAgent = async ({ agent, model, prompt, allowedHosts = [], ...rest }) => {
  const command = agentCommand(agent, prompt, model);
  const settings = writeSandboxSettings(sandboxSettings({ agent, home: homedir(), extraHosts: allowedHosts }));
  try {
    return await runCommand({ ...sandboxCommand(command, settings.path), env: sandboxEnv(agent), log: createLog(agent), ...rest });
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
