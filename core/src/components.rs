//! Downloaded native components are pinned by the exact build of the signed app.
//! No path or executable is selected by a plugin or by the public catalog.
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::error::Error;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const MAX_SIZE: u64 = 128 * 1024 * 1024;
const DIGEST: Option<&str> = option_env!("ATLAS_COMPONENTS_DIGEST");

#[derive(Deserialize)]
struct Entry {
    sha256: String,
    size: u64,
    tree: String,
}

pub struct Store {
    dir: PathBuf,
    items: BTreeMap<String, Entry>,
}

fn sha(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn read_regular(p: &Path, limit: u64) -> Result<Vec<u8>> {
    let m = p.symlink_metadata()?;
    if !m.is_file() || m.nlink() != 1 || m.len() > limit {
        return Err("Недопустимый файл компонента".into());
    }
    let mut data = Vec::new();
    File::open(p)?.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 != m.len() {
        return Err("Файл изменился во время проверки".into());
    }
    Ok(data)
}

fn files(dir: &Path, paths: &mut Vec<PathBuf>, depth: usize) -> Result<()> {
    if depth > 40 {
        return Err("Недопустимая вложенность компонента".into());
    }
    for child in fs::read_dir(dir)? {
        let child = child?;
        if paths.len() >= 20000 {
            return Err("Слишком много файлов компонента".into());
        }
        paths.push(child.path());
        if child.file_type()?.is_dir() {
            files(&child.path(), paths, depth + 1)?;
        }
    }
    Ok(())
}

fn tree(root: &Path) -> Result<String> {
    if !root.symlink_metadata()?.is_dir() {
        return Err("Нет каталога компонента".into());
    }
    let mut paths = Vec::new();
    files(root, &mut paths, 0)?;
    paths.sort_unstable_by(|a, b| a.as_os_str().cmp(b.as_os_str()));
    let mut digest = Sha256::new();
    let mut total = 0u64;
    for p in paths {
        let m = p.symlink_metadata()?;
        digest.update(p.strip_prefix(root)?.as_os_str().as_encoded_bytes());
        digest.update([0]);
        if m.is_symlink() {
            digest.update(b"L");
            digest.update(fs::read_link(&p)?.as_os_str().as_encoded_bytes());
        } else if m.is_dir() {
            digest.update(b"D");
        } else {
            total = total.saturating_add(m.len());
            if total > MAX_SIZE * 2 {
                return Err("Компонент слишком велик".into());
            }
            digest.update(if m.mode() & 0o111 != 0 { b"X" } else { b"F" });
            digest.update(Sha256::digest(read_regular(&p, MAX_SIZE)?));
        }
        digest.update([0]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

fn owned_name(name: &str) -> bool {
    name.split_once('-').is_some_and(|(id, hash)| {
        matches!(id, "desktop" | "team")
            && hash.len() == 64
            && hash.bytes().all(|c| c.is_ascii_hexdigit())
    })
}

fn remove_tree(path: &Path) -> Result<()> {
    match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path)?,
        Ok(_) => return Err("Папка компонентов заменена файлом или ссылкой".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

impl Store {
    pub fn from_bundle(db: &Path) -> Result<Option<Self>> {
        let Some(pin) = DIGEST else { return Ok(None) };
        let bytes = read_regular(
            &env::current_exe()?.with_file_name("../Resources/Components.json"),
            65536,
        )?;
        if sha(&bytes) != pin {
            return Err("Повреждено описание компонентов. Переустановите Атлас.".into());
        }
        let items: BTreeMap<String, Entry> = serde_json::from_slice(&bytes)?;
        if items.len() != 2 || !items.contains_key("desktop") || !items.contains_key("team") {
            return Err("Неизвестный состав компонентов".into());
        }
        let state = db.parent().ok_or("Профиль не найден")?;
        if !db.is_absolute()
            || db.file_name() != Some("library.sqlite3".as_ref())
            || !state.symlink_metadata()?.is_dir()
            || db.is_symlink()
        {
            return Err("Недопустимое расположение профиля".into());
        }
        let dir = state.canonicalize()?.join("Components");
        if let Ok(meta) = dir.symlink_metadata()
            && (!meta.is_dir() || meta.mode() & 0o077 != 0 || meta.uid() != state.metadata()?.uid())
        {
            return Err("Проверьте доступ к папке компонентов Атласа".into());
        }
        Ok(Some(Self { dir, items }))
    }
    fn entry(&self, id: &str) -> Result<&Entry> {
        self.items
            .get(id)
            .ok_or_else(|| "Неизвестный компонент".into())
    }
    pub fn path(&self, id: &str) -> Result<PathBuf> {
        let name = format!("{id}-{}", self.entry(id)?.sha256);
        if !owned_name(&name) {
            return Err("Недопустимое имя компонента".into());
        }
        Ok(self.dir.join(name))
    }
    pub fn verified(&self, id: &str) -> Result<PathBuf> {
        let root = self.path(id)?;
        if tree(&root)? != self.entry(id)?.tree {
            return Err("Компонент повреждён. Скачайте его заново через менеджер плагинов.".into());
        }
        Ok(root)
    }
    fn lock(&self) -> Result<File> {
        if !self.dir.try_exists()? {
            fs::DirBuilder::new().mode(0o700).create(&self.dir)?;
        }
        let f = File::open(&self.dir)?;
        f.lock()?;
        Ok(f)
    }
    fn install(&self, id: &str, archive: &Path) -> Result<()> {
        let item = self.entry(id)?;
        let dest = self.path(id)?;
        if item.size == 0 || item.size > MAX_SIZE {
            return Err("Недопустимый размер загрузки".into());
        }
        let bytes = read_regular(archive, item.size)?;
        if bytes.len() as u64 != item.size || sha(&bytes) != item.sha256 {
            return Err("Файл скачан не полностью или повреждён".into());
        }
        let _lock = self.lock()?;
        if self.verified(id).is_ok() {
            return Ok(());
        }
        let stage = self.dir.join(".install");
        remove_tree(&stage)?;
        fs::DirBuilder::new().mode(0o700).create(&stage)?;
        let result = (|| -> Result<()> {
            // Only the pinned bytes just checked above reach the platform extractor.
            let mut child = Command::new("/usr/bin/tar")
                .env_clear()
                .env("COPYFILE_DISABLE", "1")
                .args(["-xzf", "-"])
                .current_dir(&stage)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            let sent = child
                .stdin
                .take()
                .ok_or("Нет канала установки")?
                .write_all(&bytes);
            let status = child.wait()?;
            sent?;
            if !status.success() || tree(&stage)? != item.tree {
                return Err("Не удалось проверить распакованные файлы".into());
            }
            remove_tree(&dest)?;
            fs::rename(&stage, dest)?;
            Ok(())
        })();
        if result.is_err() {
            remove_tree(&stage)?;
        }
        result
    }
    fn prune(&self, ids: &[String]) -> Result<()> {
        if !self.dir.try_exists()? {
            return Ok(());
        }
        let mut keep = ids
            .iter()
            .map(|id| self.path(id))
            .collect::<Result<BTreeSet<_>>>()?;
        let _lock = self.lock()?;
        // Keep one rollback copy for each requested component. During an offline
        // upgrade, no old tree can be discarded until its replacement verifies.
        for id in ids {
            let prefix = format!("{id}-");
            let mut older = Vec::new();
            for entry in fs::read_dir(&self.dir)? {
                let entry = entry?;
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with(&prefix)
                    && owned_name(&name)
                    && !keep.contains(&entry.path())
                    && entry.file_type()?.is_dir()
                {
                    older.push((entry.metadata()?.modified()?, entry.path()));
                }
            }
            if !older.is_empty() && self.verified(id).is_err() {
                keep.extend(older.into_iter().map(|(_, path)| path));
            } else if let Some((_, path)) = older.into_iter().max() {
                keep.insert(path);
            }
        }
        for entry in fs::read_dir(&self.dir)? {
            let item = entry?;
            let name = item.file_name();
            if !keep.contains(&item.path())
                && (name == ".install" || owned_name(&name.to_string_lossy()))
            {
                remove_tree(&item.path())?;
            }
        }
        Ok(())
    }
}

pub fn dispatch(db: &Path, args: &[String]) -> Result<()> {
    let store = Store::from_bundle(db)?.ok_or("В этой сборке нет загружаемых компонентов")?;
    match args {
        [op] if op == "status" => {
            let ready: Vec<_> = store
                .items
                .keys()
                .filter(|k| store.verified(k).is_ok())
                .collect();
            println!("{}", serde_json::to_string(&ready)?);
        }
        [op, id, file] if op == "install" => store.install(id, Path::new(file))?,
        [op, id] if op == "path" => println!("{}", store.verified(id)?.display()),
        [op, ids @ ..] if op == "prune" => store.prune(ids)?,
        _ => return Err("Неизвестное действие с компонентом".into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_managed_folders_match() {
        let digest = "d".repeat(64);
        assert!(owned_name(&format!("desktop-{digest}")));
        for name in [
            "desktop-..",
            "team-",
            "other",
            "../Local",
            "Upgrade-0.5.0",
            "team-2026",
        ] {
            assert!(!owned_name(name))
        }
    }
}
