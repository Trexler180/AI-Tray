//! Small versioned files for what the app has worked out and would rather not
//! work out again. A file that can't be read, or was written by a version that
//! meant something else by it, counts as not being there, unless what was in it
//! can't be worked out again: see `load_kept`.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct Envelope<T> {
    version: u32,
    data: T,
}

pub(crate) fn cache_path(name: &str) -> io::Result<PathBuf> {
    let root =
        crate::util::config_dir().ok_or_else(|| io::Error::other("no configuration directory"))?;
    Ok(root.join(format!("{name}-history-cache.json")))
}

pub fn load<T: Default + DeserializeOwned>(name: &str, version: u32) -> T {
    cache_path(name)
        .and_then(std::fs::read)
        .ok()
        .and_then(|body| decode(&body, version))
        .unwrap_or_default()
}

/// Like `load`, for what can't be worked out again, so that saving afterwards
/// never costs what is on disk now. None means nothing is there to lose: either
/// there was no file, or it made no sense and has been set aside, as it was,
/// under another name. An error means there is a file that couldn't be read just
/// now. Nothing may be saved until this has been tried again and worked.
pub fn load_kept<T: DeserializeOwned>(name: &str, version: u32) -> io::Result<Option<T>> {
    let path = cache_path(name)?;
    let body = match std::fs::read(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        read => read?,
    };
    let data = decode(&body, version);
    if data.is_none() {
        let aside = format!("{}{}.json", set_aside(name), uuid::Uuid::new_v4());
        std::fs::rename(&path, path.with_file_name(aside))?;
    }
    Ok(data)
}

/// What the names of the files that `load_kept` set aside start with.
fn set_aside(name: &str) -> String {
    format!("{name}-history-cache.unreadable-")
}

pub fn save<T: Serialize>(name: &str, version: u32, data: &T) -> io::Result<()> {
    crate::util::write_atomic(&cache_path(name)?, &encode(data, version)?)
}

/// Remove the file, and any that were set aside. It goes last, so that if one of
/// the others can't be removed nothing has been forgotten yet.
pub fn clear(name: &str) -> io::Result<()> {
    let path = cache_path(name)?;
    let prefix = set_aside(name);
    for entry in path.parent().and_then(|dir| dir.read_dir().ok()).into_iter().flatten() {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            remove(&entry.path())?;
        }
    }
    remove(&path)
}

fn remove(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

pub(crate) fn encode<T: Serialize>(data: &T, version: u32) -> io::Result<Vec<u8>> {
    Ok(serde_json::to_vec(&Envelope { version, data })?)
}

pub(crate) fn decode<T: DeserializeOwned>(body: &[u8], version: u32) -> Option<T> {
    let envelope: Envelope<T> = serde_json::from_slice(body).ok()?;
    (envelope.version == version).then_some(envelope.data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_its_own_version_is_read_back() {
        let body = encode(&vec![2u64, 3], 1).unwrap();
        assert_eq!(decode::<Vec<u64>>(&body, 1), Some(vec![2, 3]));
        assert_eq!(decode::<Vec<u64>>(&body, 2), None);
        assert_eq!(decode::<Vec<String>>(&body, 1), None, "another shape");
        assert_eq!(
            decode::<Vec<u64>>(&body[..body.len() - 1], 1),
            None,
            "cut short"
        );
    }

    #[test]
    fn removing_what_is_not_there_is_fine() {
        let path = std::env::temp_dir().join(format!("ai-usage-cache-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"{}").unwrap();
        remove(&path).unwrap();
        remove(&path).unwrap();
        assert!(!path.exists());
    }
}
