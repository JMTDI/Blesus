//! Downloaded attachments, kept as files in one directory.

use std::path::{Component, Path, PathBuf};

use base64::Engine;

use crate::error::{Error, Result};

/// Rejects file names that could escape the directory.
fn file_in(dir: &Path, name: &str) -> Result<PathBuf> {
    let mut parts = Path::new(name).components();
    match (parts.next(), parts.next()) {
        (Some(Component::Normal(_)), None) => Ok(dir.join(name)),
        _ => Err(Error::Config(format!("invalid cache file name: {name}"))),
    }
}

/// Runs file work off the async runtime.
async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|e| Error::Config(format!("file task: {e}")))?
        .map_err(Error::Io)
}

pub async fn read(dir: &Path, name: &str) -> Result<String> {
    let path = file_in(dir, name)?;
    let bytes = blocking(move || std::fs::read(path)).await?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

pub async fn write(dir: &Path, name: &str, b64: &str) -> Result<()> {
    let path = file_in(dir, name)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| Error::Config(format!("base64 decode: {e}")))?;
    let dir = dir.to_path_buf();
    blocking(move || {
        std::fs::create_dir_all(dir)?;
        std::fs::write(path, bytes)
    })
    .await
}

pub async fn delete(dir: &Path, name: &str) -> Result<()> {
    let path = file_in(dir, name)?;
    blocking(move || match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    })
    .await
}
