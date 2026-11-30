# TeX PDF Split

Open a LaTeX file and run **TeX PDF Split: Open TeX and PDF Side by Side** from the Command Palette. You can also use the split icon on a TeX editor or the context menu on a TeX file in Explorer. The source uses the normal VS Code editor. The PDF pane supports scrolling, page numbers, zoom, selectable text and internal links.

- **Source to PDF.** Place the cursor in typeset text and click the right arrow in the source editor toolbar. The PDF scrolls to the corresponding passage and briefly highlights it.
- **PDF to source.** Double-click a passage, or use Ctrl+click (Cmd+click on macOS). A single click followed by **← Source** also jumps to that position. With no point selected, the button uses the center of the visible page.
- **Recompile.** The green button saves modified LaTeX project sources and runs latexmk with SyncTeX enabled. External PDF builds also refresh the open pane. SyncTeX uses the most recent compilation.

## Requirements

Open a trusted local folder in VS Code. Install latexmk, synctex and the LaTeX engine on the machine running the workspace extension host. The PDF viewer uses a bundled copy of Mozilla PDF.js. The extension runs alongside LaTeX Workshop and can also run independently.

The extension follows a `% !TeX root = ...` directive, or looks for a document class in the source and its ancestor directories inside the workspace. When several root documents are possible, select the intended one. To make the choice permanent, set `texPdfSplit.rootFile` for that workspace. For a custom output directory or job name, set `texPdfSplit.pdfFile` relative to the root document. The PDF and its SyncTeX file should be together. A root-level TeX program directive can select XeLaTeX or LuaLaTeX.

## Install or rebuild

Use **Extensions: Install from VSIX…** to install the packaged extension. To rebuild it from source, run `npm ci --ignore-scripts --omit=optional`, then `npm run package`.
