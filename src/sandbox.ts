import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AgentName } from "./agents.ts";

/** The settings file that `srt` reads. Network is off except for `allowedDomains`. */
export type SandboxSettings = {
  network: { allowedDomains: string[]; deniedDomains: string[] };
  filesystem: { denyRead: string[]; allowWrite: string[]; denyWrite: string[] };
};

/**
 * The hosts that the `baseUrl` / `baseURL` settings in these config files point to. Missing files are skipped.
 * A file that can't be read as JSON is an error, so the run fails instead of silently getting no hosts.
 */
export function configHosts(files: string[]): string[] {
  const hosts = new Set<string>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (/^base_?url$/i.test(key) && typeof value === "string") hosts.add(new URL(value).hostname);
      else walk(value);
    }
  };
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    walk(JSON.parse(text));
  }
  return [...hosts];
}

/** What each agent needs: the hosts for its own API, and the folders for its settings and login. */
const AGENT_SANDBOX: Record<AgentName, { hosts: (home: string) => string[]; configPaths: (home: string) => string[] }> = {
  claude: {
    hosts: () => ["api.anthropic.com", "statsig.anthropic.com", "sentry.io"],
    configPaths: (home) => [`${home}/.claude`, `${home}/.claude.json`, `${home}/.cache`, `${home}/.local/state`],
  },
  pi: {
    hosts: (home) => configHosts([join(home, ".pi", "agent", "models.json")]),
    configPaths: (home) => [`${home}/.pi`, `${home}/.cache`],
  },
  codex: {
    // chatgpt.com for a ChatGPT login, api.openai.com for an API key, auth.openai.com to refresh the login.
    hosts: () => ["chatgpt.com", "api.openai.com", "auth.openai.com"],
    configPaths: (home) => [`${home}/.codex`, `${home}/.cache`],
  },
  opencode: {
    hosts: (home) => configHosts([join(home, ".config", "opencode", "opencode.json"), join(home, ".config", "opencode", "opencode.jsonc")]),
    configPaths: (home) => [`${home}/.config/opencode`, `${home}/.local/share/opencode`, `${home}/.local/state`, `${home}/.cache`],
  },
};

/** `.` is the elf's folder: srt runs the agent there. `extraHosts` are the elf's own allowed hosts. */
export function sandboxSettings({
  agent,
  home,
  extraHosts = [],
}: {
  agent: AgentName;
  home: string;
  extraHosts?: string[];
}): SandboxSettings {
  const { hosts, configPaths } = AGENT_SANDBOX[agent];
  return {
    network: { allowedDomains: [...new Set([...hosts(home), ...extraHosts])], deniedDomains: [] },
    filesystem: {
      denyRead: [],
      // The elf's folder, the temp folder (agents write scratch files there), and the agent's own config.
      allowWrite: [".", "/tmp", realpathSync(tmpdir()), ...configPaths(home)],
      denyWrite: [],
    },
  };
}

/**
 * Environment variables an agent needs to work inside the sandbox.
 * On macOS, Codex checks TLS certificates through the system's trust service, which the sandbox blocks,
 * so every HTTPS request fails. Given a CA file, Codex checks certificates itself and works.
 */
export function sandboxEnv(agent: AgentName, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (agent === "codex" && platform === "darwin") return { CODEX_CA_CERTIFICATE: "/etc/ssl/cert.pem" };
  return {};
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

/**
 * Reads a list of hosts typed by a person: one per line (commas and spaces work too).
 * Each entry may be a full URL (`https://github.com/org/repo/issues`), a host (`api.github.com`),
 * a wildcard (`*.github.com`) or a host with a port (`localhost:8080`). URLs are cut down to their
 * host, because the sandbox allows hosts, not paths. Returns undefined when an entry isn't a host.
 */
export function parseAllowedHosts(text: string): string[] | undefined {
  const hosts = new Set<string>();
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const host = toHost(entry);
    if (!host) return undefined;
    hosts.add(host);
  }
  return [...hosts];
}

const HOST = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;

function toHost(entry: string): string | undefined {
  let host = entry.toLowerCase();
  if (host.includes("://")) {
    try {
      const url = new URL(host);
      host = url.port ? `${url.hostname}:${url.port}` : url.hostname;
    } catch {
      return undefined;
    }
  } else {
    host = host.replace(/[/?#].*$/, "");
  }
  return HOST.test(host) ? host : undefined;
}
