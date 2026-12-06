import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AgentName } from "./agents.ts";

/** Agents that run inside the srt sandbox. Codex uses its own sandbox, and opencode runs with full access. */
export const SANDBOXED_AGENTS = ["claude", "pi"] as const;
export type SandboxedAgent = (typeof SANDBOXED_AGENTS)[number];

export function isSandboxed(agent: AgentName): agent is SandboxedAgent {
  return (SANDBOXED_AGENTS as readonly string[]).includes(agent);
}

/** The settings file that `srt` reads. Network is off except for `allowedDomains`. */
export type SandboxSettings = {
  network: { allowedDomains: string[]; deniedDomains: string[] };
  filesystem: { denyRead: string[]; allowWrite: string[]; denyWrite: string[] };
};

/** The hosts pi's model providers use, read from ~/.pi/agent/models.json. Nothing if the file is missing. */
export function piHosts(home: string): string[] {
  let models: unknown;
  try {
    models = JSON.parse(readFileSync(join(home, ".pi", "agent", "models.json"), "utf8"));
  } catch {
    return [];
  }
  const hosts = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "baseUrl" && typeof value === "string") hosts.add(new URL(value).hostname);
      else walk(value);
    }
  };
  walk(models);
  return [...hosts];
}

/** What each sandboxed agent needs: the hosts for its own API, and the folders for its settings and login. */
const AGENT_SANDBOX: Record<SandboxedAgent, { hosts: (home: string) => string[]; configPaths: (home: string) => string[] }> = {
  claude: {
    hosts: () => ["api.anthropic.com", "statsig.anthropic.com", "sentry.io"],
    configPaths: (home) => [`${home}/.claude`, `${home}/.claude.json`, `${home}/.cache`, `${home}/.local/state`],
  },
  pi: {
    hosts: piHosts,
    configPaths: (home) => [`${home}/.pi`, `${home}/.cache`],
  },
};

/** `.` is the elf's folder: srt runs the agent there. */
export function sandboxSettings({ agent, home }: { agent: SandboxedAgent; home: string }): SandboxSettings {
  const { hosts, configPaths } = AGENT_SANDBOX[agent];
  return {
    network: { allowedDomains: hosts(home), deniedDomains: [] },
    filesystem: {
      denyRead: [],
      // The elf's folder, the temp folder (agents write scratch files there), and the agent's own config.
      allowWrite: [".", "/tmp", realpathSync(tmpdir()), ...configPaths(home)],
      denyWrite: [],
    },
  };
}

/** The `srt` command-line program, found inside the installed package. */
const srtCli = join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/sandbox-runtime/package.json")), "dist", "cli.js");

/** Wraps an agent command so it runs through `srt` with the given settings file. The agent's arguments are passed through untouched. */
export function sandboxCommand(
  { bin, args }: { bin: string; args: string[] },
  settingsPath: string,
): { bin: string; args: string[] } {
  return { bin: process.execPath, args: [srtCli, "--settings", settingsPath, "--", bin, ...args] };
}

/** Writes the settings to a fresh temp folder. Call `cleanup` when the run is over. */
export function writeSandboxSettings(settings: SandboxSettings): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "elves-sandbox-"));
  const path = join(dir, "srt-settings.json");
  writeFileSync(path, JSON.stringify(settings));
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
