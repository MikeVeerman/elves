import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { SANDBOXED_AGENTS, isSandboxed, piHosts, sandboxSettings, sandboxCommand, writeSandboxSettings } from "../src/sandbox.ts";

describe("SANDBOXED_AGENTS", () => {
  it("covers claude and pi for now", () => {
    expect(SANDBOXED_AGENTS).toEqual(["claude", "pi"]);
  });

  it("leaves codex and opencode out", () => {
    expect(isSandboxed("codex")).toBe(false);
    expect(isSandboxed("opencode")).toBe(false);
    expect(isSandboxed("pi")).toBe(true);
  });
});

describe("piHosts", () => {
  let home: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "home-")));
  });

  it("returns the host of every provider baseUrl in pi's models.json", () => {
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "models.json"),
      JSON.stringify({
        providers: {
          "framework-ai": { baseUrl: "http://100.120.131.76:8080/v1" },
          "runpod-l40s": { baseUrl: "https://abc-8080.proxy.runpod.net/v1" },
        },
      }),
    );

    expect(piHosts(home)).toEqual(["100.120.131.76", "abc-8080.proxy.runpod.net"]);
  });

  it("returns no hosts when pi has no models.json", () => {
    expect(piHosts(home)).toEqual([]);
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

  it("denies all network except the hosts listed, and nothing else", () => {
    const settings = sandboxSettings({ agent: "pi", home });

    expect(settings.network).toEqual({ allowedDomains: [], deniedDomains: [] });
    expect(settings.filesystem.denyWrite).toEqual([]);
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
