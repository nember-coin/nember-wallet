// The brand fonts: Inter (text) and Space Grotesk (headings), both SIL OFL 1.1.
// assets/fonts holds Latin subsets made with fontTools pyftsubset from the
// official releases (Inter 4.1, Space Grotesk 2.0):
//   --unicodes=U+0020-007E,U+00A0-00FF,U+0131,U+0152-0153,U+2010-2027,U+2030-203A,U+20AC,U+2122,U+2190-2193,U+2212
//   --layout-features=kern,liga,calt,tnum,case --flavor=woff2 --no-hinting --desubroutinize
// Anything outside the subset falls back to the system font.
// Copyright (c) 2026 Nember developers. MIT license.
import { readFileSync } from 'node:fs';

export const FONTS = [
  { file: 'inter-400.woff2', family: 'Inter', weight: 400 },
  { file: 'inter-500.woff2', family: 'Inter', weight: 500 },
  { file: 'inter-600.woff2', family: 'Inter', weight: 600 },
  { file: 'space-grotesk-400.woff2', family: 'Space Grotesk', weight: 400 },
  { file: 'space-grotesk-500.woff2', family: 'Space Grotesk', weight: 500 },
];
export const FONT_LICENSES = ['OFL-Inter.txt', 'OFL-SpaceGrotesk.txt'];
const RANGE = 'U+0020-007E, U+00A0-00FF, U+0131, U+0152-0153, U+2010-2027, U+2030-203A, U+20AC, U+2122, U+2190-2193, U+2212';

export const fontBytes = (f) => readFileSync(`assets/fonts/${f.file}`);

/** @font-face rules; `url` gives each font's address (a file or a data: URI). */
export function fontCss(url) {
  return FONTS.map((f) => `@font-face { font-family: "${f.family}"; font-style: normal; font-weight: ${f.weight}; ` +
    `font-display: swap; src: url("${url(f)}") format("woff2"); unicode-range: ${RANGE}; }`).join('\n') + '\n';
}
