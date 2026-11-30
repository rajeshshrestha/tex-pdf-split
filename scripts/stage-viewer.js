'use strict';
const fs = require('node:fs');
const path = require('node:path');
const source = path.dirname(require.resolve('pdfjs-dist/package.json'));
const target = path.resolve(__dirname, '../media/pdfjs');
for (const name of ['build/pdf.min.mjs', 'build/pdf.worker.min.mjs', 'web/pdf_viewer.mjs', 'web/pdf_viewer.css', 'web/images', 'standard_fonts', 'cmaps', 'wasm', 'iccs', 'LICENSE']) {
  fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
  fs.cpSync(path.join(source, name), path.join(target, name), { recursive: true });
}
