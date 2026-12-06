import { PiLog, ClaudeLog, CodexLog, OpencodeLog, type EventLog } from "./parsers.ts";
import { homedir } from "node:os";
import { runCommand, type RunResult } from "./runner.ts";
import { isSandboxed, sandboxCommand, sandboxSettings, writeSandboxSettings } from "./sandbox.ts";

export const AGENTS = ["pi", "claude", "codex", "opencode"] as const;
export type AgentName = (typeof AGENTS)[number];

export type AgentRequest = {
  agent: AgentName;
  model: string;
  prompt: string;
  directory: string;
  timeoutMs: number;
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
};
export type RunAgent = (request: AgentRequest) => Promise<RunResult>;

/** Claude Code and pi run inside the srt sandbox. Codex and opencode don't use srt. */
export const runAgent: RunAgent = async ({ agent, model, prompt, ...rest }) => {
  const command = agentCommand(agent, prompt, model);
  const log = createLog(agent);
  if (!isSandboxed(agent)) return runCommand({ ...command, log, ...rest });

  const settings = writeSandboxSettings(sandboxSettings({ agent, home: homedir() }));
  try {
    return await runCommand({ ...sandboxCommand(command, settings.path), log, ...rest });
  } finally {
    settings.cleanup();
  }
};

/**
 * The command line that runs an agent once, without a human in the loop.
 * Agents get no permission prompts: nobody is there to answer one, so a factory would stall otherwise.
 * Claude and pi run inside the srt sandbox (see sandbox.ts). Codex uses its own sandbox. opencode runs with full access.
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
        // Codex's own sandbox: writes only inside the elf's folder. Its network is open, because
        // Codex can't reach the internet through the srt sandbox (see the open network issue).
        args: [
          "exec", "--json", "--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true",
          "--skip-git-repo-check", ...modelArgs, ...promptArgs,
        ],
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
