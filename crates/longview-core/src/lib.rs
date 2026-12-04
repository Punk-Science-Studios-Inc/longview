//! Filesystem operations independent of the desktop shell.
pub mod metadata;
pub mod search;
pub mod session;
use serde::Serialize;
use std::{
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};
use walkdir::WalkDir;

const NOTE_LIMIT: u64 = 5 * 1024 * 1024;
const IMAGE_LIMIT: u64 = 20 * 1024 * 1024;

#[derive(Debug, Serialize)]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub kind: &'static str,
    pub tags: Vec<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Folder {
    pub name: String,
    pub entries: Vec<Entry>,
    pub listing_error: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Workspace {
    root: PathBuf,
}

impl Workspace {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, String> {
        let root = fs::canonicalize(path).map_err(|e| e.to_string())?;
        if !root.is_dir() {
            return Err("Choose a folder.".into());
        }
        Ok(Self { root })
    }

    pub fn list(&self) -> Result<Folder, String> {
        let mut entries = Vec::new();
        for item in self.walk() {
            let item = item.map_err(|e| e.to_string())?;
            if item.depth() == 0 || item.file_type().is_symlink() {
                continue;
            }
            let kind = if item.file_type().is_dir() {
                "folder"
            } else if is_markdown(item.path()) {
                "note"
            } else if image_mime(item.path()).is_some() {
                "image"
            } else if item.file_type().is_file() {
                "file"
            } else {
                continue;
            };
            let metadata = if kind == "note" {
                metadata::read_metadata(item.path())
            } else {
                Default::default()
            };
            entries.push(Entry {
                path: item
                    .path()
                    .strip_prefix(&self.root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
                name: item.file_name().to_string_lossy().into_owned(),
                kind,
                title: metadata
                    .properties
                    .get("title")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
                tags: metadata.tags,
            });
            if entries.len() > 50_000 {
                return Err(
                    "This folder contains more than 50,000 items across its subfolders. Open a smaller folder.".into(),
                );
            }
        }
        entries.sort_by_cached_key(|entry| entry.path.to_lowercase());
        Ok(Folder {
            name: self
                .root
                .file_name()
                .unwrap_or(self.root.as_os_str())
                .to_string_lossy()
                .into_owned(),
            entries,
            listing_error: None,
        })
    }

    fn walk(&self) -> impl Iterator<Item = walkdir::Result<walkdir::DirEntry>> {
        // Browsing and search share the same vault boundary and exclusions.
        WalkDir::new(&self.root)
            .follow_links(false)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|e| {
                e.depth() == 0
                    || !e.file_name().to_string_lossy().starts_with('.')
                        && !matches!(e.file_name().to_str(), Some("node_modules" | "target"))
            })
    }

    fn resolve(&self, relative: &str) -> Result<PathBuf, String> {
        let relative = Path::new(relative);
        if relative.is_absolute()
            || relative.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::Prefix(_) | Component::RootDir
                )
            })
        {
            return Err("The file must be inside the open folder.".into());
        }
        let path = fs::canonicalize(self.root.join(relative)).map_err(|e| e.to_string())?;
        if !path.starts_with(&self.root) || !path.is_file() {
            return Err("The file must be inside the open folder.".into());
        }
        Ok(path)
    }

    /// Resolve a location for the OS file explorer, without reading or executing it.
    /// Explicit links may point outside the vault; note/image access remains scoped by resolve().
    pub fn explorer_path(&self, location: &str) -> Result<PathBuf, String> {
        let path = fs::canonicalize(self.root.join(location))
            .map_err(|e| format!("Cannot find this file or folder: {e}"))?;
        if !path.is_file() && !path.is_dir() {
            return Err("Choose a regular file or folder to show in the file explorer.".into());
        }
        Ok(path)
    }

    fn deletable_entry(&self, relative: &str) -> Result<PathBuf, String> {
        self.managed_entry(relative, "moved to Trash")
    }

    /// An existing note, image or folder inside the workspace that Files may delete or rename.
    fn managed_entry(&self, relative: &str, action: &str) -> Result<PathBuf, String> {
        let relative_path = Path::new(relative);
        if relative_path.is_absolute()
            || relative_path.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::Prefix(_) | Component::RootDir
                )
            })
        {
            return Err("The item must be inside the open folder.".into());
        }
        let path = fs::canonicalize(self.root.join(relative)).map_err(|e| e.to_string())?;
        if !path.starts_with(&self.root) {
            return Err("The item must be inside the open folder.".into());
        }
        if path == self.root {
            return Err(format!("The open folder itself cannot be {action}."));
        }
        if fs::symlink_metadata(self.root.join(relative))
            .map_err(|e| e.to_string())?
            .file_type()
            .is_symlink()
        {
            return Err(format!("Symbolic links cannot be {action} from Files."));
        }
        if path.is_file() && !is_markdown(&path) && image_mime(&path).is_none() {
            return Err(format!(
                "Only Markdown files and supported images can be {action}."
            ));
        }
        Ok(path)
    }

    /// Resolve a not-yet-existing item inside the workspace, validating its name and parent.
    fn creatable_path(&self, relative: &str) -> Result<PathBuf, String> {
        let relative_path = Path::new(relative);
        if relative_path.is_absolute()
            || relative_path.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::Prefix(_) | Component::RootDir
                )
            })
        {
            return Err("The new item must be inside the open folder.".into());
        }
        let mut parent = self.root.clone();
        let mut name = None;
        for component in relative_path.components() {
            match component {
                Component::Normal(part) => {
                    if name.is_some() {
                        parent = parent.join(name.take().unwrap());
                    }
                    name = Some(part);
                }
                _ => return Err("Choose a name for the new item.".into()),
            }
        }
        let name = name.ok_or("Choose a name for the new item.")?;
        let name = name.to_str().ok_or("The name must be UTF-8.")?;
        validate_new_name(name)?;
        let parent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
        if !parent.starts_with(&self.root) || !parent.is_dir() {
            return Err("The new item must be inside the open folder.".into());
        }
        let path = parent.join(name);
        if path.exists() {
            return Err(format!("“{name}” already exists."));
        }
        Ok(path)
    }

    /// Rename a note, image or folder within its own folder; returns the new relative path.
    pub fn rename_entry(&self, relative: &str, new_name: &str) -> Result<String, String> {
        let from = self.managed_entry(relative, "renamed")?;
        validate_new_name(new_name)?;
        let target = match Path::new(relative).parent().and_then(Path::to_str) {
            Some(parent) if !parent.is_empty() => {
                format!("{}/{new_name}", parent.replace('\\', "/"))
            }
            _ => new_name.to_owned(),
        };
        let to = from.parent().unwrap().join(new_name);
        if let Ok(metadata) = fs::symlink_metadata(&to) {
            // Windows resolves a case-only destination to the existing source.
            if metadata.file_type().is_symlink()
                || fs::canonicalize(&to).map_err(|e| e.to_string())? != from
            {
                return Err(format!("“{new_name}” already exists."));
            }
        }
        if from.is_file() && is_markdown(&from) && !is_markdown(&to) {
            return Err("Notes must keep a Markdown extension (.md or .markdown).".into());
        }
        if from.is_file() && image_mime(&from).is_some() && image_mime(&from) != image_mime(&to) {
            return Err(
                "Images must keep their original format. Rename does not convert images.".into(),
            );
        }
        fs::rename(&from, &to).map_err(|e| e.to_string())?;
        Ok(target)
    }

    pub fn create_folder(&self, relative: &str) -> Result<(), String> {
        let path = self.creatable_path(relative)?;
        fs::create_dir(&path).map_err(|e| e.to_string())
    }

    pub fn create_file(&self, relative: &str) -> Result<(), String> {
        let path = self.creatable_path(relative)?;
        if !is_markdown(&path) {
            return Err("New files must be Markdown (.md or .markdown).".into());
        }
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn read_note(&self, relative: &str) -> Result<String, String> {
        let path = self.resolve(relative)?;
        if !is_markdown(&path) {
            return Err("Choose a Markdown file (.md or .markdown).".into());
        }
        String::from_utf8(read_limited(&path, NOTE_LIMIT)?)
            .map_err(|_| "This note is not UTF-8 text.".into())
    }

    /// Detect external edits before replacing a note atomically in its own directory.
    pub fn save_note(&self, relative: &str, text: &str, expected: &str) -> Result<(), String> {
        if text.len() as u64 > NOTE_LIMIT {
            return Err("Notes must be smaller than 5 MiB.".into());
        }
        let path = self.resolve(relative)?;
        if self.read_note(relative)? != expected {
            return Err("This file changed outside Longview. Your edits are still here. Copy them before reopening the file to compare versions.".into());
        }
        let permissions = fs::metadata(&path)
            .map_err(|e| e.to_string())?
            .permissions();
        if permissions.readonly() {
            return Err("This file is read-only.".into());
        }
        let mut temporary =
            tempfile::NamedTempFile::new_in(path.parent().unwrap()).map_err(|e| e.to_string())?;
        temporary
            .write_all(text.as_bytes())
            .map_err(|e| e.to_string())?;
        temporary
            .as_file()
            .set_permissions(permissions)
            .map_err(|e| e.to_string())?;
        temporary.as_file().sync_all().map_err(|e| e.to_string())?;
        temporary.persist(&path).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn read_image(&self, relative: &str) -> Result<(&'static str, Vec<u8>), String> {
        let path = self.resolve(relative)?;
        let mime = image_mime(&path).ok_or("Unsupported image format.")?;
        Ok((mime, read_limited(&path, IMAGE_LIMIT)?))
    }
}

fn read_limited(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() > limit {
        return Err(format!(
            "File exceeds the {} MiB size limit.",
            limit / 1024 / 1024
        ));
    }
    let mut data = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    if data.len() as u64 > limit {
        return Err("File grew beyond the size limit while reading.".into());
    }
    Ok(data)
}

fn validate_new_name(name: &str) -> Result<(), String> {
    if name.is_empty() || name.trim() != name || name.starts_with('.') || name.ends_with('.') {
        return Err("Choose a name without leading or trailing dots or spaces.".into());
    }
    if name.chars().any(|c| {
        c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return Err("The name cannot contain < > : \" / \\ | ? * or control characters.".into());
    }
    Ok(())
}

fn is_markdown(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("md" | "markdown")
    )
}

fn image_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resolves_explorer_locations_without_expanding_note_access() {
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("Vault");
        fs::create_dir_all(vault.join("Empty folder")).unwrap();
        fs::write(vault.join("Résumé #1.pdf"), "attachment").unwrap();
        fs::write(dir.path().join("outside.md"), "private note").unwrap();
        let workspace = Workspace::open(&vault).unwrap();
        for location in ["", "Empty folder", "Résumé #1.pdf", "../outside.md"] {
            assert_eq!(
                workspace.explorer_path(location).unwrap(),
                fs::canonicalize(vault.join(location)).unwrap()
            );
        }
        let outside = dir.path().join("outside.md");
        assert_eq!(
            workspace.explorer_path(outside.to_str().unwrap()).unwrap(),
            fs::canonicalize(&outside).unwrap()
        );
        assert!(workspace.explorer_path("missing.md").is_err());
        assert!(workspace.explorer_path("https://example.com").is_err());
        assert!(workspace.read_note("../outside.md").is_err());
        assert!(workspace.read_note(outside.to_str().unwrap()).is_err());
    }

    #[test]
    fn indexes_frontmatter_tags_and_tolerates_malformed_metadata() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("nostr.md"),
            "---\ntitle: Get on Nostr\ntags: [idea, nostr, web]\n---\nBody",
        )
        .unwrap();
        fs::write(dir.path().join("broken.md"), "---\ntags: [bad\n---\nBody").unwrap();
        let entries = Workspace::open(dir.path()).unwrap().list().unwrap().entries;
        let note = entries.iter().find(|e| e.name == "nostr.md").unwrap();
        assert_eq!(note.title.as_deref(), Some("Get on Nostr"));
        assert_eq!(note.tags, ["idea", "nostr", "web"]);
        assert!(entries
            .iter()
            .find(|e| e.name == "broken.md")
            .unwrap()
            .tags
            .is_empty());
    }
    #[test]
    fn lists_notes_images_and_folders_without_tool_directories() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("Journal")).unwrap();
        fs::create_dir(dir.path().join(".git")).unwrap();
        fs::write(dir.path().join("Journal/Walk.MD"), "# Walk").unwrap();
        fs::write(dir.path().join("coast.png"), [0]).unwrap();
        fs::write(dir.path().join(".git/private.md"), "hidden").unwrap();
        fs::write(dir.path().join("unrelated.txt"), "other").unwrap();
        let folder = Workspace::open(dir.path()).unwrap().list().unwrap();
        assert_eq!(folder.entries.len(), 4);
        assert!(folder
            .entries
            .iter()
            .any(|e| e.path == "unrelated.txt" && e.kind == "file"));
        assert!(folder
            .entries
            .iter()
            .any(|e| e.path == "Journal/Walk.MD" && e.kind == "note"));
    }
    #[test]
    fn rejects_escape_and_non_markdown_reads() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("secret.txt"), "secret").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        assert!(workspace.read_note("../outside.md").is_err());
        assert!(workspace.read_note("secret.txt").is_err());
        assert!(workspace
            .read_note(dir.path().join("secret.txt").to_str().unwrap())
            .is_err());
    }
    #[test]
    fn saves_unicode_and_refuses_to_overwrite_external_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.md");
        fs::write(&path, "# Before\r\n").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        workspace
            .save_note("note.md", "# Après 🌿\r\n", "# Before\r\n")
            .unwrap();
        assert_eq!(workspace.read_note("note.md").unwrap(), "# Après 🌿\r\n");
        fs::write(&path, "External edit").unwrap();
        assert!(workspace
            .save_note("note.md", "My edit", "# Après 🌿\r\n")
            .is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "External edit");
    }
    #[test]
    fn creates_folders_and_markdown_files_inside_the_workspace_only() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        workspace.create_folder("Journal").unwrap();
        workspace.create_folder("Journal/2026").unwrap();
        workspace.create_file("Journal/entry.md").unwrap();
        workspace.create_file("plain.markdown").unwrap();
        let listed = workspace.list().unwrap();
        let paths: Vec<&str> = listed.entries.iter().map(|e| e.path.as_str()).collect();
        assert!(paths.contains(&"Journal"));
        assert!(paths.contains(&"Journal/2026"));
        assert!(paths.contains(&"Journal/entry.md"));
        assert!(paths.contains(&"plain.markdown"));
        assert!(workspace.create_folder("Journal").is_err());
        assert!(workspace.create_file("Journal/entry.md").is_err());
        assert!(workspace.create_file("notes.txt").is_err());
        assert!(workspace.create_folder("../escape").is_err());
        assert!(workspace.create_file("../escape.md").is_err());
        assert!(workspace.create_folder("bad/name").is_err());
        assert!(workspace.create_folder(".hidden").is_err());
        assert!(workspace.create_file("a<b.md").is_err());
        assert!(workspace.create_folder("missing/child").is_err());
        assert!(!dir.path().join("escape.md").exists());
    }

    #[test]
    fn deletable_entry_allows_folders_but_not_the_root_or_unsupported_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("Journal")).unwrap();
        fs::write(dir.path().join("Journal/entry.md"), "# Entry").unwrap();
        fs::write(dir.path().join("data.txt"), "text").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        assert!(workspace.deletable_entry("Journal").is_ok());
        assert!(workspace.deletable_entry("Journal/entry.md").is_ok());
        assert!(workspace.deletable_entry(".").is_err());
        assert!(workspace.deletable_entry("..").is_err());
        assert!(workspace.deletable_entry("../outside").is_err());
        assert!(workspace.deletable_entry("data.txt").is_err());
        assert!(workspace.deletable_entry("missing").is_err());
    }

    #[test]
    fn rename_preserves_image_format_and_allows_equivalent_extensions() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("photo.png"), "png bytes").unwrap();
        fs::write(dir.path().join("photo.jpeg"), "jpeg bytes").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        assert!(workspace.rename_entry("photo.png", "photo.jpg").is_err());
        assert_eq!(
            fs::read(dir.path().join("photo.png")).unwrap(),
            b"png bytes"
        );
        assert!(!dir.path().join("photo.jpg").exists());
        workspace.rename_entry("photo.jpeg", "renamed.jpg").unwrap();
        assert_eq!(workspace.read_image("renamed.jpg").unwrap().0, "image/jpeg");
    }

    #[test]
    fn rename_allows_capitalization_changes_without_overwriting_other_items() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("journal")).unwrap();
        fs::write(dir.path().join("journal/café.md"), "draft").unwrap();
        fs::write(dir.path().join("journal/other.md"), "keep").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        workspace
            .rename_entry("journal/café.md", "Café.md")
            .unwrap();
        workspace.rename_entry("journal", "Journal").unwrap();
        let entries = workspace.list().unwrap().entries;
        assert!(entries.iter().any(|entry| entry.path == "Journal/Café.md"));
        assert!(workspace
            .rename_entry("Journal/Café.md", "other.md")
            .is_err());
        assert_eq!(workspace.read_note("Journal/other.md").unwrap(), "keep");
        assert_eq!(workspace.read_note("Journal/Café.md").unwrap(), "draft");
    }

    #[test]
    fn rename_entry_keeps_items_in_their_folder_and_refuses_unsafe_names() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("Journal")).unwrap();
        fs::write(dir.path().join("Journal/entry.md"), "# Entry").unwrap();
        fs::write(dir.path().join("Journal/other.md"), "# Other").unwrap();
        fs::write(dir.path().join("photo.png"), "png").unwrap();
        let workspace = Workspace::open(dir.path()).unwrap();
        assert_eq!(
            workspace
                .rename_entry("Journal/entry.md", "Day one.md")
                .unwrap(),
            "Journal/Day one.md"
        );
        assert!(dir.path().join("Journal/Day one.md").is_file());
        assert!(!dir.path().join("Journal/entry.md").exists());
        assert!(workspace
            .rename_entry("Journal/Day one.md", "other.md")
            .is_err());
        assert!(workspace
            .rename_entry("Journal/Day one.md", "Day one.txt")
            .is_err());
        assert!(workspace
            .rename_entry("Journal/Day one.md", "../escape.md")
            .is_err());
        assert!(workspace
            .rename_entry("Journal/Day one.md", "sub/escape.md")
            .is_err());
        assert!(workspace.rename_entry("photo.png", "photo.md").is_err());
        assert!(workspace.rename_entry(".", "Renamed").is_err());
        assert_eq!(workspace.rename_entry("Journal", "Diary").unwrap(), "Diary");
        assert!(dir.path().join("Diary/Day one.md").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("note.md"), "private").unwrap();
        std::os::unix::fs::symlink(outside.path().join("note.md"), dir.path().join("link.md"))
            .unwrap();
        assert!(Workspace::open(dir.path())
            .unwrap()
            .read_note("link.md")
            .is_err());
    }
}
