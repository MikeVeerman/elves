import { describe, it, expect } from "vitest";
import { elf, moodFor, SPRITE } from "../src/elves.ts";

const svg = async (mood: Parameters<typeof elf>[0], size?: number) => String(await elf(mood, size));

describe("SPRITE", () => {
  it("has rows of equal width", () => {
    const widths = new Set(SPRITE.map((row) => row.length));
    expect(widths.size).toBe(1);
  });
});

describe("elf", () => {
  it("draws crisp pixels as an SVG", async () => {
    const out = await svg("off");

    expect(out).toMatch(/^<svg/);
    expect(out).toContain('shape-rendering="crispEdges"');
    expect(out).toContain("<rect");
  });

  it("uses the requested size", async () => {
    expect(await svg("off", 96)).toContain('height="96"');
  });

  it("swings a hammer when working, in two frames", async () => {
    const out = await svg("working");

    expect(out).toContain('class="elf elf-working"');
    expect(out).toContain('class="frame-up"');
    expect(out).toContain('class="frame-down"');
  });

  it("snores when sleeping", async () => {
    const out = await svg("sleeping");

    expect(out).toContain('class="elf elf-sleeping"');
    expect(out).toContain(">z</text>");
  });

  it("frowns when it has been woken", async () => {
    const out = await svg("grumpy");

    expect(out).toContain('class="elf elf-grumpy"');
    expect(out).toContain('aria-label="Grumpy elf"');
    expect(out).toContain('class="scowl"');
    expect(out).toContain("#a4463c"); // the scowl
  });

  it("keeps a timed elf's blue hat when grumpy", async () => {
    const out = String(await elf("grumpy", 48, "timed"));

    expect(out).toContain("elf-timed");
    expect(out).toContain("#3f6fd1");
  });

  it("raises the alarm, with an exclamation mark", async () => {
    const out = await svg("alert");

    expect(out).toContain('class="elf elf-alert"');
    expect(out).toContain('aria-label="Elf with a warning"');
    expect(out).toContain('class="exclaim"');
  });

  it("wears a green hat by default, and a blue hat when timed", async () => {
    const loop = await svg("working");
    const timed = String(await elf("working", 48, "timed"));

    expect(loop).toContain("#2e8b57");
    expect(loop).not.toContain("#3f6fd1");
    expect(timed).toContain('fill="#3f6fd1"');
    expect(timed).toContain('fill="#274a91"');
    expect(timed).toContain('class="elf elf-working elf-timed"');
  });

  it("is greyed out when off", async () => {
    expect(await svg("off")).toContain('class="elf elf-off"');
  });

  it("hides the drawing from screen readers but gives it a label", async () => {
    expect(await svg("sleeping")).toContain('role="img" aria-label="Sleeping elf"');
  });
});

describe("moodFor", () => {
  it("maps each factory status to an elf mood", () => {
    expect(moodFor({ state: "working" })).toBe("working");
    expect(moodFor({ state: "stopping" })).toBe("working");
    expect(moodFor({ state: "sleeping", until: new Date() })).toBe("sleeping");
    expect(moodFor({ state: "stopped" })).toBe("off");
  });
});
