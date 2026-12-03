#!/usr/bin/env node
// Generates the 64 account colours (task VM-348, docs/DESIGN.md "Account colours"). Run once; the output is pasted into
// packages/web/src/ui/accountColors.ts and stays fixed there (re-running prints the same list).
// OKLCH: 16 hues outside violet/purple (owner palette rule: none between 260° and 350°) × 4 lightness/chroma steps.
// Each colour's relative luminance is solved into 0.145–0.245, so it keeps ≥ 3:1 on the light (#FFFFFF/#F0F2F5) and the
// dark (#14171C/#1A1E24) surfaces, and black or white text on it ≥ 4.5:1. Index i: step i / 16, hue (i × 7) mod 16 —
// consecutive indices are far apart in hue. OKLab matrices: Björn Ottosson, "A perceptual color space" (public domain).

const HUES = 16;
const GAP = [260, 350]; // excluded hue range (indigo, violet, purple, magenta)
const STEPS = [
  { lum: 0.19, chroma: 0.17, shift: 0 },
  { lum: 0.15, chroma: 0.11, shift: 0.5 },
  { lum: 0.235, chroma: 0.13, shift: 0.25 },
  { lum: 0.165, chroma: 0.2, shift: 0.75 },
];

function hueAt(pos) {
  const span = 360 - (GAP[1] - GAP[0]);
  const h = GAP[1] + (pos * span) / HUES;
  return h % 360;
}

function oklchToLinear(L, C, h) {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

const inGamut = (rgb) => rgb.every((c) => c >= -1e-6 && c <= 1 + 1e-6);
const luminance = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const enc = (c) => {
  const v = Math.min(1, Math.max(0, c));
  return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
};

/** The lightness giving the target luminance at this hue and chroma; chroma shrinks until it is in sRGB. */
function solve(target, chroma, h) {
  for (let C = chroma; C >= 0; C -= 0.005) {
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 40; k++) {
      const mid = (lo + hi) / 2;
      if (luminance(oklchToLinear(mid, C, h)) < target) lo = mid;
      else hi = mid;
    }
    const rgb = oklchToLinear(lo, C, h);
    if (inGamut(rgb)) return rgb;
  }
  throw new Error(`no colour for hue ${h}`);
}

const out = [];
for (let i = 0; i < 64; i++) {
  const step = STEPS[Math.floor(i / HUES)];
  const pos = ((i % HUES) * 7) % HUES;
  const h = hueAt(pos + step.shift);
  const rgb = solve(step.lum, step.chroma, h);
  out.push(
    '#' +
      rgb
        .map((c) => enc(c).toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase(),
  );
}
console.log(JSON.stringify(out));
