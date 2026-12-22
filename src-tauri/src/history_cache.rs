//! Small versioned files for what the app has worked out and would rather not
//! work out again. A file that can't be read, or was written by a version that
//! meant something else by it, counts as not being there.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize)]
struct Envelope<T> {
    version: u32,
    data: T,
}

fn cache_path(name: &str) -> io::Result<PathBuf> {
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

pub fn save<T: Serialize>(name: &str, version: u32, data: &T) -> io::Result<()> {
    crate::util::write_atomic(&cache_path(name)?, &encode(data, version)?)
}

pub fn clear(name: &str) -> io::Result<()> {
    remove(&cache_path(name)?)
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
