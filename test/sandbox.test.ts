import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, existsSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { configHosts, parseAllowedHosts, parseUnixSocketPaths, sandboxSettings, sandboxCommand, writeSandboxSettings } from "../src/sandbox.ts";

describe("configHosts", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "config-")));
  });

  it("returns the host of every baseUrl in pi's models.json", () => {
    const file = join(dir, "models.json");
    writeFileSync(
      file,
      JSON.stringify({
        providers: {
          "framework-ai": { baseUrl: "http://100.120.131.76:8080/v1" },
          "runpod-l40s": { baseUrl: "https://abc-8080.proxy.runpod.net/v1" },
        },
      }),
    );

    expect(configHosts([file])).toEqual(["100.120.131.76", "abc-8080.proxy.runpod.net"]);
  });

  it("reads opencode's baseURL key too", () => {
    const file = join(dir, "opencode.json");
    writeFileSync(file, JSON.stringify({ provider: { "llama-swap": { options: { baseURL: "http://100.120.131.76:8080/v1" } } } }));

    expect(configHosts([file])).toEqual(["100.120.131.76"]);
  });

  it("skips config files that don't exist", () => {
    expect(configHosts([join(dir, "missing.json")])).toEqual([]);
  });

  it("lets an unreadable config file fail, instead of silently allowing no hosts", () => {
    const file = join(dir, "opencode.jsonc");
    writeFileSync(file, "// comment\n{}");

    expect(() => configHosts([file])).toThrow();
  });
});

describe("sandboxSettings", () => {
  let home: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "home-")));
  });

  it("lets claude reach only its API and write the elf's folder and its own config", () => {
    const settings = sandboxSettings({ agent: "claude", home });

    expect(settings.network.allowedDomains).toEqual(["api.anthropic.com", "statsig.anthropic.com", "sentry.io"]);
    expect(settings.filesystem.allowWrite).toEqual(
      expect.arrayContaining([".", `${home}/.claude`, `${home}/.claude.json`, `${home}/.cache`]),
    );
  });

  it("lets pi reach the hosts its providers use and write its own config", () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({ p: { baseUrl: "https://api.example.com/v1" } }));

    const settings = sandboxSettings({ agent: "pi", home });

    expect(settings.network.allowedDomains).toEqual(["api.example.com"]);
    expect(settings.filesystem.allowWrite).toEqual(expect.arrayContaining([".", `${home}/.pi`]));
  });

  it("lets codex reach only OpenAI and write the elf's folder and its own config", () => {
    const settings = sandboxSettings({ agent: "codex", home });

    expect(settings.network.allowedDomains).toEqual(["chatgpt.com", "api.openai.com", "auth.openai.com"]);
    expect(settings.filesystem.allowWrite).toEqual(expect.arrayContaining([".", `${home}/.codex`]));
  });

  it("lets opencode reach the hosts in its config and write its config and data", () => {
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(home, ".config", "opencode", "opencode.json"),
      JSON.stringify({ provider: { "llama-swap": { options: { baseURL: "http://100.120.131.76:8080/v1" } } } }),
    );

    const settings = sandboxSettings({ agent: "opencode", home });

    expect(settings.network.allowedDomains).toEqual(["100.120.131.76"]);
    expect(settings.filesystem.allowWrite).toEqual(
      expect.arrayContaining([".", `${home}/.config/opencode`, `${home}/.local/share/opencode`, `${home}/.local/state`]),
    );
  });

  it("denies all network except the hosts listed, and nothing else", () => {
    const settings = sandboxSettings({ agent: "pi", home });

    expect(settings.network).toEqual({ allowedDomains: [], deniedDomains: [] });
    expect(settings.filesystem.denyWrite).toEqual([]);
  });

  it("stays closed on localhost unless the elf asks for local binding", () => {
    const settings = sandboxSettings({ agent: "pi", home });

    expect(settings.network.allowLocalBinding).toBeUndefined();
    expect(settings.network.allowUnixSockets).toBeUndefined();
  });

  it("opens localhost for an elf with local binding, keeping external egress filtered", () => {
    const settings = sandboxSettings({ agent: "pi", home, localBinding: true });

    expect(settings.network.allowLocalBinding).toBe(true);
    expect(settings.network.allowUnixSockets).toBeUndefined();
    expect(settings.network.allowedDomains).toEqual([]);
  });

  it("allows only the listed unix sockets, deduplicated", () => {
    const settings = sandboxSettings({
      agent: "claude",
      home,
      unixSockets: ["/Users/u/.orbstack/run/docker.sock", "/Users/u/.orbstack/run/docker.sock"],
    });

    expect(settings.network.allowUnixSockets).toEqual(["/Users/u/.orbstack/run/docker.sock"]);
    expect(settings.network.allowLocalBinding).toBeUndefined();
  });

  it("adds the elf's own allowed hosts to the agent's hosts, without repeats", () => {
    const settings = sandboxSettings({ agent: "claude", home, extraHosts: ["github.com", "api.anthropic.com"] });

    expect(settings.network.allowedDomains).toEqual(["api.anthropic.com", "statsig.anthropic.com", "sentry.io", "github.com"]);
  });

  it("lets programs check TLS certificates through macOS's trust service, which Codex and gh need", () => {
    expect(sandboxSettings({ agent: "codex", home }).enableWeakerNetworkIsolation).toBe(true);
  });

  it("writes to the temp folder, so agents can make their scratch files", () => {
    const settings = sandboxSettings({ agent: "claude", home });

    expect(settings.filesystem.allowWrite).toContain("/tmp");
  });
});

