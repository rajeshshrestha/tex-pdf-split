# TeXLeaf – Overleaf Sync for VS Code

Edit LaTeX beside its compiled PDF and use Project Sync to review and synchronize changes with Overleaf and GitHub.

Open a LaTeX file and run **TeXLeaf: Open TeX and PDF Side by Side** from the Command Palette. You can also use the split icon on a TeX editor or the context menu on a TeX file in Explorer. The source uses the normal VS Code editor. The PDF pane supports scrolling, page numbers, zoom, selectable text and internal links.

- **Jump between panes.** Ctrl+click a word in the TeX editor to highlight the corresponding passage in the PDF. Ctrl+click the PDF to return to its source. The editor follows VS Code’s link modifier (Cmd+click on macOS by default). The PDF accepts either Ctrl+click or Cmd+click. The source toolbar arrow and the PDF’s **← Source** button also support navigation.
- **Recompile.** Press **Ctrl+Enter** in either pane, or click **Recompile**, to save the project sources and run latexmk. SyncTeX navigation uses the latest compilation.
- **Add a passage to Codex.** Select text in the TeX editor and press **Ctrl+Shift+Enter**, or right-click and choose **Add Passage to Codex**. With an empty selection, the shortcut selects the sentence at the cursor. In the PDF, select text and use the same shortcut or click **Add to Codex**. The extension maps the PDF selection to its TeX source and attaches the source lines to your current Codex chat draft. Add your question there and send it when ready. This action uses the OpenAI Codex VS Code extension.

## Document navigator

Click **TeXLeaf** in the Activity Bar, or run **TeXLeaf: Open Document Navigator**. The sidebar can stay open beside the source and PDF.

- **Document Outline** follows chapters, sections, and subsections across included files. Click a heading to open its source. **Reveal Current Section** expands the outline to the heading above the cursor.
- **Document Index** lists tables, figures, algorithms, labeled equations, theorem-like environments, command definitions, and labels. Expand a group to browse it. The navigator displays reference numbers and page information from the latest compilation when available.
- **Find Document Entry** searches across both views by title, label, section, or filename. Hover over an entry for **Show Entry in PDF**. For a labeled item, copy its reference or right-click to insert it at the source cursor.
- **Insert Math Symbol** searches common mathematical symbols. Use the insert action on a project command under **Symbols** to insert that command into the active TeX editor.

The outline updates as you edit. Built-in TeX sectioning commands and literal file includes are read from source. Numbering updates after compilation. Use **Choose Navigator Root Document** from the view menu to switch documents.

## Overleaf and GitHub synchronization

Open **TeXLeaf → Project Sync** in your LaTeX project. **Check Sync Status** fetches the configured branches and shows how many commits your local branch is ahead or behind. **Synchronize** fast-forwards to the newest version when it contains all the others. Independent changes stop synchronization and open a choice to review the merge.

- **Auto-Commit Selected Files and Synchronize** opens a checklist of changed files, including new files and deletions. Check the whole files to publish and press Enter. The extension saves selected open files, generates a commit message, and synchronizes the branch. Other staged changes keep their staging.
- **Configure Auto-Commit on Save** remembers a file selection for this workspace and branch. After you enable it, saving a selected file in VS Code automatically commits its saved contents and synchronizes. Nearby saves are grouped into one commit. Use the same command to change files, pause, resume, or turn it off. A merge or push error pauses automatic publishing. Use **Synchronize** or **Review and Merge Changes** to finish, then resume when ready.
- Both auto-commit pickers include Git-tracked files of any type, including extensionless files such as `latexmkrc`. New, untracked files qualify when their extension appears in `texPdfSplit.sync.fileExtensions`. The default list covers LaTeX sources, bibliography and style files, figures, and plot data. Auto-commit on save checks the same rule for each selected file.

- **Using an Overleaf-linked GitHub repository.** The default connection uses `origin` and its default branch. In Overleaf, use **Integrations → GitHub → Push Overleaf changes to GitHub** to make browser edits visible to VS Code. After synchronizing in VS Code, pull the changes from GitHub in the same Overleaf dialog. Project Sync detects outstanding `overleaf-*` and `overleaf/*` conflict branches. Use **Review an Overleaf Branch on GitHub** for a branch with another name. [Overleaf’s GitHub synchronization guide](https://docs.overleaf.com/integrations-and-add-ons/git-integration-and-github-synchronization/github-synchronization)
- **Publishing directly to both destinations.** Choose **Configure Overleaf Connection** and select a separate Git remote or paste the project’s Overleaf Git URL. The extension stores the remote selection in the checkout’s Git configuration and discovers the remote branch. Authentication uses VS Code’s Git environment and your Git credential helper. For Overleaf HTTPS, enter `git` as the username and your Overleaf Git token as the password when prompted. [Overleaf’s Git authentication guide](https://docs.overleaf.com/integrations-and-add-ons/git-integration-and-github-synchronization/git-integration/git-integration-authentication-tokens)
- **Reviewing competing edits.** Commit or stash pending tracked edits before starting. VS Code Source Control can stage individual local hunks for a commit. **Review and Merge Changes** starts a local merge and lists the differing files, including cleanly merged files. Select a file to compare versions, keep the current file, take the incoming file, or open the Merge Editor for a conflict. You can also edit the working file and choose **Stage Edited Resolution**. Inspect the staged result in Source Control, then choose **Finish Review and Synchronize**. If another branch also needs merging, the tool pauses for that review. **Abort Merge Review** cancels the active merge.

To publish part of your local work, stage files or use **Stage Selected Ranges** in Source Control, then choose **Commit Staged Changes and Synchronize** and enter a commit message. Unstaged edits can stay in the working copy when only a push is needed. If the checkout needs a fast-forward or merge, commit or stash remaining tracked edits first. Each push checks that its destination still points to the reviewed commit. If the second destination rejects a push, the tool identifies the completed push and retains the merge commit locally. Run **Synchronize** again after checking the reported error.

## Requirements

Open a trusted local folder in VS Code. Install latexmk, synctex and the LaTeX engine on the machine running the workspace extension host. The PDF viewer uses a bundled copy of Mozilla PDF.js. The extension runs alongside LaTeX Workshop and can also run independently.

The extension follows a `% !TeX root = ...` directive, or looks for a document class in the source and its ancestor directories inside the workspace. When several root documents are possible, select the intended one. To make the choice permanent, set `texPdfSplit.rootFile` for that workspace. For a custom output directory or job name, set `texPdfSplit.pdfFile` relative to the root document. The PDF and its SyncTeX file should be together. A root-level TeX program directive can select XeLaTeX or LuaLaTeX.

## Install or rebuild

Use **Extensions: Install from VSIX…** to install the packaged extension. To rebuild it from source, run `npm ci --ignore-scripts --omit=optional`, then `npm run package`.
