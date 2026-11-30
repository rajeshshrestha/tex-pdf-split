'use strict';

// From the repository root, regenerate the Marketplace PNG after editing the glyph:
// node scripts/render-icon.js | inkscape --pipe --export-type=png --export-filename=media/texleaf.png
const { readFileSync } = require('node:fs');
const path = require('node:path');

const media = path.resolve(__dirname, '../media');
const glyph = readFileSync(path.join(media, 'navigator.svg'), 'utf8');
const artwork = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="tile" x2="100%" y2="100%">
      <stop stop-color="#215647"/><stop offset="1" stop-color="#123832"/>
    </linearGradient>
    <linearGradient id="leaf" x1="100%" x2="0%" y2="100%">
      <stop stop-color="#eaf6b0"/><stop offset="1" stop-color="#93ddaf"/>
    </linearGradient>
    <mask id="mark" maskUnits="userSpaceOnUse" x="0" y="0" width="256" height="256">
      <g transform="translate(23 23) scale(8.75)">${glyph}</g>
    </mask>
  </defs>
  <rect x="4" y="4" width="248" height="248" rx="54" fill="url(#tile)"/>
  <rect x="23" y="23" width="210" height="210" fill="url(#leaf)" mask="url(#mark)"/>
</svg>`;

process.stdout.write(artwork);
