# Changelog

## Unreleased

- Open a directly selected note even if its surrounding folder cannot be listed; keep editing available and report the Files limitation separately.
- Register Markdown file associations in desktop packages and the Windows command-line installer; repair existing Longview associations to use the installed executable.
- Keep renamed notes editable if the last-opened setting cannot be saved, and show a warning.
- Use the focused tree row as the creation target; Files filter Enter skips hidden rows.
- Give the unsaved-changes, image, and delete dialogs accessible names.
- Make displayed vault/file paths and Details links clickable, with file-explorer actions for every file and folder.
- Show other file types and empty folders in Files; open folder and attachment links in the system file explorer.
- Support absolute paths and file URLs, link-like properties, inline references, and linked images while preserving note navigation and scoped file access.
- Add New file and New folder buttons to the Files pane, creating items in the selected folder (or the open note's folder) and opening new notes automatically.
- Add Expand all and Collapse all buttons to the Files pane; empty folders are now listed when no filter is active.
- Render Obsidian-style `![[image]]` and `![[image|width]]` embeds inline in previews, resolved note-relative, vault-relative, or by name anywhere in the folder; missing images show a clear placeholder.
- Delete now works on folders as well as files from the Files context menu. Every delete asks for confirmation and names the notes whose links will break.
- Add Rename to the Files context menu for notes, images, and folders; the remembered last-opened note follows the rename.
- Refresh preview links and Details after renaming, support capitalization changes on Windows, and prevent image format changes through Rename.
- Check links before enabling Delete, including links into folders and unsaved notes. Folder deletion also warns about unsaved edits inside it.
- Include the Literata copyright notice and font licence in application builds.
- Merge the document toolbar and mode bar into one bar; Save appears only with unsaved changes, and the breadcrumb marks an unsaved note.
- Set notes in self-hosted Literata at 17px with a 66-character measure, in both Read and Edit; the document scrolls at the window edge.
- Style Edit mode in the Longview palette instead of CodeMirror's default highlighting.
- Raise control text to 12–13px and darken muted text to meet WCAG AA contrast; style placeholders, focus rings, the search clear button, and folder chevrons from the palette.
- Replace Unicode glyph buttons with a drawn SVG icon set; remove per-row explorer arrows and the duplicate workspace name.
- Add Ctrl/Cmd+E to switch Read and Edit, arrow-key navigation in the file tree, Enter-to-open in the Files filter, and a keyboard shortcut sheet (F1).
- Dim the page behind overlay panes and close them when the page is clicked.
- Use "folder" and "Search notes" consistently, show readable link targets in Details, and turn common operating-system errors into plain sentences.

## 0.3.0

- Replace the duplicate file finder with vault-wide content search, including highlighted excerpts, line locations, keyboard navigation, and the active note's unsaved text.
- Use Ctrl/Cmd+K to focus the Files filter and Ctrl/Cmd+Shift+F to search all note contents independently of sidebar filters.

## 0.2.0

- Apply the Longview sunset-and-Markdown-rule icon and supplied wordmark throughout the app and installer icons.
- Display YAML frontmatter as note properties, preserving the full original source in Edit mode.
- Index frontmatter tags across the open folder. Click a tag on a note or in Files to filter notes; match case-insensitively and include nested tags.
- Filter filenames, titles, and tags together. Keep only matching files and their parent folders visible.
- Add a Files context menu with Delete, an explicit confirmation, and system Trash/Recycle Bin support for notes and images.
- Protect unsaved changes and update the saved startup target when the last-opened note is deleted.

## 0.1.0

- Initial Tauri desktop release for Windows, macOS, and Linux.
- Read and edit Markdown, browse folders, inspect images, and follow document links.
- Restore the last-opened file or folder from `~/.config/longview/config.json`.