describe("sandboxCommand", () => {
  it("runs the agent through srt, after its settings file, with the agent's args untouched", () => {
    const command = sandboxCommand({ bin: "claude", args: ["-p", "--", "do it; rm -rf ~"] }, "/tmp/s.json");

    expect(command.bin).toBe(process.execPath);
    expect(command.args[0]).toMatch(/sandbox-runtime.*cli\.js$/);
    expect(command.args.slice(1)).toEqual(["--settings", "/tmp/s.json", "--", "claude", "-p", "--", "do it; rm -rf ~"]);
  });
});

describe("writeSandboxSettings", () => {
  it("writes the settings to a file, and removes it on cleanup", () => {
    const settings = sandboxSettings({ agent: "claude", home: "/home/x" });

    const { path, cleanup } = writeSandboxSettings(settings);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(settings);

    cleanup();
    expect(existsSync(path)).toBe(false);
  });
});

describe("parseAllowedHosts", () => {
  it("reads hosts one per line, or separated by commas and spaces, without repeats", () => {
    expect(parseAllowedHosts("github.com\napi.github.com, example.org  github.com\n\n")).toEqual([
      "github.com",
      "api.github.com",
      "example.org",
    ]);
  });

  it("cuts URLs down to their host, keeping a port", () => {
    expect(parseAllowedHosts("https://github.com/org/repo/issues?q=1\nhttp://localhost:8080/x\nGitHub.com/foo")).toEqual([
      "github.com",
      "localhost:8080",
    ]);
  });

  it("keeps wildcards and IP addresses", () => {
    expect(parseAllowedHosts("*.github.com 100.120.131.76:8080")).toEqual(["*.github.com", "100.120.131.76:8080"]);
  });

  it("is empty for an empty field", () => {
    expect(parseAllowedHosts("   ")).toEqual([]);
  });

  it.each(["*", "github.*", "not a host!", "https://", "-bad.com", "a..b"])("refuses %j", (entry) => {
    expect(parseAllowedHosts(entry)).toBeUndefined();
  });
});

describe("parseUnixSocketPaths", () => {
  it("reads absolute paths one per line, or separated by commas and spaces, without repeats", () => {
    expect(
      parseUnixSocketPaths("/Users/u/.orbstack/run/docker.sock\n/var/run/docker.sock, /tmp/x  /Users/u/.orbstack/run/docker.sock\n\n"),
    ).toEqual(["/Users/u/.orbstack/run/docker.sock", "/var/run/docker.sock", "/tmp/x"]);
  });

  it("expands a leading ~/ to the home directory", () => {
    expect(parseUnixSocketPaths("~/.orbstack/run/docker.sock")).toEqual([join(homedir(), ".orbstack/run/docker.sock")]);
  });

  it("is empty for an empty field", () => {
    expect(parseUnixSocketPaths("   ")).toEqual([]);
  });

  it.each(["docker.sock", "./docker.sock", "https://x", "~", "..."])("refuses %j", (entry) => {
    expect(parseUnixSocketPaths(entry)).toBeUndefined();
  });
});
