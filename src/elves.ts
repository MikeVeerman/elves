import { raw } from "hono/html";
import type { Status } from "./supervisor.ts";
import type { ElfKind } from "./store.ts";

export type Mood = "working" | "sleeping" | "off" | "alert" | "grumpy";

const PALETTE: Record<string, string> = {
  B: "#ffd34d", // bell
  H: "#2e8b57", // hat
  h: "#1f5f3b", // hat brim
  S: "#f2c9a0", // skin
  E: "#2b2b2b", // eye
  C: "#b57f5a", // closed eye
  M: "#d9776a", // mouth
  R: "#c0392b", // tunic
  r: "#8e2a20", // tunic hem
  W: "#3b2a1a", // belt
  G: "#ffd34d", // buckle
  L: "#2e8b57", // legs
  K: "#5a3a1a", // boots
  T: "#8b5a2b", // hammer handle
  I: "#9aa3ad", // hammer head
  A: "#4a4f57", // anvil
  X: "#e53935", // exclamation mark
  J: "#3f6fd1", // timed elf's hat
  j: "#274a91", // timed elf's hat brim
  N: "#a35b26", // eyebrow (warm, so it doesn't merge into the dark green hat brim)
  F: "#a4463c", // scowl
};

/** The elf, 18 x 16 pixels. "." is transparent. The right side leaves room for the hammer and anvil. */
export const SPRITE = [
  ".........B........",
  "........HH........",
  ".......HHHH.......",
  "......HHHHH.......",
  ".....HHHHHH.......",
  "....hhhhhhhh......",
  "....SSSSSSSS......",
  "..SSSESSSSESSS....",
  "....SSSMMSSS......",
  ".....SSSSSS.......",
  "....RRRRRRRR......",
  "...SRRRRRRRRS.....",
  "....WWWGWWWW......",
  "....rrrrrrrr......",
  ".....LL..LL.......",
  "....KKK..KKK......",
];

const ANVIL = ["..............AAAA", "...............AA.", "..............AAAA"];

// Furrowed brows slanting towards the middle, over a mouth that is not pleased: [x, y, color].
// Drawn on top of the sprite, so the brows sit over the forehead and the scowl over the smile.
const GRUMPY_FACE: [number, number, string][] = [
  [4, 6, "N"], [5, 6, "N"], [6, 7, "N"],
  [11, 6, "N"], [10, 6, "N"], [9, 7, "N"],
  [6, 8, "F"], [7, 8, "F"], [8, 8, "F"], [9, 8, "F"],
];

// Hammer raised above the right hand, and hammer down on the anvil: [x, y, color].
const HAMMER_UP: [number, number, string][] = [
  [13, 11, "T"], [14, 10, "T"], [14, 9, "T"], [14, 8, "T"], [14, 7, "T"], [13, 6, "I"], [14, 6, "I"], [15, 6, "I"],
  [13, 5, "I"], [14, 5, "I"], [15, 5, "I"],
];
const HAMMER_DOWN: [number, number, string][] = [
  [13, 11, "T"], [14, 11, "T"], [15, 11, "T"], [16, 10, "I"], [16, 11, "I"], [16, 12, "I"], [17, 10, "I"],
  [17, 11, "I"], [17, 12, "I"],
];

// A big "!" next to the elf's head.
const EXCLAMATION: [number, number, string][] = [
  [15, 1, "X"], [16, 1, "X"], [15, 2, "X"], [16, 2, "X"], [15, 3, "X"], [16, 3, "X"],
  [15, 4, "X"], [16, 4, "X"], [15, 5, "X"], [16, 5, "X"], [15, 7, "X"], [16, 7, "X"],
];

const LABELS: Record<Mood, string> = {
  working: "Working elf",
  sleeping: "Sleeping elf",
  off: "Elf off duty",
  alert: "Elf with a warning",
  grumpy: "Grumpy elf",
};

export function moodFor(status: Status): Mood {
  if (status.state === "sleeping") return "sleeping";
  if (status.state === "stopped") return "off";
  return "working";
}

/** A pixel-art elf as inline SVG. The animations live in the page's CSS (.elf-working, .elf-sleeping). */
/** Loop elves wear green hats; timed elves wear blue ones. */
export function elf(mood: Mood, size = 48, kind: ElfKind = "loop") {
  let sprite = mood === "sleeping" ? SPRITE.map((row) => row.replaceAll("E", "C")) : SPRITE;
  if (kind === "timed") sprite = sprite.map((row) => row.replaceAll("H", "J").replaceAll("h", "j"));
  const parts = [pixels(sprite)];

  if (mood === "grumpy") {
    parts.push(`<g class="scowl">${points(GRUMPY_FACE)}</g>`);
  }
  if (mood === "working") {
    parts.push(pixels(ANVIL, 13));
    parts.push(`<g class="frame-up">${points(HAMMER_UP)}</g>`, `<g class="frame-down">${points(HAMMER_DOWN)}</g>`);
  }
  if (mood === "alert") {
    parts.push(`<g class="exclaim">${points(EXCLAMATION)}</g>`);
  }
  if (mood === "sleeping") {
    parts.push(`<text class="z" x="13" y="6">z</text>`, `<text class="z z2" x="15" y="3">z</text>`);
  }

  return raw(
    `<svg class="elf elf-${mood}${kind === "timed" ? " elf-timed" : ""}" role="img" aria-label="${LABELS[mood]}" viewBox="0 0 18 16" ` +
      `width="${Math.round((size * 18) / 16)}" height="${size}" shape-rendering="crispEdges">${parts.join("")}</svg>`,
  );
}

function pixels(rows: string[], top = 0): string {
  return rows
    .flatMap((row, y) => [...row].map((c, x) => (c === "." ? "" : rect(x, y + top, c))))
    .join("");
}

function points(list: [number, number, string][]): string {
  return list.map(([x, y, c]) => rect(x, y, c)).join("");
}

function rect(x: number, y: number, color: string): string {
  return `<rect x="${x}" y="${y}" width="1" height="1" fill="${PALETTE[color]}"/>`;
}
