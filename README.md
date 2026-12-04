# Longview

A quiet desktop workspace for a folder of Markdown files. Windows, macOS, and Linux are the target platforms. The interface follows the **Focus** layout in `layout-studies`, with warm paper, charcoal ink, and muted olive accents.

## Downloads and releases

Download installers from [GitHub Releases](https://github.com/Punk-Science-Studios-Inc/longview/releases): Windows `.exe`/`.msi`, macOS `.dmg` for Apple Silicon and Intel, and Linux `.deb`/`.AppImage` for x64.

The `Desktop installers` workflow tests and builds all four targets on pushes to `main`, pull requests, and manual runs. Each successful job uploads installers as downloadable workflow artifacts. Pushing a version tag such as `v0.1.0` publishes a GitHub Release with all six installers and SHA-256 checksums, after every platform succeeds. The tag must match the version in `package.json`, `src-tauri/Cargo.toml`, and `src-tauri/tauri.conf.json`.

Windows installers are currently unsigned. macOS builds use an ad-hoc signature and are not notarized. Trusted publisher signing and Apple notarization require certificates; this workflow does not pretend those are configured.

## Install the lv command on Windows

From this checkout, run PowerShell:

```powershell
./scripts/install-windows.ps1
```

This builds the release executable and installs it as `~/.local/bin/lv.exe`, ensuring that directory is on your user PATH. Then run `lv`, `lv "C:\\path\\to\\note.md"`, or `lv "C:\\path\\to\\folder"`. Open a new terminal if it has an older PATH. Run the installer again after updating the source. This command-line installation is independent of the graphical installers.

The installer also registers Longview for `.md` and `.markdown` files in Windows Open With and Default apps. Existing Longview associations that point into a source checkout are repaired to use the installed `lv.exe`. To choose Longview as the default for Markdown, use **Settings > Apps > Default apps**. To repair registration without rebuilding, run `./scripts/register-windows-file-associations.ps1`; add `-Check` to verify that `.md` files open with the installed executable.

## Run

Install Node.js, Rust, and the [Tauri platform prerequisites](https://v2.tauri.app/start/prerequisites/), then:

```sh
npm install
npm run tauri dev
```

To build the desktop executable without an installer:

```sh
npm run tauri build -- --no-bundle
```

`npm run dev` serves the interface for layout work. Opening folders requires the desktop application.

Pass a Markdown file or folder as the first command-line argument. Quote paths containing spaces:

```sh
longview "/path/to/Field notes"
longview "/path/to/Field notes/Journal/Coastal walk.md"
```

With no argument, Longview restores the last successfully opened file or folder. The configuration is stored at **`~/.config/longview/config.json`** on every platform, including Windows and macOS. An explicit command-line path takes precedence over the saved target. Missing targets or unreadable configuration produce an error in the window; Open File or Open Folder can select a replacement.

Opening a folder shows the Files column and previews the first note without replacing the saved folder target. Explicitly selecting a note from the tree, search, or a document link saves that file as the most recently opened target. Opening a file directly uses its parent folder for relative images and links.

Opening one note still works if its surrounding folder cannot be listed, including when the recursive tree exceeds 50,000 items. In that case, Files lists only the open note and a notice explains the limitation. The note remains readable and editable. Opening a folder explicitly still requires a complete listing.

## First version

- Open a real folder and browse its Markdown files, images, other files, and empty folders.
- Read rendered Markdown or edit source with CodeMirror, undo, and syntax highlighting.
- Save with Ctrl/Cmd+S; file changes made outside Longview produce a conflict message rather than an overwrite.
- Follow relative note links and headings, inspect local images, and open web, email, and telephone links in their default applications. Folder and attachment links open the system file explorer; files are revealed rather than executed. Absolute paths and `file:` links can reveal locations outside the vault without granting Longview access to their contents.
- Click the Files heading, a breadcrumb, or the path in Details or the image dialog to open its location in the file explorer. Files and folders also have a **Show in file explorer** context-menu action. Links in Details, link-like properties, and recognized paths/URLs in inline code are clickable.
- Use Ctrl/Cmd+O to open a file, Ctrl/Cmd+Shift+O to choose a folder, Ctrl/Cmd+K to reveal and focus the Files filter, and Ctrl/Cmd+E to switch between Read and Edit. The filter matches filenames, paths, titles, and tags in the folder tree; press Enter to open the first match, or Down to move into the tree. In the tree, Up and Down move between rows, Right and Left open and close folders, and Home and End jump to the ends. Press F1 or Ctrl/Cmd+/, or choose **Shortcuts** in the status bar, to see every shortcut.
- Use **Search notes** or Ctrl/Cmd+Shift+F to search note contents across the open folder, independently of file and tag filters. Search matches a literal word or phrase case-insensitively, including frontmatter and unsaved changes in the active note. Results show highlighted excerpts and source line numbers; use the arrow keys and Enter, or click, to open a match in Edit with the text selected. Search shows up to 200 matching lines and reports skipped unreadable notes. It reads current files on each search, so no index needs rebuilding.
- Save, discard, or cancel before switching documents or closing with unsaved changes.
- YAML frontmatter is displayed as properties rather than Markdown. Tags in the header and Files tag index are clickable filters, supporting case-insensitive matches and nested tags. Edit mode preserves the full source, including unknown properties and YAML formatting.
- Right-click a note, image, or folder in Files and choose Delete to move it to the system Trash/Recycle Bin. The confirmation identifies the item, names the notes whose links to it will break, and warns about any unsaved changes. Files outside the workspace cannot be deleted through this action. Choose Rename to rename a note, image, or folder in place; notes and images keep their file type, and links to them in other notes are not rewritten.

The original files remain the source of truth. Saves use a temporary file in the same directory and an atomic replacement. An external-edit check runs before replacement; this is not a distributed lock against other programs writing at precisely the same instant. Preserve backups as usual.

Create and rename notes and folders from Files. Filesystem watching and backlinks remain follow-up work. Refresh rescans the tree; it does not replace a note currently being edited. Hidden directories, symlinks, `node_modules`, and `target` are excluded from the tree. Markdown files must be UTF-8 and at most 5 MiB; images at most 20 MiB.

## Structure

- `crates/longview-core`: folder scanning, scoped file access, conflict detection, atomic saves.
- `src-tauri`: native folder picker, window, and narrow Rust commands.
- `src`: TypeScript interface, CodeMirror, sanitized Markdown rendering, relative link resolution.
- `layout-studies`: separately published design exploration, retained as the visual reference.

## Checks

```sh
npm run build
npm test
cargo test -p longview-core
cargo check -p longview
```

The Rust core has no dependency on Tauri. The frontend has no general filesystem or shell capability. It reads and edits notes and images through commands scoped to the folder selected in the native picker. A separate explorer command can show an explicitly clicked file or folder outside the vault, without reading or executing it. Rendered Markdown is sanitized and the desktop CSP blocks executable document content.
