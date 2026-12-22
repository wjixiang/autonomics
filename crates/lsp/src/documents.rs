use std::path::{Path, PathBuf};

use async_lsp::lsp_types::{Position, Range, Url};
use local_fs::workspace::WorkspaceFiles;
use sha2::{Digest, Sha256};

use crate::{Definition, LspError, SourceRange};

const TEXT_LIMIT: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
pub(crate) struct DocumentPath {
    pub absolute: PathBuf,
    pub relative: String,
    pub uri: Url,
}

impl DocumentPath {
    pub async fn resolve(files: &WorkspaceFiles, relative: &str) -> Result<Self, LspError> {
        if relative.contains(['\\', ':'])
            || relative.chars().any(char::is_control)
            || relative
                .split('/')
                .any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(LspError::InvalidPath);
        }
        let path = files
            .store()
            .local_path(relative)
            .map_err(|_| LspError::InvalidPath)?;
        Self::canonical(files, &path).await
    }

    pub async fn from_uri(files: &WorkspaceFiles, uri: &Url) -> Result<Self, LspError> {
        let path = uri.to_file_path().map_err(|()| LspError::InvalidPath)?;
        // Avoid accessing arbitrary paths (including UNC paths) from a reply.
        // URL's Windows paths can omit the canonical verbatim prefix.
        let root_uri =
            Url::from_directory_path(files.store().root()).map_err(|()| LspError::InvalidPath)?;
        let root = root_uri
            .to_file_path()
            .map_err(|()| LspError::InvalidPath)?;
        let relative = path.strip_prefix(root).map_err(|_| LspError::InvalidPath)?;
        Self::resolve(files, &display_relative(relative)?).await
    }

    async fn canonical(files: &WorkspaceFiles, path: &Path) -> Result<Self, LspError> {
        let absolute = tokio::fs::canonicalize(path)
            .await
            .map_err(|_| LspError::InvalidPath)?;
        if !tokio::fs::metadata(&absolute)
            .await
            .is_ok_and(|metadata| metadata.is_file())
        {
            return Err(LspError::InvalidPath);
        }
        let relative = absolute
            .strip_prefix(files.store().root())
            .map_err(|_| LspError::InvalidPath)?;
        let relative = display_relative(relative)?;
        let uri = Url::from_file_path(&absolute).map_err(|()| LspError::InvalidPath)?;
        Ok(Self {
            absolute,
            relative,
            uri,
        })
    }
}

fn display_relative(path: &Path) -> Result<String, LspError> {
    path.iter()
        .map(|part| part.to_str().ok_or(LspError::InvalidPath))
        .collect::<Result<Vec<_>, _>>()
        .map(|parts| parts.join("/"))
}

#[derive(Debug, Clone)]
pub(crate) struct Document {
    pub path: DocumentPath,
    pub text: std::sync::Arc<str>,
    pub revision: String,
    pub draft: bool,
}

impl Document {
    pub async fn read(files: &WorkspaceFiles, path: DocumentPath) -> Result<Self, LspError> {
        if !tokio::fs::metadata(&path.absolute)
            .await
            .is_ok_and(|meta| meta.is_file())
        {
            return Err(LspError::InvalidPath);
        }
        let bytes = files
            .store()
            .read_range(&path.relative, 0..TEXT_LIMIT + 1)
            .await
            .map_err(|_| LspError::InvalidPath)?;
        if bytes.len() as u64 > TEXT_LIMIT || bytes.contains(&0) {
            return Err(LspError::InvalidText);
        }
        let text = std::str::from_utf8(&bytes).map_err(|_| LspError::InvalidText)?;
        Self::from_text(path, text.strip_prefix('\u{feff}').unwrap_or(text), false)
    }

    pub fn from_text(path: DocumentPath, text: &str, draft: bool) -> Result<Self, LspError> {
        if text.len() as u64 > TEXT_LIMIT || text.contains('\0') {
            return Err(LspError::InvalidText);
        }
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        let revision = format!("{:x}", Sha256::digest(text.as_bytes()));
        Ok(Self {
            path,
            text: text.into(),
            revision,
            draft,
        })
    }

    pub async fn is_current(&self, files: &WorkspaceFiles) -> bool {
        Self::read(files, self.path.clone())
            .await
            .is_ok_and(|current| self.revision == current.revision)
    }

    pub fn position(&self, line: u32, column: u32) -> Result<Position, LspError> {
        match (line.checked_sub(1), column.checked_sub(1)) {
            (Some(line), Some(column)) if self.has_position(line, column) => {
                Ok(Position::new(line, column))
            }
            _ => Err(LspError::InvalidPosition),
        }
    }

    pub fn definition(&self, files: &WorkspaceFiles, range: Range) -> Option<Definition> {
        let range = self.range(range)?;
        Some(Definition {
            path: self.path.relative.clone(),
            line: range.line,
            column: range.column,
            end_line: range.end_line,
            end_column: range.end_column,
            revision: self.revision.clone(),
            writable: files.check_writable(&self.path.relative).is_ok(),
        })
    }

    pub fn range(&self, range: Range) -> Option<SourceRange> {
        let Range { start, end } = range;
        if (end.line, end.character) < (start.line, start.character)
            || !self.has_position(start.line, start.character)
            || !self.has_position(end.line, end.character)
        {
            return None;
        }
        Some(SourceRange {
            line: start.line + 1,
            column: start.character + 1,
            end_line: end.line + 1,
            end_column: end.character + 1,
        })
    }

    fn has_position(&self, line: u32, column: u32) -> bool {
        let Some(line) = self.text.split('\n').nth(line as usize) else {
            return false;
        };
        let mut units = 0;
        for ch in line.chars() {
            if units >= column {
                break;
            }
            units += ch.len_utf16() as u32;
        }
        units == column
    }
}

pub(crate) async fn read_target(
    files: &WorkspaceFiles,
    uri: &Url,
    source: &Document,
    overlays: &[Document],
) -> Result<Document, LspError> {
    let path = DocumentPath::from_uri(files, uri).await?;
    if path.absolute == source.path.absolute {
        return Ok(source.clone());
    }
    if let Some(document) = overlays
        .iter()
        .find(|doc| doc.path.absolute == path.absolute)
    {
        return Ok(document.clone());
    }
    Document::read(files, path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn document_positions_match_monaco_for_bom_crlf_and_utf16() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("source.rs"), "\u{feff}中😀x\r\n").unwrap();
        let files = WorkspaceFiles::new(&root, []).unwrap();
        let path = DocumentPath::resolve(&files, "source.rs").await.unwrap();
        let source = Document::read(&files, path).await.unwrap();
        assert_eq!(&*source.text, "中😀x\n");
        assert_eq!(source.position(1, 4).unwrap(), Position::new(0, 3));
        assert_eq!(source.position(2, 1).unwrap(), Position::new(1, 0));
        let draft = Document::from_text(source.path.clone(), "\u{feff}中😀x\n", true).unwrap();
        assert_eq!(&*draft.text, "\u{feff}中😀x\n");
        assert_eq!(draft.position(1, 5).unwrap(), Position::new(0, 4));
        assert!(matches!(
            source.position(1, 3),
            Err(LspError::InvalidPosition)
        ));
        assert!(matches!(
            source.position(0, 1),
            Err(LspError::InvalidPosition)
        ));
        assert!(matches!(
            source.position(1, 6),
            Err(LspError::InvalidPosition)
        ));
    }
}
