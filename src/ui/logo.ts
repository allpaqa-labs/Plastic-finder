// Plastic logo shown on the start screen, converted from plastic-symbol-small.svg into Braille dots (2x4 per character).
import type { Look } from "./screen.ts";

const ART = [
  "⢀⣴⣶⣿⣶⣦ ⢀⣴⣾⣿⣿⣦⡀",
  "⣾⣿⣿⣿⣿⣿ ⣾⣿⣿⣿⣿⣿⣿",
  "⢻⣿⣿⣿⣿⣿⡀⠹⣿⣿⣿⣿⣿⠏",
  " ⢉⣻⣿⣿⣿⣿⣤⡈⠙⠛⠋⠁ ",
  "⣰⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡆",
  "⣿⣿⣿⣿⣿⣿⡿⣿⣿⣿⣿⣿⣿⡟",
  "⠈⠻⣿⣿⡿⠟⠁⠘⠿⣿⣿⡿⠟⠁",
];
export const LOGO_WIDTH = 14;
/** Same center-to-edge green gradient as the original logo, omitting dark center stops that sink into dark backgrounds. */
const STOPS: ReadonlyArray<readonly [number, number, number]> = [
  [0x29, 0x7a, 0x12],
  [0x37, 0x90, 0x1a],
  [0x48, 0xaa, 0x2b],
  [0x5b, 0xb2, 0x3e],
  [0x79, 0xc5, 0x5f],
  [0x96, 0xd3, 0x82],
  [0xb8, 0xe3, 0xa8],
];
const STEPS = 32;
/** Frames per full animation cycle (~5.8s at BEAT_MS=120ms). */
const CYCLE = 48;
const PALETTE = Array.from({ length: STEPS }, (_, k) => {
  const scaled = (k / (STEPS - 1)) * (STOPS.length - 1);
  const i = Math.min(STOPS.length - 2, Math.floor(scaled));
  const f = scaled - i;
  const a = STOPS[i]!;
  const b = STOPS[i + 1]!;
  const hex = (c: number) => Math.round(a[c]! + (b[c]! - a[c]!) * f).toString(16).padStart(2, "0");
  return `#${hex(0)}${hex(1)}${hex(2)}`;
});
const cache = new WeakMap<Look, Array<(text: string) => string>>();

function inks(look: Look): Array<(text: string) => string> {
  let list = cache.get(look);
  if (!list) {
    list = PALETTE.map((hex) => look.ink(hex));
    cache.set(look, list);
  }
  return list;
}

export function logoLines(look: Look, beat = 0): string[] {
  const greens = inks(look);
  const [cx, cy] = [(LOGO_WIDTH - 1) / 2, (ART.length - 1) / 2];
  // Orbit the radial highlight center around the logo and add a subtle concentric ripple.
  const phase = ((((beat % CYCLE) + CYCLE) % CYCLE) / CYCLE) * Math.PI * 2;
  const gx = 0.36 * Math.cos(phase);
  const gy = 0.36 * Math.sin(phase);
  return ART.map((line, y) => [...line].map((c, x) => {
    if (c === " ") return c;
    const nx = (x - cx) / cx;
    const ny = (y - cy) / cy;
    const radial = Math.hypot(nx - gx, ny - gy) / 1.32;
    const ripple = 0.14 * Math.sin(Math.hypot(nx, ny) * 3.2 - phase * 2);
    const v = Math.max(0, Math.min(1, radial + ripple));
    return greens[Math.min(greens.length - 1, Math.floor(v * greens.length))]!(c);
  }).join(""));
}
